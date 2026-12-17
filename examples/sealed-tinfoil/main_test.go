package main

import (
	"bufio"
	"context"
	"crypto/ecdh"
	"crypto/hpke"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/openai/openai-go/v3"
	ehbp "github.com/tinfoilsh/encrypted-http-body-protocol/client"
	"github.com/tinfoilsh/encrypted-http-body-protocol/identity"
	"github.com/tinfoilsh/encrypted-http-body-protocol/protocol"
	"github.com/tinfoilsh/tinfoil-go"
)

const operatorToken = "sdk-chaos-operator"

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestRejectedAttestationStopsBeforeInference(t *testing.T) {
	// Intercept nonce-bound evidence fetches so no request leaves the test process.
	original := http.DefaultClient
	t.Cleanup(func() { http.DefaultClient = original })
	var evidence, unexpected atomic.Int32
	http.DefaultClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" || r.URL.Host != "inference.tinfoil.sh" ||
			r.URL.Path != "/.well-known/tinfoil-attestation" || r.URL.Query().Get("nonce") == "" {
			unexpected.Add(1)
			return nil, errors.New("unexpected SDK request")
		}
		evidence.Add(1)
		return &http.Response{StatusCode: 200, Header: make(http.Header),
			Body: io.NopCloser(strings.NewReader(`{"invalid":"synthetic attestation"}`))}, nil
	})}
	var dispatches atomic.Int32
	relay := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { dispatches.Add(1) }))
	defer relay.Close()
	client, err := newSealedHTTPClient(t.Context(), relay.URL+"/sealed")
	if client != nil || !errors.Is(err, tinfoil.ErrAttestation) || evidence.Load() == 0 || unexpected.Load() != 0 || dispatches.Load() != 0 {
		t.Fatalf("expected rejected evidence and zero dispatches: err=%v, evidence=%d, unexpected=%d, dispatches=%d",
			err, evidence.Load(), unexpected.Load(), dispatches.Load())
	}
}

func TestSealedChatExcludesAmbientOpenAISettings(t *testing.T) {
	const marker = "ambient-sdk-marker"
	t.Setenv("OPENAI_CUSTOM_HEADERS", "X-Unrelated: "+marker+"\nCookie: session="+marker+"\nAuthorization: Bearer "+marker)
	for _, name := range []string{"OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_API_KEY", "OPENAI_ADMIN_KEY", "OPENAI_WEBHOOK_SECRET"} {
		t.Setenv(name, marker)
	}
	t.Setenv("OPENAI_BASE_URL", "http://127.0.0.1:1/"+marker)
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/sealed/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer "+operatorToken {
			t.Error("expected an authorized staging chat request")
		}
		var params map[string]json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&params); err != nil || params["max_completion_tokens"] != nil || params["max_tokens"] != nil {
			t.Error("unexpected router request body")
		}
		for _, name := range []string{"X-Nullsink-Max-Output-Tokens", "X-Unrelated", "Cookie", "OpenAI-Organization", "OpenAI-Project"} {
			if r.Header.Values(name) != nil {
				t.Errorf("staging relay received the ambient header %s", name)
			}
		}
		for name, values := range r.Header {
			if strings.Contains(strings.Join(values, ","), marker) {
				t.Errorf("staging relay received an ambient credential in %s", name)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer relay.Close()

	if err := writeChat(t.Context(), io.Discard, relay.Client(), relay.URL+"/sealed/v1/", operatorToken, "test", chatOptions{}); err != nil {
		t.Fatal(err)
	}
}

func workerCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	worker := filepath.Join("..", "..", "core", "test", "support", "sealed-chaos-service.ts")
	cmd := exec.CommandContext(t.Context(), "bun", append([]string{worker}, args...)...)
	// Keep toolchain discovery working for version-managed Bun without passing API keys to the child.
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + os.Getenv("HOME")}
	cmd.Stderr = os.Stderr
	return cmd
}

// Each process prints one JSON line on readiness. Bound startup so a broken fixture
// cannot hang go test; cleanup always reaps the disposable child, even on assertion failure.
func startWorker(t *testing.T, args ...string) int {
	t.Helper()
	cmd := workerCommand(t, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	timeout := time.AfterFunc(15*time.Second, func() { _ = cmd.Process.Kill() })
	defer timeout.Stop()
	line, err := bufio.NewReader(stdout).ReadBytes('\n')
	if err != nil {
		t.Fatalf("%s readiness: %v", args[0], err)
	}
	var ready struct{ Port int }
	if err := json.Unmarshal(line, &ready); err != nil {
		t.Fatalf("%s readiness: %v", args[0], err)
	}
	return ready.Port
}

func TestSealedRelayWithRotatedKeyAndCorruptedReply(t *testing.T) {
	const prompt = "sdk-chaos-prompt"
	const answer = "sdk-chaos-answer"
	current, err := identity.NewIdentity()
	if err != nil {
		t.Fatal(err)
	}
	// Exercise both wire formats through the real relay during rotation.
	old, err := identity.NewIdentityForKEM(hpke.DHKEM(ecdh.X25519()))
	if err != nil {
		t.Fatal(err)
	}
	var attempts, generations, providerStatus atomic.Int32
	var corrupt atomic.Bool
	model := current.Middleware()(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body struct{ Messages []struct{ Content string } }
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil || len(body.Messages) != 1 || body.Messages[0].Content != prompt {
			t.Error("local model did not receive the expected decrypted prompt")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		generations.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Tinfoil-Usage-Metrics", "prompt=40,completion=10,total=50,model=gpt-oss-120b,cost_usd=0.000012")
		fmt.Fprintf(w, `{"choices":[{"message":{"role":"assistant","content":%q}}]}`, answer)
	}))
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		wantHex := 2 * 1120 // MLKEM768-X25519
		if attempts.Add(1) == 1 {
			wantHex = 2 * 32 // stale X25519
		}
		if req.Method != "POST" || req.URL.Path != "/v1/chat/completions" || len(req.Header.Get("Ehbp-Encapsulated-Key")) != wantHex {
			t.Error("provider expected an encrypted chat POST")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		wire := httptest.NewRecorder()
		model.ServeHTTP(wire, req)
		providerStatus.Store(int32(wire.Code))
		for name, values := range wire.Header() {
			w.Header()[name] = values
		}
		data := wire.Body.Bytes()
		if corrupt.Load() && wire.Code == http.StatusOK {
			data[len(data)-1] ^= 1 // Corrupt the authentication tag after encryption.
		}
		w.WriteHeader(wire.Code)
		w.Write(data)
	}))
	defer provider.Close()

	// Darwin's Unix socket path limit can be shorter than a Go test's default temp directory.
	dir, err := os.MkdirTemp("/tmp", "nsk-sdk-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "ledger.sock")
	db := filepath.Join(dir, "balance.db")
	startWorker(t, "ledger", socket, db, operatorToken)
	providerPort := provider.Listener.Addr().(*net.TCPAddr).Port
	port := startWorker(t, "relay", socket, strconv.Itoa(providerPort), operatorToken)
	origin := fmt.Sprintf("http://127.0.0.1:%d", port)
	checkLedger := func(wantCharged, wantSettlements int) {
		t.Helper()
		out, err := workerCommand(t, "state", db, operatorToken).Output()
		if err != nil {
			t.Fatal(err)
		}
		type ledgerState struct{ Balance, Charged, Settlements, Holds int }
		var state ledgerState
		if err := json.Unmarshal(out, &state); err != nil {
			t.Fatal(err)
		}
		want := ledgerState{Balance: 1_000_000 - wantCharged, Charged: wantCharged, Settlements: wantSettlements}
		if state != want {
			t.Fatalf("ledger: got %+v, want %+v", state, want)
		}
	}
	checkLedger(0, 0)

	// Positive hardware attestation needs a real enclave. Supply only the synthetic
	// public key here and exercise the same real EHBP and OpenAI implementations.
	chat := func(id *identity.Identity) (string, error) {
		t.Helper()
		config, err := id.MarshalConfig()
		if err != nil {
			t.Fatal(err)
		}
		seal, err := ehbp.NewTransportWithConfig(origin, config)
		if err != nil {
			t.Fatal(err)
		}
		// The high-level Tinfoil transport supplies this routing header after verifying the enclave.
		client := &http.Client{CheckRedirect: declineRedirect, Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			r = r.Clone(r.Context())
			r.Header.Set("X-Tinfoil-Enclave-Url", "https://inference.tinfoil.sh")
			return seal.RoundTrip(r)
		})}
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		var reply strings.Builder
		err = writeChat(ctx, &reply, client, origin+"/sealed/v1/", operatorToken, prompt, chatOptions{})
		return reply.String(), err
	}

	reply, err := chat(old)
	var masked *openai.Error
	if reply != "" || !errors.As(err, &masked) || masked.StatusCode != http.StatusBadGateway ||
		providerStatus.Load() != http.StatusUnprocessableEntity || attempts.Load() != 1 || generations.Load() != 0 {
		t.Fatalf("stale key: err=%v, provider status=%d, attempts=%d, generations=%d", err, providerStatus.Load(), attempts.Load(), generations.Load())
	}
	checkLedger(0, 1)
	reply, err = chat(current) // Deliberate fresh-key attempt by the caller.
	if err != nil || reply != answer+"\n" ||
		attempts.Load() != 2 || generations.Load() != 1 {
		t.Fatalf("fresh key: err=%v, attempts=%d, generations=%d", err, attempts.Load(), generations.Load())
	}
	checkLedger(12, 2)

	corrupt.Store(true)
	reply, err = chat(current)
	if reply != "" || !errors.Is(err, &protocol.Error{Code: protocol.AEADDecryptFailed}) ||
		strings.Contains(err.Error(), answer) || attempts.Load() != 3 || generations.Load() != 2 {
		t.Fatalf("corrupted reply: err=%v, attempts=%d, generations=%d", err, attempts.Load(), generations.Load())
	}
	checkLedger(24, 3) // The provider completed this generation before the client rejected its reply.
}
