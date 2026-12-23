package config

import (
	"log/slog"
	"maps"
	"strings"
	"testing"
	"time"
)

func base() map[string]string {
	return map[string]string{
		"OAKAI_OAKESTRA_USER":     "ooa",
		"OAKAI_OAKESTRA_PASSWORD": "secret",
	}
}

func with(m map[string]string, kv ...string) map[string]string {
	out := maps.Clone(m)
	for i := 0; i < len(kv); i += 2 {
		out[kv[i]] = kv[i+1]
	}
	return out
}

func TestLoadDefaults(t *testing.T) {
	c, err := LoadFrom(base())
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	checks := []struct {
		name      string
		got, want any
	}{
		{"Listen", c.Listen, ":8080"},
		{"AdminListen", c.AdminListen, ":8081"},
		{"PublicURL", c.PublicURL, ""},
		{"DataDir", c.DataDir, "/data"},
		{"LogLevel", c.LogLevel, slog.LevelInfo},
		{"Oakestra.API", c.Oakestra.API, "http://system_manager:10000"},
		{"Oakestra.Org", c.Oakestra.Org, ""},
		{"ClusterAbstractorPort", c.ClusterAbstractorPort, 11012},
		{"AppName", c.AppName, "openaiapi"},
		{"AppNS", c.AppNS, "ooa"},
		{"EnginePortRange", c.EnginePortRange, PortRange{Lo: 18000, Hi: 18999}},
		{"DefaultEngineImage", c.DefaultEngineImage, "docker.io/vllm/vllm-openai:v0.34.0"},
		{"ModelCSIDriver", c.ModelCSIDriver, "model.csi.modelpack.org"},
		{"ModelCSIRefKey", c.ModelCSIRefKey, "model.csi.modelpack.org/reference"},
		{"ModelCSIAsyncMount", c.ModelCSIAsyncMount, true},
		{"ModelCSIStatusPort", c.ModelCSIStatusPort, 0},
		{"ModelCSIStatusToken", c.ModelCSIStatusToken, ""},
		{"ModelMountPath", c.ModelMountPath, "/model"},
		{"PollInterval", c.PollInterval, 5 * time.Second},
		{"ScheduleTimeout", c.ScheduleTimeout, 15 * time.Minute},
		{"StartupTimeout", c.StartupTimeout, 30 * time.Minute},
		{"Scheduler", c.Scheduler, "least-inflight"},
		{"MaxAttempts", c.MaxAttempts, 3},
		{"MaxBodyBytes", c.MaxBodyBytes, ByteSize(16 << 20)},
		{"DebugHeaders", c.DebugHeaders, false},
		{"AuthURL", c.AuthURL, "http://system_manager:10000/api"},
		{"AdminAuth", c.AdminAuth, AdminAuthIntrospect},
	}
	for _, ch := range checks {
		if ch.got != ch.want {
			t.Errorf("%s = %v, want %v", ch.name, ch.got, ch.want)
		}
	}
	if len(c.Warnings()) != 0 {
		t.Errorf("default warnings %q", c.Warnings())
	}
}

func TestLoadParsesEverything(t *testing.T) {
	c, err := LoadFrom(with(base(),
		"OAKAI_LOG_LEVEL", "debug",
		"OAKAI_PUBLIC_URL", "https://llm.example.org",
		"OAKAI_ENGINE_PORT_RANGE", "20000-20009",
		"OAKAI_CLUSTER_ABSTRACTOR_OVERRIDES", "c1=http://10.0.0.1:11012,c2=https://ra.example/base/",
		"OAKAI_POLL_INTERVAL", "1s",
		"OAKAI_MAX_BODY_BYTES", "1048576",
		"OAKAI_DEBUG_HEADERS", "true",
		"OAKAI_ADMIN_AUTH", "none",
		"OAKAI_MODEL_CSI_ASYNC_MOUNT", "false",
		"OAKAI_MODEL_CSI_STATUS_TOKEN", "tok",
	))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if c.LogLevel != slog.LevelDebug || c.PollInterval != time.Second || !c.DebugHeaders {
		t.Errorf("config = %+v", c)
	}
	if c.ModelCSIAsyncMount || c.ModelCSIStatusToken != "tok" {
		t.Errorf("async mount %v, status token %q", c.ModelCSIAsyncMount, c.ModelCSIStatusToken)
	}
	if c.MaxBodyBytes != 1<<20 {
		t.Errorf("MaxBodyBytes = %d", c.MaxBodyBytes)
	}
	if c.EnginePortRange != (PortRange{Lo: 20000, Hi: 20009}) {
		t.Errorf("EnginePortRange = %v", c.EnginePortRange)
	}
	if got := c.AbstractorURL("c2", "id2", "1.2.3.4"); got != "https://ra.example/base" {
		t.Errorf("override by name = %q", got)
	}
	if got := c.AbstractorURL("other", "c1", "1.2.3.4"); got != "http://10.0.0.1:11012" {
		t.Errorf("override by id = %q", got)
	}
	if got := c.AbstractorURL("other", "id", "1.2.3.4"); got != "http://1.2.3.4:11012" {
		t.Errorf("default = %q", got)
	}
	if got := c.AbstractorURL("x", "y", "fd00::1"); got != "http://[fd00::1]:11012" {
		t.Errorf("ipv6 = %q", got)
	}
	joined := strings.Join(c.Warnings(), "\n")
	for _, want := range []string{"OAKAI_ADMIN_AUTH=none", "OAKAI_DEBUG_HEADERS", "OAKAI_MODEL_CSI_STATUS_TOKEN"} {
		if !strings.Contains(joined, want) {
			t.Errorf("warnings %q lack %q", joined, want)
		}
	}
}

func TestByteSize(t *testing.T) {
	for in, want := range map[string]ByteSize{"0": 0, "512": 512, "4KiB": 4 << 10, "16MiB": 16 << 20, "2 GiB": 2 << 30} {
		var s ByteSize
		if err := s.UnmarshalText([]byte(in)); err != nil || s != want {
			t.Errorf("%q = %d, %v; want %d", in, s, err, want)
		}
	}
	for _, in := range []string{"", "16MB", "-1", "x"} {
		var s ByteSize
		if err := s.UnmarshalText([]byte(in)); err == nil {
			t.Errorf("%q accepted as %d", in, s)
		}
	}
}

func TestValidateErrors(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
		want string
	}{
		{"public url bad scheme", with(base(), "OAKAI_PUBLIC_URL", "ftp://x"), "OAKAI_PUBLIC_URL"},
		{"no user", with(base(), "OAKAI_OAKESTRA_USER", ""), "OAKAI_OAKESTRA_USER"},
		{"same listeners", with(base(), "OAKAI_ADMIN_LISTEN", ":8080"), "must differ"},
		{"bad admin auth", with(base(), "OAKAI_ADMIN_AUTH", "jwt"), "OAKAI_ADMIN_AUTH"},
		{"bad auth url", with(base(), "OAKAI_AUTH_URL", "system_manager"), "OAKAI_AUTH_URL"},
		{"bad app name", with(base(), "OAKAI_APP_NAME", "oak-ai"), "OAKAI_APP_NAME"},
		{"bad override", with(base(), "OAKAI_CLUSTER_ABSTRACTOR_OVERRIDES", "c1=10.0.0.1"), "OAKAI_CLUSTER_ABSTRACTOR_OVERRIDES"},
		{"relative mount", with(base(), "OAKAI_MODEL_MOUNT_PATH", "model"), "OAKAI_MODEL_MOUNT_PATH"},
		{"tiny interval", with(base(), "OAKAI_POLL_INTERVAL", "10ms"), "OAKAI_POLL_INTERVAL"},
		{"no attempts", with(base(), "OAKAI_MAX_ATTEMPTS", "0"), "OAKAI_MAX_ATTEMPTS"},
		{"inverted ports", with(base(), "OAKAI_ENGINE_PORT_RANGE", "19000-18000"), "port range"},
		{"ports not a range", with(base(), "OAKAI_ENGINE_PORT_RANGE", "18000"), "port range"},
		{"bad duration", with(base(), "OAKAI_SCHEDULE_TIMEOUT", "soon"), "OAKAI_SCHEDULE_TIMEOUT"},
		{"bad size", with(base(), "OAKAI_MAX_BODY_BYTES", "big"), "OAKAI_MAX_BODY_BYTES"},
		{"status port too high", with(base(), "OAKAI_MODEL_CSI_STATUS_PORT", "70000"), "OAKAI_MODEL_CSI_STATUS_PORT"},
		{"status port negative", with(base(), "OAKAI_MODEL_CSI_STATUS_PORT", "-1"), "OAKAI_MODEL_CSI_STATUS_PORT"},
		{"status port not a number", with(base(), "OAKAI_MODEL_CSI_STATUS_PORT", "grpc"), "OAKAI_MODEL_CSI_STATUS_PORT"},
		{"bad async mount", with(base(), "OAKAI_MODEL_CSI_ASYNC_MOUNT", "maybe"), "OAKAI_MODEL_CSI_ASYNC_MOUNT"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := LoadFrom(tt.env)
			if err == nil {
				t.Fatal("LoadFrom succeeded")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not mention %q", err, tt.want)
			}
		})
	}
}

// In a p2p network Oakestra's own variables are enough: the definition's
// service account and system manager URL are neither needed nor checked.
func TestP2PPlane(t *testing.T) {
	p2p := map[string]string{"ORCHESTRATION_PLANE": "p2p", "OAKESTRA_API_SOCKET": "/run/oakestra/api.sock"}
	c, err := LoadFrom(with(p2p, "OAKAI_OAKESTRA_API", "not a url", "OAKAI_AUTH_URL", "neither"))
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if !c.P2P() || c.APISocket != "/run/oakestra/api.sock" || c.AdminAuth != AdminAuthHeaders {
		t.Fatalf("config = plane %q socket %q auth %q", c.Plane, c.APISocket, c.AdminAuth)
	}
	if c, err := LoadFrom(with(p2p, "OAKAI_ADMIN_AUTH", "none")); err != nil || c.AdminAuth != AdminAuthNone {
		t.Fatalf("explicit none: %q, %v", c.AdminAuth, err)
	}
	for name, plane := range map[string]string{"root": "root", "cluster": "cluster", "unset": ""} {
		c, err := LoadFrom(with(base(), "ORCHESTRATION_PLANE", plane))
		if err != nil || c.P2P() || c.AdminAuth != AdminAuthIntrospect {
			t.Errorf("%s: p2p %v auth %q err %v", name, c.P2P(), c.AdminAuth, err)
		}
	}
	for _, tt := range []struct {
		name string
		env  map[string]string
		want string
	}{
		{"no socket", map[string]string{"ORCHESTRATION_PLANE": "p2p"}, "OAKESTRA_API_SOCKET"},
		{"relative socket", with(p2p, "OAKESTRA_API_SOCKET", "api.sock"), "OAKESTRA_API_SOCKET"},
		{"introspect without a system manager", with(p2p, "OAKAI_ADMIN_AUTH", "introspect"), "OAKAI_ADMIN_AUTH=introspect"},
		{"headers outside p2p", with(base(), "OAKAI_ADMIN_AUTH", "headers"), "OAKAI_ADMIN_AUTH=headers"},
		{"headers on a root", with(base(), "OAKAI_ADMIN_AUTH", "headers", "ORCHESTRATION_PLANE", "root"), "OAKAI_ADMIN_AUTH=headers"},
		{"no service account on a root", map[string]string{"ORCHESTRATION_PLANE": "root"}, "OAKAI_OAKESTRA_USER"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			_, err := LoadFrom(tt.env)
			if err == nil || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %v does not mention %q", err, tt.want)
			}
		})
	}
}

func TestValidateReportsAllProblems(t *testing.T) {
	_, err := LoadFrom(map[string]string{
		"OAKAI_APP_NS":          "a.b",
		"OAKAI_STARTUP_TIMEOUT": "0s",
	})
	if err == nil {
		t.Fatal("LoadFrom succeeded")
	}
	for _, want := range []string{"OAKAI_OAKESTRA_USER", "OAKAI_OAKESTRA_PASSWORD", "OAKAI_APP_NS", "OAKAI_STARTUP_TIMEOUT"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not mention %s", err, want)
		}
	}
}

func TestCatalogRepoOff(t *testing.T) {
	const repo = "robertjndw/oakestra-modelpack-models"
	for _, tt := range []struct {
		kv   []string
		want string
	}{
		{nil, repo},
		{[]string{"OAKAI_CATALOG_REPO", ""}, ""},
		{[]string{"OAKAI_CATALOG_REPO", " "}, ""},
		{[]string{"OOA_CATALOG_REPO", ""}, ""},
		{[]string{"OOA_CATALOG_REPO", "", "OAKAI_CATALOG_REPO", "acme/models"}, "acme/models"},
	} {
		c, err := LoadFrom(with(base(), tt.kv...))
		if err != nil || c.CatalogRepo != tt.want {
			t.Errorf("%q: CatalogRepo = %q, %v; want %q", tt.kv, c.CatalogRepo, err, tt.want)
		}
	}
}

func TestLegacyEnv(t *testing.T) {
	c, err := LoadFrom(map[string]string{
		"OOA_OAKESTRA_USER":     "old",
		"OOA_OAKESTRA_PASSWORD": "secret",
		"OOA_POLL_INTERVAL":     "9s",
		"OAKAI_POLL_INTERVAL":   "7s",
	})
	if err != nil {
		t.Fatalf("LoadFrom: %v", err)
	}
	if c.Oakestra.User != "old" || c.Oakestra.Password != "secret" {
		t.Errorf("legacy values not read: %+v", c.Oakestra)
	}
	if c.PollInterval != 7*time.Second {
		t.Errorf("PollInterval = %v, the OAKAI_ name must win", c.PollInterval)
	}
	want := "OOA_OAKESTRA_PASSWORD, OOA_OAKESTRA_USER, OOA_POLL_INTERVAL"
	var legacy []string
	for _, w := range c.Warnings() {
		if strings.Contains(w, "deprecated") {
			legacy = append(legacy, w)
		}
	}
	if len(legacy) != 1 || !strings.HasSuffix(legacy[0], want) {
		t.Errorf("want one warning naming %s, got %q", want, legacy)
	}

	_, err = LoadFrom(with(base(), "OOA_POLL_INTERVAL", "soon"))
	if err == nil || !strings.Contains(err.Error(), "OAKAI_POLL_INTERVAL") || !strings.Contains(err.Error(), "OOA_ variables are read") {
		t.Errorf("parse error does not explain the legacy name: %v", err)
	}
}
