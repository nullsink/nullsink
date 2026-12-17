package main

import (
	"context"
	"errors"
	"net/http"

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

// The SDK creates its own HTTP clients for catalog and nonce-bound evidence.
// The standalone staging CLI installs this transport before starting the SDK.
type gatewayMetadataAuth struct {
	host string
	key  string
	next http.RoundTripper
}

func (a gatewayMetadataAuth) RoundTrip(req *http.Request) (*http.Response, error) {
	path := req.URL.EscapedPath()
	if req.Method != http.MethodGet || req.URL.Scheme != "https" || req.URL.Host != a.host || req.URL.User != nil ||
		(req.Host != "" && req.Host != a.host) ||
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
