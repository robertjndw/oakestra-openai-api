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
)

var difficultyLevels = []string{"easy", "medium", "hard"}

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
	labels  map[string]string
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
func recalled(value, said string) choice {
	if value != "" && strings.HasPrefix(said, value+" (") {
		return choice{value: value, ok: true, said: said, how: said + ", remembered", full: true}
	}
	return choice{value: value, ok: true, said: said, how: "remembered; the classifier said " + said}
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

	askDomain := s.cfg.Classifier != "" && len(sets) > 1
	askDifficulty := s.cfg.Classifier != "" && len(tiers) > 1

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
	remDomain := ""
	if haveRem && active[rem.domain] {
		remDomain = rem.domain
	}
	remDifficulty := ""
	if haveRem {
		remDifficulty = rem.difficulty
	}

	domain := choice{value: remDomain, how: "remembered from the conversation"}
	difficulty := choice{value: remDifficulty, how: "remembered from the conversation"}
	needDomain, needDifficulty := false, false
	switch {
	case haveCur && rem.domainOK && (rem.domain == "" || active[rem.domain]):
		domain = recalled(rem.domain, rem.domainSaid)
	case askDomain:
		needDomain = true
	case s.cfg.Classifier == "":
		domain.how = "no classifier configured"
	default:
		domain.how = "not asked: every candidate covers the same domains"
	}
	switch {
	case haveCur && rem.difficultyOK:
		difficulty = recalled(rem.difficulty, rem.difficultySaid)
	case askDifficulty:
		needDifficulty = true
	case s.cfg.Classifier == "":
		difficulty.how = "no classifier configured"
	default:
		difficulty.how = "not asked: every candidate has the same tier"
	}

	var latency time.Duration
	asked := false
	if needDomain || needDifficulty {
		var why string
		switch {
		case conv.text == "":
			why = "not asked: the newest user message has no text"
		case s.deps.Decide == nil:
			why = "not asked: no decision client"
		case s.skipping(now):
			why = "classifier skipped after a recent failure"
		default:
			qs := map[string]Question{}
			if needDomain {
				opts := make(map[string]string, len(options))
				for _, o := range options {
					opts[o] = s.cfg.Domains[o]
				}
				qs[domainQuestion] = Question{Instructions: "Which topic is this request about?", Options: opts}
			}
			if needDifficulty {
				qs[difficultyQuestion] = Question{Instructions: "How hard is this request to answer well?", Levels: difficultyLevels}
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
				if needDomain {
					domain = s.decide(answers[domainQuestion], remDomain, options, by)
				}
				if needDifficulty {
					difficulty = s.decide(answers[difficultyQuestion], remDifficulty, difficultyLevels, by)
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
			if needDomain {
				domain.how = why
			}
			if needDifficulty {
				difficulty.how = why
			}
		}
	}

	chosen := domain.value
	if chosen == "" {
		chosen = s.cfg.DefaultDomain
		step("Domain", "%s (default); %s", chosen, domain.how)
	} else {
		step("Domain", "%s", domain.detail(chosen))
	}
	step("Difficulty", "%s", difficulty.detail(cmp.Or(difficulty.value, "unknown")))

	sameDeployment := ""
	if haveRem {
		sameDeployment = rem.deployment
	}
	out := s.order(r, conv.text, base, infos, chosen, difficulty.value, sameDeployment, step)

	if !explain {
		if conv.ok && len(out) > 0 {
			s.mem.put(conv.key, memEntry{
				domain: domain.value, domainOK: domain.ok, domainSaid: domain.said,
				difficulty: difficulty.value, difficultyOK: difficulty.ok, difficultySaid: difficulty.said,
				deployment: out[0].DeploymentID,
			}, now)
		}
		note := "domain=" + chosen
		if difficulty.value != "" {
			note += " difficulty=" + difficulty.value
		}
		if r.Note != nil {
			r.Note(note)
		}
		s.log.DebugContext(ctx, "semantic route", "domain", chosen, "difficulty", difficulty.value,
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
	difficulty  bool
	same        bool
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
	if c := first(a.difficulty, b.difficulty); c != 0 {
		return c
	}
	return first(a.same, b.same)
}

// order sorts base (already least-inflight) stably by the ranking keys.
func (s *semantic) order(r Request, text string, base []Candidate, infos []candInfo, domain, difficulty, same string,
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
	tier := map[string]string{"hard": "large", "easy": "small"}[difficulty]

	type ranked struct {
		c Candidate
		k sortKey
	}
	all := make([]ranked, len(base))
	unfit, sameModel := 0, ""
	for i, c := range base {
		in := infos[i]
		k := sortKey{
			fit: (c.MaxModelLen == 0 || need <= c.MaxModelLen) &&
				(!r.Tools || slices.Contains(c.Features, "tools")),
			domain:     slices.Contains(in.domains, domain) && under(c),
			rules:      make([]bool, len(s.cfg.Rules)),
			difficulty: tier != "" && in.tier == tier,
			same:       same != "" && c.DeploymentID == same && under(c),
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
		all[i] = ranked{c, k}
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
