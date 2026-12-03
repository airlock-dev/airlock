import {
  HISTORY_DIR,
  ORPHAN_DIR,
  REVISION_DIR,
  isValidProviderId,
  oauthStoreDir,
} from '../pool/oauth-store.js';
import { readdirSync, readFileSync } from 'fs';
import { isIP } from 'net';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import { hasAgentCredential } from '../security/request.js';
import {
  GatewayConfig,
  getBuiltinProviders,
  getMcpConfigs,
  withEnvVarResolution,
} from './schema.js';
import { applyProfiles } from './profiles.js';
import { hasConflictingBearerAuth, resolveProviderBearerFile } from './provider-credentials.js';
import { matches } from '../allowlist/pattern.js';
import {
  AIRLOCK_APPROVAL_TOOLS,
  AIRLOCK_COMPACT_TOOLS,
  AIRLOCK_NON_ASK_TOOLS,
  AIRLOCK_UPLOAD_TOOLS,
} from '../airlock/tools.js';
import { childLogger } from '../util/logger.js';
import type { z } from 'zod';

const log = childLogger('config');

export type Config = z.infer<typeof GatewayConfig>;

export interface ConfigDiagnostic {
  level: 'error' | 'warn' | 'info';
  code?: 'unknown-profile-ref' | 'unknown-arg-dimension-ref' | 'unknown-value-set-ref';
  agent?: string;
  message: string;
  suggestion?: string;
}

export interface LoadConfigOptions {
  strict?: boolean;
  resolveEnv?: boolean;
}

export interface LoadConfigResult {
  config?: Config;
  rawConfig?: Config;
  diagnostics: ConfigDiagnostic[];
}

export function loadConfigDetailed(
  path: string,
  options: LoadConfigOptions = {}
): LoadConfigResult {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch (err) {
    return {
      diagnostics: [
        {
          level: 'error',
          message: `Could not read config at ${path}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (err) {
    return {
      diagnostics: [
        {
          level: 'error',
          message: `Invalid YAML at ${path}: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  const diagnostics = findUnknownKeyDiagnostics(parsed);
  const resolveEnv = options.resolveEnv ?? true;
  let result: ReturnType<typeof GatewayConfig.safeParse>;
  try {
    result = withEnvVarResolution(resolveEnv, () => GatewayConfig.safeParse(parsed));
  } catch (err) {
    diagnostics.push({
      level: 'error',
      message: `Invalid config at ${path}:\n${err instanceof Error ? err.message : String(err)}`,
      suggestion: resolveEnv
        ? 'Set the referenced environment variable, or run config check with --no-resolve for structural validation without secrets.'
        : undefined,
    });
    return { diagnostics: dedupeDiagnostics(diagnostics) };
  }
  if (!result.success) {
    diagnostics.push({
      level: 'error',
      message: `Invalid config at ${path}:\n${result.error.toString()}`,
    });
    return { diagnostics: dedupeDiagnostics(diagnostics) };
  }

  const rawConfig = structuredClone(result.data);

  diagnostics.push(...validateConfig(result.data));
  diagnostics.push(...validateRawArgDimensionUsage(result.data));
  diagnostics.push(...validateRawExactToolKeys(result.data));
  diagnostics.push(...validateYamlScalarFootguns(result.data));

  if (!diagnostics.some((diagnostic) => diagnostic.level === 'error')) {
    try {
      applyProfiles(result.data);
    } catch (err) {
      diagnostics.push({
        level: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (!diagnostics.some((diagnostic) => diagnostic.level === 'error')) {
    diagnostics.push(...validateConfig(result.data));
    diagnostics.push(...validateEffectiveArgRestrictions(rawConfig, result.data));
  }

  if (resolveEnv && !diagnostics.some((diagnostic) => diagnostic.level === 'error')) {
    resolveProviderBearerFiles(result.data, diagnostics);
  }

  return {
    config: result.data,
    rawConfig,
    diagnostics: dedupeDiagnostics(diagnostics),
  };
}

function resolveProviderBearerFiles(config: Config, diagnostics: ConfigDiagnostic[]): void {
  for (const [id, provider] of Object.entries(getMcpConfigs(config.providers))) {
    try {
      config.providers[id] = resolveProviderBearerFile(provider);
    } catch (error) {
      diagnostics.push({
        level: 'error',
        message: `Provider "${id}": ${error instanceof Error ? error.message : 'Invalid bearer token file.'}`,
      });
    }
  }
}

export function loadConfig(path: string, options: LoadConfigOptions = {}): Config {
  const result = loadConfigDetailed(path, options);
  for (const d of result.diagnostics) {
    const ctx = d.agent ? { agent: d.agent } : {};
    const msg = d.suggestion ? `${d.message}\n  → ${d.suggestion}` : d.message;
    if (d.level === 'error') {
      log.error(ctx, msg);
    } else if (d.level === 'warn') {
      log.warn(ctx, msg);
    } else {
      log.info(ctx, msg);
    }
  }
  const errors = result.diagnostics.filter((d) => d.level === 'error');
  if (errors.length > 0) {
    throw new Error(
      `Config validation failed with ${errors.length} error(s):\n` +
        errors.map((e) => `  - ${e.agent ? `[${e.agent}] ` : ''}${e.message}`).join('\n')
    );
  }
  if (!result.config) {
    throw new Error(`Config validation failed without a parsed config.`);
  }
  return result.config;
}

export function validateConfig(config: Config): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  const providerNames = new Set(Object.keys(config.providers));
  const knownToolNamespaces = new Set([
    ...Object.keys(config.providers),
    ...Object.keys(config.clis),
    ...Object.keys(config.apis),
  ]);
  const mcpConfigs = getMcpConfigs(config.providers);
  const mcpProviderNames = new Set(Object.keys(mcpConfigs));
  const sseProviderNames = new Set(
    Object.entries(mcpConfigs)
      .filter(([, cfg]) => cfg.type === 'sse')
      .map(([id]) => id)
  );
  const legacyHttpProviderNames = new Set(
    Object.entries(mcpConfigs)
      .filter(([, cfg]) => cfg.type === 'http' && cfg.protocol_mode === 'legacy')
      .map(([id]) => id)
  );
  const builtins = getBuiltinProviders(config.providers);

  const validateEventRules = (
    events: Config['agents'][string]['events'],
    scopeLabel: string,
    agent?: string
  ) => {
    if (!events) return;
    const eventPatterns = [...events.allow, ...events.ask, ...events.deny];
    const eventNamespaces = new Set<string>();
    for (const pattern of eventPatterns) {
      if (!pattern.includes('/') && !pattern.includes('*')) {
        diagnostics.push({
          level: 'warn',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel} event pattern "${pattern}" has no "/" namespace separator and will never match namespaced "provider/event" names.`,
          suggestion: `Use a namespaced pattern such as "${pattern}/*" or "${pattern}/event.name".`,
        });
        continue;
      }
      const ns = pattern.split('/')[0];
      if (ns && !ns.includes('*')) eventNamespaces.add(ns);
    }
    for (const ns of eventNamespaces) {
      if (!mcpProviderNames.has(ns)) {
        diagnostics.push({
          level: 'error',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel} event pattern references unknown or non-MCP provider "${ns}".`,
          suggestion: `Add "${ns}" as an enabled MCP provider in your providers block, or check for typos.`,
        });
      } else if (sseProviderNames.has(ns)) {
        diagnostics.push({
          level: 'warn',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel} event pattern references legacy SSE provider "${ns}", which does not support MCP Events (SEP-3415).`,
          suggestion: `Use a Streamable HTTP ("type: http") or stdio MCP provider for events.`,
        });
      } else if (legacyHttpProviderNames.has(ns)) {
        diagnostics.push({
          level: 'warn',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel} event pattern references HTTP provider "${ns}" with protocol_mode: legacy, which skips MCP 2026-07-28 discovery required for MCP Events (SEP-3415).`,
          suggestion: `Set protocol_mode: auto on "${ns}" (or omit protocol_mode) to enable MCP Events.`,
        });
      }
    }
    for (const eventKey of Object.keys(events.arg_policy ?? {})) {
      if (eventKey.includes('*')) {
        diagnostics.push({
          level: 'warn',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel}.events.arg_policy key "${eventKey}" contains a wildcard, which will never match.`,
          suggestion: 'Use exact namespaced event names (e.g. "pagerduty/incident.created").',
        });
        continue;
      }
      if (!eventKey.includes('/')) {
        diagnostics.push({
          level: 'warn',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel}.events.arg_policy key "${eventKey}" has no "/" namespace separator and will never match.`,
          suggestion: 'Use exact namespaced event names (e.g. "pagerduty/incident.created").',
        });
        continue;
      }
      const ns = eventKey.split('/')[0];
      if (ns && !mcpProviderNames.has(ns)) {
        diagnostics.push({
          level: 'error',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel}.events.arg_policy references unknown or non-MCP provider "${ns}" in "${eventKey}".`,
          suggestion: `Add "${ns}" as an enabled MCP provider in your providers block, or check for typos.`,
        });
      } else if (ns && sseProviderNames.has(ns)) {
        diagnostics.push({
          level: 'warn',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel}.events.arg_policy references legacy SSE provider "${ns}" in "${eventKey}", which does not support MCP Events.`,
          suggestion: `Use a Streamable HTTP ("type: http") or stdio MCP provider for events.`,
        });
      } else if (ns && legacyHttpProviderNames.has(ns)) {
        diagnostics.push({
          level: 'warn',
          ...(agent ? { agent } : {}),
          message: `${scopeLabel}.events.arg_policy references HTTP provider "${ns}" with protocol_mode: legacy in "${eventKey}", which does not negotiate MCP Events.`,
          suggestion: `Set protocol_mode: auto on "${ns}" (or omit protocol_mode) to enable MCP Events.`,
        });
      }
    }
  };

  const profileNames = new Set(Object.keys(config.profiles));
  const sandboxPresetNames = new Set(Object.keys(config.sandbox_presets ?? {}));

  const serverHost = config.server.host;
  const isLoopback = isLoopbackHost(serverHost);
  const managementApiEnabled = config.server.management_api.enabled;
  const managementApiSecret = config.server.management_api.api_secret;
  const agentsWithoutTokens = Object.entries(config.agents)
    .filter(([, agent]) => !hasAgentCredential(agent))
    .map(([agentId]) => agentId);
  const requireAgentTokens =
    config.server.require_agent_tokens || !isLoopback || managementApiEnabled;

  for (const [agentId, agent] of Object.entries(config.agents)) {
    if (agent.token && agent.token_sha256) {
      diagnostics.push({
        level: 'error',
        agent: agentId,
        message: 'Agent sets both token and token_sha256.',
        suggestion: 'Remove one: use token_sha256 to store only the hash of the bearer token.',
      });
    }
  }

  if (config.server.expose_management_api !== undefined) {
    diagnostics.push({
      level: 'warn',
      message: 'server.expose_management_api is deprecated.',
      suggestion: 'Use server.management_api.enabled instead.',
    });
  }

  if (config.server.expose_hook_api !== undefined) {
    diagnostics.push({
      level: 'warn',
      message: 'server.expose_hook_api is deprecated.',
      suggestion: 'Use server.management_api.expose_hook_api instead.',
    });
  }

  if (!isLoopback && !config.server.auth_required) {
    diagnostics.push({
      level: 'error',
      message: 'server.auth_required must be true when server.host is not loopback.',
      suggestion:
        'Set server.auth_required: true, configure server.api_secret or per-agent tokens, and put Airlock behind TLS.',
    });
  }

  if (requireAgentTokens && agentsWithoutTokens.length > 0) {
    diagnostics.push({
      level: 'error',
      message: 'Per-agent tokens are required, but some agents have no token.',
      suggestion: `Add token to agents: ${agentsWithoutTokens.join(', ')}. Per-agent tokens are required for non-loopback data-plane binds, explicit server.require_agent_tokens, and split management API mode.`,
    });
  }

  if (config.server.auth_required) {
    if (!config.server.api_secret && agentsWithoutTokens.length > 0) {
      diagnostics.push({
        level: 'error',
        message:
          'server.auth_required is true, but server.api_secret is unset and some agents have no token.',
        suggestion: `Set server.api_secret or add token to agents: ${agentsWithoutTokens.join(', ')}.`,
      });
    }

    if (!managementApiSecret && !config.server.api_secret && managementApiEnabled) {
      diagnostics.push({
        level: 'error',
        message:
          'server.auth_required is true, but the control-plane management API is enabled without a credential.',
        suggestion:
          'Set server.management_api.api_secret, set server.api_secret as a temporary fallback, or disable server.management_api.enabled.',
      });
    }
  }

  if (managementApiEnabled && !managementApiSecret && !config.server.api_secret) {
    diagnostics.push({
      level: 'error',
      message:
        'server.management_api.enabled requires server.management_api.api_secret or server.api_secret.',
      suggestion:
        'Set server.management_api.api_secret so control-plane requests require bearer-token auth.',
    });
  }

  if (managementApiEnabled && !managementApiSecret && config.server.api_secret) {
    diagnostics.push({
      level: 'warn',
      message:
        'management_api is using server.api_secret; set server.management_api.api_secret to separate the control-plane secret from the data-plane fallback.',
      suggestion:
        'Generate a fresh management secret, set server.management_api.api_secret, and update management clients to use it.',
    });
  }

  if (
    managementApiEnabled &&
    managementApiSecret &&
    config.server.api_secret &&
    managementApiSecret === config.server.api_secret
  ) {
    diagnostics.push({
      level: 'warn',
      message:
        'server.management_api.api_secret matches server.api_secret; rotate one secret to separate the control-plane credential from the data-plane fallback.',
      suggestion:
        'Use different resolved values for server.management_api.api_secret and server.api_secret.',
    });
  }

  if (
    managementApiEnabled &&
    !isLoopbackHost(config.server.management_api.host) &&
    !config.server.management_api.insecure_remote_bind
  ) {
    diagnostics.push({
      level: 'error',
      message: 'server.management_api.host is non-loopback while insecure_remote_bind is false.',
      suggestion:
        'Keep server.management_api.host on 127.0.0.1/::1, or explicitly set server.management_api.insecure_remote_bind: true and restrict the control-plane port with network ACLs.',
    });
  }

  if (managementApiEnabled && config.server.management_api.port === config.server.port) {
    diagnostics.push({
      level: 'error',
      message: 'Control-plane and data-plane must not share a socket.',
      suggestion:
        'Set server.management_api.port to a different port than server.port so admin/audit/approval routes cannot co-host with agent MCP routes.',
    });
  }

  const approvalProviders = Array.isArray(config.approvals.provider)
    ? config.approvals.provider
    : [config.approvals.provider];
  for (const ap of approvalProviders) {
    if (ap.type === 'dashboard' && !isLoopbackHost(ap.host) && !ap.insecure_remote_bind) {
      diagnostics.push({
        level: 'error',
        message:
          'approvals.provider (dashboard) host is non-loopback while insecure_remote_bind is false.',
        suggestion:
          'Keep dashboard host on 127.0.0.1/::1, or explicitly set insecure_remote_bind: true only behind an authenticated reverse proxy or private network.',
      });
    }
  }

  // A provider carries ONE identity. `oauth: true` is a user's (authorization code, browser flow);
  // `client_credentials` is the application's (no user at all). Declaring both is not a merge — it
  // is an unanswerable question about whose name an agent's writes land under, so reject it here
  // rather than let whichever code path runs first decide silently.
  const oauthIdsFolded = new Map<string, string>();
  // Names a rename suggestion must avoid: every configured provider id and every name already
  // present in the OAuth store (case-insensitively).
  const takenIds = new Set(Object.keys(config.providers).map((id) => id.toLowerCase()));
  for (const name of oauthStoreNames()) takenIds.add(name.toLowerCase());
  for (const [providerId, provider] of Object.entries(config.providers)) {
    if (provider === 'builtin' || provider.type !== 'http') continue;
    if (hasConflictingBearerAuth(provider)) {
      diagnostics.push({
        level: 'error',
        message: `Provider "${providerId}" sets bearer_token_file with another Authorization source.`,
        suggestion:
          'Use one source: bearer_token_file, an Authorization header, OAuth or client_credentials.',
      });
    }
    if ((provider.oauth || provider.client_credentials) && !isValidProviderId(providerId)) {
      const modeLabel = provider.oauth ? 'oauth: true' : 'client_credentials';
      diagnostics.push({
        level: 'error',
        message: `Provider "${providerId}" uses ${modeLabel} but its id cannot be used for OAuth grant storage.`,
        suggestion: `OAuth provider ids are used verbatim as file names (letters, digits, ".", "_", "-"; not starting with "."). Rename it, e.g. to "${suggestOAuthId(providerId, takenIds)}"; to keep its stored grant, stop Airlock first and rename ~/.airlock/oauth/${providerId}.json (and .grants/, .history/, .successors/ entries of that name, if any) to the new id (see "Rename an OAuth provider" in docs/reference/cli.md).`,
      });
    }
    if (provider.oauth) {
      const folded = providerId.toLowerCase();
      const other = oauthIdsFolded.get(folded);
      if (other !== undefined) {
        diagnostics.push({
          level: 'error',
          message: `OAuth providers "${other}" and "${providerId}" differ only in letter case.`,
          suggestion: `Their grant files would collide on case-insensitive filesystems. Rename one (e.g. "${providerId}" → "${suggestOAuthId(providerId, takenIds)}"); to keep its stored grant, stop Airlock and rename its files as described under "Rename an OAuth provider" in docs/reference/cli.md.`,
        });
      } else {
        oauthIdsFolded.set(folded, providerId);
      }
    }
    if (provider.oauth_max_refresh_interval_ms !== undefined && !provider.oauth) {
      diagnostics.push({
        level: 'warn',
        message: `Provider "${providerId}" sets oauth_max_refresh_interval_ms without oauth: true.`,
        suggestion:
          'oauth_max_refresh_interval_ms only applies to Airlock-held OAuth grants (oauth: true); remove it or enable oauth.',
      });
    }
    if (provider.oauth_callback_mode === 'gateway') {
      diagnostics.push(...gatewayOAuthCallbackDiagnostics(providerId, provider));
    }
    if (provider.oauth && provider.client_credentials) {
      diagnostics.push({
        level: 'error',
        message: `Provider "${providerId}" sets both oauth: true and client_credentials.`,
        suggestion:
          'Pick one identity: oauth: true authenticates as a USER (browser flow), client_credentials authenticates as the APP. To have both, declare two providers.',
      });
    }
  }

  if (config.default_profile && !profileNames.has(config.default_profile)) {
    diagnostics.push({
      level: 'error',
      code: 'unknown-profile-ref',
      message: `default_profile references unknown profile "${config.default_profile}".`,
      suggestion: `Add "${config.default_profile}" to your profiles block, or check for typos.`,
    });
  }

  for (const [agentId, agent] of Object.entries(config.agents)) {
    // Check for unknown profile references
    for (const ref of agent.extends) {
      if (!profileNames.has(ref)) {
        diagnostics.push({
          level: 'error',
          code: 'unknown-profile-ref',
          agent: agentId,
          message: `extends references unknown profile "${ref}".`,
          suggestion: `Add "${ref}" to your profiles block, or check for typos.`,
        });
      }
    }

    diagnostics.push(
      ...validateArgScopeRefs(config, agent.arg_scope, `agents.${agentId}.arg_scope`, agentId)
    );
    diagnostics.push(
      ...validateArgPolicyRefs(config, agent.arg_policy, `agents.${agentId}.arg_policy`, agentId)
    );
    diagnostics.push(
      ...validateArgPolicyRefs(
        config,
        agent.events?.arg_policy,
        `agents.${agentId}.events.arg_policy`,
        agentId
      )
    );

    for (const presetName of agent.sandbox.presets) {
      if (!sandboxPresetNames.has(presetName)) {
        diagnostics.push({
          level: 'error',
          agent: agentId,
          message: `sandbox.presets references unknown sandbox preset "${presetName}".`,
          suggestion: `Add "${presetName}" to the top-level sandbox_presets block, or check for typos.`,
        });
      }
    }

    for (const [toolName, override] of Object.entries(agent.tool_overrides)) {
      diagnostics.push(
        ...validateArgPolicyRefs(
          config,
          override.args ? { [toolName]: override.args } : undefined,
          `agents.${agentId}.tool_overrides.${toolName}.args`,
          agentId
        )
      );
      for (const presetName of override.sandbox_presets ?? []) {
        if (!sandboxPresetNames.has(presetName)) {
          diagnostics.push({
            level: 'error',
            agent: agentId,
            message: `tool_overrides.${toolName}.sandbox_presets references unknown sandbox preset "${presetName}".`,
            suggestion: `Add "${presetName}" to the top-level sandbox_presets block, or check for typos.`,
          });
        }
      }
    }

    // Collect all referenced tool namespaces from allow/ask/deny
    const allPatterns = [...agent.allow, ...agent.ask, ...agent.deny];
    const referencedNamespaces = new Set<string>();
    const toolOverrideNamespaces = new Set(
      Object.keys(agent.tool_overrides)
        .map((toolName) => toolName.split('/')[0])
        .filter((namespace): namespace is string => !!namespace)
    );

    for (const pattern of allPatterns) {
      // Without an `airlock` provider entry the gateway still serves the approval tools, compact
      // meta-tools (when compact mode is active), and upload tools (when uploads.enabled is true),
      // so a pattern naming one of them refers to something real.
      if (
        !providerNames.has('airlock') &&
        pattern.startsWith('airlock/') &&
        (AIRLOCK_APPROVAL_TOOLS.some((tool) => matches(pattern, tool)) ||
          AIRLOCK_COMPACT_TOOLS.some((tool) => matches(pattern, tool)) ||
          (config.uploads?.enabled && AIRLOCK_UPLOAD_TOOLS.some((tool) => matches(pattern, tool))))
      ) {
        continue;
      }
      const ns = pattern.split('/')[0];
      if (ns) referencedNamespaces.add(ns);
    }

    if (!config.uploads?.enabled) {
      const explicitUploadPattern = [...agent.allow, ...agent.ask].find(
        (pattern) =>
          pattern.startsWith('airlock/') &&
          !pattern.includes('*') &&
          AIRLOCK_UPLOAD_TOOLS.some((tool) => matches(pattern, tool))
      );
      if (explicitUploadPattern) {
        diagnostics.push({
          level: 'warn',
          agent: agentId,
          message: `"${explicitUploadPattern}" is granted while uploads.enabled is false.`,
          suggestion: 'Set uploads.enabled: true in your config to enable staged file uploads.',
        });
      }
    }

    // Check for unknown providers
    for (const ns of referencedNamespaces) {
      if (!knownToolNamespaces.has(ns) && !toolOverrideNamespaces.has(ns)) {
        diagnostics.push({
          level: 'error',
          agent: agentId,
          message: `Pattern references unknown provider "${ns}".`,
          suggestion: `Add "${ns}" to your providers block, or check for typos.`,
        });
      }
    }

    // Validate event patterns separately: events are only served by MCP providers (never
    // tool_overrides or builtin approval tools), and events.arg_policy matches exact event names.
    validateEventRules(agent.events, `agents.${agentId}`, agentId);

    // The engine lets the most specific matching pattern win and breaks ties deny-first, so a
    // narrower allow/ask legitimately carves an exception out of a broader deny (and vice versa).
    // The only pattern a deny makes unreachable is the identical one listed in allow or ask.
    const denied = new Set(agent.deny);
    for (const allowPattern of agent.allow) {
      if (!denied.has(allowPattern)) continue;
      diagnostics.push({
        level: 'warn',
        agent: agentId,
        message: `"${allowPattern}" is listed in both allow and deny; the deny entry wins the tie, so the allow entry has no effect.`,
        suggestion: `Remove "${allowPattern}" from allow or from deny.`,
      });
    }

    for (const askPattern of agent.ask) {
      const forbiddenAirlockTool = AIRLOCK_NON_ASK_TOOLS.find((tool) => matches(askPattern, tool));
      if (forbiddenAirlockTool) {
        diagnostics.push({
          level: 'error',
          agent: agentId,
          message: `"${askPattern}" puts ${forbiddenAirlockTool} behind ask, which is not allowed.`,
          suggestion:
            'Move Airlock control and compact-catalog tools to allow or deny. They cannot require approval without creating recursive approval.',
        });
      }

      if (denied.has(askPattern)) {
        diagnostics.push({
          level: 'warn',
          agent: agentId,
          message: `"${askPattern}" is listed in both ask and deny; the deny entry wins the tie, so approval will never be requested.`,
          suggestion: `Remove "${askPattern}" from ask or from deny.`,
        });
      }
    }

    // Check exec command routing without exec provider
    const hasExecPatterns = agent.exec.allow.length > 0 || agent.exec.ask.length > 0;
    if (hasExecPatterns && !builtins.has('exec')) {
      diagnostics.push({
        level: 'warn',
        agent: agentId,
        message: 'exec command patterns defined but "exec" is not declared as a provider.',
        suggestion: 'Add exec: builtin to your providers block.',
      });
    }

    // Check exec deny-all with other exec patterns
    const hasCatchAllDeny = agent.exec.deny.some((p) => p === '*');
    if (hasCatchAllDeny && (agent.exec.allow.length > 0 || agent.exec.ask.length > 0)) {
      diagnostics.push({
        level: 'warn',
        agent: agentId,
        message: 'exec.deny contains "*" which overrides all exec.allow and exec.ask patterns.',
        suggestion: 'Remove deny: ["*"] and rely on fail-closed behavior instead.',
      });
    }

    // Check empty agent
    const hasEvents = (agent.events?.allow.length ?? 0) > 0 || (agent.events?.ask.length ?? 0) > 0;
    if (
      agent.extends.length === 0 &&
      agent.allow.length === 0 &&
      agent.ask.length === 0 &&
      !hasEvents
    ) {
      diagnostics.push({
        level: 'info',
        agent: agentId,
        message: 'Agent has no allow or ask rules — all tools will be denied.',
      });
    }

    // Check http domain_allowlist without http provider
    if (agent.http.domain_allowlist.length > 0 && !builtins.has('http')) {
      diagnostics.push({
        level: 'warn',
        agent: agentId,
        message: 'http.domain_allowlist configured but "http" is not declared as a provider.',
        suggestion: 'Add http: builtin to your providers block.',
      });
    }

    if (
      config.uploads?.enabled &&
      agent.uploads?.max_file_bytes !== undefined &&
      agent.uploads.max_file_bytes > config.uploads.max_total_bytes
    ) {
      diagnostics.push({
        level: 'warn',
        agent: agentId,
        message: `uploads.max_file_bytes (${agent.uploads.max_file_bytes}) exceeds uploads.max_total_bytes (${config.uploads.max_total_bytes}); effective limit will be capped at uploads.max_total_bytes.`,
        suggestion:
          'Raise uploads.max_total_bytes so it is at least as large as the largest per-agent max_file_bytes.',
      });
    }
  }

  for (const [profileId, profile] of Object.entries(config.profiles)) {
    for (const ref of profile.extends) {
      if (!profileNames.has(ref)) {
        diagnostics.push({
          level: 'error',
          code: 'unknown-profile-ref',
          message: `Profile "${profileId}" extends unknown profile "${ref}".`,
          suggestion: `Add "${ref}" to your profiles block, or check for typos.`,
        });
      }
    }
    diagnostics.push(
      ...validateArgScopeRefs(config, profile.arg_scope, `profiles.${profileId}.arg_scope`)
    );
    diagnostics.push(
      ...validateArgPolicyRefs(config, profile.arg_policy, `profiles.${profileId}.arg_policy`)
    );
    diagnostics.push(
      ...validateArgPolicyRefs(
        config,
        profile.events?.arg_policy,
        `profiles.${profileId}.events.arg_policy`
      )
    );
    validateEventRules(profile.events, `profiles.${profileId}`);
    for (const [toolName, override] of Object.entries(profile.tool_overrides)) {
      diagnostics.push(
        ...validateArgPolicyRefs(
          config,
          override.args ? { [toolName]: override.args } : undefined,
          `profiles.${profileId}.tool_overrides.${toolName}.args`
        )
      );
      for (const presetName of override.sandbox_presets ?? []) {
        if (!sandboxPresetNames.has(presetName)) {
          diagnostics.push({
            level: 'error',
            message: `profiles.${profileId}.tool_overrides.${toolName}.sandbox_presets references unknown sandbox preset "${presetName}".`,
            suggestion: `Add "${presetName}" to the top-level sandbox_presets block, or check for typos.`,
          });
        }
      }
    }
  }

  // Validate CLI configs
  for (const [cliId, cli] of Object.entries(config.clis)) {
    for (const [cmdName, cmd] of Object.entries(cli.commands)) {
      const templateParams = new Set<string>();
      cmd.exec.replace(/\{(\w+)\}/g, (_, name: string) => {
        templateParams.add(name);
        return '';
      });

      for (const [paramName, param] of Object.entries(cmd.params)) {
        const inTemplate = templateParams.has(paramName);
        const hasFlag = !!param.flag;
        const isPositional = param.positional;

        if (!inTemplate && !hasFlag && !isPositional) {
          diagnostics.push({
            level: 'warn',
            message: `clis.${cliId}.commands.${cmdName}: param "${paramName}" has no flag, is not positional, and is not referenced in exec template — it will be ignored at runtime.`,
            suggestion: `Add a "flag" (e.g. "--${paramName}"), set "positional: true", or reference it as {${paramName}} in the exec string.`,
          });
        }
      }
    }
  }

  return diagnostics;
}

function validateArgScopeRefs(
  config: Config,
  argScope: Record<string, string[]> | undefined,
  location: string,
  agent?: string
): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  if (!argScope) return diagnostics;

  const providerNames = new Set(Object.keys(config.providers));
  for (const [dimensionName, valueSetNames] of Object.entries(argScope)) {
    const dimension = config.arg_dimensions[dimensionName];
    if (!dimension) {
      diagnostics.push({
        level: 'error',
        code: 'unknown-arg-dimension-ref',
        agent,
        message: `${location} references unknown arg_dimension "${dimensionName}".`,
        suggestion: `Add "${dimensionName}" to arg_dimensions, or check for typos.`,
      });
      continue;
    }

    for (const valueSetName of valueSetNames) {
      if (!config.value_sets[valueSetName]) {
        diagnostics.push({
          level: 'error',
          code: 'unknown-value-set-ref',
          agent,
          message: `${location}.${dimensionName} references unknown value_set "${valueSetName}".`,
          suggestion: `Add "${valueSetName}" to value_sets, or check for typos.`,
        });
      }
    }

    for (const toolName of Object.keys(dimension.bindings)) {
      const providerName = toolName.split('/')[0];
      if (providerName && !providerNames.has(providerName)) {
        diagnostics.push({
          level: 'warn',
          agent,
          message: `arg_dimensions.${dimensionName}.bindings references tool "${toolName}" from unknown provider "${providerName}".`,
          suggestion:
            'Declare the provider, remove the binding, or leave it only if this config fragment is merged with providers elsewhere.',
        });
      }
    }
  }

  return diagnostics;
}

function validateArgPolicyRefs(
  config: Config,
  argPolicy: Config['agents'][string]['arg_policy'],
  location: string,
  agent?: string
): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  if (!argPolicy) return diagnostics;

  for (const [toolName, toolPolicy] of Object.entries(argPolicy)) {
    for (const [argName, constraints] of Object.entries(toolPolicy)) {
      for (const constraint of constraints) {
        const valueSetName = constraint.in ?? constraint.glob_in ?? constraint.each_in;
        if (valueSetName && !config.value_sets[valueSetName]) {
          diagnostics.push({
            level: 'error',
            code: 'unknown-value-set-ref',
            agent,
            message: `${location}.${toolName}.${argName} references unknown value_set "${valueSetName}".`,
            suggestion: `Add "${valueSetName}" to value_sets, or check for typos.`,
          });
        }
      }
    }
  }

  return diagnostics;
}

function validateRawArgDimensionUsage(config: Config): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  const usedDimensions = new Set<string>();

  for (const [dimensionName, dimension] of Object.entries(config.arg_dimensions)) {
    if (Object.keys(dimension.bindings).length === 0) {
      diagnostics.push({
        level: 'warn',
        message: `arg_dimensions.${dimensionName}.bindings is empty.`,
        suggestion:
          'Add at least one tool-to-argument binding, or remove the dimension so arg_scope cannot resolve to a no-op.',
      });
    }
  }

  for (const agentName of Object.keys(config.agents)) {
    for (const dimensionName of collectAgentArgScopeDimensions(config, agentName)) {
      usedDimensions.add(dimensionName);
    }
  }

  for (const dimensionName of Object.keys(config.arg_dimensions)) {
    if (!usedDimensions.has(dimensionName)) {
      diagnostics.push({
        level: 'warn',
        message: `arg_dimensions.${dimensionName} is not used by any scoped agent.`,
        suggestion:
          'Attach it through an agent arg_scope or through a profile that at least one agent extends.',
      });
    }
  }

  return diagnostics;
}

function validateRawExactToolKeys(config: Config): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  const warnWildcardKeys = (
    keys: string[],
    location: string,
    suggestion: string,
    agent?: string
  ): void => {
    for (const key of keys) {
      if (!key.includes('*')) continue;
      diagnostics.push({
        level: 'warn',
        ...(agent ? { agent } : {}),
        message: `${location} key "${key}" contains a wildcard, which will never match.`,
        suggestion,
      });
    }
  };

  const argPolicySuggestion =
    'Use exact tool names (e.g. "github/create_pull_request"), or use arg_dimensions + arg_scope to bind a constraint across multiple tools.';
  const exactToolSuggestion =
    'List each exact tool name (e.g. "github/create_pull_request") as its own entry.';

  for (const [agentId, agent] of Object.entries(config.agents)) {
    warnWildcardKeys(
      Object.keys(agent.arg_policy ?? {}),
      `agents.${agentId}.arg_policy`,
      argPolicySuggestion,
      agentId
    );
    warnWildcardKeys(
      Object.keys(agent.tool_overrides),
      `agents.${agentId}.tool_overrides`,
      exactToolSuggestion,
      agentId
    );
  }

  for (const [profileId, profile] of Object.entries(config.profiles)) {
    warnWildcardKeys(
      Object.keys(profile.arg_policy ?? {}),
      `profiles.${profileId}.arg_policy`,
      argPolicySuggestion
    );
    warnWildcardKeys(
      Object.keys(profile.tool_overrides),
      `profiles.${profileId}.tool_overrides`,
      exactToolSuggestion
    );
  }

  for (const [dimensionName, dimension] of Object.entries(config.arg_dimensions)) {
    warnWildcardKeys(
      Object.keys(dimension.bindings),
      `arg_dimensions.${dimensionName}.bindings`,
      exactToolSuggestion
    );
  }

  return diagnostics;
}

function validateEffectiveArgRestrictions(
  rawConfig: Config,
  resolvedConfig: Config
): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];

  for (const [agentName, resolvedAgent] of Object.entries(resolvedConfig.agents)) {
    const sources = collectAgentArgRestrictionSources(rawConfig, agentName);
    if (sources.length === 0) continue;

    if (countArgPolicyConstraints(resolvedAgent.arg_policy) === 0) {
      diagnostics.push({
        level: 'error',
        agent: agentName,
        message: `Agent declares arg_scope/arg_policy via ${sources.join(', ')} but resolves to zero effective argument constraints.`,
        suggestion:
          'Check that arg_scope dimensions have bindings and referenced value_sets, or remove the no-op restriction.',
      });
    }
  }

  return diagnostics;
}

function validateYamlScalarFootguns(config: Config): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  const stringMatchedValueSets = collectStringMatchedValueSets(config);

  for (const [valueSetName, locations] of stringMatchedValueSets) {
    const valueSet = config.value_sets[valueSetName];
    if (!valueSet) continue;

    valueSet.values.forEach((value, index) => {
      if (!isUnquotedStringFootgun(value)) return;
      diagnostics.push({
        level: 'warn',
        message: `value_sets.${valueSetName}[${index}] value ${String(value)} looks like an unquoted string while used by ${locations.join(', ')}.`,
        suggestion: `Quote it (${quoteSuggestion(value)}) if it should match string tool arguments.`,
      });
    });
  }

  for (const source of collectArgPolicySources(config)) {
    for (const [toolName, toolPolicy] of Object.entries(source.policy ?? {})) {
      for (const [argName, constraints] of Object.entries(toolPolicy)) {
        for (const constraint of constraints) {
          if (!usesStringNormalizer(constraint.normalize)) continue;
          const values = constraint.allow ?? constraint.each_allow;
          if (!values) continue;

          values.forEach((value, index) => {
            if (!isUnquotedStringFootgun(value)) return;
            diagnostics.push({
              level: 'warn',
              agent: source.agent,
              message: `${source.location}.${toolName}.${argName}[${index}] value ${String(value)} looks like an unquoted string while used with normalize: ${constraint.normalize?.join(', ')}.`,
              suggestion: `Quote it (${quoteSuggestion(value)}) so string normalization can apply before matching.`,
            });
          });
        }
      }
    }
  }

  return diagnostics;
}

function collectAgentArgScopeDimensions(config: Config, agentName: string): string[] {
  const agent = config.agents[agentName];
  if (!agent) return [];

  const dimensions = new Set<string>();
  const visitedProfiles = new Set<string>();

  function visitProfile(profileName: string): void {
    if (visitedProfiles.has(profileName)) return;
    visitedProfiles.add(profileName);
    const profile = config.profiles[profileName];
    if (!profile) return;
    for (const parentName of profile.extends) visitProfile(parentName);
    for (const dimensionName of Object.keys(profile.arg_scope ?? {})) dimensions.add(dimensionName);
  }

  for (const profileName of agent.extends) visitProfile(profileName);
  for (const dimensionName of Object.keys(agent.arg_scope ?? {})) dimensions.add(dimensionName);

  return Array.from(dimensions);
}

function collectAgentArgRestrictionSources(config: Config, agentName: string): string[] {
  const agent = config.agents[agentName];
  if (!agent) return [];

  const sources: string[] = [];
  const visitedProfiles = new Set<string>();

  function visitProfile(profileName: string): void {
    if (visitedProfiles.has(profileName)) return;
    visitedProfiles.add(profileName);
    const profile = config.profiles[profileName];
    if (!profile) return;
    for (const parentName of profile.extends) visitProfile(parentName);
    if (profile.arg_scope) sources.push(`profiles.${profileName}.arg_scope`);
    if (profile.arg_policy) sources.push(`profiles.${profileName}.arg_policy`);
  }

  for (const profileName of agent.extends) visitProfile(profileName);
  if (agent.arg_scope) sources.push(`agents.${agentName}.arg_scope`);
  if (agent.arg_policy) sources.push(`agents.${agentName}.arg_policy`);

  return sources;
}

function countArgPolicyConstraints(argPolicy: Config['agents'][string]['arg_policy']): number {
  let count = 0;
  for (const toolPolicy of Object.values(argPolicy ?? {})) {
    for (const constraints of Object.values(toolPolicy)) {
      count += constraints.length;
    }
  }
  return count;
}

function collectStringMatchedValueSets(config: Config): Map<string, string[]> {
  const valueSets = new Map<string, string[]>();

  function add(valueSetName: string | undefined, location: string): void {
    if (!valueSetName) return;
    const locations = valueSets.get(valueSetName) ?? [];
    if (!locations.includes(location)) locations.push(location);
    valueSets.set(valueSetName, locations);
  }

  for (const [agentName, agent] of Object.entries(config.agents)) {
    collectArgScopeValueSets(config, agent.arg_scope, `agents.${agentName}.arg_scope`, add);
  }

  for (const [profileName, profile] of Object.entries(config.profiles)) {
    collectArgScopeValueSets(config, profile.arg_scope, `profiles.${profileName}.arg_scope`, add);
  }

  for (const source of collectArgPolicySources(config)) {
    for (const [toolName, toolPolicy] of Object.entries(source.policy ?? {})) {
      for (const [argName, constraints] of Object.entries(toolPolicy)) {
        for (const constraint of constraints) {
          add(constraint.in, `${source.location}.${toolName}.${argName}.in`);
          add(constraint.glob_in, `${source.location}.${toolName}.${argName}.glob_in`);
          if (usesStringNormalizer(constraint.normalize)) {
            add(constraint.each_in, `${source.location}.${toolName}.${argName}.each_in`);
          }
        }
      }
    }
  }

  return valueSets;
}

function collectArgScopeValueSets(
  config: Config,
  argScope: Record<string, string[]> | undefined,
  location: string,
  add: (valueSetName: string | undefined, location: string) => void
): void {
  for (const [dimensionName, valueSetNames] of Object.entries(argScope ?? {})) {
    const dimension = config.arg_dimensions[dimensionName];
    const stringMatched =
      dimension?.match === 'in' ||
      dimension?.match === 'glob_in' ||
      usesStringNormalizer(dimension?.normalize);
    if (!stringMatched) continue;
    for (const valueSetName of valueSetNames) {
      add(valueSetName, `${location}.${dimensionName}`);
    }
  }
}

function collectArgPolicySources(config: Config): {
  location: string;
  agent?: string;
  policy: Config['agents'][string]['arg_policy'];
}[] {
  const sources: {
    location: string;
    agent?: string;
    policy: Config['agents'][string]['arg_policy'];
  }[] = [];

  for (const [agentName, agent] of Object.entries(config.agents)) {
    sources.push({
      location: `agents.${agentName}.arg_policy`,
      agent: agentName,
      policy: agent.arg_policy,
    });
    if (agent.events?.arg_policy) {
      sources.push({
        location: `agents.${agentName}.events.arg_policy`,
        agent: agentName,
        policy: agent.events.arg_policy,
      });
    }
    for (const [toolName, override] of Object.entries(agent.tool_overrides)) {
      if (!override.args) continue;
      sources.push({
        location: `agents.${agentName}.tool_overrides.${toolName}.args`,
        agent: agentName,
        policy: { [toolName]: override.args },
      });
    }
  }

  for (const [profileName, profile] of Object.entries(config.profiles)) {
    sources.push({ location: `profiles.${profileName}.arg_policy`, policy: profile.arg_policy });
    if (profile.events?.arg_policy) {
      sources.push({
        location: `profiles.${profileName}.events.arg_policy`,
        policy: profile.events.arg_policy,
      });
    }
  }

  return sources;
}

function usesStringNormalizer(normalizers: string[] | undefined): boolean {
  return !!normalizers?.some((normalizer) =>
    ['phone', 'email', 'lower', 'trim'].includes(normalizer)
  );
}

function isUnquotedStringFootgun(value: unknown): value is number | boolean {
  return typeof value === 'number' || typeof value === 'boolean';
}

function quoteSuggestion(value: number | boolean): string {
  if (typeof value === 'number' && Number.isInteger(value) && value > 1_000_000_000) {
    return `"+${value}"`;
  }
  return `"${String(value)}"`;
}

function dedupeDiagnostics(diagnostics: ConfigDiagnostic[]): ConfigDiagnostic[] {
  const seen = new Set<string>();
  const result: ConfigDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.level}\0${diagnostic.agent ?? ''}\0${diagnostic.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(diagnostic);
  }
  return result;
}

// Unknown-key detection is single-sourced from the zod schema: every config object is `.strict()`,
// so zod already rejects unrecognized keys. We run one structural (no-env) parse purely to harvest
// those `unrecognized_keys` issues and render them with friendly, path-aware messages. Adding a new
// config key therefore requires changing ONLY the schema — no parallel key list to keep in sync.
function findUnknownKeyDiagnostics(parsed: unknown): ConfigDiagnostic[] {
  // resolveEnvVars=false so `${VAR}` placeholders pass through untouched — this validates shape
  // without needing any secrets and never throws on a missing env var.
  const structural = withEnvVarResolution(false, () => GatewayConfig.safeParse(parsed));
  if (structural.success) return [];

  const found: Array<{ path: string[]; key: string }> = [];
  collectUnrecognizedKeys(structural.error.issues, found);

  const seen = new Set<string>();
  const diagnostics: ConfigDiagnostic[] = [];
  for (const { path, key } of found) {
    const id = [...path, key].join('.');
    if (seen.has(id)) continue;
    seen.add(id);
    diagnostics.push({
      level: 'error',
      message: unknownKeyMessage(key, path),
      suggestion: unknownKeySuggestion(key, path),
    });
  }
  return diagnostics;
}

// Recurse into `invalid_union` errors (e.g. providers, which is a z.union): an unknown key on a
// union member is reported inside that branch's nested error, not at the top level.
function collectUnrecognizedKeys(
  issues: readonly z.core.$ZodIssue[],
  out: Array<{ path: string[]; key: string }>,
  prefix: string[] = []
): void {
  for (const issue of issues) {
    // zod 4 reports union-branch issues relative to the union, so carry the parent path down.
    const path = [...prefix, ...issue.path.map(String)];
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) out.push({ path, key });
    } else if (issue.code === 'invalid_union') {
      for (const branch of issue.errors) collectUnrecognizedKeys(branch, out, path);
    }
  }
}

function unknownKeyMessage(key: string, path: string[]): string {
  if (path[0] === 'profiles' && path.length === 2) {
    return `Unrecognized key "${key}" in profile "${path[1]}".`;
  }
  if (path[0] === 'agents' && path.length === 2) {
    return `Unrecognized key "${key}" in agent "${path[1]}".`;
  }
  return `Unknown config key "${[...path, key].join('.')}".`;
}

function unknownKeySuggestion(key: string, path: string[]): string | undefined {
  if (key === 'scope' && (path[0] === 'agents' || path[0] === 'profiles')) {
    return 'Did you mean "arg_scope"?';
  }
  if (key === 'mcps') return 'Use "providers" to declare MCP servers and builtins.';
  if (key === 'hitl')
    return 'Use "ask" for agent tool routing or "approvals" for approval providers.';
  return undefined;
}

/**
 * `oauth_callback_mode: gateway` makes the gateway itself the browser redirect target, so the
 * advertised redirect URI must be a real HTTPS address (loopback HTTP is allowed for local testing)
 * that reaches the gateway's data-plane `GET /oauth/callback` route.
 */
function gatewayOAuthCallbackDiagnostics(
  providerId: string,
  provider: { oauth: boolean; oauth_callback_url?: string }
): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  if (!provider.oauth) {
    diagnostics.push({
      level: 'warn',
      message: `Provider "${providerId}" sets oauth_callback_mode: gateway without oauth: true.`,
      suggestion: 'Set oauth: true, or remove oauth_callback_mode; it only affects browser OAuth.',
    });
  }
  if (!provider.oauth_callback_url) {
    diagnostics.push({
      level: 'error',
      message: `Provider "${providerId}" sets oauth_callback_mode: gateway without oauth_callback_url.`,
      suggestion:
        "Set oauth_callback_url to the public HTTPS address that reaches the gateway's /oauth/callback route, e.g. https://airlock.example.com/oauth/callback.",
    });
    return diagnostics;
  }
  const url = new URL(provider.oauth_callback_url);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    diagnostics.push({
      level: 'error',
      message: `Provider "${providerId}" uses oauth_callback_mode: gateway with a non-HTTPS oauth_callback_url.`,
      suggestion:
        'Serve the callback over HTTPS (for example behind your reverse proxy); plain HTTP is only accepted for loopback hosts.',
    });
  }
  if (url.search || url.hash) {
    diagnostics.push({
      level: 'error',
      message: `Provider "${providerId}" oauth_callback_url must not contain a query or fragment.`,
      suggestion: 'Use a plain URL; the authorization server appends code and state itself.',
    });
  }
  return diagnostics;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (normalized === 'localhost') return true;
  const ipVersion = isIP(normalized);
  if (ipVersion === 6) return normalized === '::1';
  if (ipVersion !== 4) return false;
  const firstOctet = Number(normalized.split('.')[0]);
  return firstOctet === 127;
}

/** A safe OAuth provider id close to `id`, not in `taken` (lower-cased), within the length limit. */
function suggestOAuthId(id: string, taken: Set<string>): string {
  const base = (id.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.]+/, '') || 'provider').slice(
    0,
    190
  );
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? base : `${base}-${i}`;
    if (isValidProviderId(candidate) && !taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/** Names already used in the OAuth store (`<id>.json`, `.grants/<id>`); best-effort. */
function oauthStoreNames(): string[] {
  const dir = oauthStoreDir();
  const names: string[] = [];
  try {
    for (const f of readdirSync(dir)) {
      if (f.endsWith('.json') && !f.endsWith('.client-credentials.json')) {
        names.push(f.slice(0, -5));
      }
    }
  } catch {
    // no store yet
  }
  // Revision, history and parked-successor directories all claim a name, even archive-only ones.
  for (const sub of [REVISION_DIR, HISTORY_DIR, ORPHAN_DIR]) {
    try {
      names.push(...readdirSync(join(dir, sub)));
    } catch {
      // not created yet
    }
  }
  return names;
}
