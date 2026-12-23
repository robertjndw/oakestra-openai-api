// Package api serves the admin REST API under /admin/v1, which the addon UI
// reaches through its nginx. Every route needs an authenticated dashboard
// user and every mutation needs an admin, with two exceptions for users who
// have access (auth.Access): the playground, which hands chat completions and
// systemone decisions to the gateway without an API key under the user's
// name and quota, and the user's own API keys. Non-admins see and revoke only their own keys and see
// only their own usage. GET /usage buckets the gateway's usage records for
// the Usage page and names the API keys in them. /access is where admins set
// the access policy, the default quota and per-user grants. POST
// /models/inspect changes nothing but is admin only all the same: it makes
// the server fetch from a registry the caller names.
package api

import (
	"context"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/robertjndw/oakestra-oakai/internal/auth"
	"github.com/robertjndw/oakestra-oakai/internal/catalog"
	"github.com/robertjndw/oakestra-oakai/internal/config"
	"github.com/robertjndw/oakestra-oakai/internal/deploy"
	"github.com/robertjndw/oakestra-oakai/internal/gateway"
	"github.com/robertjndw/oakestra-oakai/internal/httpx"
	"github.com/robertjndw/oakestra-oakai/internal/modelpack"
	"github.com/robertjndw/oakestra-oakai/internal/scheduler"
	"github.com/robertjndw/oakestra-oakai/internal/store"
)

// Prefix is where the admin API is mounted.
const Prefix = "/admin/v1"

// oakestraCheckTimeout keeps the overview page responsive while Oakestra
// is down: the client would otherwise retry for its full request timeout.
const oakestraCheckTimeout = 3 * time.Second

// StrategySetter receives the routing strategy chosen in the settings.
type StrategySetter interface {
	SetStrategy(scheduler.Strategy)
}

// Options are the dependencies of the admin API.
type Options struct {
	DB     *store.DB
	Deploy *deploy.Manager
	Keys   *auth.Keys
	// Access decides who may use the playground and own keys, and their
	// quotas. Required.
	Access *auth.Access
	// Gateway gets the new strategy when the settings change.
	Gateway StrategySetter
	// Playground returns the handler for one gateway API (gateway.APIChat,
	// gateway.APISystemOne) served to the playground, as
	// gateway.ServePlayground does. Only users with access reach it, and the
	// request context names them (gateway.WithUser). Required.
	Playground func(api string) http.HandlerFunc
	// Usage serves the Usage page and the quota figures. Required.
	Usage UsageReader
	// SchedulerDeps is handed to every strategy built from the settings.
	SchedulerDeps scheduler.Deps
	// Scheduler is the setting currently in effect, as returned by
	// LoadScheduler at startup.
	Scheduler SchedulerSetting
	// Inspector reads ModelPack artifacts for the model dialog's
	// recommendations. Optional: without it the inspect route answers 503.
	Inspector ModelInspector
	// Catalog lists ready-made models for the Models page. Optional:
	// without it the catalog is empty.
	Catalog ModelCatalog

	AuthMode     config.AdminAuthMode
	Introspector *auth.Introspector

	PublicURL string
	Version   string
	Logger    *slog.Logger
}

// ModelInspector reads what a ModelPack artifact says about its model.
type ModelInspector interface {
	Inspect(ctx context.Context, reference string) (modelpack.Info, error)
}

// ModelCatalog lists the models the Models page offers to add.
type ModelCatalog interface {
	List(ctx context.Context) ([]catalog.Entry, error)
}

// API is the admin API.
type API struct {
	opts Options
	log  *slog.Logger

	// schedMu makes a settings change (validate, persist, swap) atomic, so
	// two concurrent PUTs cannot leave the gateway on one strategy and the
	// database on the other.
	schedMu sync.Mutex
	sched   SchedulerSetting
}

// New returns the admin API.
func New(o Options) *API {
	a := &API{opts: o, log: o.Logger, sched: o.Scheduler}
	if a.log == nil {
		a.log = slog.Default()
	}
	return a
}

// handler is an http.Handler that returns its error; ServeHTTP writes it.
type handler func(http.ResponseWriter, *http.Request) error

func (h handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if err := h(w, r); err != nil {
		httpx.WriteError(w, r, err)
	}
}

// Handler serves every route below Prefix.
func (a *API) Handler() http.Handler {
	mux := http.NewServeMux()
	read := func(pattern string, h handler) { mux.Handle(pattern, h) }
	write := func(pattern string, h handler) { mux.Handle(pattern, auth.RequireAdmin(h)) }

	read("GET "+Prefix+"/me", a.me)
	read("GET "+Prefix+"/overview", a.overview)

	read("GET "+Prefix+"/models", a.listModels)
	write("POST "+Prefix+"/models", a.createModel)
	// Admin only although it changes nothing: it makes the server fetch
	// from a registry the caller names.
	write("POST "+Prefix+"/models/inspect", a.inspectModel)
	// Admin only: only admins add models, and a cold catalog makes the
	// server call GitHub and every listed model's registry.
	write("GET "+Prefix+"/catalog", a.listCatalog)
	read("GET "+Prefix+"/models/{id}", a.getModel)
	write("PATCH "+Prefix+"/models/{id}", a.updateModel)
	write("DELETE "+Prefix+"/models/{id}", a.deleteModel)

	read("GET "+Prefix+"/nodes", a.nodes)
	// Admin only: it lifts the guard against two copies of one model
	// downloading on a node at once.
	write("DELETE "+Prefix+"/drains", a.clearDrain)

	read("GET "+Prefix+"/deployments", a.listDeployments)
	write("POST "+Prefix+"/deployments", a.createDeployment)
	write("DELETE "+Prefix+"/deployments/{id}", a.deleteDeployment)
	write("POST "+Prefix+"/deployments/{id}/retry", a.retryDeployment)

	// Keys are per user: the handlers scope them to the caller unless the
	// caller is an admin.
	read("GET "+Prefix+"/keys", a.listKeys)
	mux.Handle("POST "+Prefix+"/keys", a.opts.Access.RequireAccess(handler(a.createKey)))
	mux.Handle("DELETE "+Prefix+"/keys/{id}", handler(a.deleteKey))

	read("GET "+Prefix+"/usage", a.usage)

	read("GET "+Prefix+"/settings", a.getSettings)
	write("PUT "+Prefix+"/settings", a.putSettings)

	// Admin only, reads included: they reveal other users' grants and usage.
	write("GET "+Prefix+"/access", a.getAccess)
	write("PUT "+Prefix+"/access", a.putAccess)
	write("GET "+Prefix+"/access/directory", a.directory)
	write("PUT "+Prefix+"/access/users/{username}", a.putAccessUser)
	write("DELETE "+Prefix+"/access/users/{username}", a.deleteAccessUser)

	// They run inference without an API key, so they need access like a key
	// does, and the user's quota applies.
	for path, api := range map[string]string{
		"/playground/chat/completions": gateway.APIChat,
		"/playground/systemone":        gateway.APISystemOne,
	} {
		mux.Handle("POST "+Prefix+path, a.opts.Access.RequireAccess(a.playground(a.opts.Playground(api))))
	}

	// The catch-all also takes requests whose path exists with another
	// method; a JSON 404 is more useful to the UI than net/http's plain 405.
	mux.HandleFunc("/", httpx.NoRoute)
	return auth.Require(a.opts.AuthMode, a.opts.Introspector)(mux)
}

func (a *API) playground(next http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, _ := auth.UserFrom(r.Context())
		next(w, r.WithContext(gateway.WithUser(r.Context(), u.Name, u.Admin)))
	})
}

type oakestraStatus struct {
	Reachable bool   `json:"reachable"`
	Error     string `json:"error,omitempty"`
}

type overview struct {
	PublicURL   string         `json:"public_url"`
	Version     string         `json:"version"`
	Oakestra    oakestraStatus `json:"oakestra"`
	Models      int            `json:"models"`
	Deployments struct {
		Total int `json:"total"`
		Ready int `json:"ready"`
	} `json:"deployments"`
	Keys      int    `json:"keys"`
	Scheduler string `json:"scheduler"`
}

func (a *API) overview(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	// The Oakestra check can take its whole timeout while Oakestra is down,
	// so it runs beside the local counts rather than after them.
	oak := make(chan oakestraStatus, 1)
	go func() {
		checkCtx, cancel := context.WithTimeout(ctx, oakestraCheckTimeout)
		defer cancel()
		if err := a.opts.Deploy.CheckOakestra(checkCtx); err != nil {
			oak <- oakestraStatus{Error: err.Error()}
			return
		}
		oak <- oakestraStatus{Reachable: true}
	}()
	counts, err := a.opts.Deploy.Counts(ctx)
	if err != nil {
		return err
	}
	keys, err := a.countKeys(ctx)
	if err != nil {
		return err
	}
	out := overview{
		PublicURL: a.opts.PublicURL,
		Version:   a.opts.Version,
		Models:    counts.Models,
		Keys:      keys,
		Scheduler: a.currentScheduler().Strategy,
	}
	out.Deployments.Total = counts.Deployments
	out.Deployments.Ready = counts.Ready
	out.Oakestra = <-oak
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

// countKeys counts the keys listKeys shows the caller.
func (a *API) countKeys(ctx context.Context) (int, error) {
	u, _ := auth.UserFrom(ctx)
	switch {
	case u.Admin:
		return a.opts.Keys.Count(ctx)
	case u.Name == "":
		// An empty owner marks the admin-managed keys.
		return 0, nil
	default:
		return a.opts.Keys.OwnerCount(ctx, u.Name)
	}
}

func (a *API) listModels(w http.ResponseWriter, r *http.Request) error {
	models, err := a.opts.Deploy.ListModels(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"models": models})
	return nil
}

func (a *API) createModel(w http.ResponseWriter, r *http.Request) error {
	var in deploy.ModelInput
	if err := httpx.ReadJSON(r, &in); err != nil {
		return err
	}
	m, err := a.opts.Deploy.CreateModel(r.Context(), in)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, m)
	return nil
}

func (a *API) getModel(w http.ResponseWriter, r *http.Request) error {
	m, err := a.opts.Deploy.GetModel(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, m)
	return nil
}

func (a *API) updateModel(w http.ResponseWriter, r *http.Request) error {
	var p deploy.ModelPatch
	if err := httpx.ReadJSON(r, &p); err != nil {
		return err
	}
	m, err := a.opts.Deploy.UpdateModel(r.Context(), r.PathValue("id"), p)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, m)
	return nil
}

// inspectTimeout bounds the registry round trips behind one inspection;
// the dialog waits for it while the user fills in the form.
const inspectTimeout = 30 * time.Second

func (a *API) inspectModel(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Reference string `json:"reference"`
	}
	if err := httpx.ReadJSON(r, &in); err != nil {
		return err
	}
	if a.opts.Inspector == nil {
		return httpx.Unavailable("model inspection is not configured")
	}
	ctx, cancel := context.WithTimeout(r.Context(), inspectTimeout)
	defer cancel()
	info, err := a.opts.Inspector.Inspect(ctx, in.Reference)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"model":       info,
		"recommended": deploy.Recommend(info),
	})
	return nil
}

func (a *API) listCatalog(w http.ResponseWriter, r *http.Request) error {
	entries := []catalog.Entry{}
	if a.opts.Catalog != nil {
		list, err := a.opts.Catalog.List(r.Context())
		if err != nil {
			return err
		}
		entries = list
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"models": entries})
	return nil
}

func (a *API) deleteModel(w http.ResponseWriter, r *http.Request) error {
	if err := a.opts.Deploy.DeleteModel(r.Context(), r.PathValue("id")); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

func (a *API) nodes(w http.ResponseWriter, r *http.Request) error {
	nl, err := a.opts.Deploy.Nodes(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, nl)
	return nil
}

// clearDrain ends a drain the caller knows is over. The drain is named by
// query, not by path, because a model reference carries slashes.
func (a *API) clearDrain(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	cluster, node, reference := q.Get("cluster"), q.Get("node"), q.Get("reference")
	if cluster == "" || node == "" || reference == "" {
		return httpx.BadRequest("cluster, node and reference are required")
	}
	if err := a.opts.Deploy.ClearDrain(r.Context(), cluster, node, reference); err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

func (a *API) listDeployments(w http.ResponseWriter, r *http.Request) error {
	ds, err := a.opts.Deploy.ListDeployments(r.Context())
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"deployments": ds})
	return nil
}

func (a *API) createDeployment(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		ModelID string `json:"model_id"`
		Cluster string `json:"cluster"`
		Node    string `json:"node"`
	}
	if err := httpx.ReadJSON(r, &in); err != nil {
		return err
	}
	if in.ModelID == "" || in.Cluster == "" || in.Node == "" {
		return httpx.Unprocessable("model_id, cluster and node are required")
	}
	d, err := a.opts.Deploy.CreateDeployment(r.Context(), in.ModelID, in.Cluster, in.Node)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, d)
	return nil
}

// deleteDeployment answers 202: the loop removes the Oakestra service and
// then the row, which the client sees by polling the list.
func (a *API) deleteDeployment(w http.ResponseWriter, r *http.Request) error {
	if err := a.opts.Deploy.DeleteDeployment(r.Context(), r.PathValue("id")); err != nil {
		return err
	}
	w.WriteHeader(http.StatusAccepted)
	return nil
}

func (a *API) retryDeployment(w http.ResponseWriter, r *http.Request) error {
	d, err := a.opts.Deploy.RetryDeployment(r.Context(), r.PathValue("id"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusAccepted, d)
	return nil
}

func (a *API) listKeys(w http.ResponseWriter, r *http.Request) error {
	u, _ := auth.UserFrom(r.Context())
	var keys []auth.Key
	var err error
	if u.Admin {
		keys, err = a.opts.Keys.List(r.Context())
	} else {
		keys, err = a.opts.Keys.ListOwned(r.Context(), u.Name)
	}
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"keys": keys})
	return nil
}

func (a *API) createKey(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Name string `json:"name"`
	}
	if err := httpx.ReadJSON(r, &in); err != nil {
		return err
	}
	u, _ := auth.UserFrom(r.Context())
	key, secret, err := a.opts.Keys.Create(r.Context(), in.Name, u.Name, u.Admin)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{"key": key, "secret": secret})
	return nil
}

func (a *API) deleteKey(w http.ResponseWriter, r *http.Request) error {
	u, _ := auth.UserFrom(r.Context())
	var err error
	if u.Admin {
		err = a.opts.Keys.Revoke(r.Context(), r.PathValue("id"))
	} else {
		err = a.opts.Keys.RevokeOwned(r.Context(), r.PathValue("id"), u.Name)
	}
	if err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}
