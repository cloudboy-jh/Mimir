package doctor

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/cloudboy-jh/mimir/internal/install"
)

func openCodeArtifacts(path string, status install.ArtifactStatus) install.ArtifactReport {
	return install.ArtifactReport{Artifacts: []install.ArtifactResult{{Harness: "opencode", Source: "plugins/opencode/mimir.ts", Path: path, Status: status}}}
}

func runOpenCodeCheck(t *testing.T, artifacts install.ArtifactReport, plugins func(context.Context) ([]byte, error)) []Check {
	t.Helper()
	var checks []Check
	Service{OpenCodePlugins: plugins}.addOpenCodePluginCheck(context.Background(), artifacts, func(name, status, detail, repair string) {
		checks = append(checks, Check{Name: name, Status: status, Detail: detail, Repair: repair})
	})
	return checks
}

func TestOpenCodePluginCheckReportsLiveLoadState(t *testing.T) {
	const managed = "/home/u/.config/opencode/plugins/mimir.ts"
	for _, test := range []struct {
		name, response, status, detail string
	}{
		{"active by id", `{"data":[{"id":"mimir","source":{"type":"local","path":"/elsewhere/mimir.ts"},"state":{"status":"active"}}]}`, "ok", "loaded by OpenCode"},
		{"active by path", `{"data":[{"source":{"type":"local","path":"` + managed + `"},"state":{"status":"active"}}]}`, "ok", "loaded by OpenCode"},
		{"failed load", `{"data":[{"source":{"type":"local","path":"` + managed + `"},"state":{"status":"failed","error":"Plugin must export a default definition","ref":"err_1"}}]}`, "failed", "Plugin must export a default definition (err_1)"},
		{"not discovered", `{"data":[{"id":"other","source":{"type":"package","target":"x"},"state":{"status":"active"}}]}`, "failed", "did not discover"},
		{"bare list", `[{"id":"mimir","source":{"type":"local","path":"x"},"state":{"status":"active"}}]`, "ok", "loaded by OpenCode"},
		{"invalid", `not json`, "skipped", "invalid OpenCode plugin status"},
	} {
		t.Run(test.name, func(t *testing.T) {
			checks := runOpenCodeCheck(t, openCodeArtifacts(managed, install.ArtifactCurrent), func(context.Context) ([]byte, error) { return []byte(test.response), nil })
			if len(checks) != 1 || checks[0].Name != "opencode.plugin-status" || checks[0].Status != test.status || !strings.Contains(checks[0].Detail, test.detail) {
				t.Fatalf("checks = %#v", checks)
			}
		})
	}
}

func TestOpenCodePluginCheckSkipsWithoutOpenCodeOrManagedPlugin(t *testing.T) {
	unavailable := func(context.Context) ([]byte, error) { return nil, errOpenCodeUnavailable }
	if checks := runOpenCodeCheck(t, openCodeArtifacts("/p/mimir.ts", install.ArtifactCurrent), unavailable); len(checks) != 1 || checks[0].Status != "skipped" || checks[0].Repair != "" {
		t.Fatalf("unavailable = %#v", checks)
	}
	failing := func(context.Context) ([]byte, error) { return nil, errors.New("service not running") }
	if checks := runOpenCodeCheck(t, openCodeArtifacts("/p/mimir.ts", install.ArtifactCurrent), failing); len(checks) != 1 || checks[0].Status != "skipped" || !strings.Contains(checks[0].Detail, "service not running") {
		t.Fatalf("failing = %#v", checks)
	}
	called := false
	probe := func(context.Context) ([]byte, error) { called = true; return nil, nil }
	if checks := runOpenCodeCheck(t, openCodeArtifacts("/p/mimir.ts", install.ArtifactMissing), probe); len(checks) != 0 || called {
		t.Fatalf("missing artifact = %#v called=%v", checks, called)
	}
	if checks := runOpenCodeCheck(t, install.ArtifactReport{}, probe); len(checks) != 0 || called {
		t.Fatalf("no artifact = %#v called=%v", checks, called)
	}
	var none []Check
	Service{}.addOpenCodePluginCheck(context.Background(), openCodeArtifacts("/p/mimir.ts", install.ArtifactCurrent), func(name, status, detail, repair string) {
		none = append(none, Check{Name: name})
	})
	if len(none) != 0 {
		t.Fatalf("nil probe = %#v", none)
	}
}

func TestStructuredReportGroupsPluginStatusAsActive(t *testing.T) {
	structured := Report{Checks: []Check{{Name: "opencode.plugin-status", Status: "failed"}}}.Structured()
	if structured.Active["opencode.plugin-status"].Status != "failed" {
		t.Fatalf("structured = %#v", structured)
	}
}
