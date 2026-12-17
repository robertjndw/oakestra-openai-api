package scheduler

import (
	"container/list"
	"crypto/sha256"
	"encoding/binary"
	"hash"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	memoryTTL  = 30 * time.Minute
	memorySize = 10000
)

// convKey identifies a conversation prefix by hash; prompt text is never
// kept.
type convKey [sha256.Size]byte

// memEntry is what the strategy remembers about one conversation prefix.
type memEntry struct {
	// answers holds the outcome per question id. It is never written to
	// after it is stored.
	answers map[string]remembered
	// deployment is the deployment ranked first.
	deployment string
}

// remembered is the outcome of one question.
type remembered struct {
	// value is what the conversation is on, "" when unknown (nothing asked
	// yet, or the classifier was unsure).
	value string
	// ok means the classifier answered for exactly this key. A value carried
	// over from a previous turn or kept after a failure does not count, so a
	// retry asks again.
	ok bool
	// said is the classifier's answer behind value, so Explain can still
	// show it for a request already served.
	said string
}

type memItem struct {
	key  convKey
	e    memEntry
	used time.Time
}

// memory is a least recently used map with a time to live per entry.
type memory struct {
	mu   sync.Mutex
	ttl  time.Duration
	size int
	ll   *list.List
	m    map[convKey]*list.Element
}

func newMemory(ttl time.Duration, size int) *memory {
	return &memory{ttl: ttl, size: size, ll: list.New(), m: map[convKey]*list.Element{}}
}

// item returns the entry of a list element; the list holds only *memItem.
func item(el *list.Element) *memItem {
	it, _ := el.Value.(*memItem)
	return it
}

func (m *memory) expired(it *memItem, now time.Time) bool {
	return now.Sub(it.used) >= m.ttl
}

// get returns the entry under k and counts the lookup as a use.
func (m *memory) get(k convKey, now time.Time) (memEntry, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	el, ok := m.m[k]
	if !ok {
		return memEntry{}, false
	}
	it := item(el)
	if m.expired(it, now) {
		m.ll.Remove(el)
		delete(m.m, k)
		return memEntry{}, false
	}
	it.used = now
	m.ll.MoveToFront(el)
	return it.e, true
}

// peek is get without touching anything, for Explain.
func (m *memory) peek(k convKey, now time.Time) (memEntry, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	el, ok := m.m[k]
	if !ok {
		return memEntry{}, false
	}
	it := item(el)
	if m.expired(it, now) {
		return memEntry{}, false
	}
	return it.e, true
}

func (m *memory) put(k convKey, e memEntry, now time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if el, ok := m.m[k]; ok {
		it := item(el)
		it.e, it.used = e, now
		m.ll.MoveToFront(el)
	} else {
		m.m[k] = m.ll.PushFront(&memItem{key: k, e: e, used: now})
	}
	for m.ll.Len() > 0 {
		back := m.ll.Back()
		it := item(back)
		if m.ll.Len() <= m.size && !m.expired(it, now) {
			break
		}
		m.ll.Remove(back)
		delete(m.m, it.key)
	}
}

func (m *memory) len() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ll.Len()
}

// conversation is what the strategy reads from a request: the text to
// classify and the memory keys.
type conversation struct {
	// text is the newest user message, or the prompt of a completions
	// request.
	text string
	// key covers the system, developer and user messages up to the newest
	// user message; ok is false when there is none.
	key convKey
	ok  bool
	// prev is key without the newest user message: the key the previous
	// turn was stored under. hasPrev is false when no user message is left.
	prev    convKey
	hasPrev bool
}

func readConversation(r Request) conversation {
	var kept []Message
	if r.API == apiCompletions {
		if r.Prompt == "" {
			return conversation{}
		}
		kept = []Message{{Role: "user", Content: r.Prompt}}
	} else {
		last := -1
		for _, m := range r.Messages {
			switch m.Role {
			case "system", "developer", "user":
				kept = append(kept, m)
				if m.Role == "user" {
					last = len(kept) - 1
				}
			}
		}
		if last < 0 {
			return conversation{}
		}
		// Assistant and tool messages are left out, so a tool loop keeps
		// its key; anything after the newest user message is too.
		kept = kept[:last+1]
	}
	c := conversation{text: kept[len(kept)-1].Content, ok: true}
	c.key = hashMessages(r.API, kept)
	prev := kept[:len(kept)-1]
	for _, m := range prev {
		if m.Role == "user" {
			c.prev, c.hasPrev = hashMessages(r.API, prev), true
			break
		}
	}
	return c
}

// hashMessages hashes roles and contents with their lengths in front, so
// different splits of the same text never collide.
func hashMessages(api string, msgs []Message) convKey {
	h := sha256.New()
	writeField(h, api)
	for _, m := range msgs {
		writeField(h, m.Role)
		writeField(h, m.Content)
	}
	var k convKey
	h.Sum(k[:0])
	return k
}

func writeField(h hash.Hash, s string) {
	var n [binary.MaxVarintLen64]byte
	_, _ = h.Write(n[:binary.PutUvarint(n[:], uint64(len(s)))])
	_, _ = h.Write([]byte(s))
}

// shorten keeps the first and last halves of a budget of n characters,
// cutting only between runes.
func shorten(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	head, tail := n/2, n-n/2
	i := 0
	for range head {
		_, w := utf8.DecodeRuneInString(s[i:])
		i += w
	}
	j := len(s)
	for range tail {
		_, w := utf8.DecodeLastRuneInString(s[:j])
		j -= w
	}
	return s[:i] + "\n...\n" + s[j:]
}
