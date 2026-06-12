// Package event defines the small, anonymized wire/world event shared by the
// hook CLI and the server. Nothing here is human-identifying: ids are opaque
// tokens produced by the CLI's per-install HMAC.
package event

import "errors"

type Type string

const (
	OfficeOpen  Type = "office_open"  // SessionStart  -> an office appears
	OfficeClose Type = "office_close" // SessionEnd    -> office removed
	CharEnter   Type = "char_enter"   // SubagentStart -> character walks in
	CharLeave   Type = "char_leave"   // SubagentStop  -> character walks out
	LeadBusy    Type = "lead_busy"    // UserPromptSubmit -> lead working
	LeadIdle    Type = "lead_idle"    // Stop          -> lead idle
)

// Event is the JSON exchanged on /ingest and rebroadcast over SSE.
type Event struct {
	V      int    `json:"v"`
	Type   Type   `json:"type"`
	Office string `json:"office_id"`
	Char   string `json:"char_id,omitempty"`
	Look   string `json:"look,omitempty"` // numeric token; frontend does look % count
	TS     int64  `json:"ts"`             // unix ms (server-stamped on ingest)
}

func known(t Type) bool {
	switch t {
	case OfficeOpen, OfficeClose, CharEnter, CharLeave, LeadBusy, LeadIdle:
		return true
	}
	return false
}

// Validate guards the ingest path against malformed/oversized payloads.
func (e *Event) Validate() error {
	if !known(e.Type) {
		return errors.New("unknown type")
	}
	if e.Office == "" || len(e.Office) > 64 {
		return errors.New("bad office_id")
	}
	if e.Type == CharEnter || e.Type == CharLeave {
		if e.Char == "" || len(e.Char) > 64 {
			return errors.New("bad char_id")
		}
	}
	if len(e.Look) > 32 {
		return errors.New("bad look")
	}
	return nil
}
