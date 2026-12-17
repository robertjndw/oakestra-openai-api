package gateway

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/robertjndw/oakestra-openai-api/internal/scheduler"
)

// call sends fields as a request to api on a ready deployment of model, the
// least busy first, failing over like a client request. It is how the
// gateway serves a strategy (Complete, Decide), so no usage is recorded. The
// returned done func must be called once the response body is consumed.
func (g *Gateway) call(ctx context.Context, api, model string, fields map[string]json.RawMessage) (*http.Response, func(), error) {
	rt := routes[api]
	eps := g.state.Load().byModel[model]
	if len(eps) == 0 {
		return nil, nil, fmt.Errorf("gateway: no ready deployment of model %q", model)
	}
	if eps = serving(eps, rt.capability); len(eps) == 0 {
		return nil, nil, fmt.Errorf("gateway: model %q does not serve %s", model, rt.capability)
	}
	in, err := http.NewRequestWithContext(ctx, http.MethodPost, rt.path, http.NoBody)
	if err != nil {
		return nil, nil, err
	}
	// No client model name to keep, so every body is built for its engine.
	bodies, err := newBodyCache(nil, "", fields, false)
	if err != nil {
		return nil, nil, err
	}
	ranked, _ := g.rank(ctx, api, fields, in.Header, eps, false)
	_, resp, done, err := g.tryEngines(ctx, ranked, in, bodies)
	if err != nil {
		return nil, nil, fmt.Errorf("gateway: model %q: %w", model, err)
	}
	return resp, done, nil
}

// systemoneQuestion is a question as /v1/systemone takes it: exactly these
// three fields, anything else is a 400.
type systemoneQuestion struct {
	Type         string `json:"type"`
	Instructions string `json:"instructions"`
	Criteria     any    `json:"criteria"`
}

// Decide asks a ready deployment of model, which must serve decisions, the
// questions about text through /v1/systemone. It is meant for
// scheduler.Deps.Decide. The level keys of a score ("0", "1", ...) are
// turned back into level names, and a question without an answer is an
// error.
func (g *Gateway) Decide(ctx context.Context, model, text string, questions map[string]scheduler.Question) (map[string]scheduler.Answer, error) {
	if len(questions) == 0 {
		return nil, errors.New("gateway: decide needs at least one question")
	}
	qs := make(map[string]systemoneQuestion, len(questions))
	for id, q := range questions {
		switch {
		case len(q.Options) > 0 && len(q.Levels) == 0:
			// An empty description goes out as null, which the engine reads
			// as an option without criteria.
			criteria := make(map[string]*string, len(q.Options))
			for name, desc := range q.Options {
				if desc != "" {
					criteria[name] = &desc
				} else {
					criteria[name] = nil
				}
			}
			qs[id] = systemoneQuestion{Type: "choice", Instructions: q.Instructions, Criteria: criteria}
		case len(q.Levels) > 0 && len(q.Options) == 0:
			qs[id] = systemoneQuestion{Type: "score", Instructions: q.Instructions, Criteria: q.Levels}
		default:
			return nil, fmt.Errorf("gateway: question %q needs exactly one of options and levels", id)
		}
	}
	state, err := json.Marshal(text)
	if err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(qs)
	if err != nil {
		return nil, err
	}
	// No top-level instructions: dedicated decision checkpoints reject it.
	resp, done, err := g.call(ctx, APISystemOne, model, map[string]json.RawMessage{
		"state":     state,
		"questions": encoded,
	})
	if err != nil {
		return nil, err
	}
	defer done()
	return readDecisions(resp, questions)
}

func readDecisions(resp *http.Response, questions map[string]scheduler.Question) (map[string]scheduler.Answer, error) {
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, fmt.Errorf("gateway: read decisions: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("gateway: engine answered %d: %s", resp.StatusCode, strings.TrimSpace(string(body[:min(len(body), 200)])))
	}
	var out struct {
		Answers map[string]struct {
			Probabilities map[string]float64 `json:"probabilities"`
		} `json:"answers"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, fmt.Errorf("gateway: decode decisions: %w", err)
	}
	answers := make(map[string]scheduler.Answer, len(questions))
	for _, id := range slices.Sorted(maps.Keys(questions)) {
		q := questions[id]
		a := scheduler.Answer{}
		for key, p := range out.Answers[id].Probabilities {
			name := key
			if len(q.Levels) > 0 {
				i, err := strconv.Atoi(key)
				if err != nil || i < 0 || i >= len(q.Levels) {
					continue
				}
				name = q.Levels[i]
			}
			a[name] = p
		}
		if len(a) == 0 {
			return nil, fmt.Errorf("gateway: no answer to question %q", id)
		}
		answers[id] = a
	}
	return answers, nil
}

// ExplainRequest is a request to explain: what POST
// /admin/v1/scheduler/explain takes.
type ExplainRequest struct {
	// API defaults to APIChat.
	API string
	// Body is the request body; its model is ignored.
	Body map[string]json.RawMessage
	// Hints act like X-OOA-* headers and win over the body's metadata.
	Hints map[string]string
}

// Explanation is why the current strategy orders an "auto" request the way
// it does. Steps are text for people, not an interface.
type Explanation struct {
	Strategy string               `json:"strategy"`
	Steps    []scheduler.Step     `json:"steps"`
	Order    []ExplainedCandidate `json:"order"`
}

// ExplainedCandidate is one deployment in an Explanation's order. Node names
// are fine here because explanations are served only on the admin listener.
type ExplainedCandidate struct {
	Model        string `json:"model"`
	DeploymentID string `json:"deployment_id"`
	Cluster      string `json:"cluster"`
	Node         string `json:"node"`
}

var (
	// ErrUnknownAPI means ExplainRequest.API names no route.
	ErrUnknownAPI = errors.New("unknown api")
	// ErrNothingReady means no auto-eligible deployment serves the API.
	ErrNothingReady = errors.New("no deployment is ready for auto")
)

// Explain ranks req the way a real "auto" request is ranked (the same
// candidates, rank budget, panic guard and demotion of recently failed
// engines) without sending it anywhere. A strategy that implements
// scheduler.Explainer is asked through Explain, which must leave its state
// alone; any other is ranked with Rank and gives no steps.
func (g *Gateway) Explain(ctx context.Context, req ExplainRequest) (Explanation, error) {
	api := cmp.Or(req.API, APIChat)
	rt, ok := routes[api]
	if !ok {
		return Explanation{}, fmt.Errorf("%w %q", ErrUnknownAPI, api)
	}
	eps := g.state.Load().auto[rt.capability]
	if len(eps) == 0 {
		return Explanation{}, ErrNothingReady
	}
	fields := req.Body
	if fields == nil {
		fields = map[string]json.RawMessage{}
	}
	r := buildRequest(api, fields, nil)
	for k, v := range req.Hints {
		r.Hints[strings.ToLower(k)] = v
	}
	strat := *g.strategy.Load()
	ranked, steps, _ := g.rankAuto(ctx, strat, r, eps, candidates(eps), true)
	out := Explanation{Strategy: strat.Name(), Steps: steps, Order: []ExplainedCandidate{}}
	if out.Steps == nil {
		out.Steps = []scheduler.Step{}
	}
	for _, e := range demoteFailed(ranked) {
		out.Order = append(out.Order, ExplainedCandidate{Model: e.ModelName, DeploymentID: e.DeploymentID, Cluster: e.Cluster, Node: e.Node})
	}
	return out, nil
}
