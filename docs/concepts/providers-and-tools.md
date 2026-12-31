# Providers and Tools

Airlock talks about `providers`, not `mcps`.

A provider is any upstream tool source Airlock can expose to agents.

## Provider types

### MCP servers

Standard MCP servers connected over three transport types:

- **stdio** — Airlock spawns the server as a child process and communicates over stdin/stdout. Best for local tools.
- **SSE** — connects to a remote MCP server's Server-Sent Events endpoint.
- **streamable HTTP** — connects to a remote MCP server using the newer streamable HTTP transport, with optional OAuth support.

```yaml
providers:
  filesystem:
    type: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace']

  remote-tools:
    type: sse
    url: https://tools.example.com/sse
    headers:
      Authorization: 'Bearer ${TOOLS_TOKEN}'

  cloud-mcp:
    type: http
    url: https://mcp.example.com
    oauth: true
    oauth_callback_port: 9876
```

For streamable HTTP session recovery, Airlock retries a tool call once when the
provider returns HTTP 404 for an established MCP session. A JSON-RPC error or
an HTTP 400 mentioning a missing session can arrive after a tool has run.
Airlock returns that error without replaying the call. For a stale-session HTTP 400,
it also reconnects for future requests. Check the upstream
outcome before manually retrying a write.

### Built-in providers

Airlock ships with these built-in providers:

- **exec** — shell command execution via `exec/run`, with per-agent command policies
- **http** — HTTP requests via `http/get`, `http/post`, `http/put`, `http/delete`, `http/patch`, `http/head`, with domain allowlists, blocked host enforcement, and optional staged file uploads (`multipart` / `body_upload`)
- **airlock** — notification, human prompt, approval, staged upload, compact-catalog, and agent-visible status tools:
  `airlock/ask_user`, `airlock/notify_user`, `airlock/log`,
  `airlock/status`, `airlock/list_provider_tools`, `airlock/request_approval`,
  `airlock/await_approval`, (when `uploads.enabled: true`)
  `airlock/prepare_upload` and `airlock/delete_upload`, and (when compact MCP mode is active)
  `airlock/search_tools` and `airlock/call_tool`

```yaml
providers:
  exec: builtin
  http: builtin
  airlock: builtin
```

The human-attention `airlock` tools must be either allowed or denied. Airlock
rejects configs that route `airlock/ask_user`, `airlock/notify_user`, or
`airlock/log` through `ask`, because those tools are themselves notification
and approval surfaces.
`airlock/request_approval` (approve several calls up front) and
`airlock/await_approval` (wait for an [async approval](/concepts/approvals-and-audit#async-approvals))
are available to every agent with at least one `ask` rule, unless you deny them. They only create
or read approvals, so they don't need an explicit allow. The `airlock` provider is on by default
for that reason. Set `airlock: { type: builtin, enabled: false }` to remove it.

`airlock/status` and `airlock/list_provider_tools` are permission-aware:
they only show providers and tools visible to the current agent, group tools by
`allow` and `ask`, and omit denied tools.

When an agent runs in [compact MCP mode](/guides/http-agents#compact-tool-catalog-mode-mcp-compact)
(`tool_catalog.mode: compact`, `/agents/<agent>/mcp/compact`, `/agents/<agent>/sse/compact`, or
`airlock --agent <name> --compact`), `airlock/search_tools` and `airlock/call_tool` are available
without an explicit allow (unless explicitly denied) so `tools/list` can stay small while every
dispatched call still passes through the full policy, approval, and audit pipeline.

For safe Python or other scripting workflows, expose `exec/run` aliases such as
`python/sandboxed` with sandbox presets. See [Sandbox Presets and
Variants](/concepts/sandboxing).

### CLI tools

CLI commands exposed as named MCP tools with structured parameters. Generated via [discovery](/guides/cli-discovery) or written by hand.

```yaml
clis:
  git:
    discovered: ./git-commands.yaml
    shell: /bin/bash
    max_output_bytes: 30000
    commands:
      status:
        exec: git status
        params: {}
```

### REST APIs

OpenAPI endpoints exposed as MCP tools. Generated via [API discovery](/guides/api-discovery).

```yaml
apis:
  petstore:
    spec: ./petstore.json
    base_url: https://petstore.example.com/v1
    auth:
      type: bearer
      token: ${PETSTORE_TOKEN}
```

## CLI tools vs `exec/run`

Use `exec/run` when you want general shell access with pattern-based command policy.

Use discovered or hand-written `clis` configs when you want named MCP tools with structured parameters. Named CLI tools are discoverable in the agent's tool list with descriptions, so the agent knows what's available without guessing command syntax.

## Connection pool

Airlock manages MCP server connections through a connection pool:

- **Auto-reconnect** — if an MCP server connection drops, Airlock retries in the background. The rest of the gateway keeps running.
- **Health checks** — periodic health checks detect MCP servers that are `up`, `connecting`, `down`, or `auth_required`.
- **Lazy connection** — in stdio mode (`--agent`), Airlock only connects to MCP servers the agent actually references in its allow or ask lists. Unused providers stay disconnected.
- **Parallel initialization** — all MCP servers connect concurrently at startup.

## MCP Apps (inline UI)

Upstream MCP servers that implement [MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps) (`io.modelcontextprotocol/ui`) attach an HTML view to a tool through `_meta.ui.resourceUri`. Hosts that support MCP Apps render that view inline. Airlock proxies these views only for providers that opt in:

```yaml
providers:
  weather:
    type: http
    url: https://weather.example.com/mcp
    mcp_apps: true # off by default
```

::: danger Only opt in providers you trust with your other tools
A view is the provider's own code, running in the host. Its tool calls reach Airlock as ordinary `tools/call` requests over the agent's single connection, and the host does not say whether a call came from the view or the model. So an opted-in provider's view can call any tool the agent may use, **from any provider**, without the model choosing to. Policy still applies to every call, so `ask` tools still wait for a human. Anything under `allow` runs.
:::

For an opted-in provider:

- **Capability** — Airlock tells the provider it supports MCP Apps, so it registers its UI tools. Other providers are not told, and Airlock strips any UI metadata they send.
- **Namespacing** — Airlock rewrites each `ui://…` view URI to `ui://airlock/<provider>/…`. Two providers can then ship the same URI without colliding, and `resources/read` goes to the right one.
- **Policy on views** — Airlock serves a view only if a tool the agent can see references it. A denied tool's view reads as not found, and so does any other upstream resource. Views over 5 MB are refused. Every view read is written to the audit log (`resources/read`, `view_served` or `view_refused`).
- **App-only tools** — Airlock passes `visibility: ["app"]` tools through so the host can keep them away from the model. When the host has said it does not render MCP Apps, Airlock hides those tools and refuses calls to them.
- **Results** — The view renders from a result's `structuredContent` and `_meta`. Airlock keeps them when the content reached the agent changed only by the `untrusted-envelope` wrapper. If a middleware mangled, truncated or summarised the content, they are dropped, just as for any other tool. Results of tools without a view never carry upstream `_meta`.
- **Drift** — The provider's catalog fingerprint covers each tool's UI metadata, so a changed view or visibility shows up as drift.

::: warning A button in a view is not an approval
Airlock cannot tell a view's call from the model's, so a "confirm" button inside a view proves nothing about a human. If an action needs a human, such as "confirm booking", put the tool under `ask`. The approval then happens out of band in a companion app or the dashboard.
:::

## OAuth support

For MCP servers that require browser-based OAuth authentication, the `http` transport type supports:

- Automatic OAuth flows with configurable callback port
- HTTPS relay for OAuth callbacks (for remote or tunneled setups)
- Native gateway callbacks on the gateway's own HTTPS origin (server mode)
- Pre-registered client credentials (`client_id` and `client_secret`)

```yaml
providers:
  authenticated-mcp:
    type: http
    url: https://mcp.example.com
    oauth: true
    client_id: ${MCP_CLIENT_ID}
    client_secret: ${MCP_CLIENT_SECRET}
    oauth_callback_port: 9876
    oauth_callback_url: https://relay.example.com/callback
```

### Where the browser callback lands

`oauth_callback_mode` chooses who receives the authorization server's redirect:

| Mode                 | Callback received by                                                    | Use it for                                     |
| -------------------- | ----------------------------------------------------------------------- | ---------------------------------------------- |
| `loopback` (default) | A temporary listener on `127.0.0.1:<oauth_callback_port>`               | Desktop and stdio use                          |
| `loopback` + URL     | An external relay at `oauth_callback_url` that forwards to the listener | Existing relay setups (state carries the port) |
| `gateway`            | The gateway's data-plane route `GET /oauth/callback`                    | A gateway served over HTTPS                    |

With `gateway`, the redirect URI you register with the authorization server is
the public HTTPS address of the gateway's own `/oauth/callback` route. No relay,
sidecar or extra listener is involved:

```yaml
providers:
  spliit:
    type: http
    url: https://spliit.example.com/mcp
    oauth: true
    oauth_callback_mode: gateway
    oauth_callback_url: https://airlock.example.com/oauth/callback
  trek:
    type: http
    url: https://trek.example.com/mcp
    oauth: true
    oauth_callback_mode: gateway
    oauth_callback_url: https://airlock.example.com/oauth/callback
```

Several providers can share one callback URL. Airlock sends a fresh, random
`state` with each authorization request and routes the callback to the provider
that issued it. The existing PKCE exchange then completes as usual.

The callback route is the only data-plane route a browser can reach without an
agent token, because the browser arriving from the authorization server cannot
carry one. It is narrow by design:

- It answers `404` unless at least one enabled provider uses
  `oauth_callback_mode: gateway`. `HEAD` is never served.
- A callback is handled only when its `state` matches an authorization Airlock
  started and is still waiting for. That covers both a code and an OAuth error.
  Unknown, missing, superseded and replayed states get `400` and change nothing.
- Each state is single use and is withdrawn when its flow is abandoned or a
  newer authorization replaces it.
- Responses are fixed pages with `Cache-Control: no-store`,
  `Referrer-Policy: no-referrer` and a restrictive CSP. Airlock never logs the
  authorization code, the state or the callback query string.
- MCP, tools API and management API authentication are unchanged. The route is
  never mounted on the management listener.

Expose `/oauth/callback` from your reverse proxy alongside the agent routes. If
the proxy mounts Airlock under a path prefix, strip it so the request reaches
Airlock as `/oauth/callback`. Gateway mode needs a running gateway. Under
`airlock --agent` (stdio), the flow fails with an error that names the setting.

## Security defaults

The built-in HTTP tools enforce security by default:

- **Blocked hosts** — localhost (`127.0.0.1`, `::1`, `localhost`) and RFC-1918 private ranges (`10.*`, `192.168.*`, `172.16.*`) are blocked. This prevents agents from reaching internal services, the Airlock management API, or cloud metadata endpoints.
- **DNS verification** — domain names are resolved before outbound HTTP/OpenAPI requests. If any resolved address is blocked, or if Airlock cannot verify DNS, the request fails closed.
- **Domain allowlists** — per-agent HTTP domain restrictions further limit which hosts the agent can reach.
- **Override** — specific local addresses can be unblocked via the `allowed_local` security config if needed.

This static DNS check does not fully prevent DNS rebinding: the current fetch layer can re-resolve the hostname when it opens the connection. Closing that advanced gap requires a pinned-resolution HTTP transport that connects to the verified IP while preserving the original hostname for Host, SNI, and certificate validation.

```yaml
security:
  blocked_hosts:
    - '127.0.0.1'
    - '::1'
    - 'localhost'
    - '10.*'
    - '192.168.*'
    - '172.16.*'
    - '169.254.*'
  allowed_local:
    - 'host.docker.internal' # Explicitly allow if needed
```
