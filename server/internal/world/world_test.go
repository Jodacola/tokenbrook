package world

import (
	"testing"

	"tokenbrook/internal/event"
)

func ev(t event.Type, office, char string, ts int64) event.Event {
	return event.Event{V: 1, Type: t, Office: office, Char: char, TS: ts}
}

func TestLifecycle(t *testing.T) {
	w := New()
	w.Apply(ev(event.OfficeOpen, "o1", "", 1))
	w.Apply(ev(event.CharEnter, "o1", "c1", 2))
	w.Apply(ev(event.CharEnter, "o1", "c2", 3))

	snap := w.Snapshot()
	if len(snap.Offices) != 1 || len(snap.Offices[0].Chars) != 2 {
		t.Fatalf("expected 1 office with 2 chars, got %+v", snap.Offices)
	}

	w.Apply(ev(event.CharLeave, "o1", "c1", 4))
	if got := len(w.Snapshot().Offices[0].Chars); got != 1 {
		t.Fatalf("expected 1 char after leave, got %d", got)
	}

	w.Apply(ev(event.OfficeClose, "o1", "", 5))
	if got := len(w.Snapshot().Offices); got != 0 {
		t.Fatalf("expected 0 offices after close, got %d", got)
	}
}

func TestLeadState(t *testing.T) {
	w := New()
	w.Apply(ev(event.LeadBusy, "o1", "", 1)) // office auto-created
	if w.Snapshot().Offices[0].Lead != "busy" {
		t.Fatal("expected lead busy")
	}
	w.Apply(ev(event.LeadIdle, "o1", "", 2))
	if w.Snapshot().Offices[0].Lead != "idle" {
		t.Fatal("expected lead idle")
	}
}

func TestSweepReapsStale(t *testing.T) {
	w := New()
	w.Apply(ev(event.OfficeOpen, "stale", "", 1000))
	w.Apply(ev(event.OfficeOpen, "fresh", "", 10000))

	deltas := w.Sweep(5000, 10000) // cutoff = 5000; "stale" (1000) reaped
	if len(deltas) != 1 {
		t.Fatalf("expected 1 close delta, got %d", len(deltas))
	}
	snap := w.Snapshot()
	if len(snap.Offices) != 1 || snap.Offices[0].ID != "fresh" {
		t.Fatalf("expected only fresh office to remain, got %+v", snap.Offices)
	}
}
