// Package modelgateway pins the gateway client to the pilot's model project.
package modelgateway

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/tinfoilsh/tinfoil-go"
	"github.com/tinfoilsh/tinfoil-go/endorsement/config"
	"github.com/tinfoilsh/tinfoil-go/verify"
)

const (
	Model   = "gpt-oss-120b"
	Project = "tinfoil-inference/gpt-oss-120b"
)

// Discovery supplies candidate replicas. Only the hardware-bound config
// from the SDK verifier can satisfy the project's identity check.
func checkProject(cfg verify.ConfigVerification, present bool) error {
	if !present {
		return errors.New("replica attestation has no verified config")
	}
	identity, _, err := config.ParseName(cfg.Name)
	if err != nil {
		return fmt.Errorf("invalid verified config name: %w", err)
	}
	if identity != "/"+Project {
		return fmt.Errorf("verified config belongs to %q, expected /%s", identity, Project)
	}
	return nil
}

func NewClient(ctx context.Context, mount string, gatewayPick bool) (*tinfoil.GatewayHTTPClient, error) {
	opts := &tinfoil.GatewayOptions{
		URL:       mount,
		ModelPins: map[string]tinfoil.ModelPin{Model: {Project: Project}},
		VerificationCheck: func(facts *verify.VerifiedFacts) error {
			return checkProject(facts.Config())
		},
	}
	if gatewayPick {
		// A nil Catalog lets the gateway suggest a replica for this caller.
		return tinfoil.NewGatewayHTTPClient(opts)
	}
	var catalog tinfoil.Catalog
	opts.Catalog = func() tinfoil.Catalog { return catalog }
	client, err := tinfoil.NewGatewayHTTPClient(opts)
	if err != nil {
		return nil, err
	}
	// The SDK has validated the HTTPS mount. Publish the client only after
	// loading its catalog, which stays immutable for this one-shot command.
	catalog, err = fetchCatalog(ctx, client.BaseURL())
	if err != nil {
		return nil, err
	}
	return client, nil
}

// Match the relay's single-label replica names under Tinfoil's container domain.
var replicaHost = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.tinfoil\.containers\.tinfoil\.dev$`)

// tinfoil.FetchCatalog takes a bare host. Staging serves the same catalog
// under a mount path, with the same 10 second and 2 MiB limits.
func fetchCatalog(ctx context.Context, mount string) (tinfoil.Catalog, error) {
	endpoint, err := url.JoinPath(mount, "catalog")
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	client := &http.Client{
		Timeout:       10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET /catalog returned HTTP %d", res.StatusCode)
	}
	const limit = 2 << 20
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, err
	}
	var catalog tinfoil.Catalog
	if len(body) > limit || json.Unmarshal(body, &catalog) != nil {
		return nil, errors.New("invalid gateway catalog")
	}
	entry := catalog[Model]
	if entry.Project != Project || len(entry.Hosts) == 0 {
		return nil, fmt.Errorf("%w: expected replicas for %s", tinfoil.ErrAttestation, Project)
	}
	for _, host := range entry.Hosts {
		if !strings.HasPrefix(host, Model+"-") || !replicaHost.MatchString(host) {
			return nil, errors.New("invalid gateway replica host")
		}
	}
	return tinfoil.Catalog{Model: {Project: Project, Hosts: entry.Hosts}}, nil
}
