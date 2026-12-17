// Package scheduler is the extension point that decides which deployment
// serves a request for the model "auto". It is a leaf package: it imports
// only the standard library, so a strategy never depends on the gateway,
// the store or Oakestra.
//
// # Adding a strategy
//
// Create one new file in this package (or any package that the server
// imports for side effects), implement [Strategy] and register it from an
// init function. Nothing in the gateway, the settings schema or the admin
// API changes; the strategy is then selectable by name through the
// "scheduler" setting or OOA_SCHEDULER.
//
// A complexity classifier, for example, asks a small deployed decision model
// how hard the prompt is and keeps only the candidates labelled for that
// tier:
//
//	func init() {
//		Register("complexity", func(cfg json.RawMessage, d Deps) (Strategy, error) {
//			var c struct{ Classifier string `json:"classifier"` }
//			if err := json.Unmarshal(cfg, &c); err != nil {
//				return nil, err
//			}
//			return &complexity{classifier: c.Classifier, deps: d}, nil
//		})
//	}
//
//	func (s *complexity) Rank(ctx context.Context, r Request, c []Candidate) ([]Candidate, error) {
//		tier, err := s.deps.Complete(ctx, s.classifier, []Message{
//			{Role: "system", Content: "Answer with one word: easy or hard."},
//			{Role: "user", Content: r.Prompt},
//		})
//		if err != nil {
//			return nil, err // the gateway falls back to least-inflight
//		}
//		var matching []Candidate
//		for _, cand := range c {
//			if cand.Labels["tier"] == strings.TrimSpace(tier) {
//				matching = append(matching, cand)
//			}
//		}
//		return RankLeastInflight(matching), nil
//	}
//
// A strategy sees every API the gateway proxies (Request.API), the vLLM
// decision endpoints "systemone" and "decisions" included. The candidates
// are already limited to models that serve that API, so a strategy never has
// to filter by capability.
//
// Rank may drop candidates. The gateway walks the returned order when an
// engine cannot be reached, gives Rank a short time budget, and falls back
// to [LeastInflight] when Rank returns an error or nothing. A Rank the
// gateway stopped waiting for keeps running, so a strategy must stay safe
// under concurrent and abandoned calls; Request.Note may be called at any
// time and is dropped once the gateway has moved on.
//
// Deps.Decide asks a deployed decision model questions about a text and
// returns a probability per option or level. A strategy that also
// implements [Explainer] can say why it ranks as it does, which the admin
// API shows; Explain must leave the strategy's state as it found it.
//
// # Semantic routing
//
// [Semantic] (semantic*.go, designed in docs/semantic-routing.md) reads
// what models are good at from their labels (domains, tier, speed) and asks
// the configured classifier, through Deps.Decide, for the domain, the
// difficulty and whether speed or quality matters more for the newest user
// message, only when the answer can change the order. It remembers each
// conversation under a length-delimited hash of its system, developer and
// user messages (never the text) for 30 minutes, at most 10000 entries, so
// retries and tool loops make no call and a next turn changes an answer
// only at switch_probability. After a classifier failure (its own timeout
// included, a cancelled request not) the classifier is skipped for 15
// seconds. The order is a stable sort of least-inflight by fit, domain
// under max_inflight, rules, speed or quality, difficulty tier and same
// deployment; nothing is dropped.
package scheduler
