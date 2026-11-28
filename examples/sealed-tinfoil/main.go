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

	client, err := tinfoil.NewClientWithOptions(
		tinfoil.WithEnclave("inference.tinfoil.sh"),
		tinfoil.WithRepo("tinfoilsh/confidential-model-router"),
		tinfoil.WithTransport(tinfoil.TransportEHBP),
		tinfoil.WithBaseURL(origin.JoinPath("sealed/v1/").String()),
		tinfoil.WithOpenAIOptions(option.WithAPIKey(key), option.WithMaxRetries(0)),
	)
	if err != nil {
		log.Fatalf("verifying Tinfoil: %v", err)
	}
	client.HTTPClient().CheckRedirect = declineRedirect

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	balanceClient := &http.Client{Timeout: 5 * time.Second, CheckRedirect: declineRedirect}
	balanceURL := origin.JoinPath("balance").String()
	before, err := readBalance(ctx, balanceClient, balanceURL, key)
	if err != nil {
		log.Fatalf("opening balance: %v", err)
	}
	reply, err := client.Chat.Completions.New(ctx, openai.ChatCompletionNewParams{
		Model:    "gpt-oss-120b",
		Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage("Reply with the word hello.")},
	})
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
