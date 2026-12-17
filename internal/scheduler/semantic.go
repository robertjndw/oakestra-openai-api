package scheduler

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"
)

// Semantic is the name of the strategy that prefers models suited to a
// request's topic, difficulty and shape. docs/semantic-routing.md is its
// design.
const Semantic = "semantic"

// The APIs topics mean something for; Request.API carries the gateway's
// names for them.
const (
	apiChat        = "chat.completions"
	apiCompletions = "completions"
)

// classifierBackoff is how long the classifier is skipped after a failure,
// so an outage does not cost every request the classify timeout.
const classifierBackoff = 15 * time.Second

const (
	domainQuestion     = "domain"
	difficultyQuestion = "difficulty"
	priorityQuestion   = "priority"
)

var difficultyLevels = []string{"easy", "medium", "hard"}

// priorities are the answers to the priority question. With balanced the
// difficulty decides.
var priorities = map[string]string{
	"speed":    "a quick answer is enough: small talk, short facts, simple rewriting, translation or extraction",
	"balanced": "neither clearly matters more",
	"quality":  "a careful answer is worth waiting for: analysis, planning, difficult code, advice with consequences",
}

// fastShare is how close to the fastest comparable deployment a measured
// speed must be to count as fast. The margin keeps noise between equal
// engines from sorting them.
const fastShare = 0.8

var errClassifyTimeout = errors.New("classifier timed out")

func init() {
	Register(Semantic, func(cfg json.RawMessage, d Deps) (Strategy, error) {
		c, err := parseSemanticConfig(cfg)
		if err != nil {
			return nil, fmt.Errorf("semantic: %w", err)
		}
		return newSemantic(c, d), nil
	})
}

type semantic struct {
	cfg  semanticConfig
	deps Deps
	log  *slog.Logger
	mem  *memory
	// now is the clock for memory and the failure backoff; tests replace
	// it before the first Rank.
	now func() time.Time

	failMu sync.Mutex
	// skipUntil is when the classifier may be asked again after a failure.
	skipUntil time.Time
	// down is true from a failure until the next success, so an outage is
	// logged once when it starts and once when it ends.
	down bool
}

func newSemantic(c semanticConfig, d Deps) *semantic {
	log := d.Logger
	if log == nil {
		log = slog.Default()
	}
	return &semantic{cfg: c, deps: d, log: log, mem: newMemory(memoryTTL, memorySize), now: time.Now}
}

func (*semantic) Name() string { return Semantic }

func (s *semantic) Rank(ctx context.Context, r Request, c []Candidate) ([]Candidate, error) {
	out, _ := s.rank(ctx, r, c, false)
	return out, nil
}

// Explain ranks like Rank and says why. It reads the memory without
// touching it, never stores, and leaves the failure state alone.
func (s *semantic) Explain(ctx context.Context, r Request, c []Candidate) ([]Candidate, []Step, error) {
	out, steps := s.rank(ctx, r, c, true)
	return out, steps, nil
}

// candInfo is what the strategy reads from a candidate's labels.
type candInfo struct {
	// domains is sorted and never empty: a model without a valid domains
	// label covers the default domain.
	domains []string
	tier    string
	// speed is the model's speed label, "fast" or "slow". It overrides what
	// the gateway measured.
	speed  string
	labels map[string]string
}

func (s *semantic) info(c Candidate) candInfo {
	in := candInfo{labels: make(map[string]string, len(c.Labels))}
	for k, v := range c.Labels {
		in.labels[normLabel(k)] = normLabel(v)
	}
	for d := range strings.SplitSeq(in.labels["domains"], ",") {
		if d = strings.TrimSpace(d); validDomain(d) && !slices.Contains(in.domains, d) {
			in.domains = append(in.domains, d)
		}
	}
	if len(in.domains) == 0 {
		in.domains = []string{s.cfg.DefaultDomain}
	}
	slices.Sort(in.domains)
	if t := in.labels["tier"]; t == "small" || t == "large" {
		in.tier = t
	}
	if v := in.labels["speed"]; v == "fast" || v == "slow" {
		in.speed = v
	}
	return in
}

// choice is the outcome for one question.
type choice struct {
	value string
	// ok means the classifier answered for this exact conversation key.
	ok bool
	// how says where value came from, for Explain. With full it already
	// names the value.
	how  string
	full bool
	// said is the classifier's own answer for this key, "" without one.
	said string
}

// recalled is the outcome stored under this exact conversation key.
func recalled(r remembered) choice {
	value, said := r.value, r.said
	if value != "" && strings.HasPrefix(said, value+" (") {
		return choice{value: value, ok: true, said: said, how: said + ", remembered", full: true}
	}
	return choice{value: value, ok: true, said: said, how: "remembered; the classifier said " + said}
}

// pending is one question about a request and what became of it.
type pending struct {
	// id is the question's key in the request and the memory, name its step
	// in an explanation.
	id, name string
	// matters is false when no answer could change the order; idle says why.
	matters bool
	idle    string
	// offered are the valid answers.
	offered []string
	// remembered is the conversation's value so far, "" for none.
	remembered string
	got        choice
}

func (s *semantic) question(q *pending) Question {
	switch q.id {
	case domainQuestion:
		opts := make(map[string]string, len(q.offered))
		for _, o := range q.offered {
			opts[o] = s.cfg.Domains[o]
		}
		return Question{Instructions: "Which topic is this request about?", Options: opts}
	case difficultyQuestion:
		return Question{Instructions: "How hard is this request to answer well?", Levels: q.offered}
	default:
		return Question{Instructions: "What matters more for this request, a fast answer or a high quality one?", Options: priorities}
	}
}

// speedsDiffer reports whether preferring speed could change the order: the
// speed labels differ, or a measured speed is clearly below another.
func speedsDiffer(c []Candidate, infos []candInfo) bool {
	labels := map[string]bool{}
	slowest, fastest := 0.0, 0.0
	for i := range c {
		labels[infos[i].speed] = true
		if v := c[i].TokensPerSecond; v > 0 && infos[i].speed == "" {
			if slowest == 0 || v < slowest {
				slowest = v
			}
			fastest = max(fastest, v)
		}
	}
	return len(labels) > 1 || slowest < fastest*fastShare
}

func (c choice) detail(value string) string {
	if c.full {
		return c.how
	}
	return value + ", " + c.how
}

func (s *semantic) rank(ctx context.Context, r Request, c []Candidate, explain bool) ([]Candidate, []Step) {
	base := RankLeastInflight(c)
	var steps []Step
	step := func(name, format string, args ...any) {
		if explain {
			steps = append(steps, Step{Name: name, Detail: fmt.Sprintf(format, args...)})
		}
	}
	if r.API != apiChat && r.API != apiCompletions {
		step("Ranking", "least-inflight: topics do not apply to %s", r.API)
		return base, steps
	}

	infos := make([]candInfo, len(base))
	active := map[string]bool{}
	sets, tiers := map[string]bool{}, map[string]bool{}
	for i, cand := range base {
		infos[i] = s.info(cand)
		for _, d := range infos[i].domains {
			active[d] = true
		}
		sets[strings.Join(infos[i].domains, ",")] = true
		tiers[infos[i].tier] = true
	}
	options := s.options(active)
	if explain {
		var undescribed []string
		for _, d := range slices.Sorted(maps.Keys(active)) {
			if _, ok := s.cfg.Domains[d]; !ok {
				undescribed = append(undescribed, d)
			}
		}
		detail := "active: " + strings.Join(slices.Sorted(maps.Keys(active)), ", ")
		if len(undescribed) > 0 {
			detail += "; not described in the setting: " + strings.Join(undescribed, ", ")
		}
		step("Domains", "%s", detail)
	}

	questions := []*pending{
		{id: domainQuestion, name: "Domain", matters: len(sets) > 1, offered: options,
			idle: "not asked: every candidate covers the same domains"},
		{id: difficultyQuestion, name: "Difficulty", matters: len(tiers) > 1, offered: difficultyLevels,
			idle: "not asked: every candidate has the same tier"},
		{id: priorityQuestion, name: "Priority", matters: len(tiers) > 1 || speedsDiffer(base, infos),
			offered: slices.Sorted(maps.Keys(priorities)), idle: "not asked: the candidates do not differ in tier or speed"},
	}

	now := s.now()
	conv := readConversation(r)
	var rem memEntry
	var haveCur, haveRem bool
	if conv.ok {
		lookup := s.mem.get
		if explain {
			lookup = s.mem.peek
		}
		rem, haveCur = lookup(conv.key, now)
		haveRem = haveCur
		if !haveCur && conv.hasPrev {
			rem, haveRem = lookup(conv.prev, now)
		}
	}

	var open []*pending
	for _, q := range questions {
		was := rem.answers[q.id]
		// A domain no ready model covers any more does not count.
		valid := was.value == "" || slices.Contains(q.offered, was.value) || (q.id == domainQuestion && active[was.value])
		if valid {
			q.remembered = was.value
		}
		q.got = choice{value: q.remembered, how: "remembered from the conversation"}
		switch {
		case haveCur && was.ok && valid:
			q.got = recalled(was)
		case s.cfg.Classifier == "":
			q.got.how = "no classifier configured"
		case q.matters:
			open = append(open, q)
		default:
			q.got.how = q.idle
		}
	}

	var latency time.Duration
	asked := false
	if len(open) > 0 {
		var why string
		switch {
		case conv.text == "":
			why = "not asked: the newest user message has no text"
		case s.deps.Decide == nil:
			why = "not asked: no decision client"
		case s.skipping(now):
			why = "classifier skipped after a recent failure"
		default:
			qs := make(map[string]Question, len(open))
			for _, q := range open {
				qs[q.id] = s.question(q)
			}
			var answers map[string]Answer
			var err error
			answers, latency, err = s.classify(ctx, conv.text, qs)
			asked = true
			switch {
			case err == nil:
				if !explain {
					s.recordSuccess(ctx)
				}
				by := fmt.Sprintf("asked %s in %d ms", s.cfg.Classifier, latency.Milliseconds())
				for _, q := range open {
					q.got = s.decide(answers[q.id], q.remembered, q.offered, by)
				}
			case ctx.Err() != nil:
				// The client went away or the rank budget ran out; that
				// says nothing about the classifier.
				why = "not answered: the request was cancelled"
			default:
				if !explain {
					s.recordFailure(ctx, now, err)
				}
				why = "classifier failed: " + err.Error()
			}
		}
		if why != "" {
			for _, q := range open {
				q.got.how = why
			}
		}
	}

	domain, difficulty, priority := questions[0].got, questions[1].got, questions[2].got
	chosen := domain.value
	if chosen == "" {
		chosen = s.cfg.DefaultDomain
		step("Domain", "%s (default); %s", chosen, domain.how)
	} else {
		step("Domain", "%s", domain.detail(chosen))
	}
	for _, q := range questions[1:] {
		step(q.name, "%s", q.got.detail(cmp.Or(q.got.value, "unknown")))
	}

	sameDeployment := ""
	if haveRem {
		sameDeployment = rem.deployment
	}
	out := s.order(r, conv.text, base, infos, target{chosen, difficulty.value, priority.value, sameDeployment}, step)

	if !explain {
		if conv.ok && len(out) > 0 {
			e := memEntry{answers: make(map[string]remembered, len(questions)), deployment: out[0].DeploymentID}
			for _, q := range questions {
				e.answers[q.id] = remembered{value: q.got.value, ok: q.got.ok, said: q.got.said}
			}
			s.mem.put(conv.key, e, now)
		}
		note := "domain=" + chosen
		if difficulty.value != "" {
			note += " difficulty=" + difficulty.value
		}
		if priority.value != "" {
			note += " priority=" + priority.value
		}
		if r.Note != nil {
			r.Note(note)
		}
		s.log.DebugContext(ctx, "semantic route", "domain", chosen, "difficulty", difficulty.value, "priority", priority.value,
			"asked", asked, "classifier_ms", latency.Milliseconds(), "remembered", haveRem)
	}
	return out, steps
}

// options returns the active domains offered to the classifier: those the
// setting describes first, then by name, at most maxDomains.
func (s *semantic) options(active map[string]bool) []string {
	out := slices.Collect(maps.Keys(active))
	slices.SortFunc(out, func(a, b string) int {
		_, da := s.cfg.Domains[a]
		_, db := s.cfg.Domains[b]
		if da != db {
			if da {
				return -1
			}
			return 1
		}
		return strings.Compare(a, b)
	})
	return out[:min(len(out), maxDomains)]
}

// decide turns an answer into a value. A running chat (remembered set)
// changes only at switch_probability; a new chat takes the answer at
// min_probability and is unsure ("") below it.
func (s *semantic) decide(a Answer, remembered string, offered []string, asked string) choice {
	name, p := a.Best()
	if !slices.Contains(offered, name) {
		name, p = "", 0
	}
	got := fmt.Sprintf("%s (%.2f), %s", cmp.Or(name, "no valid answer"), p, asked)
	switch {
	case remembered == "":
		if name != "" && p >= s.cfg.MinProbability {
			return choice{value: name, ok: true, said: got, how: got, full: true}
		}
		got = fmt.Sprintf("%s, below min_probability %.2f", got, s.cfg.MinProbability)
		return choice{ok: true, said: got, how: "answer " + got}
	case name == remembered:
		return choice{value: name, ok: true, said: got, how: got + ", same as the conversation", full: true}
	case name != "" && p >= s.cfg.SwitchProbability:
		return choice{value: name, ok: true, said: got, how: fmt.Sprintf("%s, switched from %s", got, remembered), full: true}
	default:
		got = fmt.Sprintf("%s, below switch_probability %.2f", got, s.cfg.SwitchProbability)
		return choice{value: remembered, ok: true, said: got, how: "kept from the conversation; answer " + got}
	}
}

// classify asks the classifier under the strategy's own timeout. Only that
// timeout and the classifier's own errors are failures; the caller tells a
// cancelled parent context apart.
func (s *semantic) classify(ctx context.Context, text string, qs map[string]Question) (map[string]Answer, time.Duration, error) {
	cctx, cancel := context.WithTimeoutCause(ctx, time.Duration(s.cfg.ClassifyTimeoutMS)*time.Millisecond, errClassifyTimeout)
	defer cancel()
	start := time.Now()
	answers, err := s.deps.Decide(cctx, s.cfg.Classifier, shorten(text, s.cfg.ClassifyChars), qs)
	latency := time.Since(start)
	if err != nil {
		if cctx.Err() != nil && ctx.Err() == nil {
			err = context.Cause(cctx)
		}
		return nil, latency, err
	}
	for id := range qs {
		if len(answers[id]) == 0 {
			return nil, latency, fmt.Errorf("no answer to %q", id)
		}
	}
	return answers, latency, nil
}

func (s *semantic) skipping(now time.Time) bool {
	s.failMu.Lock()
	defer s.failMu.Unlock()
	return now.Before(s.skipUntil)
}

func (s *semantic) recordFailure(ctx context.Context, now time.Time, err error) {
	s.failMu.Lock()
	defer s.failMu.Unlock()
	s.skipUntil = now.Add(classifierBackoff)
	if !s.down {
		s.down = true
		s.log.WarnContext(ctx, "semantic: classifier failed; routing without it for a while",
			"classifier", s.cfg.Classifier, "retry_in", classifierBackoff, "err", err)
	}
}

func (s *semantic) recordSuccess(ctx context.Context) {
	s.failMu.Lock()
	defer s.failMu.Unlock()
	if s.down {
		s.down = false
		s.skipUntil = time.Time{}
		s.log.InfoContext(ctx, "semantic: classifier answers again", "classifier", s.cfg.Classifier)
	}
}

// sortKey is a candidate's position on the ranking keys, computed once
// before sorting so the comparison is a consistent order. true sorts first.
type sortKey struct {
	fit, domain bool
	rules       []bool
	// speed is 0 for fast, 1 for unknown and 2 for slow, so a deployment
	// nobody measured yet still gets tried before a slow one. Always 0
	// unless the request favours speed.
	speed      int
	quality    bool
	difficulty bool
	same       bool
}

// target is what a request should get.
type target struct {
	domain, difficulty, priority string
	// same is the deployment that was first on the previous turn.
	same string
}

func (a sortKey) compare(b sortKey) int {
	first := func(x, y bool) int {
		switch {
		case x == y:
			return 0
		case x:
			return -1
		default:
			return 1
		}
	}
	if c := first(a.fit, b.fit); c != 0 {
		return c
	}
	if c := first(a.domain, b.domain); c != 0 {
		return c
	}
	for i := range a.rules {
		if c := first(a.rules[i], b.rules[i]); c != 0 {
			return c
		}
	}
	if a.speed != b.speed {
		return a.speed - b.speed
	}
	if c := first(a.quality, b.quality); c != 0 {
		return c
	}
	if c := first(a.difficulty, b.difficulty); c != 0 {
		return c
	}
	return first(a.same, b.same)
}

// order sorts base (already least-inflight) stably by the ranking keys.
func (s *semantic) order(r Request, text string, base []Candidate, infos []candInfo, t target,
	step func(name, format string, args ...any),
) []Candidate {
	under := func(c Candidate) bool { return s.cfg.MaxInflight == 0 || c.InFlight < s.cfg.MaxInflight }
	need := r.ApproxTokens + r.MaxTokens
	holds := make([]bool, len(s.cfg.Rules))
	for i, rule := range s.cfg.Rules {
		holds[i] = rule.When.holds(r, text)
		if holds[i] {
			step(fmt.Sprintf("Rule %d", i+1), "applies, prefers %s", selector(rule.Prefer))
		} else {
			step(fmt.Sprintf("Rule %d", i+1), "does not apply")
		}
	}
	tier := map[string]string{"hard": "large", "easy": "small"}[t.difficulty]

	type ranked struct {
		c Candidate
		k sortKey
		// speed is the model's speed label.
		speed string
	}
	all := make([]ranked, len(base))
	unfit, sameModel := 0, ""
	for i, c := range base {
		in := infos[i]
		k := sortKey{
			fit: (c.MaxModelLen == 0 || need <= c.MaxModelLen) &&
				(!r.Tools || slices.Contains(c.Features, "tools")),
			domain:     slices.Contains(in.domains, t.domain) && under(c),
			rules:      make([]bool, len(s.cfg.Rules)),
			quality:    t.priority == "quality" && in.tier == "large",
			difficulty: tier != "" && in.tier == tier,
			same:       t.same != "" && c.DeploymentID == t.same && under(c),
		}
		for j, rule := range s.cfg.Rules {
			k.rules[j] = holds[j] && matches(in.labels, rule.Prefer)
		}
		if !k.fit {
			unfit++
		}
		if k.same {
			sameModel = c.Model
		}
		all[i] = ranked{c, k, in.speed}
	}
	if t.priority == "speed" {
		// Speeds are compared within the candidates that tie on fit and
		// domain: a small general model being faster says nothing about
		// which of two code models is.
		type group struct{ fit, domain bool }
		best, measured := map[group]float64{}, map[group]int{}
		for _, x := range all {
			// A label replaces the measurement, so it does not set the bar.
			if x.c.TokensPerSecond > 0 && x.speed == "" {
				g := group{x.k.fit, x.k.domain}
				best[g] = max(best[g], x.c.TokensPerSecond)
				measured[g]++
			}
		}
		var speeds []string
		for i := range all {
			x := &all[i]
			g := group{x.k.fit, x.k.domain}
			v := x.c.TokensPerSecond
			switch {
			case x.speed == "fast":
				x.k.speed = 0
			case x.speed == "slow":
				x.k.speed = 2
			case v == 0 || measured[g] < 2:
				x.k.speed = 1
			case v < best[g]*fastShare:
				x.k.speed = 2
			}
			said := "not measured"
			if x.speed != "" {
				said = "labelled " + x.speed
			} else if v > 0 {
				said = fmt.Sprintf("%.0f tokens/s", v)
			}
			speeds = append(speeds, x.c.Model+" "+said)
		}
		step("Speed", "%s", strings.Join(speeds, ", "))
	}
	slices.SortStableFunc(all, func(a, b ranked) int { return a.k.compare(b.k) })
	if unfit > 0 {
		step("Fit", "%d of %d candidates lack the context length or tool support and go last", unfit, len(base))
	}
	if sameModel != "" {
		step("Same model", "%s was first for this conversation before", sameModel)
	}
	out := make([]Candidate, len(all))
	for i, x := range all {
		out[i] = x.c
	}
	return out
}

func matches(labels, prefer map[string]string) bool {
	for k, v := range prefer {
		if got, ok := labels[k]; !ok || got != v {
			return false
		}
	}
	return true
}

func selector(m map[string]string) string {
	parts := make([]string, 0, len(m))
	for _, k := range slices.Sorted(maps.Keys(m)) {
		parts = append(parts, k+"="+m[k])
	}
	return strings.Join(parts, ",")
}
