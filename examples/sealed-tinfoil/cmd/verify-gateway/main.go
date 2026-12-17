// Command verify-gateway verifies one model replica without sending an inference request.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"example.com/nullsink/sealed-tinfoil/modelgateway"
	"github.com/tinfoilsh/tinfoil-go/verify"
)

func verifyReplica(ctx context.Context) (string, error) {
	client, err := modelgateway.NewClient(ctx, "")
	if err != nil {
		return "", err
	}
	report, err := client.EnsureVerified(ctx, modelgateway.Model)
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
	fmt.Printf("Verified %s\nHPKE key SHA-256: %s\n", modelgateway.Project, fingerprint)
}
