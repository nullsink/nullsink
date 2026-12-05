// Command verify-gateway verifies one model replica without sending an inference request.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	tinfoil "github.com/tinfoilsh/tinfoil-go"
	"github.com/tinfoilsh/tinfoil-go/endorsement/config"
	"github.com/tinfoilsh/tinfoil-go/verify"
)

const (
	model   = "gpt-oss-120b"
	project = "tinfoil-inference/gpt-oss-120b"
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
	if identity != "/"+project {
		return fmt.Errorf("verified config belongs to %q, expected /%s", identity, project)
	}
	return nil
}

func verifyReplica(ctx context.Context) (string, error) {
	client, err := tinfoil.NewGatewayHTTPClient(ctx, &tinfoil.GatewayOptions{
		VerificationCheck: func(facts *verify.VerifiedFacts) error {
			return checkProject(facts.Config())
		},
	})
	if err != nil {
		return "", err
	}
	report, err := client.EnsureVerified(ctx, model)
	if err != nil {
		return "", err
	}
	key, _ := report.VerifiedFacts.HPKEPublicKey()
	fingerprint, ok := verify.HPKEPublicKeyFP(key)
	if !ok {
		return "", errors.New("replica attestation has no usable HPKE key")
	}
	return fingerprint, nil
}

func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	fingerprint, err := verifyReplica(ctx)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Printf("Verified %s\nHPKE key SHA-256: %s\n", project, fingerprint)
}
