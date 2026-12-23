package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.yaml.in/yaml/v3"

	"github.com/robertjndw/oakestra-oakai/internal/httpx"
	"github.com/robertjndw/oakestra-oakai/internal/modelpack"
)

// Use cases a catalog entry can list.
const (
	UseChat      = "chat"
	UseReasoning = "reasoning"
	UseToolCalls = "tool_calls"
	UseDecisions = "decisions"
)

// Tasks of the model files and the capability (deploy.Capability*) each
// becomes. A file without a task is a chat model; other tasks are skipped
// until they are mapped here.
var taskCapabilities = map[string]string{
	"":         "chat",
	"chat":     "chat",
	"decision": "decisions",
}

// Entry is one model the Models page offers. Facts the registry could not
// supply are zero; the UI hides them and lets its own inspection fill the
// form instead.
type Entry struct {
	// Name is the suggested public model name.
	Name      string   `json:"name"`
	Title     string   `json:"title"`
	Summary   string   `json:"summary"`
	Reference string   `json:"reference"`
	UseCases  []string `json:"use_cases"`
	// Capabilities is what the model serves once added, as the models API
	// takes it: ["chat"] or ["decisions"].
	Capabilities []string `json:"capabilities"`
	Params       string   `json:"params"`
	Precision    string   `json:"precision"`
	// DownloadBytes is the size of the weights, which the node needs as
	// free disk for the CSI driver's copy.
	DownloadBytes int64    `json:"download_bytes"`
	MaxContext    int      `json:"max_context"`
	MemoryMB      int      `json:"memory_mb"`
	VGPUs         int      `json:"vgpus"`
	EngineArgs    []string `json:"engine_args"`
	License       string   `json:"license"`
	SourceURL     string   `json:"source_url"`

	// facts is set once the registry supplied all of them, for a later
	// refresh that cannot read them.
	facts *Facts
}

// Facts is what an Enricher reads about a reference from its registry.
type Facts struct {
	Params        string
	Precision     string
	DownloadBytes int64
	MaxContext    int
	MemoryMB      int
	VGPUs         int
	EngineArgs    []string
	Reasoning     bool
	ToolCalls     bool
	// Incomplete is set when part of the artifact could not be read.
	Incomplete bool
}

// Enricher reads Facts for a reference. An error wrapping
// modelpack.ErrNotFound drops the entry; any other error keeps it with the
// facts of the last list, if that had any. Errors other than ErrDenied and
// ErrNotModelPack count as an outage, after which the list is read again
// soon.
type Enricher func(ctx context.Context, reference string) (Facts, error)

// Options configure a Catalog.
type Options struct {
	// Repo is the GitHub repository as owner/name.
	Repo string
	// Ref is the branch, tag or commit to read; "main" when empty.
	Ref string
	// Enrich fills in registry facts. Optional.
	Enrich Enricher
	// TTL is how long a list is served before it is read again; an hour
	// when zero.
	TTL time.Duration
	// HTTP defaults to a client with a 30 second timeout.
	HTTP *http.Client
	// APIBase is GitHub's API root; tests point it at a fake.
	APIBase string
	Now     func() time.Time
	Logger  *slog.Logger
}

// Catalog serves the model list, cached.
type Catalog struct {
	opts  Options
	owner string

	mu      sync.Mutex
	entries []Entry
	// refreshAt is when entries are read again.
	refreshAt time.Time
}

const (
	// refreshTimeout bounds one refresh, which holds the mutex.
	refreshTimeout = 2 * time.Minute
	// retryAfter is how long a list is served after a refresh that failed
	// or missed facts: short enough to recover soon, long enough that an
	// outage neither slows every visit nor uses up the GitHub rate limit.
	retryAfter = 5 * time.Minute
)

// New returns a Catalog for opts.Repo.
func New(opts Options) (*Catalog, error) {
	owner, name, ok := strings.Cut(opts.Repo, "/")
	if !ok || owner == "" || name == "" || strings.Contains(name, "/") {
		return nil, fmt.Errorf("catalog: repository %q is not owner/name", opts.Repo)
	}
	if opts.Ref == "" {
		opts.Ref = "main"
	}
	if opts.TTL == 0 {
		opts.TTL = time.Hour
	}
	if opts.HTTP == nil {
		opts.HTTP = &http.Client{Timeout: 30 * time.Second}
	}
	if opts.APIBase == "" {
		opts.APIBase = "https://api.github.com"
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	return &Catalog{opts: opts, owner: owner}, nil
}

// List returns the catalog, reading the repository when the cached list is
// older than the TTL. Callers wait for one refresh rather than each
// starting their own, which keeps the GitHub rate limit out of reach. The
// result is for all of them, so a refresh outlives the caller that started
// it.
func (c *Catalog) List(ctx context.Context) ([]Entry, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries != nil && c.opts.Now().Before(c.refreshAt) {
		return c.entries, nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), refreshTimeout)
	defer cancel()
	entries, complete, err := c.fetch(ctx)
	if err != nil {
		if c.entries != nil {
			c.refreshAt = c.opts.Now().Add(retryAfter)
			c.opts.Logger.Warn("catalog: refresh failed, serving the last list", "err", err)
			return c.entries, nil
		}
		return nil, httpx.Unavailable("cannot read the model catalog from github.com/%s: %v", c.opts.Repo, err).Wrap(err)
	}
	ttl := c.opts.TTL
	if !complete {
		ttl = min(ttl, retryAfter)
	}
	c.entries, c.refreshAt = entries, c.opts.Now().Add(ttl)
	return entries, nil
}

// file is the part of a models/<name>.yaml the catalog uses.
type file struct {
	Name        string `yaml:"name"`
	Version     string `yaml:"version"`
	Title       string `yaml:"title"`
	Description string `yaml:"description"`
	License     string `yaml:"license"`
	Task        string `yaml:"task"`
	Source      struct {
		Provider string `yaml:"provider"`
		Repo     string `yaml:"repo"`
	} `yaml:"source"`
	Metadata struct {
		ParamSize string `yaml:"param_size"`
		Precision string `yaml:"precision"`
		Reasoning bool   `yaml:"reasoning"`
	} `yaml:"metadata"`
}

// maxFiles and maxFileBytes bound what a repository can make the server
// read; the real catalog is a few dozen small files.
const (
	maxFiles     = 200
	maxFileBytes = 64 << 10
	enrichers    = 4
)

// fetch reads the repository and the registry. complete is false when facts
// are missing that a later refresh may find.
func (c *Catalog) fetch(ctx context.Context) (entries []Entry, complete bool, err error) {
	listing := fmt.Sprintf("%s/repos/%s/contents/models?ref=%s",
		strings.TrimRight(c.opts.APIBase, "/"), c.opts.Repo, url.QueryEscape(c.opts.Ref))
	raw, err := c.get(ctx, listing, 1<<20)
	if err != nil {
		return nil, false, err
	}
	var items []struct {
		Name        string `json:"name"`
		Type        string `json:"type"`
		DownloadURL string `json:"download_url"`
	}
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, false, fmt.Errorf("models directory listing: %w", err)
	}
	var files []file
	for _, it := range items {
		ext := path.Ext(it.Name)
		if it.Type != "file" || (ext != ".yaml" && ext != ".yml") || it.DownloadURL == "" {
			continue
		}
		if len(files) == maxFiles {
			break
		}
		body, err := c.get(ctx, it.DownloadURL, maxFileBytes)
		if err != nil {
			return nil, false, fmt.Errorf("%s: %w", it.Name, err)
		}
		var f file
		if err := yaml.Unmarshal(body, &f); err != nil || f.Name == "" || f.Version == "" {
			// One broken file must not hide the rest of the catalog.
			c.opts.Logger.Warn("catalog: skipping unreadable model file", "file", it.Name, "err", err)
			continue
		}
		if _, ok := taskCapabilities[f.Task]; !ok {
			continue
		}
		files = append(files, f)
	}
	entries, complete = c.enrich(ctx, files)
	return entries, complete, nil
}

// enrich turns files into entries, asking the registry about each in
// parallel. Entries keep the repository's order. complete is as in fetch.
func (c *Catalog) enrich(ctx context.Context, files []file) (out []Entry, complete bool) {
	last := make(map[string]*Facts, len(c.entries))
	for _, e := range c.entries {
		if e.facts != nil {
			last[e.Reference] = e.facts
		}
	}
	var missing atomic.Bool
	entries := make([]Entry, len(files))
	keep := make([]bool, len(files))
	sem := make(chan struct{}, enrichers)
	var wg sync.WaitGroup
	for i, f := range files {
		entries[i] = c.entry(f)
		keep[i] = true
		if c.opts.Enrich == nil {
			continue
		}
		wg.Go(func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			facts, err := c.opts.Enrich(ctx, entries[i].Reference)
			switch {
			case errors.Is(err, modelpack.ErrNotFound):
				keep[i] = false
			case errors.Is(err, modelpack.ErrDenied), errors.Is(err, modelpack.ErrNotModelPack):
				// The registry answered; asking again soon changes nothing.
				c.opts.Logger.Warn("catalog: model facts unavailable", "reference", entries[i].Reference, "err", err)
			case err != nil || facts.Incomplete:
				c.opts.Logger.Warn("catalog: model facts incomplete, reading them again soon", "reference", entries[i].Reference, "err", err)
				missing.Store(true)
				if known, ok := last[entries[i].Reference]; ok {
					apply(&entries[i], *known)
					entries[i].facts = known
				} else if err == nil {
					apply(&entries[i], facts)
				}
			default:
				apply(&entries[i], facts)
				entries[i].facts = &facts
			}
		})
	}
	wg.Wait()
	out = make([]Entry, 0, len(entries))
	for i, e := range entries {
		if keep[i] {
			out = append(out, e)
		}
	}
	return out, !missing.Load()
}

func (c *Catalog) entry(f file) Entry {
	capability := taskCapabilities[f.Task]
	e := Entry{
		Name:         f.Name,
		Title:        f.Title,
		Summary:      firstSentence(f.Description),
		Reference:    fmt.Sprintf("ghcr.io/%s/models/%s:%s", strings.ToLower(c.owner), f.Name, f.Version),
		UseCases:     []string{UseChat},
		Capabilities: []string{capability},
		Params:       f.Metadata.ParamSize,
		Precision:    f.Metadata.Precision,
		EngineArgs:   []string{},
		License:      f.License,
	}
	if capability == "decisions" {
		e.UseCases = []string{UseDecisions}
	}
	if e.Title == "" {
		e.Title = f.Name
	}
	if f.Metadata.Reasoning && e.chat() {
		e.UseCases = append(e.UseCases, UseReasoning)
	}
	if f.Source.Repo != "" && (f.Source.Provider == "" || f.Source.Provider == "huggingface") {
		e.SourceURL = "https://huggingface.co/" + f.Source.Repo
	}
	return e
}

// apply prefers the registry's word over the file's: it describes the
// artifact that will actually be deployed.
func apply(e *Entry, f Facts) {
	if f.Params != "" {
		e.Params = f.Params
	}
	if f.Precision != "" {
		e.Precision = f.Precision
	}
	e.DownloadBytes = f.DownloadBytes
	e.MaxContext = f.MaxContext
	e.MemoryMB = f.MemoryMB
	e.VGPUs = f.VGPUs
	if f.EngineArgs != nil {
		e.EngineArgs = slices.Clone(f.EngineArgs)
	}
	// A decision model's chat template may still mention thinking or tools
	// (d3 is built on Qwen3.5), but it never chats, so neither applies.
	if !e.chat() {
		return
	}
	if f.Reasoning && !slices.Contains(e.UseCases, UseReasoning) {
		e.UseCases = append(e.UseCases, UseReasoning)
	}
	if f.ToolCalls {
		e.UseCases = append(e.UseCases, UseToolCalls)
	}
}

func (e Entry) chat() bool { return slices.Contains(e.Capabilities, "chat") }

// firstSentence keeps the card to one line: the repository's descriptions
// go on about how the artifact was built, which a user picking a model
// does not need.
func firstSentence(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	for i := 0; i+1 < len(s); i++ {
		if s[i] == '.' && s[i+1] == ' ' && i > 0 && s[i-1] != '.' {
			return s[:i+1]
		}
	}
	return s
}

func (c *Catalog) get(ctx context.Context, u string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, http.NoBody)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	// GitHub rejects requests without a User-Agent.
	req.Header.Set("User-Agent", "oakestra-oakai")
	resp, err := c.opts.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: status %d", u, resp.StatusCode)
	}
	if int64(len(body)) > limit {
		return nil, fmt.Errorf("GET %s: more than %d bytes", u, limit)
	}
	return body, nil
}
