import { ProtocolError, ProtocolErrorCode, Server } from '@modelcontextprotocol/server';
import type { ContentBlock, Notification, Transport } from '@modelcontextprotocol/server';
import type { ToolRegistry } from '../registry/registry.js';
import type { AllowlistEngine } from '../allowlist/engine.js';
import type { HitlEngine } from '../hitl/engine.js';
import type { HitlBatcher } from '../hitl/batcher.js';
import type { HitlProvider } from '../hitl/providers/types.js';
import type { AuditLogger } from '../audit/logger.js';
import type { AgentConfig, SecurityConfig, ToolCatalogMode } from '../config/schema.js';
import type { UploadStore } from '../uploads/store.js';
import type { Middleware, ToolCallContext } from '../middleware/types.js';
import { buildMiddlewareChain, buildPostMiddlewareChain } from '../middleware/chain-builder.js';
import { markDispatched } from '../middleware/core/execute.js';
import { deliveredResult } from '../middleware/response.js';
import type { EventService } from '../events/service.js';
import {
  EVENT_METHODS,
  EVENTS_EXTENSION_ID,
  EventsListParamsSchema,
  EventsListResultSchema,
  EventsPollParamsSchema,
  EventsPollResultSchema,
  EventsStreamParamsSchema,
  EventsStreamResultSchema,
  EventsSubscribeParamsSchema,
  EventsUnsubscribeParamsSchema,
} from '../events/protocol.js';
import { AIRLOCK_CALL_TOOL_TOOL, AIRLOCK_SEARCH_TOOLS_TOOL } from '../airlock/tools.js';
import { generateId } from '../util/id.js';
import { sanitizeToolName } from '../util/tool-name.js';
import { childLogger } from '../util/logger.js';
import { VERSION } from '../version.js';
import { isRecord } from '../util/is-record.js';
import {
  hostSupportsUi,
  isAppOnlyTool,
  toolUiResourceUri,
  viewResultMeta,
} from '../mcp-apps/ui.js';
import {
  COMPACT_CALL_TOOL_DESCRIPTOR,
  COMPACT_SEARCH_TOOL_DESCRIPTOR,
  buildCompactInstructions,
  canonicalCompactToolName,
  filterPinnedTools,
  parseCallToolArgs,
  parseSearchToolsArgs,
  searchVisibleTools,
} from './compact-catalog.js';

const log = childLogger('agent-server');

export interface AgentServerDeps {
  agentId: string;
  agentConfig: AgentConfig;
  getAgentConfig?: () => AgentConfig;
  registry: ToolRegistry;
  allowlist: AllowlistEngine;
  hitlEngine: HitlEngine;
  hitlBatcher: HitlBatcher;
  hitlProvider: HitlProvider;
  auditLogger: AuditLogger;
  securityConfig?: SecurityConfig;
  uploadStore?: UploadStore;
  /** Host header observed on the transport connection (used to select a matching upload public URL). */
  requestHost?: string;
  chain?: Middleware;
  /** Opaque id propagated to downstream MCPs as params._meta.agentId. */
  downstreamSessionId?: string;
  /** Dynamic variant for transports whose session id is assigned during initialization. */
  getDownstreamSessionId?: () => string | undefined;
  /**
   * Maps an agent-supplied session id (see {@link explicitSessionId}) to the opaque downstream
   * session id. Lets several agents sharing one profile keep session-scoped grants apart over a
   * stateless transport, where there is no MCP session to key on.
   */
  resolveSessionId?: (explicitSessionId: string) => string;
  /** Signals that the transport/session has been closed. */
  signal?: AbortSignal;
  /** Optional SEP-3415 MCP Events service (`io.modelcontextprotocol/events`). */
  eventService?: EventService;
  /** Negotiated MCP protocol era; Events (SEP-3415) is only advertised and served in modern era. */
  era?: 'legacy' | 'modern';
  /**
   * Optional per-endpoint/per-CLI presentation override for `tools/list` (`full` or `compact`).
   * Overrides `agentConfig.tool_catalog?.mode` without ever widening permissions.
   */
  toolCatalogMode?: ToolCatalogMode;
}

/** Per-request `_meta` key an agent can set to identify its session to Airlock. */
export const SESSION_META_KEY = 'dev.airlock/session';
/** Header equivalent of {@link SESSION_META_KEY}, shared with the HTTP tools API. */
export const SESSION_HEADER = 'x-airlock-session-id';
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,128}$/;

export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/**
 * The agent-supplied session id for one tool call: `_meta["dev.airlock/session"]`, then the
 * `X-Airlock-Session-Id` header, then a `?session=` query parameter. The header/query forms exist
 * for clients (Codex, Hermes, Claude Code) that can set static per-server headers or URLs but not
 * per-request `_meta`. Malformed values are ignored rather than trusted.
 */
export function explicitSessionId(
  requestMeta: Record<string, unknown>,
  httpRequest?: Request
): string | undefined {
  const candidates: unknown[] = [requestMeta[SESSION_META_KEY]];
  if (httpRequest) {
    candidates.push(httpRequest.headers.get(SESSION_HEADER));
    try {
      candidates.push(new URL(httpRequest.url).searchParams.get('session'));
    } catch {
      // Relative or unparsable URL — no query to read.
    }
  }
  for (const value of candidates) {
    if (typeof value === 'string' && SESSION_ID_PATTERN.test(value)) return value;
  }
  return undefined;
}

export function createAgentServer(deps: AgentServerDeps): Server {
  const { agentId, registry, allowlist, hitlEngine, hitlBatcher, auditLogger } = deps;
  const getConfig = deps.getAgentConfig ?? (() => deps.agentConfig);

  const staticChain = deps.chain;
  // Pin the catalog mode to what was negotiated when this Server was constructed: stateless HTTP
  // creates a fresh Server per request (so YAML hot-reloads apply immediately), while stateful
  // SSE/stdio sessions keep the mode matching the `instructions` and `tools/list` the client
  // initialized with. `pin` and explicit `deny` rules still read live config on every call.
  const compactMode =
    (deps.toolCatalogMode ?? getConfig().tool_catalog?.mode ?? 'full') === 'compact';
  const isCompactToolAllowed = (toolName: string): boolean => {
    if (!compactMode || !allowlist.hasAgent(agentId)) return false;
    const { decision } = allowlist.evaluateDetailed(agentId, toolName);
    return decision !== 'deny' && decision !== 'ask';
  };

  // Server-level instructions are fixed at construction, which is fine: a server instance is created
  // per agent session, so each session picks up the current registry state for that agent.
  //
  // Best-effort: instructions are advisory context, so a failure to build them must never stop an
  // agent from getting a session.
  let instructions: string | undefined;
  try {
    const baseInstructions = registry.getInstructionsFor(agentId);
    if (compactMode) {
      // Exclude visibility:["app"] tools from model-facing provider counts so app-only tools and
      // app-only providers never leak into model context.
      const modelVisibleTools = registry
        .getFilteredWithDecisions(agentId)
        .filter((entry) => !isAppOnlyTool(entry.tool));
      instructions = buildCompactInstructions(modelVisibleTools, baseInstructions, {
        allowSearch: isCompactToolAllowed(AIRLOCK_SEARCH_TOOLS_TOOL),
        allowCall: isCompactToolAllowed(AIRLOCK_CALL_TOOL_TOOL),
      });
    } else {
      instructions = baseInstructions;
    }
  } catch (err) {
    log.debug({ agentId, err }, 'Failed to build server instructions');
  }

  const advertiseEvents =
    deps.era !== 'legacy' && Boolean(deps.eventService?.shouldAdvertiseFor(agentId, getConfig()));

  const server = new Server(
    { name: 'airlock', version: VERSION },
    {
      // `resources` serves MCP Apps views (`ui://`) of proxied tools; nothing else is exposed.
      capabilities: {
        tools: {},
        resources: {},
        ...(advertiseEvents ? { extensions: { [EVENTS_EXTENSION_ID]: {} } } : {}),
      },
      ...(instructions ? { instructions } : {}),
    }
  );

  /** Whether this request's host renders MCP Apps (undefined: it did not say). */
  const uiSupport = (reqCtx: { mcpReq: { envelope?: unknown } }): boolean | undefined =>
    hostSupportsUi(
      isRecord(reqCtx.mcpReq.envelope) ? reqCtx.mcpReq.envelope : undefined,
      server.getClientCapabilities() as Record<string, unknown> | undefined
    );

  server.setRequestHandler('tools/list', (_request, reqCtx) => {
    // Opted-in upstreams are told Airlock renders MCP Apps, so they may list app-only tools. A host that
    // renders them filters those out of the model's list itself; for a host known not to, Airlock
    // does it. When support is unknown (a 2025 client over stateless HTTP) they pass through: the
    // host is the one that knows, and every call is policy-checked either way.
    const hideAppOnly = uiSupport(reqCtx) === false;
    const visibleTools = registry
      .getFiltered(agentId)
      .filter((tool) => !(hideAppOnly && isAppOnlyTool(tool)));

    const advertisedTools = compactMode
      ? [
          ...filterPinnedTools(visibleTools, getConfig().tool_catalog?.pin ?? []),
          ...(isCompactToolAllowed(AIRLOCK_SEARCH_TOOLS_TOOL)
            ? [COMPACT_SEARCH_TOOL_DESCRIPTOR]
            : []),
          ...(isCompactToolAllowed(AIRLOCK_CALL_TOOL_TOOL) ? [COMPACT_CALL_TOOL_DESCRIPTOR] : []),
        ]
      : visibleTools;

    // outputSchema is not advertised: when a response middleware rewrites a result, its
    // structuredContent is dropped (see deliveredResult), and clients reject a tool that declares
    // an outputSchema but returns no structured content.
    return {
      tools: advertisedTools.map(({ outputSchema: _outputSchema, ...t }) => ({
        ...t,
        name: sanitizeToolName(t.name),
      })),
    };
  });

  server.setRequestHandler('resources/list', (_request, reqCtx) => ({
    resources: registry.listUiResources(agentId, { excludeAppOnly: uiSupport(reqCtx) === false }),
  }));

  server.setRequestHandler('resources/read', async (request, reqCtx) => {
    const { uri } = request.params;
    // A view is code the host runs, so serving one is audited like a call.
    const audit = (result: string, error?: string) =>
      auditLogger.log({
        agent_id: agentId,
        request_id: generateId(),
        tool: 'resources/read',
        args: JSON.stringify({ uri }),
        result,
        ...(error !== undefined ? { error } : {}),
      });
    try {
      const result = await registry.readUiResource(agentId, uri, {
        excludeAppOnly: uiSupport(reqCtx) === false,
      });
      audit('view_served');
      return result;
    } catch (err) {
      audit('view_refused', err instanceof Error ? err.message : String(err));
      throw err;
    }
  });

  server.setRequestHandler('tools/call', async (request, reqCtx) => {
    let sanitizedName = request.params.name;
    let rawArgs: Record<string, unknown> = request.params.arguments ?? {};
    const requestMeta = isRecord(request.params._meta) ? request.params._meta : {};
    // No fallback id: over a stateless transport a per-instance random id would change on every
    // request, and a session-only grant bound to it would silently never match again. Without an
    // id the HITL engine refuses session-only grants instead.
    const explicit = deps.resolveSessionId
      ? explicitSessionId(requestMeta, reqCtx.http?.req)
      : undefined;
    const downstreamSessionId =
      (explicit !== undefined ? deps.resolveSessionId?.(explicit) : undefined) ??
      deps.getDownstreamSessionId?.() ??
      deps.downstreamSessionId;

    const requestHost =
      reqCtx.http?.req?.headers.get('x-forwarded-host') ??
      reqCtx.http?.req?.headers.get('host') ??
      deps.requestHost;

    const agentConfig = getConfig();
    const compactTool = canonicalCompactToolName(sanitizedName);
    const viaCompactCallTool = compactTool === AIRLOCK_CALL_TOOL_TOOL;

    if (compactTool) {
      const safeWrapperAuditArgs = () =>
        compactTool === AIRLOCK_CALL_TOOL_TOOL
          ? {
              tool:
                isRecord(request.params.arguments) &&
                typeof request.params.arguments.tool === 'string'
                  ? request.params.arguments.tool.slice(0, 256)
                  : undefined,
            }
          : isRecord(request.params.arguments)
            ? Object.fromEntries(
                Object.entries(request.params.arguments)
                  .slice(0, 10)
                  .map(([k, v]) => [
                    k,
                    typeof v === 'string' && v.length > 500 ? `${v.slice(0, 500)}…` : v,
                  ])
              )
            : {};

      if (!isCompactToolAllowed(compactTool)) {
        auditLogger.log({
          agent_id: agentId,
          request_id: generateId(),
          tool: compactTool,
          args: JSON.stringify(safeWrapperAuditArgs()),
          result: 'denied',
        });
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `Tool not available: ${compactTool}`
        );
      }

      if (compactTool === AIRLOCK_SEARCH_TOOLS_TOOL) {
        let searchParams;
        try {
          searchParams = parseSearchToolsArgs(request.params.arguments);
        } catch (err) {
          auditLogger.log({
            agent_id: agentId,
            request_id: generateId(),
            tool: AIRLOCK_SEARCH_TOOLS_TOOL,
            args: JSON.stringify(safeWrapperAuditArgs()),
            result: 'error',
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }

        const searchCtx: ToolCallContext = {
          callId: generateId(),
          agentId,
          agentConfig,
          toolName: AIRLOCK_SEARCH_TOOLS_TOOL,
          args: rawArgs,
          meta: {
            mcpRequestMeta: requestMeta,
            ...(downstreamSessionId !== undefined ? { downstreamSessionId } : {}),
            ...(requestHost ? { requestHost } : {}),
          },
          deps: {
            registry,
            allowlist,
            hitlEngine,
            hitlBatcher,
            auditLogger,
            securityConfig: deps.securityConfig ?? { blocked_hosts: [], allowed_local: [] },
            uploadStore: deps.uploadStore,
          },
          startedAt: Date.now(),
          signal: anySignal(deps.signal, reqCtx.mcpReq.signal),
          ...progressSender(requestMeta, reqCtx.mcpReq.notify),
        };

        auditLogger.log({
          agent_id: agentId,
          request_id: searchCtx.callId,
          tool: AIRLOCK_SEARCH_TOOLS_TOOL,
          args: JSON.stringify(rawArgs),
          result: 'received',
        });

        // Run configured post-zone middlewares (rate-limiter, output-size-limiter,
        // output-injection-detector, etc.) around catalog search so it shares the same protections
        // as `airlock/list_provider_tools`.
        const postChain = buildPostMiddlewareChain(agentConfig);
        const searchResponse = await postChain(searchCtx, () => {
          markDispatched(searchCtx);
          // Unconditionally exclude MCP Apps visibility:["app"] tools: search returns plain JSON
          // text straight into model context, where the host cannot strip app-only descriptors.
          const visible = registry
            .getFilteredWithDecisions(agentId)
            .filter((entry) => !isAppOnlyTool(entry.tool));
          const searchResult = searchVisibleTools(visible, searchParams);
          const text = JSON.stringify(searchResult);
          auditLogger.log({
            agent_id: agentId,
            request_id: searchCtx.callId,
            tool: AIRLOCK_SEARCH_TOOLS_TOOL,
            args: JSON.stringify(rawArgs),
            result: 'success',
            duration_ms: Date.now() - searchCtx.startedAt,
          });
          return Promise.resolve({ result: searchResult, text, metadata: {} });
        });
        return {
          content: [{ type: 'text', text: searchResponse.text }],
        };
      }

      // `airlock/call_tool` unwraps into the real target tool before the middleware pipeline so
      // allowlist, argument policy, schema validation, uploads, sandbox, HITL approvals, views,
      // and audit redaction all apply identically to a direct call under the target tool's name.
      let unwrapped;
      try {
        unwrapped = parseCallToolArgs(request.params.arguments);
      } catch (err) {
        auditLogger.log({
          agent_id: agentId,
          request_id: generateId(),
          tool: AIRLOCK_CALL_TOOL_TOOL,
          args: JSON.stringify(safeWrapperAuditArgs()),
          result: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
      sanitizedName = unwrapped.tool;
      rawArgs = unwrapped.arguments;
    }

    // Reverse-map sanitized name back to the internal namespaced name so that
    // allowlist patterns ("provider/*") and the registry both work correctly.
    const allTools = registry.getFiltered(agentId);
    const match =
      allTools.find((t) => t.name === sanitizedName) ??
      allTools.find((t) => sanitizeToolName(t.name) === sanitizedName);
    const toolName = match?.name ?? sanitizedName;
    // A view-only tool hidden from a host that renders no views is not callable through it either:
    // the spec has hosts reject such calls, and a host that cannot render views will not.
    // Calls routed through `airlock/call_tool` come from the model (never an MCP Apps view iframe),
    // so app-only tools are unconditionally blocked through `airlock/call_tool` regardless of host UI support.
    if (match && isAppOnlyTool(match) && (viaCompactCallTool || uiSupport(reqCtx) === false)) {
      auditLogger.log({
        agent_id: agentId,
        request_id: generateId(),
        tool: match.name,
        args: JSON.stringify(rawArgs),
        result: 'denied',
      });
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Tool not available: ${match.name}`
      );
    }
    const args = rawArgs;
    const chain = staticChain ?? buildMiddlewareChain(agentConfig);

    const ctx: ToolCallContext = {
      callId: generateId(),
      agentId,
      agentConfig,
      toolName,
      args,
      meta: {
        mcpRequestMeta: requestMeta,
        ...(downstreamSessionId !== undefined ? { downstreamSessionId } : {}),
        ...(requestHost ? { requestHost } : {}),
      },
      deps: {
        registry,
        allowlist,
        hitlEngine,
        hitlBatcher,
        auditLogger,
        securityConfig: deps.securityConfig ?? { blocked_hosts: [], allowed_local: [] },
        uploadStore: deps.uploadStore,
      },
      startedAt: Date.now(),
      signal: anySignal(deps.signal, reqCtx.mcpReq.signal),
      ...progressSender(requestMeta, reqCtx.mcpReq.notify),
    };

    // Lifecycle audit: the request has entered the pipeline. Emitted BEFORE any middleware so even
    // a call that is denied/parked/hung has a 'received' row; the terminal row shares its request_id.
    ctx.deps.auditLogger.log({
      agent_id: ctx.agentId,
      request_id: ctx.callId,
      tool: ctx.toolName,
      args: JSON.stringify(ctx.args),
      result: 'received',
    });

    const response = await chain(ctx, () => {
      throw new Error('Middleware chain did not terminate — missing execute middleware');
    });

    // Pass through downstream MCP response shape (content, structuredContent, isError)
    // if the result looks like a CallToolResult — with its text replaced when a response
    // middleware rewrote it. Otherwise wrap as text.
    // An MCP Apps view renders from structuredContent and _meta; deliveredResult keeps them for a
    // tool with a view as long as only the envelope touched its content. Calls routed through
    // `airlock/call_tool` never render a view on the outer tool descriptor, so `forView` is off
    // to prevent raw un-enveloped structuredContent or unscanned upstream `_meta` leakage.
    const hasView = match !== undefined && toolUiResourceUri(match) !== undefined;
    const result = deliveredResult(response, {
      forView: !viaCompactCallTool && hasView && uiSupport(reqCtx) !== false,
    }) as Record<string, unknown> | undefined;
    const meta = viewResultMeta(result?._meta);
    if (result && Array.isArray(result.content)) {
      return {
        content: result.content as ContentBlock[],
        ...(result.structuredContent !== undefined
          ? { structuredContent: result.structuredContent as Record<string, unknown> }
          : {}),
        ...(result.isError ? { isError: true } : {}),
        ...(meta ? { _meta: meta } : {}),
      };
    }

    return {
      content: [{ type: 'text', text: response.text }],
    };
  });

  if (advertiseEvents && deps.eventService) {
    const eventService = deps.eventService;

    const buildEventContext = (
      params: { _meta?: Record<string, unknown> },
      reqCtx: {
        mcpReq: {
          id: string | number;
          signal: AbortSignal;
          notify: (notification: Notification) => Promise<void>;
        };
        http?: { req?: Request };
      }
    ) => {
      const requestMeta = isRecord(params._meta) ? params._meta : {};
      const explicit = deps.resolveSessionId
        ? explicitSessionId(requestMeta, reqCtx.http?.req)
        : undefined;
      const downstreamSessionId =
        (explicit !== undefined ? deps.resolveSessionId?.(explicit) : undefined) ??
        deps.getDownstreamSessionId?.() ??
        deps.downstreamSessionId;

      return {
        agentId,
        agentConfig: getConfig(),
        requestId: reqCtx.mcpReq.id,
        downstreamSessionId,
        httpReq: reqCtx.http?.req,
        signal: anySignal(deps.signal, reqCtx.mcpReq.signal),
        notify: reqCtx.mcpReq.notify,
      };
    };

    server.setRequestHandler(
      EVENT_METHODS.list,
      { params: EventsListParamsSchema, result: EventsListResultSchema },
      (params) => eventService.handleList(agentId, params)
    );

    server.setRequestHandler(
      EVENT_METHODS.poll,
      { params: EventsPollParamsSchema, result: EventsPollResultSchema },
      (params, reqCtx) => eventService.handlePoll(buildEventContext(params, reqCtx), params)
    );

    server.setRequestHandler(
      EVENT_METHODS.stream,
      { params: EventsStreamParamsSchema, result: EventsStreamResultSchema },
      (params, reqCtx) => eventService.handleStream(buildEventContext(params, reqCtx), params)
    );

    server.setRequestHandler(
      EVENT_METHODS.subscribe,
      { params: EventsSubscribeParamsSchema },
      (params, reqCtx) =>
        eventService.handleUnsupportedWebhook(
          buildEventContext(params, reqCtx),
          params.name,
          params.arguments ?? {}
        )
    );

    server.setRequestHandler(
      EVENT_METHODS.unsubscribe,
      { params: EventsUnsubscribeParamsSchema },
      (params, reqCtx) =>
        eventService.handleUnsupportedWebhook(
          buildEventContext(params, reqCtx),
          params.name,
          params.arguments ?? {}
        )
    );
  }

  return server;
}

/**
 * When the client asked for progress (params._meta.progressToken), give the pipeline a way to send
 * it. The HITL gate uses this to keep a call that is parked on approval alive in clients that reset
 * their request timeout on progress.
 */
function progressSender(
  requestMeta: Record<string, unknown>,
  sendNotification: (notification: Notification) => Promise<void>
): { sendProgress?: (progress: number, message: string) => void } {
  const progressToken = requestMeta.progressToken;
  if (typeof progressToken !== 'string' && typeof progressToken !== 'number') return {};
  return {
    sendProgress: (progress, message) => {
      void sendNotification({
        method: 'notifications/progress',
        params: { progressToken, progress, message },
      }).catch(() => {});
    },
  };
}

/**
 * Combine the session/transport signal with the per-request one. Over a stateless transport the
 * request signal is the only disconnect signal: it aborts when the client cancels or drops the
 * connection, which is what lets a call parked on HITL approval be cancelled.
 */
function anySignal(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length <= 1) return present[0];
  return AbortSignal.any(present);
}

export async function connectAgentServer(server: Server, transport: Transport): Promise<void> {
  await server.connect(transport);
}
