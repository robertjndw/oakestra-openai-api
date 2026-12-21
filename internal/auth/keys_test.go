package auth

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/robertjndw/oakestra-oakai/internal/store"
)

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func newKeys(t *testing.T) (*Keys, *store.DB, *clock) {
	t.Helper()
	db, err := store.Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	a := NewAccess(db)
	k := NewKeys(db, a)
	c := &clock{t: time.UnixMilli(1_700_000_000_000)}
	k.now, a.now = c.now, c.now
	return k, db, c
}

func TestKeyLifecycle(t *testing.T) {
	ctx := t.Context()
	k, _, clk := newKeys(t)

	a, secretA, err := k.Create(ctx, "laptop", "", false)
	if err != nil {
		t.Fatal(err)
	}
	clk.t = clk.t.Add(time.Second)
	b, secretB, err := k.Create(ctx, "ci", "", false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(secretA, "sk-oakai-") || len(secretA) < len("sk-oakai-")+43 {
		t.Fatalf("secret shape %q", secretA)
	}
	if a.Prefix != secretA[:len("sk-oakai-")+4] || secretA == secretB {
		t.Fatalf("prefix %q", a.Prefix)
	}

	keys, err := k.List(ctx)
	if err != nil || len(keys) != 2 || keys[0].ID != b.ID || keys[1].ID != a.ID {
		t.Fatalf("List = %+v, %v", keys, err)
	}
	if n, _ := k.Count(ctx); n != 2 {
		t.Fatalf("Count = %d", n)
	}

	if o, ok := k.Authenticate(ctx, secretA); !ok || o.ID != a.ID {
		t.Fatalf("Authenticate(secretA) = %+v, %v", o, ok)
	}
	if ok(k.Authenticate(ctx, secretA+"x")) || ok(k.Authenticate(ctx, "")) || ok(k.Authenticate(ctx, "sk-oakai-")) {
		t.Fatal("authenticate results wrong")
	}

	if err := k.Revoke(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	if ok(k.Authenticate(ctx, secretA)) {
		t.Fatal("revoked key still authenticates (cache not dropped)")
	}
	if !ok(k.Authenticate(ctx, secretB)) {
		t.Fatal("other key affected")
	}
	if keys, _ := k.List(ctx); len(keys) != 1 || keys[0].ID != b.ID {
		t.Fatalf("List after revoke = %+v", keys)
	}
	if n, _ := k.Count(ctx); n != 1 {
		t.Fatalf("Count = %d", n)
	}
	if err := k.Revoke(ctx, a.ID); err != nil {
		t.Fatalf("second revoke: %v", err)
	}
	err = k.Revoke(ctx, "k_missing")
	if statusOf(err) != http.StatusNotFound {
		t.Fatalf("unknown revoke = %v", err)
	}
}

func TestKeyNameValidation(t *testing.T) {
	k, _, _ := newKeys(t)
	for _, name := range []string{"", "   ", strings.Repeat("x", 65)} {
		_, _, err := k.Create(t.Context(), name, "", false)
		if statusOf(err) != http.StatusUnprocessableEntity {
			t.Errorf("name %q: %v", name, err)
		}
	}
	if _, _, err := k.Create(t.Context(), strings.Repeat("x", 64), "", false); err != nil {
		t.Fatal(err)
	}
}

func TestOnlyHashStored(t *testing.T) {
	k, db, _ := newKeys(t)
	_, secret, err := k.Create(t.Context(), "k", "", false)
	if err != nil {
		t.Fatal(err)
	}
	var hash, prefix string
	if err := db.QueryRowContext(t.Context(), `SELECT hash, prefix FROM api_keys`).Scan(&hash, &prefix); err != nil {
		t.Fatal(err)
	}
	if hash != hashSecret(secret) || len(hash) != 64 || strings.Contains(hash, secret) || prefix == secret {
		t.Fatalf("hash=%q prefix=%q", hash, prefix)
	}
}

func TestLastUsedThrottled(t *testing.T) {
	ctx := t.Context()
	k, db, clk := newKeys(t)
	key, secret, _ := k.Create(ctx, "k", "", false)

	lastUsed := func() sql.NullInt64 {
		var v sql.NullInt64
		if err := db.QueryRowContext(ctx, `SELECT last_used_at FROM api_keys WHERE id = ?`, key.ID).Scan(&v); err != nil {
			t.Fatal(err)
		}
		return v
	}
	if lastUsed().Valid {
		t.Fatal("last_used_at set before use")
	}
	start := clk.t
	k.Authenticate(ctx, secret)
	if got := lastUsed(); !got.Valid || got.Int64 != start.UnixMilli() {
		t.Fatalf("first use = %v", got)
	}
	clk.t = start.Add(30 * time.Second)
	k.Authenticate(ctx, secret)
	if got := lastUsed().Int64; got != start.UnixMilli() {
		t.Fatalf("written within a minute: %d", got)
	}
	clk.t = start.Add(61 * time.Second)
	k.Authenticate(ctx, secret)
	if got := lastUsed().Int64; got != clk.t.UnixMilli() {
		t.Fatalf("not refreshed after a minute: %d", got)
	}
}

func TestCacheExpiresAgainstDatabase(t *testing.T) {
	ctx := t.Context()
	k, db, clk := newKeys(t)
	key, secret, _ := k.Create(ctx, "k", "", false)
	k.Authenticate(ctx, secret)
	// Revoked behind the service's back, as another process would.
	if _, err := db.ExecContext(ctx, `UPDATE api_keys SET revoked_at = 1 WHERE id = ?`, key.ID); err != nil {
		t.Fatal(err)
	}
	if !ok(k.Authenticate(ctx, secret)) {
		t.Fatal("cache should still serve within the ttl")
	}
	clk.t = clk.t.Add(31 * time.Second)
	if ok(k.Authenticate(ctx, secret)) {
		t.Fatal("expired cache entry must be rechecked")
	}
}

func TestKeyJSON(t *testing.T) {
	k, _, _ := newKeys(t)
	key, _, _ := k.Create(t.Context(), "k", "", false)
	b, _ := json.Marshal(key)
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	if v, ok := m["last_used_at"]; !ok || v != nil {
		t.Fatalf("last_used_at = %v (present %v), want null", v, ok)
	}
	if _, ok := m["created_at"].(float64); !ok {
		t.Fatalf("created_at = %v", m["created_at"])
	}
}

func ok(_ KeyOwner, authenticated bool) bool { return authenticated }

func TestLegacyKeyPrefix(t *testing.T) {
	k, db, _ := newKeys(t)
	secret := LegacyKeyPrefix + "old-key-from-before-the-rename"
	if _, err := db.ExecContext(t.Context(),
		`INSERT INTO api_keys (id, name, prefix, hash, created_at, owner, owner_admin) VALUES ('k1', 'old', ?, ?, 1, '', 0)`,
		secret[:len(LegacyKeyPrefix)+4], hashSecret(secret)); err != nil {
		t.Fatal(err)
	}
	if !ok(k.Authenticate(t.Context(), secret)) {
		t.Fatal("a key issued with the legacy prefix no longer authenticates")
	}
	if ok(k.Authenticate(t.Context(), "sk-other-old-key-from-before-the-rename")) {
		t.Fatal("a key with an unknown prefix authenticated")
	}
}
