import { homedir } from 'os';
import { isAbsolute } from 'path';
import { z } from 'zod';
import { riskRules, riskOptions } from '../risk.js';

// Env var substitution helper
let resolveEnvVars = true;

export function withEnvVarResolution<T>(resolve: boolean, fn: () => T): T {
  const previous = resolveEnvVars;
  resolveEnvVars = resolve;
  try {
    return fn();
  } finally {
    resolveEnvVars = previous;
  }
}

function substituteEnvVars(value: string): string {
  if (!resolveEnvVars) return value;

  return value.replace(/\$\{([^}]+)\}/g, (_, varName: string) => {
    const val = process.env[varName];
    if (val === undefined) {
      throw new Error(`Required environment variable ${varName} is not set`);
    }
    return val;
  });
}

// Expand leading ~ to the user's home directory
function expandTilde(value: string): string {
  if (value === '~' || value.startsWith('~/')) {
    return homedir() + value.slice(1);
  }
  return value;
}

const EnvString = z.string().transform(substituteEnvVars);
const PathString = z.string().transform(expandTilde);

/**
 * Operator-authored orientation text for a provider, surfaced to agents via the gateway's own
 * server-level `instructions` (MCP `initialize`). Use it for the things a vendor's own docs can't
 * know — house conventions, which IDs to use, which discovery calls lie.
 *
 * `instructions` is trusted (it comes from this config file, not the network) so it is never
 * scrubbed or truncated. `upstream_instructions` controls whether the provider's OWN advertised
 * instructions are included alongside it; set `ignore` to replace them outright.
 */
const ProviderInstructionsFields = {
  instructions: z.string().optional(),
  // `.optional()` rather than `.default('include')` so the parsed shape of a provider that never
  // mentions instructions is byte-identical to what it was before this feature existed. Absent
  // means include; getProviderInstructions() applies the fallback.
  upstream_instructions: z.enum(['include', 'ignore']).optional(),
};

/**
 * A cheap, read-only call used to prove the provider's CREDENTIAL still works — as opposed to
 * `mcpHealth`, which only proves the transport is reachable. The distinction is not academic: a
 * Google Workspace sidecar answers MCP happily for weeks after its refresh token dies, so the
 * gateway reported `ok` the entire time nobody could read mail.
 *
 * Pick the cheapest read the provider offers, and scope it tightly — this runs unattended.
 *
 * Classification: a thrown error or an `isError` result is a failure, and the failure text decides
 * `auth_required` vs `error`. Providers that report expired credentials as a SUCCESSFUL text
 * response (the Google sidecar's "ACTION REQUIRED: authorize…" is one) can't be caught that way,
 * which is what `expect_contains` / `reject_contains` are for. Prefer `expect_contains` and anchor
 * it on the shape of a healthy response: `reject_contains` matches the whole payload, so a probe
 * that returns user data can trip on the phrase appearing in that data (an email subject line
 * reading "Action Required" would do it).
 */
export const CredentialProbeConfig = z
  .object({
    /** Provider-local tool name — unprefixed, e.g. `search_gmail_messages`. */
    tool: z.string(),
    args: z.record(z.string(), z.unknown()).prefault({}),
    /** Healthy responses must contain this substring; otherwise the credential is auth_required. */
    expect_contains: z.string().optional(),
    /** Healthy responses must NOT contain this substring. See the caveat above. */
    reject_contains: z.string().optional(),
    /** Cache TTL. Floored at a minute so a hot /health poll can't hammer a provider's API quota. */
    interval_ms: z.number().int().min(60_000).default(900_000),
    timeout_ms: z.number().int().min(1_000).default(15_000),
  })
  .strict();
export type CredentialProbeConfig = z.infer<typeof CredentialProbeConfig>;

/**
 * MCP Apps (`io.modelcontextprotocol/ui`) passthrough for this provider: its tools' inline views,
 * view-only tools, and the structured data views render from. Off by default because a view runs
 * the provider's own code in the host, and over Airlock's single connection that code can call any
 * tool the agent is allowed, from any provider, without the model choosing to. Turn it on only for
 * providers you trust that far.
 */
const McpAppsFields = {
  mcp_apps: z.boolean().optional(),
};

/**
 * Whether the `_meta` an agent puts on a tool call is forwarded to this provider. `_meta` is not part
 * of the arguments an operator approves and is not written to the audit log, so `false` withholds it
 * from providers that act on it. Keys Airlock or the MCP SDK sets itself are still sent.
 * Forwarding requires explicit opt-in.
 */
const ForwardMetaFields = {
  forward_meta: z.boolean().optional(),
};

const CredentialProbeFields = {
  credential_probe: CredentialProbeConfig.optional(),
};

/**
 * OAuth2 client-credentials grant — the gateway authenticates as the APPLICATION, with no user in
 * the loop and no browser flow. Use it for provider-side bot/service identities: actions land as
 * the app rather than as whoever last authorized it, which is what makes an autonomous agent's
 * writes attributable.
 *
 * Distinct from `oauth: true`, which is the authorization-code flow and carries a USER's identity.
 * The two are mutually exclusive (see the loader diagnostic) — a provider has one identity.
 *
 * Tokens are minted on demand, cached to disk, and re-minted proactively before expiry or reactively
 * on a 401. Disk caching is load-bearing rather than an optimization: issuers cap how many tokens an
 * app may hold at once (Linear allows 1000), so a gateway that minted on every restart would burn
 * through that quota.
 */
export const ClientCredentialsConfig = z
  .object({
    /** The issuer's token endpoint, e.g. `https://api.linear.app/oauth/token`. */
    token_url: z.string().url(),
    client_id: EnvString,
    client_secret: EnvString,
    /**
     * How the client authenticates to the token endpoint. `client_secret_basic` (HTTP Basic) is
     * the OAuth2 default; use `client_secret_post` for issuers that only accept credentials in
     * the `application/x-www-form-urlencoded` body.
     */
    auth_method: z
      .enum(['client_secret_basic', 'client_secret_post'])
      .default('client_secret_basic'),
    /**
     * Scopes to request, verbatim — the separator is the issuer's to define (Linear uses commas,
     * the OAuth2 spec says spaces), so the string is passed through untouched. Omit to accept the
     * issuer's default scopes. NOTE: some issuers revoke every live token when an app's scopes
     * change, so treat this as a value that is changed deliberately, not tuned.
     */
    scope: z.string().optional(),
  })
  .strict();
export type ClientCredentialsConfig = z.infer<typeof ClientCredentialsConfig>;

export const McpServerConfig = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('stdio'),
      enabled: z.boolean().default(true),
      command: z.string(),
      args: z.array(z.string()).default([]),
      env: z.record(z.string(), EnvString).optional(),
      ...ProviderInstructionsFields,
      ...CredentialProbeFields,
      ...McpAppsFields,
      ...ForwardMetaFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('sse'),
      enabled: z.boolean().default(true),
      url: z.string().url(),
      headers: z.record(z.string(), EnvString).optional(),
      ...ProviderInstructionsFields,
      ...CredentialProbeFields,
      ...McpAppsFields,
      ...ForwardMetaFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('http'),
      enabled: z.boolean().default(true),
      url: z.string().url(),
      headers: z.record(z.string(), EnvString).optional(),
      bearer_token_file: z.string().refine(isAbsolute, 'Expected an absolute path').optional(),
      oauth: z.boolean().default(false),
      oauth_callback_port: z.number().int().min(1).max(65535).default(18432),
      oauth_callback_url: z.string().url().optional(),
      /**
       * Who receives the browser's authorization redirect. `loopback` (default) listens on
       * 127.0.0.1:oauth_callback_port, optionally behind an external relay at oauth_callback_url.
       * `gateway` serves GET /oauth/callback on the gateway's own data-plane listener and expects
       * oauth_callback_url to be that route's public HTTPS address.
       */
      oauth_callback_mode: z.enum(['loopback', 'gateway']).default('loopback'),
      client_id: EnvString.optional(),
      client_secret: EnvString.optional(),
      /**
       * With `oauth: true`: refresh the grant at least this often while a refresh token is stored
       * (default 24 h), even when the access token is long-lived or declares no lifetime, so a
       * refresh-token inactivity window never lapses on an idle gateway.
       */
      oauth_max_refresh_interval_ms: z
        .number()
        .int()
        .min(60_000)
        .max(30 * 24 * 60 * 60 * 1000)
        .optional(),
      client_credentials: ClientCredentialsConfig.optional(),
      /**
       * Per-request MCP SDK deadline. The SDK otherwise imposes an invisible 60s default even when
       * Airlock's outer call_execution_timeout_ms is higher, so slow but healthy providers can
       * never use the operator-configured execution budget.
       */
      request_timeout_ms: z.number().int().positive().default(60_000),
      /**
       * MCP protocol negotiation mode. `auto` probes modern discovery (`server/discover`) before
       * falling back; `legacy` skips modern discovery for servers that only expose their full
       * tool catalog over the legacy initialize handshake.
       */
      protocol_mode: z.enum(['auto', 'legacy']).default('auto'),
      ...ProviderInstructionsFields,
      ...CredentialProbeFields,
      ...McpAppsFields,
      ...ForwardMetaFields,
    })
    .strict(),
]);
export type McpServerConfig = z.infer<typeof McpServerConfig>;

export const BuiltinProviderConfig = z
  .object({
    type: z.literal('builtin'),
    enabled: z.boolean().default(true),
    ...ProviderInstructionsFields,
  })
  .strict();
export type BuiltinProviderConfig = z.infer<typeof BuiltinProviderConfig>;

export const ProviderConfig = z.union([
  z.literal('builtin'),
  BuiltinProviderConfig,
  McpServerConfig,
]);
export type ProviderConfig = z.infer<typeof ProviderConfig>;

/** Extract only MCP server configs from the providers map */
export function getMcpConfigs(
  providers: Record<string, ProviderConfig>
): Record<string, McpServerConfig> {
  const result: Record<string, McpServerConfig> = {};
  for (const [id, cfg] of Object.entries(providers)) {
    if (cfg !== 'builtin' && cfg.type !== 'builtin' && cfg.enabled !== false) {
      result[id] = cfg;
    }
  }
  return result;
}

/**
 * Credential probes for the providers that declare one, keyed by provider id. Providers without a
 * probe are simply absent — the monitor still reports on them, using the transport's own OAuth
 * state, and says `unknown` rather than guessing.
 */
export function getCredentialProbes(
  providers: Record<string, ProviderConfig>
): Record<string, CredentialProbeConfig> {
  const result: Record<string, CredentialProbeConfig> = {};
  for (const [id, cfg] of Object.entries(getMcpConfigs(providers))) {
    if (cfg.credential_probe) result[id] = cfg.credential_probe;
  }
  return result;
}

export interface ProviderInstructionsConfig {
  /** Operator-authored text. Trusted: never scrubbed or truncated. */
  instructions?: string;
  /** Whether the provider's own advertised instructions are included alongside it. */
  upstream: 'include' | 'ignore';
}

/**
 * Per-provider instruction settings, keyed by provider id. Providers declared as the bare string
 * `'builtin'` carry no settings and fall back to the defaults.
 */
export function getProviderInstructions(
  providers: Record<string, ProviderConfig>
): Record<string, ProviderInstructionsConfig> {
  const result: Record<string, ProviderInstructionsConfig> = {};
  for (const [id, cfg] of Object.entries(providers)) {
    if (cfg === 'builtin') continue;
    result[id] = {
      ...(cfg.instructions !== undefined && { instructions: cfg.instructions }),
      upstream: cfg.upstream_instructions ?? 'include',
    };
  }
  return result;
}

/** Extract the set of builtin provider names (e.g. "exec", "http") */
export function getBuiltinProviders(providers: Record<string, ProviderConfig>): Set<string> {
  const result = new Set<string>();
  for (const [id, cfg] of Object.entries(providers)) {
    if (cfg === 'builtin' || (cfg.type === 'builtin' && cfg.enabled !== false)) {
      result.add(id);
    }
  }
  return result;
}

export const SandboxFilesystemConfig = z
  .object({
    allow_write: z.array(z.string()).default(['.', '/tmp']),
    deny_read: z.array(z.string()).default([]),
    deny_write: z.array(z.string()).default([]),
    allow_read: z.array(z.string()).optional(),
  })
  .strict();
export type SandboxFilesystemConfig = z.infer<typeof SandboxFilesystemConfig>;

export const SandboxNetworkConfig = z
  .object({
    allowed_domains: z.array(z.string()).default([]),
    denied_domains: z.array(z.string()).default([]),
  })
  .strict();
export type SandboxNetworkConfig = z.infer<typeof SandboxNetworkConfig>;

// Overrides and presets layer on top of an agent's sandbox, so they carry no defaults: a field they
// leave out must keep the value underneath rather than being reset (e.g. a preset that only adds
// `deny_read` must not reset `allow_write` back to the default and widen it).
const SandboxFilesystemOverrideConfig = z
  .object({
    allow_write: z.array(z.string()).optional(),
    deny_read: z.array(z.string()).optional(),
    deny_write: z.array(z.string()).optional(),
    allow_read: z.array(z.string()).optional(),
  })
  .strict();

const SandboxNetworkOverrideConfig = z
  .object({
    allowed_domains: z.array(z.string()).optional(),
    denied_domains: z.array(z.string()).optional(),
  })
  .strict();

export const SandboxOverrideConfig = z
  .object({
    filesystem: SandboxFilesystemOverrideConfig.optional(),
    network: SandboxNetworkOverrideConfig.optional(),
  })
  .strict();
export type SandboxOverrideConfig = z.infer<typeof SandboxOverrideConfig>;

export const SandboxPresetRef = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => (Array.isArray(value) ? value : [value]));
export type SandboxPresetRef = z.infer<typeof SandboxPresetRef>;

export const SandboxConfig = z
  .object({
    enabled: z.boolean().default(false),
    presets: SandboxPresetRef.default([]),
    filesystem: SandboxFilesystemConfig.prefault({}),
    network: SandboxNetworkConfig.prefault({}),
    overrides: z.record(z.string(), SandboxOverrideConfig).prefault({}),
  })
  .strict();
export type SandboxConfig = z.infer<typeof SandboxConfig>;

export const ValueSetConfig = z
  .union([
    z.array(z.unknown()).nonempty(),
    z
      .object({
        values: z.array(z.unknown()).nonempty(),
        expose_values: z.boolean().default(true),
      })
      .strict(),
  ])
  .transform((value) => (Array.isArray(value) ? { values: value, expose_values: true } : value));
export type ValueSetConfig = z.infer<typeof ValueSetConfig>;

const NormalizerName = z.enum(['phone', 'email', 'lower', 'trim']);
export type NormalizerName = z.infer<typeof NormalizerName>;

export const ToolArgConstraintConfig = z
  .object({
    allow: z.array(z.unknown()).optional(),
    equals: z.unknown().optional(),
    in: z.string().optional(),
    glob_in: z.string().optional(),
    each_in: z.string().optional(),
    glob_allow: z.array(z.string()).optional(),
    each_allow: z.array(z.unknown()).optional(),
    normalize: z.array(NormalizerName).optional(),
    path: z.string().optional(),
    required: z.boolean().optional(),
    label: z.string().optional(),
    value_set: z.string().optional(),
    expose_values: z.boolean().optional(),
    // Optional operator-authored recovery guidance appended to argument-policy denials.
    retry_hint: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const matcherKeys = [
      'equals',
      'allow',
      'in',
      'glob_in',
      'each_in',
      'glob_allow',
      'each_allow',
    ] as const;
    const presentMatchers = matcherKeys.filter((key) =>
      Object.prototype.hasOwnProperty.call(value, key)
    );

    if (presentMatchers.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Argument policy constraint must define exactly one matcher.',
      });
    }

    if (presentMatchers.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Argument policy constraint must define exactly one matcher.',
      });
    }

    if (Object.prototype.hasOwnProperty.call(value, 'allow') && value.allow?.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allow'],
        message: 'Argument policy allow list must contain at least one value.',
      });
    }

    if (
      Object.prototype.hasOwnProperty.call(value, 'glob_allow') &&
      value.glob_allow?.length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['glob_allow'],
        message: 'Argument policy glob_allow list must contain at least one value.',
      });
    }

    if (
      Object.prototype.hasOwnProperty.call(value, 'each_allow') &&
      value.each_allow?.length === 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['each_allow'],
        message: 'Argument policy each_allow list must contain at least one value.',
      });
    }
  });
export type ToolArgConstraintConfig = z.infer<typeof ToolArgConstraintConfig>;

export const ToolArgConstraintListConfig = z
  .union([ToolArgConstraintConfig, z.array(ToolArgConstraintConfig).nonempty()])
  .transform((value) => (Array.isArray(value) ? value : [value]));
export type ToolArgConstraintListConfig = z.infer<typeof ToolArgConstraintListConfig>;

export const ToolArgPolicyConfig = z.record(
  z.string(),
  z.record(z.string(), ToolArgConstraintListConfig)
);
export type ToolArgPolicyConfig = z.infer<typeof ToolArgPolicyConfig>;

// A command router for tools whose privilege lives inside a string argument — CLI-style dispatcher
// tools (e.g. an MCP that exposes one `exec`/`run` tool taking a command string, where read vs.
// write vs. admin is a substring of that argument, not a distinct tool name). Maps the arg's value
// to a decision by glob-matching it against allow/ask/deny lists. Precedence deny > ask > allow;
// anything unmatched is denied (fail-closed). Same shape and semantics as the `exec` sub-policy,
// generalized to any tool + arg. Composes through `extends` (the lists union across the chain).
export const CommandPolicyRuleConfig = z
  .object({
    allow: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    // Decision for a command that matches none of the lists. Defaults to `deny` (fail-closed).
    // Set `ask` for the common "these specific commands run/ask, everything else needs approval"
    // shape without a catch-all pattern that would shadow the narrower allow list.
    default: z.enum(['allow', 'ask', 'deny']).optional(),
  })
  .strict()
  .refine(
    (rule) =>
      rule.allow.length + rule.ask.length + rule.deny.length > 0 || rule.default !== undefined,
    {
      message: 'Command policy rule must define at least one allow/ask/deny pattern or a default.',
    }
  );
export type CommandPolicyRuleConfig = z.infer<typeof CommandPolicyRuleConfig>;

// tool name → arg name → decision lists
export const CommandPolicyConfig = z.record(
  z.string(),
  z.record(z.string(), CommandPolicyRuleConfig)
);
export type CommandPolicyConfig = z.infer<typeof CommandPolicyConfig>;

export const ArgScopeConfig = z
  .record(z.string(), z.union([z.string(), z.array(z.string()).nonempty()]))
  .transform((scope) =>
    Object.fromEntries(
      Object.entries(scope).map(([dimension, value]) => [
        dimension,
        Array.isArray(value) ? value : [value],
      ])
    )
  );
export type ArgScopeConfig = z.infer<typeof ArgScopeConfig>;

export const ArgDimensionConfig = z
  .object({
    match: z.enum(['in', 'glob_in', 'each_in']).default('in'),
    normalize: z.array(NormalizerName).optional(),
    bindings: z.record(z.string(), z.string()),
  })
  .strict();
export type ArgDimensionConfig = z.infer<typeof ArgDimensionConfig>;

export const UploadDeliveryMode = z.enum(['base64', 'data_uri', 'text', 'path', 'url']);
export type UploadDeliveryMode = z.infer<typeof UploadDeliveryMode>;

export const ToolUploadArgConfig = z
  .union([
    UploadDeliveryMode,
    z
      .object({
        mode: z.literal('path'),
        path_prefix: z.string().min(1).optional(),
      })
      .strict(),
    z
      .object({
        mode: z.enum(['base64', 'data_uri', 'text', 'url']),
      })
      .strict(),
  ])
  .transform((value) => (typeof value === 'string' ? { mode: value } : value));
export type ToolUploadArgConfig = z.infer<typeof ToolUploadArgConfig>;

export const ToolOverride = z
  .object({
    /** Replaces the upstream description entirely. */
    description: z.string().optional(),
    /**
     * Appended after whatever description survives (upstream, or `description` when set). Use this
     * for house rules you want on top of the vendor's docs without restating them by hand.
     */
    description_append: z.string().optional(),
    alias_of: z.string().optional(),
    sandbox_presets: SandboxPresetRef.default([]),
    sandbox: SandboxOverrideConfig.optional(),
    args: z.record(z.string(), ToolArgConstraintListConfig).optional(),
    /**
     * Per-argument staged file upload delivery mappings (e.g. `content_base64: base64` or
     * `file_path: { mode: path, path_prefix: /shared/uploads }`). When set, agents can pass a bare
     * `airlock-upload://<id>` reference and Airlock annotates the tool description automatically.
     */
    uploads: z.record(z.string(), ToolUploadArgConfig).optional(),
    /** Run a read once and hold its result for an individual disclosure decision. */
    review_result: z.boolean().optional(),
    /**
     * Safety tier used by tier-scoped approval grants ("allow read-only gmail tools for 15m").
     * Overrides the tier derived from the tool's MCP annotations.
     */
    tier: z.enum(['read', 'write', 'destructive']).optional(),
  })
  .strict();
export type ToolOverride = z.infer<typeof ToolOverride>;

const ToolOverrides = z
  .record(z.string(), ToolOverride)
  .prefault({})
  .superRefine((overrides, ctx) => {
    for (const [name, override] of Object.entries(overrides)) {
      if (!override.review_result) continue;
      const target = override.alias_of ?? name;
      if (
        !name.includes('/') ||
        name.includes('*') ||
        name.startsWith('airlock/') ||
        target.startsWith('airlock/') ||
        (override.tier && override.tier !== 'read')
      ) {
        ctx.addIssue({
          code: 'custom',
          path: [name, 'review_result'],
          message: 'Result review requires an exact read-only provider/tool name.',
        });
      }
    }
  });

export const AgentExecConfig = z
  .object({
    allow: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).prefault({}),
    default_timeout_ms: z.number().default(30000),
  })
  .strict();
export type AgentExecConfig = z.infer<typeof AgentExecConfig>;

export const AgentHttpConfig = z
  .object({
    domain_allowlist: z.array(z.string()).default([]),
    max_response_bytes: z.number().default(1048576), // 1MB
    timeout_ms: z.number().default(30000),
  })
  .strict();
export type AgentHttpConfig = z.infer<typeof AgentHttpConfig>;

export const AgentUploadsConfig = z
  .object({
    enabled: z.boolean().optional(),
    public_url: z.string().url().optional(),
    max_file_bytes: z.number().int().positive().optional(),
    max_inline_bytes: z.number().int().positive().optional(),
    max_files: z.number().int().positive().optional(),
    allowed_modes: z.array(UploadDeliveryMode).optional(),
    allowed_mime_types: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type AgentUploadsConfig = z.infer<typeof AgentUploadsConfig>;

export const UploadsConfig = z
  .object({
    enabled: z.boolean().default(false),
    dir: PathString.optional(),
    public_url: z.string().url().optional(),
    /**
     * Allowlist of public base URLs agents may reach Airlock through (for multi-hostname setups
     * such as separate Traefik and Tailscale endpoints). `prepare_upload` picks the entry matching
     * the incoming request's Host / X-Forwarded-Host header, falling back to `public_url` or the
     * first entry here.
     */
    public_urls: z.array(z.string().url()).default([]),
    internal_url: z.string().url().optional(),
    max_file_bytes: z
      .number()
      .int()
      .positive()
      .default(50 * 1024 * 1024), // 50 MiB default per-agent limit
    max_total_bytes: z
      .number()
      .int()
      .positive()
      .default(500 * 1024 * 1024), // 500 MiB total staging ceiling
    max_files_per_agent: z.number().int().positive().default(100),
    max_inline_bytes: z
      .number()
      .int()
      .positive()
      .default(10 * 1024 * 1024), // 10 MiB
    ttl_ms: z
      .number()
      .int()
      .positive()
      .default(15 * 60 * 1000), // 15 min
    ticket_ttl_ms: z
      .number()
      .int()
      .positive()
      .default(5 * 60 * 1000), // 5 min
    download_ttl_ms: z
      .number()
      .int()
      .positive()
      .default(2 * 60 * 1000), // 2 min
    allowed_modes: z.array(UploadDeliveryMode).default(['base64', 'data_uri', 'text', 'url']),
    allowed_mime_types: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type UploadsConfig = z.infer<typeof UploadsConfig>;

/**
 * Per-agent / per-profile MCP Events (SEP-3415, `io.modelcontextprotocol/events`) permissions.
 *
 * Separate from tool permissions so an agent allowed to subscribe to upstream events (e.g.
 * `github/issue.opened`) does not automatically receive write tools on that provider, and vice
 * versa. Precedence matches tool allowlists: most specific pattern wins, ties break
 * `deny > ask > allow`, and unmatched events are default-deny.
 */
export const AgentEventsConfig = z
  .object({
    allow: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    arg_policy: ToolArgPolicyConfig.optional(),
  })
  .strict();
export type AgentEventsConfig = z.infer<typeof AgentEventsConfig>;

export const RememberAllowRule = z
  .object({
    tool: z.string(),
    expires_at: z.string().optional(),
  })
  .strict();
export type RememberAllowRule = z.infer<typeof RememberAllowRule>;

/**
 * `mode` and `backend` are shared keys, but each middleware only implements some of their values.
 * Anything else used to be silently treated as the default, so it is rejected at load time instead.
 */
const MIDDLEWARE_OPTION_VALUES: Partial<
  Record<string, { mode?: readonly string[]; backend?: readonly string[] }>
> = {
  'output-injection-detector': { mode: ['detect', 'mangle'] },
  'canary-token-injector': { mode: ['detect', 'escalate'] },
  'injection-detector': { mode: ['detect', 'mangle', 'escalate'], backend: ['regex', 'deberta'] },
  'sensitivity-classifier': { mode: ['detect', 'escalate'], backend: ['heuristic', 'llm'] },
};

export const MiddlewareItemConfig = z
  .object({
    name: z.enum([
      'schema-validator',
      'rate-limiter',
      'untrusted-envelope',
      'strip-query-params',
      'output-injection-detector',
      'canary-token-injector',
      'output-size-limiter',
      'output-summarizer',
      'injection-detector',
      'sensitivity-classifier',
    ]),
    enabled: z.boolean().default(true),
    // tool filtering — glob patterns (e.g. "github/*", "http/get")
    tools: z.array(z.string()).optional(),
    exclude: z.array(z.string()).optional(),
    // rate-limiter
    max_requests: z.number().optional(),
    window_ms: z.number().optional(),
    per: z.enum(['agent', 'tool']).optional(),
    // output-injection-detector
    mode: z.enum(['detect', 'mangle', 'escalate']).optional(),
    // injection-detector
    backend: z.enum(['regex', 'deberta', 'heuristic', 'llm']).optional(),
    inference_url: z.string().optional(),
    threshold: z.number().optional(),
    // output-size-limiter
    max_lines: z.number().optional(),
    max_chars: z.number().optional(),
    // output-summarizer / sensitivity-classifier
    model: z.string().optional(),
    threshold_chars: z.number().optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    const supported = MIDDLEWARE_OPTION_VALUES[item.name];
    for (const option of ['mode', 'backend'] as const) {
      const value = item[option];
      const allowed = supported?.[option];
      if (value === undefined || !allowed || allowed.includes(value)) continue;
      ctx.addIssue({
        code: 'custom',
        path: [option],
        message: `${item.name} does not support ${option} "${value}" (use one of: ${allowed.join(', ')}).`,
      });
    }
  });
export type MiddlewareItemConfig = z.infer<typeof MiddlewareItemConfig>;

// Per-agent resource safeties (bulkheads) so one agent cannot exhaust the gateway and
// starve the others. Every field is optional; unset fields fall back to the global
// `security.limits` block, then to built-in defaults (see resolveLimits). All *_ms fields
// treat 0 as "disabled". These limits are deliberately HITL-aware: the idle reaper never
// touches a session with an in-flight request (a call parked on human approval keeps its
// request open), and call_execution_timeout_ms clocks ONLY downstream execution — never the
// approval wait, which happens in an earlier middleware.
export const LimitsConfig = z
  .object({
    // The session_* / *_sessions_* / new_session_* fields below apply only to the legacy SSE plane
    // (/agents/:id/sse). Streamable HTTP (/agents/:id/mcp) is stateless and holds no sessions.
    // Max concurrent open MCP sessions a single agent may hold.
    max_sessions_per_agent: z.number().int().positive().optional(),
    // Absolute ceiling on open sessions across ALL agents (backstop for the whole box).
    max_sessions_global: z.number().int().positive().optional(),
    // Reap a session after this long with NO in-flight request. 0 = never reap on idle.
    session_idle_ms: z.number().int().nonnegative().optional(),
    // Hard cap on total session lifetime regardless of activity. 0 = no lifetime cap
    // (default — an async task parked on approval for hours must survive).
    session_max_lifetime_ms: z.number().int().nonnegative().optional(),
    // Token-bucket rate limit on NEW sessions per agent: at most `new_session_max`
    // initializations per `new_session_window_ms`. Stops reconnect/init storms at the door.
    new_session_max: z.number().int().positive().optional(),
    new_session_window_ms: z.number().int().positive().optional(),
    // Max concurrently EXECUTING tool calls per agent (post-approval only; calls parked
    // awaiting HITL do not count). Bounds event-loop / upstream-pool monopolization.
    max_concurrent_calls_per_agent: z.number().int().positive().optional(),
    // Deadline on a single downstream tool execution, excluding any HITL approval wait.
    // 0 = disabled (default), so genuinely long async downstream calls are never severed.
    call_execution_timeout_ms: z.number().int().nonnegative().optional(),
    // Dedicated caps for long-lived SEP-3415 `events/stream` push subscriptions (kept separate
    // from general request caps per SEP-3415).
    max_event_streams_per_agent: z.number().int().positive().optional(),
    max_event_streams_global: z.number().int().positive().optional(),
  })
  .strict();
export type LimitsConfig = z.infer<typeof LimitsConfig>;

export const ToolCatalogMode = z.enum(['full', 'compact']);
export type ToolCatalogMode = z.infer<typeof ToolCatalogMode>;

/**
 * Presentation-only control over how `tools/list` exposes an agent's allowed tool catalog.
 *
 * - `full` (default): advertise every policy-visible tool schema directly in `tools/list`.
 * - `compact`: advertise only `pin`ned tools plus `airlock_search_tools` and `airlock_call_tool`
 *   so broad agents do not bloat model context with hundreds of schemas.
 *
 * Never widens permissions: `pin` filters the agent's already-allowed surface, and
 * `airlock_call_tool` dispatches through the full middleware pipeline (allowlist, argument policy,
 * schema validation, detectors, sandbox, approvals, and audit). Clients can also override the mode
 * per connection via `/agents/:id/mcp/compact`, `/agents/:id/mcp/full`,
 * `/agents/:id/sse/compact`, `/agents/:id/sse/full`, or `airlock --agent <id> --compact` / `--full`.
 */
export const ToolCatalogConfig = z
  .object({
    /** `full` or `compact`. Omit on a profile or agent that only adds `pin` patterns so an inherited mode is preserved. */
    mode: ToolCatalogMode.optional(),
    /** Tool names or glob patterns (`provider/tool`, `provider/*`, or sanitized `provider_tool`) always advertised in `tools/list` during compact mode. */
    pin: z.array(z.string()).default([]),
  })
  .strict();
export type ToolCatalogConfig = z.infer<typeof ToolCatalogConfig>;

export const AgentConfig = z
  .object({
    token: EnvString.optional(),
    // Hex SHA-256 of the bearer token, so the plaintext is never stored in config (the dashboard
    // writes this for generated keys). Mutually exclusive with `token` (enforced in validateConfig).
    // Generated tokens are 256-bit random, so a fast unsalted hash is sufficient.
    token_sha256: z
      .string()
      .regex(
        /^[a-f0-9]{64}$/,
        'token_sha256 must be a lowercase hex SHA-256 digest (64 hex characters)'
      )
      .optional(),
    extends: z.array(z.string()).default([]),
    // Opt out of the top-level `default_profile` (which every agent otherwise inherits).
    // Set false for a locked-down agent that must get nothing implicitly. No effect when
    // `default_profile` is unset.
    inherit_default: z.boolean().default(true),
    allow: z.array(z.string()).default([]),
    remember_allow: z.array(RememberAllowRule).default([]),
    ask: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    events: AgentEventsConfig.optional(),
    tool_catalog: ToolCatalogConfig.optional(),
    risk: riskRules.optional(),
    tool_overrides: ToolOverrides,
    arg_policy: ToolArgPolicyConfig.optional(),
    arg_scope: ArgScopeConfig.optional(),
    command_policy: CommandPolicyConfig.optional(),
    exec: AgentExecConfig.prefault({}),
    http: AgentHttpConfig.prefault({}),
    uploads: AgentUploadsConfig.optional(),
    sandbox: SandboxConfig.prefault({}),
    middleware: z.array(MiddlewareItemConfig).optional(),
    // Per-agent opt-in for the plain-HTTP tools API (POST /agents/:id/tools/invoke).
    // Consulted ONLY when server.expose_tools_api is 'per-agent'. Lets service consumers
    // (e.g. an ingestion job) use HTTP while interactive agents stay MCP-only.
    expose_tools_api: z.boolean().default(false),
    // Per-agent resource safeties; unset fields inherit from `security.limits` then defaults.
    limits: LimitsConfig.optional(),
    // Overrides `approvals.mode` for this agent. `async` returns "approval pending" immediately
    // instead of holding the tool call open, for clients that time out long calls.
    risk_options: riskOptions.optional(),
    approval_mode: z.enum(['sync', 'async']).optional(),
  })
  .strict();
export type AgentConfig = z.infer<typeof AgentConfig>;

export const ProfileConfig = z
  .object({
    extends: z.array(z.string()).default([]),
    allow: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    events: AgentEventsConfig.optional(),
    tool_catalog: ToolCatalogConfig.optional(),
    // Composes through `extends` alongside the permission lists, so a profile that grants a
    // provider's tools can also carry the notes an agent needs to use them correctly.
    risk: riskRules.optional(),
    tool_overrides: ToolOverrides,
    arg_policy: ToolArgPolicyConfig.optional(),
    arg_scope: ArgScopeConfig.optional(),
    command_policy: CommandPolicyConfig.optional(),
  })
  .strict();
export type ProfileConfig = z.infer<typeof ProfileConfig>;

export const ApprovalProviderConfig = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('telegram'),
      bot_token: EnvString,
      chat_id: EnvString,
    })
    .strict(),
  z
    .object({
      type: z.literal('openclaw'),
      gateway_url: z.string().default('ws://localhost:18789'),
      token: EnvString,
      session_key: z.string().default('main'),
    })
    .strict(),
  z
    .object({
      type: z.literal('slack'),
      webhook_url: EnvString,
    })
    .strict(),
  z
    .object({
      type: z.literal('webhook'),
      url: EnvString,
      headers: z.record(z.string(), EnvString).prefault({}),
    })
    .strict(),
  z
    .object({
      type: z.literal('tui'),
    })
    .strict(),
  z
    .object({
      type: z.literal('macos'),
      sound: z.string().optional(), // macOS sound name, e.g. "Submarine", "Glass", "Ping"
    })
    .strict(),
  z
    .object({
      type: z.literal('dashboard'),
      host: z.string().default('127.0.0.1'),
      port: z.number().int().min(1).max(65535).default(4112),
      insecure_remote_bind: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('ios'),
      team_id: EnvString,
      key_id: EnvString,
      key_path: PathString,
      bundle_id: z.string(),
      production: z.boolean().default(true),
      interruption_level: z.enum(['passive', 'active', 'time-sensitive']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('stdio'),
    })
    .strict(),
]);
export type ApprovalProviderConfig = z.infer<typeof ApprovalProviderConfig>;

// Keep HitlProviderConfig as an alias for internal code that references it
export type HitlProviderConfig = ApprovalProviderConfig;

const PreviewToolName = z.string().regex(/^[^/*\s]+\/[^/*\s]+$/, 'Use an exact provider/tool name');

const PreviewField = z
  .object({
    label: z.string().min(1).max(100),
    path: z
      .string()
      .max(500)
      .regex(/^(?:\/(?:[^~]|~[01])*)?$/)
      .optional(),
    text_prefix: z.string().min(1).max(100).optional(),
    primary: z.boolean().default(false),
  })
  .strict()
  .refine(
    (field) => (field.path !== undefined) !== (field.text_prefix !== undefined),
    'Choose either path or text_prefix'
  );

export const ApprovalPreviewConfig = z
  .object({
    tool: PreviewToolName,
    args: z.record(z.string(), z.unknown()).prefault({}),
    args_from: z.record(z.string(), z.string().min(1)).prefault({}),
    fields: z.array(PreviewField).max(20).optional(),
    request_fields: z.array(PreviewField).max(20).optional(),
    timeout_ms: z.number().int().min(100).max(30000).default(5000),
    max_chars: z.number().int().min(100).max(50000).default(12000),
  })
  .strict();
export type ApprovalPreviewConfig = z.infer<typeof ApprovalPreviewConfig>;

export const ApprovalGrantsConfig = z
  .object({
    // Duration of an operator grant ("allow this tool…") when the approver doesn't pick one.
    default_duration_ms: z
      .number()
      .int()
      .positive()
      .default(15 * 60_000),
    // Hard cap on any operator grant. Permanent allows belong in config, not in a grant.
    max_duration_ms: z
      .number()
      .int()
      .positive()
      .default(24 * 60 * 60_000),
    // How long an approved plan (airlock/request_approval) stays redeemable.
    plan_ttl_ms: z
      .number()
      .int()
      .positive()
      .default(30 * 60_000),
    // How long an approved async call stays redeemable by the agent's retry.
    async_ttl_ms: z
      .number()
      .int()
      .positive()
      .default(30 * 60_000),
  })
  .strict();
export type ApprovalGrantsConfig = z.infer<typeof ApprovalGrantsConfig>;

export const ApprovalsConfig = z
  .object({
    provider: z
      .union([ApprovalProviderConfig, z.array(ApprovalProviderConfig)])
      .default({ type: 'stdio' }),
    timeout_ms: z.number().int().min(0).default(300000), // 5 minutes; 0 = no timeout
    // Requests from one agent arriving within this window are notified together and can be
    // approved with one "approve all". Parallel tool calls land within milliseconds of each other,
    // so a short window catches them while adding little latency to a lone sequential call.
    batch_window_ms: z.number().int().min(0).default(250),
    // sync: hold the tool call open until decided. async: answer "pending" immediately; the agent
    // retries (or calls airlock/await_approval) once approved. Per-agent `approval_mode` overrides.
    mode: z.enum(['sync', 'async']).default('sync'),
    grants: ApprovalGrantsConfig.prefault({}),
    previews: z.record(PreviewToolName, ApprovalPreviewConfig).prefault({}),
  })
  .strict();
export type ApprovalsConfig = z.infer<typeof ApprovalsConfig>;

export const SecurityConfig = z
  .object({
    blocked_hosts: z
      .array(z.string())
      .default([
        'localhost',
        '127.0.0.1',
        '0.0.0.0',
        '::1',
        '::ffff:127.0.0.1',
        '*.local',
        '10.*',
        '172.16.*',
        '172.17.*',
        '172.18.*',
        '172.19.*',
        '172.20.*',
        '172.21.*',
        '172.22.*',
        '172.23.*',
        '172.24.*',
        '172.25.*',
        '172.26.*',
        '172.27.*',
        '172.28.*',
        '172.29.*',
        '172.30.*',
        '172.31.*',
        '192.168.*',
        '169.254.*',
        'fc00:*',
        'fd00:*',
        'fe80:*',
      ]),
    allowed_local: z.array(z.string()).default([]),
    // Gateway-wide default resource safeties. Per-agent `limits` overrides these field-by-field.
    limits: LimitsConfig.optional(),
  })
  .strict();
export type SecurityConfig = z.infer<typeof SecurityConfig>;

export const AuditConfig = z
  .object({
    db_path: PathString.default('./audit.db'),
    /** Retention period in days. Set to `0` to keep audit, approval, and grant history permanently. */
    retention_days: z.number().int().min(0).default(90),
    redact_fields: z
      .array(z.string())
      .default(['password', 'token', 'secret', 'key', 'authorization']),
    /**
     * Exact top-level argument keys to redact for specific tools (keyed by `provider/tool` or its
     * sanitized `provider_tool` form), in both direct calls and `airlock/request_approval` plans.
     */
    redact_tool_fields: z.record(z.string(), z.array(z.string())).optional(),
  })
  .strict();
export type AuditConfig = z.infer<typeof AuditConfig>;

export const ManagementApiConfig = z
  .object({
    enabled: z.boolean().default(false),
    api_secret: EnvString.optional(),
    host: z.string().default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(4113),
    insecure_remote_bind: z.boolean().default(false),
    expose_hook_api: z.boolean().default(true),
  })
  .strict();
export type ManagementApiConfig = z.infer<typeof ManagementApiConfig>;

// HTTP tools-API exposure mode (POST /agents/:id/tools/invoke):
//   'all'       — every agent gets the HTTP transport.
//   'none'      — no agent gets it; a hard kill-switch that overrides per-agent opt-ins.
//   'per-agent' — each agent's `expose_tools_api` (default false) decides.
// Legacy booleans are accepted: true → 'all', false → 'none'.
export const ToolsApiMode = z.enum(['all', 'none', 'per-agent']);
export type ToolsApiMode = z.infer<typeof ToolsApiMode>;
const ToolsApiModeConfig = z.preprocess(
  (v) => (v === true ? 'all' : v === false ? 'none' : v),
  ToolsApiMode
);

export const ServerConfig = z
  .object({
    port: z.number().int().min(1).max(65535).default(4111),
    host: z.string().default('127.0.0.1'),
    api_secret: EnvString.optional(),
    auth_required: z.boolean().default(false),
    require_agent_tokens: z.boolean().default(false),
    trusted_proxies: z.array(z.union([z.ipv4(), z.ipv6()])).optional(),
    allowed_origins: z.array(z.string()).default([]),
    expose_tools_api: ToolsApiModeConfig.default('per-agent'),
    management_api: ManagementApiConfig.prefault({}),
    // Deprecated compatibility aliases. Runtime code must use management_api.
    expose_management_api: z.boolean().optional(),
    expose_hook_api: z.boolean().optional(),
  })
  .strict()
  .transform((server) => {
    const management_api = {
      ...server.management_api,
      ...(server.expose_management_api !== undefined
        ? { enabled: server.expose_management_api }
        : {}),
      ...(server.expose_hook_api !== undefined ? { expose_hook_api: server.expose_hook_api } : {}),
    };

    return {
      ...server,
      management_api,
    };
  });
export type ServerConfig = z.infer<typeof ServerConfig>;

export const LINT_RULE_IDS = [
  'dead-deny',
  'unused-profile',
  'unused-value-set',
  'unused-dimension',
  'empty-agent',
  'missing-env-ref',
  'unresolvable-ref',
  'unallocated-tool',
  'dead-allow',
] as const;
export type LintRuleId = (typeof LINT_RULE_IDS)[number];

export const LintRuleIdConfig = z.enum(LINT_RULE_IDS);
export const LintRuleSeverityConfig = z.enum(['info', 'warn', 'error']);
export type LintRuleSeverity = z.infer<typeof LintRuleSeverityConfig>;

export const LintConfig = z
  .object({
    disable: z.array(LintRuleIdConfig).default([]),
    severity: z.partialRecord(LintRuleIdConfig, LintRuleSeverityConfig).prefault({}),
  })
  .strict();
export type LintConfig = z.infer<typeof LintConfig>;

// --- CLI backend config ---

export const CliParamConfig = z
  .object({
    type: z.enum(['string', 'number', 'boolean']),
    flag: z.string().regex(/^-/, 'Flag must start with a dash (e.g. -n, --verbose)').optional(),
    positional: z.boolean().default(false),
    required: z.boolean().default(false),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    description: z.string().optional(),
  })
  .strict();
export type CliParamConfig = z.infer<typeof CliParamConfig>;

export const CliCommandConfig = z
  .object({
    exec: z.string(),
    description: z.string().optional(),
    params: z.record(z.string(), CliParamConfig).prefault({}),
    cwd: PathString.optional(),
    /** Extra environment for this command, merged over the CLI-level `env`. */
    env: z.record(z.string(), EnvString).optional(),
    timeout: z.number().default(30),
  })
  .strict();
export type CliCommandConfig = z.infer<typeof CliCommandConfig>;

export const CliConfig = z
  .object({
    discovered: PathString.optional(),
    shell: PathString.optional(),
    cwd: PathString.optional(),
    /** Extra environment for every command of this CLI, discovered ones included. */
    env: z.record(z.string(), EnvString).optional(),
    /**
     * Whether commands inherit the gateway's whole environment, including the variables that hold
     * its own secrets. `false` gives them the safe allowlist stdio providers get, plus `env`. Set
     * per CLI only, so a discovered command file cannot turn inheritance back on.
     */
    inherit_env: z.boolean().default(false),
    max_output_bytes: z.number().default(30_000),
    commands: z.record(z.string(), CliCommandConfig).prefault({}),
  })
  .strict();
export type CliConfig = z.infer<typeof CliConfig>;

// --- OpenAPI backend config ---

export const ApiAuthConfig = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bearer'), token: EnvString }).strict(),
  z.object({ type: z.literal('header'), name: z.string(), value: EnvString }).strict(),
]);
export type ApiAuthConfig = z.infer<typeof ApiAuthConfig>;

export const ApiConfig = z
  .object({
    spec: PathString,
    base_url: z.string().optional(),
    auth: ApiAuthConfig.optional(),
    include: z.array(z.string()).optional(),
    exclude: z.array(z.string()).optional(),
    timeout_ms: z.number().default(30000),
    max_response_bytes: z.number().default(1048576),
  })
  .strict();
export type ApiConfig = z.infer<typeof ApiConfig>;

export const SandboxPresetConfig = SandboxOverrideConfig;
export type SandboxPresetConfig = z.infer<typeof SandboxPresetConfig>;

type SandboxFilesystemOverride = z.infer<typeof SandboxFilesystemOverrideConfig>;
type SandboxNetworkOverride = z.infer<typeof SandboxNetworkOverrideConfig>;

// Layering rules shared by presets and overrides: a field the layer sets replaces `allow_*` and
// appends to `deny_*`; a field it leaves out keeps the value underneath.
function layerFilesystem<T extends SandboxFilesystemOverride>(
  base: T,
  layer: SandboxFilesystemOverride
): T {
  return {
    ...base,
    ...(layer.allow_write !== undefined ? { allow_write: layer.allow_write } : {}),
    ...(layer.allow_read !== undefined ? { allow_read: layer.allow_read } : {}),
    ...(layer.deny_read !== undefined
      ? { deny_read: [...(base.deny_read ?? []), ...layer.deny_read] }
      : {}),
    ...(layer.deny_write !== undefined
      ? { deny_write: [...(base.deny_write ?? []), ...layer.deny_write] }
      : {}),
  };
}

function layerNetwork<T extends SandboxNetworkOverride>(base: T, layer: SandboxNetworkOverride): T {
  return {
    ...base,
    ...(layer.allowed_domains !== undefined ? { allowed_domains: layer.allowed_domains } : {}),
    ...(layer.denied_domains !== undefined
      ? { denied_domains: [...(base.denied_domains ?? []), ...layer.denied_domains] }
      : {}),
  };
}

/** Layer one sandbox override on top of another (presets, then explicit `sandbox`, …). */
export function mergeSandboxOverride(
  base: SandboxOverrideConfig,
  override: SandboxOverrideConfig
): SandboxOverrideConfig {
  const filesystem = override.filesystem
    ? layerFilesystem(base.filesystem ?? {}, override.filesystem)
    : base.filesystem;
  const network = override.network
    ? layerNetwork(base.network ?? {}, override.network)
    : base.network;
  return {
    ...(filesystem ? { filesystem } : {}),
    ...(network ? { network } : {}),
  };
}

function applySandboxPresetsToConfig<
  T extends { sandbox_presets?: string[]; sandbox?: SandboxOverrideConfig },
>(value: T, sandboxPresets: Record<string, SandboxPresetConfig>): T {
  const presetNames = value.sandbox_presets ?? [];
  if (presetNames.length === 0) return value;

  let merged: SandboxOverrideConfig = {};
  for (const presetName of presetNames) {
    const preset = sandboxPresets[presetName];
    if (preset) merged = mergeSandboxOverride(merged, preset);
  }

  if (value.sandbox) {
    merged = mergeSandboxOverride(merged, value.sandbox);
  }

  return {
    ...value,
    sandbox: merged,
  };
}

function applySandboxPresetsToAgent(
  agent: AgentConfig,
  sandboxPresets: Record<string, SandboxPresetConfig>
): AgentConfig {
  let sandbox: SandboxConfig = { ...agent.sandbox };

  for (const presetName of sandbox.presets) {
    const preset = sandboxPresets[presetName];
    if (!preset) continue;
    sandbox = {
      ...sandbox,
      ...(preset.filesystem
        ? { filesystem: layerFilesystem(sandbox.filesystem, preset.filesystem) }
        : {}),
      ...(preset.network ? { network: layerNetwork(sandbox.network, preset.network) } : {}),
    };
  }

  return {
    ...agent,
    sandbox,
    tool_overrides: applySandboxPresetsToOverrides(agent.tool_overrides, sandboxPresets),
  };
}

function applySandboxPresetsToOverrides(
  toolOverrides: Record<string, ToolOverride>,
  sandboxPresets: Record<string, SandboxPresetConfig>
): Record<string, ToolOverride> {
  return Object.fromEntries(
    Object.entries(toolOverrides).map(([key, value]) => [
      key,
      applySandboxPresetsToConfig(value, sandboxPresets),
    ])
  );
}

// Profiles carry tool_overrides too; their presets are resolved here, like an agent's, so the
// `sandbox` they contribute through `extends` is already concrete when profiles are merged.
function applySandboxPresetsToProfile(
  profile: ProfileConfig,
  sandboxPresets: Record<string, SandboxPresetConfig>
): ProfileConfig {
  return {
    ...profile,
    tool_overrides: applySandboxPresetsToOverrides(profile.tool_overrides, sandboxPresets),
  };
}

export const GatewayConfig = z
  .object({
    providers: z.record(z.string(), ProviderConfig).prefault({}),
    value_sets: z.record(z.string(), ValueSetConfig).prefault({}),
    arg_dimensions: z.record(z.string(), ArgDimensionConfig).prefault({}),
    profiles: z.record(z.string(), ProfileConfig).prefault({}),
    // Optional profile that every agent inherits at lowest precedence, for DRY low-risk grants
    // (e.g. self-inspection tools). Injected at the front of each agent's `extends`, so an agent
    // can still override it (deny > ask > allow), and opt out entirely via `inherit_default: false`.
    // The named profile may itself `extends` a chain, so one entry composes many.
    default_profile: z.string().optional(),
    sandbox_presets: z.record(z.string(), SandboxPresetConfig).prefault({}),
    clis: z.record(z.string(), CliConfig).prefault({}),
    apis: z.record(z.string(), ApiConfig).prefault({}),
    agents: z.record(z.string(), AgentConfig).prefault({}),
    approvals: ApprovalsConfig.prefault({}),
    uploads: UploadsConfig.prefault({}),
    security: SecurityConfig.prefault({}),
    audit: AuditConfig.prefault({}),
    server: ServerConfig.prefault({}),
    lint: LintConfig.prefault({}),
  })
  .strict()
  .transform((config) => ({
    ...config,
    profiles: Object.fromEntries(
      Object.entries(config.profiles).map(([key, value]) => [
        key,
        applySandboxPresetsToProfile(value, config.sandbox_presets),
      ])
    ),
    agents: Object.fromEntries(
      Object.entries(config.agents).map(([key, value]) => [
        key,
        applyDefaultProfileToAgent(
          applySandboxPresetsToAgent(value, config.sandbox_presets),
          config.default_profile,
          config.profiles
        ),
      ])
    ),
  }));
export type GatewayConfig = z.infer<typeof GatewayConfig>;

// Prepend the top-level `default_profile` to an agent's `extends` so it resolves at lowest
// precedence and both the runtime resolver (applyProfiles) and the CLI `explain` path pick it up
// from one place. Skipped when: no default is configured, the agent opted out via
// `inherit_default: false`, the agent already extends it (avoid a duplicate in the extends tree),
// or the profile does not exist — the last case is surfaced as a single clear diagnostic by
// validateConfig rather than one confusing unknown-profile-ref per agent.
function applyDefaultProfileToAgent(
  agent: AgentConfig,
  defaultProfile: string | undefined,
  profiles: Record<string, ProfileConfig>
): AgentConfig {
  if (
    !defaultProfile ||
    !agent.inherit_default ||
    !profiles[defaultProfile] ||
    agent.extends.includes(defaultProfile)
  ) {
    return agent;
  }
  return { ...agent, extends: [defaultProfile, ...agent.extends] };
}
