package store

import (
	"path/filepath"
	"testing"

	"tokenbrook/internal/event"
)

func TestAppendReplayAndPrune(t *testing.T) {
	path := filepath.Join(t.TempDir(), "test.db")
	s, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer s.Close()

	evs := []event.Event{
		{V: 1, Type: event.OfficeOpen, Office: "o1", TS: 1000},
		{V: 1, Type: event.CharEnter, Office: "o1", Char: "c1", Look: "7", TS: 2000},
		{V: 1, Type: event.CharLeave, Office: "o1", Char: "c1", TS: 3000},
	}
	for _, e := range evs {
		if err := s.Append(e); err != nil {
			t.Fatalf("append: %v", err)
		}
	}

	got, err := s.Replay(0)
	if err != nil {
		t.Fatalf("replay: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("expected 3 events, got %d", len(got))
	}
	if got[1].Type != event.CharEnter || got[1].Char != "c1" || got[1].Look != "7" {
		t.Fatalf("event round-trip mismatch: %+v", got[1])
	}

	// Replay with a cutoff drops older events.
	if got, _ := s.Replay(2500); len(got) != 1 {
		t.Fatalf("expected 1 event after cutoff, got %d", len(got))
	}

	// Prune removes everything older than the cutoff.
	if err := s.Prune(2500); err != nil {
		t.Fatalf("prune: %v", err)
	}
	if got, _ := s.Replay(0); len(got) != 1 {
		t.Fatalf("expected 1 event after prune, got %d", len(got))
	}
}

func TestReopenPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "persist.db")
	s, err := Open(path)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := s.Append(event.Event{V: 1, Type: event.OfficeOpen, Office: "o1", TS: 1}); err != nil {
		t.Fatalf("append: %v", err)
	}
	s.Close()

	s2, err := Open(path)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer s2.Close()
	if got, _ := s2.Replay(0); len(got) != 1 {
		t.Fatalf("expected 1 persisted event after reopen, got %d", len(got))
	}
}
