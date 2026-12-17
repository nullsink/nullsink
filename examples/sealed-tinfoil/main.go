package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"time"

	"example.com/nullsink/sealed-tinfoil/modelgateway"
	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
	"github.com/openai/openai-go/v3/packages/ssestream"
	"github.com/tinfoilsh/tinfoil-go"
)

func declineRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

// writeChat owns the decoder until HTTP EOF, including after the SDK sees [DONE].
type borrowedDecoder struct{ ssestream.Decoder }

func (borrowedDecoder) Close() error { return nil }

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

func writeChat(ctx context.Context, out io.Writer, client *http.Client, baseURL, key, prompt string, stream bool) error {
	// Construct the chat service with explicit options. The SDK's top-level OpenAI client
	// also imports credentials and arbitrary headers from the caller's environment.
	chat := openai.NewChatCompletionService(option.WithHTTPClient(client), option.WithBaseURL(baseURL),
		option.WithAPIKey(key), option.WithMaxRetries(0))
	params := openai.ChatCompletionNewParams{
		Model:    modelgateway.Model,
		Messages: []openai.ChatCompletionMessageParamUnion{openai.UserMessage(prompt)},
	}
	if !stream {
		reply, err := chat.New(ctx, params)
		if err != nil {
			return err
		}
		if len(reply.Choices) == 0 {
			return fmt.Errorf("sealed chat returned no choices")
		}
		_, err = fmt.Fprintln(out, reply.Choices[0].Message.Content)
		return err
	}
	// Own the HTTP body. The SDK closes its decoder at [DONE], before the
	// relay necessarily sees the billing trailer and settles the hold.
	var response *http.Response
	_, err := chat.New(ctx, params, option.WithJSONSet("stream", true), option.WithResponseBodyInto(&response))
	if err != nil {
		return err
	}
	decoder := ssestream.NewDecoder(response)
	defer decoder.Close()
	chunks := ssestream.NewStream[openai.ChatCompletionChunk](borrowedDecoder{decoder}, nil)
	defer chunks.Close()
	finished := false
	for chunks.Next() {
		for _, choice := range chunks.Current().Choices {
			if _, err := io.WriteString(out, choice.Delta.Content); err != nil {
				return err
			}
			if choice.FinishReason != "" {
				finished = true
			}
		}
	}
	if err := chunks.Err(); err != nil {
		return err
	}
	if !finished {
		return io.ErrUnexpectedEOF
	}
	// Finish on the same reader so errors already buffered beside [DONE]
	// are observed as well as late transport or decryption errors.
	for decoder.Next() {
	}
	if err := decoder.Err(); err != nil {
		return err
	}
	_, err = fmt.Fprintln(out)
	return err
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
	gateway := flag.Bool("gateway", false, "use the operator-only direct-to-model gateway")
	stream := flag.Bool("stream", false, "stream the gateway reply")
	flag.Parse()
	if flag.NArg() != 0 || (*stream && !*gateway) {
		log.Fatal("use -gateway for a gateway request; add -stream for a streamed reply")
	}
	origin, err := url.Parse(os.Getenv("NULLSINK_STAGING_ORIGIN"))
	if err != nil || origin.Scheme != "https" || origin.Hostname() == "" || origin.User != nil ||
		(origin.Path != "" && origin.Path != "/") || origin.ForceQuery || origin.RawQuery != "" || origin.Fragment != "" {
		log.Fatal("set NULLSINK_STAGING_ORIGIN to the HTTPS origin of the staging relay")
	}
	key := os.Getenv("NULLSINK_API_KEY")
	if key == "" {
		log.Fatal("set NULLSINK_API_KEY to the operator's staging key")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	proxyURL := origin.JoinPath("sealed")
	var client *http.Client
	if *gateway {
		proxyURL = origin.JoinPath(gatewayMount)
		// Install once for this CLI process before the SDK starts any catalog refresh.
		http.DefaultTransport = gatewayMetadataAuth{host: origin.Host, key: key, next: http.DefaultTransport}
		client, err = newGatewayHTTPClient(ctx, proxyURL.String())
	} else {
		client, err = newSealedHTTPClient(ctx, proxyURL.String())
	}
	if err != nil {
		log.Fatalf("verifying Tinfoil: %v", err)
	}

	balanceClient := &http.Client{Timeout: 5 * time.Second, CheckRedirect: declineRedirect}
	balanceURL := origin.JoinPath("balance").String()
	before, err := readBalance(ctx, balanceClient, balanceURL, key)
	if err != nil {
		log.Fatalf("opening balance: %v", err)
	}
	if err := writeChat(ctx, os.Stdout, client, proxyURL.JoinPath("v1/").String(), key, "Reply with the word hello.", *stream); err != nil {
		log.Fatalf("sealed chat: %v", err)
	}
	after, err := readBalance(ctx, balanceClient, balanceURL, key)
	if err != nil {
		log.Fatalf("closing balance: %v", err)
	}
	fmt.Printf("Prepaid balance $%.6f → $%.6f (debit $%.6f)\n", before, after, before-after)
}
