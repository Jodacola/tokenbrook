// Package anon handles client-side anonymization for the hook CLI: a per-install
// random salt (stored locally) feeds HMAC-SHA256 so that real session ids,
// subagent ids and agent type names are turned into opaque, non-reversible
// tokens before anything leaves the machine.
package anon

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
)

const defaultURL = "http://localhost:8080/ingest"

// Config is persisted at ~/.config/tokenbrook/config.json.
type Config struct {
	Salt string `json:"salt"`
	URL  string `json:"url"`
}

// dir must match where install-hook.sh writes the config: on macOS,
// os.UserConfigDir would point at ~/Library/Application Support instead and
// the installed URL would never be read.
func dir() string {
	base := os.Getenv("XDG_CONFIG_HOME")
	if base == "" {
		base = filepath.Join(os.Getenv("HOME"), ".config")
	}
	return filepath.Join(base, "tokenbrook")
}

// LoadOrInit reads the local config, generating a random salt on first run.
// Env var TOKENBROOK_URL overrides the file when set.
func LoadOrInit() (*Config, error) {
	path := filepath.Join(dir(), "config.json")
	var c Config
	if b, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(b, &c)
	}

	changed := false
	if c.Salt == "" {
		c.Salt = randHex(32)
		changed = true
	}
	if c.URL == "" {
		c.URL = defaultURL
	}
	if changed {
		_ = os.MkdirAll(dir(), 0o700)
		if b, err := json.MarshalIndent(c, "", "  "); err == nil {
			_ = os.WriteFile(path, b, 0o600)
		}
	}

	if v := os.Getenv("TOKENBROOK_URL"); v != "" {
		c.URL = v
	}
	return &c, nil
}

// Token returns a short opaque hex token for an identifier (offices, characters).
func (c *Config) Token(s string) string {
	return hex.EncodeToString(c.mac(s))[:16]
}

// Num returns a stable non-negative integer token (used for `look`, which the
// frontend reduces modulo the available character count).
func (c *Config) Num(s string) string {
	return strconv.FormatUint(uint64(binary.BigEndian.Uint32(c.mac(s)[:4])), 10)
}

func (c *Config) mac(s string) []byte {
	m := hmac.New(sha256.New, []byte(c.Salt))
	m.Write([]byte(s))
	return m.Sum(nil)
}

func randHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		// extremely unlikely; fall back to a fixed (still local-only) value
		return "tokenbrook-fallback-salt"
	}
	return hex.EncodeToString(b)
}
