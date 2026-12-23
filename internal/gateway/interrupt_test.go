package gateway

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-oakai/internal/httpx"
)

func TestStreamUsageCannotBeTurnedOff(t *testing.T) {
	for _, so := range []string{`{"include_usage":false,"other":1}`, `{"include_usage":null}`, `null`, `7`} {
		e := sseEngine(t)
		log := &usageLog{}
		g := newGateway(t, Options{Usage: log})
		g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})
		rec := do(t, g, "POST", "/v1/chat/completions", `{"model":"llama","stream":true,"stream_options":`+so+`}`)
		body, _, _ := e.last()
		got, _ := body["stream_options"].(map[string]any)
		if got["include_usage"] != true || (strings.Contains(so, "other") && got["other"] != float64(1)) {
			t.Errorf("%s: engine got %v", so, body["stream_options"])
		}
		if rec.Code != 200 || strings.Contains(rec.Body.String(), "prompt_tokens") {
			t.Errorf("%s: client got %d %s", so, rec.Code, rec.Body)
		}
		if u := log.only(t); u.PromptTokens != 7 || u.CompletionTokens != 3 {
			t.Errorf("%s: usage = %+v", so, u)
		}
	}
}

func TestStreamMustBeBoolean(t *testing.T) {
	e := newEngine(t, nil)
	g := newGateway(t, Options{})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})
	for _, v := range []string{`1`, `"true"`, `{}`} {
		rec := do(t, g, "POST", "/v1/completions", `{"model":"llama","stream":`+v+`}`)
		if rec.Code != 400 {
			t.Fatalf("stream %s: status %d", v, rec.Code)
		}
		if got := errBody(t, rec); got["code"] != "invalid_parameter" || got["param"] != "stream" {
			t.Fatalf("stream %s: %v", v, got)
		}
	}
	if e.hits.Load() != 0 {
		t.Fatal("a rejected request reached the engine")
	}
	if rec := do(t, g, "POST", "/v1/completions", `{"model":"llama","stream":null}`); rec.Code != 200 {
		t.Fatalf("stream null: %d %s", rec.Code, rec.Body)
	}
}

// interrupted serves a chat stream of two choice events followed by tail,
// calls stop once the client has them, and returns the usage record and the
// gateway's log. A nil stop lets the engine break off by itself.
func interrupted(t *testing.T, tail string, stop func(cancelClient func(), closeServer context.CancelCauseFunc)) (u Usage, log string) {
	t.Helper()
	ready := make(chan struct{})
	e := newEngine(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n"+
			"data: {\"choices\": [{\"delta\":{\"content\":\"b\"}}]}\n\n"+tail)
		_ = http.NewResponseController(w).Flush()
		if stop == nil {
			<-ready
			panic(http.ErrAbortHandler)
		}
		<-r.Context().Done()
	})
	var logs bytes.Buffer
	usage := &usageLog{}
	g := newGateway(t, Options{Usage: usage, Logger: slog.New(slog.NewTextHandler(&logs, nil))})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})

	base, closeServer := context.WithCancelCause(t.Context())
	defer closeServer(nil)
	finished := make(chan struct{})
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(finished)
		g.Handler().ServeHTTP(w, r)
	}))
	srv.Config.BaseContext = func(net.Listener) context.Context { return base }
	srv.Start()
	defer srv.Close()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/v1/chat/completions",
		strings.NewReader(`{"model":"llama","stream":true,"messages":[{"role":"user","content":"12345678"}]}`))
	req.Header.Set("Authorization", "Bearer "+clientKey)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var got strings.Builder
	buf := make([]byte, 1024)
	for !strings.Contains(got.String(), `"b"`) {
		n, err := resp.Body.Read(buf)
		got.Write(buf[:n])
		if err != nil {
			t.Fatalf("stream ended early: %v", err)
		}
	}
	close(ready)
	if stop != nil {
		stop(cancel, closeServer)
	}
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the request did not end")
	}
	return usage.only(t), logs.String()
}

func TestInterruptedStreams(t *testing.T) {
	clientLeaves := func(cancel func(), _ context.CancelCauseFunc) { cancel() }
	shutdown := func(_ func(), closeServer context.CancelCauseFunc) { closeServer(httpx.ErrServerClosing) }
	for _, tc := range []struct {
		name         string
		tail         string
		stop         func(func(), context.CancelCauseFunc)
		status       int
		prompt, comp int64
		logged       bool
	}{
		{"client leaves", "", clientLeaves, 499, 2, 2, false},
		{"shutdown", "", shutdown, 503, 2, 2, false},
		{"engine breaks", "", nil, 502, 2, 2, true},
		{"reported usage wins", "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3}}\n\n", nil, 502, 7, 3, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u, logs := interrupted(t, tc.tail, tc.stop)
			if u.Status != tc.status || u.PromptTokens != tc.prompt || u.CompletionTokens != tc.comp {
				t.Errorf("usage = %+v", u)
			}
			if tc.logged != (strings.Contains(logs, "deployment=d1") && strings.Contains(logs, "err=")) || (!tc.logged && logs != "") {
				t.Errorf("log = %q", logs)
			}
		})
	}
}

func TestHasChoice(t *testing.T) {
	for ev, want := range map[string]bool{
		`data: {"choices":[{"index":0}]}`:          true,
		`data: {"choices" : [ {"index":0}]}`:       true,
		`data: {"choices":[],"usage":{}}`:          false,
		`data: {"choices": [ ]}`:                   false,
		`data: {"choices":null}`:                   false,
		`data: {"error":"\"choices\":[{\"a\":1}"}`: false,
		`data: [DONE]`:                             false,
	} {
		if got := hasChoice([]byte(ev)); got != want {
			t.Errorf("hasChoice(%s) = %v", ev, got)
		}
	}
}

// A request still waiting for the engine's headers at shutdown gets an
// OpenAI-shaped 503; one whose client left gets 499.
func TestCancelledBeforeEngineAnswers(t *testing.T) {
	for _, tc := range []struct {
		cause  error
		status int
	}{{httpx.ErrServerClosing, 503}, {nil, 499}} {
		ctx, cancel := context.WithCancelCause(t.Context())
		e := newEngine(t, func(_ http.ResponseWriter, r *http.Request) {
			cancel(tc.cause)
			<-r.Context().Done()
		})
		log := &usageLog{}
		g := newGateway(t, Options{Usage: log})
		g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})
		r := httptest.NewRequestWithContext(ctx, http.MethodPost, "/v1/chat/completions", strings.NewReader(chatBody))
		r.Header.Set("Authorization", "Bearer "+clientKey)
		rec := httptest.NewRecorder()
		g.Handler().ServeHTTP(rec, r)
		if u := log.only(t); rec.Code != tc.status || u.Status != tc.status {
			t.Fatalf("answered %d, recorded %d, want %d", rec.Code, u.Status, tc.status)
		}
		if tc.status == 503 && errBody(t, rec)["code"] != "unavailable" {
			t.Fatalf("body %s", rec.Body)
		}
	}
}

func TestErrorAnswersAreNotTTFTSamples(t *testing.T) {
	status := http.StatusBadRequest
	e := newEngine(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) })
	g := newGateway(t, Options{})
	g.SetEndpoints([]Endpoint{endpointFor("d1", "llama", e)})
	st := g.state.Load().all[0].stats
	st.failedAt.Store(1)
	do(t, g, "POST", "/v1/chat/completions", chatBody)
	if st.ttftNS.Load() != 0 || st.failedAt.Load() != 0 {
		t.Fatalf("ttft %d, failedAt %d after an error answer", st.ttftNS.Load(), st.failedAt.Load())
	}
	status = http.StatusOK
	do(t, g, "POST", "/v1/chat/completions", chatBody)
	if st.ttftNS.Load() == 0 {
		t.Fatal("a good answer was not sampled")
	}
}

func TestIdleConnectionsCloseBeforeTheEngineDoes(t *testing.T) {
	tr, ok := New(Options{}).transport.(*http.Transport)
	if !ok || tr.IdleConnTimeout <= 0 || tr.IdleConnTimeout >= 5*time.Second {
		t.Fatalf("transport %+v must drop idle connections before vLLM's 5 s keep-alive", tr)
	}
}
