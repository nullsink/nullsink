# Tool admission and billing

Nullsink forwards ordinary client-run tools. The client executes them and sends their results in the
next model request. Model tokens are billed normally; Nullsink does not run or charge for the external
tool service. Tool names such as `shell`, `mcp`, `local_shell`, or `web_fetch` do not enable native provider tools.

Known native modes without bounded billing or partial-output accounting are rejected before token
counting, opening a hold, or forwarding the request:

| API | Rejected configuration | Reason |
| --- | --- | --- |
| OpenAI Responses | `tools[].type: "shell"`, in any environment | Hosted containers have separate fees; native command output is not covered by the partial-usage scanner, including local execution. |
| OpenAI Responses | `tools[].type: "local_shell"` | Legacy native command output is not covered by the partial-usage scanner. |
| OpenAI Responses | `tools[].type: "video_read"` | [Hosted reads](https://developers.openai.com/api/docs/guides/tools-video-understanding#estimate-cost) can add billable frames and audio after the initial reservation. The stream scanner cannot account for interrupted native client reads. |
| OpenAI Responses | `tools[].type: "mcp"` | Server-side tool definitions, results, and additional model work are not covered by the initial reservation and partial-usage handling. |
| Anthropic Messages | Nonempty `mcp_servers`, or `tools[].type: "mcp_toolset"` | Native connector work has no supported reservation/accounting path. Rejection does not depend on beta-header filtering. |
| Anthropic Messages | `tools[].type: "web_fetch_*"`, including dynamic-filtering versions | Fetched content adds billed input beyond the initial reservation. There is no per-call surcharge, but caller-supplied fetch limits do not establish a supported reservation bound. |

These requests receive HTTP 400 with `unsupported_tool`. Tools are not silently removed, even when
`tool_choice` would otherwise disable their use. Anthropic's absent, null, and empty-array `mcp_servers`
remain inert; malformed non-null values are rejected.

The same OpenAI tool rules apply to `input[].tools` on `tool_search_output` and `additional_tools`
items, which can introduce callable tools outside the top-level list. Ordinary message content,
function results, and parameter schemas are not scanned as tool declarations.

Ordinary OpenAI function/custom tools and function namespaces, Anthropic client tools (including Bash
and text editor), and Tinfoil function tools retain their existing passthrough behavior. Availability
still depends on the chosen upstream model. Tinfoil's existing `web_search_options` and
`code_execution_options` rejection remains HTTP 400 `unsupported_option`.

This extends the existing known-tool reject lists, not a complete allowlist of provider features.
Other admission rules still apply. New native modes need a separate review of their reservation bound,
final usage, interrupted-stream evidence, and any non-token fees before being supported.

Provider contracts checked September 7, 2026:

- [OpenAI shell modes](https://developers.openai.com/api/docs/guides/tools-shell)
- [OpenAI legacy local shell](https://developers.openai.com/api/docs/guides/tools-local-shell)
- [OpenAI native MCP](https://developers.openai.com/api/docs/guides/tools-connectors-mcp)
- [OpenAI input tool declarations](https://developers.openai.com/api/docs/guides/tools-tool-search#advanced-injection-patterns)
- [OpenAI container pricing](https://developers.openai.com/api/docs/pricing)
- [Anthropic MCP connector](https://platform.claude.com/docs/en/agents-and-tools/mcp-connector)

Additional contract checked September 8, 2026:

- [Anthropic web fetch usage and pricing](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool#usage-and-pricing)

The mocked admission tests cover pre-spend rejection and client-tool passthrough without provider calls:

```sh
cd core
bun test ./test/provider-gate.test.ts ./test/native-tool-admission.test.ts
```
