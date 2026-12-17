package main

import (
	"context"
	"errors"
	"net/http"
	"sync"

	"example.com/nullsink/sealed-tinfoil/modelgateway"
)

const gatewayMount = "/sealed-gateway"

func newGatewayHTTPClient(ctx context.Context, mount string) (*http.Client, error) {
	gateway, err := modelgateway.NewClient(ctx, mount)
	if err != nil {
		return nil, err
	}
	gateway.CheckRedirect = declineRedirect
	return gateway.Client, nil
}

// One instance per CLI invocation. The SDK handles reroutes and key replays
// internally, so enforce the limit on sealed POSTs below both retry loops.
type gatewayTransport struct {
	host string
	key  string
	next http.RoundTripper

	mu          sync.Mutex
	started     bool
	replacement string
}

func (a *gatewayTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	path := req.URL.EscapedPath()
	staging := req.URL.Scheme == "https" && req.URL.Host == a.host && req.URL.User == nil &&
		(req.Host == "" || req.Host == a.host)
	if req.Method == http.MethodPost && path == gatewayMount+"/v1/chat/completions" {
		return a.chat(req, staging)
	}
	if !staging || req.Method != http.MethodGet ||
		(path != gatewayMount+"/catalog" && path != gatewayMount+"/.well-known/tinfoil-attestation") {
		return a.next.RoundTrip(req)
	}
	r := req.Clone(req.Context())
	r.Header.Set("Authorization", "Bearer "+a.key)
	res, err := a.next.RoundTrip(r)
	if err == nil && res.StatusCode >= 300 && res.StatusCode < 400 {
		res.Body.Close()
		return nil, errors.New("staging gateway redirected a metadata request")
	}
	return res, err
}

func (a *gatewayTransport) chat(req *http.Request, staging bool) (*http.Response, error) {
	const seal = "X-Tinfoil-Seal"
	host := req.Header.Get(seal)
	a.mu.Lock()
	first := !a.started
	allowed := staging && host != "" && len(req.Header.Values(seal)) == 1 && (first || host == a.replacement)
	if allowed {
		a.started = true
		a.replacement = ""
	}
	a.mu.Unlock()
	if !allowed {
		if req.Body != nil {
			req.Body.Close()
		}
		return nil, errors.New("unexpected gateway chat attempt")
	}

	res, err := a.next.RoundTrip(req)
	if err != nil || res.StatusCode != http.StatusPreconditionFailed {
		return res, err
	}
	target := res.Header.Get(seal)
	if !first || target == "" || target == host || len(res.Header.Values(seal)) != 1 {
		res.Body.Close()
		return nil, errors.New("unexpected gateway reroute")
	}
	// The SDK must verify this replica and reseal before it can use the permit.
	a.mu.Lock()
	a.replacement = target
	a.mu.Unlock()
	return res, nil
}
