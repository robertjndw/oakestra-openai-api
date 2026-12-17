package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-openai-api/internal/scheduler"
)

// judgeEngine answers /v1/systemone like vLLM: per question the
// probabilities that answer returns, levels of a score keyed "0", "1", ...
func judgeEngine(t *testing.T, answer func(questions map[string]any) map[string]map[string]float64) *engine {
	var e *engine
	e = newEngine(t, func(w http.ResponseWriter, _ *http.Request) {
		// newEngine has read the body already.
		body, _, _ := e.last()
		questions, _ := body["questions"].(map[string]any)
		answers := map[string]any{}
		for id, probs := range answer(questions) {
			answers[id] = map[string]any{"probabilities": probs}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"object": "structured_decision", "answers": answers})
	})
	return e
}

func TestDecide(t *testing.T) {
	judge := judgeEngine(t, func(map[string]any) map[string]map[string]float64 {
		return map[string]map[string]float64{
			"domain":     {"legal": 0.8, "code": 0.2},
			"difficulty": {"0": 0.1, "1": 0.2, "2": 0.7, "9": 0.5},
		}
	})
	log := &usageLog{}
	g := newGateway(t, Options{Usage: log})
	g.SetEndpoints([]Endpoint{decisionEndpoint("j1", "judge", judge, CapabilityDecisions)})

	qs := map[string]scheduler.Question{
		"domain":     {Instructions: "Which topic?", Options: map[string]string{"code": "programming", "legal": ""}},
		"difficulty": {Instructions: "How hard?", Levels: []string{"easy", "medium", "hard"}},
	}
	got, err := g.Decide(t.Context(), "judge", "is this contract valid?", qs)
	if err != nil {
		t.Fatal(err)
	}
	if got["domain"]["legal"] != 0.8 || len(got["difficulty"]) != 3 || got["difficulty"]["hard"] != 0.7 {
		t.Fatalf("answers = %v", got)
	}
	body, hdr, uri := judge.last()
	if uri != "/v1/systemone" || body["model"] != "judge" || body["state"] != "is this contract valid?" || hdr.Get("Authorization") != "Bearer engine-j1" {
		t.Fatalf("uri %s body %v", uri, body)
	}
	if _, ok := body["instructions"]; ok {
		t.Fatal("top-level instructions sent; decision checkpoints reject them")
	}
	raw, _ := json.Marshal(body["questions"])
	want := `{"difficulty":{"criteria":["easy","medium","hard"],"instructions":"How hard?","type":"score"},` +
		`"domain":{"criteria":{"code":"programming","legal":null},"instructions":"Which topic?","type":"choice"}}`
	if string(raw) != want {
		t.Fatalf("questions = %s", raw)
	}
	if len(log.all()) != 0 {
		t.Fatal("Decide recorded usage")
	}
	waitInflightZero(t, g)

	if _, err := g.Decide(t.Context(), "judge", "x", map[string]scheduler.Question{"other": {Levels: []string{"a", "b"}}}); err == nil || !strings.Contains(err.Error(), `"other"`) {
		t.Fatalf("missing answer: err = %v", err)
	}
	if _, err := g.Decide(t.Context(), "judge", "x", map[string]scheduler.Question{"q": {}}); err == nil {
		t.Fatal("a question without options or levels was sent")
	}
	if _, err := g.Decide(t.Context(), "judge", "x", nil); err == nil {
		t.Fatal("no questions accepted")
	}
	chat := newEngine(t, nil)
	g.SetEndpoints([]Endpoint{endpointFor("c1", "llama", chat)})
	if _, err := g.Decide(t.Context(), "llama", "x", qs); err == nil || !strings.Contains(err.Error(), "decisions") {
		t.Fatalf("chat-only model: err = %v", err)
	}
	if _, err := g.Decide(t.Context(), "missing", "x", qs); err == nil {
		t.Fatal("missing model accepted")
	}
	bad := newEngine(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotImplemented) })
	g.SetEndpoints([]Endpoint{decisionEndpoint("j2", "judge", bad, CapabilityDecisions)})
	if _, err := g.Decide(t.Context(), "judge", "x", qs); err == nil || !strings.Contains(err.Error(), "501") {
		t.Fatalf("err = %v", err)
	}
	waitInflightZero(t, g)
}

func TestCandidatesCarryContextAndFeatures(t *testing.T) {
	a := newEngine(t, nil)
	g := newGateway(t, Options{})
	ep := endpointFor("d1", "llama", a)
	ep.MaxModelLen, ep.Features = 8192, []string{"reasoning", "tools"}
	g.SetEndpoints([]Endpoint{ep})
	var seen []scheduler.Candidate
	g.SetStrategy(fnStrategy(func(_ context.Context, _ scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
		seen = c
		return c, nil
	}))
	if rec := do(t, g, "POST", "/v1/chat/completions", `{"model":"auto","messages":[]}`); rec.Code != 200 {
		t.Fatal(rec.Body)
	}
	if len(seen) != 1 || seen[0].MaxModelLen != 8192 || !slices.Equal(seen[0].Features, []string{"reasoning", "tools"}) {
		t.Fatalf("candidates = %+v", seen)
	}
}

func TestRouteHeaderOnlyWithDebugHeaders(t *testing.T) {
	a := newEngine(t, nil)
	noting := fnStrategy(func(_ context.Context, r scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
		if r.Note != nil {
			r.Note("domain=code difficulty=hard")
		}
		return c, nil
	})
	for _, debug := range []bool{true, false} {
		g := newGateway(t, Options{DebugHeaders: debug})
		g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", a)})
		g.SetStrategy(noting)
		rec := do(t, g, "POST", "/v1/chat/completions", `{"model":"auto","messages":[]}`)
		want := ""
		if debug {
			want = "domain=code difficulty=hard"
		}
		if got := rec.Header().Get("X-OOA-Route"); got != want {
			t.Fatalf("debug=%v: X-OOA-Route = %q", debug, got)
		}
		if rec := do(t, g, "POST", "/v1/chat/completions", chatBody); rec.Header().Get("X-OOA-Route") != "" {
			t.Fatal("explicit model got a route header")
		}
	}
}

// A strategy the gateway gave up on keeps running and may call Note while
// the response is written. That must not race (run with -race) and must not
// show up in the response.
func TestRouteNoteAfterRankBudget(t *testing.T) {
	a := newEngine(t, nil)
	g := newGateway(t, Options{DebugHeaders: true, RankTimeout: 20 * time.Millisecond})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", a)})
	finished := make(chan struct{})
	g.SetStrategy(fnStrategy(func(ctx context.Context, r scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
		defer close(finished)
		<-ctx.Done()
		for range 1000 {
			r.Note("domain=late")
		}
		return c, nil
	}))
	rec := do(t, g, "POST", "/v1/chat/completions", `{"model":"auto","messages":[]}`)
	<-finished
	if rec.Code != 200 || rec.Header().Get("X-OOA-Route") != "" {
		t.Fatalf("code %d, route %q", rec.Code, rec.Header().Get("X-OOA-Route"))
	}
}

type explainingStrategy struct{ fnStrategy }

func (explainingStrategy) Name() string { return "explaining" }

func (e explainingStrategy) Explain(ctx context.Context, r scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, []scheduler.Step, error) {
	out, err := e.fnStrategy(ctx, r, c)
	return out, []scheduler.Step{{Name: "Hint", Detail: r.Hints["priority"]}}, err
}

func TestExplain(t *testing.T) {
	a, b := newEngine(t, nil), newEngine(t, nil)
	g := newGateway(t, Options{RankTimeout: 50 * time.Millisecond})
	if _, err := g.Explain(t.Context(), ExplainRequest{}); !errors.Is(err, ErrNothingReady) {
		t.Fatalf("err = %v", err)
	}
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", a), endpointFor("d2", "other", b)})
	if _, err := g.Explain(t.Context(), ExplainRequest{API: "images"}); !errors.Is(err, ErrUnknownAPI) {
		t.Fatalf("err = %v", err)
	}
	if _, err := g.Explain(t.Context(), ExplainRequest{API: APIEmbeddings}); !errors.Is(err, ErrNothingReady) {
		t.Fatalf("embeddings with only chat models: err = %v", err)
	}

	// least-inflight cannot explain itself: no steps, order filled in.
	g.state.Load().byModel["llama"][0].inflight.Store(2)
	ex, err := g.Explain(t.Context(), ExplainRequest{Body: map[string]json.RawMessage{"messages": json.RawMessage(`[]`)}})
	if err != nil || ex.Strategy != scheduler.LeastInflight || len(ex.Steps) != 0 || ex.Steps == nil || len(ex.Order) != 2 || ex.Order[0].DeploymentID != "d2" {
		t.Fatalf("explanation = %+v, %v", ex, err)
	}
	if ex.Order[1] != (ExplainedCandidate{Model: "llama", DeploymentID: "d1", Cluster: "c1", Node: "node-d1"}) {
		t.Fatalf("order = %+v", ex.Order)
	}

	pickD1 := func(_ context.Context, _ scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
		for _, x := range c {
			if x.DeploymentID == "d1" {
				return []scheduler.Candidate{x}, nil
			}
		}
		return nil, nil
	}
	g.SetStrategy(explainingStrategy{pickD1})
	ex, _ = g.Explain(t.Context(), ExplainRequest{
		Body:  map[string]json.RawMessage{"metadata": json.RawMessage(`{"priority":"high"}`)},
		Hints: map[string]string{"Priority": "low"},
	})
	if len(ex.Steps) != 1 || ex.Steps[0].Detail != "low" || len(ex.Order) != 1 || ex.Order[0].DeploymentID != "d1" {
		t.Fatalf("explanation = %+v; hints must win over metadata", ex)
	}

	// A recently failed engine goes last, as for a real request.
	g.state.Load().byModel["llama"][0].failedAt.Store(time.Now().UnixNano())
	g.SetStrategy(fnStrategy(func(_ context.Context, _ scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
		return c, nil
	}))
	if ex, _ = g.Explain(t.Context(), ExplainRequest{}); len(ex.Order) != 2 || ex.Order[1].DeploymentID != "d1" || len(ex.Steps) != 0 {
		t.Fatalf("explanation = %+v", ex)
	}

	for name, s := range map[string]fnStrategy{
		"panic": func(context.Context, scheduler.Request, []scheduler.Candidate) ([]scheduler.Candidate, error) {
			panic("bad")
		},
		"timeout": func(context.Context, scheduler.Request, []scheduler.Candidate) ([]scheduler.Candidate, error) {
			time.Sleep(200 * time.Millisecond)
			return nil, nil
		},
	} {
		g.SetStrategy(explainingStrategy{s})
		ex, err := g.Explain(t.Context(), ExplainRequest{})
		if err != nil || len(ex.Order) != 2 || len(ex.Steps) != 1 || ex.Steps[0].Name != "Fallback" {
			t.Fatalf("%s: explanation = %+v, %v", name, ex, err)
		}
	}
}

// An "auto" chat request is classified by a deployed decision model through
// Gateway.Decide and lands on the model labelled for its domain.
func TestAutoRoutesByDomainEndToEnd(t *testing.T) {
	judge := judgeEngine(t, func(map[string]any) map[string]map[string]float64 {
		return map[string]map[string]float64{"domain": {"legal": 0.9, "code": 0.05, "general": 0.05}}
	})
	coder, saul, general := newEngine(t, nil), newEngine(t, nil), newEngine(t, nil)
	g := newGateway(t, Options{DebugHeaders: true})
	judgeEP := decisionEndpoint("j", "judge", judge, CapabilityDecisions)
	coderEP, saulEP := endpointFor("c", "coder", coder), endpointFor("s", "saul", saul)
	coderEP.Labels = map[string]string{"domains": "code"}
	saulEP.Labels = map[string]string{"domains": "legal"}
	g.SetEndpoints([]Endpoint{judgeEP, coderEP, saulEP, endpointFor("g", "general", general)})

	strat, err := scheduler.New(scheduler.Semantic, json.RawMessage(`{"classifier":"judge"}`),
		scheduler.Deps{Decide: g.Decide, Logger: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	g.SetStrategy(strat)

	body := `{"model":"auto","messages":[{"role":"system","content":"be brief"},{"role":"user","content":"Is this NDA enforceable?"}]}`
	rec := do(t, g, "POST", "/v1/chat/completions", body)
	if rec.Code != 200 || saul.hits.Load() != 1 || coder.hits.Load()+general.hits.Load() != 0 {
		t.Fatalf("code %d, saul %d, coder %d, general %d", rec.Code, saul.hits.Load(), coder.hits.Load(), general.hits.Load())
	}
	if got, _, _ := saul.last(); got["model"] != "saul" {
		t.Fatalf("model = %v", got["model"])
	}
	if rec.Header().Get("X-OOA-Model") != "saul" || rec.Header().Get("X-OOA-Route") != "domain=legal" {
		t.Fatalf("headers = %v", rec.Header())
	}
	sent, _, _ := judge.last()
	if sent["state"] != "Is this NDA enforceable?" {
		t.Fatalf("classifier saw %v", sent["state"])
	}
	if qs, _ := sent["questions"].(map[string]any); len(qs) != 1 || qs["domain"] == nil {
		t.Fatalf("questions = %v", sent["questions"])
	}

	// A retry is answered from memory.
	if rec := do(t, g, "POST", "/v1/chat/completions", body); rec.Code != 200 || saul.hits.Load() != 2 || judge.hits.Load() != 1 {
		t.Fatalf("retry: saul %d, judge %d", saul.hits.Load(), judge.hits.Load())
	}

	ex, err := g.Explain(t.Context(), ExplainRequest{Body: map[string]json.RawMessage{
		"messages": json.RawMessage(`[{"role":"user","content":"Draft a lease"}]`),
	}})
	if err != nil || ex.Strategy != scheduler.Semantic || len(ex.Order) != 3 || ex.Order[0].Model != "saul" || len(ex.Steps) == 0 {
		t.Fatalf("explanation = %+v, %v", ex, err)
	}
	waitInflightZero(t, g)
}

func TestSpeedEstimate(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	var s speed
	s.observe(5, time.Millisecond, now) // too short to count
	for range 2 {
		s.observe(100, time.Second, now)
	}
	if got := s.tokensPerSecond(now); got != 0 {
		t.Fatalf("speed after 2 answers = %v", got)
	}
	s.observe(200, time.Second, now)
	if got := s.tokensPerSecond(now); math.Abs(got-130) > 1e-9 {
		t.Fatalf("speed = %v, want 130", got)
	}
	later := now.Add(speedTTL)
	if got := s.tokensPerSecond(later); got != 0 {
		t.Fatalf("stale speed = %v", got)
	}
	// The old estimate does not leak into a fresh one.
	for range minSpeedSamples {
		s.observe(50, time.Second, later)
	}
	if got := s.tokensPerSecond(later); got != 50 {
		t.Fatalf("speed after a pause = %v, want 50", got)
	}
}

func TestCandidatesCarryMeasuredSpeed(t *testing.T) {
	a := newEngine(t, func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(10 * time.Millisecond)
		_, _ = w.Write([]byte(`{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":40}}`))
	})
	g := newGateway(t, Options{})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", a)})
	var got float64
	g.SetStrategy(fnStrategy(func(_ context.Context, _ scheduler.Request, c []scheduler.Candidate) ([]scheduler.Candidate, error) {
		got = c[0].TokensPerSecond
		return c, nil
	}))
	for i := range minSpeedSamples + 1 {
		if i > 0 && got != 0 {
			t.Fatalf("speed %v after %d answers", got, i-1)
		}
		if rec := do(t, g, "POST", "/v1/chat/completions", `{"model":"auto","messages":[]}`); rec.Code != 200 {
			t.Fatal(rec.Body)
		}
	}
	// 40 tokens in at least 10 ms.
	if got <= 0 || got > 4000 {
		t.Fatalf("speed = %v", got)
	}
}
