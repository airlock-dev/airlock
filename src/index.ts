#!/usr/bin/env node
import { existsSync } from 'fs';
import { parseArgs } from 'util';
import { loadConfig } from './config/loader.js';
import { ConfigWatcher } from './config/watcher.js';
import { Gateway } from './gateway.js';
import { runStdioMode } from './stdio-mode.js';
import { runDiscover } from './discover/cli.js';
import { runConfigureAgent } from './configure-agent/cli.js';
import { runCommandCenter, runConfigureWeb, runDashboard } from './configure-web/cli.js';
import { runConfigureCli } from './configure-cli/cli.js';
import { runIntrospection } from './introspect/cli.js';
import { runSetupOpenclaw } from './setup-openclaw/cli.js';
import { runInit, ensureStarterConfig, shouldAutoCreateStarterConfig } from './init/cli.js';
import { runOAuthCli } from './pool/oauth-cli.js';
import { logger } from './util/logger.js';
import { SHUTDOWN_FORCE_EXIT_MS } from './pool/oauth-refresh.js';

// Handle subcommands before parseArgs
const subcommand = process.argv[2];
if (subcommand === 'init') {
  try {
    runInit(process.argv.slice(3));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else if (subcommand === 'discover') {
  runDiscover(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === 'configure-agent') {
  runConfigureAgent(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === 'configure-web') {
  runConfigureWeb(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === 'run') {
  runCommandCenter(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === 'dashboard') {
  runDashboard(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === 'gateway') {
  runGateway(process.argv.slice(3), { runtimeOnly: true, allowAutoInit: false });
} else if (subcommand === 'serve') {
  runGateway(process.argv.slice(3), { allowAutoInit: false });
} else if (subcommand === 'configure-cli') {
  runConfigureCli(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === 'oauth') {
  runOAuthCli(process.argv.slice(3)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else if (subcommand === 'setup' && process.argv[3] === 'openclaw') {
  try {
    runSetupOpenclaw(process.argv.slice(4));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
} else if (
  subcommand === 'config' ||
  subcommand === 'explain' ||
  subcommand === 'who-can' ||
  subcommand === 'tools' ||
  subcommand === 'lint'
) {
  runIntrospection(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
} else {
  runGateway(process.argv.slice(2), { allowAutoInit: true });
}

function runGateway(
  argv: string[],
  options: { runtimeOnly?: boolean; allowAutoInit?: boolean } = {}
): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', short: 'c' },
      agent: { type: 'string', short: 'a' },
      compact: { type: 'boolean', default: false },
      full: { type: 'boolean', default: false },
      pretty: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(`
airlock — permissions-aware MCP gateway

Usage:
  airlock [options]
  airlock init [path] [options]
  airlock gateway [options]
  airlock dashboard [options]
  airlock serve [options]
  airlock discover <cli|api> [options]
  airlock run [options]
  airlock configure-cli <tool> [options]
  airlock configure-agent [options]
  airlock configure-web [options]
  airlock setup openclaw
  airlock config check [options]
  airlock explain <agent> [options]
  airlock who-can <tool-or-glob> [options]
  airlock tools [options]
  airlock lint [options]
  airlock oauth <status|history|restore> [...]

Options:
  -c, --config <path>    Config file path (default: ./airlock.yaml)
  -a, --agent <name>     Run in stdio mode for the given agent
      --compact          Use compact MCP tool catalog mode in stdio mode (with --agent)
      --full             Force full MCP tool catalog mode in stdio mode (with --agent)
      --pretty           Human-friendly colored log output
  -h, --help             Show this help message

Subcommands:
  init                   Create a minimal, no-secret starter airlock.yaml
  run                    Browser command center for provider health and permissions
  gateway                MCP/runtime gateway only; disables in-process dashboard provider
  dashboard              Standalone admin dashboard for a remote gateway
  serve                  Combined gateway mode (same behavior as airlock [options])
  discover cli <tool>    Auto-discover CLI commands from --help or Fig specs
  discover api <spec>    Auto-discover API endpoints from an OpenAPI spec
  configure-cli <tool>   Interactive TUI to select and configure CLI commands
  configure-agent        Interactive TUI to build allow/ask/deny lists
  configure-web          Browser UI to edit profiles, agents, and permissions
  setup openclaw         Install the airlock-bridge plugin into OpenClaw
  config check           Validate a local config without starting listeners
  explain                Explain an agent's effective permissions
  who-can                Reverse-lookup which agents can use a tool
  tools                  Enumerate live provider tools
  lint                   Static config hygiene warnings
  oauth                  Inspect OAuth grants; list/restore grant backups (no secrets printed)

Examples:
  # Start full gateway server
  airlock --config /etc/airlock/gateway.yaml

  # Start runtime-only gateway for split deployments
  airlock gateway --config /etc/airlock/gateway.yaml

  # Start standalone admin dashboard for split deployments
  airlock dashboard --config /etc/airlock/gateway.yaml --gateway-url http://gateway:4113

  # Connect as a specific agent via stdio (for Claude Code, Cursor, etc.)
  airlock --agent helena

  # Install the OpenClaw bridge plugin (one command)
  airlock setup openclaw

  # Open the local Airlock command center
  airlock run --config ./airlock.yaml

  # Validate local config for CI or pre-reload checks
  airlock config check --config ./airlock.yaml --strict

  # Explain one agent's effective permissions
  airlock explain helena --config ./airlock.yaml

  # Discover CLI tool commands
  airlock discover cli git --output git-commands.yaml

  # Discover API endpoints
  airlock discover api ./petstore.json --output petstore-api.yaml

  # Interactively configure agent permissions
  airlock configure-agent --config ./airlock.yaml --agent my-agent

  # Configure profiles and agents in a local web UI
  airlock configure-web --config ./airlock.yaml
`);
    process.exit(0);
  }

  async function main(): Promise<void> {
    if (values.compact && values.full) {
      throw new Error('Cannot specify both --compact and --full.');
    }
    if ((values.compact || values.full) && !values.agent) {
      throw new Error(
        '--compact and --full are only supported in stdio mode (--agent <name>). For HTTP/SSE agents, connect to /agents/<name>/mcp/compact or set tool_catalog.mode in config.'
      );
    }

    const explicitConfig = values.config !== undefined;
    const configPath = values.config ?? './airlock.yaml';
    if (
      shouldAutoCreateStarterConfig({
        allowAutoInit: Boolean(options.allowAutoInit),
        explicitConfig,
        agent: values.agent,
        runtimeOnly: options.runtimeOnly,
        configExists: existsSync(configPath),
      })
    ) {
      ensureStarterConfig(configPath);
      logger.info({ path: configPath }, 'Created starter config (no secrets required)');
    }
    const config = loadConfig(configPath);

    if (values.agent) {
      const toolCatalogMode = values.compact ? 'compact' : values.full ? 'full' : undefined;
      await runStdioMode(config, values.agent, configPath, { toolCatalogMode }).catch((err) => {
        logger.error({ err }, 'Fatal error in stdio mode');
        process.exit(1);
      });
      return;
    }

    // Full gateway mode
    const gateway = new Gateway(config, configPath, { runtimeOnly: options.runtimeOnly });

    const watcher = new ConfigWatcher(configPath);
    watcher.on('reload', (newConfig) => {
      gateway.reload(newConfig).catch((err) => {
        logger.error({ err }, 'Failed to apply reloaded config');
      });
    });
    watcher.start();

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, 'Shutdown signal received');
      // Immediately prevent MCP clients from reconnecting — SIGINT
      // propagates to children, killing them before pool.stop() runs.
      gateway.disableReconnect();
      // The MCP SDK's StdioClientTransport.close() escalates:
      //   stdin.end → 2s wait → SIGTERM → 2s wait → SIGKILL
      // Give it enough time before forcing exit, otherwise
      // process.exit() orphans children mid-cleanup. OAuth needs longer still: an
      // in-flight token exchange (up to the 15 s request timeout) must be committed before exit,
      // so the deadline is SHUTDOWN_FORCE_EXIT_MS (the container stop grace period must exceed it).
      const forceExit = setTimeout(() => {
        logger.warn('Graceful shutdown timed out, forcing exit');
        gateway.forceKill();
        process.exit(1);
      }, SHUTDOWN_FORCE_EXIT_MS);
      forceExit.unref();
      try {
        watcher.stop();
        await gateway.stop();
      } catch (err) {
        logger.error({ err }, 'Error during shutdown');
      }
      process.exit(0);
    };

    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('unhandledRejection', (err) => {
      logger.error({ err }, 'Unhandled promise rejection');
    });

    await gateway.start();
  }

  main().catch((err) => {
    logger.error({ err }, 'Fatal error');
    process.exit(1);
  });
}
