# Scheduler strategies

A strategy decides where requests for the model `auto` go. Two are built in:

- `least-inflight` (the default): the ready deployment with the fewest requests in flight, then the
  lowest recent time to first byte.
- `semantic`: asks a decision model you deploy what a chat request is about, how hard it is and
  whether speed or quality matters more, and prefers the models labelled for that. The design is in
  [semantic-routing.md](semantic-routing.md).

## Semantic routing

Select Best match (`semantic`) under **Settings > Routing** (or `OOA_SCHEDULER=semantic` before the first
start, which starts with the default config). Then:

1. Deploy a model that serves `decisions` (a dedicated checkpoint such as Clef-Flash, ideally on a
   GPU) and put its name in `classifier`. Without a classifier the domain is always
   `default_domain`, but rules, fit and stickiness still apply.
2. Label the chat models: `domains=code,math` for what a model is good at (a model without it counts
   as `default_domain`), optionally `tier=small` or `tier=large`, and any labels your rules prefer.
   Speed is measured; `speed=fast` or `speed=slow` overrides it.
3. Describe the domains in the config so the classifier knows what they mean.

```json
{
  "classifier": "clef-flash",
  "default_domain": "general",
  "min_probability": 0.5,
  "switch_probability": 0.8,
  "max_inflight": 8,
  "classify_timeout_ms": 1000,
  "classify_chars": 2000,
  "domains": {"code": "programming, debugging", "legal": "contracts, regulations", "general": "everything else"},
  "rules": [{"when": {"tokens_over": 4000}, "prefer": {"speed": "fast"}}]
}
```

`null`, an empty config and `{}` all mean the defaults shown here (with no classifier, no domains
and no rules). Unknown fields are rejected. The ranges, the rule conditions and the ranking order
are in [semantic-routing.md](semantic-routing.md#scheduler-setting).

For chat and text completions the order is: candidates that fit (context length, tool support)
first, then those that cover the chosen domain while below `max_inflight`, then the rules in order,
then the faster or the larger models when the request favours speed or quality, then the tier for
the difficulty, then the deployment that served the conversation's previous turn,
then least-inflight. Nothing is dropped, so failover still works. Embeddings and decision requests
use least-inflight. A failing classifier is skipped for 15 seconds and never fails a request.

`POST /admin/v1/scheduler/explain` (admins only) shows why the current strategy would order a
request the way it does, without sending it:

```sh
curl -X POST http://<admin>/admin/v1/scheduler/explain -H "Content-Type: application/json" \
  -d '{"api": "chat.completions", "body": {"messages": [{"role": "user", "content": "Is this NDA valid?"}]}, "hints": {"priority": "low"}}'
```

It answers `{"strategy", "steps": [{"name", "detail"}], "order": [{"model", "deployment_id",
"cluster", "node"}]}`, 503 when nothing is ready, and an empty `steps` for a strategy that cannot
explain itself. With `OOA_DEBUG_HEADERS=true`, `/v1` answers to `auto` carry `X-OOA-Route` with the
chosen domain and difficulty.

## Writing a custom strategy

A strategy decides where requests for the model `auto` go. Strategies live in
`internal/scheduler`, which imports only the standard library. To add one, create a file there,
implement `Strategy` and call `Register` from `init`. The gateway and the admin API do not need to
change.

```go
package scheduler

import (
	"context"
	"encoding/json"
	"strings"
)

func init() {
	Register("tiered", func(cfg json.RawMessage, d Deps) (Strategy, error) {
		var c struct {
			Classifier string `json:"classifier"` // name of a deployed model
		}
		if err := json.Unmarshal(cfg, &c); err != nil {
			return nil, err
		}
		return &tiered{classifier: c.Classifier, deps: d}, nil
	})
}

type tiered struct {
	classifier string
	deps       Deps
}

func (*tiered) Name() string { return "tiered" }

// Short prompts go to models labelled tier=small. A decision model decides the rest.
func (s *tiered) Rank(ctx context.Context, r Request, c []Candidate) ([]Candidate, error) {
	tier := "small"
	if r.ApproxTokens > 500 && len(r.Messages) > 0 {
		answer, err := s.deps.Complete(ctx, s.classifier, []Message{
			{Role: "system", Content: "Answer with one word: small or large."},
			{Role: "user", Content: r.Messages[len(r.Messages)-1].Content},
		})
		if err != nil {
			return nil, err // the gateway falls back to least-inflight
		}
		tier = strings.TrimSpace(answer)
	}
	var matching []Candidate
	for _, cand := range c {
		if cand.Labels["tier"] == tier {
			matching = append(matching, cand)
		}
	}
	return RankLeastInflight(matching), nil
}
```

`Candidate.Labels` are the labels of the model (set with `PATCH /admin/v1/models/{id}`, see
[models.md](models.md#engine-command)); `Candidate.InFlight` and `TTFT` are a snapshot of live
numbers taken for this request, and `TokensPerSecond` is how fast it recently generated output (0
when unknown). `Candidate.MaxModelLen` is the engine's context length (0 when it
reports none) and `Candidate.Features` what it accepts beyond its routes (`tools`, `reasoning`).

`Deps.Complete` runs a non-streaming chat completion on a ready model of your choice.
`Deps.Decide` asks a ready model that serves decisions questions about a text through
`/v1/systemone` and returns a probability per option or level (`scheduler.Answer`, with `Best()`
for the most likely one); a `Question` with `Options` is a choice, one with `Levels` a score.
Requests either sends are not recorded as usage. `Request.Note`, when not nil, passes a short
routing summary to the `X-OOA-Route` debug header. A strategy that also implements
`scheduler.Explainer` gets its steps shown by the explain endpoint; `Explain` must not change state
that later `Rank` calls see.

`Rank` returns candidates best first and may drop some; an error or an empty result makes the
gateway use `least-inflight`, and a call is cut off after 2 seconds. `Rank` must not modify its
input.

Select it by name under **Settings > Routing**, or set `OOA_SCHEDULER=tiered` before the first start
(afterwards the stored setting wins). The strategy's JSON config is handed to the factory as `cfg`.
Add a test next to the file; strategies are plain functions over `Request` and `Candidate`.
