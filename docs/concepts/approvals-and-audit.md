# Approvals and Audit

Airlock's safety story is policy plus visibility.

## Approval flow

When an agent calls a tool in its `ask` list:

1. Airlock creates a pending approval request with a unique code
2. The request is persisted to SQLite immediately (crash recovery)
3. The approval provider presents or sends a notification (Telegram, dashboard, Slack webhook, etc.)
4. The MCP connection stays open — the agent blocks, experiencing a slow tool call
5. You approve or deny (by code or by ID)
6. The tool executes or the agent receives a denial
7. The outcome is logged to the audit trail

No special client support is needed. The agent just sees a tool call that takes longer to respond.
If your client times out long tool calls, use [async mode](#async-approvals).

## Read, then ask to share

For an email read or a message search, you can let Airlock fetch the data and decide whether
the requesting agent may receive it. Enable result review on individual tools in an agent or
profile:

```yaml
agents:
  researcher:
    ask: [mail/read_email, messages/search]
    tool_overrides:
      mail/read_email: { review_result: true }
      messages/search: { review_result: true }
```

Open the request in the dashboard or a companion app to see the held result. **Share result**
becomes available when the complete preview loads. Sharing releases that snapshot to the original
call. You can **Withhold** immediately. Notifications and queue shortcuts let you open or withhold
a result. In chat and the terminal, open an operator dashboard or companion to share it.
For API clients, include the preview's `reviewToken` in the JSON body of the approval. A missing
or mismatched token returns HTTP 409 and leaves the result pending.
Opening the details repeatedly and sharing the result never repeat the lookup. Configured
response processing, such as redaction, wrapping or summarization, runs after release.

![Dashboard showing a held email body and the Share result and Withhold buttons](/images/read-result-review/desktop.png)

The [iPhone detail view](/images/read-result-review/iphone.png) shows the search hits before sharing.
The [macOS queue](/images/read-result-review/mac-queue.png) lets you open the result or withhold it immediately.

- Choose tools you trust to run before the decision. The lookup has already reached the
  provider when you press Withhold. Tools must have the `read` tier (from the provider or an
  operator's `tier: read` override). An explicit upstream `readOnlyHint: false` blocks dispatch.
- Ordinary `ask` uses one prompt on the return path. A separate input security check can still
  require approval before execution. An `allow` rule still requires the configured result
  review, and a `deny` rule blocks the read. Aliases inherit review from the provider tool.
- Each result needs an individual decision. Grants, preapproved plans, and bulk approvals
  cannot share it. The original call stays open even when the agent uses async approvals for
  other requests. Disconnecting, restarting the gateway, or timing out discards the result.
- Airlock keeps the snapshot in memory. Notifications, the pending list, and audit records
  carry request details and the decision. Only the operator detail endpoint serves the body.
  Results above 128 KiB (formatted JSON) and responses with embedded images, audio, or binary
  resources are withheld in full. A queue of 128 pending approvals also withholds new results.

## Approval providers

| Provider        | Config `type` | Best for                                                       |
| --------------- | ------------- | -------------------------------------------------------------- |
| stdio           | `stdio`       | Local dev and testing                                          |
| TUI             | `tui`         | Terminal-based approval with `j/k` navigation                  |
| Dashboard       | `dashboard`   | Browser-based approval queue with live SSE                     |
| macOS dialog    | `macos`       | Native approve/deny popup on Mac                               |
| iOS companion   | `ios`         | APNs push notifications to the Airlock iOS companion app       |
| Telegram        | `telegram`    | Remote approval from your phone                                |
| Slack           | `slack`       | Team-visible webhook notifications; pair with a decision route |
| Generic webhook | `webhook`     | Custom integrations                                            |
| OpenClaw        | `openclaw`    | WebSocket RPC to OpenClaw gateway                              |

See [HITL Providers](/reference/hitl-providers) for config details and the [Dashboard guide](/guides/dashboard) for the web UI.

## What an approval includes

Approval payloads include:

- Agent ID
- Tool name
- Full input arguments
- Approval code (short, human-friendly)
- Timeout duration

The web, iOS, and macOS detail views can also fetch operator-only context through explicitly
configured [approval previews](/reference/config#approval-previews). Fetched
content is separate from agent-supplied reasons and notes and is not returned
to the requesting agent or included in notifications.

For sandboxed tool variants, operators also see:

- Applied preset names
- Allowed network domains (or "none")
- Writable paths
- Denied read paths

## Reducing approval fatigue

Approving one call at a time does not scale. If an agent wants to read 10 emails, you should
make one decision, not 10. Airlock has four tools for this. You can use any of them together.

### Grants: approve once, allow similar calls for a while

When you approve a request, you can widen the approval into a **grant**: a time-limited
allowance that also covers similar calls from the same agent. A grant can cover:

| Scope      | Covers                                                             | Example                             |
| ---------- | ------------------------------------------------------------------ | ----------------------------------- |
| `call`     | This one tool with exactly the same arguments                      | The same deploy for 15 minutes      |
| `tool`     | Any call to this one tool                                          | `gmail/read_email` for 15 minutes   |
| `tier`     | Tools at or below a safety tier, by default from the same provider | Read-only `gmail` tools for 1 hour  |
| `provider` | Every tool from the provider                                       | All `github` tools for 30 minutes   |
| `profile`  | Every tool a [profile](/guides/profiles) lists under `allow`/`ask` | Everything in `email-reader` for 1h |

A new grant also resolves any **pending** requests it covers. If the agent fired off 9 email
reads in parallel, approving one of them with "allow `gmail/read_email` for 15m" clears the other 8.

Grants are deliberately limited:

- **Policy still wins.** A grant only applies to calls whose policy decision is `ask`. Calls that
  resolve to `deny` (or default-deny) stay denied; calls that resolve to `allow` never need one.
- **Time-boxed.** Grants default to `approvals.grants.default_duration_ms` (15 min) and can never
  last longer than `max_duration_ms` (24h). Permanent allows belong in config. You can also cap a
  grant by number of uses.
- **Never for flagged calls.** If a detector, command policy or exec policy escalated a call
  (for example, the injection detector fired), no grant you widened from an earlier approval covers
  it, not even a `call` grant for the same arguments. You also can't widen it into a grant.
  Approve-all skips it too.
- **Optionally session-bound.** A grant can be limited to the MCP session that asked.
- **Revocable.** Grants survive restarts (they're stored in SQLite) and can be listed and revoked
  at any time.

How you create a grant depends on the channel:

- **Chat channels** (Telegram, OpenClaw, stdio): `approve ABC123 15m`, or `approve ABC123 1h reads`.
  Valid scope words are `tool`, `reads`, `writes` and `provider`.
- **iOS and macOS companions:** open “Approve & Allow…” and choose “Same tool and arguments”,
  then a duration. On the **web dashboard**, open the arrow beside “Approve once” and choose
  “This exact call” for 15 minutes or 1 hour. The grant does not cover changed arguments.
  Choose “Approve once” to avoid granting repeat access.
- **macOS dialog provider:** the "Allow 15m" button.
- **TUI:** the `t` key.
- **API:** pass `grant` when approving, or create one up front with `POST /hitl/grants`.

![Exact-call options above tool-wide access on the dashboard](/images/exact-call/dashboard.png)

[View the approval menu on a narrow screen](/images/exact-call/narrow.png).

#### Safety tiers

Tier grants use each tool's MCP annotations:

- `readOnlyHint: true` → `read`
- `destructiveHint: false` → `write`
- anything else → `destructive`

Tier grants never cover `destructive` tools. Annotations come from the upstream server, so set the
tier yourself when you don't trust them or a server doesn't provide them:

```yaml
agents:
  assistant:
    tool_overrides:
      gmail/send_email:
        tier: destructive
      notes/search:
        tier: read
```

### Risk-based confirmation

Risk rules are optional. They apply to tool calls through the approval gate and normalized
`/hook` calls. They can require review of an otherwise allowed call. They never authorize a
denied call. The safety tier above still controls tier grants.

```yaml
profiles:
  payments:
    ask: [bank/transfer]
    risk:
      - tools: [bank/transfer]
        labels: [financial, irreversible]
      - tools: [bank/transfer]
        when: { field: amount, at_least: 1000 }
        level: critical
        delay_ms: 5000

agents:
  assistant:
    extends: [payments]
    allow: [mail/send, db/run]
    risk:
      - tools: [mail/send]
        labels: [external]
      - tools: [mail/send]
        when: { field: to, outside: [me@example.org] }
        labels: [new_recipient]
      - tools: [db/run]
        when: { field: environment, equals: production }
        labels: [production]
    risk_options:
      annotations: true
      critical_delay_ms: 3000
      levels: { external: medium, new_recipient: high }
      combinations:
        - all: [production, destructive]
          level: critical
```

All matching rules contribute, including those from inherited profiles and the underlying
tool of an alias. Use exact tool names or trailing wildcards such as `bank/*`. The highest
level and longest applicable delay win. Set an explicit `level` on a profile rule to guarantee
a floor independent of the agent's label mapping.

| Level    | Approval behavior                                            |
| -------- | ------------------------------------------------------------ |
| low      | Keep the current access decision.                            |
| medium   | Require an individual approval, even with an existing grant. |
| high     | Require a second action to confirm the exact request.        |
| critical | Also wait three seconds by default after the first action.   |

![A critical transfer showing the policy and model labels](/images/risk-approvals/review.png)

The [confirmation countdown](/images/risk-approvals/countdown.png) starts on the first click.
On [narrow screens](/images/risk-approvals/narrow.png) denial stays available during the delay.
If another device replaces your confirmation, [start a fresh countdown](/images/risk-approvals/retry.png)
by choosing Approve again. The [classic dashboard](/images/risk-approvals/classic.png) also lets you retry in the same dialog.

A positive rule delay requires confirmation at any level. Delays range from 0 to 60000 ms.
Deny always works immediately. Medium and higher calls cannot be approved by a batch,
remembered permission, plan or reusable grant. An approved async call gets one retry for the
same arguments and risk assessment. For tools covered by the classifier, a changed
assessment retires the previous retry grant even when the new call can run without approval.

`when` checks one top-level field. `equals` uses exact scalar equality. `outside` matches
unless every recipient is an exact member of the list. Missing, empty or malformed recipient
lists trigger review. `at_least` compares numbers in the tool's own units and matches missing
or nonnumeric values conservatively. Do not mix currencies or assume the tool uses dollars.

Default labels are `financial` (critical), `public`, `destructive`, `privileged`, `production`,
`irreversible`, `new_recipient` (high), and `external`, `sensitive`, `open_world` (medium).
With `annotations: true`, explicit MCP open-world and destructive hints add the corresponding
labels. Missing hints add nothing. Under a risk policy an existing security escalation also
sets a high floor. Reasons and their sources travel with the approval and its stored metadata.

Use Command Center or the iOS or macOS companion for two-step requests. A plain chat reply
or notification cannot confirm them. Authenticated API clients start with
`POST /hitl/confirm/:id`, wait the returned `delayMs`, then send the returned `reviewToken`
in the JSON body of `POST /hitl/approve/:id`. Starting again replaces the previous token.
The server checks the delay. Tokens are held in memory and disappear on restart.

#### Optional model labels

Add this under an agent's `risk_options` only after evaluating a trusted Chat Completions
endpoint. No model is enabled by default.

```yaml
classifier:
  endpoint: https://inference.example.org/v1/chat/completions
  model: evaluated-model-id
  tools: [bank/transfer, mail/send]
  fields: [amount, currency, visibility]
  timeout_ms: 15000
  api_key_env: AIRLOCK_RISK_API_KEY
```

The endpoint receives the tool name and only listed scalar fields after approval redaction.
Choose fields that may be disclosed to that endpoint. HTTPS is required except on loopback.
Omit `api_key_env` for a local endpoint without authentication. The model may only add known
labels. An invalid reply, unavailable endpoint, missing configured key or oversized request
raises risk to at least high. A valid empty label list adds nothing. Keep mandatory protections
in rules even when the classifier performs well.

For a synthetic evaluation, run `npx tsx scripts/eval-risk.ts MODEL --requests` to produce the
array of Chat Completions requests. Run each once in order on the evaluation host. Pipe one
JSON line per request with `content` (assistant text) and `ms` (elapsed milliseconds) into
`npx tsx scripts/eval-risk.ts MODEL`. The report counts required labels recovered, negative
cases with any label, and invalid replies. Check transport errors separately before comparing
models. This small fixture is a smoke test, not a production accuracy estimate.

### Plans: the agent asks for everything up front

Agents with at least one `ask` rule automatically get `airlock_request_approval`. When an agent
already knows it needs several gated calls, it lists them:

```json
{
  "reason": "Summarize this week's invoices",
  "calls": [
    { "tool": "gmail_read_email", "arguments": { "id": "18c1" } },
    { "tool": "gmail_read_email", "arguments": { "id": "18c2" } }
  ]
}
```

You get **one** approval showing every call. Once you approve, each listed call can run once,
with exactly those arguments, within `approvals.grants.plan_ttl_ms` (30 min). The agent then makes
the calls as usual and they go straight through. Any call that doesn't match the plan exactly
goes through normal approval. Calls in the list that are already `allow` are reported back as not
needing approval.

### Burst batching: approve all

Some agents issue several tool calls in parallel. Requests from one agent that arrive within
`batch_window_ms` (default 250ms) are sent as one notification with an "approve all / deny all"
option:

- **Chat channels:** `approve all K7Q2XZ8M` (the batch code is in the message header).
- **iOS:** one push per batch with Approve all / Deny all actions.
- **macOS dialog:** one dialog per batch.
- **TUI:** `A`.
- **Companions:** an "Approve all" button on the group.

"Approve all" only covers the requests you were shown, never ones that arrived later. Flagged
requests are always skipped. Each request still has its own code if you want to decide them
one by one.

```yaml
approvals:
  batch_window_ms: 2000 # wait up to 2s to group parallel calls (0 disables batching)
```

Batching only helps with **parallel** calls. An agent that calls tools one after another can't
send call #2 until call #1 is decided. For sequential work, grants and plans are what reduce the
number of prompts.

### Async approvals

By default (`mode: sync`), a gated call is held open until you decide. Many MCP clients give up
on a tool call after a minute or so. In async mode, Airlock answers straight away:

> Approval pending: Airlock asked the user to approve gmail/send_email (approval id …).
> Nothing was executed. Once the user approves, retry this exact call with identical arguments.
> To wait for the decision, call airlock_await_approval with {"id": "…"} if that tool is available.
> Do not re-request it in the meantime.

Approval codes are intentionally never shown to the agent — only the opaque approval `id` (used
exclusively with `airlock_await_approval`) is returned, so an agent with messaging tools cannot
post an approval code into your chat channel and approve itself.

When you approve, Airlock creates a single-use grant for that exact call, valid for
`approvals.grants.async_ttl_ms` (30 min). The agent's retry goes through even if it reconnected
in between. Retrying while the request is still pending doesn't create a second request. Retrying
right after a denial gets the denial back without prompting you again.

`airlock_await_approval` waits up to ~50 seconds per call, which keeps it under client timeouts.

```yaml
approvals:
  mode: async # default for all agents
agents:
  long-runner:
    approval_mode: async # or per agent
```

In sync mode, Airlock also sends MCP progress notifications every 15s while a call waits, if the
client asked for progress. Clients that reset their timeout on progress then keep waiting.

The [hook endpoint](/guides/hook-endpoint) supports async mode too. It answers `deny` with a
"pending approval, retry once approved" reason, and the retry succeeds after you approve.

## Timeout and recovery

Approval requests time out after `timeout_ms` (default 300000 — 5 minutes). Timed-out requests are denied automatically and logged.

Pending approvals are persisted to SQLite on creation. If Airlock crashes and restarts, pending requests are recoverable.

## Audit log

Every tool call is recorded to SQLite:

| Field         | Description                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | Row id (integer)                                                                                                                        |
| `ts`          | ISO timestamp                                                                                                                           |
| `agent_id`    | Which agent made the call                                                                                                               |
| `tool`        | Namespaced tool name (e.g. `github/create_pr`)                                                                                          |
| `args`        | Serialized (redacted) arguments                                                                                                         |
| `result`      | `received`, `dispatched`, then a terminal state such as `success`, `error`, `denied`, `hitl_approved`, `hitl_denied`, or `hitl_timeout` |
| `error`       | Error message if the call failed                                                                                                        |
| `duration_ms` | Wall-clock execution time                                                                                                               |
| `hitl_code`   | Approval code when the call went through approval, otherwise null                                                                       |
| `request_id`  | Shared by every row written for the same call                                                                                           |

A single call writes several rows with the same `request_id`. A `request_id` with
`received` or `dispatched` but no terminal row is a call that is still in flight.

For sandboxed tools, the resolved sandbox context is included alongside the recorded args.

## Secret redaction

Sensitive fields are automatically redacted in audit logs, pending approvals, and approval previews. Airlock matches field names case-insensitively against configurable substring patterns, and also supports exact top-level argument keys per tool via `redact_tool_fields`:

```yaml
audit:
  retention_days: 90 # set to 0 for permanent retention
  redact_fields:
    - password
    - token
    - secret
    - authorization
    - api_key
  redact_tool_fields:
    uploads/put_file:
      - content
```

Matched fields are replaced with `[REDACTED]` in stored audit arguments, pending approvals, and `airlock/request_approval` plans. Tool aliases inherit their target tool's `redact_tool_fields`.

## Management API

Query and manage approvals programmatically:

- `GET /health` — gateway status, pending count, uptime
- `GET /hitl/pending` — list pending approvals
- `POST /hitl/approve/:id` — approve by canonical approval ID; optional body `{ "grant": { "scope": "tool", "duration_ms": 900000 } }`
- `POST /hitl/deny/:id` — deny by canonical approval ID with optional reason
- `POST /hitl/approvals/decisions` — decide an explicit list: `{ "ids": [...], "decision": "approved" }`
- `POST /hitl/batches/:batch/decision` — decide a notification batch by id or batch code
- `GET /hitl/grants`, `POST /hitl/grants`, `DELETE /hitl/grants/:id` — list, pre-create and revoke grants
- `GET /audit?agent=&tool=&since=&limit=` — query the audit log
- `GET /events` — dashboard approval event stream
- `POST /approve?code=ABC123` — approve by manual-entry approval code
- `POST /deny?code=ABC123` — deny by manual-entry approval code

See [Management API](/reference/management-api) for full details.
