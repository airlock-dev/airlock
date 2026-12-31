# Config Reference

Airlock config is YAML. Everything lives in a single file (typically `airlock.yaml`). The config hot-reloads on save — no restart needed.

## Top-level sections

```yaml
providers: # MCP servers and built-ins
value_sets: # Reusable argument value lists
arg_dimensions: # Reusable tool-argument bindings for arg_scope
profiles: # Reusable permission sets
default_profile: # Optional profile every agent inherits (DRY low-risk grants)
sandbox_presets: # Reusable sandbox envelopes
clis: # CLI tools exposed as MCP tools
apis: # REST APIs exposed as MCP tools
agents: # Per-agent policy and config
approvals: # Global approval provider config
uploads: # Staged file upload settings (disabled by default)
security: # Blocked hosts, local-host exceptions, resource limits
audit: # Audit log settings
server: # Gateway server settings
lint: # Static hygiene rule configuration
```

## `providers`

Declares upstream tool sources.

```yaml
providers:
  # MCP server over stdio
  github:
    type: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    env:
      GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_TOKEN}'

  # MCP server over SSE
  remote:
    type: sse
    url: https://tools.example.com/sse
    headers:
      Authorization: 'Bearer ${TOKEN}'

  # MCP server over streamable HTTP (with optional OAuth)
  cloud:
    type: http
    url: https://mcp.example.com
    oauth: true
    client_id: ${CLIENT_ID}
    client_secret: ${CLIENT_SECRET}
    oauth_callback_port: 9876
    # Override the MCP SDK's 60s default for slow providers. Keep this below the
    # consuming agent's call_execution_timeout_ms so Airlock retains the outer bound.
    request_timeout_ms: 110000

  # MCP server authenticated as the APP itself (no user, no browser)
  bot:
    type: http
    url: https://mcp.example.com
    client_credentials:
      token_url: https://api.example.com/oauth/token
      client_id: ${BOT_CLIENT_ID}
      client_secret: ${BOT_CLIENT_SECRET}
      scope: read,write

  # Built-ins
  exec: builtin
  http: builtin
  airlock: builtin
```

### Provider fields

| Field                           | Applies to             | Default    | Effect                                                                                                        |
| ------------------------------- | ---------------------- | ---------- | ------------------------------------------------------------------------------------------------------------- |
| `enabled`                       | all object forms       | `true`     | `false` keeps the entry in config but does not start or expose the provider                                   |
| `command` / `args`              | `stdio`                | `args: []` | Process to spawn (used literally; no `${VAR}` substitution)                                                   |
| `env`                           | `stdio`                | —          | Extra environment for the child process (`${VAR}` supported)                                                  |
| `url` / `headers`               | `sse`, `http`          | —          | Endpoint and request headers (`${VAR}` supported in `headers` only)                                           |
| `bearer_token_file`             | `http`                 | —          | Absolute path to a bearer token file resolved when Airlock loads config                                       |
| `oauth`                         | `http`                 | `false`    | Run the browser authorization-code flow                                                                       |
| `oauth_callback_port`           | `http`                 | `18432`    | Local port for the OAuth callback listener                                                                    |
| `oauth_callback_url`            | `http`                 | —          | Public callback URL when the callback is relayed (remote or tunneled setups)                                  |
| `oauth_callback_mode`           | `http`                 | `loopback` | `gateway` receives the callback on the gateway's own `/oauth/callback` route                                  |
| `client_id` / `client_secret`   | `http`                 | —          | Pre-registered OAuth client credentials                                                                       |
| `oauth_max_refresh_interval_ms` | `http` (`oauth: true`) | 24 h       | Refresh the grant at least this often (1 min – 30 days), so refresh-token inactivity windows never lapse      |
| `request_timeout_ms`            | `http`                 | `60000`    | Per-request MCP deadline                                                                                      |
| `protocol_mode`                 | `http`                 | `auto`     | `legacy` skips modern `server/discover` negotiation for servers that expose tools only over legacy initialize |
| `instructions`                  | all object forms       | —          | Operator notes added to the gateway's instructions (see below)                                                |
| `upstream_instructions`         | all object forms       | `include`  | `ignore` drops the provider's own advertised instructions                                                     |
| `credential_probe`              | `stdio`, `sse`, `http` | —          | Read-only call that proves the credential works (see below)                                                   |
| `mcp_apps`                      | `stdio`, `sse`, `http` | `false`    | Proxy the provider's MCP Apps inline views ([details](../concepts/providers-and-tools.md#mcp-apps-inline-ui)) |
| `forward_meta`                  | `stdio`, `sse`, `http` | `false`    | `true` forwards agent-supplied `_meta` on tool calls (see below)                                              |

Built-ins can be written as the bare string `builtin` or as `{ type: builtin, enabled: false }`.

### Agent-supplied `_meta`: `forward_meta`

Airlock drops agent-supplied MCP `_meta` before forwarding tool calls. Airlock still sets
`agentId` and, outside operator previews, `authenticatedAgentId`. Session resolution and approval
progress continue to work locally.

**Upgrading** — If a provider needs client progress tokens, trace context, or custom metadata,
set `forward_meta: true` on that provider. This forwards all agent-supplied keys except protected
identity fields. Only enable it if those keys cannot change what the approved operation does.
Approval prompts, grant fingerprints, and audit arguments exclude this metadata.

### Add an HTTP provider with a bearer token while Airlock is running

Make a directory of provider credentials readable to Airlock. For a container,
mount the directory read-only when setting up the gateway. Add the token file
to the mounted directory, then add the provider to the watched configuration.

```yaml
providers:
  workspace:
    type: http
    url: https://mcp.example.com
    bearer_token_file: /run/provider-secrets/workspace
```

Airlock reads the token during config load. On a successful reload it connects
the new provider while existing provider connections keep serving requests.
The file contains one bearer token and can end with a newline. The file size
limit is 16 KiB. Use a single authorization source for the provider. A missing
or invalid token file fails startup config validation or preserves the previous
configuration during a reload. `config lint` and `config check --no-resolve`
validate the configuration structure without opening credential files.

After replacing a token file, save the configuration file to trigger a reload.
Airlock reconnects the provider whose credential changed. Requests already in
flight to that provider may be interrupted, while other providers keep their
connections.

### App identity: `client_credentials`

`oauth: true` runs the authorization-code flow: a human authorizes in a browser and the provider
carries **that person's** identity. Everything an agent does through it lands under their name.

`client_credentials` runs the OAuth2 client-credentials grant instead — Airlock authenticates as the
**application**, with no user in the loop. Use it for autonomous agents whose writes should be
attributable to a bot rather than to whoever last clicked "authorize":

```yaml
providers:
  bot:
    type: http
    url: https://mcp.example.com
    client_credentials:
      token_url: https://api.example.com/oauth/token
      client_id: ${BOT_CLIENT_ID}
      client_secret: ${BOT_CLIENT_SECRET}
      scope: read,write # verbatim — separator is the issuer's to define
```

| Field           | Effect                                                                                  |
| --------------- | --------------------------------------------------------------------------------------- |
| `token_url`     | The issuer's token endpoint                                                             |
| `client_id`     | App client id (`${ENV}` supported)                                                      |
| `client_secret` | App client secret (`${ENV}` supported)                                                  |
| `auth_method`   | `client_secret_basic` (default, HTTP Basic) or `client_secret_post` (form-encoded body) |
| `scope`         | Optional; passed through untouched, so use the issuer's own separator                   |

Tokens are minted on demand, cached under `~/.airlock/oauth/<provider>.client-credentials.json` at
`0600`, re-minted inside a 5-minute expiry buffer, and force-re-minted once on a `401` (rotating an
app's client secret revokes every live token, and expiry is not the only way one dies). The disk
cache is not just an optimization: issuers cap how many client-credentials tokens an app may hold at
once, so minting fresh on every restart would eventually exhaust that quota.

A provider declares **one** identity — setting both `oauth: true` and `client_credentials` is a
config error. To have both, declare two providers and grant each to different agents.

Credentials the issuer rejects outright (`invalid_client`, `unauthorized_client`, `invalid_scope`)
are reported as `auth_required` in [`credentialHealth`](./management-api.md#get-health); a `503` from
the issuer is not, so a flaky token endpoint never sends you off rotating a working secret.

### Provider instructions

MCP servers may advertise server-level `instructions` at initialize — prose describing how to use
the server as a whole. Airlock collects them from every upstream provider and re-exposes them as its
own `instructions`, composed per agent: an agent only sees sections for providers it can actually
reach.

Add `instructions` to a provider to attach your own notes — the things a vendor's docs can't know:

```yaml
providers:
  railway:
    type: http
    url: https://mcp.railway.com
    oauth: true
    instructions: >
      list-projects only returns personal-workspace projects. The Acme project is an
      invited workspace project and will NOT appear there — pass its projectId directly
      to get-status / get-logs / list-services.
    upstream_instructions: include # or `ignore` to suppress the provider's own text
```

`instructions` is operator-authored, so it is trusted: never scrubbed, never truncated. Instructions
advertised by the upstream provider are untrusted and go through the same prompt-injection scrubbing
as tool descriptions, bounded at 4000 characters.

### Credential probe

`mcpHealth` proves a provider is _reachable_. It cannot prove its _credential still works_ — those
are independent facts, and the gap between them is where outages hide: a Google Workspace sidecar
whose refresh token expired keeps answering MCP normally, so health stays green for as long as it
takes someone to notice nothing works.

`credential_probe` closes that gap by making a real, cheap, read-only call and reporting the result
as [`credentialHealth`](./management-api.md#get-health):

```yaml
providers:
  gwsPersonal:
    type: http
    url: http://gws-personal:8000/mcp
    credential_probe:
      tool: search_gmail_messages # provider-local name, unprefixed
      args: { query: 'label:receipts', page_size: 1 }
      expect_contains: 'Found' # what a HEALTHY response looks like
      interval_ms: 900000 # cache TTL; default 15m, floor 1m
      timeout_ms: 15000 # default 15s
```

Pick the cheapest read the provider offers and scope it tightly — this runs unattended, forever.

A thrown error or an `isError` result is a failure, and the failure text decides `auth_required` vs
`error`. That covers most providers. It does not cover the ones that report a dead credential as a
_successful_ text response — the Google sidecar's `ACTION REQUIRED: authorize…` arrives as a normal
200 — which is what the two matchers are for:

| Field             | Effect                                             |
| ----------------- | -------------------------------------------------- |
| `expect_contains` | A healthy response must contain this substring     |
| `reject_contains` | A healthy response must not contain this substring |

Prefer `expect_contains`, anchored on the shape of a healthy response. Both matchers scan the whole
payload, so `reject_contains` can be tripped by the phrase appearing in returned _data_ — a probe
that reads mail will eventually meet a message subject reading "Action Required".

Providers with `oauth: true` are authenticated by Airlock itself. They report negative failures
through the transport and automatically earn positive health through a cached, read-only
`listTools` probe. An explicit `credential_probe` overrides that generic check and is still
recommended when a provider can list tools even though a separate downstream credential is dead.
Non-OAuth providers without an explicit probe are reported as `unknown` rather than `ok`:
transport-up is not credential-valid, and the gateway will not imply otherwise.

## `profiles`

Reusable permission sets. See [Composable Profiles](/guides/profiles).

```yaml
profiles:
  readonly:
    allow:
      - github/list*
      - github/get*
      - http/get
  developer:
    extends: [readonly]
    allow:
      - github/*
      - git/*
    ask:
      - github/create_pr
```

Profiles may extend other profiles. Profile inheritance is resolved once at
config load, before agents consume profiles. Unknown profile references and
profile cycles are fatal config errors. Profiles can also carry [`risk` rules](../concepts/approvals-and-audit.md#risk-based-confirmation), `arg_policy`,
`arg_scope`, `tool_catalog`, and `tool_overrides` entries that agents inherit
alongside allow/ask/deny rules — so the profile that grants a provider's tools
can also carry the notes or compact-catalog pins an agent needs to use them
correctly.

When `tool_catalog` is set at several levels, `pin` lists union across the
inheritance chain and the last defined `mode` wins (so a child profile or agent
that only adds `pin` entries keeps its parent's `mode`).

When the same tool is overridden at several levels, later sources (the agent
last) win field by field, with two exceptions that would otherwise destroy
inherited config: `description_append` accumulates, and `sandbox_presets` unions.

## `default_profile`

Optional. Names one profile that **every agent inherits automatically**, so a
low-risk grant you want everywhere (self-inspection tools, a shared notify
channel) lives in one place instead of being copied onto each agent.

```yaml
default_profile: base

profiles:
  base:
    allow:
      - airlock/status
      - airlock/list_provider_tools
```

It is prepended to each agent's `extends`, and its rules merge into the agent's
allow/ask/deny lists like any other profile. Normal precedence applies: the most
specific matching pattern wins, and equally specific matches break ties
`deny > ask > allow`. An agent can still `deny` (or `ask`-gate) anything the
default grants by naming the tool at least as specifically as the default does —
an agent `deny: [airlock/*]` does not override a default `allow: [airlock/status]`,
but `deny: [airlock/status]` does. Because the named profile may itself `extends` a
chain, one entry can compose many. A referenced profile that does not exist is a
fatal config error. Opt a single agent out with `inherit_default: false` (see
[`agents`](#agents)).

## `value_sets` and `arg_dimensions`

Reusable argument restrictions are split into value sets and dimensions.

`value_sets` declare named non-empty lists. Use either a plain array or an
object when you want to hide the concrete values in policy-denial messages:

```yaml
value_sets:
  airlock_repos:
    - airlock-dev/airlock

  safe_fix_branches:
    values:
      - 'fix/*'
      - 'feat/*'
    expose_values: true
```

`arg_dimensions` map a reusable name onto concrete tool argument paths. `match`
controls how the value set is converted into runtime argument policy:
`in` creates exact allow-list checks, `glob_in` creates glob-pattern checks, and
`each_in` requires every value in an array argument to be allowed. `normalize`
can be `phone`, `email`, `lower`, or `trim`.

```yaml
arg_dimensions:
  github_repo:
    match: in
    bindings:
      github/push_files: repo
      github/create_pull_request: repo

  github_branch:
    match: glob_in
    bindings:
      github/push_files: branch
      github/create_pull_request: head
```

Profiles and agents attach these dimensions through `arg_scope`:

```yaml
profiles:
  airlock_autofix:
    arg_scope:
      github_repo: airlock_repos
      github_branch: safe_fix_branches
```

At config load, Airlock expands `arg_scope` into concrete `arg_policy`
constraints. Unknown dimensions, unknown value sets, empty dimensions, and
declared argument controls that resolve to no effective runtime constraints are
reported by `airlock config check`.

## `sandbox_presets`

Reusable sandbox envelopes. See [Sandboxing](/concepts/sandboxing).

```yaml
sandbox_presets:
  local_transform:
    filesystem:
      allow_read: ['.']
      allow_write: ['/tmp']
      deny_read: ['~/.ssh', '~/.aws', '.env']
      deny_write: ['.']
    network:
      allowed_domains: []
      denied_domains: []
```

## `clis`

CLI tools exposed as named MCP tools. See [CLI Discovery](/guides/cli-discovery).

```yaml
clis:
  git:
    discovered: ./git-commands.yaml
    shell: /bin/bash
    inherit_env: false
    env:
      GITHUB_TOKEN: '${GITHUB_TOKEN}'
    max_output_bytes: 30000
    commands:
      status:
        exec: git status
        params: {}
      log:
        exec: 'git log --oneline -n {count}'
        params:
          count:
            type: number
            required: false
            default: 10
```

| Field                     | Default | Effect                                                                                           |
| ------------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `discovered`              | —       | YAML file produced by `airlock discover cli`                                                     |
| `shell`                   | —       | Shell used to run commands                                                                       |
| `cwd`                     | —       | Default working directory for every command                                                      |
| `env`                     | —       | Extra environment for every command (`${VAR}` supported)                                         |
| `inherit_env`             | `false` | `true` passes the entire gateway environment to commands (see below)                             |
| `max_output_bytes`        | `30000` | Output cap per call                                                                              |
| `commands.<name>.exec`    | —       | Command template; `{param}` placeholders are filled from parameters                              |
| `commands.<name>.cwd`     | —       | Working directory for this command (overrides the CLI-level `cwd`)                               |
| `commands.<name>.env`     | —       | Extra environment for this command, merged over the CLI-level `env`                              |
| `commands.<name>.timeout` | `30`    | Timeout in **seconds**                                                                           |
| `commands.<name>.params`  | `{}`    | `type` (`string`/`number`/`boolean`), `flag`, `positional`, `required`, `default`, `description` |

**Upgrading** — CLI commands now receive only the variables stdio providers get
plus `env`. That allowlist depends on the platform: `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, and
`USER` on Linux and macOS, a longer system list on Windows. This covers inline, discovered, and
sandboxed commands. It is set per CLI, so a discovered file cannot turn inheritance back on. An `env`
in a discovered file is used literally (no `${VAR}` substitution) and cannot override a key of the
CLI-level `env`.

Pass required credentials explicitly through `env`, preferably on the individual command.
Setting `inherit_env: true` restores legacy behavior and exposes all gateway environment variables,
including any management secrets, to every command of that CLI.

This limits what a command is handed. It is not isolation: an unsandboxed command still runs as the
gateway's user and, on Linux, can read the gateway's environment through `/proc`.

## `apis`

REST APIs exposed as MCP tools. See [API Discovery](/guides/api-discovery).

```yaml
apis:
  petstore:
    spec: ./petstore.json
    base_url: https://petstore.example.com/v1
    auth:
      type: bearer # or "header" (with name + value)
      token: ${TOKEN}
    timeout_ms: 30000 # default
    max_response_bytes: 1048576 # default (1 MiB)
```

`auth` is either `{ type: bearer, token }` or `{ type: header, name, value }`.
`include` / `exclude` take `METHOD /path` filters, as in `airlock discover api`.

## `agents`

Per-agent policy configuration.

An agent authenticates with `token` (plaintext, usually `${ENV_VAR}`) or with
`token_sha256`, the lowercase hex SHA-256 of the bearer token, so the plaintext
never has to be stored in config. Set only one of the two; setting both is a
config error. Compute the hash with `printf %s "$TOKEN" | shasum -a 256`. The
dashboard writes `token_sha256` automatically when it generates an agent key and
shows the key only once. Either field counts as a per-agent credential for
`require_agent_tokens` and the management API.

```yaml
agents:
  codex:
    token_sha256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08
```

```yaml
agents:
  claude-code:
    extends: [readonly, developer] # Inherit from profiles
    inherit_default: true # Inherit the top-level default_profile (default: true)
    allow:
      - github/*
    ask:
      - github/create_pr
    remember_allow:
      - tool: github/create_pr
        expires_at: '2026-05-26T11:00:00.000Z'
      - tool: github/list_prs
    deny:
      - exec/run

    exec: # Shell command sub-policy
      allow: ['git status', 'npm test*']
      ask: ['git push*']
      deny: ['sudo *', 'rm -rf *']
      env:
        PATH: '/usr/local/bin:/usr/bin:/bin'

    http: # HTTP domain restrictions
      domain_allowlist: ['api.github.com', '*.sentry.io']

    uploads: # Optional per-agent staged upload overrides (size caps, public_url pin, modes, MIME types)
      public_url: https://airlock.tailnet.ts.net
      max_file_bytes: 268435456
      allowed_modes: [base64, data_uri, text, url]
      allowed_mime_types: ['model/*', 'image/*']

    arg_policy: # Per-tool argument constraints
      google_workspace/manage_event:
        calendar_id:
          equals: work-calendar-id@group.calendar.google.com
          label: Work
          retry_hint: 'Use the shared work calendar ID from the team runbook.' # optional custom denial hint
        action:
          allow: [create, update, delete]
      github/push_files:
        branch:
          glob_in: safe_fix_branches
          label: Safe branch

    arg_scope: # Reusable argument constraints via arg_dimensions
      github_repo: airlock_repos

    events: # MCP Events (SEP-3415, io.modelcontextprotocol/events) — default-deny, poll + push
      allow:
        - 'github/*'
      ask:
        - 'pagerduty/incident.created'
      deny:
        - 'github/repository.deleted'
      arg_policy:
        pagerduty/incident.created:
          severity:
            allow: [P1, P2]

    command_policy: # Route a CLI-dispatcher tool's command arg (allow/ask/deny, deny > ask > allow)
      posthog/exec:
        command:
          allow: ['call query-* *', 'info *', 'search *']
          ask: ['call insight-* *', 'call dashboard-* *']
          deny: ['* --confirm *', 'call switch-* *']
          default: deny # unmatched → deny (fail-closed; the default)

    middleware: # Optional per-agent configurable middleware
      - name: rate-limiter
        max_requests: 100
        window_ms: 60000
        per: agent
      - name: output-size-limiter
        max_lines: 200
        max_chars: 30000

    sandbox: # Agent-level sandbox
      enabled: true
      presets: [local_transform]

    tool_catalog: # Presentation-only compact MCP mode (shrinks tools/list for broad agents)
      mode: compact # `full` (default) or `compact`
      pin: # Allowed tools always advertised directly in tools/list during compact mode
        - airlock/status
        - github/get_me

    tool_overrides: # Tool variants
      python/sandboxed:
        alias_of: exec/run
        description: 'Sandboxed Python'
        sandbox_presets: [local_transform]
      gcal_work_write:
        alias_of: google_workspace/manage_event
        description: 'Manage events on the Work calendar only. calendar_id must be work-calendar-id@group.calendar.google.com.'
        args:
          calendar_id:
            equals: work-calendar-id@group.calendar.google.com
            label: Work
      railway/get-logs:
        # Keeps the vendor's own description and adds a house rule after it.
        description_append: 'Always pass projectId explicitly — list-projects will not show it.'
      forge/upload_attachment:
        uploads:
          content_base64: base64
      bambuddy/upload_3mf:
        uploads:
          file_path:
            mode: path
            path_prefix: /shared/uploads
```

`description` **replaces** the upstream description; `description_append` **adds** to whatever
survives. Use `description_append` when the vendor's docs are fine and you only need to add a
caveat, so you do not have to restate their text by hand and keep it in sync.

Any `arg_policy` constraint (including `tool_overrides.<tool>.args` and `events.arg_policy`) accepts
an optional `retry_hint` string (1–1000 characters after trimming) to replace the default retry
guidance on both disallowed-value and missing-required-argument denials.

Other agent fields and their defaults:

| Field                            | Default         | Effect                                                                                                                             |
| -------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `exec.default_timeout_ms`        | `30000`         | Timeout for `exec/run`; a call's own `timeout_ms` may not exceed it                                                                |
| `exec.env`                       | `{}`            | Environment for executed commands (used literally)                                                                                 |
| `http.domain_allowlist`          | `[]`            | Hosts the built-in HTTP tools may reach                                                                                            |
| `http.max_response_bytes`        | `1048576`       | Response size cap for built-in HTTP tools                                                                                          |
| `http.timeout_ms`                | `30000`         | Request timeout for built-in HTTP tools                                                                                            |
| `sandbox.enabled`                | `false`         | Wrap `exec/run` (and its aliases) in the OS sandbox                                                                                |
| `sandbox.filesystem.allow_write` | `['.', '/tmp']` | Writable paths when the sandbox is enabled                                                                                         |
| `expose_tools_api`               | `false`         | Opt this agent into the REST tools API when `server.expose_tools_api` is `per-agent`                                               |
| `approval_mode`                  | —               | `sync` or `async`; overrides `approvals.mode` for this agent                                                                       |
| `tool_catalog.mode`              | `full`          | `full` advertises every allowed tool; `compact` advertises only `pin`ned tools plus `airlock_search_tools` and `airlock_call_tool` |
| `tool_catalog.pin`               | `[]`            | Glob patterns (`provider/tool`, `provider/*`, or `provider_tool`) kept in `tools/list` during compact mode                         |
| `limits`                         | —               | Per-agent resource limits; same fields as [`security.limits`](#security-limits)                                                    |

## `approvals`

Global approval provider config. See [HITL Providers](/reference/hitl-providers).

```yaml
approvals:
  provider:
    type: telegram
    bot_token: '${TELEGRAM_BOT_TOKEN}'
    chat_id: '${TELEGRAM_CHAT_ID}'
  timeout_ms: 300000
  batch_window_ms: 250 # group parallel calls into one notification (0 = off)
  mode: sync # or async: answer "pending" at once; the agent retries once approved
  grants:
    default_duration_ms: 900000 # "approve & allow…" grants default to 15 minutes
    max_duration_ms: 86400000 # hard cap for any grant
    plan_ttl_ms: 1800000 # how long an approved airlock_request_approval plan is redeemable
    async_ttl_ms: 1800000 # how long an approved async call is redeemable by the retry
```

If `approvals.provider` is omitted it defaults to `{ type: stdio }`. Defaults:
`timeout_ms: 300000` (`0` = no timeout), `batch_window_ms: 250`, `mode: sync`.
The `macos` provider also accepts an optional `sound` (a macOS sound name such as
`Glass` or `Submarine`).

Set `tool_overrides.<tool>.review_result: true` to fetch a trusted read and ask before sharing
its result. This setting applies per agent or profile, including aliases of that tool.
See [Read, then ask to share](/concepts/approvals-and-audit#read-then-ask-to-share) for a
configuration example, eligibility and result limits.

Agents can override the mode with `approval_mode: sync | async`, and `tool_overrides.<tool>.tier`
(`read` / `write` / `destructive`) sets the safety tier used by tier-scoped grants. See
[Reducing approval fatigue](/concepts/approvals-and-audit#reducing-approval-fatigue).

`provider` may also be a list when you want multiple approval surfaces. For
example, a self-hosted VPS can keep the dashboard enabled while also sending
native APNs pushes to registered iOS devices:

```yaml
approvals:
  provider:
    - type: dashboard
      host: 0.0.0.0
      port: 4112
    - type: ios
      team_id: ${APPLE_TEAM_ID}
      key_id: ${APNS_KEY_ID}
      key_path: /config/AuthKey_XXXXXXXXXX.p8
      bundle_id: bot.airlock.companion
      production: true
      interruption_level: time-sensitive
```

Agent `middleware` is an optional array. If omitted, Airlock enables the default
configurable middleware: `schema-validator`, `untrusted-envelope`, and
`output-injection-detector`. Set `middleware: []` for the bare fixed pipeline,
or include `{ name: <middleware>, enabled: false }` to disable one default. See
[Middleware Pipeline](/concepts/middleware).

### Approval previews

`approvals.previews` maps an exact requested tool name to a read used by the web, iOS, and macOS
approval detail views. It is empty by default. For example:

```yaml
approvals:
  provider:
    type: dashboard
  previews:
    gwsPersonal/get_gmail_message_content:
      tool: gwsPersonal/get_gmail_message_content
      args_from:
        message_id: message_id
        user_google_email: user_google_email
      timeout_ms: 5000
      max_chars: 12000
```

Each entry supports:

| Field            | Meaning                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `tool`           | Exact upstream `provider/tool` to read; aliases and patterns are unsupported.                                                     |
| `args`           | Optional fixed arguments, such as a provider's metadata-only format option.                                                       |
| `args_from`      | Preview argument name → top-level argument name from the pending request. Mapped values override fixed arguments.                 |
| `timeout_ms`     | Preview response deadline, 100–30000 ms; default 5000.                                                                            |
| `max_chars`      | Display limit, 100–50000 characters; default 12000.                                                                               |
| `fields`         | Optional ordered fetched fields. Each has `label`, either `path` or `text_prefix`, and optional `primary: true` for body content. |
| `request_fields` | Optional fields selected from request arguments, displayed separately as the requested action. Never labeled as fetched data.     |

`path` selects from the provider result after MCP text/structured-content and a
single-key `result` wrapper are decoded. Use slash-separated paths (`/title`,
`/lastMessage/text`); `~0` and `~1` escape `~` and `/`. An array `*` segment selects
all items, for example `/participants/*/address`. Missing values are omitted.
`text_prefix` selects a literal line prefix from text output. A primary text field
includes the rest of the text after that prefix. If a configured primary/body
field is missing, Airlock retains the full plain-text fallback instead of showing
only headers. Match prefixes and paths to your provider's actual response format.

Integrations can instead return `{ fields: [{ label, value, primary }] }` directly.
Field values display as literal text, never HTML or Markdown. Up to 20 fields share
`max_chars`; requested fields have a separate budget of the same size. Older
companions receive a readable `text` fallback.

For example, an existing iMessage chat can be resolved without marking it read:

```yaml
approvals:
  previews:
    bluebubbles/send_message:
      tool: bluebubbles/get_chat
      args_from: { chat_guid: chat_guid }
      fields:
        - { label: Conversation, path: /displayName }
        - { label: Participants, path: /participants/*/contactName }
        - { label: Addresses, path: /participants/*/address }
        - { label: Latest message, path: /lastMessage/text, primary: true }
      request_fields:
        - { label: Message to send, path: /message, primary: true }
```

See [`examples/approval-previews.yaml`](https://github.com/airlock-dev/airlock/blob/main/examples/approval-previews.yaml)
for configuration fragments covering email, BlueBubbles, tasks, calendars, Notion,
GitHub/Gitea, Telegram, notes, and parcels. They are opt-in templates, not live
configuration. Verify the response selectors against your provider version.
Threaded replies should preview the exact referenced message, not merely the latest
message. Batch task changes, folders, PR merge checks, and multi-resource lookups
need their own bounded read; a single-target mapping does not represent them.

This uses existing connected provider tools without scripts or model calls. Configure only reads: the mapping explicitly
authorizes an operator lookup before the original action is approved. Airlock
rejects tools that advertise `readOnlyHint: false`, but missing or inaccurate
annotations cannot establish that a tool is safe. Preview reads bypass agent
permission and middleware rules, use only configured arguments, and cannot be
redirected by an agent's tool aliases. Missing or redacted mapped arguments fail
without calling the provider.

See [Dashboard approval previews](/guides/dashboard#fetched-approval-previews)
for timing, access boundaries, and content handling.

## `lint`

Static hygiene rule configuration for `airlock lint`.

```yaml
lint:
  disable:
    - dead-deny
  severity:
    unused-profile: warn
    missing-env-ref: error
```

Use `disable` to permanently accept a rule for a config, and `severity` to
re-grade a rule as `info`, `warn`, or `error`. CLI flags such as
`--disable` and `--rule` override this block for one invocation.

## `uploads`

Staged file upload settings for pushing local files from an agent's disk through Airlock to OpenAPI (`multipart/form-data` / binary), built-in HTTP (`multipart` / `body_upload`), upstream MCP, or CLI tools. Disabled by default. See [File Uploads](/guides/file-uploads).

```yaml
uploads:
  enabled: true
  dir: /data/uploads # optional; defaults to a unique per-instance temp directory
  public_url: https://airlock.example.com # single public URL returned by airlock/prepare_upload
  public_urls: # optional allowlist for multi-hostname gateways (matches Host / X-Forwarded-Host)
    - https://airlock.example.com
    - https://airlock.tailnet.ts.net
  internal_url: http://airlock-gateway:4111 # optional base URL for one-time :url downloads
  max_file_bytes: 52428800 # 50 MiB default per-agent limit (per-agent overrides may raise up to max_total_bytes)
  max_total_bytes: 524288000 # 500 MiB default staging ceiling across all staged files
  max_files_per_agent: 100 # default
  max_inline_bytes: 10485760 # 10 MiB default for base64 / data_uri / text substitution
  ttl_ms: 900000 # 15m staged file lifetime
  ticket_ttl_ms: 300000 # 5m unused upload URL lifetime
  download_ttl_ms: 120000 # 2m one-time download URL lifetime
  allowed_modes: [base64, data_uri, text, url] # `path` is opt-in
  allowed_mime_types: [] # empty allows all MIME types
```

## `security`

Host blocking for built-in HTTP and OpenAPI tools. Airlock resolves domain names before outbound requests and fails closed if any resolved address is blocked or DNS cannot be verified.

Known limitation: this is a static DNS check. Full DNS-rebinding protection needs a pinned-resolution HTTP transport that connects to the verified IP while preserving the original hostname for Host, SNI, and certificate validation.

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
    - 'host.docker.internal'
```

If `blocked_hosts` is omitted, the default list blocks `localhost`, `127.0.0.1`,
`0.0.0.0`, `::1`, `::ffff:127.0.0.1`, `*.local`, `10.*`, `172.16.*`–`172.31.*`,
`192.168.*`, `169.254.*`, `fc00:*`, `fd00:*`, and `fe80:*`. Setting the key
replaces that list entirely.

### `security.limits`

Gateway-wide resource limits, so one agent cannot exhaust the gateway. An agent's
own `limits` block overrides these field by field; unset fields fall back to the
built-in defaults. For every `*_ms` field, `0` disables it.

```yaml
security:
  limits:
    max_concurrent_calls_per_agent: 8
    call_execution_timeout_ms: 0
```

| Field                            | Default  | Effect                                                                                                        |
| -------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------- |
| `max_sessions_per_agent`         | `16`     | Open sessions one agent may hold                                                                              |
| `max_sessions_global`            | `256`    | Open sessions across all agents                                                                               |
| `session_idle_ms`                | `600000` | Intended to reap sessions with no in-flight request. **Currently has no effect**: idle reaping never triggers |
| `session_max_lifetime_ms`        | `0`      | Hard cap on session lifetime (`0` = none, so calls parked on approval survive)                                |
| `new_session_max`                | `30`     | New sessions one agent may open per `new_session_window_ms`                                                   |
| `new_session_window_ms`          | `10000`  | Window for `new_session_max`                                                                                  |
| `max_concurrent_calls_per_agent` | `8`      | Tool calls executing at once for one agent; calls waiting on approval do not count                            |
| `call_execution_timeout_ms`      | `0`      | Deadline for one downstream execution, excluding any approval wait (`0` = none)                               |
| `max_event_streams_per_agent`    | `16`     | Concurrent SEP-3415 `events/stream` push subscriptions one agent may hold                                     |
| `max_event_streams_global`       | `256`    | Concurrent SEP-3415 `events/stream` push subscriptions across all agents                                      |

The session fields apply only to the legacy SSE endpoint (`/agents/:agentId/sse`).
Streamable HTTP (`/agents/:agentId/mcp`) is stateless and holds no sessions; only
`max_concurrent_calls_per_agent`, `call_execution_timeout_ms`, and the `max_event_streams_*` caps affect it.

## `audit`

Audit log settings.

```yaml
audit:
  db_path: ./audit.db # default; SQLite file (supports ~)
  retention_days: 90 # default; set to 0 for permanent retention
  redact_fields:
    - password
    - token
    - secret
    - authorization
    - api_key
  redact_tool_fields: # optional exact top-level argument keys redacted for specific tools
    uploads/put_file:
      - content
```

`retention_days` defaults to `90`. Setting `retention_days: 0` disables automatic pruning for
audit logs, approval history, and grant records.

`redact_fields` defaults to `password`, `token`, `secret`, `key`, and `authorization`; setting it
replaces that list. `redact_tool_fields` targets exact top-level argument keys on specific tools
(matched by `provider/tool` or `provider_tool`, and inherited by `tool_overrides.*.alias_of`
aliases) in direct calls, pending approvals, `airlock/request_approval` plans, and approval preview
`request_fields` without globally redacting common names like `content` on unrelated tools.

## `server`

Each gateway, management, stdio helper, and configure-web HTTP listener allows 1,200 requests per minute per source IP across all routes. Excess requests receive HTTP 429 with a `Retry-After` header. Tool execution limits apply separately.

By default, clients behind the same proxy share its budget, so anonymous traffic can block other clients. For the gateway and management listeners, list the exact IP addresses of trusted reverse proxies in `server.trusted_proxies` (for example, `["192.0.2.10"]`) and restart Airlock. Only list proxies you control that overwrite or append the actual client address to `X-Forwarded-For`. Fastify walks the chain from the socket back to the first untrusted address. Leave this unset for direct connections.

Gateway server settings (used in non-stdio mode).

```yaml
server:
  port: 4111
  host: 127.0.0.1
  api_secret: '${AIRLOCK_API_SECRET}'
  auth_required: true
  require_agent_tokens: true
  expose_tools_api: per-agent # per-agent | all | none
  allowed_origins:
    - https://airlock.example.com
  management_api:
    enabled: true
    api_secret: '${MANAGEMENT_API_SECRET}'
    host: 127.0.0.1
    port: 4113
    insecure_remote_bind: false
    expose_hook_api: true
```

For a self-hosted or remote deployment, keep Airlock behind a TLS/authenticated
edge or a private network, and keep the Airlock listener private when possible.
If `server.host` is not loopback, Airlock requires
`auth_required: true` and per-agent tokens at config load time. When Airlock is
bound to loopback behind a reverse proxy, set `require_agent_tokens: true` to
enforce the same profile isolation.

The `server` listener is the agent data-plane. It serves MCP transports
(`/agents/:agentId/mcp`, `/agents/:agentId/sse`, `/agents/:agentId/messages`)
and, when `expose_tools_api` enables it, the REST agent tool API
(`/agents/:agentId/tools` and `/agents/:agentId/tools/invoke`).

- `api_secret` is the data-plane fallback credential for tools API and MCP
  routes when an agent has no token. If an agent has `token`,
  `/agents/:agentId/tools*` and MCP routes require that agent token instead.
- `auth_required` rejects unauthenticated requests even when no secret/token is
  configured.
- `require_agent_tokens` requires every configured agent to have its own token.
  This prevents the global `api_secret` from becoming a fallback MCP credential
  for tokenless profiles.
- `allowed_origins` is an exact allowlist for browser `Origin` headers. Requests
  without `Origin` are allowed so non-browser MCP clients keep working.
- `expose_tools_api` controls the REST agent tool API on the data-plane
  listener (an agent-facing execution API using the same per-agent auth model as
  MCP routes). It is a mode: `all` exposes it for every agent, `none` is a hard
  kill-switch, and `per-agent` (the default) exposes it only for agents that set
  their own `expose_tools_api: true`. Legacy booleans are accepted (`true` →
  `all`, `false` → `none`). **Migration note:** the default changed from
  on-for-all to `per-agent` (off unless an agent opts in) — set `all`, or opt the
  relevant agents in, to keep the previous behavior.
- `management_api.enabled` starts a separate control-plane listener for
  `/health`, `/hitl/*`, `/audit`, the dashboard approval bridge (`/events`,
  `/approve`, `/deny`, `/version*`), `/activity`, `/mobile/*` including
  `/mobile/approvals/stream`, `/admin/tools`, and `/hook`.
  It is disabled by default. When enabled, every agent must set `token` or `token_sha256` so the
  data-plane fallback cannot become an implicit agent credential.
- `management_api.api_secret` protects the control-plane listener. If unset,
  Airlock temporarily falls back to `server.api_secret` for backward
  compatibility and emits a deprecation warning telling operators to set
  `server.management_api.api_secret` separately. If both secrets resolve to the
  same value, config validation warns so operators can rotate one.
- `management_api.host` defaults to `127.0.0.1`. Binding it beyond loopback
  requires `management_api.insecure_remote_bind: true`; without that explicit
  opt-in, config validation refuses to start.
- `management_api.port` defaults to `4113` and must not equal `server.port`.
  The agent data-plane and control-plane cannot share a socket.
- `management_api.expose_hook_api` controls `/hook` on the management listener.

`expose_management_api` and `expose_hook_api` are deprecated aliases for one
release. They still map into `management_api`, but new configs should use the
explicit block above.

To split an existing single-secret deployment, generate a fresh
`MANAGEMENT_API_SECRET`, set
`server.management_api.api_secret: '${MANAGEMENT_API_SECRET}'`, recreate or
restart Airlock, and update companion apps or dashboards to send
`Authorization: Bearer $MANAGEMENT_API_SECRET`. Keep `server.api_secret` only
as the data-plane fallback, or remove it when every agent has its own token and
no fallback credential is needed. Per-device companion tokens are a future
hardening step so one device can be revoked without rotating the shared
management secret.

For a public MCP-only listener, disable the non-MCP APIs and use per-agent tokens:

```yaml
server:
  port: 4111
  host: 127.0.0.1
  auth_required: true
  require_agent_tokens: true
  expose_tools_api: none
  allowed_origins:
    - https://airlock.example.com
  management_api:
    enabled: false

agents:
  claude-code:
    token: '${CLAUDE_CODE_AIRLOCK_TOKEN}'
    allow:
      - github/list*
```

## Environment variable substitution

Any value of the form `${VAR_NAME}` is replaced with the corresponding environment variable at config load time. Substitution applies to secret-bearing fields: provider `env` and `headers`, `clis` `env` (CLI-level and inline commands), OAuth `client_id` / `client_secret`, agent `token`, `server.api_secret`, `management_api.api_secret`, approval-provider credentials (including generic webhook `headers`), and API `auth` values. Other strings (for example provider `url`, `command`, `args`, and `exec.env`) are used literally.

## Example configs

- `examples/gateway.yaml` — fully annotated reference config
- `examples/profiles.yaml` — composable profile examples
- `examples/sandbox-presets.yaml` — sandbox preset and tool variant examples
- `examples/local-dev.yaml` — minimal local development config
