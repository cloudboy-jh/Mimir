package sessionimport

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestOpenCodeDiscoverUsesBoundedCommandsAndReconstructsDirectTurns(t *testing.T) {
	var calls []string
	adapter := OpenCodeAdapter{Command: func(_ context.Context, name string, args ...string) ([]byte, error) {
		calls = append(calls, name+" "+strings.Join(args, " "))
		switch strings.Join(args, " ") {
		case "session list --format json --max-count 1000":
			return []byte(`[{"id":"ses_1"}]`), nil
		case "session export ses_1":
			return []byte(`{
                    "info":{"id":"ses_1","title":"Historical work","directory":"/work/mimir","time":{"created":1000,"updated":5000}},
                    "messages":[
                      {"info":{"id":"u1","role":"user","time":{"created":1100}},"parts":[{"type":"text","text":"fix it"}]},
                      {"info":{"id":"a1","parentID":"u1","role":"assistant","providerID":"anthropic","modelID":"claude","time":{"created":2000,"completed":3000},"tokens":{"input":7,"output":3,"cache":{"read":2}}},"parts":[{"type":"text","text":"fixed"},{"type":"tool","tool":"edit","state":{"status":"completed","input":{"path":"x"},"output":"ok"}}]},
                      {"info":{"id":"a2","parentID":"u1","role":"assistant","providerID":"openrouter","modelID":"openai/gpt-5","time":{"created":3500,"completed":4000}},"parts":[]}
                    ]}`), nil
		default:
			return nil, fmt.Errorf("unexpected command")
		}
	}, MaxCommandBytes: 1 << 20}
	sessions, err := adapter.Discover(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"opencode session list --format json --max-count 1000", "opencode session export ses_1"}; !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls = %#v", calls)
	}
	if len(sessions) != 1 {
		t.Fatalf("sessions = %d", len(sessions))
	}
	session := sessions[0]
	if session.ID != "ses_1" || session.Repo != "mimir" || session.Title != "Historical work" || session.SkippedOpenRouter != 1 {
		t.Fatalf("session = %#v", session)
	}
	if len(session.Exchanges) != 1 {
		t.Fatalf("exchanges = %d", len(session.Exchanges))
	}
	exchange := session.Exchanges[0]
	if exchange.ExchangeID != "a1" || exchange.Provider != "anthropic" || exchange.Usage != (Usage{InputTokens: 9, OutputTokens: 3}) || exchange.LatencyMS != 1000 {
		t.Fatalf("exchange = %#v", exchange)
	}
	if len(exchange.Tools) != 1 || exchange.Tools[0].Name != "edit" {
		t.Fatalf("tools = %#v", exchange.Tools)
	}
}

func TestOpenCodeV2ExportReconstructsDirectTurns(t *testing.T) {
	adapter := OpenCodeAdapter{Command: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		if strings.Join(args, " ") != "session export ses_2" {
			return nil, fmt.Errorf("unexpected command %v", args)
		}
		return []byte(`{
            "info":{"id":"ses_2","title":"V2 work","location":{"directory":"/work/mimir"},"time":{"created":1000,"updated":9000}},
            "messages":[
              {"id":"m0","type":"model-switched","time":{"created":900},"model":{"id":"claude","providerID":"anthropic"}},
              {"id":"u1","type":"user","time":{"created":1100},"text":"fix it","files":[{"data":"U0VDUkVUQllURVM=","mime":"text/plain","name":"a.txt","source":{"type":"uri","uri":"file:///a.txt"}}]},
              {"id":"a1","type":"assistant","agent":"build","model":{"id":"claude","providerID":"anthropic"},"time":{"created":2000,"completed":3000},"finish":"tool-calls","tokens":{"input":7,"output":3,"reasoning":1,"cache":{"read":2,"write":0}},
               "content":[{"type":"reasoning","text":"think"},{"type":"text","text":"fixed"},
                 {"type":"tool","id":"c1","name":"edit","time":{"created":2100},"state":{"status":"completed","input":{"path":"x"},"content":[{"type":"text","text":"ok"}]}},
                 {"type":"tool","id":"c2","name":"shell","time":{"created":2200},"state":{"status":"error","input":{"command":"false"},"error":{"type":"tool","message":"exit 1"}}}]},
              {"id":"a2","type":"assistant","agent":"build","model":{"id":"claude","providerID":"anthropic"},"time":{"created":3100,"completed":3600},"tokens":{"input":1,"output":1,"reasoning":0,"cache":{"read":0,"write":0}},"content":[{"type":"text","text":"done"}]},
              {"id":"a3","type":"assistant","agent":"build","model":{"id":"openai/gpt-5","providerID":"openrouter"},"time":{"created":4000,"completed":4500},"content":[]},
              {"id":"a4","type":"assistant","agent":"build","model":{"id":"claude","providerID":"anthropic"},"time":{"created":5000},"content":[]}
            ]}`), nil
	}, MaxCommandBytes: 1 << 20}
	sessions, err := adapter.DiscoverWithOptions(context.Background(), Options{SourceIDs: []string{"ses_2"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(sessions) != 1 {
		t.Fatalf("sessions = %d", len(sessions))
	}
	session := sessions[0]
	if session.Repo != "mimir" || session.Title != "V2 work" || session.SkippedOpenRouter != 1 || session.SkippedInvalid != 1 || len(session.Exchanges) != 2 {
		t.Fatalf("session = %#v", session)
	}
	first := session.Exchanges[0]
	if first.ExchangeID != "a1" || first.Provider != "anthropic" || first.Model != "claude" || first.Usage != (Usage{InputTokens: 9, OutputTokens: 3}) || first.LatencyMS != 1000 {
		t.Fatalf("exchange = %#v", first)
	}
	if want := []ToolActivity{{Name: "edit", Input: map[string]any{"path": "x"}, Status: "succeeded", Output: "ok"}, {Name: "shell", Input: map[string]any{"command": "false"}, Status: "failed", Output: "exit 1"}}; !reflect.DeepEqual(first.Tools, want) {
		t.Fatalf("tools = %#v", first.Tools)
	}
	request := first.Request.(map[string]any)
	response := first.Response.(map[string]any)
	if request["message_id"] != "u1" || response["parent_message_id"] != "u1" || response["stop_reason"] != "tool-calls" {
		t.Fatalf("request = %#v response = %#v", request, response)
	}
	encoded, _ := json.Marshal(first)
	if strings.Contains(string(encoded), "U0VDUkVUQllURVM") {
		t.Fatalf("file bytes leaked into exchange: %s", encoded)
	}
	if !strings.Contains(string(encoded), `"filename":"a.txt"`) || !strings.Contains(string(encoded), `"error":"exit 1"`) {
		t.Fatalf("exchange = %s", encoded)
	}
	if second := session.Exchanges[1]; second.ExchangeID != "a2" || second.Response.(map[string]any)["parent_message_id"] != "u1" {
		t.Fatalf("second = %#v", second)
	}
}

func TestOpenCodeCommandOutputIsBounded(t *testing.T) {
	adapter := OpenCodeAdapter{MaxCommandBytes: 4, Command: func(context.Context, string, ...string) ([]byte, error) { return []byte("12345"), nil }}
	if _, err := adapter.Discover(context.Background()); err == nil || !strings.Contains(err.Error(), "exceeds 4 bytes") {
		t.Fatalf("error = %v", err)
	}
}

func TestOpenCodeSessionCountIsBounded(t *testing.T) {
	adapter := OpenCodeAdapter{MaxSessions: 1, Command: func(context.Context, string, ...string) ([]byte, error) {
		return []byte(`[{"id":"a"},{"id":"b"}]`), nil
	}}
	if _, err := adapter.Discover(context.Background()); err == nil || !strings.Contains(err.Error(), "exceeds 1") {
		t.Fatalf("error = %v", err)
	}
}

func TestOpenCodeExactIDsExportDirectlyAndApplyBefore(t *testing.T) {
	var calls []string
	adapter := OpenCodeAdapter{Command: func(_ context.Context, _ string, args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		id := args[len(args)-1]
		created := 1000
		if id == "new" {
			created = 3000
		}
		return []byte(fmt.Sprintf(`{"info":{"id":%q,"time":{"created":%d}},"messages":[]}`, id, created)), nil
	}}
	sessions, err := adapter.DiscoverWithOptions(context.Background(), Options{SourceIDs: []string{"new", "old", "old"}, Before: time.UnixMilli(2000)})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"session export new", "session export old"}; !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls = %#v", calls)
	}
	if len(sessions) != 1 || sessions[0].SourceID != "old" {
		t.Fatalf("sessions = %#v", sessions)
	}
}
