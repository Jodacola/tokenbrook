// Package world holds the authoritative in-memory state: which offices exist,
// each office's lead busy/idle state, and which characters are currently present.
// A single writer goroutine calls Apply, so the mutex only guards against
// concurrent snapshot reads from SSE connections.
package world

import (
	"encoding/json"
	"sync"

	"tokenbrook/internal/event"
)

type Char struct {
	ID    string `json:"id"`
	Look  string `json:"look"`
	Since int64  `json:"since"`
}

type Office struct {
	ID       string
	Lead     string // "busy" | "idle"
	Chars    map[string]*Char
	LastSeen int64 // server unix ms of last touch (for TTL reaping)
}

type World struct {
	mu      sync.Mutex
	offices map[string]*Office
}

func New() *World {
	return &World{offices: map[string]*Office{}}
}

func (w *World) ensure(id string, now int64) *Office {
	o := w.offices[id]
	if o == nil {
		o = &Office{ID: id, Lead: "idle", Chars: map[string]*Char{}}
		w.offices[id] = o
	}
	o.LastSeen = now
	return o
}

// Apply mutates state for one event and returns the JSON delta to broadcast.
// e.TS is expected to be the server receive time (stamped at ingest).
func (w *World) Apply(e event.Event) []byte {
	w.mu.Lock()
	defer w.mu.Unlock()

	switch e.Type {
	case event.OfficeOpen:
		w.ensure(e.Office, e.TS)
	case event.OfficeClose:
		delete(w.offices, e.Office)
	case event.CharEnter:
		o := w.ensure(e.Office, e.TS)
		o.Chars[e.Char] = &Char{ID: e.Char, Look: e.Look, Since: e.TS}
	case event.CharLeave:
		if o := w.offices[e.Office]; o != nil {
			delete(o.Chars, e.Char)
			o.LastSeen = e.TS
		}
	case event.LeadBusy:
		w.ensure(e.Office, e.TS).Lead = "busy"
	case event.LeadIdle:
		w.ensure(e.Office, e.TS).Lead = "idle"
	}

	b, _ := json.Marshal(e)
	return b
}

// OfficeSnapshot / Snapshot are sent to each SSE client on connect so late
// joiners see the full current world before receiving deltas.
type OfficeSnapshot struct {
	ID    string `json:"id"`
	Lead  string `json:"lead"`
	Chars []Char `json:"chars"`
}

type Snapshot struct {
	Type    string           `json:"type"`
	Offices []OfficeSnapshot `json:"offices"`
}

func (w *World) Snapshot() Snapshot {
	w.mu.Lock()
	defer w.mu.Unlock()

	snap := Snapshot{Type: "snapshot", Offices: []OfficeSnapshot{}}
	for _, o := range w.offices {
		os := OfficeSnapshot{ID: o.ID, Lead: o.Lead, Chars: []Char{}}
		for _, c := range o.Chars {
			os.Chars = append(os.Chars, *c)
		}
		snap.Offices = append(snap.Offices, os)
	}
	return snap
}

// Sweep removes offices untouched for longer than ttlMillis and returns the
// synthetic office_close deltas to broadcast. Covers crashes that skip
// SessionEnd / SubagentStop.
func (w *World) Sweep(ttlMillis, now int64) [][]byte {
	w.mu.Lock()
	defer w.mu.Unlock()

	cutoff := now - ttlMillis
	var deltas [][]byte
	for id, o := range w.offices {
		if o.LastSeen < cutoff {
			delete(w.offices, id)
			b, _ := json.Marshal(event.Event{V: 1, Type: event.OfficeClose, Office: id, TS: now})
			deltas = append(deltas, b)
		}
	}
	return deltas
}
