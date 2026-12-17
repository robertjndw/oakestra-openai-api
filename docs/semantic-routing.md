# Design: semantic routing for `auto`

By default `auto` picks the least busy ready model among those marked eligible. The scheduler
strategy `semantic` first works out what a request is about, how hard it is and whether speed or
quality matters more, and then prefers the models that suit it. The idea comes from the [vLLM Semantic
Router](https://github.com/vllm-project/semantic-router). This version runs inside the gateway and
asks a decision model that is deployed like any other.

## Goals

- Send each `auto` chat request to a model suited to its topic, difficulty and shape (length, tools).
- Need no scheduler change when a model is deployed, removed or fails.
- Keep a conversation on its model unless its topic clearly changes, so the engine's prompt cache
  stays useful.
- Stay inside the existing extension point (`scheduler.Strategy`) and its fallbacks. A broken or
  slow classifier must never fail a request.
- Let an admin see why a request went where it did.

## Non-goals

- Blocking requests (jailbreak, PII). A strategy can only rank, not reject; that is a separate
  change to the gateway.
- Semantic caching, memory or RAG.
- Rewriting requests, for example toggling reasoning per request.
- Running the vLLM Semantic Router itself (see [Alternatives](#alternatives-considered)).

## How `auto` works today

For `"model": "auto"` the gateway collects the ready deployments of auto-eligible models that serve
the route, builds a `scheduler.Request` (messages, tool use, a token estimate, `X-OOA-*` hints) and
calls `Strategy.Rank` with a 2 second budget. It sends the request to the first candidate and
fails over down the ranked list. An error, a timeout or an empty result falls back to
least-inflight. The routable set is replaced through `gateway.SetEndpoints` whenever a deployment
or a model changes, so `Rank` always sees the current state. See [scheduler.md](scheduler.md).

## Overview

```
request (model "auto")
  -> candidates: ready, auto-eligible, serve the route          (gateway)
  -> recall the conversation: the answers so far, model         (strategy, in memory)
  -> classify the newest user message, if that can matter       (strategy -> Deps.Decide -> decision model)
  -> order: fit, domain under the load limit, rules, speed or quality, difficulty, same model,
     least-inflight
  -> gateway sends and fails over down the order                (gateway)
```

What a model is good at is a label on the model. The scheduler setting holds the domain names and
descriptions, the classifier's name, a few numbers and the rules, so a new model needs no change
there.

## Model labels

Models have free-form `labels` (`map[string]string`), editable while the model is deployed. The
strategy reads:

| Label | Value | Meaning |
|---|---|---|
| `domains` | comma-separated domain names, e.g. `code,math` | What the model is good at. A model without it counts as the default domain. |
| `tier` | `small` or `large` | Easy prompts prefer `small`. Hard ones, and ones that favour quality, prefer `large`. Optional. |
| `speed` | `fast` or `slow` | Overrides the [measured speed](#measured-speed). Optional. |
| any other | any | Matched by rule preferences (`region=eu`, ...). |

Domain names are `[a-z0-9-]+`. Labels are trimmed and lowercased when read, and invalid names are
ignored. A domain the setting does not describe still works; the classifier just gets no
description for it, and the routing preview warns.

Context length and tool support are not labels: the gateway knows both from the engine.

## Scheduler setting

Selected under **Settings > Routing** as Best match (strategy `semantic`), stored in the existing `scheduler`
setting as `{strategy, config}`:

```json
{
  "classifier": "clef-flash",
  "default_domain": "general",
  "min_probability": 0.5,
  "switch_probability": 0.8,
  "max_inflight": 8,
  "classify_timeout_ms": 1000,
  "classify_chars": 2000,
  "domains": {
    "code":    "programming, debugging, shell commands, code review",
    "math":    "calculations, proofs, statistics",
    "legal":   "contracts, regulations, compliance",
    "general": "everything else"
  },
  "rules": [
    {"when": {"tokens_over": 4000},            "prefer": {"speed": "fast"}},
    {"when": {"hint": {"priority": "low"}},    "prefer": {"tier": "small"}},
    {"when": {"keywords": ["urgent", "asap"]}, "prefer": {"speed": "fast"}}
  ]
}
```

| Field | Default | Meaning |
|---|---|---|
| `classifier` | `""` | Name of a model that serves `decisions`. Empty disables classification; everything else still applies. |
| `default_domain` | `general` | Domain for models without a `domains` label and for new chats the classifier is unsure about. |
| `min_probability` | `0.5` | 0 to 1. Below this, an answer about a new chat is ignored. |
| `switch_probability` | `0.8` | 0 to 1. A running chat changes domain, difficulty or priority only at this probability or higher. |
| `max_inflight` | `8` | Requests in flight at which a deployment loses its domain preference. 0 means no limit. |
| `classify_timeout_ms` | `1000` | 50 to 1500. Stays below the gateway's 2 second rank budget so a slow classifier still leaves time to rank. |
| `classify_chars` | `2000` | 100 to 20000 characters of the prompt the classifier sees. A longer message keeps its first and last halves of that budget. |
| `domains` | `{}` | Domain name to description, at most 26. The descriptions become the classifier's criteria. |
| `rules` | `[]` | Applied in order; earlier rules weigh more. |

The default numbers are guesses and have not been tuned on real traffic. An empty or `null` config means all defaults,
which is what `OOA_SCHEDULER=semantic` starts with. Unknown fields are rejected, so a typo is an
error.

Rule conditions, all of which must hold when several are given:

| Condition | Holds when |
|---|---|
| `tokens_over: N` | `Request.ApproxTokens > N` |
| `tools: bool` | `Request.Tools` equals the value |
| `hint: {k: v}` | every `Request.Hints[k] == v` (from `X-OOA-<k>` headers or body `metadata`) |
| `keywords: [...]` | any keyword occurs in the last user message, case-insensitive, on word boundaries |

`prefer` is a label selector: a candidate matches when it has every listed label with that value.
A rule needs at least one condition and one preference.

The factory validates the shape only (types, ranges, domain name syntax). It cannot check the
setting against models, because models come and go; the [routing preview](#routing-preview) does
that live.

## Ranking

If `Request.API` is not `chat.completions` or `completions`, the order is `RankLeastInflight(c)`:
topics mean nothing for embeddings or decisions. Otherwise `Rank` starts from
`RankLeastInflight(c)` and sorts it stably by these keys, the first being the most important:

1. **Fit.** A candidate that reports a context length smaller than `ApproxTokens + MaxTokens`, or
   lacks the `tools` feature when the request declares tools, goes last. The token count is an
   estimate and some engines report nothing, so this demotes instead of dropping. An unknown
   context length counts as fitting.
2. **Domain, under the limit.** Candidates that cover the chosen domain and have fewer than
   `max_inflight` requests in flight come first. At the limit a deployment competes with all the
   others on the remaining keys.
3. **Rules** that hold, in order: matches the `prefer` selector, first.
4. **Speed or quality.** `speed` puts fast deployments first, then those of unknown speed, then
   slow ones. `quality` puts `tier=large` first. With `balanced` or unknown the difficulty
   decides.
5. **Difficulty.** `hard` puts `tier=large` first, `easy` puts `tier=small` first, `medium` and
   unknown change nothing.
6. **Same model** as the conversation's previous turn: the same deployment, since the prompt cache
   lives in one engine, if it is below `max_inflight`.

Nothing is dropped, so the gateway can always fail over.

The classifier is not excluded from the candidates. A dedicated checkpoint never serves chat, and a
small generative model that serves both may be the only general model; "eligible for auto" controls
whether it gets chat traffic.

### Measured speed

The gateway times each chat and text completion it relays: tokens per second after the first token
for a stream, over the whole request otherwise. It keeps a moving average per deployment, so load
and hardware count. Answers under 16 tokens are ignored. A speed counts after 3 answers and expires
30 minutes after the last one; a restart starts empty.

Speeds are compared among the candidates that tie on fit and domain, so a small general model does
not make every code model look slow. At 80% of the fastest or more a deployment is fast, below that
slow. With fewer than two measured candidates the speed is unknown. A model with a `speed` label is
left out of the comparison.

## Classification

One `/v1/systemone` request carries up to three questions:

- `domain`, a choice among the **active domains**: the union of the candidates' domains. Only
  domains some ready model covers are offered. vLLM allows 26 options by default, so at most 26 are
  sent, domains the setting describes first, then by name. It is asked only when at least two
  candidates cover different sets of domains.
- `difficulty`, a score over `easy`, `medium`, `hard`. The level with the highest probability
  counts. It is asked only when the candidates do not all have the same `tier`.
- `priority`, a choice between `speed`, `balanced` and `quality`: whether a quick answer is enough
  or a careful one is worth waiting for. It is asked only when the candidates differ in `tier` or in
  speed. A client that knows better can send a hint such as `X-OOA-Priority: speed`, matched by a
  rule that prefers `speed=fast` or `tier=small`; rules come first, and they see labels only, not
  measured speeds.

A request for which no question matters, or whose newest user message has no text, makes no
call. The text is the newest user message (for `completions`, the prompt); the system prompt is
left out because it is often long and the same for every topic.

For a new chat, an answer below `min_probability` gives `default_domain`, no difficulty and no
priority. It is remembered as unknown, so the next turn still counts as a new chat instead of being
held on the default by `switch_probability`.

### Conversations

The strategy remembers domain, difficulty, priority and the deployment it ranked first, under a hash
of the system, developer and user messages up to the newest user message. The next turn finds it by
hashing the same messages without its own newest one, so clients do not have to send a conversation
id.

- **Same key:** a retry, or a tool loop (only assistant and tool messages were added), reuses the
  result without a call. An answer that is missing, or a domain that is no longer active, is asked
  again.
- **Next turn:** classified, but domain, difficulty and priority each change only at
  `switch_probability`. A remembered domain that is no longer active does not count; the turn is
  treated as a new chat.
- Entries live for 30 minutes after their last use, at most 10000 of them, least recently used out
  first. Only hashes are kept, never prompt text. A restart or a saved setting starts empty, and the
  next turn is classified as a new chat.

### Failures

On an error or timeout the remembered answers apply, else `default_domain` and no difficulty or
priority. The classifier is then skipped for 15 seconds, so an outage does not cost every request
the timeout. A cancelled client request does not count as a failure. The outage is logged once when
it starts and once when it ends.

### `Deps.Decide`

`Deps.Complete` asks for free text, which a strategy then has to parse. Decision models answer with
a probability per option, which is what routing needs:

```go
// Question is one question to a decision model. Exactly one of Options and
// Levels is set.
type Question struct {
	Instructions string
	// Options makes it a choice: name to description, which may be empty.
	Options map[string]string
	// Levels makes it a score: the level names, lowest first.
	Levels []string
}

// Answer maps each option or level name to its probability.
type Answer map[string]float64

// Best returns the most likely name and its probability.
func (a Answer) Best() (name string, p float64)

// In Deps. Decide asks a deployed model that serves decisions about text. The
// answers are keyed like questions. May be nil in tests.
Decide func(ctx context.Context, model, text string, questions map[string]Question) (map[string]Answer, error)
```

`gateway.Decide` works like `gateway.Complete`: it picks a ready deployment of the model that serves
`decisions` (least-inflight), sends the request and records no usage. It turns the 0-based level
keys of a score back into names and returns an error when an answer is missing.

```json
{
  "model": "clef-flash",
  "state": "<newest user message, shortened>",
  "questions": {
    "domain": {
      "type": "choice",
      "instructions": "Which topic is this request about?",
      "criteria": {"code": "programming, debugging, ...", "general": "everything else", "legal": null}
    },
    "difficulty": {
      "type": "score",
      "instructions": "How hard is this request to answer well?",
      "criteria": ["easy", "medium", "hard"]
    },
    "priority": {
      "type": "choice",
      "instructions": "What matters more for this request, a fast answer or a high quality one?",
      "criteria": {"speed": "a quick answer is enough: ...", "balanced": "...", "quality": "..."}
    }
  }
}
```

`/v1/systemone` because dedicated checkpoints (Clef, Decision 3.0) answer only that route, and
generative models answer it too. There is no top-level `instructions`, because Clef and Decision
3.0 reject it.

### Choosing a classifier

Any model that serves `decisions`: a dedicated checkpoint such as Clef-Flash, or a small generative
model that also serves `decisions`. Run it on a GPU. The vLLM Semantic Router documents a median of
about 4 seconds for its decision model on 4 CPUs against 0.25 seconds on an MI300X, so on a CPU
expect most calls to time out. The user deploys it like any model.

## Dynamic models

The strategy holds no list of models. Everything below follows from `SetEndpoints` replacing the
routable set and `Rank` being called per request.

| Event | Effect |
|---|---|
| A model with `domains=legal` becomes ready | `legal` joins the active domains on the next request; legal prompts go to it. No setting change. |
| That model fails or is removed | `legal` leaves the active domains; legal prompts are classified among the rest. |
| A model without `domains` becomes ready | It counts as the default domain and gets general traffic. |
| A second deployment of an existing model | More candidates; least-inflight spreads the load within the domain. |
| Labels are edited on a deployed model | Effective on the next `SetEndpoints`, which the edit triggers. |
| A request races a change | It is ranked against the set it saw; failover covers a candidate that just went away. |
| The classifier is not deployed, not ready or too slow | See [Failures](#failures). |
| The classifier is replaced | Deploy the new one, change `classifier`. |

## Admin API and UI

### Labels in the model dialog

The model dialog has a **Good at** field for `domains` that suggests the domains from the scheduler
setting, **Size** and **Speed** fields for `tier` and `speed`, and an editor for any other label.
All stay editable while the model is deployed.

### Routing preview

Under **Settings > Routing**, when Best match (`semantic`) is selected, the form is checked live
against data the page already loads (models, deployments, the setting). The dashboard calls domains
topics. It shows:

- a setup list on top: whether the classifier is chosen, exists, serves `decisions` and is ready,
  whether every topic has a ready model, and whether ready models name topics;
- under each topic, the ready models that cover it;
- below the topics, those a model names but the setting does not describe;
- on a rule, that its `prefer` matches no ready model.

The form sends a strategy only its own config, so switching strategies never carries one's config
into another.

### Explain

`POST /admin/v1/scheduler/explain` on the admin listener, admins only, runs the current strategy for
a request without sending it to a chat model. `api` defaults to `chat.completions`, `hints` is
optional, and the body's `model` is ignored:

```json
{"api": "chat.completions", "body": {"messages": [...]}, "hints": {"priority": "low"}}
```
```json
{
  "strategy": "semantic",
  "steps": [
    {"name": "Domain",     "detail": "legal (0.87), asked clef-flash in 140 ms"},
    {"name": "Difficulty", "detail": "hard (0.71)"},
    {"name": "Rule 1",     "detail": "does not apply"}
  ],
  "order": [{"model": "saul-7b", "deployment_id": "d_...", "cluster": "c1", "node": "gpu-1"}]
}
```

Step names and details are text for people, not an interface. It consults the classifier and reads
the conversation memory, but changes neither the memory nor the failure state. With nothing ready it
answers 503. If the strategy fails, a `Fallback` step says why. For a strategy that cannot explain
itself `steps` is empty and `order` is still filled in. Other strategies can implement the same
optional interface:

```go
// Explainer is a Strategy that can say why it ranks the way it does. Explain
// must have no side effects on later Rank calls.
type Explainer interface {
	Explain(ctx context.Context, r Request, c []Candidate) (ranked []Candidate, steps []Step, err error)
}

type Step struct {
	Name   string `json:"name"`
	Detail string `json:"detail"`
}
```

The playground offers admins "Why this model?" on an `auto` answer, which explains the request that
produced it. Load may have changed since, so the order can differ from what happened. Node names are
fine here because this is the admin listener.

## Observability

- A debug log line per ranked request: domain, difficulty, priority, classifier latency, whether it
  was remembered. Never prompt text.
- With `OOA_DEBUG_HEADERS=true`, `X-OOA-Route` carries the domain, difficulty and priority next to
  the existing `X-OOA-Model`, for example `domain=code difficulty=hard priority=quality`. The
  strategy passes it through `Request.Note`, a `func(string)` that may be nil. Without the flag
  nothing about routing appears on `/v1`.

## Alternatives considered

**vLLM Semantic Router in front of the gateway.** It is a complete OpenAI-compatible proxy with its
own listeners, keys and static backends. Clients would see two endpoints, our usage and quotas
would see its key instead of each user's, and its backend list would have to be synced on every
deployment change.

**vLLM Semantic Router as an oracle behind a strategy.** It has no dry-run endpoint for chat
routing, so `Rank` would have to send the request to it with backends pointed at a sink and read
`x-vsr-selected-model`. That is fragile, its default decision model wants about 12 GiB of memory
outside Oakestra's placement, and its configuration is pre-1.0 and has changed incompatibly
between releases. It may still be worth a documented recipe for users who already run it.

**Central decisions with label selectors**, as in the vLLM Semantic Router. Every model with a new
specialty would need a setting change.

## Not included

- Usage records do not carry the domain, so there is no per-domain view on the Usage page.
- Catalog entries do not suggest `domains`: their `use_cases` (chat, reasoning, tool calls) are not
  topics.
- The gateway's 2 second rank budget is not a setting.
