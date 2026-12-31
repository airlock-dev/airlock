import { createHmac, randomUUID } from 'crypto';
import { createConnection, isIP } from 'net';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { ClientPool } from './pool/pool.js';
import { eventEnabledProviders } from './pool/required-mcps.js';
import { CredentialHealthMonitor } from './pool/credential-health.js';
import { ToolRegistry } from './registry/registry.js';
import { AllowlistEngine } from './allowlist/engine.js';
import { EventRegistry } from './events/registry.js';
import { EventStreamManager } from './events/stream-manager.js';
import { EventService } from './events/service.js';
import { HitlEngine } from './hitl/engine.js';
import { HitlBatcher } from './hitl/batcher.js';
import { createGrantStore, engineOptionsFromConfig, wireBatcher } from './hitl/runtime.js';
import { AuditLogger } from './audit/logger.js';
import { hitlApiPlugin } from './hitl/api.js';
import { auditApiPlugin } from './audit/api.js';
import { mobileApiPlugin } from './mobile/api.js';
import { hookApiPlugin } from './hook/api.js';
import { toolsApiPlugin } from './tools/api.js';
import { uploadsApiPlugin } from './uploads/api.js';
import { UploadStore } from './uploads/store.js';
import { ApprovalDashboardRoutes } from './hitl/approval-dashboard.js';
import { ApprovalStreamHub } from './hitl/approval-stream.js';
import { ApprovalPreviewReader } from './hitl/preview.js';
import { CompositeHitlProvider } from './hitl/providers/composite.js';
import { sseServerPlugin } from './transport/sse-server.js';
import { httpServerPlugin } from './transport/http-server.js';
import { SessionLimiter, resolveLimits } from './transport/session-limiter.js';
import { enableTcpKeepAlive } from './transport/keepalive.js';
import { oauthCallbackPlugin } from './transport/oauth-callback.js';
import { OAuthCallbackRouter } from './pool/oauth-callback-router.js';
import type { AgentServerDeps } from './transport/agent-server.js';
import type { Config } from './config/loader.js';
import type { HitlProvider, ApprovalApi } from './hitl/providers/types.js';
import { createHitlProvider } from './hitl/provider-factory.js';
import {
  getBuiltinProviders,
  getCredentialProbes,
  getMcpConfigs,
  getProviderInstructions,
} from './config/schema.js';
import { buildAdapters } from './backend/factory.js';
import { ActivityStream } from './activity/stream.js';
import { childLogger } from './util/logger.js';
import {
  checkRequestSecurity,
  hasAgentCredential,
  type RequestSecurityOptions,
} from './security/request.js';

const log = childLogger('gateway');

/** Cap on remembered agent-supplied session ids, per agent (see downstreamSessionIdFor). */
const MAX_DOWNSTREAM_SESSION_IDS = 10_000;

export interface GatewayOptions {
  runtimeOnly?: boolean;
}

export class Gateway {
  private pool!: ClientPool;
  private credentialHealth!: CredentialHealthMonitor;
  private registry!: ToolRegistry;
  private allowlist!: AllowlistEngine;
  private eventRegistry!: EventRegistry;
  private eventStreamManager!: EventStreamManager;
  private eventService!: EventService;
  private hitlEngine!: HitlEngine;
  private hitlBatcher!: HitlBatcher;
  private hitlProvider!: HitlProvider;
  private approvalRoutes!: ApprovalDashboardRoutes;
  private approvalStream!: ApprovalStreamHub;
  private approvalPreviews!: ApprovalPreviewReader;
  private auditLogger!: AuditLogger;
  private uploadStore!: UploadStore;
  private app!: FastifyInstance;
  private managementApp?: FastifyInstance;
  /** Per agent, so one agent churning through session ids can only evict its own sessions. */
  private downstreamSessionIds = new Map<string, Map<string, string>>();
  private sessionLimiter!: SessionLimiter;
  private activityStream = new ActivityStream();
  private unsubscribeActivityNotifications?: () => void;
  private startTime = Date.now();
  private reloadEpoch = 0;
  private dataPlaneRequestSecurity: RequestSecurityOptions = {};
  /** Browser OAuth callbacks for providers with `oauth_callback_mode: gateway`. */
  private oauthCallbackRouter = new OAuthCallbackRouter();
  private managementRequestSecurity: RequestSecurityOptions = {};

  constructor(
    private config: Config,
    private configPath?: string,
    private options: GatewayOptions = {}
  ) {}

  async start(): Promise<void> {
    log.info('Starting Airlock gateway');
    this.assertManagementApiConfig(this.config);
    this.updateRequestSecurity(this.config);

    // Audit logger
    this.auditLogger = new AuditLogger(this.config.audit);
    this.auditLogger.setAgentAliases(this.config.agents);
    this.auditLogger.startDailyCleanup();

    // Approvals — provider needs approvalApi but engine doesn't exist yet, use forwarder
    this.hitlBatcher = new HitlBatcher(this.config.approvals.batch_window_ms);
    this.approvalStream = new ApprovalStreamHub({ activityStream: this.activityStream });

    const approvalForwarder: ApprovalApi = {
      approve: (id, options) => this.hitlEngine.approve(id, options),
      deny: (id, reason) => this.hitlEngine.deny(id, reason),
      beginConfirmation: (id) => this.hitlEngine.beginConfirmation(id),
      approveByCode: (code, options) => this.hitlEngine.approveByCode(code, options),
      denyByCode: (code, reason) => this.hitlEngine.denyByCode(code, reason),
      listGrants: (agentId) => this.hitlEngine.listGrants(agentId),
      revokeGrant: (id) => this.hitlEngine.revokeGrant(id),
    };

    this.approvalPreviews = new ApprovalPreviewReader({
      getHooks: () => this.config.approvals.previews,
      getRegistry: () => this.registry,
      isPending: (id) => this.hitlEngine.hasPending(id),
      getRequest: (id) => this.hitlEngine.getPreviewRequest(id),
      auditLogger: this.auditLogger,
    });
    this.approvalRoutes = new ApprovalDashboardRoutes(
      approvalForwarder,
      this.approvalStream,
      this.approvalPreviews
    );
    this.hitlProvider = this.buildHitlProvider(approvalForwarder);
    this.unsubscribeActivityNotifications = this.activityStream.subscribe((event) => {
      void this.hitlProvider
        .notifyActivity?.(event)
        .catch((err) => log.error({ err }, 'Failed to send activity notification'));
    });

    const getConfig = () => this.config;
    this.hitlEngine = new HitlEngine(
      this.auditLogger,
      this.hitlProvider,
      this.config.approvals.timeout_ms,
      {
        grants: createGrantStore(this.auditLogger, getConfig),
        ...engineOptionsFromConfig(this.config, getConfig),
      }
    );

    wireBatcher(this.hitlBatcher, this.hitlEngine, this.hitlProvider);

    await this.hitlProvider.init();
    await this.hitlEngine.recoverPending();

    // MCP pool — only connect to actual MCP servers, not builtins
    const mcpConfigs = getMcpConfigs(this.config.providers);
    this.pool = new ClientPool(mcpConfigs, {
      eventsProviders: eventEnabledProviders(this.config.agents, Object.keys(mcpConfigs)),
      oauthStorage: 'writer',
      oauthCallbackRouter: this.oauthCallbackRouter,
    });
    await this.pool.initialize();

    // Credential probes. Primed here (not on a timer) so the first /health poll after a restart
    // carries real verdicts; afterwards it refreshes lazily on read.
    this.credentialHealth = new CredentialHealthMonitor(
      this.pool,
      getCredentialProbes(this.config.providers)
    );
    void this.credentialHealth.prime();

    // Staged file upload store (active only when uploads.enabled is true)
    const initialBaseUrl = `http://${connectableLoopbackHost(this.config.server.host)}:${this.config.server.port}`;
    this.uploadStore = new UploadStore(this.config.uploads, initialBaseUrl);

    // Build adapters from config (MCP, builtins, CLIs, APIs)
    const adapters = this.buildAdapters();

    // Allowlist + registry + SEP-3415 events
    this.allowlist = new AllowlistEngine(this.config.agents);
    this.registry = new ToolRegistry(
      adapters,
      this.allowlist,
      this.config.agents,
      getProviderInstructions(this.config.providers)
    );
    this.eventRegistry = new EventRegistry(this.pool, this.allowlist);
    this.eventStreamManager = new EventStreamManager((profileId) => {
      const resolved = resolveLimits(
        this.config.agents[profileId]?.limits,
        this.config.security.limits
      );
      // Gateway-wide ceiling must come strictly from global limits so an agent override cannot raise it.
      const globalLimits = resolveLimits(undefined, this.config.security.limits);
      return {
        maxEventStreamsPerAgent: resolved.maxEventStreamsPerAgent,
        maxEventStreamsGlobal: globalLimits.maxEventStreamsGlobal,
      };
    });
    this.eventService = new EventService({
      pool: this.pool,
      registry: this.eventRegistry,
      allowlist: this.allowlist,
      streamManager: this.eventStreamManager,
      hitlEngine: this.hitlEngine,
      hitlBatcher: this.hitlBatcher,
      auditLogger: this.auditLogger,
      getAgentConfig: (profileId) => this.config.agents[profileId],
    });
    // Every committed event catalog refresh reconciles live streams against removals/breaking changes.
    this.eventRegistry.onRefresh(() => this.eventService.reconcileAfterReload());

    // Register callback for late-connecting MCPs and dynamic event list changes
    this.pool.onClientReady((id) => {
      log.info({ id }, 'MCP became ready, refreshing tool and event registries');
      this.registry
        .refresh()
        .catch((err) => log.error({ err }, 'Failed to refresh registry after MCP ready'));
      this.eventRegistry
        .refresh()
        .catch((err) => log.error({ err }, 'Failed to refresh event registry after MCP ready'));
    });
    this.pool.onEventsListChanged((id) => {
      log.info({ id }, 'MCP emitted notifications/events/list_changed, refreshing event registry');
      this.eventRegistry
        .refresh()
        .catch((err) => log.error({ err }, 'Failed to refresh event registry after list_changed'));
    });

    await this.registry.refresh();
    await this.eventRegistry.refresh();

    // Agent data-plane server. Control-plane routes are registered on a
    // separate listener below and must never be added to this app.
    this.app = Fastify({ logger: false });
    // Detect silently-dead peers on long-lived MCP streams (SSE sessions, calls parked on
    // approval): half-open TCP never emits 'close', so without keep-alive a vanished client is
    // never cleaned up (see enableTcpKeepAlive). Probes surface the death and the existing close
    // paths reclaim it.
    enableTcpKeepAlive(this.app.server);

    const getDataPlaneRequestSecurity = () => this.dataPlaneRequestSecurity;
    const getManagementRequestSecurity = () => this.managementRequestSecurity;

    // Per-agent session bulkheads for the legacy SSE plane — the only plane that still holds sessions. getLimits reads live
    // config so hot-reloaded limit changes take effect without a restart. Gateway-wide ceiling stays
    // pinned to global limits so a per-agent override cannot raise it.
    this.sessionLimiter = new SessionLimiter({
      getLimits: (profileId) => {
        const resolved = resolveLimits(
          this.config.agents[profileId]?.limits,
          this.config.security.limits
        );
        const globalLimits = resolveLimits(undefined, this.config.security.limits);
        return {
          ...resolved,
          maxSessionsGlobal: globalLimits.maxSessionsGlobal,
        };
      },
    });
    this.sessionLimiter.start();

    await this.app.register(sseServerPlugin, {
      getDeps: (agentId: string) => this.buildAgentDeps(agentId),
      getRequestSecurity: getDataPlaneRequestSecurity,
      sessionLimiter: this.sessionLimiter,
    });
    // Stateless streamable HTTP: no sessions, so no session limiter. Agent-supplied session ids use
    // the same `${agentId}:${id}` key as the tools API, so a session-scoped grant made over one
    // plane covers the same agent session on the other.
    await this.app.register(httpServerPlugin, {
      getDeps: (agentId: string) => this.buildAgentDeps(agentId),
      resolveSessionId: (agentId: string, sessionId: string) =>
        this.downstreamSessionIdFor(agentId, `${agentId}:${sessionId}`),
      getRequestSecurity: getDataPlaneRequestSecurity,
    });
    // Browser OAuth redirect target for providers that opt into oauth_callback_mode: gateway.
    // Always mounted (provider config hot-reloads), but answers 404 until a provider opts in.
    await this.app.register(oauthCallbackPlugin, {
      router: this.oauthCallbackRouter,
      isEnabled: () => usesGatewayOAuthCallback(this.config),
    });
    // Mount the HTTP tools API unless it's globally off ('none'). Registration depends ONLY on
    // the server mode, which is restart-guarded (assertReloadCompatible), so a hot-reload of
    // per-agent opt-ins can never leave the routes out of sync. Per-request gating is enforced
    // via isAgentEnabled; in 'per-agent' mode with no opted-in agents the routes 404 everything.
    if (this.config.server.expose_tools_api !== 'none') {
      await this.app.register(toolsApiPlugin, {
        getDeps: (agentId: string, downstreamSessionKey?: string) =>
          this.buildAgentDeps(agentId, downstreamSessionKey),
        requiresSessionId: (agentId: string, tool: string) =>
          this.requiresToolsApiSessionId(agentId, tool),
        isAgentEnabled: (agentId: string) => this.toolsApiEnabledForAgent(agentId),
        getRequestSecurity: getDataPlaneRequestSecurity,
      });
    }

    // Staged file upload endpoints (presigned PUT/POST /uploads/:token, one-time GET/HEAD
    // /uploads/dl/:token, and direct agent-token POST/DELETE /agents/:agentId/uploads). All routes
    // answer 404 while uploads.enabled is false so hot-reload can toggle uploads without restart.
    await this.app.register(uploadsApiPlugin, {
      uploadStore: this.uploadStore,
      getAgentConfig: (agentId: string) => this.config.agents[agentId],
      allowlist: this.allowlist,
      resolveSessionId: (agentId: string, sessionId: string) =>
        this.downstreamSessionIdFor(agentId, `${agentId}:${sessionId}`),
      getRequestSecurity: getDataPlaneRequestSecurity,
    });

    const { port, host } = this.config.server;
    await this.app.listen({ port, host });
    const bound = this.app.server.address();
    if (typeof bound === 'object' && bound !== null) {
      const urlHost = connectableLoopbackHost(bound.address);
      const formattedHost = urlHost.includes(':') ? `[${urlHost}]` : urlHost;
      this.uploadStore.setRuntimeBaseUrl(`http://${formattedHost}:${bound.port}`);
    }
    log.info({ port, host }, 'Airlock agent data-plane listening');

    if (this.config.server.management_api.enabled) {
      try {
        await this.startManagementApi(getManagementRequestSecurity);
      } catch (err) {
        await this.app.close().catch((closeErr) => {
          log.warn(
            { err: closeErr },
            'Failed to close agent data-plane after management API startup failure'
          );
        });
        throw err;
      }
    }
  }

  private async startManagementApi(
    getRequestSecurity: () => RequestSecurityOptions
  ): Promise<void> {
    const management = this.config.server.management_api;
    this.managementApp = Fastify({ logger: false });
    // Same dead-peer detection for the control plane's long-lived SSE approval stream.
    enableTcpKeepAlive(this.managementApp.server);

    await this.managementApp.register(hitlApiPlugin, {
      engine: this.hitlEngine,
      getRequestSecurity,
    });
    await this.managementApp.register(auditApiPlugin, {
      auditLogger: this.auditLogger,
      getRequestSecurity,
    });
    await this.managementApp.register(mobileApiPlugin, {
      auditLogger: this.auditLogger,
      engine: this.hitlEngine,
      activityStream: this.activityStream,
      configPath: this.configPath,
      getRequestSecurity,
      approvalStream: this.approvalStream,
      approvalPreviews: this.approvalPreviews,
    });
    await this.managementApp.register((adminApp, _opts, done) => {
      adminApp.addHook('preHandler', (request, reply, hookDone) => {
        if (!checkRequestSecurity(request, reply, getRequestSecurity())) {
          return;
        }
        hookDone();
      });
      this.approvalRoutes.registerRoutes(adminApp);
      adminApp.get('/admin/tools', (_request, reply) => {
        return reply.send({ tools: this.registry.getAllTools(), errors: [] });
      });
      adminApp.get('/activity', (_request, reply) => {
        return reply.send({ events: this.activityStream.recent() });
      });
      done();
    });

    if (management.expose_hook_api) {
      await this.managementApp.register(hookApiPlugin, {
        allowlist: this.allowlist,
        hitlEngine: this.hitlEngine,
        hitlBatcher: this.hitlBatcher,
        auditLogger: this.auditLogger,
        getApprovalMode: (agentId) => this.config.agents[agentId]?.approval_mode,
        getAgent: (id) => this.config.agents[id],
        getToolTier: (agentId, tool) => this.registry.toolTier(agentId, tool),
        getRequestSecurity,
      });
    }

    this.managementApp.get('/health', async (request, reply) => {
      if (!checkRequestSecurity(request, reply, getRequestSecurity())) return;
      const dataPlane = await this.dataPlaneHealth();
      const mcpHealth = this.pool.healthCheck();
      const credentialHealth = this.credentialHealth.snapshot();
      // Airlock-held OAuth grants: refresh failures, issuer rejections and issuer changes are
      // reported here (never paged). A grant is never dropped automatically.
      const oauthHealth = this.pool.oauthHealth();
      const pendingApprovals = this.hitlEngine.pendingCount();
      const uptime = Math.floor((Date.now() - this.startTime) / 1000);
      const status = dataPlane.status === 'ok' ? 'ok' : 'degraded';
      const sessions = this.sessionLimiter.snapshot();
      let downstreamSessionMappings = 0;
      for (const ids of this.downstreamSessionIds.values()) downstreamSessionMappings += ids.size;
      // Per-provider contract fingerprints. mcpHealth says a provider ANSWERS and credentialHealth
      // says its credential WORKS; neither notices the provider quietly changing what its tools
      // accept or what they tell an agent to do. Pin these downstream and you find out.
      const toolCatalog = this.registry.getCatalogSummary();
      const eventCatalog = this.eventRegistry.getCatalogSummary();
      const eventStreams = this.eventStreamManager.snapshot();
      return {
        status,
        dataPlane,
        mcpHealth,
        credentialHealth,
        oauthHealth,
        toolCatalog,
        eventCatalog,
        pendingApprovals,
        sessions,
        eventStreams,
        downstreamSessionMappings,
        memory: process.memoryUsage(),
        uptime,
      };
    });

    const { port, host, insecure_remote_bind } = management;
    if (insecure_remote_bind) {
      log.warn(
        { port, host },
        'Control-plane bound beyond loopback; admin/audit/approval routes may be reachable off-host. Restrict this listener with network ACLs.'
      );
    }

    await this.managementApp.listen({ port, host });
    log.info({ port, host }, 'Airlock control-plane management API listening');
  }

  private async dataPlaneHealth(): Promise<{
    status: 'ok' | 'down';
    host: string;
    port: number;
  }> {
    const address = this.app.server.address();
    const host =
      typeof address === 'object' && address !== null ? address.address : this.config.server.host;
    const port =
      typeof address === 'object' && address !== null ? address.port : this.config.server.port;
    const status = await tcpProbe(connectableLoopbackHost(host), port, 250);
    return { status: status ? 'ok' : 'down', host, port };
  }

  private assertManagementApiConfig(config: Config): void {
    const management = config.server.management_api;
    if (!management.enabled) return;

    if (!management.api_secret && !config.server.api_secret) {
      throw new Error(
        'server.management_api.enabled requires server.management_api.api_secret or server.api_secret.'
      );
    }

    const tokenlessAgents = Object.entries(config.agents)
      .filter(([, agent]) => !hasAgentCredential(agent))
      .map(([agentId]) => agentId);
    if (tokenlessAgents.length > 0) {
      throw new Error(
        `server.management_api.enabled requires per-agent tokens. Add token to agents: ${tokenlessAgents.join(', ')}.`
      );
    }

    if (!isLoopbackHost(management.host) && !management.insecure_remote_bind) {
      throw new Error(
        'server.management_api.host is non-loopback while insecure_remote_bind is false. Keep it on 127.0.0.1/::1, or explicitly set server.management_api.insecure_remote_bind: true and restrict the control-plane port with network ACLs.'
      );
    }

    if (management.port !== 0 && management.port === config.server.port) {
      throw new Error('Control-plane and data-plane must not share a socket.');
    }
  }

  private updateRequestSecurity(config: Config): void {
    this.dataPlaneRequestSecurity.secret = config.server.api_secret;
    this.dataPlaneRequestSecurity.authRequired = config.server.auth_required;
    this.dataPlaneRequestSecurity.allowedOrigins = config.server.allowed_origins;
    this.managementRequestSecurity.secret =
      config.server.management_api.api_secret ?? config.server.api_secret;
    this.managementRequestSecurity.authRequired = true;
    this.managementRequestSecurity.allowedOrigins = config.server.allowed_origins;
  }

  private assertReloadCompatible(newConfig: Config): void {
    const oldServer = this.config.server;
    const newServer = newConfig.server;
    const restartFields: Array<[string, unknown, unknown]> = [
      ['server.host', oldServer.host, newServer.host],
      ['server.port', oldServer.port, newServer.port],
      ['server.expose_tools_api', oldServer.expose_tools_api, newServer.expose_tools_api],
      [
        'server.management_api.enabled',
        oldServer.management_api.enabled,
        newServer.management_api.enabled,
      ],
      ['server.management_api.host', oldServer.management_api.host, newServer.management_api.host],
      ['server.management_api.port', oldServer.management_api.port, newServer.management_api.port],
      [
        'server.management_api.insecure_remote_bind',
        oldServer.management_api.insecure_remote_bind,
        newServer.management_api.insecure_remote_bind,
      ],
      [
        'server.management_api.expose_hook_api',
        oldServer.management_api.expose_hook_api,
        newServer.management_api.expose_hook_api,
      ],
      [
        'approvals.provider',
        JSON.stringify(this.config.approvals.provider),
        JSON.stringify(newConfig.approvals.provider),
      ],
      [
        'approvals.batch_window_ms',
        this.config.approvals.batch_window_ms,
        newConfig.approvals.batch_window_ms,
      ],
      ['audit.db_path', this.config.audit.db_path, newConfig.audit.db_path],
      ...(this.config.uploads?.enabled && newConfig.uploads?.enabled
        ? ([['uploads.dir', this.config.uploads.dir, newConfig.uploads.dir]] as Array<
            [string, unknown, unknown]
          >)
        : []),
    ];

    const changed = restartFields.find(([, oldValue, newValue]) => oldValue !== newValue);
    if (changed) {
      throw new Error(
        `${changed[0]} changed; restart Airlock to apply listener or approval-provider topology changes.`
      );
    }
  }

  private buildHitlProvider(approvalForwarder: ApprovalApi): HitlProvider {
    const providers: HitlProvider[] = [];
    const configuredProvider = this.options.runtimeOnly
      ? withoutDashboardProvider(this.config.approvals.provider)
      : this.config.approvals.provider;

    if (configuredProvider) {
      providers.push(
        createHitlProvider(configuredProvider, approvalForwarder, {
          configPath: this.configPath,
          auditLogger: this.auditLogger,
          approvalStream: this.approvalStream,
          approvalPreviews: this.approvalPreviews,
        })
      );
    }
    providers.push(this.approvalStream);

    return providers.length === 1 ? providers[0] : new CompositeHitlProvider(providers);
  }

  buildAgentDeps(agentId: string, downstreamSessionKey?: string): AgentServerDeps | undefined {
    const agentConfig = this.config.agents[agentId];
    if (!agentConfig) return undefined;
    const downstreamSessionId = downstreamSessionKey
      ? this.downstreamSessionIdFor(agentId, downstreamSessionKey)
      : undefined;

    return {
      agentId,
      downstreamSessionId,
      agentConfig,
      getAgentConfig: () => this.config.agents[agentId] ?? agentConfig,
      registry: this.registry,
      allowlist: this.allowlist,
      hitlEngine: this.hitlEngine,
      hitlBatcher: this.hitlBatcher,
      hitlProvider: this.hitlProvider,
      auditLogger: this.auditLogger,
      securityConfig: this.config.security,
      uploadStore: this.uploadStore,
      eventService: this.eventService,
    };
  }

  /**
   * The opaque downstream id for an agent-supplied session key. Keys come from agents, so each
   * agent's map is an LRU: re-inserting on every hit keeps live sessions at the young end, and the
   * oldest key is dropped once the cap is reached. The maps are per agent, so another agent's churn
   * never evicts these sessions. A session evicted and seen again gets a fresh id, unless
   * `server.session_id_key` is set: then the id is derived from it and stays the same.
   */
  private downstreamSessionIdFor(agentId: string, key: string): string {
    let ids = this.downstreamSessionIds.get(agentId);
    if (!ids) {
      ids = new Map();
      this.downstreamSessionIds.set(agentId, ids);
    }
    let id = ids.get(key);
    if (id) {
      ids.delete(key);
    } else {
      // Derived when a key is configured, so grants bound to a session survive a restart.
      id = this.stableSessionId(agentId, key) ?? randomUUID();
      if (ids.size >= MAX_DOWNSTREAM_SESSION_IDS) {
        const oldest = ids.keys().next().value;
        if (oldest !== undefined) ids.delete(oldest);
      }
    }
    ids.set(key, id);
    return id;
  }

  /**
   * HMAC with `server.session_id_key`, because the id goes to upstream providers: they can neither
   * read the agent's session name from it nor guess the id of another session. Changing the key
   * changes every id.
   */
  private stableSessionId(agentId: string, key: string): string | undefined {
    const secret = this.config.server.session_id_key;
    if (!secret) return undefined;
    const hex = createHmac('sha256', secret)
      .update(JSON.stringify(['downstream-session', agentId, key]))
      .digest('hex');
    return hex.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }

  private requiresToolsApiSessionId(agentId: string, toolName: string): boolean {
    const agentConfig = this.config.agents[agentId];
    if (!agentConfig) return false;

    const resolvedToolName = agentConfig.tool_overrides[toolName]?.alias_of ?? toolName;
    const separatorIndex = resolvedToolName.indexOf('/');
    if (separatorIndex <= 0) return false;

    const providerId = resolvedToolName.slice(0, separatorIndex);
    return providerId in getMcpConfigs(this.config.providers);
  }

  // Effective HTTP tools-API access for an agent, per the server mode:
  // 'all' → on; 'none' → off (kill-switch); 'per-agent' → the agent's own opt-in (default false).
  private toolsApiEnabledForAgent(agentId: string): boolean {
    switch (this.config.server.expose_tools_api) {
      case 'all':
        return true;
      case 'none':
        return false;
      case 'per-agent':
        return this.config.agents[agentId]?.expose_tools_api === true;
    }
  }

  async reload(newConfig: Config): Promise<void> {
    log.info('Reloading gateway config');
    this.assertManagementApiConfig(newConfig);
    this.assertReloadCompatible(newConfig);
    // Apply upload store config BEFORE publishing `this.config` or allowlists so a failed
    // exclusive directory lock leaves the gateway on its prior consistent configuration.
    this.uploadStore.updateConfig(newConfig.uploads);
    const reloadEpoch = ++this.reloadEpoch;
    this.config = newConfig;
    this.auditLogger.updateConfig(newConfig.audit);
    this.auditLogger.setAgentAliases(newConfig.agents);
    this.updateRequestSecurity(newConfig);
    this.hitlEngine.setTimeoutMs(newConfig.approvals.timeout_ms);
    this.hitlEngine.configure(engineOptionsFromConfig(newConfig, () => this.config));
    // Apply allowlist, registry agent/alias map, per-agent upload revocations, and event-stream
    // revocation immediately — do not wait for slow upstream pool reconnects.
    this.allowlist.reload(newConfig.agents);
    this.registry.reloadAgents(newConfig.agents, getProviderInstructions(newConfig.providers));
    for (const agentId of this.downstreamSessionIds.keys()) {
      if (!(agentId in newConfig.agents)) {
        this.downstreamSessionIds.delete(agentId);
      }
    }
    this.uploadStore.reconcileAgents(newConfig.agents);
    await this.eventService.reconcileAfterReload();
    if (reloadEpoch !== this.reloadEpoch) return;
    const mcpConfigs = getMcpConfigs(newConfig.providers);
    const changedMcpIds = await this.pool.reload(
      mcpConfigs,
      eventEnabledProviders(newConfig.agents, Object.keys(mcpConfigs))
    );
    if (reloadEpoch !== this.reloadEpoch) return;
    this.credentialHealth.reload(getCredentialProbes(newConfig.providers), changedMcpIds);
    // Rebuild adapters to pick up new CLIs/APIs and upload settings
    const adapters = this.buildAdapters();
    this.registry.setAdapters(adapters);
    await this.registry.refresh();
    if (reloadEpoch !== this.reloadEpoch) return;
    await this.eventRegistry.refresh();
    log.info('Config reloaded: providers, allowlist, registry, events, and agent configs updated');
  }

  /** Prevent MCP clients from reconnecting during shutdown. */
  disableReconnect(): void {
    this.pool?.disableReconnect();
  }

  async stop(): Promise<void> {
    log.info('Stopping Airlock gateway');
    this.sessionLimiter?.stop();
    this.credentialHealth?.stop();
    this.pool?.disableReconnect();
    // End open push event streams BEFORE tearing down upstream pool clients so downstream
    // subscribers receive a clean close rather than a spurious -32603 upstream_closed error.
    await this.eventStreamManager?.closeAll();
    await this.pool?.stop();
    // End approval streams before Fastify close: open SSE responses never go idle.
    await this.approvalStream?.stop();
    await this.managementApp?.close();
    await this.app?.close();
    this.unsubscribeActivityNotifications?.();
    this.unsubscribeActivityNotifications = undefined;
    await this.registry?.stopAll();
    await this.uploadStore?.stop();
    await this.hitlProvider?.stop();
    this.auditLogger?.stop();
  }

  /** SIGKILL any child processes that survived graceful stop. */
  forceKill(): void {
    this.pool?.forceKill();
  }

  private buildAdapters() {
    return buildAdapters(this.config, this.pool, {
      uploadStore: this.uploadStore,
      airlock: {
        hitlEngine: this.hitlEngine,
        hitlBatcher: this.hitlBatcher,
        activityStream: this.activityStream,
        uploadStore: this.uploadStore,
        getAgentTools: (agentId) => this.registry?.getFilteredWithDecisions(agentId) ?? [],
        getAgentConfig: (agentId) => this.config.agents[agentId],
        getRawToolSchema: (toolName, agentId) => {
          const resolved = this.registry?.resolveToolName(toolName, agentId) ?? toolName;
          const tools = this.registry?.getAllTools() ?? [];
          return (
            tools.find((t) => t.name === toolName)?.inputSchema ??
            tools.find((t) => t.name === resolved)?.inputSchema
          );
        },
        getToolBackendKind: (toolName, agentId) =>
          this.registry?.getToolBackendKind(toolName, agentId),
        nativeUploadArgKind: (toolName, topKey, agentId) =>
          this.registry?.nativeUploadArgKind(toolName, topKey, agentId),
        getKnownProviderIds: () => this.knownProviderIds(),
        getProviderConnectionStatus: (providerId) => this.providerConnectionStatus(providerId),
      },
    });
  }

  private providerConnectionStatus(providerId: string) {
    if (!(providerId in getMcpConfigs(this.config.providers))) return undefined;
    return (
      this.pool?.getProviderConnectionStatus(providerId) ?? {
        status: 'down' as const,
        reason: 'MCP provider is not connected',
      }
    );
  }

  private knownProviderIds(): string[] {
    const ids = new Set<string>([
      ...Object.keys(getMcpConfigs(this.config.providers)),
      ...getBuiltinProviders(this.config.providers),
      ...Object.keys(this.config.clis ?? {}),
      ...Object.keys(this.config.apis ?? {}),
    ]);
    return Array.from(ids).sort();
  }
}

function withoutDashboardProvider(
  provider: Config['approvals']['provider']
): Config['approvals']['provider'] | undefined {
  if (Array.isArray(provider)) {
    const filtered = provider.filter((entry) => entry.type !== 'dashboard');
    if (filtered.length === 0) return undefined;
    return filtered.length === 1 ? filtered[0] : filtered;
  }
  return provider.type === 'dashboard' ? undefined : provider;
}

function usesGatewayOAuthCallback(config: Config): boolean {
  return Object.values(config.providers).some(
    (provider) =>
      provider !== 'builtin' &&
      provider.type === 'http' &&
      provider.enabled &&
      provider.oauth &&
      provider.oauth_callback_mode === 'gateway'
  );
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

function connectableLoopbackHost(host: string): string {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '::1';
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}
