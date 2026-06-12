// Command tokenbrook-server is the whole web service in one binary: it ingests
// anonymized events, applies them via a single writer goroutine to in-memory
// world state, broadcasts deltas over SSE, and serves the static frontend.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"

	"tokenbrook/internal/event"
	"tokenbrook/internal/sse"
	"tokenbrook/internal/store"
	"tokenbrook/internal/world"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func main() {
	port := env("PORT", "8080")
	static := env("STATIC", "web")
	dbPath := env("DB_PATH", "tokenbrook.db")
	ttl := time.Duration(envInt("TTL_SECONDS", 900)) * time.Second
	buf := envInt("INGEST_BUFFER", 1024)
	// How far back to keep / replay events. Anything older than the TTL window
	// can't affect live state, so retention only needs a small multiple of it.
	retention := ttl * 4

	w := world.New()
	hub := sse.New()
	in := make(chan event.Event, buf)

	// Durability: open the log and replay the recent window to rebuild state,
	// then a sweep drops anything already past its TTL.
	db, err := store.Open(dbPath)
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	defer db.Close()
	now0 := time.Now().UnixMilli()
	replayed, err := db.Replay(now0 - retention.Milliseconds())
	if err != nil {
		log.Printf("replay: %v", err)
	}
	for _, e := range replayed {
		w.Apply(e)
	}
	w.Sweep(ttl.Milliseconds(), now0)
	log.Printf("replayed %d events from %s", len(replayed), dbPath)

	// Single writer: the only goroutine that mutates the world + appends the log.
	go func() {
		for e := range in {
			if err := db.Append(e); err != nil {
				log.Printf("append: %v", err)
			}
			hub.Broadcast(w.Apply(e))
		}
	}()

	// TTL sweeper: reap stale offices missed by crashed sessions, and prune the
	// log so it stays bounded.
	go func() {
		t := time.NewTicker(30 * time.Second)
		for range t.C {
			now := time.Now().UnixMilli()
			for _, b := range w.Sweep(ttl.Milliseconds(), now) {
				hub.Broadcast(b)
			}
			if err := db.Prune(now - retention.Milliseconds()); err != nil {
				log.Printf("prune: %v", err)
			}
		}
	}()

	mux := http.NewServeMux()
	mux.HandleFunc("/ingest", ingest(in))
	mux.HandleFunc("/events", events(w, hub))
	mux.Handle("/", http.FileServer(http.Dir(static)))

	log.Printf("tokenbrook-server on :%s (static=%s, db=%s, ttl=%s)",
		port, static, dbPath, ttl)
	log.Fatal(http.ListenAndServe(":"+port, mux))
}

func ingest(in chan<- event.Event) http.HandlerFunc {
	return func(wr http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(wr, "", http.StatusMethodNotAllowed)
			return
		}
		var e event.Event
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&e); err != nil {
			http.Error(wr, "", http.StatusBadRequest)
			return
		}
		if err := e.Validate(); err != nil {
			http.Error(wr, "", http.StatusBadRequest)
			return
		}
		e.TS = time.Now().UnixMilli() // trust the server clock, not the client's
		select {
		case in <- e:
		default: // queue full: drop (best-effort, acceptable for an installation)
		}
		wr.WriteHeader(http.StatusAccepted)
	}
}

func events(w *world.World, hub *sse.Hub) http.HandlerFunc {
	return func(wr http.ResponseWriter, r *http.Request) {
		fl, ok := wr.(http.Flusher)
		if !ok {
			http.Error(wr, "stream unsupported", http.StatusInternalServerError)
			return
		}
		wr.Header().Set("Content-Type", "text/event-stream")
		wr.Header().Set("Cache-Control", "no-cache")
		wr.Header().Set("Connection", "keep-alive")

		// Subscribe BEFORE snapshotting. If we snapshotted first and subscribed
		// second, any event applied+broadcast in the gap would be in neither the
		// snapshot nor this client's channel — silently lost, leaving the viewer
		// permanently wrong until the next event touched that office. Subscribing
		// first guarantees every event lands in the snapshot, the channel, or
		// both; duplicates are harmless because the client applies idempotently.
		ch := hub.Add()
		defer hub.Remove(ch)

		snap, _ := json.Marshal(w.Snapshot())
		fmt.Fprintf(wr, "data: %s\n\n", snap)
		fl.Flush()

		ctx := r.Context()
		ping := time.NewTicker(25 * time.Second)
		defer ping.Stop()

		for {
			select {
			case <-ctx.Done():
				return
			case b := <-ch:
				fmt.Fprintf(wr, "data: %s\n\n", b)
				fl.Flush()
			case <-ping.C:
				fmt.Fprint(wr, ": ping\n\n") // keep proxies from idling us out
				fl.Flush()
			}
		}
	}
}
