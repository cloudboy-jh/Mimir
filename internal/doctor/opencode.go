package doctor

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/cloudboy-jh/mimir/internal/install"
)

const openCodePluginSource = "plugins/opencode/mimir.ts"

var errOpenCodeUnavailable = errors.New("opencode is not on PATH")

// openCodePlugins asks the running OpenCode service which plugins it loaded.
func openCodePlugins(ctx context.Context) ([]byte, error) {
	path, err := exec.LookPath("opencode")
	if err != nil {
		return nil, errOpenCodeUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, path, "api", "get", "/api/plugin").Output()
}

type openCodePlugin struct {
	ID     string `json:"id"`
	Source struct {
		Type string `json:"type"`
		Path string `json:"path"`
	} `json:"source"`
	State struct {
		Status string `json:"status"`
		Error  string `json:"error"`
		Ref    string `json:"ref"`
	} `json:"state"`
}

// addOpenCodePluginCheck reports whether OpenCode actually loaded the managed
// plugin file. A load report only proves some version once loaded; OpenCode's
// plugin list reports the live state, including load errors.
func (s Service) addOpenCodePluginCheck(ctx context.Context, artifacts install.ArtifactReport, add func(string, string, string, string)) {
	if s.OpenCodePlugins == nil {
		return
	}
	var managed string
	for _, artifact := range artifacts.Artifacts {
		if artifact.Source == openCodePluginSource && install.ArtifactUsable(artifact.Status) {
			managed = artifact.Path
		}
	}
	if managed == "" {
		return
	}
	const name = "opencode.plugin-status"
	data, err := s.OpenCodePlugins(ctx)
	if errors.Is(err, errOpenCodeUnavailable) {
		add(name, "skipped", err.Error(), "")
		return
	}
	if err != nil {
		add(name, "skipped", "could not read OpenCode plugin status: "+err.Error(), "start OpenCode, then mimir doctor")
		return
	}
	plugins, err := decodeOpenCodePlugins(data)
	if err != nil {
		add(name, "skipped", "invalid OpenCode plugin status: "+err.Error(), "")
		return
	}
	for _, plugin := range plugins {
		if plugin.ID != "mimir" && !(plugin.Source.Type == "local" && samePath(plugin.Source.Path, managed)) {
			continue
		}
		if plugin.State.Status == "active" {
			add(name, "ok", "loaded by OpenCode · "+managed, "")
			return
		}
		detail := "OpenCode failed to load " + managed
		if plugin.State.Error != "" {
			detail += ": " + plugin.State.Error
		}
		if plugin.State.Ref != "" {
			detail += " (" + plugin.State.Ref + ")"
		}
		add(name, "failed", detail, "run mimir update, then mimir install --harness opencode; the OpenCode log has the error ref")
		return
	}
	add(name, "failed", "OpenCode did not discover "+managed, "run mimir install --harness opencode, then /reload in OpenCode")
}

// decodeOpenCodePlugins accepts `{data: [...]}` from the API or a bare list.
func decodeOpenCodePlugins(data []byte) ([]openCodePlugin, error) {
	var wrapped struct {
		Data []openCodePlugin `json:"data"`
	}
	if err := json.Unmarshal(data, &wrapped); err == nil && wrapped.Data != nil {
		return wrapped.Data, nil
	}
	var plugins []openCodePlugin
	if err := json.Unmarshal(data, &plugins); err != nil {
		return nil, err
	}
	return plugins, nil
}

func samePath(a, b string) bool {
	a, b = filepath.Clean(a), filepath.Clean(b)
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.EqualFold(a, b)
	}
	return a == b
}
