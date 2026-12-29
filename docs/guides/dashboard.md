# Dashboard

The dashboard is a browser UI for reviewing approvals, editing agents and
profiles, checking provider status, and reading the audit log. It is a
Preact app bundled into the npm package and served by Airlock itself, so there
is no separate frontend service to run. The previous single-file UI is still
available at `/classic`.

You can run it in two modes:

- In-process approval provider, useful for local single-process setups.
- Standalone admin dashboard, useful for Docker/VPS deployments where the MCP
  gateway keeps its config read-only and the dashboard mounts config read-write.

## In-process provider

Set the approval provider to `dashboard` in your config:

```yaml
approvals:
  provider:
    type: dashboard
    host: 127.0.0.1 # default
    port: 4112 # default
  timeout_ms: 300000
```

When Airlock starts, the dashboard is available at `http://localhost:4112`.

The dashboard binds to `127.0.0.1` by default. In Docker, set `host: 0.0.0.0`
only when the dashboard port is kept private or protected by an authenticated
reverse proxy.

## Standalone dashboard

Run the gateway and dashboard as separate processes:

```bash
airlock gateway --config /config/airlock.yaml

airlock dashboard \
  --config /config/airlock.yaml \
  --gateway-url http://127.0.0.1:4113
```

The standalone dashboard talks to the gateway management API for status, audit
logs, tool discovery, and approval decisions. Set the dashboard secret with
`--gateway-secret` or `AIRLOCK_GATEWAY_SECRET`. If your gateway config uses a
separate `MANAGEMENT_API_SECRET`, pass that value through explicitly:

```bash
AIRLOCK_GATEWAY_SECRET="$MANAGEMENT_API_SECRET" \
  airlock dashboard \
    --config /config/airlock.yaml \
    --gateway-url http://127.0.0.1:4113
```

Use this mode when the gateway should mount `/config` read-only and the
dashboard should mount the same directory read-write for config edits. The
dashboard writes a backup to `/config/airlock.bak` before saving changes.

The standalone dashboard binds to `127.0.0.1:4177` by default. Use `--port` to
change the port. Binding the dashboard beyond loopback requires
`--insecure-remote-bind`; only use it when the listener is protected by an
authenticated reverse proxy, private network, or tunnel.

## Creating agents and profiles

Choose **New agent** (or press <kbd>N</kbd> on the Agents list). The composer
puts everything on one page:

- **Name**, which also sets the agent's endpoint, `/agents/<name>/mcp`.
- **Copy rules from** an existing agent, or start empty.
- **Builds on**: the profiles to inherit.
- **Tools**: an allow, ask or deny switch for every tool, grouped by provider.
  A dashed outline shows what a tool inherits from a profile or wildcard;
  a solid fill is a rule set on this agent. Use **Use recommended** to apply
  the defaults derived from each tool's MCP annotations.
- **Shell commands**, **Web requests** and **While you decide** (approval mode)
  for agents.

The side panel shows how many tools run right away, ask first, or are
blocked, and the exact YAML that will be written. <kbd>⌘</kbd> <kbd>Enter</kbd>
creates.

### Agent keys are shown once

Creating an agent mints a 256-bit key and stores only its SHA-256 hash as
`token_sha256` in the config. The plaintext key is shown once, with
ready-to-paste setup for Claude Code, Codex, OpenClaw, MCP JSON clients, and a
`curl` check. Set `--public-url` (or `AIRLOCK_PUBLIC_URL`) on the dashboard so
those snippets point at the gateway address your agents use.

If a key is lost, open the agent and choose **Rotate key**. The old key stops
working as soon as the gateway reloads the config. Agents with a plaintext
`token` keep working; rotating one replaces it with a hash.

### Reviewed changes

Edits to an existing agent or profile collect in a save bar. **Review and
save** shows a diff of the YAML before anything is written. Writes keep the
comments and layout of the rest of your config, write a backup to
`airlock.bak`, and are refused if the file changed on disk since the diff was
shown.

The previous single-page interface remains available at `/classic`.

## Policy assistant

The dashboard can connect to any OpenAI-compatible chat completions endpoint
to draft agents and profiles from a description such as "an agent for Codex
that reads GitHub and asks before writing".

```bash
AIRLOCK_ASSISTANT_BASE_URL=https://openrouter.ai/api/v1
AIRLOCK_ASSISTANT_MODEL=your-model-id
AIRLOCK_ASSISTANT_API_KEY=your-api-key
```

Open it from **Assistant** in the sidebar. The assistant:

- reads agent and profile rules, provider names, and the tool list with
  descriptions and annotations;
- never sees agent keys, provider commands, URLs, or environment variables;
- cannot call any provider tool or reach any agent endpoint;
- can only propose a change set. Each proposal is shown as a diff, and nothing
  is written until you choose **Apply**. Keys for agents it proposes are
  minted when you apply and shown to you, not to the model.

Tool descriptions come from third-party MCP servers and may contain prompt
injection. Review proposals the way you would review any other change.

## Features

### Provider status

The Providers system tab shows each provider's runtime state, visible tool
count, and any connection error. If any provider is not up, the tab gets a red
issue count badge so missing auth, expired tokens, disabled providers, and
disconnects are visible without opening the provider list.

### Live updates via SSE

The dashboard uses Server-Sent Events to push new approval requests and resolution updates in real time. No polling. Open the page and requests appear instantly as the agent makes them.

### Inbox

The Inbox is the dashboard's home view. Pending tool calls, multi-step plans,
and agent questions are listed oldest-expiring first. Each row shows the agent,
the tool (or plan and question), the agent's reason, and the time left before
the request expires, with a thin line under the row that drains as the window
closes. Flagged and destructive requests are marked in red.

Selecting a request opens its details beside the list (or full screen on a
phone): the reason, any fetched preview, and the arguments as a key/value table
with a JSON view. Plans list each step with its own arguments.

**Approve once** releases just this call. The menu next to it approves and
grants a time-boxed permission for this tool, the provider's read-only or
non-destructive tools, every tool on the provider, or a profile, and
**Always allow** writes an allow rule to `airlock.yaml`. Plans, questions, and
calls flagged by a detector only ever get a single approval.

### Grants

The Grants view lists every active temporary grant with its scope, agent,
source, remaining uses, and time left. **Revoke** removes it immediately.

### Activity

The Activity view is the audit log: one row per tool call with time, result,
agent, tool, and duration. Filter by result, agent, or text, and click a row
for its arguments, error, approval code, and request ID. Notes that agents
send with `airlock_notify_user` or `airlock_log` appear above the log.

### Fetched approval previews

Configure [`approvals.previews`](/reference/config#approval-previews) to resolve
opaque IDs for the operator. Opening a pending approval's detail view fetches
the configured read and shows its text or structured result immediately at the
top of the review, before the agent's request reason, note, and opaque arguments.
A small provenance line below the content identifies the read and any truncation.
The returned content is shown as plain text; HTML, images, and scripts are not
executed. No lookup runs merely because an agent submits a request.

Previews work in the in-process provider, standalone remote dashboard, and
updated iOS and macOS companions. Companions fetch them through the authenticated
`POST /mobile/approvals/:id/preview` endpoint only when reviewing a pending
approval. Older gateways and approvals without a configured preview show the
existing detail view. Preview failures show an error without blocking decisions.

Preview content is not included in the agent response, queue or history APIs,
SSE events, push messages, or webhook notifications. The original call remains
pending until the operator approves or denies it and runs separately after
approval. Preview failures do not approve or deny the original request.

Reads are coalesced and cached in memory for the pending approval. Resolving
the approval removes access to the preview, including results arriving after
resolution; restart clears the cache. The preview is a snapshot and may differ
from a later read of a mutable resource. The timeout bounds the operator's wait;
it does not guarantee cancellation of a provider's in-flight operation.

The audit log records the preview tool, redacted arguments, outcome, duration,
and approval ID as `request_id`, without the response body or upstream error
text. Existing field redaction applies to structured preview fields. Message
body text is intentionally visible to the operator. Preview content is not
persisted to the approval queue or audit database.

The preview endpoint lives on the management listener, never the agent tool
listener. Use a management secret distinct from agent credentials. The dashboard
itself is an operator surface: its local listener is unauthenticated, just like
its approve/deny routes, so keep it behind your existing operator access boundary.
This separates MCP agent access from operator review; it does not isolate a
same-machine process that can already access the dashboard or management secret.

### Keyboard shortcuts

- **J** / **K** — next and previous request in the Inbox
- **A** — approve the selected request once
- **D** — deny the selected request
- **/** — search the current view
- **N** — new agent, profile, or provider
- **G** then **I**, **L**, **A**, **P**, or **V** — go to Inbox, Activity, Agents, Profiles, or Providers
- **?** — show every shortcut

### Browser notifications

Turn on **Alerts** in the Activity view. When enabled, you get a system notification for each new approval request — useful when the dashboard tab is in the background.

### Sound alerts

Optional sound alerts for new requests. Toggle in the settings panel. Persisted to localStorage.

### Version check

The dashboard checks npm for newer versions of `airlock-bot` and shows an upgrade banner if one is available. The check is cached for one hour.

## Combining with the macOS Companion

The [macOS Companion app](https://github.com/airlock-dev/airlock/releases/latest) connects directly to the split management API at `http://127.0.0.1:4113` when you set its gateway bearer token to the management API secret. Companion-style clients stream from `/mobile/approvals/stream`, reconcile against `/mobile/approvals`, and post decisions by canonical approval ID. You can use these surfaces simultaneously; resolution events dismiss pending approvals everywhere.

Approval cards summarize tool arguments automatically, including nested text and
attachment metadata supplied by the caller. The summary prioritizes the action,
destination, and message. Labels appear beside their values, and wrapped text
stays in the value column. Use **Show more** on a single-call card when there is
more to show inline. Large collections are shortened and encoded data appears as
a placeholder. Open **View Details** to inspect the arguments available to the
companion and any configured provider preview.

## Graceful degradation

In in-process mode, if port 4112 is already in use, Airlock logs a warning and
continues running without the dashboard UI. The rest of the gateway (MCP
proxying, HITL via other providers, audit logging) is unaffected.

### Structured preview fields

Preview metadata such as sender, recipient, task title, or event time appears as
compact label/value rows. Primary fields such as an email body or targeted message
stay visible below those rows. The companions and web view use the same field
contract; unknown fields do not require frontend integration code.

Configured request fields (for example, a proposed reply) appear separately under
**Requested action**. They are agent-supplied arguments, not fetched facts. Preview
content remains operator-only and is never returned as part of an agent tool call.
Plain-text previews and older gateway/companion versions remain supported.

This rendered web example uses synthetic content. Fetched fields appear before
the requested action and raw arguments, with decisions kept at the bottom:

![Structured approval preview](/images/approval-previews/web-structured.png)

The same flow at a [narrow viewport](/images/approval-previews/web-narrow.png)
keeps decisions visible. A [failed lookup](/images/approval-previews/web-failure.png)
leaves the original approval available for review.
