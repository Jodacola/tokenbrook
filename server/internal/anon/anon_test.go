package anon

import "testing"

func TestTokenDeterministicAndSalted(t *testing.T) {
	a := &Config{Salt: "salt-a"}
	b := &Config{Salt: "salt-b"}

	if a.Token("session-123") != a.Token("session-123") {
		t.Fatal("same salt + input must produce the same token")
	}
	if a.Token("session-123") == b.Token("session-123") {
		t.Fatal("different salts must produce different tokens")
	}
	if a.Token("session-123") == a.Token("session-456") {
		t.Fatal("different inputs must produce different tokens")
	}
	if len(a.Token("x")) != 16 {
		t.Fatalf("expected 16-char token, got %d", len(a.Token("x")))
	}
}

func TestNumIsNumericAndStable(t *testing.T) {
	a := &Config{Salt: "salt-a"}
	n := a.Num("Explore")
	if n != a.Num("Explore") {
		t.Fatal("Num must be stable for the same input")
	}
	for _, r := range n {
		if r < '0' || r > '9' {
			t.Fatalf("Num must be all digits, got %q", n)
		}
	}
}
