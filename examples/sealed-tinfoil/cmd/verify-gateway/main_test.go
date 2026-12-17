package main

import (
	"crypto/ecdh"
	"crypto/hpke"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/tinfoilsh/encrypted-http-body-protocol/identity"
	"github.com/tinfoilsh/tinfoil-go"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestSealingFingerprint(t *testing.T) {
	classic, err := identity.NewIdentityForKEM(hpke.DHKEM(ecdh.X25519()))
	if err != nil {
		t.Fatal(err)
	}
	hybrid, err := identity.NewIdentityForKEM(hpke.MLKEM768X25519())
	if err != nil {
		t.Fatal(err)
	}
	x, pq := classic.MarshalPublicKeyHex(), hybrid.MarshalPublicKeyHex()
	for _, tt := range []struct {
		name, key, pq string
		want          *identity.Identity
	}{
		{"classic", x, "", classic},
		{"hybrid primary", pq, "", hybrid},
		{"prefer hybrid", x, pq, hybrid},
		{"missing primary", "", pq, nil},
		{"invalid primary", "aa", "", nil},
		{"non-hybrid secondary", x, x, nil},
		{"invalid ML-KEM key", x, strings.Repeat("f", len(pq)), nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := sealingFingerprint(tt.key, tt.pq)
			if tt.want == nil {
				if err == nil || got != "" {
					t.Fatalf("expected rejection, got %q, %v", got, err)
				}
				return
			}
			want := fmt.Sprintf("%x", sha256.Sum256(tt.want.MarshalPublicKey()))
			if err != nil || got != want {
				t.Fatalf("fingerprint=%q, err=%v, want %q", got, err, want)
			}
		})
	}
}

func TestInvalidReplicaEvidence(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	var sawCatalog, sawEvidence bool
	http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodGet || r.URL.Host != "inference-gateway.tinfoil.sh" || r.Header.Get("Authorization") != "" {
			return nil, fmt.Errorf("unexpected request %s %s", r.Method, r.URL.Host)
		}
		var body string
		switch r.URL.Path {
		case "/catalog":
			sawCatalog = true
			body = `{"gpt-oss-120b":{"project":"tinfoil-inference/gpt-oss-120b","hosts":["gpt-oss-120b-inf7-2.tinfoil.containers.tinfoil.dev"]}}`
		case "/.well-known/tinfoil-attestation":
			if r.URL.Query().Get("enclave") != "gpt-oss-120b-inf7-2.tinfoil.containers.tinfoil.dev" || r.URL.Query().Get("nonce") == "" {
				return nil, errors.New("expected nonce-bound evidence for the catalog replica")
			}
			sawEvidence = true
			body = `{}`
		default:
			return nil, fmt.Errorf("unexpected path %s", r.URL.Path)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})
	fingerprint, err := verifyReplica(t.Context())
	if !errors.Is(err, tinfoil.ErrAttestation) || fingerprint != "" || !sawCatalog || !sawEvidence {
		t.Fatalf("fingerprint=%q err=%v catalog=%t evidence=%t", fingerprint, err, sawCatalog, sawEvidence)
	}
}
