// Command verify-gateway verifies one model replica without sending an inference request.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"example.com/nullsink/sealed-tinfoil/modelgateway"
	"github.com/tinfoilsh/encrypted-http-body-protocol/identity"
	"github.com/tinfoilsh/tinfoil-go/verify"
)

func verifyReplica(ctx context.Context) (string, error) {
	client, err := modelgateway.NewClient(ctx, "", false)
	if err != nil {
		return "", err
	}
	report, err := client.EnsureVerified(ctx, modelgateway.Model)
	if err != nil {
		return "", err
	}
	key, _ := report.VerifiedFacts.HPKEPublicKey()
	pq, _ := report.VerifiedFacts.HPKEPQPublicKey()
	return sealingFingerprint(key, pq)
}

// Match the SDK's EHBP selection. The hpke item is required even when
// hpke-pq is present. A malformed hybrid key must never cause a downgrade.
func sealingFingerprint(key, pq string) (string, error) {
	if key == "" {
		return "", errors.New("replica attestation is missing the HPKE key")
	}
	if pq != "" {
		key = pq
	}
	// Attestation checks key sizes. EHBP also validates the ML-KEM public key.
	id, err := identity.FromPublicKeyHex(key)
	if err != nil || (pq != "" && id.KEM().ID() != identity.KEMMLKEM768X25519) {
		return "", errors.New("replica attestation has an invalid sealing key")
	}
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
	fmt.Printf("Verified %s\nEHBP sealing key SHA-256: %s\n", modelgateway.Project, fingerprint)
}
