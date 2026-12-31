# Airlock

[![CI](https://github.com/airlock-dev/airlock/actions/workflows/ci.yml/badge.svg)](https://github.com/airlock-dev/airlock/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/airlock-bot)](https://www.npmjs.com/package/airlock-bot)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Let your coding agent run `git diff`, ask before `git push`, and block `sudo`.**

Airlock is a self-hosted [Model Context Protocol](https://modelcontextprotocol.io/) gateway.
Connect an agent to MCP servers, command-line tools, and REST APIs through one endpoint.
Write permissions in YAML, review sensitive calls from your phone or desktop, and see each decision in the audit log.

[Quickstart](https://docs.airlock.bot/quickstart) · [Documentation](https://docs.airlock.bot) · [Releases](https://github.com/airlock-dev/airlock/releases) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Try it locally

With Node.js 22 or newer, run this in an empty directory. The starter uses built-in tools and needs no API keys.

```sh
npx airlock-bot
```

Airlock creates [airlock.yaml](examples/airlock.yaml) and starts the gateway on port 4111 and
[Command Center](http://127.0.0.1:4112) on port 4112. Connect an MCP client to the starter agent over Streamable HTTP.

```text
http://127.0.0.1:4111/agents/claude-code/mcp
```

Ask the agent to run `pwd` **through Airlock**. Look for the call in Command Center’s Activity view.
Then ask it to run `npm --version`. The starter sends that request for approval. Deny it to see
how the agent handles a blocked call.

Prefer a local subprocess? Follow the [Claude Code stdio setup](https://docs.airlock.bot/guides/claude-code)
or the [OpenClaw guide](https://docs.airlock.bot/guides/openclaw).

## How permissions work

```text
Agent ── stdio, HTTP or SSE ──▶ Airlock ──▶ MCP servers, CLIs and APIs
                                  │
                                  ├── Approval requests
                                  └── Audit log
```

Here’s a subset of the starter policy for the built-in command runner.

```yaml
providers:
  exec: builtin

agents:
  claude-code:
    allow:
      - exec/run
    exec:
      allow:
        - git diff
      ask:
        - 'git push *'
      deny:
        - 'sudo *'
```

The agent can reach `exec/run`. Its command policy lets `git diff` run immediately,
holds `git push origin main` for approval, and blocks `sudo whoami`.
Unmatched commands are denied. [Learn how policy rules and profiles interact](https://docs.airlock.bot/concepts/permissions).

Airlock governs calls routed through it. If an agent also has direct shell access or provider
credentials, it can act outside these rules. Remove those paths when you need Airlock to enforce the boundary.

## Review a request

Inspect the agent, tool, and arguments before deciding. Approve once, deny, or grant temporary
access for eligible requests. You can require a second confirmation for high-risk actions.

![Command Center showing a sample bank transfer flagged for a second confirmation](docs/public/images/risk-approvals/review.png)

[Command Center](https://docs.airlock.bot/guides/dashboard) · [Approval channels](https://docs.airlock.bot/reference/hitl-providers) · [Grants and audit history](https://docs.airlock.bot/concepts/approvals-and-audit)

## Connect your tools

| Goal                                          | Start here                                                                                                                                                                                            |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect MCP servers or enable MCP Apps        | [Providers and tools](https://docs.airlock.bot/concepts/providers-and-tools)                                                                                                                          |
| Turn CLI commands into named tools            | [CLI discovery](https://docs.airlock.bot/guides/cli-discovery)                                                                                                                                        |
| Import a REST API from OpenAPI                | [API discovery](https://docs.airlock.bot/guides/api-discovery)                                                                                                                                        |
| Isolate local commands                        | [Sandboxing](https://docs.airlock.bot/concepts/sandboxing) · [Example policies](examples/sandbox-presets.yaml)                                                                                        |
| Move files without embedding bytes in prompts | [Staged uploads](https://docs.airlock.bot/guides/file-uploads)                                                                                                                                        |
| Inspect permissions and troubleshoot calls    | [CLI reference](https://docs.airlock.bot/reference/cli) · [Configuration](https://docs.airlock.bot/reference/config)                                                                                  |
| Run a shared gateway                          | [HTTP agents](https://docs.airlock.bot/guides/http-agents) · [Management API](https://docs.airlock.bot/reference/management-api) · [Docker deployment](https://docs.airlock.bot/guides/docker-deploy) |

For systemd, adjust the user, paths and configuration in [the sample unit](airlock.service)
for your host before installing it.

```sh
sudo cp airlock.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now airlock
```

## Contribute

[Report a bug or propose a feature](https://github.com/airlock-dev/airlock/issues/new/choose).
The [contribution guide](CONTRIBUTING.md) covers local setup, tests, and pull requests.
Thanks to [everyone who contributes](CONTRIBUTORS.md).

For suspected vulnerabilities, [report privately](https://github.com/airlock-dev/airlock/security/advisories/new).
See the [security policy](SECURITY.md) for what to include.

## License

[MIT](LICENSE) © 2026 Airlock
