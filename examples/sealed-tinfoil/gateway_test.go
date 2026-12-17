package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"testing/iotest"
	"testing/synctest"

	"github.com/tinfoilsh/tinfoil-go"
)

const (
	testMount   = "https://stage.example/sealed-gateway"
	testHost    = "gpt-oss-120b-inf7-2.tinfoil.containers.tinfoil.dev"
	testCatalog = `{"gpt-oss-120b":{"project":"tinfoil-inference/gpt-oss-120b","hosts":["` + testHost + `"]}}`
)

func TestGatewayChecksEvidenceAtStagingBeforeChat(t *testing.T) {
	mount, _ := url.Parse(testMount)
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	var catalogs int
	nonces := make(map[string]bool)
	fixture := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != "GET" || r.URL.Host != mount.Host || r.Header.Get("Authorization") != "Bearer "+operatorToken {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Redacted())
			return nil, errors.New("unexpected request")
		}
		var body string
		switch r.URL.Path {
		case gatewayMount + "/catalog":
			catalogs++
			body = testCatalog
		case gatewayMount + "/.well-known/tinfoil-attestation":
			q := r.URL.Query()
			nonce := q.Get("nonce")
			challenge, err := hex.DecodeString(nonce)
			if len(q) != 2 || q.Get("enclave") != testHost || err != nil || len(challenge) != 32 || nonces[nonce] {
				t.Error("expected a fresh nonce and the catalog replica")
			}
			nonces[nonce] = true
			body = `{}`
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	http.DefaultTransport = gatewayMetadataAuth{host: mount.Host, key: operatorToken, next: fixture}
	client, err := newGatewayHTTPClient(t.Context(), testMount)
	if err != nil {
		t.Fatal(err)
	}
	err = writeChat(t.Context(), io.Discard, client, testMount+"/v1/", operatorToken, "test", chatOptions{maxOutput: gatewayMaxOutput})
	if !errors.Is(err, tinfoil.ErrAttestation) || catalogs != 1 || len(nonces) == 0 {
		t.Fatalf("expected rejected evidence and zero chat POSTs, got %v", err)
	}
}

func TestGatewayRejectsCatalogBeforeEvidence(t *testing.T) {
	for _, tt := range []struct {
		name, body string
		status     int
	}{
		{"wrong project", strings.Replace(testCatalog, "/gpt-oss-120b", "/gpt-oss-120b-preview", 1), 200},
		{"duplicate project", strings.Replace(testCatalog, `"project":`, `"project":"other","project":`, 1), 200},
		{"missing model", `{}`, 200},
		{"empty replicas", strings.Replace(testCatalog, `"`+testHost+`"`, "", 1), 200},
		{"unrelated replica", strings.Replace(testCatalog, testHost, "other-inf7.tinfoil.containers.tinfoil.dev", 1), 200},
		{"mixed hosts", strings.Replace(testCatalog, testHost, testHost+`","`+testHost+".example", 1), 200},
		{"malformed", testCatalog + `{}`, 200},
		{"oversized", testCatalog + strings.Repeat(" ", 2<<20), 200},
		{"bad status", testCatalog, 503},
		{"redirect", testCatalog, 302},
	} {
		t.Run(tt.name, func(t *testing.T) {
			original := http.DefaultTransport
			t.Cleanup(func() { http.DefaultTransport = original })
			var calls int
			http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Method != "GET" || r.URL.String() != testMount+"/catalog" {
					t.Errorf("unexpected request %s %s", r.Method, r.URL.Redacted())
				}
				return &http.Response{StatusCode: tt.status, Header: http.Header{"Location": {"https://other.example/"}},
					Body: io.NopCloser(strings.NewReader(tt.body))}, nil
			})
			client, err := newGatewayHTTPClient(t.Context(), testMount)
			if err == nil || client != nil || calls != 1 {
				t.Fatalf("expected rejection after one catalog request, got %v and %d calls", err, calls)
			}
		})
	}
}

func TestGatewayCatalogCancellation(t *testing.T) {
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		cancel()
		return nil, r.Context().Err()
	})
	if client, err := newGatewayHTTPClient(ctx, testMount); client != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("expected caller cancellation, got %v", err)
	}
}

const finishedStream = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"

func TestStreamWaitsForHTTPCompletion(t *testing.T) {
	lateError := errors.New("late decryption error")
	for _, tt := range []struct {
		name string
		end  error
	}{{"EOF", nil}, {"read error", lateError}, {"canceled", context.Canceled}} {
		t.Run(tt.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				reader, writer := io.Pipe()
				defer writer.Close()
				client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					defer r.Body.Close()
					context.AfterFunc(r.Context(), func() { writer.CloseWithError(r.Context().Err()) })
					return &http.Response{StatusCode: 200, Body: reader, Header: http.Header{"Content-Type": {"text/event-stream"}}}, nil
				})}
				result := make(chan error, 1)
				var output strings.Builder
				go func() {
					result <- writeChat(ctx, &output, client, "https://stage.example/v1/", operatorToken, "test", chatOptions{stream: true, maxOutput: gatewayMaxOutput})
				}()
				if _, err := io.WriteString(writer, finishedStream); err != nil {
					t.Fatal(err)
				}
				synctest.Wait()
				select {
				case err := <-result:
					t.Fatalf("returned at [DONE] before HTTP completion: %v", err)
				default:
				}
				if output.String() != "hi" {
					t.Fatalf("before EOF got %q", output.String())
				}
				if tt.end == context.Canceled {
					cancel()
				} else {
					writer.CloseWithError(tt.end)
				}
				if err := <-result; !errors.Is(err, tt.end) {
					t.Fatalf("got %v, want %v", err, tt.end)
				}
				if (output.String() == "hi\n") != (tt.end == nil) {
					t.Fatalf("after completion got %q", output.String())
				}
			})
		})
	}
}

func TestStreamPreservesReadErrorBufferedWithDone(t *testing.T) {
	lateError := errors.New("final frame error")
	client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		body := iotest.DataErrReader(io.MultiReader(strings.NewReader(finishedStream), iotest.ErrReader(lateError)))
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: io.NopCloser(body)}, nil
	})}
	if err := writeChat(t.Context(), io.Discard, client, "https://stage.example/v1/", operatorToken, "test", chatOptions{stream: true, maxOutput: gatewayMaxOutput}); !errors.Is(err, lateError) {
		t.Fatalf("got %v, want final frame error", err)
	}
}

func TestStreamClosesHTTPBodyOnOutputFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader, upstream := io.Pipe()
		defer upstream.Close()
		client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			defer r.Body.Close()
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream"}}, Body: reader}, nil
		})}
		display, output := io.Pipe()
		writeErr := errors.New("display closed")
		display.CloseWithError(writeErr)
		defer output.Close()
		result := make(chan error, 1)
		go func() {
			result <- writeChat(t.Context(), output, client, "https://stage.example/v1/", operatorToken, "test", chatOptions{stream: true, maxOutput: gatewayMaxOutput})
		}()
		if _, err := io.WriteString(upstream, "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"); err != nil {
			t.Fatal(err)
		}
		if err := <-result; !errors.Is(err, writeErr) {
			t.Fatalf("got %v, want output error", err)
		}
		if _, err := io.WriteString(upstream, "more"); !errors.Is(err, io.ErrClosedPipe) {
			t.Fatalf("body still open: %v", err)
		}
	})
}

func TestGatewayMetadataAuthScope(t *testing.T) {
	const path = "/sealed-gateway/catalog"
	for _, tt := range []struct{ method, target, host string }{
		{"GET", "https://other.example" + path, ""},
		{"GET", "https://stage.example:999" + path, ""},
		{"GET", "http://stage.example" + path, ""},
		{"GET", "https://stage.example/sealed-gateway/%63atalog", ""},
		{"GET", "https://stage.example/sealed-gateway/replica-attestation", ""},
		{"GET", "https://stage.example/sealed-gateway/v1/models", ""},
		{"GET", "https://user@stage.example" + path, ""},
		{"GET", "https://stage.example" + path, "other.example"},
		{"POST", "https://stage.example" + path, ""},
	} {
		r, _ := http.NewRequest(tt.method, tt.target, nil)
		if tt.host != "" {
			r.Host = tt.host
		}
		auth := gatewayMetadataAuth{"stage.example", operatorToken, roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.Header.Get("Authorization") != "" {
				t.Errorf("credential on %s %s", tt.method, tt.target)
			}
			return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
		})}
		if _, err := auth.RoundTrip(r); err != nil {
			t.Fatal(err)
		}
	}
	var calls int
	client := &http.Client{Transport: gatewayMetadataAuth{"stage.example", operatorToken, roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 307, Header: http.Header{"Location": {"https://other.example" + path}}, Body: http.NoBody}, nil
	})}}
	if _, err := client.Get("https://stage.example" + path); err == nil || calls != 1 {
		t.Errorf("expected redirect rejection at staging, calls=%d err=%v", calls, err)
	}
}

func TestGatewayBufferedAndStreamingReplies(t *testing.T) {
	t.Setenv("OPENAI_CUSTOM_HEADERS", "X-Ambient: leak\nX-Nullsink-Max-Output-Tokens: 999")
	const chunk = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"
	const finish = "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
	for _, tt := range []struct {
		name, body, text  string
		stream, truncated bool
	}{
		{"buffered", `{"choices":[{"message":{"content":"hi"}}]}`, "hi\n", false, false},
		{"stream", chunk + finish, "hi\n", true, false},
		{"truncated", chunk, "hi", true, true},
		{"reasoning only", strings.Replace(finish, "stop", "length", 1), "\n", true, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				defer r.Body.Close()
				var params struct {
					Model               string
					Stream              bool
					MaxCompletionTokens int64           `json:"max_completion_tokens"`
					MaxTokens           json.RawMessage `json:"max_tokens"`
				}
				if err := json.NewDecoder(r.Body).Decode(&params); err != nil {
					t.Fatal(err)
				}
				if values := r.Header.Values("X-Nullsink-Max-Output-Tokens"); len(values) != 1 || values[0] != "256" || params.MaxCompletionTokens != 256 || params.MaxTokens != nil {
					t.Error("expected a single matching gateway limit and no legacy max_tokens")
				}
				if r.Method != "POST" || r.URL.String() != "https://stage.example/sealed-gateway/v1/chat/completions" ||
					r.Header.Get("Authorization") != "Bearer "+operatorToken || r.Header.Get("X-Ambient") != "" ||
					params.Model != "gpt-oss-120b" || params.Stream != tt.stream {
					t.Error("unexpected gateway chat request")
				}
				contentType := "application/json"
				if tt.stream {
					contentType = "text/event-stream"
				}
				return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {contentType}}, Body: io.NopCloser(strings.NewReader(tt.body))}, nil
			})}
			var output strings.Builder
			err := writeChat(t.Context(), &output, client, "https://stage.example/sealed-gateway/v1/", operatorToken, "test", chatOptions{stream: tt.stream, maxOutput: 256})
			if (err != nil) != tt.truncated || (tt.truncated && !errors.Is(err, io.ErrUnexpectedEOF)) || output.String() != tt.text {
				t.Errorf("got %q err=%v", output.String(), err)
			}
		})
	}
}
