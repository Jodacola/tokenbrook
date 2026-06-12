// Command tokenbrook-hook is invoked by Claude Code hooks. It reads the hook's
// JSON from stdin, maps it to an anonymized event, and fires it (best-effort) at
// the server. It must never hang or fail in a way that disrupts Claude Code, so
// it uses a short timeout and always exits 0.
package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"time"

	"tokenbrook/internal/anon"
	"tokenbrook/internal/event"
)

type hookInput struct {
	Hook      string `json:"hook_event_name"`
	SessionID string `json:"session_id"`
	// AgentID uniquely identifies the subagent. Claude Code names this field
	// "agent_id" (NOT "subagent_id") — getting it wrong makes every subagent
	// hash to the same char_id, so they collapse into a single character.
	AgentID   string `json:"agent_id"`
	AgentType string `json:"agent_type"`
}

func main() {
	cfg, _ := anon.LoadOrInit()

	data, _ := io.ReadAll(io.LimitReader(os.Stdin, 1<<20))
	var in hookInput
	if json.Unmarshal(data, &in) != nil {
		return
	}

	e, ok := build(cfg, in)
	if !ok {
		return
	}
	send(cfg, e)
}

// build maps a hook event to its anonymized world event.
func build(c *anon.Config, in hookInput) (event.Event, bool) {
	e := event.Event{V: 1, TS: time.Now().UnixMilli(), Office: c.Token(in.SessionID)}
	switch in.Hook {
	case "SessionStart":
		e.Type = event.OfficeOpen
	case "SessionEnd":
		e.Type = event.OfficeClose
	case "SubagentStart":
		e.Type = event.CharEnter
		e.Char = c.Token(in.AgentID)
		e.Look = c.Num(in.AgentType)
	case "SubagentStop":
		e.Type = event.CharLeave
		e.Char = c.Token(in.AgentID)
	case "UserPromptSubmit":
		e.Type = event.LeadBusy
	case "Stop":
		e.Type = event.LeadIdle
	default:
		return e, false
	}
	if in.SessionID == "" {
		return e, false
	}
	// Char events need a real per-subagent id; without one every subagent would
	// hash to the same token and overwrite each other. Skip rather than emit a
	// colliding character.
	if (e.Type == event.CharEnter || e.Type == event.CharLeave) && in.AgentID == "" {
		return e, false
	}
	return e, true
}

func send(c *anon.Config, e event.Event) {
	b, err := json.Marshal(e)
	if err != nil {
		return
	}
	req, err := http.NewRequest(http.MethodPost, c.URL, bytes.NewReader(b))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 250 * time.Millisecond}
	if resp, err := client.Do(req); err == nil {
		resp.Body.Close()
	}
}
