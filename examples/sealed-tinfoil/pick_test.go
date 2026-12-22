package main

import (
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"

	"example.com/nullsink/sealed-tinfoil/modelgateway"
	"github.com/tinfoilsh/tinfoil-go"
)

func TestGatewayPickRequiresFreshEvidenceBeforeChat(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	nonces := make(map[string]bool)
	hosts := []string{"R" + strings.Repeat("ab", 16), "r" + strings.Repeat("ab", 16), testHost}

	// Exercise the pinned SDK's nonce fallback and exclusion loop. Invalid
	// evidence must exhaust the three picks without dispatching any chat.
	pick := func(key, prompt string) string {
		calls := 0
		var prefix string
		fixture := roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.Method != "GET" || r.URL.Scheme != "https" || r.URL.Host != "stage.example" ||
				r.URL.EscapedPath() != gatewayMount+"/replica-attestation" || calls >= len(hosts) {
				t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
				return nil, errors.New("unexpected request")
			}
			if r.Header.Get("Authorization") != "Bearer "+key || r.Header.Get("X-Tinfoil-Model") != modelgateway.Model {
				t.Error("wrong operator or model for replica selection")
			}
			q := r.URL.Query()
			nonce := q.Get("nonce")
			challenge, err := hex.DecodeString(nonce)
			if err != nil || len(challenge) != 32 || nonces[nonce] {
				t.Error("expected a fresh 32-byte nonce")
			}
			nonces[nonce] = true
			if q.Get("exclude") != strings.Join(hosts[:calls], ",") || q.Has("exclude") != (calls > 0) {
				t.Error("expected only previously rejected replicas to be excluded")
			}
			hint := r.Header.Get("X-Tinfoil-Cache-Prefix")
			if calls > 0 && hint != prefix {
				t.Error("cache hint changed between picks")
			}
			prefix = hint
			headers := http.Header{"X-Tinfoil-Seal": {hosts[calls]}, "X-Tinfoil-Project": {modelgateway.Project}}
			calls++
			return &http.Response{StatusCode: 200, Header: headers, Body: io.NopCloser(strings.NewReader("{}"))}, nil
		})
		http.DefaultTransport = &gatewayTransport{host: "stage.example", key: key, next: fixture}
		client, err := newGatewayHTTPClient(t.Context(), testMount, true)
		if err != nil {
			t.Fatal(err)
		}
		err = writeChat(t.Context(), io.Discard, client, testMount+"/v1/", key, prompt, chatOptions{maxOutput: 32})
		if !errors.Is(err, tinfoil.ErrAttestation) || calls != len(hosts) {
			t.Fatalf("expected rejection after three picks, got %d picks and %v", calls, err)
		}
		return prefix
	}

	if pick(operatorToken, "hello") != "" {
		t.Error("unexpected hint for short prompt")
	}
	long := strings.Repeat("a", 4096)
	first := pick(operatorToken, long)
	other := pick("another-operator", long)
	if len(first) != 64 || len(other) != 64 || first == other || first != pick(operatorToken, long) {
		t.Error("expected a stable cache hint scoped to the operator")
	}
}

func TestGatewayPickCredentialScope(t *testing.T) {
	const bearer = "Bearer " + operatorToken
	const path = gatewayMount + "/replica-attestation"
	nonce := "?nonce=" + strings.Repeat("a", 64)
	target := "https://stage.example" + path + nonce
	calls := 0
	transport := &gatewayTransport{host: "stage.example", key: operatorToken, next: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 307, Header: http.Header{"Location": {"https://other.example/"}}, Body: http.NoBody}, nil
	})}
	for _, tt := range []struct {
		url, auth string
		wantCalls int
	}{
		{target, "", 0},
		{target, "Bearer other", 0},
		{"https://other.example" + path + nonce, bearer, 0},
		{"https://stage.example" + path + "/timestamped", bearer, 0},
		{target, bearer, 1}, // Refuse the redirect at the first hop.
	} {
		calls = 0
		req, _ := http.NewRequest("GET", tt.url, nil)
		req.Header.Set("Authorization", tt.auth)
		req.Header.Set("X-Tinfoil-Model", modelgateway.Model)
		if _, err := transport.RoundTrip(req); err == nil || calls != tt.wantCalls {
			t.Errorf("%s: got %d outbound calls and error %v", tt.url, calls, err)
		}
	}
}
