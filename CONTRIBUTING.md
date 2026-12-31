# Contributing to Airlock

Small fixes, documentation improvements, and regression tests are welcome directly.
For a new provider, public API, or change to permission defaults, [open an issue](https://github.com/airlock-dev/airlock/issues/new/choose)
first. Describe the workflow and what access it needs so we can agree on scope before you build.

**Suspect a vulnerability?** [Report it privately](SECURITY.md). Use synthetic data in public reports,
tests, screenshots, and configuration examples.

## Run the gateway locally

Fork and clone the repository. Use Node.js 24 to match CI. From the repository root, run

```sh
npm ci
npm run build
node dist/index.js config check --config examples/airlock.yaml --strict --no-resolve
```

For a local tool call without credentials, launch the MCP Inspector with the echo test server.

```sh
npx @modelcontextprotocol/inspector npx tsx src/index.ts -- --agent test --config test/test-gateway.yaml
```

Open the URL printed by Inspector, connect, list tools, and try the echo or add tool.

## Make a focused change

1. Create a branch from `main`. Keep unrelated upgrades and refactors in separate pull requests.
2. Add a regression test for a bug. For permission changes, exercise both an allowed call and a
   denied call and verify whether the provider ran.
3. Update the relevant [guide or reference](docs/index.md). For configuration changes, edit
   [the schema source](src/config/schema.ts), run `npm run schema`, and include the generated
   `schema.json`. Document any migration steps.
4. Use [Conventional Commits](https://www.conventionalcommits.org/), for example
   `fix: preserve the original approval decision`. Mark breaking changes with `!`.

## Check your work

```sh
npx vitest run test/integration.test.ts
npx vitest run
npm run typecheck
npm run lint
npm run build
```

Use `npx prettier --check` with the paths you changed. For documentation changes, run
`npm run docs:build`. The [CI workflow](.github/workflows/ci.yml) lists the example configuration checks.
Some integration tests start local HTTP servers or child processes.

## Open a pull request

Link the issue, explain the behavior before and after, and list the checks you ran and any failures.
Call out changes to permissions, approval prompts, data sent upstream, and compatibility.
For visible changes, include screenshots with synthetic data. See [how we credit contributors](CONTRIBUTORS.md).

## Contributor credit

When Release Please updates the release PR, it lists the GitHub authors of community
PRs merged into `main` since the previous gateway release, with links to their PRs.
It also refreshes the community list in [CONTRIBUTORS.md](CONTRIBUTORS.md).
The list excludes the maintainer and bot accounts. Keep acknowledgements for reports,
testing and other contributions outside the generated markers.
