package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
	"github.com/tinfoilsh/tinfoil-go"
)

func declineRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func newSealedHTTPClient(ctx context.Context, proxyURL string) (*http.Client, error) {
	client, err := tinfoil.NewEnclaveHTTPClient(ctx, "inference.tinfoil.sh",
		tinfoil.RepoPin{Repo: "tinfoilsh/confidential-model-router"},
		&tinfoil.EnclaveOptions{Transport: tinfoil.EHBP{ProxyURL: proxyURL}},
	)
	if err != nil {
		return nil, err
	}
	// Scope this operator's prompt cache before the transport encrypts the request.
	client.Transport = tinfoil.NewCacheSecretTransport(client.Transport, os.Getenv("TINFOIL_USER_CACHE_SECRET"))
	client.CheckRedirect = declineRedirect
	return client.Client, nil
}

func sealedChat(ctx context.Context, client *http.Client, baseURL, key, prompt string) (*openai.ChatCompletion, error) {
	// Construct the chat service with explicit options. The SDK's top-level OpenAI client
	// also imports credentials and arbitrary headers from the caller's environment.
	chat := openai.NewChatCompletionService(option.WithHTTPClient(client), option.WithBaseURL(baseURL),
		option.WithAPIKey(key), option.WithMaxRetries(0))
	return chat.New(ctx, openai.ChatCompletionNewParams{
		Model:    "gpt-oss-120b",
		Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage(prompt)},
	})
}

func readBalance(ctx context.Context, client *http.Client, endpoint, key string) (float64, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+key)
	res, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("GET /balance returned HTTP %d", res.StatusCode)
	}
	var balance struct {
		USD *float64 `json:"balance_usd"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&balance); err != nil || balance.USD == nil {
		return 0, fmt.Errorf("invalid balance response")
	}
	return *balance.USD, nil
}

func main() {
	origin, err := url.Parse(os.Getenv("NULLSINK_STAGING_ORIGIN"))
	if err != nil || origin.Scheme != "https" || origin.Hostname() == "" || origin.User != nil ||
		(origin.Path != "" && origin.Path != "/") || origin.RawQuery != "" || origin.Fragment != "" {
		log.Fatal("set NULLSINK_STAGING_ORIGIN to the HTTPS origin of the staging relay")
	}
	key := os.Getenv("NULLSINK_API_KEY")
	if key == "" {
		log.Fatal("set NULLSINK_API_KEY to the operator's staging key")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	proxyURL := origin.JoinPath("sealed")
	client, err := newSealedHTTPClient(ctx, proxyURL.String())
	if err != nil {
		log.Fatalf("verifying Tinfoil: %v", err)
	}

	balanceClient := &http.Client{Timeout: 5 * time.Second, CheckRedirect: declineRedirect}
	balanceURL := origin.JoinPath("balance").String()
	before, err := readBalance(ctx, balanceClient, balanceURL, key)
	if err != nil {
		log.Fatalf("opening balance: %v", err)
	}
	reply, err := sealedChat(ctx, client, proxyURL.JoinPath("v1/").String(), key, "Reply with the word hello.")
	if err != nil {
		log.Fatalf("sealed chat: %v", err)
	}
	if len(reply.Choices) == 0 {
		log.Fatal("sealed chat returned no choices")
	}
	fmt.Println(reply.Choices[0].Message.Content)
	after, err := readBalance(ctx, balanceClient, balanceURL, key)
	if err != nil {
		log.Fatalf("closing balance: %v", err)
	}
	fmt.Printf("Prepaid balance $%.6f → $%.6f (debit $%.6f)\n", before, after, before-after)
}
