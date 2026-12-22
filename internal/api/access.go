package api

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/robertjndw/oakestra-oakai/internal/auth"
	"github.com/robertjndw/oakestra-oakai/internal/config"
	"github.com/robertjndw/oakestra-oakai/internal/httpx"
)

type meQuota struct {
	// Tokens is null when the user is unlimited.
	Tokens *int64 `json:"tokens"`
	Window string `json:"window"`
	Used   int64  `json:"used"`
}

type meResponse struct {
	auth.User
	CanUse bool    `json:"can_use"`
	Quota  meQuota `json:"quota"`
}

func (a *API) me(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	u, _ := auth.UserFrom(ctx)
	can, err := a.opts.Access.CanUse(ctx, u)
	if err != nil {
		return err
	}
	limit, err := a.opts.Access.Limit(ctx, u.Name, u.Admin)
	if err != nil {
		return err
	}
	used, err := a.opts.Usage.UsedTokens(ctx, u.Name, limit.Duration)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, meResponse{
		User: u, CanUse: can,
		Quota: meQuota{Tokens: limit.Tokens, Window: limit.Window, Used: used},
	})
	return nil
}

type accessUser struct {
	auth.Grant
	UsedTokens int64 `json:"used_tokens"`
	Keys       int   `json:"keys"`
}

type accessResponse struct {
	Policy       auth.Policy       `json:"policy"`
	DefaultQuota auth.QuotaDefault `json:"default_quota"`
	Policies     []auth.Policy     `json:"policies"`
	Windows      []string          `json:"windows"`
	Users        []accessUser      `json:"users"`
}

// accessState lists every user with a row or a live key. Users who only own
// keys get an empty grant, so an admin sees whose keys exist before
// configuring anything.
func (a *API) accessState(ctx context.Context) (accessResponse, error) {
	policy, quota, err := a.opts.Access.Settings(ctx)
	if err != nil {
		return accessResponse{}, err
	}
	grants, err := a.opts.Access.Grants(ctx)
	if err != nil {
		return accessResponse{}, err
	}
	keys, err := a.opts.Keys.OwnerCounts(ctx)
	if err != nil {
		return accessResponse{}, err
	}
	used, err := a.opts.Usage.UsedTokensByUser(ctx, quota.Duration())
	if err != nil {
		return accessResponse{}, err
	}

	byName := map[string]auth.Grant{}
	for _, g := range grants {
		byName[g.Username] = g
	}
	for owner := range keys {
		if _, ok := byName[owner]; !ok {
			byName[owner] = auth.Grant{Username: owner}
		}
	}
	users := make([]accessUser, 0, len(byName))
	for name, g := range byName {
		users = append(users, accessUser{Grant: g, UsedTokens: used[name], Keys: keys[name]})
	}
	slices.SortFunc(users, func(x, y accessUser) int { return strings.Compare(x.Username, y.Username) })
	return accessResponse{
		Policy: policy, DefaultQuota: quota,
		Policies: auth.Policies, Windows: auth.QuotaWindows, Users: users,
	}, nil
}

func (a *API) getAccess(w http.ResponseWriter, r *http.Request) error {
	out, err := a.accessState(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (a *API) putAccess(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var in struct {
		// Either may be left out to keep the current value: the UI saves the
		// policy and the default limit from separate cards.
		Policy       *auth.Policy       `json:"policy"`
		DefaultQuota *auth.QuotaDefault `json:"default_quota"`
	}
	if err := httpx.ReadJSON(r, &in); err != nil {
		return err
	}
	policy, err := a.opts.Access.UpdateSettings(ctx, in.Policy, in.DefaultQuota)
	if err != nil {
		return err
	}
	a.log.InfoContext(ctx, "api: access settings changed", "policy", policy)
	return a.getAccess(w, r)
}

func (a *API) putAccessUser(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var in auth.GrantInput
	if err := httpx.ReadJSON(r, &in); err != nil {
		return err
	}
	g, err := a.opts.Access.PutGrant(ctx, r.PathValue("username"), in)
	if err != nil {
		return err
	}
	keys, err := a.opts.Keys.OwnerCount(ctx, g.Username)
	if err != nil {
		return err
	}
	_, quota, err := a.opts.Access.Settings(ctx)
	if err != nil {
		return err
	}
	used, err := a.opts.Usage.UsedTokensUncached(ctx, g.Username, quota.Duration())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, accessUser{Grant: g, Keys: keys, UsedTokens: used})
	return nil
}

func (a *API) deleteAccessUser(w http.ResponseWriter, r *http.Request) error {
	if err := a.opts.Access.DeleteGrant(r.Context(), r.PathValue("username")); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

type directoryResponse struct {
	Available bool                 `json:"available"`
	Users     []auth.DirectoryUser `json:"users"`
}

// directory lists dashboard users for the grant picker. Not being able to
// list them is not an error: the UI then lets the admin type a name.
func (a *API) directory(w http.ResponseWriter, r *http.Request) error {
	out := directoryResponse{Users: []auth.DirectoryUser{}}
	token, ok := httpx.BearerToken(r)
	if a.opts.AuthMode == config.AdminAuthNone || a.opts.Introspector == nil || !ok {
		httpx.WriteJSON(w, http.StatusOK, out)
		return nil
	}
	users, err := a.opts.Introspector.Directory(r.Context(), token)
	if err != nil {
		a.log.WarnContext(r.Context(), "api: cannot list dashboard users", "err", err)
		httpx.WriteJSON(w, http.StatusOK, out)
		return nil
	}
	out.Available, out.Users = true, users
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}
