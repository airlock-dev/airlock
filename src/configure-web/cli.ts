import { existsSync, readFileSync, copyFileSync, statSync } from 'fs';
import { isIP } from 'net';
import { dirname, extname, join, normalize, sep } from 'path';
import { fileURLToPath } from 'url';
import { parseArgs } from 'util';
import { createHttpServer } from '../security/http-server.js';
import { type FastifyInstance, type FastifyReply } from 'fastify';
import { parse as parseYaml } from 'yaml';
import type { Tool } from '@modelcontextprotocol/server';
import { AuditDb, type AuditEntry, type HitlQueueEntry } from '../audit/db.js';
import { buildAdapters } from '../backend/factory.js';
import {
  AuditConfig,
  GatewayConfig,
  McpServerConfig,
  ProviderConfig,
  getMcpConfigs,
  withEnvVarResolution,
  type GatewayConfig as ParsedGatewayConfig,
} from '../config/schema.js';
import { resolveProviderBearerFile } from '../config/provider-credentials.js';
import { rememberAllow } from '../config/mutator.js';
import { validateConfig, type ConfigDiagnostic } from '../config/loader.js';
import { applyProfiles } from '../config/profiles.js';
import { ClientPool } from '../pool/pool.js';
import { checkSuspiciousPatterns } from '../registry/sanitizer.js';
import { atomicWriteTextFileSync } from '../util/atomic-file.js';
import { VERSION } from '../version.js';
import { stringifyPreservingComments } from '../config/yaml-merge.js';
import {
  ChangeConflictError,
  ChangeValidationError,
  applyChanges,
  createAgentKey,
  hashAgentKey,
  parseChangeSet,
  previewChanges,
} from './changes.js';
import {
  assistantOptionsFromEnv,
  runAssistantTurn,
  type AssistantOptions,
  type AssistantToolEntry,
} from './assistant.js';

type PermissionKind = 'agent' | 'profile';
type RecommendedDecision = 'allow' | 'ask' | 'deny';
const LATEST_VERSION_CACHE_TTL_MS = 60 * 60 * 1000;
let latestVersionCache: { version: string; fetchedAt: number } | null = null;

interface WebState {
  configPath: string;
  providers: Record<string, EditableProvider>;
  agents: Record<string, EditableAgent>;
  profiles: Record<string, EditableProfile>;
  defaultProfile?: string;
  diagnostics: ConfigDiagnostic[];
}

interface EditableProvider {
  type: 'builtin' | 'stdio' | 'sse' | 'http';
  enabled: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  oauth?: boolean;
  bearerTokenFile?: string;
}

interface EditableAgent {
  extends: string[];
  allow: string[];
  ask: string[];
  deny: string[];
  hasToken: boolean;
  inheritDefault: boolean;
  approvalMode?: 'sync' | 'async';
  exec: { allow: string[]; ask: string[]; deny: string[] };
  http: { domainAllowlist: string[] };
}

interface EditableProfile {
  extends: string[];
  allow: string[];
  ask: string[];
  deny: string[];
}

interface SaveRulesBody {
  kind?: PermissionKind;
  id?: string;
  extends?: unknown;
  allow?: unknown;
  ask?: unknown;
  deny?: unknown;
}

interface EntityBody {
  kind?: PermissionKind;
  id?: string;
  baseId?: string;
  profileIds?: unknown;
}

interface ProviderBody {
  id?: string;
  type?: string;
  enabled?: unknown;
  command?: unknown;
  args?: unknown;
  env?: unknown;
  url?: unknown;
  headers?: unknown;
  oauth?: unknown;
  bearer_token_file?: unknown;
}

interface ToolEntry {
  name: string;
  provider: string;
  shortName: string;
  description: string;
  annotations: Tool['annotations'];
  tags: string[];
  suspiciousPatterns: string[];
  recommended: RecommendedDecision;
}

type ProviderRuntimeStatus = 'ok' | 'degraded' | 'down' | 'disabled';

interface ProviderStatusEntry {
  id: string;
  type: EditableProvider['type'];
  enabled: boolean;
  status: ProviderRuntimeStatus;
  toolCount: number;
  toolFingerprint: string;
  serverInfo?: { name: string; version: string };
  error?: string;
}

interface CommandCenterStatus {
  generatedAt: string;
  auditDbPath: string;
  providers: ProviderStatusEntry[];
  summary: {
    ok: number;
    down: number;
    disabled: number;
    tools: number;
    pendingApprovals: number;
  };
}

interface AuditLogQuery {
  agent?: string;
  tool?: string;
  since?: string;
  limit?: number;
}

interface AuditLogResult {
  dbPath: string;
  entries: AuditEntry[];
  pending: HitlQueueEntry[];
  error?: string;
}

interface ActivityEvent {
  id: string;
  kind: 'notification' | 'log';
  agentId: string;
  title: string;
  body: string;
  severity: 'info' | 'success' | 'warning' | 'error';
  createdAt: string;
}

interface ActivityResult {
  events: ActivityEvent[];
}

export interface ConfigureWebOptions {
  approvals?: {
    registerRoutes(app: FastifyInstance, configPath?: string): void;
  };
  remoteGateway?: RemoteGatewayOptions;
  /** OpenAI-compatible model for the policy assistant. Unset disables the assistant. */
  assistant?: AssistantOptions;
  /** Public base URL agents use to reach the gateway, for connection snippets. */
  publicGatewayUrl?: string;
  /** Bind host used by this UI listener; loopback binds reject non-loopback Host headers. */
  bindHost?: string;
}

export interface RemoteGatewayOptions {
  url: string;
  secret?: string;
}

const HELP = `
airlock configure-web - browser UI for profiles, agents, and allow/ask/deny lists

Usage:
  airlock configure-web [options]

Options:
  -c, --config <path>   Airlock config file (default: ./airlock.yaml)
  -p, --port <port>     Web UI port (default: 4177)
      --host <host>     Bind host (default: 127.0.0.1)
      --insecure-remote-bind
                         Allow binding the unauthenticated UI beyond loopback
      --public-url <url>  Gateway URL agents connect to, used in setup snippets
                         (default: AIRLOCK_PUBLIC_URL)
  -h, --help            Show this help

Policy assistant (optional): set AIRLOCK_ASSISTANT_BASE_URL, AIRLOCK_ASSISTANT_MODEL and
AIRLOCK_ASSISTANT_API_KEY to an OpenAI-compatible chat completions endpoint.
`;

const RUN_HELP = `
airlock run - browser command center for provider health and permissions

Usage:
  airlock run [options]

Options:
  -c, --config <path>   Airlock config file (default: ./airlock.yaml)
  -p, --port <port>     Web UI port (default: 4177)
      --host <host>     Bind host (default: 127.0.0.1)
      --insecure-remote-bind
                         Allow binding the unauthenticated UI beyond loopback
      --public-url <url>  Gateway URL agents connect to, used in setup snippets
                         (default: AIRLOCK_PUBLIC_URL)
  -h, --help            Show this help

Policy assistant (optional): set AIRLOCK_ASSISTANT_BASE_URL, AIRLOCK_ASSISTANT_MODEL and
AIRLOCK_ASSISTANT_API_KEY to an OpenAI-compatible chat completions endpoint.
`;

const DASHBOARD_HELP = `
airlock dashboard - standalone admin dashboard for a remote Airlock gateway

Usage:
  airlock dashboard [options]

Options:
  -c, --config <path>             Airlock config file (default: ./airlock.yaml)
  -p, --port <port>               Web UI port (default: 4177)
      --host <host>               Bind host (default: 127.0.0.1)
      --insecure-remote-bind      Allow binding the unauthenticated dashboard beyond loopback
      --gateway-url <url>         Gateway management API URL (default: http://127.0.0.1:4113)
      --gateway-secret <secret>   Gateway admin bearer token (default: AIRLOCK_GATEWAY_SECRET or AIRLOCK_API_SECRET)
      --public-url <url>          Gateway URL agents connect to, used in setup snippets
                                  (default: AIRLOCK_PUBLIC_URL)
  -h, --help                      Show this help

Policy assistant (optional): set AIRLOCK_ASSISTANT_BASE_URL, AIRLOCK_ASSISTANT_MODEL and
AIRLOCK_ASSISTANT_API_KEY to an OpenAI-compatible chat completions endpoint.
`;

export async function runCommandCenter(argv: string[]): Promise<void> {
  await runConfigureWeb(argv, 'run');
}

export async function runDashboard(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', short: 'c', default: './airlock.yaml' },
      port: { type: 'string', short: 'p', default: '4177' },
      host: { type: 'string', default: '127.0.0.1' },
      'gateway-url': { type: 'string', default: 'http://127.0.0.1:4113' },
      'gateway-secret': { type: 'string' },
      'insecure-remote-bind': { type: 'boolean', default: false },
      'public-url': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(DASHBOARD_HELP);
    process.exit(0);
  }

  const configPath = values.config ?? './airlock.yaml';
  const port = Number(values.port ?? '4177');
  const host = values.host ?? '127.0.0.1';
  const gatewayUrl = values['gateway-url'] ?? 'http://127.0.0.1:4113';
  const gatewaySecret =
    values['gateway-secret'] ??
    process.env['AIRLOCK_GATEWAY_SECRET'] ??
    process.env['AIRLOCK_API_SECRET'];

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid --port: ${values.port}`);
  }
  assertSafeWebBindHost(host, values['insecure-remote-bind'] === true);

  const app = createConfigureWebApp(configPath, {
    remoteGateway: { url: gatewayUrl, secret: gatewaySecret },
    assistant: assistantOptionsFromEnv(),
    publicGatewayUrl: values['public-url'] ?? process.env['AIRLOCK_PUBLIC_URL'],
    bindHost: host,
  });
  await app.listen({ host, port });
  console.log(`Airlock dashboard running at http://${host}:${port}`);
  console.log(`Editing ${configPath}`);
  console.log(`Gateway ${gatewayUrl}`);
}

export async function runConfigureWeb(
  argv: string[],
  entrypoint: 'configure-web' | 'run' = 'configure-web'
): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', short: 'c', default: './airlock.yaml' },
      port: { type: 'string', short: 'p', default: '4177' },
      host: { type: 'string', default: '127.0.0.1' },
      'insecure-remote-bind': { type: 'boolean', default: false },
      'public-url': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(entrypoint === 'run' ? RUN_HELP : HELP);
    process.exit(0);
  }

  const configPath = values.config ?? './airlock.yaml';
  const port = Number(values.port ?? '4177');
  const host = values.host ?? '127.0.0.1';

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid --port: ${values.port}`);
  }
  assertSafeWebBindHost(host, values['insecure-remote-bind'] === true);

  const app = createConfigureWebApp(configPath, {
    assistant: assistantOptionsFromEnv(),
    publicGatewayUrl: values['public-url'] ?? process.env['AIRLOCK_PUBLIC_URL'],
    bindHost: host,
  });
  await app.listen({ host, port });
  console.log(`Airlock command center running at http://${host}:${port}`);
  console.log(`Editing ${configPath}`);
}

export function assertSafeWebBindHost(host: string, insecureRemoteBind: boolean): void {
  if (insecureRemoteBind || isLoopbackBindHost(host)) return;
  throw new Error(
    '--host binds the unauthenticated Airlock web UI beyond loopback. Use --insecure-remote-bind only when the port is protected by a private network, tunnel, or authenticated reverse proxy.'
  );
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (normalized === 'localhost') return true;
  const ipVersion = isIP(normalized);
  if (ipVersion === 6) return normalized === '::1';
  if (ipVersion !== 4) return false;
  return Number(normalized.split('.')[0]) === 127;
}

function extractHostName(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end === -1 ? trimmed : trimmed.slice(0, end + 1);
  }
  const colon = trimmed.indexOf(':');
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

function isSensitiveWebPath(url: string): boolean {
  const path = url.split('?')[0] ?? url;
  return (
    path.startsWith('/api/') ||
    path === '/approve' ||
    path === '/deny' ||
    path === '/events' ||
    path.startsWith('/approval-preview/')
  );
}

function toToolEntry(tool: Tool | ToolEntry): ToolEntry {
  if (
    'provider' in tool &&
    typeof tool.provider === 'string' &&
    'shortName' in tool &&
    typeof tool.shortName === 'string' &&
    Array.isArray(tool.tags) &&
    Array.isArray(tool.suspiciousPatterns) &&
    typeof tool.recommended === 'string'
  ) {
    return {
      ...tool,
      description: tool.description ?? '',
    };
  }
  const provider = tool.name.split('/')[0] ?? '';
  const suspiciousPatterns = tool.description ? checkSuspiciousPatterns(tool.description) : [];
  return {
    name: tool.name,
    provider,
    shortName: tool.name.split('/').slice(1).join('/') || tool.name,
    description: tool.description ?? '',
    annotations: tool.annotations,
    tags: annotationTags(tool.annotations, suspiciousPatterns),
    suspiciousPatterns,
    recommended: recommendedDecision(tool.annotations, suspiciousPatterns),
  };
}

export function createConfigureWebApp(configPath: string, options: ConfigureWebOptions = {}) {
  const app = createHttpServer();
  const enforceLoopbackHost = !options.bindHost || isLoopbackBindHost(options.bindHost);

  // Guard the unauthenticated local UI against DNS rebinding (Host header validation on loopback
  // listeners) and cross-site browser CSRF (Sec-Fetch-Site / Origin checks on API & approval routes).
  app.addHook('onRequest', async (request, reply) => {
    const hostHeader = typeof request.headers.host === 'string' ? request.headers.host : undefined;
    if (enforceLoopbackHost && hostHeader && !isLoopbackBindHost(extractHostName(hostHeader))) {
      return reply.code(403).send({ error: 'Forbidden: invalid Host header' });
    }
    if (!isSensitiveWebPath(request.url)) return;

    const fetchSite = request.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
      return reply.code(403).send({ error: 'Forbidden: cross-site request blocked' });
    }
    const originHeader = request.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim() !== '') {
      if (originHeader === 'null' || !hostHeader) {
        return reply.code(403).send({ error: 'Forbidden: cross-origin request blocked' });
      }
      try {
        const originUrl = new URL(originHeader);
        if (originUrl.host.toLowerCase() !== hostHeader.trim().toLowerCase()) {
          return reply.code(403).send({ error: 'Forbidden: cross-origin request blocked' });
        }
      } catch {
        return reply.code(403).send({ error: 'Forbidden: invalid Origin header' });
      }
    }
  });

  const webRoot = findWebRoot();
  const assistant = options.assistant;
  let toolCache: { tools: ToolEntry[]; fetchedAt: number } | null = null;

  const loadTools = async (): Promise<{ tools: ToolEntry[]; errors?: string[] }> => {
    if (options.remoteGateway) {
      const remote = await remoteGatewayJson<{
        tools?: Array<Tool | ToolEntry>;
        errors?: string[];
      }>(options.remoteGateway, '/admin/tools');
      const tools = (remote.tools ?? [])
        .map(toToolEntry)
        .sort((a, b) => a.name.localeCompare(b.name));
      toolCache = { tools, fetchedAt: Date.now() };
      return { tools, ...(remote.errors ? { errors: remote.errors } : {}) };
    }
    const result = await discoverTools(configPath);
    toolCache = { tools: result.tools ?? [], fetchedAt: Date.now() };
    return result;
  };

  app.get('/', async (_request, reply) => {
    const index = webRoot ? join(webRoot, 'index.html') : undefined;
    if (!index || !existsSync(index)) {
      reply.type('text/html; charset=utf-8').send(CLASSIC_HTML);
      return;
    }
    reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-cache')
      .send(readFileSync(index));
  });

  app.get('/classic', async (_request, reply) => {
    reply.type('text/html; charset=utf-8').send(CLASSIC_HTML);
  });

  app.get('/assets/*', async (request, reply) => {
    const file = webRoot
      ? resolveWebAsset(webRoot, (request.params as { '*': string })['*'])
      : undefined;
    if (!file) {
      reply.code(404);
      return { error: 'Not found' };
    }
    reply
      .type(contentTypeFor(file))
      .header('cache-control', 'public, max-age=31536000, immutable')
      .send(readFileSync(file));
  });

  app.get('/api/state', (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return readState(configPath);
  });

  app.get('/api/meta', () => ({
    version: VERSION,
    publicGatewayUrl: options.publicGatewayUrl ?? null,
    remoteGateway: Boolean(options.remoteGateway),
    // Whether /approve, /deny and /events exist here. `airlock run` and `configure-web` read
    // pending requests from the audit DB but cannot decide them.
    approvals: Boolean(options.approvals || options.remoteGateway),
    assistant: assistant ? { enabled: true, model: assistant.model } : { enabled: false },
  }));

  app.post('/api/changes/preview', async (request, reply) => {
    try {
      return previewChanges(configPath, parseChangeSet(request.body));
    } catch (err) {
      reply.code(400);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.post('/api/changes/apply', async (request, reply) => {
    try {
      const body = (request.body ?? {}) as { ops?: unknown; version?: unknown };
      const result = applyChanges(
        configPath,
        parseChangeSet({ ops: body.ops }),
        typeof body.version === 'string' ? body.version : undefined
      );
      reply.header('cache-control', 'no-store');
      return { ...result, state: readState(configPath) };
    } catch (err) {
      if (err instanceof ChangeConflictError) reply.code(409);
      else reply.code(400);
      return {
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof ChangeValidationError ? { diagnostics: err.diagnostics } : {}),
      };
    }
  });

  app.post('/api/assistant/chat', async (request, reply) => {
    if (!assistant) {
      reply.code(404);
      return {
        error:
          'The assistant is not configured. Set AIRLOCK_ASSISTANT_BASE_URL and AIRLOCK_ASSISTANT_MODEL.',
      };
    }
    try {
      const body = (request.body ?? {}) as { messages?: unknown };
      return await runAssistantTurn(
        assistant,
        {
          configView: () => assistantConfigView(configPath),
          listTools: async (): Promise<AssistantToolEntry[]> => {
            const fresh = toolCache && Date.now() - toolCache.fetchedAt < 120_000;
            const tools = fresh ? toolCache!.tools : (await loadTools()).tools;
            return tools.map((tool) => ({
              name: tool.name,
              provider: tool.provider,
              description: tool.description,
              tags: tool.tags,
              recommended: tool.recommended,
            }));
          },
          preview: (ops) => previewChanges(configPath, ops),
        },
        body.messages as never
      );
    } catch (err) {
      reply.code(502);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.get('/api/status', async (_request, reply) => {
    try {
      if (options.remoteGateway) {
        return await readRemoteCommandCenterStatus(configPath, options.remoteGateway);
      }
      return await readCommandCenterStatus(configPath);
    } catch (err) {
      reply.code(500);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.get('/api/logs', async (request, reply) => {
    try {
      if (options.remoteGateway) {
        return await readRemoteAuditLogs(options.remoteGateway, parseAuditLogQuery(request.query));
      }
      return readAuditLogs(configPath, parseAuditLogQuery(request.query));
    } catch (err) {
      reply.code(500);
      return {
        dbPath: '',
        entries: [],
        pending: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  app.get('/api/activity', async (_request, reply) => {
    try {
      if (options.remoteGateway) {
        return await remoteGatewayJson<ActivityResult>(options.remoteGateway, '/activity');
      }
      return { events: [] };
    } catch (err) {
      reply.code(500);
      return { events: [], error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.get('/api/tools', async (_request, reply) => {
    try {
      return await loadTools();
    } catch (err) {
      reply.code(500);
      return { error: err instanceof Error ? err.message : String(err), tools: [] };
    }
  });

  if (options.remoteGateway) {
    registerRemoteGatewayRoutes(app, configPath, options.remoteGateway);
  } else if (options.approvals) {
    options.approvals.registerRoutes(app, configPath);
  } else {
    app.get('/api/grants', (request, reply) => {
      try {
        const { agent } = request.query as { agent?: string };
        const agentFilter = typeof agent === 'string' && agent.trim() ? agent.trim() : undefined;
        return readAuditGrants(configPath, agentFilter);
      } catch (err) {
        reply.code(500);
        return {
          grants: [],
          canRevoke: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    app.delete('/api/grants/:id', (request, reply) => {
      try {
        const { id } = request.params as { id: string };
        const revoked = revokeAuditGrant(configPath, id);
        if (!revoked) {
          reply.code(404);
          return { error: 'No active grant found' };
        }
        return { ok: true };
      } catch (err) {
        reply.code(500);
        return { error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  app.post('/api/rules', async (request, reply) => {
    try {
      const body = request.body as SaveRulesBody;
      return saveRules(configPath, body);
    } catch (err) {
      reply.code(400);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.post('/api/entities', async (request, reply) => {
    try {
      const body = request.body as EntityBody;
      return createEntity(configPath, body);
    } catch (err) {
      reply.code(400);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.post('/api/providers', async (request, reply) => {
    try {
      const body = request.body as ProviderBody;
      return upsertProvider(configPath, body);
    } catch (err) {
      reply.code(400);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.delete('/api/providers/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      return deleteProvider(configPath, id);
    } catch (err) {
      reply.code(400);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.delete('/api/entities/:kind/:id', async (request, reply) => {
    try {
      const { kind, id } = request.params as { kind: PermissionKind; id: string };
      return deleteEntity(configPath, kind, id);
    } catch (err) {
      reply.code(400);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  return app;
}

// Assets ship next to the compiled server (dist/web). Running from source with tsx, fall back to the
// repo's dist/web so `npm run build:web` once is enough to try the UI.
function findWebRoot(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, '../web'), join(here, '../../dist/web')]) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return undefined;
}

function resolveWebAsset(webRoot: string, relative: string): string | undefined {
  const assets = join(webRoot, 'assets');
  const file = normalize(join(assets, relative));
  if (!file.startsWith(assets + sep)) return undefined;
  try {
    return statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.json': 'application/json',
};

function contentTypeFor(file: string): string {
  return CONTENT_TYPES[extname(file)] ?? 'application/octet-stream';
}

// What the assistant may read: permission rules only. Keys, provider commands, URLs and env are
// left out because the model talks to a third-party endpoint.
export function assistantConfigView(configPath: string): unknown {
  const state = readState(configPath);
  const raw = readConfigObject(configPath);
  return {
    default_profile: typeof raw.default_profile === 'string' ? raw.default_profile : undefined,
    providers: Object.fromEntries(
      Object.entries(state.providers).map(([id, provider]) => [
        id,
        { type: provider.type, enabled: provider.enabled },
      ])
    ),
    profiles: state.profiles,
    agents: Object.fromEntries(
      Object.entries(state.agents).map(([id, agent]) => [
        id,
        {
          extends: agent.extends,
          allow: agent.allow,
          ask: agent.ask,
          deny: agent.deny,
          inherit_default: agent.inheritDefault,
          approval_mode: agent.approvalMode,
          exec: agent.exec,
          http: { domain_allowlist: agent.http.domainAllowlist },
          has_key: agent.hasToken,
        },
      ])
    ),
    diagnostics: state.diagnostics,
  };
}

export function readState(configPath: string): WebState {
  const parsed = readConfigObject(configPath);
  const validation = parseGatewayConfig(parsed);
  const config = validation.config;

  return {
    configPath,
    providers: toEditableProviders(asRecord(parsed.providers)),
    agents: toEditableAgents(asRecord(parsed.agents)),
    profiles: toEditableProfiles(asRecord(parsed.profiles)),
    defaultProfile: typeof parsed.default_profile === 'string' ? parsed.default_profile : undefined,
    diagnostics: config ? validateConfig(config) : validation.diagnostics,
  };
}

export async function readCommandCenterStatus(configPath: string): Promise<CommandCenterStatus> {
  const raw = readConfigObject(configPath);
  const editableProviders = toEditableProviders(asRecord(raw.providers));
  const statuses = new Map<string, ProviderStatusEntry>();
  const enabledProviders: Record<string, unknown> = {};

  for (const [id, provider] of Object.entries(editableProviders)) {
    statuses.set(id, {
      id,
      type: provider.type,
      enabled: provider.enabled,
      status: provider.enabled ? 'down' : 'disabled',
      toolCount: 0,
      toolFingerprint: '',
      error: provider.enabled ? 'Not checked yet' : undefined,
    });

    if (!provider.enabled) continue;
    const rawProvider = asRecord(raw.providers)[id];
    if (provider.type === 'builtin') {
      enabledProviders[id] = rawProvider;
      continue;
    }

    const parsedProvider = parseMcpProviderStatus(rawProvider);
    if (!parsedProvider.success) {
      const status = statuses.get(id);
      if (status) {
        status.status = 'down';
        status.error = parsedProvider.error;
      }
      continue;
    }
    enabledProviders[id] = parsedProvider.data;
  }

  const parsed = withEnvVarResolution(false, () =>
    GatewayConfig.parse({ ...raw, providers: enabledProviders })
  );
  const mcpConfigs = getMcpConfigs(parsed.providers);
  const pool = new ClientPool(mcpConfigs, {
    stdioStderr: 'ignore',
    healthCheck: false,
    retryFailedConnections: false,
  });

  try {
    await Promise.race([
      pool.initialize(),
      new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
    ]);

    const adapters = buildAdapters(parsed, pool);
    await Promise.all(
      adapters.map(async (adapter) => {
        const id = adapter.id.startsWith('builtin:')
          ? adapter.id.slice('builtin:'.length)
          : adapter.id.startsWith('mcp:')
            ? adapter.id.slice('mcp:'.length)
            : adapter.id;
        const status = statuses.get(id);
        if (!status) return;

        try {
          const tools = await withTimeout(
            adapter.listTools(),
            3_000,
            `${id}: timed out listing tools`
          );
          status.toolCount = tools.length;
          status.toolFingerprint = toolFingerprint(tools.map((tool) => tool.name));
          status.status = 'ok';
          status.error = undefined;
          const serverInfo = pool.getServerInfo(id);
          if (serverInfo) status.serverInfo = serverInfo;
        } catch (err) {
          status.status = 'down';
          status.error = err instanceof Error ? err.message : String(err);
        }
      })
    );

    for (const [id, mcpConfig] of Object.entries(mcpConfigs)) {
      const status = statuses.get(id);
      if (!status) continue;
      status.type = mcpConfig.type;
      status.serverInfo = pool.getServerInfo(id);
      if (!pool.isReady(id) && !status.error) {
        status.status = 'down';
        status.error = 'MCP provider is not connected';
      }
    }
  } finally {
    await pool.stop().catch(() => {});
  }

  const providers = Array.from(statuses.values()).sort((a, b) => a.id.localeCompare(b.id));
  const auditLogs = readAuditLogs(configPath, { limit: 1 });
  return {
    generatedAt: new Date().toISOString(),
    auditDbPath: parsed.audit.db_path,
    providers,
    summary: {
      ok: providers.filter((provider) => provider.status === 'ok').length,
      down: providers.filter((provider) => provider.status === 'down').length,
      disabled: providers.filter((provider) => provider.status === 'disabled').length,
      tools: providers.reduce((sum, provider) => sum + provider.toolCount, 0),
      pendingApprovals: auditLogs.pending.length,
    },
  };
}

export function readAuditLogs(configPath: string, query: AuditLogQuery = {}): AuditLogResult {
  const parsed = readConfigObject(configPath);
  const auditConfig = AuditConfig.parse(parsed.audit ?? {});
  const dbPath = auditConfig.db_path;

  if (dbPath === ':memory:' || !existsSync(dbPath)) {
    return { dbPath, entries: [], pending: [] };
  }

  const db = new AuditDb(dbPath);
  try {
    return {
      dbPath,
      entries: db.queryAudit(query),
      pending: db.getPendingHitl(),
    };
  } finally {
    db.close();
  }
}

export function readAuditGrants(
  configPath: string,
  agent?: string
): { grants: Record<string, unknown>[]; canRevoke: boolean } {
  const parsed = readConfigObject(configPath);
  const auditConfig = AuditConfig.parse(parsed.audit ?? {});
  const dbPath = auditConfig.db_path;
  if (dbPath === ':memory:' || !existsSync(dbPath)) {
    return { grants: [], canRevoke: true };
  }
  const db = new AuditDb(dbPath);
  try {
    const rows = db.getActiveGrants().filter((row) => !agent || row.agent_id === agent);
    const grants: Record<string, unknown>[] = [];
    for (const row of rows) {
      try {
        const scope = JSON.parse(row.scope) as Record<string, unknown>;
        grants.push({
          id: row.id,
          agentId: row.agent_id,
          scope,
          source: row.source,
          ...(row.label ? { label: row.label } : {}),
          ...(row.session_id ? { sessionId: row.session_id } : {}),
          ...(row.approval_id ? { approvalId: row.approval_id } : {}),
          createdAt: row.created_at,
          ...(row.expires_at ? { expiresAt: row.expires_at } : {}),
          ...(row.uses_remaining !== null ? { usesRemaining: row.uses_remaining } : {}),
        });
      } catch {
        // skip unreadable grant row
      }
    }
    return { grants, canRevoke: true };
  } finally {
    db.close();
  }
}

export function revokeAuditGrant(configPath: string, id: string): boolean {
  const parsed = readConfigObject(configPath);
  const auditConfig = AuditConfig.parse(parsed.audit ?? {});
  const dbPath = auditConfig.db_path;
  if (dbPath === ':memory:' || !existsSync(dbPath)) return false;
  const db = new AuditDb(dbPath);
  try {
    const existing = db.getGrantById(id);
    if (!existing || existing.revoked_at) return false;
    db.revokeGrant(id);
    return true;
  } finally {
    db.close();
  }
}

interface RemoteHealth {
  mcpHealth?: Record<string, 'ok' | 'degraded' | 'down'>;
  oauthHealth?: Record<string, { state?: string; reason?: string }>;
  credentialHealth?: Record<string, { state?: string; reason?: string }>;
  pendingApprovals?: number;
}

interface RemotePendingApproval {
  risk?: import('../risk.js').Risk;
  id: string;
  code: string;
  agentId?: string;
  agent_id?: string;
  tool: string;
  args: Record<string, unknown>;
  context?: { reason?: string; note?: string };
  kind?: 'call' | 'plan' | 'question' | 'result';
  mode?: 'sync' | 'async';
  tier?: 'read' | 'write' | 'destructive';
  provider?: string;
  escalated?: boolean;
  plan?: Array<{ tool: string; args: Record<string, unknown> }>;
  grantOptions?: Array<{
    scope: 'call' | 'tool' | 'tier' | 'provider' | 'profile';
    label: string;
    tier?: 'read' | 'write';
    profile?: string;
  }>;
  batchId?: string;
  batchCode?: string;
  status?: string;
  created_at?: string;
  createdAt?: string;
  expiresAt?: string;
}

async function readRemoteCommandCenterStatus(
  configPath: string,
  remoteGateway: RemoteGatewayOptions
): Promise<CommandCenterStatus> {
  const raw = readConfigObject(configPath);
  const config = withEnvVarResolution(false, () => GatewayConfig.parse(raw));
  const [health, served] = await Promise.all([
    remoteGatewayJson<RemoteHealth>(remoteGateway, '/health'),
    // Tool counts are a nicety; a gateway that can't list them still reports health.
    remoteGatewayJson<{ tools?: { name: string }[] }>(remoteGateway, '/admin/tools').catch(() => ({
      tools: [],
    })),
  ]);
  const mcpHealth = health.mcpHealth ?? {};
  const oauthHealth = health.oauthHealth ?? {};
  const credentialHealth = health.credentialHealth ?? {};
  const toolNamesByProvider = new Map<string, string[]>();
  for (const tool of served.tools ?? []) {
    const provider = tool.name.split('/')[0] ?? '';
    toolNamesByProvider.set(provider, [...(toolNamesByProvider.get(provider) ?? []), tool.name]);
  }
  const providers = Object.entries(config.providers).map(([id, provider]) => {
    const providerConfig = withEnvVarResolution(false, () => ProviderConfig.parse(provider));
    const type = providerConfig === 'builtin' ? 'builtin' : providerConfig.type;
    const enabled = providerConfig === 'builtin' ? true : providerConfig.enabled;
    const runtime = mcpHealth[id];
    const status: ProviderRuntimeStatus = !enabled
      ? 'disabled'
      : (runtime ?? (type === 'builtin' ? 'ok' : 'down'));
    const detailError =
      oauthHealth[id]?.reason ??
      credentialHealth[id]?.reason ??
      (status === 'down'
        ? 'Provider is down on the gateway'
        : status === 'degraded'
          ? 'Provider is degraded or awaiting OAuth sign-in'
          : undefined);
    return {
      id,
      type,
      enabled,
      status,
      toolCount: toolNamesByProvider.get(id)?.length ?? 0,
      toolFingerprint: toolFingerprint(toolNamesByProvider.get(id) ?? []),
      ...(detailError ? { error: detailError } : {}),
    } satisfies ProviderStatusEntry;
  });
  const ok = providers.filter((provider) => provider.status === 'ok').length;
  const down = providers.filter(
    (provider) => provider.status === 'down' || provider.status === 'degraded'
  ).length;
  const disabled = providers.filter((provider) => provider.status === 'disabled').length;

  return {
    generatedAt: new Date().toISOString(),
    auditDbPath: `gateway:${remoteGateway.url}`,
    providers,
    summary: {
      ok,
      down,
      disabled,
      tools: providers.reduce((sum, provider) => sum + provider.toolCount, 0),
      pendingApprovals: health.pendingApprovals ?? 0,
    },
  };
}

async function readRemoteAuditLogs(
  remoteGateway: RemoteGatewayOptions,
  query: AuditLogQuery = {}
): Promise<AuditLogResult> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  const suffix = params.toString() ? `?${params.toString()}` : '';
  const [entries, pending] = await Promise.all([
    remoteGatewayJson<AuditLogResult['entries']>(remoteGateway, `/audit${suffix}`),
    remoteGatewayJson<RemotePendingApproval[]>(remoteGateway, '/hitl/pending'),
  ]);
  return {
    dbPath: `gateway:${remoteGateway.url}`,
    entries,
    pending: pending.map((entry) => ({
      id: entry.id,
      code: entry.code,
      agent_id: entry.agent_id ?? entry.agentId ?? '',
      tool: entry.tool,
      args: JSON.stringify({
        ...(entry.args ?? {}),
        ...(entry.context ? { _airlock: entry.context } : {}),
      }),
      status: 'pending' as const,
      created_at: entry.created_at ?? entry.createdAt ?? new Date().toISOString(),
      ...(entry.kind ||
      entry.mode ||
      entry.tier ||
      entry.provider ||
      entry.escalated ||
      entry.plan ||
      entry.grantOptions ||
      entry.expiresAt ||
      entry.batchCode
        ? {
            meta: JSON.stringify({
              ...(entry.kind ? { kind: entry.kind } : {}),
              ...(entry.mode ? { mode: entry.mode } : {}),
              ...(entry.tier || entry.provider || entry.escalated !== undefined
                ? {
                    subject: {
                      ...(entry.tier ? { tier: entry.tier } : {}),
                      ...(entry.provider ? { provider: entry.provider } : {}),
                      ...(entry.risk ? { risk: entry.risk } : {}),
                      ...(entry.escalated !== undefined ? { escalated: entry.escalated } : {}),
                    },
                  }
                : {}),
              ...(entry.plan ? { plan: entry.plan } : {}),
              ...(entry.grantOptions ? { grantOptions: entry.grantOptions } : {}),
              ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
              ...(entry.batchCode ? { batchCode: entry.batchCode } : {}),
              ...(entry.batchId ? { batchId: entry.batchId } : {}),
            }),
          }
        : {}),
    })),
  };
}

function registerRemoteGatewayRoutes(
  app: FastifyInstance,
  configPath: string,
  remoteGateway: RemoteGatewayOptions
): void {
  app.post('/approval-preview/:id', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { id } = request.params as { id: string };
    try {
      const response = await remoteGatewayFetch(
        remoteGateway,
        '/approval-preview/' + encodeURIComponent(id),
        {
          method: 'POST',
          ...((request.body as { confirm?: boolean } | undefined)?.confirm === true
            ? { headers: { 'content-type': 'application/json' }, body: '{"confirm":true}' }
            : {}),
        }
      );
      return reply.code(response.status).send(await response.json());
    } catch {
      return reply.code(502).send({ error: 'Approval preview unavailable.' });
    }
  });
  app.get('/events', (_request, reply) => {
    const controller = new AbortController();
    reply.raw.once('close', () => controller.abort());

    void (async () => {
      const response = await remoteGatewayFetch(remoteGateway, '/events', {
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        reply.code(response.status || 502).send({ error: await remoteGatewayError(response) });
        return;
      }

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      });

      const reader = response.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      try {
        while (true) {
          const result = await reader.read();
          if (result.done) break;
          if (result.value) reply.raw.write(Buffer.from(result.value));
        }
      } catch {
        /* client closed */
      } finally {
        reply.raw.end();
      }
    })().catch((err) => {
      if (!reply.sent) {
        reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  app.post('/approve', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const code = typeof query.code === 'string' ? query.code : '';
    if (!code) return reply.code(400).send({ error: 'code is required' });

    // `remember=temporary` and `grant_*` become a grant on the gateway, so they travel with the
    // approval. `remember=always` edits the config this dashboard owns, which the gateway cannot:
    // it is checked first, kept off the forwarded request, and written only once the gateway has
    // accepted the approval, so a refused approval never leaves a permanent rule behind.
    const remember = typeof query.remember === 'string' ? query.remember : undefined;
    const persistRemember = remember !== undefined && remember !== 'temporary';
    let remembered: RemotePendingApproval | undefined;
    if (persistRemember) {
      const checked = await checkRememberAlways(remoteGateway, code, remember);
      if ('error' in checked) return reply.code(checked.status).send({ error: checked.error });
      remembered = checked.request;
    }

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (typeof value !== 'string') continue;
      if (persistRemember && key === 'remember') continue;
      params.set(key, value);
    }
    const reviewToken = (request.body as { reviewToken?: string } | undefined)?.reviewToken;
    const forwarded = await forwardRemoteDecision(remoteGateway, 'approve', params, reviewToken);
    if (forwarded.error) return reply.code(forwarded.status).send({ error: forwarded.error });

    if (remembered) {
      try {
        rememberAllow({
          configPath,
          agentId: remembered.agentId ?? remembered.agent_id ?? '',
          tool: remembered.tool,
          mode: 'always',
        });
      } catch (err) {
        return reply
          .code(500)
          .send({ error: err instanceof Error ? err.message : 'Failed to update config' });
      }
    }
    return reply.send({ ok: true });
  });

  app.post('/deny', async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const code = typeof query.code === 'string' ? query.code : '';
    if (!code) return reply.code(400).send({ error: 'code is required' });
    const forwarded = await forwardRemoteDecision(
      remoteGateway,
      'deny',
      new URLSearchParams({ code })
    );
    if (forwarded.error) return reply.code(forwarded.status).send({ error: forwarded.error });
    return reply.send({ ok: true });
  });

  app.get('/api/grants', async (request, reply) => {
    try {
      const { agent } = request.query as { agent?: string };
      const suffix = agent && agent.trim() ? `?agent=${encodeURIComponent(agent.trim())}` : '';
      const result = await remoteGatewayJson<{ grants?: Record<string, unknown>[] }>(
        remoteGateway,
        `/hitl/grants${suffix}`
      );
      return { grants: result.grants ?? [], canRevoke: true };
    } catch (err) {
      reply.code(502);
      return {
        grants: [],
        canRevoke: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  app.delete('/api/grants/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const response = await remoteGatewayFetch(
        remoteGateway,
        `/hitl/grants/${encodeURIComponent(id)}`,
        { method: 'DELETE' }
      );
      if (!response.ok) {
        return reply.code(response.status).send({ error: await remoteGatewayError(response) });
      }
      return reply.send({ ok: true });
    } catch (err) {
      return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/version', () => ({ version: VERSION }));
  app.get('/version/latest', async (_request, reply) => handleLatestVersion(reply));
}

// Same rules as the gateway's own dashboard: only `always` is persisted here, and only for a
// routine tool call that is still pending.
async function checkRememberAlways(
  remoteGateway: RemoteGatewayOptions,
  code: string,
  remember: string
): Promise<{ request: RemotePendingApproval } | { status: number; error: string }> {
  if (remember !== 'always') return { status: 400, error: 'Invalid remember mode' };
  let pending: RemotePendingApproval[];
  try {
    pending = await remoteGatewayJson<RemotePendingApproval[]>(remoteGateway, '/hitl/pending');
  } catch (err) {
    return { status: 502, error: err instanceof Error ? err.message : String(err) };
  }
  const request = pending.find((entry) => entry.code === code);
  if (!request) return { status: 404, error: 'No pending request found for code' };
  if ((request.kind ?? 'call') !== 'call' || request.escalated) {
    return { status: 400, error: 'Only a routine tool call can be remembered' };
  }
  if (request.tool.startsWith('event:')) {
    return {
      status: 400,
      error:
        'Event subscription approvals cannot be persisted as tool allow rules; add them under events.allow in airlock.yaml',
    };
  }
  return { request };
}

async function forwardRemoteDecision(
  remoteGateway: RemoteGatewayOptions,
  action: 'approve' | 'deny',
  params: URLSearchParams,
  reviewToken?: string
): Promise<{ status: number; error?: string }> {
  try {
    const response = await remoteGatewayFetch(remoteGateway, `/${action}?${params.toString()}`, {
      method: 'POST',
      ...(reviewToken
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewToken }) }
        : {}),
    });
    if (!response.ok) return { status: response.status, error: await remoteGatewayError(response) };
    return { status: 200 };
  } catch (err) {
    return { status: 502, error: err instanceof Error ? err.message : String(err) };
  }
}

async function remoteGatewayJson<T>(
  remoteGateway: RemoteGatewayOptions,
  path: string,
  init: RequestInit = {}
): Promise<T> {
  const response = await remoteGatewayFetch(remoteGateway, path, init);
  if (!response.ok) throw new Error(await remoteGatewayError(response));
  return (await response.json()) as T;
}

function remoteGatewayFetch(
  remoteGateway: RemoteGatewayOptions,
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (remoteGateway.secret) headers.set('Authorization', `Bearer ${remoteGateway.secret}`);
  const base = remoteGateway.url.endsWith('/') ? remoteGateway.url.slice(0, -1) : remoteGateway.url;
  return fetch(`${base}${path}`, { ...init, headers });
}

async function remoteGatewayError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    return body.error ?? `Gateway request failed with HTTP ${response.status}`;
  } catch {
    return `Gateway request failed with HTTP ${response.status}`;
  }
}

async function handleLatestVersion(
  reply: FastifyReply
): Promise<{ latest?: string; error?: string }> {
  const now = Date.now();
  if (latestVersionCache && now - latestVersionCache.fetchedAt < LATEST_VERSION_CACHE_TTL_MS) {
    return { latest: latestVersionCache.version };
  }

  try {
    const response = await fetch('https://registry.npmjs.org/airlock-bot/latest');
    const data = (await response.json()) as { version?: string };
    if (!data.version) throw new Error('Registry response did not include a version');
    latestVersionCache = { version: data.version, fetchedAt: now };
    return { latest: data.version };
  } catch {
    reply.code(502);
    return { error: 'Failed to fetch latest version' };
  }
}

export function saveRules(configPath: string, body: SaveRulesBody): WebState {
  const kind = parseKind(body.kind);
  const id = parseId(body.id);
  const doc = readConfigObject(configPath);
  const sectionName = kind === 'agent' ? 'agents' : 'profiles';
  const section = asMutableRecord(doc[sectionName]);
  const existing = asMutableRecord(section[id]);

  const nextAllow = parseStringArray(body.allow, 'allow');
  const nextAsk = parseStringArray(body.ask, 'ask');
  const nextDeny = parseStringArray(body.deny, 'deny');
  existing.extends = parseStringArray(body.extends, 'extends');
  existing.allow = nextAllow;
  existing.ask = nextAsk;
  existing.deny = nextDeny;
  if (kind === 'agent' && Array.isArray(existing.remember_allow)) {
    const allowSet = new Set(nextAllow);
    const askSet = new Set(nextAsk);
    const denySet = new Set(nextDeny);
    const filtered = existing.remember_allow.filter((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const tool = (entry as { tool?: unknown }).tool;
      if (typeof tool !== 'string') return false;
      return allowSet.has(tool) && !askSet.has(tool) && !denySet.has(tool);
    });
    if (filtered.length === 0) delete existing.remember_allow;
    else existing.remember_allow = filtered;
  }

  section[id] = existing;
  doc[sectionName] = section;
  writeValidatedConfig(configPath, doc);
  return readState(configPath);
}

export function toolFingerprint(toolNames: string[]): string {
  return toolNames.slice().sort().join('\n');
}

export function createEntity(configPath: string, body: EntityBody): WebState {
  const kind = parseKind(body.kind);
  const id = parseId(body.id);
  const doc = readConfigObject(configPath);
  const sectionName = kind === 'agent' ? 'agents' : 'profiles';
  const section = asMutableRecord(doc[sectionName]);

  if (section[id]) throw new Error(`${kind} "${id}" already exists`);

  const baseId = parseOptionalId(body.baseId);
  const base = baseId && section[baseId] ? structuredClone(section[baseId]) : undefined;
  const createdToken = kind === 'agent' ? createAgentKey() : undefined;

  if (kind === 'agent') {
    const agent = asMutableRecord(base);
    const profileIds = parseOptionalStringArray(body.profileIds, 'profileIds');
    delete agent.token;
    delete agent.token_sha256;
    agent.extends = profileIds ?? stringArray(agent.extends);
    agent.allow = stringArray(agent.allow);
    agent.ask = stringArray(agent.ask);
    agent.deny = stringArray(agent.deny);
    agent.token_sha256 = hashAgentKey(createdToken!);
    section[id] = agent;
  } else if (base) {
    section[id] = structuredClone(base);
  } else {
    section[id] = { extends: [], allow: [], ask: [], deny: [] };
  }

  doc[sectionName] = section;
  writeValidatedConfig(configPath, doc);
  return {
    ...readState(configPath),
    ...(createdToken ? { createdToken: { agentId: id, token: createdToken } } : {}),
  };
}

export function deleteEntity(configPath: string, kind: PermissionKind, id: string): WebState {
  const parsedKind = parseKind(kind);
  const parsedId = parseId(id);
  const doc = readConfigObject(configPath);
  const sectionName = parsedKind === 'agent' ? 'agents' : 'profiles';
  const section = asMutableRecord(doc[sectionName]);

  if (!section[parsedId]) throw new Error(`${parsedKind} "${parsedId}" does not exist`);
  delete section[parsedId];

  doc[sectionName] = section;
  writeValidatedConfig(configPath, doc);
  return readState(configPath);
}

export function upsertProvider(configPath: string, body: ProviderBody): WebState {
  const id = parseId(body.id);
  const type = parseProviderType(body.type);
  const doc = readConfigObject(configPath);
  const providers = asMutableRecord(doc.providers);
  const existing = asMutableRecord(providers[id]);
  const enabled =
    body.enabled === undefined ? providerEnabled(existing) : parseBoolean(body.enabled);

  if (type === 'builtin') {
    // Keep a built-in's other fields (instructions, ...) across a toggle, and only use the short
    // `exec: builtin` form when there is nothing else to keep.
    const rest =
      existing.type === 'builtin'
        ? removeUndefined({ ...existing, type: undefined, enabled: undefined })
        : {};
    providers[id] =
      enabled && Object.keys(rest).length === 0
        ? 'builtin'
        : removeUndefined({ ...rest, type, enabled: enabled ? undefined : false });
  } else if (type === 'stdio') {
    const command =
      typeof body.command === 'string' && body.command.trim()
        ? body.command.trim()
        : typeof existing.command === 'string'
          ? existing.command
          : '';
    if (!command) throw new Error('stdio providers require command');
    const env = parseOptionalStringMap(body.env, 'env');
    const resolvedEnv =
      env !== undefined ? (Object.keys(env).length > 0 ? env : undefined) : stringMap(existing.env);
    providers[id] = removeUndefined({
      ...existing,
      type,
      enabled: enabled ? undefined : false,
      command,
      args: parseOptionalStringArray(body.args, 'args') ?? stringArray(existing.args),
      env: resolvedEnv,
      url: undefined,
      headers: undefined,
      oauth: undefined,
      bearer_token_file: undefined,
      oauth_callback_mode: undefined,
      oauth_callback_url: undefined,
      oauth_callback_port: undefined,
      oauth_max_refresh_interval_ms: undefined,
      client_id: undefined,
      client_secret: undefined,
      client_credentials: undefined,
      request_timeout_ms: undefined,
      protocol_mode: undefined,
    });
  } else {
    const url =
      typeof body.url === 'string' && body.url.trim()
        ? body.url.trim()
        : typeof existing.url === 'string'
          ? existing.url
          : '';
    if (!url) throw new Error(`${type} providers require url`);
    const headers = parseOptionalStringMap(body.headers, 'headers');
    const resolvedHeaders =
      headers !== undefined
        ? Object.keys(headers).length > 0
          ? headers
          : undefined
        : stringMap(existing.headers);
    const bearerTokenFile =
      type === 'http'
        ? body.bearer_token_file !== undefined
          ? typeof body.bearer_token_file === 'string' && body.bearer_token_file.trim()
            ? body.bearer_token_file.trim()
            : undefined
          : typeof existing.bearer_token_file === 'string'
            ? existing.bearer_token_file
            : undefined
        : undefined;
    providers[id] = removeUndefined({
      ...existing,
      type,
      enabled: enabled ? undefined : false,
      url,
      headers: resolvedHeaders,
      command: undefined,
      args: undefined,
      env: undefined,
      oauth:
        type === 'http' ? (parseOptionalBoolean(body.oauth) ?? Boolean(existing.oauth)) : undefined,
      bearer_token_file: bearerTokenFile,
      ...(type === 'sse'
        ? {
            oauth_callback_mode: undefined,
            oauth_callback_url: undefined,
            oauth_callback_port: undefined,
            oauth_max_refresh_interval_ms: undefined,
            client_id: undefined,
            client_secret: undefined,
            client_credentials: undefined,
            request_timeout_ms: undefined,
            protocol_mode: undefined,
          }
        : {}),
    });
  }

  doc.providers = providers;
  writeValidatedConfig(configPath, doc);
  return readState(configPath);
}

export function deleteProvider(configPath: string, id: string): WebState {
  const parsedId = parseId(id);
  const doc = readConfigObject(configPath);
  const providers = asMutableRecord(doc.providers);
  if (!providers[parsedId]) throw new Error(`provider "${parsedId}" does not exist`);
  delete providers[parsedId];
  doc.providers = providers;
  writeValidatedConfig(configPath, doc);
  return readState(configPath);
}

export function recommendedDecision(
  annotations: Tool['annotations'],
  suspiciousPatterns: string[] = []
): RecommendedDecision {
  if (suspiciousPatterns.length > 0) return 'deny';
  if (annotations?.destructiveHint || annotations?.openWorldHint) return 'ask';
  return 'allow';
}

export function annotationTags(
  annotations: Tool['annotations'],
  suspiciousPatterns: string[] = []
): string[] {
  const tags: string[] = [];
  if (annotations?.readOnlyHint) tags.push('readonly');
  if (annotations?.destructiveHint) tags.push('destructive');
  if (annotations?.idempotentHint) tags.push('idempotent');
  if (annotations?.openWorldHint) tags.push('open-world');
  if (suspiciousPatterns.length > 0) tags.push('injection');
  return tags;
}

export async function discoverTools(
  configPath: string
): Promise<{ tools: ToolEntry[]; errors: string[] }> {
  const raw = readConfigObject(configPath);
  const rawProviders = asRecord(raw.providers);
  const validProviders: Record<string, unknown> = {};
  const errors: string[] = [];

  for (const [id, rawProvider] of Object.entries(rawProviders)) {
    if (rawProviderDisabled(rawProvider)) continue;
    if (rawProvider === 'builtin' || asRecord(rawProvider).type === 'builtin') {
      validProviders[id] = rawProvider;
      continue;
    }
    const parsedProvider = parseMcpProviderStatus(rawProvider);
    if (!parsedProvider.success) {
      errors.push(`${id}: ${parsedProvider.error}`);
      continue;
    }
    validProviders[id] = parsedProvider.data;
  }

  const parsed = withEnvVarResolution(false, () =>
    GatewayConfig.parse({ ...raw, providers: validProviders })
  );
  const mcpConfigs = getMcpConfigs(parsed.providers);
  const pool = new ClientPool(mcpConfigs, {
    stdioStderr: 'ignore',
    healthCheck: false,
    retryFailedConnections: false,
  });

  try {
    await Promise.race([
      pool.initialize(),
      new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
    ]);

    const adapters = buildAdapters(parsed, pool);
    const settled = await Promise.allSettled(
      adapters.map((adapter) =>
        withTimeout(adapter.listTools(), 8_000, `${adapter.id}: timed out listing tools`)
      )
    );
    const tools: ToolEntry[] = [];

    for (let i = 0; i < settled.length; i++) {
      const result = settled[i];
      const adapter = adapters[i];
      if (result.status === 'rejected') {
        errors.push(
          `${adapter.id}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
        );
        continue;
      }
      for (const tool of result.value) {
        tools.push(toToolEntry(tool));
      }
    }

    tools.sort((a, b) => a.name.localeCompare(b.name));
    return { tools, errors };
  } finally {
    await pool.stop().catch(() => {});
  }
}

function rawProviderDisabled(provider: unknown): boolean {
  return asRecord(provider).enabled === false;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function parseAuditLogQuery(query: unknown): AuditLogQuery {
  const input = asRecord(query);
  const result: AuditLogQuery = {};

  if (typeof input.agent === 'string' && input.agent.trim()) result.agent = input.agent.trim();
  if (typeof input.tool === 'string' && input.tool.trim()) result.tool = input.tool.trim();
  if (typeof input.since === 'string' && input.since.trim()) result.since = input.since.trim();
  if (typeof input.limit === 'string' && input.limit.trim()) {
    const limit = Number(input.limit);
    if (Number.isFinite(limit)) result.limit = Math.trunc(limit);
  }

  return result;
}

function parseMcpProviderStatus(
  provider: unknown
): { success: true; data: McpServerConfig } | { success: false; error: string } {
  try {
    const result = McpServerConfig.safeParse(provider);
    if (!result.success) {
      return {
        success: false,
        error: result.error.issues.map((issue) => issue.message).join('; '),
      };
    }
    // Validate bearer_token_file readability now so missing/invalid credential files surface
    // cleanly as provider errors rather than leaving status at "Not checked yet".
    resolveProviderBearerFile(result.data);
    return { success: true, data: result.data };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function readConfigObject(configPath: string): Record<string, unknown> {
  if (!existsSync(configPath)) throw new Error(`Config file not found: ${configPath}`);
  const raw = readFileSync(configPath, 'utf8');
  const parsed: unknown = parseYaml(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Config must be a YAML object: ${configPath}`);
  }
  return parsed as Record<string, unknown>;
}

function writeValidatedConfig(configPath: string, doc: Record<string, unknown>): void {
  const validation = parseGatewayConfig(doc);
  const errors = validation.diagnostics.filter((d) => d.level === 'error');
  if (!validation.config || errors.length > 0) {
    const message =
      errors.map((d) => `${d.agent ? `[${d.agent}] ` : ''}${d.message}`).join('\n') ||
      'Config did not pass schema validation';
    throw new Error(message);
  }

  const backupPath = configPath.replace(/\.ya?ml$/i, '') + '.bak';
  copyFileSync(configPath, backupPath);
  atomicWriteTextFileSync(
    configPath,
    stringifyPreservingComments(readFileSync(configPath, 'utf8'), doc)
  );
}

function parseGatewayConfig(doc: Record<string, unknown>): {
  config?: ParsedGatewayConfig;
  diagnostics: ConfigDiagnostic[];
} {
  try {
    const result = withEnvVarResolution(false, () => GatewayConfig.safeParse(doc));
    if (!result.success) {
      return {
        diagnostics: [
          {
            level: 'error',
            message: result.error.issues.map((issue) => issue.message).join('; '),
          },
        ],
      };
    }
    applyProfiles(result.data);
    return { config: result.data, diagnostics: validateConfig(result.data) };
  } catch (err) {
    return {
      diagnostics: [{ level: 'error', message: err instanceof Error ? err.message : String(err) }],
    };
  }
}

function toEditableAgents(input: Record<string, unknown>): Record<string, EditableAgent> {
  return Object.fromEntries(
    Object.entries(input).map(([id, value]) => {
      const agent = asRecord(value);
      return [
        id,
        {
          extends: stringArray(agent.extends),
          allow: stringArray(agent.allow),
          ask: stringArray(agent.ask),
          deny: stringArray(agent.deny),
          hasToken:
            (typeof agent.token === 'string' && agent.token.trim().length > 0) ||
            (typeof agent.token_sha256 === 'string' && agent.token_sha256.length > 0),
          inheritDefault: agent.inherit_default !== false,
          approvalMode:
            agent.approval_mode === 'sync' || agent.approval_mode === 'async'
              ? agent.approval_mode
              : undefined,
          exec: {
            allow: stringArray(asRecord(agent.exec).allow),
            ask: stringArray(asRecord(agent.exec).ask),
            deny: stringArray(asRecord(agent.exec).deny),
          },
          http: { domainAllowlist: stringArray(asRecord(agent.http).domain_allowlist) },
        },
      ];
    })
  );
}

function toEditableProviders(input: Record<string, unknown>): Record<string, EditableProvider> {
  const providers: Record<string, EditableProvider> = {};
  for (const [id, value] of Object.entries(input)) {
    if (value === 'builtin') {
      providers[id] = { type: 'builtin', enabled: true };
      continue;
    }

    const provider = asRecord(value);
    const type = parseProviderType(provider.type);
    const env = type === 'stdio' ? stringMap(provider.env) : undefined;
    const headers = type === 'http' || type === 'sse' ? stringMap(provider.headers) : undefined;
    providers[id] = {
      type,
      enabled: providerEnabled(provider),
      command: typeof provider.command === 'string' ? provider.command : undefined,
      args: stringArray(provider.args),
      ...(env ? { env } : {}),
      url: typeof provider.url === 'string' ? provider.url : undefined,
      ...(headers ? { headers } : {}),
      oauth: typeof provider.oauth === 'boolean' ? provider.oauth : undefined,
      bearerTokenFile:
        typeof provider.bearer_token_file === 'string' ? provider.bearer_token_file : undefined,
    };
  }
  return providers;
}

function toEditableProfiles(input: Record<string, unknown>): Record<string, EditableProfile> {
  return Object.fromEntries(
    Object.entries(input).map(([id, value]) => {
      const profile = asRecord(value);
      return [
        id,
        {
          extends: stringArray(profile.extends),
          allow: stringArray(profile.allow),
          ask: stringArray(profile.ask),
          deny: stringArray(profile.deny),
        },
      ];
    })
  );
}

function parseProviderType(value: unknown): EditableProvider['type'] {
  if (value === 'builtin' || value === 'stdio' || value === 'sse' || value === 'http') {
    return value;
  }
  throw new Error('provider type must be "builtin", "stdio", "sse", or "http"');
}

function parseKind(value: unknown): PermissionKind {
  if (value === 'agent' || value === 'profile') return value;
  throw new Error('kind must be "agent" or "profile"');
}

function parseId(value: unknown): string {
  if (typeof value !== 'string') throw new Error('id must be a string');
  const id = value.trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) {
    throw new Error('id may only contain letters, numbers, dots, underscores, and dashes');
  }
  return id;
}

function parseOptionalId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return parseId(value);
}

function parseBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  throw new Error('enabled must be a boolean');
}

function parseOptionalBoolean(value: unknown): boolean | undefined {
  return value === undefined ? undefined : parseBoolean(value);
}

function parseStringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array of strings`);
  }

  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error(`${name} must be an array of strings`);
    }
    const trimmed = item.trim();
    if (trimmed) result.push(trimmed);
  }

  return dedupe(result);
}

function parseOptionalStringArray(value: unknown, name: string): string[] | undefined {
  return value === undefined ? undefined : parseStringArray(value, name);
}

function parseOptionalStringMap(value: unknown, name: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be an object of string key/value pairs`);
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v !== 'string') {
      throw new Error(`${name}.${key} must be a string`);
    }
    result[key] = v;
  }
  return result;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function dedupe(values: string[]): string[] {
  return Array.from(new Set(values));
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asMutableRecord(value: unknown): Record<string, unknown> {
  return { ...asRecord(value) };
}

function providerEnabled(provider: Record<string, unknown>): boolean {
  return provider.enabled !== false;
}

function removeUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

export const CLASSIC_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Airlock Command Center</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f7f8fa;
      --panel: #ffffff;
      --ink: #1d2530;
      --muted: #647184;
      --line: #dce2ea;
      --blue: #2457d6;
      --green: #15804d;
      --amber: #946000;
      --red: #b42318;
      --shadow: 0 16px 42px rgba(30, 41, 59, 0.10);
    }
    * { box-sizing: border-box; }
    html {
      height: 100%;
      overflow: hidden;
    }
    body {
      margin: 0;
      height: 100%;
      overflow: hidden;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--ink);
    }
    button, input, select {
      box-sizing: border-box;
      font: inherit;
    }
    button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 34px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: #fff;
      color: var(--ink);
      cursor: pointer;
      line-height: 1;
      padding: 0 10px;
      vertical-align: middle;
    }
    button:hover { border-color: #aeb9c8; }
    button.primary {
      background: var(--blue);
      color: #fff;
      border-color: var(--blue);
    }
    .app {
      height: 100vh;
      overflow: hidden;
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
    }
    header {
      height: 64px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 0 20px;
      background: #fff;
      border-bottom: 1px solid var(--line);
    }
    h1 {
      margin: 0;
      font-size: 18px;
      letter-spacing: 0;
    }
    .subtle { color: var(--muted); }
    .top-actions, .row, .entity-actions, .toolbar, .rule-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .layout {
      min-height: 0;
      overflow: hidden;
      display: grid;
      grid-template-columns: 260px minmax(0, 1fr) 300px;
    }
    aside, .details {
      min-height: 0;
      padding: 16px;
      border-right: 1px solid var(--line);
      overflow: auto;
      background: #fbfcfe;
    }
    .details {
      border-right: 0;
      border-left: 1px solid var(--line);
    }
    main {
      min-width: 0;
      min-height: 0;
      padding: 18px;
      overflow: auto;
    }
    .section-title {
      margin: 18px 0 8px;
      font-size: 12px;
      text-transform: uppercase;
      color: var(--muted);
      letter-spacing: 0.08em;
    }
    .entity {
      width: 100%;
      justify-content: flex-start;
      margin-bottom: 6px;
      background: transparent;
      gap: 8px;
    }
    .entity.active {
      background: #eaf0ff;
      border-color: #b9c8ff;
      color: #173c9c;
    }
    .entity-issue-pill {
      margin-left: auto;
      min-width: 22px;
      min-height: 20px;
      padding: 0 7px;
      border-color: #f2c0bb;
      background: #fff0ee;
      color: var(--red);
      font-weight: 750;
      justify-content: center;
    }
    .surface-group {
      margin-bottom: 14px;
    }
    .status-grid {
      display: grid;
      grid-template-columns: repeat(5, minmax(120px, 1fr));
      gap: 10px;
    }
    .status-tile {
      min-width: 0;
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      box-shadow: var(--shadow);
    }
    .status-value {
      font-size: 24px;
      font-weight: 750;
      line-height: 1;
    }
    .status-value.runtime-ok { color: var(--green); }
    .status-value.runtime-down { color: var(--red); }
    .status-value.runtime-disabled { color: var(--muted); }
    .status-label {
      margin-top: 6px;
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }
    .provider-item {
      display: grid;
      grid-template-columns: minmax(170px, 1fr) 94px 82px 82px 64px 64px 64px;
      align-items: center;
      gap: 10px;
      padding: 12px;
      border-bottom: 1px solid var(--line);
    }
    .provider-item:last-child {
      border-bottom: 0;
    }
    .provider-name {
      min-width: 0;
      overflow-wrap: anywhere;
      font-size: 13px;
      font-weight: 650;
    }
    .provider-name span {
      display: block;
      color: var(--muted);
      font-size: 12px;
      font-weight: 500;
    }
    .provider-item.disabled .provider-name {
      color: var(--muted);
      text-decoration: line-through;
    }
    .provider-item button {
      min-width: 34px;
      padding: 0 8px;
    }
    .pill.provider-status-enabled {
      border-color: #b8dfca;
      background: #e8f6ef;
      color: var(--green);
      font-weight: 700;
    }
    .pill.provider-status-disabled {
      border-color: #f2c0bb;
      background: #fff0ee;
      color: var(--red);
      font-weight: 700;
    }
    .pill.runtime-ok {
      border-color: #b8dfca;
      background: #e8f6ef;
      color: var(--green);
      font-weight: 700;
    }
    .pill.runtime-down {
      border-color: #f2c0bb;
      background: #fff0ee;
      color: var(--red);
      font-weight: 700;
    }
    .pill.runtime-disabled {
      border-color: #d7dee8;
      background: #f2f5f8;
      color: var(--muted);
      font-weight: 700;
    }
    .pill.runtime-stale {
      border-color: #f1d99a;
      background: #fff4d6;
      color: var(--amber);
      font-weight: 700;
    }
    .stale-notice {
      padding: 10px 12px;
      border: 1px solid #f1d99a;
      border-radius: 8px;
      background: #fff8e1;
      color: #6a4400;
      font-size: 13px;
      font-weight: 650;
    }
    .activity-panel {
      display: grid;
      grid-template-rows: auto auto minmax(0, 1fr);
      gap: 10px;
      max-height: 440px;
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel);
      box-shadow: var(--shadow);
    }
    .activity-panel[hidden] {
      display: none;
    }
    .activity-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
    }
    .activity-header h3 {
      margin: 0 0 3px;
      font-size: 14px;
    }
    .log-toolbar {
      display: grid;
      grid-template-columns: repeat(4, minmax(100px, 1fr)) auto;
      gap: 8px;
    }
    .log-toolbar input, .log-toolbar select {
      min-height: 34px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 7px;
      padding: 0 10px;
      background: #fff;
      color: var(--ink);
    }
    .log-list {
      display: grid;
      gap: 8px;
      min-height: 0;
      max-height: 280px;
      overflow: auto;
      padding-right: 4px;
    }
    .log-row {
      display: grid;
      grid-template-columns: 172px minmax(120px, 180px) minmax(140px, 1fr) 104px;
      gap: 10px;
      padding: 10px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: #fbfcfe;
      font-size: 13px;
    }
    .log-row.pending {
      cursor: pointer;
      border-color: #f1d99a;
      background: #fffaf0;
    }
    .log-row.question {
      border-color: #c8d7ef;
      background: #f3f7ff;
    }
    .log-row.notification {
      border-color: #c8d7ef;
      background: #f7fbff;
    }
    .log-row.log {
      background: #fbfcfe;
    }
    .log-cell {
      min-width: 0;
      overflow-wrap: anywhere;
    }
    .approval-controls {
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .approval-controls label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--muted);
      font-size: 12px;
    }
    .approval-controls input {
      width: 14px;
      height: 14px;
    }
    .approval-actions {
      grid-column: 1 / -1;
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    button.approve {
      border-color: #b8dfca;
      background: #e8f6ef;
      color: var(--green);
      font-weight: 700;
    }
    button.deny {
      border-color: #f2c0bb;
      background: #fff0ee;
      color: var(--red);
      font-weight: 700;
    }
    .log-args {
      grid-column: 1 / -1;
      max-height: 112px;
      overflow: auto;
      margin: 0;
      padding: 8px;
      border: 1px solid var(--line);
      border-radius: 6px;
      background: #f5f7fb;
      color: var(--ink);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      white-space: pre-wrap;
    }
    .provider-list {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      box-shadow: var(--shadow);
    }
    .workspace {
      display: grid;
      gap: 14px;
    }
    .hero {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
    }
    .hero h2 {
      margin: 0 0 4px;
      font-size: 24px;
      letter-spacing: 0;
    }
    .toolbar {
      flex-wrap: wrap;
      padding: 12px;
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
    }
    .toolbar[hidden], .table[hidden] {
      display: none;
    }
    .toolbar input, .toolbar select, .details input {
      min-height: 34px;
      border: 1px solid var(--line);
      border-radius: 7px;
      padding: 0 10px;
      background: #fff;
      color: var(--ink);
    }
    .toolbar input { flex: 1 1 260px; min-width: 180px; }
    .table {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      box-shadow: var(--shadow);
    }
    .tool-row {
      display: grid;
      grid-template-columns: minmax(180px, 280px) minmax(0, 1fr) 236px;
      gap: 12px;
      align-items: start;
      padding: 12px;
      border-bottom: 1px solid var(--line);
    }
    .tool-row:last-child { border-bottom: 0; }
    .tool-name {
      min-width: 0;
      font-weight: 650;
      overflow-wrap: anywhere;
    }
    .provider {
      display: inline-block;
      margin-bottom: 4px;
      color: var(--muted);
      font-size: 12px;
    }
    .description {
      color: var(--muted);
      font-size: 13px;
      line-height: 1.35;
    }
    .description-content {
      position: relative;
      display: grid;
      gap: 7px;
      max-width: 78ch;
      overflow-wrap: anywhere;
    }
    .description-content.collapsed {
      max-height: 4.25rem;
      overflow: hidden;
    }
    .description-content.collapsed::after {
      position: absolute;
      right: 0;
      bottom: 0;
      left: 0;
      height: 28px;
      background: linear-gradient(180deg, rgba(255,255,255,0), var(--panel));
      content: "";
      pointer-events: none;
    }
    .description-content p,
    .description-content h4 {
      margin: 0;
    }
    .description-content h4 {
      color: var(--ink);
      font-size: 13px;
      font-weight: 750;
    }
    .description-content code {
      padding: 1px 4px;
      border: 1px solid var(--line);
      border-radius: 4px;
      background: #f5f7fb;
      color: var(--ink);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
    }
    .description-content strong {
      color: var(--ink);
      font-weight: 700;
    }
    .description-step {
      padding-left: 10px;
      border-left: 2px solid var(--line);
    }
    .description-toggle {
      height: 28px;
      margin-top: 8px;
      padding: 0 8px;
      color: #173c9c;
      font-size: 12px;
      font-weight: 650;
      background: #f7f9fd;
    }
    .tag-list {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 8px;
    }
    .tag {
      display: inline-flex;
      align-items: center;
      min-height: 22px;
      padding: 0 7px;
      border: 1px solid var(--line);
      border-radius: 999px;
      background: #fff;
      color: var(--muted);
      font-size: 11px;
      line-height: 1;
    }
    .tag-good {
      border-color: #b8dfca;
      background: #e8f6ef;
      color: var(--green);
    }
    .tag-warn {
      border-color: #f1d99a;
      background: #fff4d6;
      color: var(--amber);
    }
    .tag-danger {
      border-color: #f2c0bb;
      background: #fff0ee;
      color: var(--red);
    }
    .tag-recommended {
      border-style: dashed;
      font-weight: 650;
    }
    .rule-actions {
      justify-content: flex-end;
    }
    .rule-actions button {
      width: 52px;
      padding: 0;
    }
    .rule-actions button.active[data-decision="allow"] {
      border-color: var(--green);
      background: #e8f6ef;
      color: var(--green);
      font-weight: 700;
    }
    .rule-actions button.active[data-decision="ask"] {
      border-color: var(--amber);
      background: #fff4d6;
      color: var(--amber);
      font-weight: 700;
    }
    .rule-actions button.active[data-decision="deny"] {
      border-color: var(--red);
      background: #fff0ee;
      color: var(--red);
      font-weight: 700;
    }
    .rule-actions button.active.pattern-match {
      border-style: dashed;
      font-weight: 650;
    }
    .rule-actions button.active.pattern-match[data-decision="allow"] {
      border-color: #b8dfca;
      background: #f6fbf8;
      color: #4d7f63;
    }
    .rule-actions button.active.pattern-match[data-decision="ask"] {
      border-color: #f1d99a;
      background: #fffaf0;
      color: #8a6a19;
    }
    .rule-actions button.active.pattern-match[data-decision="deny"] {
      border-color: #f2c0bb;
      background: #fff8f7;
      color: #9b4a43;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      padding: 0 8px;
      border: 1px solid var(--line);
      border-radius: 999px;
      color: var(--muted);
      background: #fff;
      font-size: 12px;
    }
    .stack {
      display: grid;
      gap: 10px;
    }
    .panel {
      background: #fff;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 12px;
    }
    .panel h3 {
      margin: 0 0 10px;
      font-size: 14px;
    }
    .check {
      display: flex;
      gap: 8px;
      align-items: center;
      margin: 8px 0;
      color: var(--ink);
    }
    .check input { width: 16px; height: 16px; }
    .diagnostic {
      padding: 10px;
      border-radius: 7px;
      background: #fff7e6;
      color: #6a4400;
      font-size: 13px;
      line-height: 1.35;
    }
    .diagnostic.error {
      background: #fff0ee;
      color: var(--red);
    }
    .empty {
      padding: 30px;
      text-align: center;
      color: var(--muted);
    }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      z-index: 20;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 18px;
      background: rgba(15, 23, 42, 0.38);
    }
    .modal-backdrop.open {
      display: flex;
    }
    .modal {
      width: min(720px, 100%);
      max-height: min(760px, 92vh);
      display: grid;
      grid-template-rows: auto minmax(0, 1fr) auto;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      box-shadow: 0 28px 72px rgba(15, 23, 42, 0.28);
    }
    .modal-header, .modal-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 14px;
      border-bottom: 1px solid var(--line);
    }
    .modal-footer {
      justify-content: flex-start;
      border-top: 1px solid var(--line);
      border-bottom: 0;
      flex-wrap: wrap;
    }
    .modal-body {
      min-height: 0;
      overflow: auto;
      padding: 14px;
    }
    .form-grid {
      display: grid;
      gap: 12px;
    }
    .field {
      display: grid;
      gap: 6px;
    }
    .field label {
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }
    .field input, .field select {
      min-height: 36px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 7px;
      padding: 0 10px;
      background: #fff;
      color: var(--ink);
    }
    .profile-select-list {
      display: grid;
      gap: 6px;
      padding: 8px;
      border: 1px solid var(--line);
      border-radius: 7px;
      background: #fbfcfe;
    }
    .token-value {
      width: 100%;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
    }
    .modal-title {
      min-width: 0;
      overflow-wrap: anywhere;
      font-weight: 750;
    }
    .detail-label {
      margin: 12px 0 4px;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }
    @media (max-width: 1080px) {
      .layout { grid-template-columns: 220px minmax(0, 1fr); }
      .details { grid-column: 1 / -1; border-left: 0; border-top: 1px solid var(--line); }
      .status-grid { grid-template-columns: repeat(2, minmax(120px, 1fr)); }
      .log-toolbar { grid-template-columns: repeat(2, minmax(120px, 1fr)); }
      .log-row { grid-template-columns: 1fr 1fr; }
      .tool-row { grid-template-columns: minmax(160px, 240px) minmax(0, 1fr); }
      .rule-actions { grid-column: 1 / -1; justify-content: flex-start; }
    }
    @media (max-width: 720px) {
      header { height: auto; min-height: 64px; align-items: flex-start; flex-direction: column; padding: 12px; }
      .layout { grid-template-columns: 1fr; }
      aside { border-right: 0; border-bottom: 1px solid var(--line); }
      .tool-row { grid-template-columns: 1fr; }
      .hero { flex-direction: column; }
      .status-grid { grid-template-columns: 1fr; }
      .log-toolbar { grid-template-columns: 1fr; }
      .provider-item { grid-template-columns: 1fr 1fr; }
    }
  </style>
</head>
<body>
  <div class="app">
    <header>
      <div>
        <h1>Airlock Command Center</h1>
        <div id="configPath" class="subtle"></div>
      </div>
      <div class="top-actions">
        <button id="refreshStatus">Refresh Status</button>
        <button id="refreshLogs">Refresh Activity</button>
        <button id="refreshTools">Refresh Tools</button>
        <button id="saveRules" class="primary">Save</button>
      </div>
    </header>
    <div class="layout">
      <aside>
        <div class="surface-group">
          <div class="section-title" style="margin-top:0">System</div>
          <button id="viewActivity" class="entity">Activity</button>
          <button id="manageProviders" class="entity">Providers <span id="providerIssues" class="pill entity-issue-pill" hidden>0</span></button>
        </div>
        <div class="row">
          <div class="section-title">Agents</div>
          <button id="addAgent" title="Add agent">+</button>
        </div>
        <div id="agents"></div>
        <div class="row">
          <div class="section-title">Profiles</div>
          <button id="addProfile" title="Add profile">+</button>
        </div>
        <div id="profiles"></div>
      </aside>
      <main>
        <div class="workspace">
          <div class="hero">
            <div>
              <h2 id="activeTitle">Select an agent or profile</h2>
              <div id="activeMeta" class="subtle"></div>
            </div>
            <div class="entity-actions">
              <button id="addProvider" style="display:none">Add Provider</button>
              <button id="deleteEntity">Delete</button>
            </div>
          </div>
          <div id="statusGrid" class="status-grid"></div>
          <div id="staleNotice" class="stale-notice" hidden></div>
          <section id="activitySurface" class="activity-panel" hidden>
            <div class="activity-header">
              <div>
                <h3>Activity</h3>
                <div id="activityMeta" class="subtle"></div>
              </div>
              <div class="approval-controls row">
                <label><input type="checkbox" id="approvalNotifs"> Notifications</label>
                <label><input type="checkbox" id="approvalSound"> Sound</label>
                <span id="versionInfo" class="subtle"></span>
                <span id="pendingBadge" class="pill">pending 0</span>
              </div>
            </div>
            <div class="log-toolbar">
              <select id="logAgent"></select>
              <input id="logTool" placeholder="Tool">
              <input id="logSince" placeholder="Since ISO timestamp">
              <input id="logLimit" placeholder="Limit" value="50">
              <button id="applyLogFilters">Apply</button>
            </div>
            <div id="activityList" class="log-list"></div>
          </section>
          <div id="rulesToolbar" class="toolbar">
            <input id="search" type="search" placeholder="Search tools, endpoints, providers">
            <select id="providerFilter"></select>
            <select id="decisionFilter">
              <option value="all">All rules</option>
              <option value="allow">Allow</option>
              <option value="ask">Ask</option>
              <option value="deny">Deny</option>
              <option value="unset">Unset</option>
            </select>
            <button id="bulkAllow">Allow Visible</button>
            <button id="bulkAsk">Ask Visible</button>
            <button id="bulkDeny">Deny Visible</button>
            <button id="bulkClear">Clear Visible</button>
            <button id="resetRules">Reset Visible</button>
            <button id="recommendedRules">Set Visible Recommended</button>
            <button id="resetAllRules">Reset All to Config</button>
          </div>
          <div id="tools" class="table"></div>
        </div>
      </main>
      <section class="details">
        <div class="stack">
          <div class="panel">
            <h3>Summary</h3>
            <div id="summary" class="stack"></div>
          </div>
          <div class="panel" id="profilePanel">
            <h3>Inherited Profiles</h3>
            <div id="profileChecks"></div>
          </div>
          <div class="panel">
            <h3>Diagnostics</h3>
            <div id="diagnostics" class="stack"></div>
          </div>
        </div>
      </section>
    </div>
  </div>
  <div id="approvalModal" class="modal-backdrop">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="approvalModalTitle">
      <div class="modal-header">
        <div>
          <div id="approvalModalTitle" class="modal-title"></div>
          <div id="approvalModalMeta" class="subtle"></div>
        </div>
        <button id="approvalModalClose" title="Close">Close</button>
      </div>
      <div id="approvalModalBody" class="modal-body"></div>
      <div id="approvalModalFooter" class="modal-footer"></div>
    </div>
  </div>
  <div id="entityModal" class="modal-backdrop">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="entityModalTitle">
      <div class="modal-header">
        <div>
          <div id="entityModalTitle" class="modal-title"></div>
          <div id="entityModalMeta" class="subtle"></div>
        </div>
        <button id="entityModalClose" title="Close">Close</button>
      </div>
      <div id="entityModalBody" class="modal-body"></div>
      <div id="entityModalFooter" class="modal-footer"></div>
    </div>
  </div>
  <script>
    const state = {
      config: null,
      status: null,
      audit: { dbPath: '', entries: [], pending: [] },
      activityEvents: [],
      livePendingById: {},
      currentApprovalId: '',
      activityAgentId: '',
      auditFilters: { agent: '', tool: '', since: '', limit: '50' },
      tools: [],
      toolsLoaded: false,
      errors: [],
      activeKind: 'agent',
      activeId: '',
      createKind: '',
      drafts: {},
      descriptionExpanded: {},
      search: '',
      provider: 'all',
      decision: 'all',
      approvals: false
    };

    const el = (id) => document.getElementById(id);
    const keyFor = (kind, id) => kind + ':' + id;

    async function api(path, options) {
      const response = await fetch(path, {
        headers: { 'content-type': 'application/json' },
        ...options
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Request failed');
      return body;
    }

    async function loadState() {
      state.config = await api('/api/state');
      el('configPath').textContent = state.config.configPath;
      if (!state.activeId) {
        const firstAgent = Object.keys(state.config.agents)[0];
        const firstProfile = Object.keys(state.config.profiles)[0];
        if (firstAgent) {
          state.activityAgentId = firstAgent;
          state.auditFilters.agent = firstAgent;
          setActive('agent', firstAgent);
        }
        else if (firstProfile) setActive('profile', firstProfile);
      }
      hydrateDrafts();
      render();
    }

    async function refreshTools() {
      el('refreshTools').disabled = true;
      el('refreshTools').textContent = 'Refreshing...';
      try {
        const result = await api('/api/tools');
        state.tools = result.tools || [];
        state.toolsLoaded = true;
        state.errors = result.errors || [];
        render();
      } catch (error) {
        alert(error.message);
      } finally {
        el('refreshTools').disabled = false;
        el('refreshTools').textContent = 'Refresh Tools';
      }
    }

    async function refreshStatus() {
      el('refreshStatus').disabled = true;
      el('refreshStatus').textContent = 'Checking...';
      try {
        state.status = await api('/api/status');
        render();
      } catch (error) {
        alert(error.message);
      } finally {
        el('refreshStatus').disabled = false;
        el('refreshStatus').textContent = 'Refresh Status';
      }
    }

    async function refreshLogs() {
      el('refreshLogs').disabled = true;
      el('refreshLogs').textContent = 'Loading...';
      try {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(state.auditFilters)) {
          if (String(value || '').trim()) params.set(key, String(value).trim());
        }
        const [audit, activity] = await Promise.all([
          api('/api/logs' + (params.toString() ? '?' + params.toString() : '')),
          api('/api/activity')
        ]);
        state.audit = audit;
        state.activityEvents = Array.isArray(activity.events) ? activity.events : [];
        reconcileLivePendingWithSnapshot();
        render();
      } catch (error) {
        alert(error.message);
      } finally {
        el('refreshLogs').disabled = false;
        el('refreshLogs').textContent = 'Refresh Activity';
      }
    }

    function hydrateDrafts() {
      for (const [id, agent] of Object.entries(state.config.agents)) {
        const key = keyFor('agent', id);
        if (!state.drafts[key]) state.drafts[key] = clone(agent);
      }
      for (const [id, profile] of Object.entries(state.config.profiles)) {
        const key = keyFor('profile', id);
        if (!state.drafts[key]) state.drafts[key] = clone(profile);
      }
    }

    function clone(value) {
      return JSON.parse(JSON.stringify(value));
    }

    function currentDraft() {
      if (state.activeKind === 'providers' || state.activeKind === 'activity') return null;
      if (!state.activeId) return null;
      return state.drafts[keyFor(state.activeKind, state.activeId)];
    }

    function setActive(kind, id) {
      state.activeKind = kind;
      state.activeId = id || '';
      if (kind === 'agent') {
        state.activityAgentId = state.activeId;
        state.auditFilters.agent = state.activeId;
      }
      if (kind === 'activity') {
        state.activityAgentId = state.activityAgentId || firstAgentId();
        state.auditFilters.agent = state.activityAgentId;
        state.activeId = state.activityAgentId;
      }
      hydrateDrafts();
      render();
      if (kind === 'activity') refreshLogs().catch((error) => alert(error.message));
    }

    function render() {
      hydrateDrafts();
      renderProviderNav();
      renderEntities();
      renderProviderFilter();
      renderStatusGrid();
      renderStaleNotice();
      renderActivity();
      renderDetails();
      renderTools();
    }

    function renderStatusGrid() {
      const pending = pendingApprovals();
      const summary = state.status?.summary || { ok: 0, down: 0, disabled: 0, tools: state.tools.length, pendingApprovals: pending.length };
      el('statusGrid').innerHTML =
        statusTile(summary.ok, 'Providers OK', 'runtime-ok') +
        statusTile(summary.down, 'Providers Down', summary.down > 0 ? 'runtime-down' : '') +
        statusTile(summary.disabled, 'Disabled', 'runtime-disabled') +
        statusTile(summary.tools || state.tools.length, 'Tools Visible', '') +
        statusTile(pending.length, 'Pending Approvals', pending.length ? 'runtime-down' : '');
    }

    function statusTile(value, label, className) {
      return '<div class="status-tile">' +
        '<div class="status-value ' + escapeHtml(className) + '">' + escapeHtml(value) + '</div>' +
        '<div class="status-label">' + escapeHtml(label) + '</div>' +
      '</div>';
    }

    function renderStaleNotice() {
      const stale = staleProviders();
      el('staleNotice').hidden = stale.length === 0;
      el('staleNotice').textContent = stale.length
        ? 'Tool list stale: ' + stale.join(', ')
        : '';
    }

    function pendingApprovals(agentId = '') {
      const byId = new Map();
      for (const request of state.audit.pending || []) {
        const pending = normalizePending(request, false);
        if (pending.id && (!agentId || pending.agentId === agentId)) byId.set(pending.id, pending);
      }
      for (const request of Object.values(state.livePendingById || {})) {
        const pending = normalizePending(request, true);
        if (pending.id && (!agentId || pending.agentId === agentId) && !byId.has(pending.id)) {
          byId.set(pending.id, pending);
        }
      }
      return Array.from(byId.values());
    }

    function reconcileLivePendingWithSnapshot() {
      const snapshotIds = new Set(
        (state.audit.pending || [])
          .map((request) => normalizePending(request, false).id)
          .filter(Boolean)
      );
      for (const id of Object.keys(state.livePendingById || {})) {
        if (!snapshotIds.has(id)) delete state.livePendingById[id];
      }
    }

    function normalizePending(request, live) {
      const args = live ? request.args : parseArgs(request.args);
      const context = request.context || airlockContext(args);
      return {
        id: request.id || '',
        code: request.code || '',
        agentId: request.agentId || request.agent_id || '',
        tool: request.tool || '',
        args: stripAirlockContext(args),
        kind: request.kind || parseArgs(request.meta).kind,
        risk: request.risk || parseArgs(request.meta).subject?.risk,
        escalated: request.escalated || parseArgs(request.meta).subject?.escalated,
        context,
        status: request.status || 'pending',
        createdAt: request.createdAt || request.created_at || '',
        timeoutMs: request.timeoutMs || 0,
        live
      };
    }

    function parseArgs(value) {
      if (!value) return {};
      if (typeof value === 'object') return value;
      try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
      } catch {
        return { value: String(value) };
      }
    }

    function airlockContext(args) {
      const raw = args && typeof args === 'object' ? args._airlock : undefined;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
      const context = {};
      if (typeof raw.reason === 'string' && raw.reason.trim()) context.reason = raw.reason.trim();
      if (typeof raw.note === 'string' && raw.note.trim()) context.note = raw.note.trim();
      return context.reason || context.note ? context : undefined;
    }

    function stripAirlockContext(args) {
      if (!args || typeof args !== 'object' || Array.isArray(args) || !('_airlock' in args)) return args;
      const clean = { ...args };
      delete clean._airlock;
      return clean;
    }

    function renderActivity() {
      el('activitySurface').hidden = state.activeKind !== 'activity';
      renderActivityAgentFilter();
      const agentId = state.auditFilters.agent || state.activityAgentId || '';
      const pending = pendingApprovals(agentId);
      const entries = state.audit.entries || [];
      const activity = activityEvents(agentId);
      const rows = [
        ...pending.map(pendingRow),
        ...activity.map(activityRow),
        ...entries.map(auditRow)
      ];
      el('pendingBadge').textContent = 'pending ' + pending.length;
      el('activityMeta').textContent = state.audit.dbPath
        ? 'Activity events ' + activity.length + ' · Audit log: ' + state.audit.dbPath + (agentId ? ' · agent ' + agentId : '')
        : 'Audit log not loaded yet';
      el('activityList').innerHTML = rows.length
        ? rows.join('')
        : '<div class="empty">No recent activity.</div>';
      document.querySelectorAll('[data-pending-row]').forEach((row) => {
        row.addEventListener('click', (event) => {
          if (event.target.closest('[data-approval-action]')) return;
          openApprovalModal(row.dataset.id);
        });
      });
      el('activityList').querySelectorAll('[data-approval-action]').forEach((button) => {
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          actApproval(
            button.dataset.approvalAction,
            button.dataset.code,
            button.dataset.remember || '',
            button.dataset.duration || ''
          ).catch((error) => alert(error.message));
        });
      });
    }

    function activityEvents(agentId = '') {
      return (state.activityEvents || []).filter((event) => !agentId || event.agentId === agentId);
    }

    function renderActivityAgentFilter() {
      const agents = Object.keys(state.config.agents);
      if (!state.activityAgentId) state.activityAgentId = agents[0] || '';
      if (!state.auditFilters.agent) state.auditFilters.agent = state.activityAgentId;
      el('logAgent').innerHTML =
        '<option value="">All agents</option>' +
        agents.map((id) => '<option value="' + escapeHtml(id) + '">' + escapeHtml(id) + '</option>').join('');
      el('logAgent').value = state.auditFilters.agent;
    }

    function pendingRow(entry) {
      const question = isUserQuestion(entry);
      return '<div class="log-row pending' + (question ? ' question' : '') + '" data-pending-row data-id="' + escapeHtml(entry.id) + '" data-code="' + escapeHtml(entry.code) + '">' +
        '<div class="log-cell"><strong>' + escapeHtml(question ? 'pending question' : 'pending approval') + '</strong><br>' + escapeHtml(formatTime(entry.createdAt)) + '</div>' +
        '<div class="log-cell">' + escapeHtml(entry.agentId) + '</div>' +
        '<div class="log-cell">' + escapeHtml(question ? questionText(entry) : entry.tool) + '<br><span class="subtle">' + escapeHtml(question ? entry.tool : 'code ' + entry.code) + '</span></div>' +
        '<div class="log-cell"><span class="tag tag-warn">' + escapeHtml(entry.risk ? entry.risk.level+' risk' : question ? 'question' : entry.status) + '</span></div>' +
        '<pre class="log-args">' + escapeHtml(question ? questionPreview(entry) : approvalPreview(entry)) + '</pre>' +
        '<div class="approval-actions">' + approvalButtons(entry) + '</div>' +
      '</div>';
    }

    function approvalButtons(entry, inDetails = false) {
      const code = entry.code;
      const review = entry.kind === 'result';
      if (!state.approvals) return '';
      const approveLabel = review ? 'Share result' : isUserQuestion(entry) ? 'Confirm' : 'Approve';
      const remember = !review && !entry.escalated && !isUserQuestion(entry);
      const primary = (review || entry.risk?.confirm) && !inDetails ? '<button>Review</button>' :
        '<button class="approve" data-approval-action="approve" data-code="' + escapeHtml(code) + '"' + (review ? ' disabled' : '') + '>' + escapeHtml(approveLabel) + '</button>';
      return primary +
        (remember ? '<button class="approve" data-approval-action="approve" data-code="' + escapeHtml(code) + '" data-remember="temporary" data-duration="3600000">Allow 1h</button>' : '') +
        (remember ? '<button class="approve" data-approval-action="approve" data-code="' + escapeHtml(code) + '" data-remember="always">Always Allow</button>' : '') +
        '<button class="deny" data-approval-action="deny" data-code="' + escapeHtml(code) + '">' + (review ? 'Withhold' : 'Deny') + '</button>';
    }

    async function actApproval(action, code, remember, durationMs, reviewToken) {
      if (!code) return;
      const pending = findPendingApproval(code);
      const params = new URLSearchParams({ code });
      if (remember) params.set('remember', remember);
      if (durationMs) params.set('duration_ms', durationMs);
      const response = await fetch('/' + action + '?' + params.toString(), {
        method: 'POST', ...(reviewToken ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reviewToken }) } : {})
      });
      if (!response.ok) {
        let message = 'Approval request failed';
        try {
          const body = await response.json();
          message = body.error || message;
        } catch {
          message = await response.text();
        }
        throw new Error(message);
      }
      if (pending?.id) delete state.livePendingById[pending.id];
      closeApprovalModal();
      await Promise.all([refreshLogs(), refreshStatus()]);
      render();
    }

    function findPendingApproval(code) {
      const agentId = state.activeKind === 'activity' ? state.auditFilters.agent || '' : '';
      return pendingApprovals(agentId).find((entry) => entry.id === code || entry.code === code);
    }

    function openApprovalModal(id) {
      const pending = findPendingApproval(id);
      if (!pending) return;
      state.currentApprovalId = pending.id;
      const question = isUserQuestion(pending);
      el('approvalModalTitle').textContent = pending.risk ? pending.risk.level.toUpperCase()+' RISK · '+pending.tool+' · '+pending.risk.reasons.join(', ') : question ? questionText(pending) : pending.tool;
      el('approvalModalMeta').textContent = 'agent ' + pending.agentId + ' · code ' + pending.code;
      el('approvalModalBody').innerHTML =
        '<div id="approvalFetchedPreview" hidden></div>' +
        '<div class="detail-label">Status</div><div>' + escapeHtml(pending.status) + '</div>' +
        '<div class="detail-label">Created</div><div>' + escapeHtml(formatTime(pending.createdAt)) + '</div>' +
        (pending.timeoutMs ? '<div class="detail-label">Timeout</div><div>' + Math.round(pending.timeoutMs / 1000) + 's</div>' : '') +
        (requestReason(pending) ? '<div class="detail-label">Request reason</div><div>' + escapeHtml(requestReason(pending)) + '</div>' : '') +
        (requestNote(pending) ? '<div class="detail-label">Request note</div><div>' + escapeHtml(requestNote(pending)) + '</div>' : '') +
        (question ? '<div class="detail-label">Question</div><div>' + escapeHtml(questionText(pending)) + '</div>' : '') +
        (question && questionContext(pending) ? '<div class="detail-label">Context</div><div>' + escapeHtml(questionContext(pending)) + '</div>' : '') +
        '<div class="detail-label">Arguments</div><pre class="log-args">' + escapeHtml(prettyJson(pending.args)) + '</pre>';
      el('approvalModalFooter').innerHTML = approvalButtons(pending, true);
      el('approvalModal').classList.add('open');
      if (!question && state.approvals) loadApprovalPreview(pending.id, pending.kind === 'result');
      el('approvalModalFooter').querySelectorAll('[data-approval-action]').forEach((button) => {
        button.addEventListener('click', async () => {
          if(pending.risk?.confirm && button.dataset.approvalAction==='approve' && !button.dataset.reviewToken){
            button.disabled=true;
            try {
              const res=await fetch('/approval-preview/'+encodeURIComponent(pending.id),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({confirm:true})});
              const challenge=await res.json();
              if(!res.ok||!challenge.reviewToken) throw Error('Confirmation unavailable');
              button.dataset.reviewToken=challenge.reviewToken;
              for(let ms=challenge.delayMs;ms>0;ms-=1000){
                button.textContent='Confirm in '+Math.ceil(ms/1000)+'s';
                await new Promise(resolve=>setTimeout(resolve,Math.min(ms,1000)));
              }
              button.textContent='Confirm approval';
            } catch(error){alert(error.message)} finally {button.disabled=false}
            return;
          }
          const token = button.dataset.reviewToken;
          if (pending.risk?.confirm && token) {
            delete button.dataset.reviewToken;
            button.textContent = 'Approve';
          }
          button.disabled = true;
          try {
            await actApproval(
              button.dataset.approvalAction,
              button.dataset.code,
              button.dataset.remember || '',
              button.dataset.duration || '',
              token
            );
          } catch (error) {
            alert(error.message);
          } finally {
            button.disabled = false;
          }
        });
      });
    }

    function renderPreviewFields(fields) {
      const metadata = document.createElement('dl');
      metadata.style.cssText = 'display:grid;grid-template-columns:max-content minmax(0,1fr);gap:10px 20px;margin:0;white-space:normal';
      const primary = document.createElement('div');
      fields.forEach((field) => {
        const label = document.createElement(field.primary ? 'div' : 'dt');
        label.className = 'subtle';
        label.textContent = field.label;
        const value = document.createElement(field.primary ? 'div' : 'dd');
        value.style.cssText = 'margin:0;white-space:pre-wrap;overflow-wrap:anywhere';
        value.textContent = field.value;
        if (field.primary) {
          const block = document.createElement('div');
          block.style.cssText = 'margin-top:18px;padding-top:14px;border-top:1px solid var(--border);font-size:16px';
          block.append(label, value);
          primary.append(block);
        } else { metadata.append(label, value); }
      });
      const group = document.createElement('div');
      group.append(metadata, primary);
      return group;
    }

    async function loadApprovalPreview(id, review) {
      const target = el('approvalFetchedPreview');
      target.hidden = false;
      target.textContent = 'Loading fetched preview…';
      try {
        const response = await fetch('/approval-preview/' + encodeURIComponent(id), { method: 'POST' });
        if (state.currentApprovalId !== id || !target.isConnected) return;
        if (response.status === 404 && !review) { target.hidden = true; return; }
        const preview = await response.json();
        if (state.currentApprovalId !== id || !target.isConnected) return;
        if (!response.ok) throw new Error(preview.error || 'Preview unavailable.');
        if (preview.status === 'unavailable') {
          if (review) throw new Error('Held result unavailable.');
          target.hidden = true; return;
        }
        target.replaceChildren();
        if (preview.status === 'ready') {
          const content = document.createElement('div');
          content.className = 'log-args';
          content.style.fontFamily = 'inherit';
          content.style.fontSize = '14px';
          content.style.maxHeight = '40vh';
          content.style.overflow = 'auto';
          if (Array.isArray(preview.fields) && preview.fields.length) {
            content.append(renderPreviewFields(preview.fields));
          } else { content.style.whiteSpace = 'pre-wrap'; content.textContent = preview.text; }
          const provenance = document.createElement('div');
          provenance.className = 'subtle';
          provenance.textContent = review ? 'Result to share' : 'Fetched via ' + preview.tool + (preview.truncated ? ' · Truncated' : '');
          target.append(content, provenance);
          if (review && typeof preview.reviewToken === 'string') {
            const share = el('approvalModalFooter').querySelector('[data-approval-action="approve"]');
            share.dataset.reviewToken = preview.reviewToken;
            share.disabled = false;
          }
          if (Array.isArray(preview.requestedFields) && preview.requestedFields.length) {
            const heading = document.createElement('div');
            heading.className = 'subtle';
            heading.textContent = 'Requested action · From request arguments';
            heading.style.marginTop = '18px';
            target.append(heading, renderPreviewFields(preview.requestedFields));
          }
        } else {
          target.textContent = preview.message || 'Preview unavailable.';
        }
      } catch (error) {
        if (state.currentApprovalId === id && target.isConnected) {
          target.textContent = error.message || 'Preview unavailable.';
        }
      }
    }

    function closeApprovalModal() {
      el('approvalModal').classList.remove('open');
      state.currentApprovalId = '';
      el('approvalModalBody').replaceChildren();
      el('approvalModalFooter').replaceChildren();
    }

    function isUserQuestion(entry) {
      return entry.tool === 'airlock/ask_user';
    }

    function questionText(entry) {
      const value = entry.args?.question ?? entry.args?.title ?? entry.args?.message;
      return typeof value === 'string' && value.trim() ? value.trim() : 'Question from agent';
    }

    function questionContext(entry) {
      const value = entry.args?.context ?? entry.args?.reason;
      return typeof value === 'string' && value.trim() ? value.trim() : '';
    }

    function questionPreview(entry) {
      const lines = ['question: ' + questionText(entry)];
      const context = questionContext(entry);
      if (context) lines.push('context: ' + context);
      return lines.join('\\n');
    }

    function requestReason(entry) {
      const value = entry.context?.reason;
      return typeof value === 'string' && value.trim() ? value.trim() : '';
    }

    function requestNote(entry) {
      const value = entry.context?.note;
      return typeof value === 'string' && value.trim() ? value.trim() : '';
    }

    function approvalPreview(entry) {
      const lines = [];
      const reason = requestReason(entry);
      const note = requestNote(entry);
      if (reason) lines.push('request reason: ' + reason);
      if (note) lines.push('request note: ' + note);
      lines.push(prettyJson(entry.args));
      return lines.join('\\n');
    }

    function activityRow(event) {
      const tag = event.kind === 'notification' ? 'tag-warn' : resultTagClass(event.severity || 'info');
      return '<div class="log-row ' + escapeHtml(event.kind) + '">' +
        '<div class="log-cell"><strong>' + escapeHtml(event.kind) + '</strong><br>' + escapeHtml(formatTime(event.createdAt)) + '</div>' +
        '<div class="log-cell">' + escapeHtml(event.agentId || '') + '</div>' +
        '<div class="log-cell">' + escapeHtml(event.title || '') + '<br><span class="subtle">' + escapeHtml(event.body || '') + '</span></div>' +
        '<div class="log-cell"><span class="tag ' + tag + '">' + escapeHtml(event.severity || 'info') + '</span></div>' +
      '</div>';
    }

    function auditRow(entry) {
      return '<div class="log-row">' +
        '<div class="log-cell">' + escapeHtml(formatTime(entry.ts)) + '</div>' +
        '<div class="log-cell">' + escapeHtml(entry.agent_id) + '</div>' +
        '<div class="log-cell">' + escapeHtml(entry.tool) + '</div>' +
        '<div class="log-cell"><span class="tag ' + resultTagClass(entry.result) + '">' + escapeHtml(entry.result) + '</span>' + (entry.duration_ms ? '<br><span class="subtle">' + entry.duration_ms + 'ms</span>' : '') + '</div>' +
        '<pre class="log-args">' + escapeHtml(prettyJson(entry.args)) + (entry.error ? '\\nerror: ' + escapeHtml(entry.error) : '') + '</pre>' +
      '</div>';
    }

    function resultTagClass(result) {
      if (/denied|error|timeout|injection|canary/.test(String(result))) return 'tag-danger';
      if (String(result).includes('hitl')) return 'tag-warn';
      return 'tag-good';
    }

    function prettyJson(value) {
      if (value && typeof value === 'object') return JSON.stringify(value, null, 2);
      try {
        return JSON.stringify(JSON.parse(value), null, 2);
      } catch {
        return String(value || '');
      }
    }

    function formatTime(value) {
      if (!value) return '';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return value;
      return date.toLocaleString();
    }

    function firstAgentId() {
      return Object.keys(state.config?.agents || {})[0] || '';
    }

    function renderProviderNav() {
      el('manageProviders').classList.toggle('active', state.activeKind === 'providers');
      el('viewActivity').classList.toggle('active', state.activeKind === 'activity');
      const issues = providerIssueCount();
      const pill = el('providerIssues');
      pill.hidden = issues === 0;
      pill.textContent = String(issues);
      pill.title = issues === 1 ? '1 provider issue' : issues + ' provider issues';
    }

    function providerIssueCount() {
      if (!state.status?.summary) return 0;
      return (state.status.summary.down || 0) + (state.status.summary.disabled || 0);
    }

    function renderProvidersManager() {
      el('tools').innerHTML =
        '<div class="provider-list">' +
        Object.entries(state.config.providers).map(([id, provider]) => providerRow(id, provider)).join('') +
        '</div>';
      document.querySelectorAll('[data-provider-toggle]').forEach((button) => {
        button.addEventListener('click', () => toggleProvider(button.dataset.provider).catch((error) => alert(error.message)));
      });
      document.querySelectorAll('[data-provider-edit]').forEach((button) => {
        button.addEventListener('click', () => editProvider(button.dataset.provider).catch((error) => alert(error.message)));
      });
      document.querySelectorAll('[data-provider-delete]').forEach((button) => {
        button.addEventListener('click', () => deleteProvider(button.dataset.provider).catch((error) => alert(error.message)));
      });
    }

    function providerRow(id, provider) {
      const runtime = providerStatus(id);
      const stale = isProviderToolListStale(id);
      const disabled = provider.enabled ? '' : ' disabled';
      const toggleLabel = provider.enabled ? 'Disable' : 'Enable';
      const statusClass = provider.enabled ? 'provider-status-enabled' : 'provider-status-disabled';
      const runtimeClass = stale
        ? 'runtime-stale'
        : runtime
          ? 'runtime-' + runtime.status
          : 'runtime-disabled';
      const runtimeText = stale ? 'stale' : runtime ? runtime.status : provider.enabled ? 'unknown' : 'disabled';
      const tools = runtime ? String(runtime.toolCount) : '0';
      const server = runtime?.serverInfo ? runtime.serverInfo.name + ' ' + runtime.serverInfo.version : '';
      const title = stale ? 'Live tool names differ from the loaded tool table' : runtime?.error || server || runtimeText;
      return '<div class="provider-item' + disabled + '">' +
        '<div class="provider-name">' + escapeHtml(id) + '<span>' + escapeHtml(provider.type) + '</span></div>' +
        '<span class="pill ' + statusClass + '">' + (provider.enabled ? 'enabled' : 'disabled') + '</span>' +
        '<span class="pill ' + runtimeClass + '" title="' + escapeHtml(title) + '">' + escapeHtml(runtimeText) + '</span>' +
        '<span class="pill">' + escapeHtml(tools) + ' tools</span>' +
        '<button data-provider-toggle data-provider="' + escapeHtml(id) + '">' + toggleLabel + '</button>' +
        '<button data-provider-edit data-provider="' + escapeHtml(id) + '">Edit</button>' +
        '<button data-provider-delete data-provider="' + escapeHtml(id) + '">Del</button>' +
      '</div>';
    }

    function providerStatus(id) {
      return (state.status?.providers || []).find((provider) => provider.id === id);
    }

    function staleProviders() {
      if (!state.toolsLoaded || !state.status) return [];
      return state.status.providers
        .filter((provider) => isProviderToolListStale(provider.id))
        .map((provider) => provider.id);
    }

    function isProviderToolListStale(providerId) {
      const status = providerStatus(providerId);
      if (!state.toolsLoaded || !status || status.status !== 'ok') return false;
      return status.toolFingerprint !== loadedToolFingerprint(providerId);
    }

    function loadedToolFingerprint(providerId) {
      return state.tools
        .filter((tool) => tool.provider === providerId)
        .map((tool) => tool.name)
        .sort()
        .join('\\n');
    }

    function renderEntities() {
      el('agents').innerHTML = Object.keys(state.config.agents).map((id) => entityButton('agent', id)).join('');
      el('profiles').innerHTML = Object.keys(state.config.profiles).map((id) => entityButton('profile', id)).join('');
      document.querySelectorAll('[data-entity]').forEach((button) => {
        button.addEventListener('click', () => setActive(button.dataset.kind, button.dataset.id));
      });
    }

    function entityButton(kind, id) {
      const active = state.activeKind === kind && state.activeId === id ? ' active' : '';
      return '<button class="entity' + active + '" data-entity data-kind="' + kind + '" data-id="' + escapeHtml(id) + '">' + escapeHtml(id) + '</button>';
    }

    function renderProviderFilter() {
      const providers = Array.from(new Set(state.tools.map((tool) => tool.provider))).sort();
      el('providerFilter').innerHTML = '<option value="all">All providers</option>' + providers.map((provider) => '<option value="' + escapeHtml(provider) + '">' + escapeHtml(provider) + '</option>').join('');
      el('providerFilter').value = state.provider;
    }

    function renderDetails() {
      const draft = currentDraft();
      el('activeTitle').textContent =
        state.activeKind === 'providers'
          ? 'Providers'
          : state.activeKind === 'activity'
            ? 'Activity'
            : state.activeId || 'Select an agent or profile';
      el('activeMeta').textContent =
        state.activeKind === 'providers'
          ? 'Top-level tool sources'
          : state.activeKind === 'activity'
            ? 'Approval and audit history'
            : state.activeKind === 'agent'
              ? 'Agent allow/ask/deny policy'
              : 'Reusable profile allow/ask/deny policy';
      el('deleteEntity').style.display = state.activeKind === 'providers' ? 'none' : 'inline-flex';
      el('addProvider').style.display = state.activeKind === 'providers' ? 'inline-flex' : 'none';
      el('deleteEntity').style.display = state.activeKind === 'activity' ? 'none' : el('deleteEntity').style.display;
      el('deleteEntity').disabled = !state.activeId || state.activeKind === 'activity';
      el('profilePanel').style.display =
        state.activeKind === 'agent' || state.activeKind === 'profile' ? 'block' : 'none';

      if (!draft) {
        if (state.activeKind === 'providers') {
          const providers = Object.values(state.config.providers);
          const enabled = providers.filter((provider) => provider.enabled).length;
          const status = state.status?.summary || { ok: 0, down: 0, disabled: providers.length - enabled, tools: state.tools.length };
          const stale = staleProviders().length;
          el('summary').innerHTML =
            '<span class="pill">enabled ' + enabled + '</span>' +
            '<span class="pill runtime-ok">ok ' + status.ok + '</span>' +
            '<span class="pill runtime-down">down ' + status.down + '</span>' +
            '<span class="pill runtime-stale">stale ' + stale + '</span>' +
            '<span class="pill">tools ' + status.tools + '</span>';
        } else if (state.activeKind === 'activity') {
          const agentId = state.auditFilters.agent || '';
          el('summary').innerHTML =
            '<span class="pill">agent ' + escapeHtml(agentId || 'all') + '</span>' +
            '<span class="pill runtime-down">pending ' + pendingApprovals(agentId).length + '</span>' +
            '<span class="pill">entries ' + (state.audit.entries || []).length + '</span>';
        } else {
          el('summary').innerHTML = '<div class="empty">Nothing selected.</div>';
        }
        renderDiagnostics();
        return;
      }

      const denyCount = draft.deny.length;
      const tokenPill = state.activeKind === 'agent'
        ? '<span class="pill ' + (state.config.agents[state.activeId]?.hasToken ? 'tag-good' : 'tag-danger') + '">' + (state.config.agents[state.activeId]?.hasToken ? 'token set' : 'token missing') + '</span>'
        : '';
      el('summary').innerHTML =
        '<span class="pill">allow ' + draft.allow.length + '</span>' +
        '<span class="pill">ask ' + draft.ask.length + '</span>' +
        '<span class="pill">deny ' + denyCount + '</span>' +
        tokenPill;

      const profiles = Object.keys(state.config.profiles).filter(
        (id) => state.activeKind !== 'profile' || id !== state.activeId
      );
      el('profileChecks').innerHTML = profiles.length
        ? profiles.map((id) => {
            const checked = (draft.extends || []).includes(id) ? ' checked' : '';
            return '<label class="check"><input type="checkbox" data-profile="' + escapeHtml(id) + '"' + checked + '> ' + escapeHtml(id) + '</label>';
          }).join('')
        : '<div class="subtle">No profiles yet.</div>';
      document.querySelectorAll('[data-profile]').forEach((box) => {
        box.addEventListener('change', () => {
          const next = new Set(draft.extends || []);
          if (box.checked) next.add(box.dataset.profile);
          else next.delete(box.dataset.profile);
          draft.extends = Array.from(next);
          renderDetails();
        });
      });

      renderDiagnostics();
    }

    function renderDiagnostics() {
      const diagnostics = [...(state.config.diagnostics || [])];
      for (const error of state.errors) diagnostics.push({ level: 'warn', message: error });
      if (state.audit.error) diagnostics.push({ level: 'warn', message: state.audit.error });
      el('diagnostics').innerHTML = diagnostics.length
        ? diagnostics.map((d) => '<div class="diagnostic ' + escapeHtml(d.level) + '">' + escapeHtml((d.agent ? '[' + d.agent + '] ' : '') + d.message) + '</div>').join('')
        : '<div class="subtle">No diagnostics.</div>';
    }

    function renderTools() {
      const rulesVisible = state.activeKind !== 'providers' && state.activeKind !== 'activity';
      el('rulesToolbar').hidden = !rulesVisible;
      el('tools').hidden = state.activeKind === 'activity';
      if (state.activeKind === 'activity') return;
      if (state.activeKind === 'providers') {
        el('tools').hidden = false;
        renderProvidersManager();
        return;
      }
      const draft = currentDraft();
      if (!draft) {
        el('tools').innerHTML = '<div class="empty">Create or select an agent/profile to begin.</div>';
        return;
      }
      if (state.tools.length === 0) {
        el('tools').innerHTML = '<div class="empty">Refresh endpoints to load configured tools.</div>';
        return;
      }

      const visible = filteredTools();
      el('tools').innerHTML = visible.length
        ? visible.map((tool) => toolRow(tool, getDecisionMatch(draft, tool.name))).join('')
        : '<div class="empty">No tools match the current filters.</div>';

      document.querySelectorAll('[data-rule]').forEach((button) => {
        button.addEventListener('click', () => {
          setDecision(draft, button.dataset.tool, button.dataset.decision);
          render();
        });
      });
      document.querySelectorAll('[data-description-toggle]').forEach((button) => {
        button.addEventListener('click', () => {
          state.descriptionExpanded[button.dataset.tool] = !state.descriptionExpanded[button.dataset.tool];
          renderTools();
        });
      });
    }

    function filteredTools() {
      const draft = currentDraft();
      const query = state.search.trim().toLowerCase();
      return state.tools.filter((tool) => {
        const text = (tool.name + ' ' + (tool.description || '') + ' ' + (tool.tags || []).join(' ')).toLowerCase();
        if (query && !text.includes(query)) return false;
        if (state.provider !== 'all' && tool.provider !== state.provider) return false;
        if (state.decision !== 'all' && getDecision(draft, tool.name) !== state.decision) return false;
        return true;
      });
    }

    function toolRow(tool, match) {
      const decision = match.decision;
      const tags = tool.tags && tool.tags.length ? tool.tags : ['untagged'];
      const tagHtml = tags.map((tag) => '<span class="tag ' + tagClass(tag) + '">' + escapeHtml(tag) + '</span>').join('');
      const recommended = '<span class="tag tag-recommended ' + recommendedClass(tool.recommended) + '">recommended ' + escapeHtml(tool.recommended) + '</span>';
      const description = tool.description || 'No description';
      const expandable = descriptionIsExpandable(description);
      const expanded = Boolean(state.descriptionExpanded[tool.name]);
      const descriptionClass = expandable && !expanded ? ' collapsed' : '';
      const toggle = expandable
        ? '<button class="description-toggle" data-description-toggle data-tool="' + escapeHtml(tool.name) + '">' + (expanded ? 'Show less' : 'Show more') + '</button>'
        : '';
      return '<div class="tool-row">' +
        '<div class="tool-name"><span class="provider">' + escapeHtml(tool.provider) + '</span><br>' + escapeHtml(tool.shortName || tool.name) + '</div>' +
        '<div class="description"><div class="description-content' + descriptionClass + '">' + formatDescription(description) + '</div>' + toggle + '<div class="tag-list">' + tagHtml + recommended + '</div></div>' +
        '<div class="rule-actions">' +
          ruleButton(tool.name, 'allow', match) +
          ruleButton(tool.name, 'ask', match) +
          ruleButton(tool.name, 'deny', match) +
          ruleButton(tool.name, 'unset', match) +
        '</div>' +
      '</div>';
    }

    function descriptionIsExpandable(description) {
      return description.length > 260 || description.split(/\\r?\\n/).length > 3;
    }

    function formatDescription(description) {
      const text = String(description || '').trim();
      if (!text) return '<p>No description</p>';
      const normalized = normalizeDescription(text);
      return normalized.split(/\\n+/).map((line) => line.trim()).filter(Boolean).map(formatDescriptionLine).join('');
    }

    function normalizeDescription(text) {
      return text
        .replace(/\\r\\n/g, '\\n')
        .replace(/[ \\t]+\\n/g, '\\n')
        .replace(/\\n[ \\t]+/g, '\\n')
        .replace(/\\s+(#{1,4}\\s+)/g, '\\n$1')
        .replace(/(#{1,4}\\s+[A-Za-z][^#\\n]{0,80}?)\\s+(\\d+\\.\\s+)/g, '$1\\n$2')
        .replace(/([.!?])\\s+(\\d+\\.\\s+)/g, '$1\\n$2');
    }

    function formatDescriptionLine(line) {
      const heading = line.match(/^#{1,4}\\s+(.+)$/);
      if (heading) return '<h4>' + formatInline(heading[1]) + '</h4>';
      const step = line.match(/^\\d+\\.\\s+(.+)$/);
      if (step) return '<p class="description-step">' + formatInline(line) + '</p>';
      const bullet = line.match(/^[-*]\\s+(.+)$/);
      if (bullet) return '<p class="description-step">' + formatInline(line) + '</p>';
      return '<p>' + formatInline(line) + '</p>';
    }

    function formatInline(value) {
      return escapeHtml(value)
        .replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>')
        .replace(/\\x60([^\\x60]+)\\x60/g, '<code>$1</code>');
    }

    function tagClass(tag) {
      if (tag === 'destructive' || tag === 'injection') return 'tag-danger';
      if (tag === 'open-world') return 'tag-warn';
      if (tag === 'readonly' || tag === 'idempotent') return 'tag-good';
      return '';
    }

    function recommendedClass(decision) {
      if (decision === 'deny') return 'tag-danger';
      if (decision === 'ask') return 'tag-warn';
      return 'tag-good';
    }

    function ruleButton(tool, decision, activeMatch) {
      const active = decision === activeMatch.decision ? ' active' : '';
      const patternMatch = active && activeMatch.source === 'pattern' ? ' pattern-match' : '';
      const label = decision === 'unset' ? 'Clear' : decision;
      const title = activeMatch.source === 'pattern' && decision === activeMatch.decision
        ? decision + ' by ' + activeMatch.pattern + '. Click to add an exact rule.'
        : decision === activeMatch.decision && activeMatch.source === 'exact'
          ? decision + ' by exact rule.'
          : decision === 'unset'
            ? 'Clear exact rule for this tool.'
            : 'Set exact ' + decision + ' rule for this tool.';
      return '<button class="' + active + patternMatch + '" title="' + escapeHtml(title) + '" data-rule data-tool="' + escapeHtml(tool) + '" data-decision="' + decision + '">' + label + '</button>';
    }

    function getDecision(draft, tool) {
      return getDecisionMatch(draft, tool).decision;
    }

    function getDecisionMatch(draft, tool) {
      const deny = bestRuleMatch(draft.deny, tool);
      const ask = bestRuleMatch(draft.ask, tool);
      const allow = bestRuleMatch(draft.allow, tool);
      const denySpec = deny ? deny.specificity : -1;
      const askSpec = ask ? ask.specificity : -1;
      const allowSpec = allow ? allow.specificity : -1;
      const best = Math.max(denySpec, askSpec, allowSpec);
      if (best < 0) return { decision: 'unset', source: 'none' };
      if (denySpec === best) return decisionMatch('deny', deny, tool);
      if (askSpec === best) return decisionMatch('ask', ask, tool);
      return decisionMatch('allow', allow, tool);
    }

    function decisionMatch(decision, match, tool) {
      if (!match) return { decision, source: 'none' };
      return {
        decision,
        source: match.pattern === tool ? 'exact' : 'pattern',
        pattern: match.pattern
      };
    }

    function bestRuleMatch(patterns, tool) {
      let best = null;
      for (const pattern of patterns || []) {
        const score = ruleSpecificity(pattern, tool);
        if (score >= 0 && (!best || score > best.specificity)) best = { pattern, specificity: score };
      }
      return best;
    }

    function ruleSpecificity(pattern, tool) {
      if (pattern === tool) return pattern.length + 1;
      if (pattern.endsWith('/*')) {
        const prefix = pattern.slice(0, -1);
        return tool.startsWith(prefix) && !tool.slice(prefix.length).includes('/') ? prefix.length : -1;
      }
      if (pattern.endsWith('*')) {
        const prefix = pattern.slice(0, -1);
        return tool.startsWith(prefix) ? prefix.length : -1;
      }
      return -1;
    }

    function setDecision(draft, tool, decision) {
      draft.allow = draft.allow.filter((item) => item !== tool);
      draft.ask = draft.ask.filter((item) => item !== tool);
      draft.deny = draft.deny.filter((item) => item !== tool);
      if (decision === 'allow') draft.allow.push(tool);
      if (decision === 'ask') draft.ask.push(tool);
      if (decision === 'deny') draft.deny.push(tool);
    }

    function setVisible(decision) {
      const draft = currentDraft();
      if (!draft) return;
      for (const tool of filteredTools()) {
        setDecision(draft, tool.name, decision);
      }
      render();
    }

    function resetVisibleToCurrentConfig() {
      const draft = currentDraft();
      if (!draft) return;
      if (state.activeKind === 'providers' || !state.activeId) return;
      const section = state.activeKind === 'agent' ? state.config.agents : state.config.profiles;
      const source = section[state.activeId];
      if (!source) return;
      for (const tool of filteredTools()) {
        setDecision(draft, tool.name, getDecision(source, tool.name));
      }
      render();
    }

    function resetAllToCurrentConfig() {
      if (state.activeKind === 'providers' || !state.activeId) return;
      const section = state.activeKind === 'agent' ? state.config.agents : state.config.profiles;
      const source = section[state.activeId];
      if (!source) return;
      state.drafts[keyFor(state.activeKind, state.activeId)] = clone(source);
      render();
    }

    function setRecommended() {
      const draft = currentDraft();
      if (!draft) return;
      for (const tool of filteredTools()) {
        setDecision(draft, tool.name, tool.recommended);
      }
      render();
    }

    async function saveCurrent() {
      const draft = currentDraft();
      if (!draft) return;
      const body = {
        kind: state.activeKind,
        id: state.activeId,
        extends: draft.extends || [],
        allow: draft.allow,
        ask: draft.ask,
        deny: draft.deny
      };
      state.config = await api('/api/rules', { method: 'POST', body: JSON.stringify(body) });
      state.drafts = {};
      hydrateDrafts();
      render();
    }

    function openCreateModal(kind) {
      state.createKind = kind;
      renderCreateModal();
      el('entityModal').classList.add('open');
      setTimeout(() => el('entityId')?.focus(), 0);
    }

    function closeEntityModal() {
      el('entityModal').classList.remove('open');
      state.createKind = '';
    }

    function renderCreateModal() {
      const kind = state.createKind;
      const isAgent = kind === 'agent';
      const section = isAgent ? state.config.agents : state.config.profiles;
      const baseOptions = ['<option value="">Blank</option>'].concat(
        Object.keys(section).map((id) => '<option value="' + escapeHtml(id) + '">' + escapeHtml(id) + '</option>')
      ).join('');
      el('entityModalTitle').textContent = isAgent ? 'New agent' : 'New profile';
      el('entityModalMeta').textContent = isAgent ? 'Creates a bearer token and permission policy' : 'Creates a reusable permission policy';
      el('entityModalBody').innerHTML =
        '<div class="form-grid">' +
          '<div class="field"><label for="entityId">Id</label><input id="entityId" autocomplete="off" placeholder="' + (isAgent ? 'claude-code' : 'readonly') + '"></div>' +
          '<div class="field"><label for="entityBase">Start from</label><select id="entityBase">' + baseOptions + '</select></div>' +
          (isAgent ? profilePicker() : '') +
        '</div>';
      el('entityModalFooter').innerHTML =
        '<button id="entityCreate" class="primary">Create</button>' +
        '<button id="entityCancel">Cancel</button>';
      el('entityCreate').addEventListener('click', () => submitCreateEntity().catch((error) => alert(error.message)));
      el('entityCancel').addEventListener('click', closeEntityModal);
      el('entityId').addEventListener('keydown', (event) => {
        if (event.key === 'Enter') submitCreateEntity().catch((error) => alert(error.message));
      });
    }

    function profilePicker() {
      const profiles = Object.keys(state.config.profiles);
      if (profiles.length === 0) {
        return '<div class="field"><label>Profiles</label><div class="subtle">No profiles yet.</div></div>';
      }
      return '<div class="field"><label>Profiles</label><div class="profile-select-list">' +
        profiles.map((id) => '<label class="check"><input type="checkbox" data-create-profile="' + escapeHtml(id) + '"> ' + escapeHtml(id) + '</label>').join('') +
        '</div></div>';
    }

    async function submitCreateEntity() {
      const kind = state.createKind;
      const id = el('entityId').value.trim();
      if (!id) throw new Error('Id is required');
      const profileIds = Array.from(document.querySelectorAll('[data-create-profile]:checked')).map((box) => box.dataset.createProfile);
      const body = {
        kind,
        id,
        baseId: el('entityBase').value,
        profileIds
      };
      const result = await api('/api/entities', { method: 'POST', body: JSON.stringify(body) });
      state.config = result;
      state.drafts = {};
      setActive(kind, id);
      if (result.createdToken?.token) {
        showCreatedToken(result.createdToken.agentId, result.createdToken.token);
      } else {
        closeEntityModal();
      }
    }

    function showCreatedToken(agentId, token) {
      el('entityModalTitle').textContent = 'Agent token';
      el('entityModalMeta').textContent = agentId;
      el('entityModalBody').innerHTML =
        '<div class="form-grid">' +
          '<div class="field"><label for="createdToken">Bearer token</label><input id="createdToken" class="token-value" readonly value="' + escapeHtml(token) + '"></div>' +
          '<div class="field"><label>Header</label><input class="token-value" readonly value="Authorization: Bearer ' + escapeHtml(token) + '"></div>' +
        '</div>';
      el('entityModalFooter').innerHTML =
        '<button id="copyCreatedToken" class="primary">Copy Token</button>' +
        '<button id="copyCreatedHeader">Copy Header</button>' +
        '<button id="entityDone">Done</button>';
      el('copyCreatedToken').addEventListener('click', () => copyText(token));
      el('copyCreatedHeader').addEventListener('click', () => copyText('Authorization: Bearer ' + token));
      el('entityDone').addEventListener('click', closeEntityModal);
      el('createdToken').select();
    }

    async function copyText(value) {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return;
      }
      const textarea = document.createElement('textarea');
      textarea.value = value;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }

    async function addProvider() {
      const id = prompt('New provider id');
      if (!id) return;
      const type = prompt('Provider type: builtin, stdio, sse, or http', 'stdio');
      if (!type) return;
      const body = { id: id.trim(), type: type.trim(), enabled: true };
      await fillProviderFields(body);
      state.config = await api('/api/providers', { method: 'POST', body: JSON.stringify(body) });
      await Promise.all([refreshStatus(), refreshTools()]);
      render();
    }

    async function editProvider(id) {
      const provider = state.config.providers[id];
      if (!provider) return;
      const body = { id, type: provider.type, enabled: provider.enabled };
      await fillProviderFields(body, provider);
      state.config = await api('/api/providers', { method: 'POST', body: JSON.stringify(body) });
      await Promise.all([refreshStatus(), refreshTools()]);
      render();
    }

    async function toggleProvider(id) {
      const provider = state.config.providers[id];
      if (!provider) return;
      const body = { ...provider, id, enabled: !provider.enabled };
      state.config = await api('/api/providers', { method: 'POST', body: JSON.stringify(body) });
      await Promise.all([refreshStatus(), refreshTools()]);
      render();
    }

    async function deleteProvider(id) {
      if (!confirm('Delete provider "' + id + '"?')) return;
      state.config = await api('/api/providers/' + encodeURIComponent(id), { method: 'DELETE' });
      await Promise.all([refreshStatus(), refreshTools()]);
      render();
    }

    async function fillProviderFields(body, provider) {
      if (body.type === 'builtin') return;
      if (body.type === 'stdio') {
        const command = prompt('Command', provider?.command || '');
        if (command === null) throw new Error('Cancelled');
        const args = prompt('Args, one per line', (provider?.args || []).join('\\n'));
        if (args === null) throw new Error('Cancelled');
        body.command = command;
        body.args = args.split(/\\r?\\n/).map((item) => item.trim()).filter(Boolean);
        return;
      }
      if (body.type === 'sse' || body.type === 'http') {
        const url = prompt('URL', provider?.url || '');
        if (url === null) throw new Error('Cancelled');
        body.url = url;
        if (body.type === 'http') {
          body.oauth = confirm('Enable OAuth for this HTTP provider?');
        }
        return;
      }
      throw new Error('Provider type must be builtin, stdio, sse, or http');
    }

    async function deleteCurrent() {
      if (!state.activeId) return;
      if (!confirm('Delete ' + state.activeKind + ' "' + state.activeId + '"?')) return;
      state.config = await api('/api/entities/' + state.activeKind + '/' + encodeURIComponent(state.activeId), { method: 'DELETE' });
      state.drafts = {};
      state.activeId = '';
      await loadState();
    }

    function escapeHtml(value) {
      return String(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      }[char]));
    }

    function initApprovalSettings() {
      el('approvalNotifs').checked = localStorage.getItem('airlock:notifs') === 'true';
      el('approvalSound').checked = localStorage.getItem('airlock:sound') !== 'false';
      el('approvalNotifs').addEventListener('change', () => {
        localStorage.setItem('airlock:notifs', el('approvalNotifs').checked);
        if (el('approvalNotifs').checked && 'Notification' in window) Notification.requestPermission();
      });
      el('approvalSound').addEventListener('change', () => {
        localStorage.setItem('airlock:sound', el('approvalSound').checked);
      });
      if ('Notification' in window && el('approvalNotifs').checked) Notification.requestPermission();
    }

    function connectApprovalEvents() {
      if (!('EventSource' in window)) return;
      const events = new EventSource('/events');
      events.onmessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'new') {
          const request = message.request || {};
          if (request.id) {
            state.livePendingById[request.id] = request;
            notifyApproval(request);
            refreshLogs().catch(() => {});
            render();
          }
        }
        if (message.type === 'resolved') {
          if (message.id === state.currentApprovalId) closeApprovalModal();
          if (message.id) {
            delete state.livePendingById[message.id];
          } else if (message.code) {
            for (const [id, request] of Object.entries(state.livePendingById || {})) {
              if (request && request.code === message.code) delete state.livePendingById[id];
            }
          }
          refreshLogs().catch(() => {});
          refreshStatus().catch(() => {});
          render();
        }
        if (message.type === 'activity') {
          upsertActivityEvent(message.event);
          notifyActivity(message.event);
          render();
        }
      };
      events.onerror = () => {
        events.close();
      };
    }

    function notifyApproval(request) {
      if (!el('approvalNotifs').checked) return;
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const pending = normalizePending(request, true);
      const lines = ['agent: ' + pending.agentId, pending.code];
      const reason = requestReason(pending);
      if (reason) lines.push('request reason: ' + reason);
      new Notification('Airlock: ' + request.tool, {
        body: lines.join('\\n'),
        tag: request.id || request.code,
        silent: !el('approvalSound').checked
      });
    }

    function notifyActivity(event) {
      if (!event || event.kind !== 'notification') return;
      if (!el('approvalNotifs').checked) return;
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      new Notification(event.title || 'Airlock notification', {
        body: event.body || '',
        tag: event.id,
        silent: !el('approvalSound').checked
      });
    }

    function upsertActivityEvent(event) {
      if (!event || !event.id) return;
      state.activityEvents = [
        event,
        ...(state.activityEvents || []).filter((existing) => existing.id !== event.id)
      ].slice(0, 200);
    }

    async function checkVersion() {
      try {
        const current = await fetch('/version').then((response) => response.json());
        const latest = await fetch('/version/latest').then((response) => response.json());
        el('versionInfo').textContent = current.version
          ? 'v' + current.version + (latest.latest && isNewer(latest.latest, current.version) ? ' · update v' + latest.latest : '')
          : '';
      } catch {
        el('versionInfo').textContent = '';
      }
    }

    function isNewer(latest, current) {
      const next = String(latest).split('.').map(Number);
      const now = String(current).split('.').map(Number);
      for (let i = 0; i < 3; i++) {
        if ((next[i] || 0) > (now[i] || 0)) return true;
        if ((next[i] || 0) < (now[i] || 0)) return false;
      }
      return false;
    }

    function firstPendingApprovalId() {
      const agentId = state.activeKind === 'activity' ? state.auditFilters.agent || '' : '';
      const first = pendingApprovals(agentId)[0];
      return first ? first.id : '';
    }

    el('refreshTools').addEventListener('click', refreshTools);
    el('refreshStatus').addEventListener('click', refreshStatus);
    el('refreshLogs').addEventListener('click', refreshLogs);
    el('saveRules').addEventListener('click', () => saveCurrent().catch((error) => alert(error.message)));
    el('manageProviders').addEventListener('click', () => setActive('providers'));
    el('viewActivity').addEventListener('click', () => setActive('activity'));
    el('addProvider').addEventListener('click', () => addProvider().catch((error) => alert(error.message)));
    el('addAgent').addEventListener('click', () => openCreateModal('agent'));
    el('addProfile').addEventListener('click', () => openCreateModal('profile'));
    el('deleteEntity').addEventListener('click', () => deleteCurrent().catch((error) => alert(error.message)));
    el('search').addEventListener('input', (event) => { state.search = event.target.value; renderTools(); });
    el('providerFilter').addEventListener('change', (event) => { state.provider = event.target.value; renderTools(); });
    el('decisionFilter').addEventListener('change', (event) => { state.decision = event.target.value; renderTools(); });
    el('applyLogFilters').addEventListener('click', () => {
      state.auditFilters.agent = el('logAgent').value;
      state.activityAgentId = state.auditFilters.agent || state.activityAgentId;
      state.auditFilters.tool = el('logTool').value;
      state.auditFilters.since = el('logSince').value;
      state.auditFilters.limit = el('logLimit').value;
      refreshLogs().catch((error) => alert(error.message));
    });
    el('logAgent').addEventListener('change', () => {
      state.auditFilters.agent = el('logAgent').value;
      if (state.auditFilters.agent) state.activityAgentId = state.auditFilters.agent;
      refreshLogs().catch((error) => alert(error.message));
    });
    el('bulkAllow').addEventListener('click', () => setVisible('allow'));
    el('bulkAsk').addEventListener('click', () => setVisible('ask'));
    el('bulkDeny').addEventListener('click', () => setVisible('deny'));
    el('bulkClear').addEventListener('click', () => setVisible('unset'));
    el('resetRules').addEventListener('click', resetVisibleToCurrentConfig);
    el('resetAllRules').addEventListener('click', resetAllToCurrentConfig);
    el('recommendedRules').addEventListener('click', setRecommended);
    el('approvalModalClose').addEventListener('click', closeApprovalModal);
    el('entityModalClose').addEventListener('click', closeEntityModal);
    el('approvalModal').addEventListener('click', (event) => {
      if (event.target === el('approvalModal')) closeApprovalModal();
    });
    el('entityModal').addEventListener('click', (event) => {
      if (event.target === el('entityModal')) closeEntityModal();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        closeEntityModal();
        closeApprovalModal();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      const key = event.key.toLowerCase();
      if (!state.approvals || (key !== 'a' && key !== 'd')) return;
      const id = state.currentApprovalId || firstPendingApprovalId();
      const pending = findPendingApproval(id);
      if (!pending?.code || (key === 'a' && pending.risk?.confirm)) return;
      actApproval(key === 'a' ? 'approve' : 'deny', pending.code).catch((error) => alert(error.message));
    });

    initApprovalSettings();
    // Without approval routes (airlock run, configure-web) there is no stream and nothing to decide.
    api('/api/meta').then((meta) => {
      state.approvals = Boolean(meta.approvals);
      if (state.approvals) connectApprovalEvents();
      if (state.config) render();
    }).catch(() => {});
    checkVersion().catch(() => {});
    loadState().then(() => Promise.all([refreshStatus(), refreshLogs(), refreshTools()])).catch((error) => {
      document.body.innerHTML = '<div class="empty">' + escapeHtml(error.message) + '</div>';
    });
  </script>
</body>
</html>`;
