package main

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	tinfoil "github.com/tinfoilsh/tinfoil-go"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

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
			body = `{"gpt-oss-120b":{"project":"tinfoil-inference/gpt-oss-120b","hosts":["replica.example"]}}`
		case "/.well-known/tinfoil-attestation":
			if r.URL.Query().Get("enclave") != "replica.example" || r.URL.Query().Get("nonce") == "" {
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
