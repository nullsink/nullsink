// Package modelgateway pins the gateway client to the pilot's model project.
package modelgateway

import (
	"context"
	"errors"
	"fmt"

	"github.com/tinfoilsh/tinfoil-go"
	"github.com/tinfoilsh/tinfoil-go/endorsement/config"
	"github.com/tinfoilsh/tinfoil-go/verify"
)

const (
	Model   = "gpt-oss-120b"
	Project = "tinfoil-inference/gpt-oss-120b"
)

// The catalog supplies candidate replicas. Only the hardware-bound config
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

func NewClient(ctx context.Context, mount string) (*tinfoil.GatewayHTTPClient, error) {
	return tinfoil.NewGatewayHTTPClient(ctx, &tinfoil.GatewayOptions{
		URL: mount,
		VerificationCheck: func(facts *verify.VerifiedFacts) error {
			return checkProject(facts.Config())
		},
	})
}
