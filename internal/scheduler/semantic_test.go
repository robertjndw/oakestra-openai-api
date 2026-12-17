package scheduler

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

// decider is a fake Deps.Decide. answer decides what each call returns;
// nil answers every question with its first option at probability 1.
type decider struct {
	mu        sync.Mutex
	calls     int
	texts     []string
	questions []map[string]Question
	answer    func(ctx context.Context, qs map[string]Question) (map[string]Answer, error)
}

func (d *decider) Decide(ctx context.Context, _, text string, qs map[string]Question) (map[string]Answer, error) {
	d.mu.Lock()
	d.calls++
	d.texts = append(d.texts, text)
	d.questions = append(d.questions, qs)
	answer := d.answer
	d.mu.Unlock()
	if answer != nil {
		return answer(ctx, qs)
	}
	out := map[string]Answer{}
	for id, q := range qs {
		if len(q.Levels) > 0 {
			out[id] = Answer{q.Levels[0]: 1}
		}
		for name := range q.Options {
			out[id] = Answer{name: 1}
			break
		}
	}
	return out, nil
}

func (d *decider) set(f func(ctx context.Context, qs map[string]Question) (map[string]Answer, error)) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.answer = f
}

// answers makes every call answer with fixed probabilities.
func (d *decider) answers(domain, difficulty Answer) {
	d.set(func(_ context.Context, qs map[string]Question) (map[string]Answer, error) {
		out := map[string]Answer{}
		if _, ok := qs[domainQuestion]; ok {
			out[domainQuestion] = domain
		}
		if _, ok := qs[difficultyQuestion]; ok {
			out[difficultyQuestion] = difficulty
		}
		if _, ok := qs[priorityQuestion]; ok {
			out[priorityQuestion] = Answer{"balanced": 1}
		}
		return out, nil
	})
}

func (d *decider) count() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls
}

func (d *decider) lastQuestions() map[string]Question {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.questions[len(d.questions)-1]
}

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *clock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func newSemanticForTest(t *testing.T, cfg string, d *decider) (*semantic, *clock) {
	t.Helper()
	deps := Deps{Logger: slog.New(slog.DiscardHandler)}
	if d != nil {
		deps.Decide = d.Decide
	}
	s, err := New(Semantic, json.RawMessage(cfg), deps)
	if err != nil {
		t.Fatal(err)
	}
	sem, ok := s.(*semantic)
	if !ok {
		t.Fatalf("got %T", s)
	}
	c := &clock{t: time.Unix(1_700_000_000, 0)}
	sem.now = c.now
	return sem, c
}

func user(s string) Message      { return Message{Role: "user", Content: s} }
func assistant(s string) Message { return Message{Role: "assistant", Content: s} }
func system(s string) Message    { return Message{Role: "system", Content: s} }

func chatReq(msgs ...Message) Request { return Request{API: apiChat, Messages: msgs} }

func domainCands() []Candidate {
	return []Candidate{
		{DeploymentID: "code", Model: "coder", Labels: map[string]string{"domains": "code"}},
		{DeploymentID: "legal", Model: "saul", Labels: map[string]string{"Domains": " Legal , bogus name"}},
		{DeploymentID: "gen", Model: "llama"},
	}
}

func tierCands() []Candidate {
	return []Candidate{
		{DeploymentID: "small", Model: "mini", Labels: map[string]string{"tier": "small"}},
		{DeploymentID: "large", Model: "big", Labels: map[string]string{"tier": "LARGE"}},
		{DeploymentID: "none", Model: "plain"},
	}
}

func rankOne(t *testing.T, s Strategy, r Request, c []Candidate) []string {
	t.Helper()
	out, err := s.Rank(t.Context(), r, c)
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != len(c) {
		t.Fatalf("ranked %d of %d candidates", len(out), len(c))
	}
	return ids(out)
}

const classified = `{"classifier":"judge","domains":{"code":"programming","general":"everything else"}}`

func TestSemanticConfig(t *testing.T) {
	for _, raw := range []string{"", "null", " null ", "{}", `{"max_inflight":null}`} {
		s, _ := newSemanticForTest(t, raw, nil)
		if s.cfg.DefaultDomain != "general" || s.cfg.MinProbability != 0.5 || s.cfg.SwitchProbability != 0.8 ||
			s.cfg.MaxInflight != 8 || s.cfg.ClassifyTimeoutMS != 1000 || s.cfg.ClassifyChars != 2000 || s.cfg.Classifier != "" {
			t.Errorf("%q: cfg = %+v", raw, s.cfg)
		}
	}
	if s, _ := newSemanticForTest(t, `{"max_inflight":0,"min_probability":0,"rules":[{"when":{"hint":{"Priority":"low"}},"prefer":{" Tier ":"Small"}}]}`, nil); s.cfg.MaxInflight != 0 ||
		s.cfg.MinProbability != 0 || s.cfg.Rules[0].When.Hint["priority"] != "low" || s.cfg.Rules[0].Prefer["tier"] != "small" {
		t.Errorf("explicit zeroes or normalisation lost: %+v", s.cfg)
	}

	many := map[string]string{}
	for i := range 27 {
		many[fmt.Sprintf("d%d", i)] = ""
	}
	tooMany, _ := json.Marshal(map[string]any{"domains": many})
	for name, raw := range map[string]string{
		"unknown field":        `{"clasifier":"judge"}`,
		"unknown rule field":   `{"rules":[{"when":{"tokens_over":1},"prefer":{"a":"b"},"weight":2}]}`,
		"unknown condition":    `{"rules":[{"when":{"tokens_under":1},"prefer":{"a":"b"}}]}`,
		"trailing data":        `{} {}`,
		"not an object":        `[]`,
		"min probability":      `{"min_probability":1.5}`,
		"switch probability":   `{"switch_probability":-0.1}`,
		"negative inflight":    `{"max_inflight":-1}`,
		"timeout too short":    `{"classify_timeout_ms":49}`,
		"timeout too long":     `{"classify_timeout_ms":1501}`,
		"chars too few":        `{"classify_chars":99}`,
		"chars too many":       `{"classify_chars":20001}`,
		"bad domain":           `{"domains":{"Code":"x"}}`,
		"bad default":          `{"default_domain":"all things"}`,
		"empty default":        `{"default_domain":""}`,
		"too many domains":     string(tooMany),
		"rule without when":    `{"rules":[{"prefer":{"a":"b"}}]}`,
		"rule without prefer":  `{"rules":[{"when":{"tools":true}}]}`,
		"empty keyword":        `{"rules":[{"when":{"keywords":[" "]},"prefer":{"a":"b"}}]}`,
		"negative tokens_over": `{"rules":[{"when":{"tokens_over":-1},"prefer":{"a":"b"}}]}`,
		"wrong type":           `{"max_inflight":"8"}`,
	} {
		if _, err := New(Semantic, json.RawMessage(raw), Deps{}); err == nil {
			t.Errorf("%s: %s accepted", name, raw)
		}
	}
	if !slices.Contains(Names(), Semantic) {
		t.Fatalf("names = %v", Names())
	}
}

func TestSemanticOtherAPIsUseLeastInflight(t *testing.T) {
	d := &decider{}
	s, _ := newSemanticForTest(t, classified, d)
	c := domainCands()
	c[0].InFlight, c[1].InFlight, c[2].InFlight = 2, 0, 1
	for _, api := range []string{"embeddings", "systemone", "decisions"} {
		r := Request{API: api, Prompt: "hello", Messages: []Message{user("write go code")}}
		if got := rankOne(t, s, r, c); !slices.Equal(got, []string{"legal", "gen", "code"}) {
			t.Errorf("%s: order = %v", api, got)
		}
	}
	if d.count() != 0 {
		t.Fatalf("classifier asked %d times", d.count())
	}
}

func TestSemanticFirstTurnRoutesByDomain(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"legal": 0.87, "code": 0.1, "general": 0.03}, nil)
	s, _ := newSemanticForTest(t, classified, d)
	var notes []string
	r := chatReq(system("you are helpful"), user("first"), assistant("ok"), user("is this contract valid?"))
	r.API = apiCompletions
	r.Prompt = "is this contract valid?"
	r.Messages = nil
	r.Note = func(s string) { notes = append(notes, s) }
	if got := rankOne(t, s, r, domainCands()); got[0] != "legal" {
		t.Fatalf("order = %v", got)
	}
	if !slices.Equal(notes, []string{"domain=legal"}) {
		t.Fatalf("notes = %v", notes)
	}

	r = chatReq(system("you are helpful"), user("is this contract valid?"))
	r.Note = func(s string) { notes = append(notes, s) }
	d.answers(Answer{"code": 0.9}, nil)
	if got := rankOne(t, s, r, domainCands()); got[0] != "code" {
		t.Fatalf("order = %v", got)
	}
	if d.texts[1] != "is this contract valid?" {
		t.Fatalf("classifier saw %q; the system prompt must be left out", d.texts[1])
	}
	qs := d.lastQuestions()
	dom, ok := qs[domainQuestion]
	if !ok || len(qs) != 1 {
		t.Fatalf("questions = %v; difficulty must not be asked when every tier is the same", qs)
	}
	if len(dom.Options) != 3 || dom.Options["code"] != "programming" || dom.Options["legal"] != "" {
		t.Fatalf("options = %v; want the active domains with their descriptions", dom.Options)
	}
}

func TestSemanticNoCallWhenNothingToAsk(t *testing.T) {
	d := &decider{}
	s, _ := newSemanticForTest(t, classified, d)
	same := []Candidate{
		{DeploymentID: "a", Labels: map[string]string{"domains": "code"}},
		{DeploymentID: "b", Labels: map[string]string{"domains": "code"}},
	}
	rankOne(t, s, chatReq(user("hi")), same)
	rankOne(t, s, chatReq(user("hi"), assistant("x"), Message{Role: "user"}), domainCands())
	rankOne(t, s, chatReq(system("only a system prompt")), domainCands())
	if d.count() != 0 {
		t.Fatalf("classifier asked %d times", d.count())
	}
	noClassifier, _ := newSemanticForTest(t, `{}`, d)
	if got := rankOne(t, noClassifier, chatReq(user("contract")), domainCands()); got[0] != "gen" || d.count() != 0 {
		t.Fatalf("order = %v, calls = %d; without a classifier the default domain wins", got, d.count())
	}
}

func TestSemanticNewChatBelowMinProbability(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"legal": 0.4, "code": 0.35, "general": 0.25}, Answer{"hard": 0.45, "easy": 0.3, "medium": 0.25})
	s, _ := newSemanticForTest(t, classified, d)
	c := append(domainCands(), Candidate{DeploymentID: "big", Labels: map[string]string{"tier": "large", "domains": "legal"}})
	var note string
	r := chatReq(user("hmm"))
	r.Note = func(s string) { note = s }
	if got := rankOne(t, s, r, c); got[0] != "gen" {
		t.Fatalf("order = %v; an unsure answer gives the default domain", got)
	}
	if note != "domain=general priority=balanced" {
		t.Fatalf("note = %q; an unsure answer gives no difficulty", note)
	}
}

// Next turns change domain and difficulty only at switch_probability.
func TestSemanticNextTurnSwitching(t *testing.T) {
	cands := []Candidate{
		{DeploymentID: "code-small", Labels: map[string]string{"domains": "code", "tier": "small"}},
		{DeploymentID: "code-large", Labels: map[string]string{"domains": "code", "tier": "large"}},
		{DeploymentID: "legal-small", Labels: map[string]string{"domains": "legal", "tier": "small"}},
		{DeploymentID: "legal-large", Labels: map[string]string{"domains": "legal", "tier": "large"}},
	}
	for _, tc := range []struct {
		name             string
		domain, diff     Answer
		wantDom, wantDif string
	}{
		{"both below switch", Answer{"legal": 0.79}, Answer{"easy": 0.79}, "code", "hard"},
		{"domain switches", Answer{"legal": 0.8}, Answer{"easy": 0.5}, "legal", "hard"},
		{"difficulty switches", Answer{"legal": 0.5}, Answer{"easy": 0.95}, "code", "easy"},
		{"both switch", Answer{"legal": 0.9}, Answer{"easy": 0.9}, "legal", "easy"},
		{"same answer at low probability", Answer{"code": 0.2}, Answer{"hard": 0.2}, "code", "hard"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := &decider{}
			s, _ := newSemanticForTest(t, classified, d)
			d.answers(Answer{"code": 0.9}, Answer{"hard": 0.9})
			if got := rankOne(t, s, chatReq(user("write a parser")), cands); got[0] != "code-large" {
				t.Fatalf("first turn order = %v", got)
			}
			d.answers(tc.domain, tc.diff)
			var note string
			r := chatReq(user("write a parser"), assistant("done"), user("next"))
			r.Note = func(s string) { note = s }
			got := rankOne(t, s, r, cands)
			if want := "domain=" + tc.wantDom + " difficulty=" + tc.wantDif + " priority=balanced"; note != want {
				t.Fatalf("note = %q, want %q", note, want)
			}
			wantFirst := tc.wantDom + "-" + map[string]string{"hard": "large", "easy": "small"}[tc.wantDif]
			if got[0] != wantFirst {
				t.Fatalf("order = %v, want %s first", got, wantFirst)
			}
			if d.count() != 2 {
				t.Fatalf("calls = %d", d.count())
			}
		})
	}
}

func TestSemanticRetryAndToolLoopReuse(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"legal": 0.9}, nil)
	s, _ := newSemanticForTest(t, classified, d)
	first := chatReq(system("s"), user("contract?"))
	if got := rankOne(t, s, first, domainCands()); got[0] != "legal" {
		t.Fatalf("order = %v", got)
	}
	d.answers(Answer{"code": 0.99}, nil)
	if got := rankOne(t, s, first, domainCands()); got[0] != "legal" || d.count() != 1 {
		t.Fatalf("retry: order = %v, calls = %d", got, d.count())
	}
	loop := chatReq(system("s"), user("contract?"), assistant("calling a tool"), Message{Role: "tool", Content: "result"})
	if got := rankOne(t, s, loop, domainCands()); got[0] != "legal" || d.count() != 1 {
		t.Fatalf("tool loop: order = %v, calls = %d", got, d.count())
	}
}

// A conversation stays on the deployment that served it while that one is
// below max_inflight, even if another would win on load.
func TestSemanticSameModel(t *testing.T) {
	s, _ := newSemanticForTest(t, `{"max_inflight":3}`, nil)
	c := []Candidate{{DeploymentID: "a"}, {DeploymentID: "b"}}
	first := rankOne(t, s, chatReq(user("hello")), c)[0]
	other := map[string]string{"a": "b", "b": "a"}[first]
	busy := slices.Clone(c)
	for i := range busy {
		if busy[i].DeploymentID == first {
			busy[i].InFlight = 2
		}
	}
	next := chatReq(user("hello"), assistant("hi"), user("more"))
	if got := rankOne(t, s, next, busy); got[0] != first {
		t.Fatalf("order = %v, want %s kept", got, first)
	}
	for i := range busy {
		if busy[i].DeploymentID == first {
			busy[i].InFlight = 3
		}
	}
	tool := chatReq(user("hello"), assistant("hi"), user("more"), Message{Role: "tool", Content: "x"})
	if got := rankOne(t, s, tool, busy); got[0] != other {
		t.Fatalf("order = %v; at max_inflight the deployment loses its stickiness", got)
	}
}

func TestSemanticRememberedDomainNoLongerActive(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"legal": 0.9}, nil)
	s, _ := newSemanticForTest(t, classified, d)
	turn1 := chatReq(user("contract?"))
	rankOne(t, s, turn1, domainCands())

	withoutLegal := []Candidate{domainCands()[0], domainCands()[2]}
	// The same key asks again because legal is gone.
	d.answers(Answer{"code": 0.6}, nil)
	if got := rankOne(t, s, turn1, withoutLegal); got[0] != "code" || d.count() != 2 {
		t.Fatalf("retry: order = %v, calls = %d", got, d.count())
	}

	s2, _ := newSemanticForTest(t, classified, d)
	d.answers(Answer{"legal": 0.9}, nil)
	rankOne(t, s2, turn1, domainCands())
	// 0.6 is below switch_probability, but with legal gone the turn counts
	// as a new chat, where min_probability applies.
	d.answers(Answer{"code": 0.6}, nil)
	turn2 := chatReq(user("contract?"), assistant("a"), user("now in go"))
	if got := rankOne(t, s2, turn2, withoutLegal); got[0] != "code" {
		t.Fatalf("next turn order = %v", got)
	}
}

func TestSemanticMemoryTTL(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"legal": 0.9}, nil)
	s, clk := newSemanticForTest(t, classified, d)
	turn1 := chatReq(user("contract?"))
	turn2 := chatReq(user("contract?"), assistant("a"), user("go code"))
	rankOne(t, s, turn1, domainCands())

	d.answers(Answer{"code": 0.6}, nil)
	clk.advance(29 * time.Minute)
	if got := rankOne(t, s, turn2, domainCands()); got[0] != "legal" {
		t.Fatalf("within the TTL the chat keeps its domain: %v", got)
	}
	// turn2 was stored now; its own key expires 30 minutes after this use.
	turn3 := chatReq(user("contract?"), assistant("a"), user("go code"), assistant("b"), user("more"))
	clk.advance(31 * time.Minute)
	if got := rankOne(t, s, turn3, domainCands()); got[0] != "code" {
		t.Fatalf("after the TTL the turn is a new chat: %v", got)
	}
}

func TestMemoryEvictionAndTTL(t *testing.T) {
	m := newMemory(time.Minute, 2)
	now := time.Unix(0, 0)
	k := func(s string) convKey { return hashMessages(apiChat, []Message{user(s)}) }
	m.put(k("a"), memEntry{deployment: "a"}, now)
	m.put(k("b"), memEntry{deployment: "b"}, now)
	if _, ok := m.get(k("a"), now); !ok {
		t.Fatal("a missing")
	}
	m.put(k("c"), memEntry{deployment: "c"}, now) // b is least recently used
	if _, ok := m.peek(k("b"), now); ok || m.len() != 2 {
		t.Fatalf("b not evicted, len %d", m.len())
	}
	if _, ok := m.peek(k("a"), now.Add(time.Minute)); ok {
		t.Fatal("expired entry returned")
	}
	if _, ok := m.get(k("c"), now.Add(30*time.Second)); !ok {
		t.Fatal("c missing")
	}
	// get extended c; peek does not extend a.
	if _, ok := m.get(k("c"), now.Add(80*time.Second)); !ok {
		t.Fatal("a get must extend the entry's life")
	}
	m.put(k("d"), memEntry{}, now.Add(90*time.Second))
	if _, ok := m.peek(k("a"), now.Add(90*time.Second)); ok || m.len() != 2 {
		t.Fatalf("expired a still held, len %d", m.len())
	}
}

func TestSemanticClassifierFailure(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"legal": 0.9}, nil)
	s, clk := newSemanticForTest(t, classified, d)
	turn1 := chatReq(user("contract?"))
	rankOne(t, s, turn1, domainCands())

	d.set(func(context.Context, map[string]Question) (map[string]Answer, error) {
		return nil, errors.New("engine answered 500")
	})
	turn2 := chatReq(user("contract?"), assistant("a"), user("go code"))
	if got := rankOne(t, s, turn2, domainCands()); got[0] != "legal" || d.count() != 2 {
		t.Fatalf("a failure keeps the remembered domain: %v, calls %d", got, d.count())
	}
	fresh := chatReq(user("unrelated"))
	if got := rankOne(t, s, fresh, domainCands()); got[0] != "gen" || d.count() != 2 {
		t.Fatalf("within the backoff: order %v, calls %d", got, d.count())
	}

	clk.advance(classifierBackoff)
	d.answers(Answer{"code": 0.85}, nil)
	// turn2 was stored after a failure, so the same key asks again.
	if got := rankOne(t, s, turn2, domainCands()); got[0] != "code" || d.count() != 3 {
		t.Fatalf("after the backoff: order %v, calls %d", got, d.count())
	}
	if s.down {
		t.Fatal("success did not end the outage")
	}
}

func TestSemanticMissingAnswerIsAFailure(t *testing.T) {
	d := &decider{}
	d.set(func(context.Context, map[string]Question) (map[string]Answer, error) {
		return map[string]Answer{}, nil
	})
	s, _ := newSemanticForTest(t, classified, d)
	rankOne(t, s, chatReq(user("a")), domainCands())
	rankOne(t, s, chatReq(user("b")), domainCands())
	if d.count() != 1 {
		t.Fatalf("calls = %d; a missing answer starts the backoff", d.count())
	}
}

func TestSemanticClassifyTimeoutIsAFailure(t *testing.T) {
	d := &decider{}
	var sawCause error
	d.set(func(ctx context.Context, _ map[string]Question) (map[string]Answer, error) {
		<-ctx.Done()
		sawCause = context.Cause(ctx)
		return nil, ctx.Err()
	})
	s, _ := newSemanticForTest(t, `{"classifier":"judge","classify_timeout_ms":50}`, d)
	if got := rankOne(t, s, chatReq(user("a")), domainCands()); got[0] != "gen" {
		t.Fatalf("order = %v", got)
	}
	if !errors.Is(sawCause, errClassifyTimeout) {
		t.Fatalf("cause = %v", sawCause)
	}
	rankOne(t, s, chatReq(user("b")), domainCands())
	if d.count() != 1 {
		t.Fatalf("calls = %d; the classify timeout is a failure", d.count())
	}
}

func TestSemanticCancelledRequestIsNoFailure(t *testing.T) {
	d := &decider{}
	ctx, cancel := context.WithCancel(t.Context())
	d.set(func(ctx context.Context, _ map[string]Question) (map[string]Answer, error) {
		cancel()
		<-ctx.Done()
		return nil, ctx.Err()
	})
	s, _ := newSemanticForTest(t, classified, d)
	if _, err := s.Rank(ctx, chatReq(user("a")), domainCands()); err != nil {
		t.Fatal(err)
	}
	d.answers(Answer{"legal": 0.9}, nil)
	if got := rankOne(t, s, chatReq(user("a")), domainCands()); got[0] != "legal" || d.count() != 2 {
		t.Fatalf("order %v, calls %d; a cancelled request must not start the backoff", got, d.count())
	}
}

func TestSemanticExplainHasNoSideEffects(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"legal": 0.87}, nil)
	s, _ := newSemanticForTest(t, classified+"", d)
	r := chatReq(user("contract?"))
	out, steps, err := s.Explain(t.Context(), r, domainCands())
	if err != nil || out[0].DeploymentID != "legal" {
		t.Fatalf("explain = %v, %v", ids(out), err)
	}
	var text []string
	for _, st := range steps {
		text = append(text, st.Name+": "+st.Detail)
	}
	joined := strings.Join(text, "\n")
	if !strings.Contains(joined, "Domain: legal (0.87), asked judge") || !strings.Contains(joined, "not described in the setting: legal") {
		t.Fatalf("steps:\n%s", joined)
	}
	if s.mem.len() != 0 {
		t.Fatal("explain stored a memory entry")
	}

	d.set(func(context.Context, map[string]Question) (map[string]Answer, error) { return nil, errors.New("down") })
	if _, steps, _ := s.Explain(t.Context(), r, domainCands()); !strings.Contains(fmt.Sprint(steps), "classifier failed: down") {
		t.Fatalf("steps = %v", steps)
	}
	if s.down || s.skipping(s.now()) {
		t.Fatal("explain changed the failure state")
	}

	// A real turn is remembered; explaining its follow-up reads it without
	// extending or replacing it.
	d.answers(Answer{"legal": 0.87}, nil)
	rankOne(t, s, r, domainCands())
	calls := d.count()
	if out, _, _ := s.Explain(t.Context(), r, domainCands()); out[0].DeploymentID != "legal" || d.count() != calls {
		t.Fatalf("explaining a retry: %v, calls %d -> %d", ids(out), calls, d.count())
	}
	if _, steps, _ := s.Explain(t.Context(), Request{API: "embeddings"}, domainCands()); len(steps) != 1 {
		t.Fatalf("steps for embeddings = %v", steps)
	}
}

// The playground explains a request after it was served, which is always
// remembered; the classifier's answer must still show.
func TestSemanticExplainAfterServing(t *testing.T) {
	calls := 0
	s := newSemantic(func() semanticConfig {
		c := defaultSemanticConfig()
		c.Classifier = "judge"
		return c
	}(), Deps{Decide: func(context.Context, string, string, map[string]Question) (map[string]Answer, error) {
		calls++
		return map[string]Answer{"domain": {"code": 0.87, "general": 0.13}}, nil
	}})
	c := []Candidate{{DeploymentID: "a", Labels: map[string]string{"domains": "code"}}, {DeploymentID: "b"}}
	r := Request{API: "chat.completions", Messages: []Message{{Role: "user", Content: "fix my loop"}}}
	// Twice, because a retry stores the entry again.
	for range 2 {
		if _, err := s.Rank(t.Context(), r, c); err != nil {
			t.Fatal(err)
		}
	}
	_, steps, err := s.Explain(t.Context(), r, c)
	if err != nil || calls != 1 {
		t.Fatalf("err = %v, calls = %d", err, calls)
	}
	for _, st := range steps {
		if st.Name == "Domain" {
			if !strings.Contains(st.Detail, "code (0.87)") || strings.Count(st.Detail, "remembered") != 1 {
				t.Fatalf("detail = %q", st.Detail)
			}
			return
		}
	}
	t.Fatalf("no Domain step in %v", steps)
}

func TestSemanticOrderingKeys(t *testing.T) {
	cfg := `{"max_inflight":4,"rules":[` +
		`{"when":{"tokens_over":100},"prefer":{"speed":"fast"}},` +
		`{"when":{"hint":{"priority":"low"}},"prefer":{"tier":"small"}},` +
		`{"when":{"keywords":["urgent"]},"prefer":{"speed":"fast"}},` +
		`{"when":{"tools":true},"prefer":{"tooly":"yes"}}]}`
	for _, tc := range []struct {
		name  string
		r     Request
		cands []Candidate
		want  []string
	}{
		{
			name: "context too small goes last, unknown fits",
			r:    Request{API: apiChat, Messages: []Message{user("x")}, ApproxTokens: 900, MaxTokens: 200},
			cands: []Candidate{
				{DeploymentID: "short", MaxModelLen: 1000},
				{DeploymentID: "unknown", InFlight: 2},
				{DeploymentID: "long", MaxModelLen: 1100, InFlight: 1},
			},
			want: []string{"long", "unknown", "short"},
		},
		{
			name: "tools need the feature",
			r:    Request{API: apiChat, Messages: []Message{user("x")}, Tools: true},
			cands: []Candidate{
				{DeploymentID: "plain"},
				{DeploymentID: "tools", InFlight: 3, Features: []string{"reasoning", "tools"}},
			},
			want: []string{"tools", "plain"},
		},
		{
			name: "domain spills over at max_inflight",
			r:    chatReq(user("x")),
			cands: []Candidate{
				{DeploymentID: "busy-general", InFlight: 4},
				{DeploymentID: "code", Labels: map[string]string{"domains": "code"}, InFlight: 1},
				{DeploymentID: "general", InFlight: 3},
			},
			want: []string{"general", "code", "busy-general"},
		},
		{
			name: "earlier rules weigh more",
			r:    Request{API: apiChat, Messages: []Message{user("x")}, ApproxTokens: 101, Hints: map[string]string{"priority": "low"}},
			cands: []Candidate{
				{DeploymentID: "small", Labels: map[string]string{"tier": "small"}},
				{DeploymentID: "fast", Labels: map[string]string{"Speed": "FAST"}, InFlight: 2},
				{DeploymentID: "both", Labels: map[string]string{"speed": "fast", "tier": "small"}, InFlight: 3},
			},
			want: []string{"both", "fast", "small"},
		},
		{
			name: "keywords match whole words only",
			r:    chatReq(user("not urgently")),
			cands: []Candidate{
				{DeploymentID: "slow"},
				{DeploymentID: "fast", Labels: map[string]string{"speed": "fast"}, InFlight: 1},
			},
			want: []string{"slow", "fast"},
		},
		{
			name: "keywords are case-insensitive",
			r:    chatReq(user("This is URGENT!")),
			cands: []Candidate{
				{DeploymentID: "slow"},
				{DeploymentID: "fast", Labels: map[string]string{"speed": "fast"}, InFlight: 1},
			},
			want: []string{"fast", "slow"},
		},
		{
			name: "fit beats rules",
			r:    Request{API: apiChat, Messages: []Message{user("x")}, Tools: true},
			cands: []Candidate{
				{DeploymentID: "tooly-label", Labels: map[string]string{"tooly": "yes"}},
				{DeploymentID: "tools", Features: []string{"tools"}, InFlight: 3},
			},
			want: []string{"tools", "tooly-label"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _ := newSemanticForTest(t, cfg, nil)
			for range 10 {
				if got := rankOne(t, s, tc.r, tc.cands); !slices.Equal(got, tc.want) {
					t.Fatalf("order = %v, want %v", got, tc.want)
				}
			}
		})
	}
}

func TestSemanticDifficultyTiers(t *testing.T) {
	d := &decider{}
	s, _ := newSemanticForTest(t, classified, d)
	for _, tc := range []struct {
		level string
		first string
	}{{"hard", "large"}, {"easy", "small"}} {
		d.answers(nil, Answer{tc.level: 0.9})
		if got := rankOne(t, s, chatReq(user("q "+tc.level)), tierCands()); got[0] != tc.first {
			t.Errorf("%s: order = %v", tc.level, got)
		}
		if qs := d.lastQuestions(); len(qs) != 2 || !slices.Equal(qs[difficultyQuestion].Levels, difficultyLevels) {
			t.Errorf("questions = %v", qs)
		}
	}
	d.answers(nil, Answer{"medium": 0.9})
	c := tierCands()
	c[0].InFlight, c[1].InFlight = 2, 1
	if got := rankOne(t, s, chatReq(user("q medium")), c); got[0] != "none" {
		t.Errorf("medium must change nothing: %v", got)
	}
}

func TestReadConversation(t *testing.T) {
	sys, u1, a1, u2, u3 := system("s"), user("one"), assistant("a"), user("two"), user("three")
	conv := readConversation(chatReq(sys, u1, a1, u2, assistant("b"), Message{Role: "tool", Content: "t"}))
	if !conv.ok || conv.text != "two" || conv.key != hashMessages(apiChat, []Message{sys, u1, u2}) {
		t.Fatalf("conv = %+v", conv)
	}
	if !conv.hasPrev || conv.prev != hashMessages(apiChat, []Message{sys, u1}) {
		t.Fatal("the previous key must drop only the newest user message")
	}
	next := readConversation(chatReq(sys, u1, a1, u2, assistant("b"), u3))
	if next.prev != conv.key {
		t.Fatal("a next turn must find the previous turn's key")
	}
	if first := readConversation(chatReq(sys, u1)); first.hasPrev {
		t.Fatal("a first turn has no previous key")
	}
	if none := readConversation(chatReq(sys, a1)); none.ok {
		t.Fatal("no user message, no key")
	}
}

func TestHashIsLengthDelimited(t *testing.T) {
	pairs := [][2][]Message{
		{{user("ab"), user("c")}, {user("a"), user("bc")}},
		{{{Role: "user", Content: "xuser"}}, {{Role: "userx", Content: "user"}}},
		{{user("")}, {}},
	}
	for _, p := range pairs {
		if hashMessages(apiChat, p[0]) == hashMessages(apiChat, p[1]) {
			t.Errorf("%v and %v collide", p[0], p[1])
		}
	}
}

func TestShortenKeepsUTF8(t *testing.T) {
	long := strings.Repeat("é", 150) + strings.Repeat("日", 150)
	got := shorten(long, 101)
	if !utf8.ValidString(got) {
		t.Fatalf("invalid UTF-8: %q", got)
	}
	head, tail, ok := strings.Cut(got, "\n...\n")
	if !ok || head != strings.Repeat("é", 50) || tail != strings.Repeat("日", 51) {
		t.Fatalf("head %q tail %q", head, tail)
	}
	if shorten("short", 100) != "short" {
		t.Fatal("short text changed")
	}
}

func TestContainsWord(t *testing.T) {
	for _, tc := range []struct {
		text, kw string
		want     bool
	}{
		{"asap please", "asap", true},
		{"please, asap!", "asap", true},
		{"asaply", "asap", false},
		{"x_asap", "asap", false},
		{"urgentissimo urgent", "urgent", true},
		{"très urgent", "urgent", true},
		{"éurgent", "urgent", false},
		{"right now", "right now", true},
	} {
		if got := containsWord(tc.text, tc.kw); got != tc.want {
			t.Errorf("containsWord(%q, %q) = %v", tc.text, tc.kw, got)
		}
	}
}

func TestAnswerBest(t *testing.T) {
	if n, p := (Answer{"b": 0.4, "a": 0.4, "c": 0.2}).Best(); n != "a" || p != 0.4 {
		t.Fatalf("got %s %v", n, p)
	}
	if n, p := (Answer{}).Best(); n != "" || p != 0 {
		t.Fatalf("got %q %v", n, p)
	}
}

// Rank runs from many requests at once; run with -race.
func TestSemanticConcurrentRank(t *testing.T) {
	d := &decider{}
	d.answers(Answer{"code": 0.9}, Answer{"hard": 0.9})
	s, _ := newSemanticForTest(t, classified, d)
	c := append(domainCands(), tierCands()...)
	var wg sync.WaitGroup
	for i := range 32 {
		wg.Go(func() {
			r := chatReq(user(fmt.Sprintf("q%d", i%4)))
			r.Note = func(string) {}
			if _, err := s.Rank(t.Context(), r, c); err != nil {
				t.Error(err)
			}
			_, _, _ = s.Explain(t.Context(), r, c)
		})
	}
	wg.Wait()
}

func speedCands(fast, slow float64) []Candidate {
	return []Candidate{
		{DeploymentID: "slow", Model: "big", Labels: map[string]string{"tier": "large"}, TokensPerSecond: slow},
		{DeploymentID: "fast", Model: "mini", Labels: map[string]string{"tier": "small"}, TokensPerSecond: fast, InFlight: 2},
	}
}

func (d *decider) says(difficulty, priority string) {
	d.set(func(context.Context, map[string]Question) (map[string]Answer, error) {
		return map[string]Answer{difficultyQuestion: {difficulty: 0.9}, priorityQuestion: {priority: 0.9}}, nil
	})
}

func TestSemanticPriority(t *testing.T) {
	label := func(id, speed string, tps float64) Candidate {
		c := Candidate{DeploymentID: id, TokensPerSecond: tps}
		if speed != "" {
			c.Labels = map[string]string{"speed": speed}
		}
		return c
	}
	for _, tc := range []struct {
		name, difficulty, priority string
		cands                      []Candidate
		want                       []string
	}{
		{"speed beats difficulty", "hard", "speed", speedCands(90, 30), []string{"fast", "slow"}},
		{"quality beats difficulty", "easy", "quality", speedCands(90, 30), []string{"slow", "fast"}},
		{"balanced leaves it to the difficulty", "easy", "balanced", speedCands(90, 30), []string{"fast", "slow"}},
		{"close speeds count as equal", "hard", "speed", speedCands(33, 30), []string{"slow", "fast"}},
		{"one measured speed says nothing", "hard", "speed", speedCands(90, 0), []string{"slow", "fast"}},
		{
			"a label overrides the measurement", "medium", "speed",
			[]Candidate{label("a", "slow", 100), label("b", "fast", 10), label("c", "", 50)},
			[]string{"b", "c", "a"},
		},
		{
			"unmeasured goes between fast and slow", "medium", "speed",
			[]Candidate{label("slow", "", 20), {DeploymentID: "new", InFlight: 1}, {DeploymentID: "fast", TokensPerSecond: 80, InFlight: 2}},
			[]string{"fast", "new", "slow"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := &decider{}
			d.says(tc.difficulty, tc.priority)
			s, _ := newSemanticForTest(t, `{"classifier":"judge"}`, d)
			if got := rankOne(t, s, chatReq(user("x")), tc.cands); !slices.Equal(got, tc.want) {
				t.Fatalf("order = %v, want %v", got, tc.want)
			}
		})
	}
}

// A fast general model must not make every code model count as slow.
func TestSemanticSpeedComparesWithinTheDomain(t *testing.T) {
	d := &decider{}
	d.set(func(context.Context, map[string]Question) (map[string]Answer, error) {
		return map[string]Answer{domainQuestion: {"code": 1}, priorityQuestion: {"speed": 1}}, nil
	})
	s, _ := newSemanticForTest(t, `{"classifier":"judge"}`, d)
	code := map[string]string{"domains": "code"}
	got := rankOne(t, s, chatReq(user("x")), []Candidate{
		{DeploymentID: "general", TokensPerSecond: 300},
		{DeploymentID: "code-slow", Labels: code, TokensPerSecond: 40},
		{DeploymentID: "code-fast", Labels: code, TokensPerSecond: 80, InFlight: 3},
	})
	if !slices.Equal(got, []string{"code-fast", "code-slow", "general"}) {
		t.Fatalf("order = %v", got)
	}
}

func TestSemanticPriorityAskedOnlyWhenItMatters(t *testing.T) {
	d := &decider{}
	s, _ := newSemanticForTest(t, `{"classifier":"judge"}`, d)
	rankOne(t, s, chatReq(user("x")), []Candidate{{DeploymentID: "a", TokensPerSecond: 50}, {DeploymentID: "b", TokensPerSecond: 45}})
	if d.count() != 0 {
		t.Fatal("asked although the speeds are about the same")
	}
	rankOne(t, s, chatReq(user("x")), []Candidate{{DeploymentID: "a", TokensPerSecond: 50}, {DeploymentID: "b", TokensPerSecond: 20}})
	if qs := d.lastQuestions(); d.count() != 1 || len(qs) != 1 || len(qs[priorityQuestion].Options) != 3 {
		t.Fatalf("calls = %d, questions = %v", d.count(), qs)
	}
}

func TestSemanticPriorityKeptInAConversation(t *testing.T) {
	d := &decider{}
	d.says("medium", "quality")
	s, _ := newSemanticForTest(t, `{"classifier":"judge"}`, d)
	c := speedCands(90, 30)
	rankOne(t, s, chatReq(user("a")), c)
	d.set(func(context.Context, map[string]Question) (map[string]Answer, error) {
		return map[string]Answer{difficultyQuestion: {"medium": 0.9}, priorityQuestion: {"speed": 0.7}}, nil
	})
	if got := rankOne(t, s, chatReq(user("a"), assistant("ok"), user("b")), c); got[0] != "slow" {
		t.Fatalf("switched below switch_probability: %v", got)
	}
}
