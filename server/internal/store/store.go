// Package store is the durability layer: an append-only SQLite event log (WAL)
// used purely for restart recovery. The authoritative state lives in memory;
// this just lets the world be rebuilt after a crash or redeploy. Uses the
// pure-Go modernc driver so the server stays a single static binary (no cgo).
package store

import (
	"database/sql"

	"tokenbrook/internal/event"

	_ "modernc.org/sqlite"
)

type Store struct{ db *sql.DB }

// Open opens (creating if needed) the event log at path and prepares the schema.
func Open(path string) (*Store, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	// One writer goroutine touches this, so a single connection avoids lock churn.
	db.SetMaxOpenConns(1)
	for _, pragma := range []string{
		"PRAGMA journal_mode=WAL",
		"PRAGMA synchronous=NORMAL",
		"PRAGMA busy_timeout=2000",
	} {
		if _, err := db.Exec(pragma); err != nil {
			db.Close()
			return nil, err
		}
	}
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS events (
		ts        INTEGER NOT NULL,
		type      TEXT    NOT NULL,
		office_id TEXT    NOT NULL,
		char_id   TEXT,
		look      TEXT
	)`)
	if err != nil {
		db.Close()
		return nil, err
	}
	if _, err := db.Exec(`CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts)`); err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db: db}, nil
}

// Append records one event. Called only from the single writer goroutine.
func (s *Store) Append(e event.Event) error {
	_, err := s.db.Exec(
		`INSERT INTO events (ts, type, office_id, char_id, look) VALUES (?, ?, ?, ?, ?)`,
		e.TS, string(e.Type), e.Office, e.Char, e.Look,
	)
	return err
}

// Replay returns all events with ts >= sinceMillis in arrival order, for
// rebuilding the world on boot.
func (s *Store) Replay(sinceMillis int64) ([]event.Event, error) {
	rows, err := s.db.Query(
		`SELECT ts, type, office_id, char_id, look FROM events WHERE ts >= ? ORDER BY ts ASC, rowid ASC`,
		sinceMillis,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []event.Event
	for rows.Next() {
		var e event.Event
		var typ string
		var char, look sql.NullString
		if err := rows.Scan(&e.TS, &typ, &e.Office, &char, &look); err != nil {
			return nil, err
		}
		e.V = 1
		e.Type = event.Type(typ)
		e.Char = char.String
		e.Look = look.String
		out = append(out, e)
	}
	return out, rows.Err()
}

// Prune deletes events older than beforeMillis to keep the log bounded.
func (s *Store) Prune(beforeMillis int64) error {
	_, err := s.db.Exec(`DELETE FROM events WHERE ts < ?`, beforeMillis)
	return err
}

func (s *Store) Close() error { return s.db.Close() }
