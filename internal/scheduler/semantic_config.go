package scheduler

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// semanticConfig is the "config" of the semantic strategy. The field names
// and defaults are documented in docs/semantic-routing.md.
type semanticConfig struct {
	Classifier        string            `json:"classifier"`
	DefaultDomain     string            `json:"default_domain"`
	MinProbability    float64           `json:"min_probability"`
	SwitchProbability float64           `json:"switch_probability"`
	MaxInflight       int               `json:"max_inflight"`
	ClassifyTimeoutMS int               `json:"classify_timeout_ms"`
	ClassifyChars     int               `json:"classify_chars"`
	Domains           map[string]string `json:"domains"`
	Rules             []semanticRule    `json:"rules"`
}

type semanticRule struct {
	When   ruleCondition     `json:"when"`
	Prefer map[string]string `json:"prefer"`
}

type ruleCondition struct {
	TokensOver *int              `json:"tokens_over"`
	Tools      *bool             `json:"tools"`
	Hint       map[string]string `json:"hint"`
	Keywords   []string          `json:"keywords"`
}

const (
	// maxDomains is how many options vLLM accepts in one choice question by
	// default; more domains could never be offered to the classifier.
	maxDomains = 26

	minClassifyTimeoutMS = 50
	// maxClassifyTimeoutMS stays below the gateway's 2 second rank budget,
	// so a classifier that times out still leaves time to rank.
	maxClassifyTimeoutMS = 1500
	minClassifyChars     = 100
	maxClassifyChars     = 20000
)

var domainNameRE = regexp.MustCompile(`^[a-z0-9-]+$`)

func validDomain(name string) bool { return domainNameRE.MatchString(name) }

func defaultSemanticConfig() semanticConfig {
	return semanticConfig{
		DefaultDomain:     "general",
		MinProbability:    0.5,
		SwitchProbability: 0.8,
		MaxInflight:       8,
		ClassifyTimeoutMS: 1000,
		ClassifyChars:     2000,
	}
}

// parseSemanticConfig decodes raw over the defaults. Empty, null and {} all
// give the defaults; a field set to null keeps its default too. Unknown
// fields are rejected so a typo fails instead of being ignored.
func parseSemanticConfig(raw json.RawMessage) (semanticConfig, error) {
	c := defaultSemanticConfig()
	if t := bytes.TrimSpace(raw); len(t) > 0 && !bytes.Equal(t, []byte("null")) {
		dec := json.NewDecoder(bytes.NewReader(t))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&c); err != nil {
			return c, err
		}
		if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
			return c, errors.New("config must be a single JSON object")
		}
	}
	err := c.validate()
	return c, err
}

// validate checks the shape only. It cannot check the setting against the
// models, which come and go; the routing preview in the UI does that.
func (c *semanticConfig) validate() error {
	if !validDomain(c.DefaultDomain) {
		return fmt.Errorf("default_domain %q must match [a-z0-9-]+", c.DefaultDomain)
	}
	if c.MinProbability < 0 || c.MinProbability > 1 {
		return fmt.Errorf("min_probability %v must be between 0 and 1", c.MinProbability)
	}
	if c.SwitchProbability < 0 || c.SwitchProbability > 1 {
		return fmt.Errorf("switch_probability %v must be between 0 and 1", c.SwitchProbability)
	}
	if c.MaxInflight < 0 {
		return fmt.Errorf("max_inflight %d must not be negative", c.MaxInflight)
	}
	if c.ClassifyTimeoutMS < minClassifyTimeoutMS || c.ClassifyTimeoutMS > maxClassifyTimeoutMS {
		return fmt.Errorf("classify_timeout_ms %d must be between %d and %d", c.ClassifyTimeoutMS, minClassifyTimeoutMS, maxClassifyTimeoutMS)
	}
	if c.ClassifyChars < minClassifyChars || c.ClassifyChars > maxClassifyChars {
		return fmt.Errorf("classify_chars %d must be between %d and %d", c.ClassifyChars, minClassifyChars, maxClassifyChars)
	}
	if len(c.Domains) > maxDomains {
		return fmt.Errorf("domains has %d entries, at most %d are allowed", len(c.Domains), maxDomains)
	}
	for name := range c.Domains {
		if !validDomain(name) {
			return fmt.Errorf("domain %q must match [a-z0-9-]+", name)
		}
	}
	for i := range c.Rules {
		if err := c.Rules[i].normalize(); err != nil {
			return fmt.Errorf("rules[%d]: %w", i, err)
		}
	}
	return nil
}

// normalize lowercases what is compared case-insensitively: hint keys
// (the gateway lowercases them), keywords, and the label selector (labels
// are lowercased when read).
func (r *semanticRule) normalize() error {
	w := &r.When
	if w.TokensOver == nil && w.Tools == nil && len(w.Hint) == 0 && len(w.Keywords) == 0 {
		return errors.New("when needs at least one condition")
	}
	if w.TokensOver != nil && *w.TokensOver < 0 {
		return errors.New("tokens_over must not be negative")
	}
	hint := make(map[string]string, len(w.Hint))
	for k, v := range w.Hint {
		k = strings.ToLower(strings.TrimSpace(k))
		if k == "" {
			return errors.New("hint has an empty key")
		}
		hint[k] = v
	}
	w.Hint = hint
	for i, kw := range w.Keywords {
		kw = strings.ToLower(strings.TrimSpace(kw))
		if kw == "" {
			return errors.New("keywords has an empty entry")
		}
		w.Keywords[i] = kw
	}
	if len(r.Prefer) == 0 {
		return errors.New("prefer needs at least one label")
	}
	prefer := make(map[string]string, len(r.Prefer))
	for k, v := range r.Prefer {
		k = normLabel(k)
		if k == "" {
			return errors.New("prefer has an empty label name")
		}
		prefer[k] = normLabel(v)
	}
	r.Prefer = prefer
	return nil
}

// holds reports whether every condition of the rule is true for r. text is
// the newest user message.
func (w ruleCondition) holds(r Request, text string) bool {
	if w.TokensOver != nil && r.ApproxTokens <= *w.TokensOver {
		return false
	}
	if w.Tools != nil && r.Tools != *w.Tools {
		return false
	}
	for k, v := range w.Hint {
		if got, ok := r.Hints[k]; !ok || got != v {
			return false
		}
	}
	if len(w.Keywords) > 0 {
		lower := strings.ToLower(text)
		found := false
		for _, kw := range w.Keywords {
			if containsWord(lower, kw) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// containsWord reports whether kw occurs in text on word boundaries. Both
// are already lowercased.
func containsWord(text, kw string) bool {
	for off := 0; off <= len(text); {
		i := strings.Index(text[off:], kw)
		if i < 0 {
			return false
		}
		start, end := off+i, off+i+len(kw)
		before, _ := utf8.DecodeLastRuneInString(text[:start])
		after, _ := utf8.DecodeRuneInString(text[end:])
		if (start == 0 || !isWordRune(before)) && (end == len(text) || !isWordRune(after)) {
			return true
		}
		_, w := utf8.DecodeRuneInString(text[start:])
		off = start + max(w, 1)
	}
	return false
}

func isWordRune(r rune) bool { return r == '_' || unicode.IsLetter(r) || unicode.IsDigit(r) }

func normLabel(s string) string { return strings.ToLower(strings.TrimSpace(s)) }
