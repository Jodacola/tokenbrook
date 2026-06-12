// Package sse is a minimal broadcast hub. Each connected viewer gets a buffered
// channel; broadcasts are non-blocking so one slow client can never stall the
// writer or the other clients.
package sse

import "sync"

type Hub struct {
	mu      sync.Mutex
	clients map[chan []byte]struct{}
}

func New() *Hub {
	return &Hub{clients: map[chan []byte]struct{}{}}
}

// Add registers a new client and returns its buffered delivery channel.
func (h *Hub) Add() chan []byte {
	ch := make(chan []byte, 64)
	h.mu.Lock()
	h.clients[ch] = struct{}{}
	h.mu.Unlock()
	return ch
}

func (h *Hub) Remove(ch chan []byte) {
	h.mu.Lock()
	delete(h.clients, ch)
	h.mu.Unlock()
}

// Broadcast sends to every client, dropping the message for any client whose
// buffer is full rather than blocking.
func (h *Hub) Broadcast(b []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.clients {
		select {
		case ch <- b:
		default:
		}
	}
}

func (h *Hub) Count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.clients)
}
