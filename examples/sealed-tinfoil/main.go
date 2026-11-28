package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"time"

	"github.com/openai/openai-go/v3"
	"github.com/openai/openai-go/v3/option"
	"github.com/tinfoilsh/tinfoil-go"
)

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
	client.HTTPClient().CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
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
}
