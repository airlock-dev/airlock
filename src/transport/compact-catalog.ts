import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { Tool } from '@modelcontextprotocol/server';
import { AIRLOCK_CONTEXT_KEY } from '../airlock/context.js';
import { AIRLOCK_CALL_TOOL_TOOL, AIRLOCK_SEARCH_TOOLS_TOOL } from '../airlock/tools.js';
import { matches } from '../allowlist/pattern.js';
import { ASK_POLICY_TEXT } from '../registry/airlock-policy.js';
import type { AgentVisibleTool } from '../registry/registry.js';
import { isRecord } from '../util/is-record.js';
import { sanitizeToolName } from '../util/tool-name.js';

export type CompactToolName = typeof AIRLOCK_SEARCH_TOOLS_TOOL | typeof AIRLOCK_CALL_TOOL_TOOL;

const DEFAULT_SEARCH_LIMIT = 15;
const MAX_SEARCH_LIMIT = 50;
const MAX_QUERY_LENGTH = 500;
const MAX_PROVIDER_LENGTH = 128;
const MAX_QUERY_TOKENS = 20;

export const COMPACT_SEARCH_TOOL_DESCRIPTOR: Tool = {
  name: AIRLOCK_SEARCH_TOOLS_TOOL,
  description:
    'Search this agent’s Airlock-visible tools by keyword or provider. Returns canonical tool names ("provider/tool"), policy decisions (allow or ask), descriptions, and input schemas so you can invoke them unambiguously with airlock_call_tool. Denied tools are omitted.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        maxLength: MAX_QUERY_LENGTH,
        description:
          'Keywords to match against tool names, providers, descriptions, and parameter names (e.g. "github pull request", "gmail search"). Omit to browse tools.',
      },
      provider: {
        type: 'string',
        maxLength: MAX_PROVIDER_LENGTH,
        description: 'Optional exact provider id to filter by (e.g. "github", "asana").',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SEARCH_LIMIT,
        description: `Maximum number of matching tools to return (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT}).`,
      },
      include_schema: {
        type: 'boolean',
        description:
          'Include each tool’s inputSchema (default true). Set false for a compact name/description overview when browsing a large provider.',
      },
    },
    additionalProperties: false,
  },
};

export const COMPACT_CALL_TOOL_DESCRIPTOR: Tool = {
  name: AIRLOCK_CALL_TOOL_TOOL,
  description:
    'Invoke any Airlock-visible tool discovered via airlock_search_tools. Runs through the full Airlock policy, schema validation, argument policy, sandbox, approval, and audit pipeline. Pass all tool parameters (including _airlock.reason when the target tool has policy ask) inside arguments.',
  inputSchema: {
    type: 'object',
    properties: {
      tool: {
        type: 'string',
        description:
          'Canonical tool name returned by airlock_search_tools (e.g. "github/create_pull_request"). Unambiguous sanitized names ("github_create_pull_request") are also accepted.',
      },
      arguments: {
        type: 'object',
        description:
          'Arguments object for the target tool. Include _airlock: { reason: "..." } here when calling a tool with policy ask.',
      },
    },
    required: ['tool'],
    additionalProperties: false,
  },
};

export function canonicalCompactToolName(name: string): CompactToolName | undefined {
  if (name === AIRLOCK_SEARCH_TOOLS_TOOL || name === sanitizeToolName(AIRLOCK_SEARCH_TOOLS_TOOL)) {
    return AIRLOCK_SEARCH_TOOLS_TOOL;
  }
  if (name === AIRLOCK_CALL_TOOL_TOOL || name === sanitizeToolName(AIRLOCK_CALL_TOOL_TOOL)) {
    return AIRLOCK_CALL_TOOL_TOOL;
  }
  return undefined;
}

/**
 * Filter policy-visible tools to those matched by `tool_catalog.pin` patterns.
 * Patterns may use either canonical `provider/tool` (including `provider/*`) or sanitized
 * `provider_tool` syntax. Because only already-visible tools are passed in, pinning can never
 * expose a denied or unallowed tool.
 */
export function filterPinnedTools(visibleTools: Tool[], pinPatterns: readonly string[]): Tool[] {
  if (pinPatterns.length === 0) return [];
  return visibleTools.filter((tool) => {
    const sanitized = sanitizeToolName(tool.name);
    return pinPatterns.some(
      (pattern) => matches(pattern, tool.name) || matches(pattern, sanitized)
    );
  });
}

export interface SearchToolsParams {
  query?: string;
  provider?: string;
  limit: number;
  includeSchema: boolean;
}

const ALLOWED_SEARCH_KEYS = new Set(['query', 'provider', 'limit', 'include_schema']);

export function parseSearchToolsArgs(rawArgs: unknown): SearchToolsParams {
  if (rawArgs === undefined) {
    return { limit: DEFAULT_SEARCH_LIMIT, includeSchema: true };
  }
  if (!isRecord(rawArgs)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `${AIRLOCK_SEARCH_TOOLS_TOOL} arguments must be an object.`
    );
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_SEARCH_KEYS.has(key)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown parameter "${key}" for ${AIRLOCK_SEARCH_TOOLS_TOOL}.`
      );
    }
  }

  let query: string | undefined;
  if (rawArgs.query !== undefined) {
    if (typeof rawArgs.query !== 'string') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Parameter "query" for ${AIRLOCK_SEARCH_TOOLS_TOOL} must be a string.`
      );
    }
    if (rawArgs.query.length > MAX_QUERY_LENGTH) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Parameter "query" for ${AIRLOCK_SEARCH_TOOLS_TOOL} must be at most ${MAX_QUERY_LENGTH} characters.`
      );
    }
    const trimmed = rawArgs.query.trim();
    if (trimmed) query = trimmed;
  }

  let provider: string | undefined;
  if (rawArgs.provider !== undefined) {
    if (typeof rawArgs.provider !== 'string') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Parameter "provider" for ${AIRLOCK_SEARCH_TOOLS_TOOL} must be a string.`
      );
    }
    if (rawArgs.provider.length > MAX_PROVIDER_LENGTH) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Parameter "provider" for ${AIRLOCK_SEARCH_TOOLS_TOOL} must be at most ${MAX_PROVIDER_LENGTH} characters.`
      );
    }
    const trimmed = rawArgs.provider.trim();
    if (trimmed) provider = trimmed;
  }

  let limit = DEFAULT_SEARCH_LIMIT;
  if (rawArgs.limit !== undefined) {
    if (
      typeof rawArgs.limit !== 'number' ||
      !Number.isInteger(rawArgs.limit) ||
      rawArgs.limit < 1 ||
      rawArgs.limit > MAX_SEARCH_LIMIT
    ) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Parameter "limit" for ${AIRLOCK_SEARCH_TOOLS_TOOL} must be an integer between 1 and ${MAX_SEARCH_LIMIT}.`
      );
    }
    limit = rawArgs.limit;
  }

  let includeSchema = true;
  if (rawArgs.include_schema !== undefined) {
    if (typeof rawArgs.include_schema !== 'boolean') {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Parameter "include_schema" for ${AIRLOCK_SEARCH_TOOLS_TOOL} must be a boolean.`
      );
    }
    includeSchema = rawArgs.include_schema;
  }

  return { query, provider, limit, includeSchema };
}

const ALLOWED_CALL_KEYS = new Set(['tool', 'arguments']);

export function parseCallToolArgs(rawArgs: unknown): {
  tool: string;
  arguments: Record<string, unknown>;
} {
  if (!isRecord(rawArgs)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `${AIRLOCK_CALL_TOOL_TOOL} arguments must be an object with a "tool" string.`
    );
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_CALL_KEYS.has(key)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Unknown parameter "${key}" for ${AIRLOCK_CALL_TOOL_TOOL}. Pass target tool parameters inside "arguments".`
      );
    }
  }
  if (typeof rawArgs.tool !== 'string' || !rawArgs.tool.trim()) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `${AIRLOCK_CALL_TOOL_TOOL} requires a non-empty "tool" string.`
    );
  }
  const tool = rawArgs.tool.trim();
  const nestedCompact = canonicalCompactToolName(tool);
  if (nestedCompact === AIRLOCK_CALL_TOOL_TOOL) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `${AIRLOCK_CALL_TOOL_TOOL} cannot invoke itself recursively.`
    );
  }
  if (nestedCompact === AIRLOCK_SEARCH_TOOLS_TOOL) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Call ${sanitizeToolName(AIRLOCK_SEARCH_TOOLS_TOOL)} directly rather than through ${sanitizeToolName(AIRLOCK_CALL_TOOL_TOOL)}.`
    );
  }

  let args: Record<string, unknown> = {};
  if (rawArgs.arguments !== undefined) {
    if (!isRecord(rawArgs.arguments)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Parameter "arguments" for ${AIRLOCK_CALL_TOOL_TOOL} must be an object.`
      );
    }
    args = rawArgs.arguments;
  }

  return { tool, arguments: args };
}

export interface SearchToolsMatch {
  name: string;
  provider: string;
  decision: AgentVisibleTool['decision'];
  title?: string;
  description?: string;
  inputSchema?: Tool['inputSchema'];
}

export interface SearchToolsResult {
  totalMatches: number;
  returned: number;
  truncated: boolean;
  tools: SearchToolsMatch[];
  availableProviders?: Array<{ id: string; toolCount: number }>;
}

export function searchVisibleTools(
  visibleTools: readonly AgentVisibleTool[],
  params: SearchToolsParams
): SearchToolsResult {
  const providerCounts = summarizeProvidersByCount(visibleTools);

  const candidates = params.provider
    ? visibleTools.filter((entry) => entry.providerId === params.provider)
    : [...visibleTools];

  let ranked: AgentVisibleTool[];
  if (!params.query) {
    ranked = [...candidates].sort((a, b) => a.tool.name.localeCompare(b.tool.name));
  } else {
    const normalizedQuery = params.query.toLowerCase();
    const queryTokens = tokenize(params.query).slice(0, MAX_QUERY_TOKENS);
    const scored: Array<{ entry: AgentVisibleTool; score: number }> = [];

    if (queryTokens.length > 0) {
      for (const entry of candidates) {
        const score = scoreToolMatch(entry, normalizedQuery, queryTokens);
        if (score > 0) scored.push({ entry, score });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.entry.tool.name.localeCompare(b.entry.tool.name));
    ranked = scored.map((item) => item.entry);
  }

  const sliced = ranked.slice(0, params.limit);
  // Return the canonical `provider/tool` identifier so tools whose sanitized names collide
  // (e.g. `files/read_meta` and `files_read/meta`) remain unambiguous when passed to
  // `airlock_call_tool` or `airlock_request_approval`.
  const tools: SearchToolsMatch[] = sliced.map((entry) => ({
    name: entry.tool.name,
    provider: entry.providerId,
    decision: entry.decision,
    ...(entry.tool.title ? { title: entry.tool.title } : {}),
    ...(entry.tool.description ? { description: entry.tool.description } : {}),
    ...(params.includeSchema ? { inputSchema: entry.tool.inputSchema } : {}),
  }));

  return {
    totalMatches: ranked.length,
    returned: tools.length,
    truncated: ranked.length > tools.length,
    tools,
    ...(tools.length === 0 ? { availableProviders: providerCounts } : {}),
  };
}

/**
 * Build compact-mode orientation instructions prepended to any provider-specific instructions so
 * clients immediately know which providers exist and how to discover and invoke tools.
 */
export function buildCompactInstructions(
  visibleTools: readonly AgentVisibleTool[],
  baseInstructions: string | undefined,
  options: { allowSearch: boolean; allowCall: boolean }
): string {
  const searchName = sanitizeToolName(AIRLOCK_SEARCH_TOOLS_TOOL);
  const callName = sanitizeToolName(AIRLOCK_CALL_TOOL_TOOL);

  const lines: string[] = [
    'Airlock compact tool catalog mode is active: tools/list includes only pinned tools to keep context small.',
  ];

  if (options.allowSearch && options.allowCall) {
    lines.push(
      `Use ${searchName} to find available tools and their input schemas by keyword or provider, then invoke non-pinned tools with ${callName} (pass all target parameters, including _airlock.reason for ask-gated tools, inside arguments).`
    );
  } else if (options.allowSearch) {
    lines.push(
      `Use ${searchName} to find available tools and their input schemas by keyword or provider, then call discovered tools directly by name.`
    );
  } else if (options.allowCall) {
    lines.push(`Invoke non-pinned tools by name or through ${callName}.`);
  }

  if (options.allowSearch || options.allowCall) {
    const providers = summarizeProvidersByCount(visibleTools);
    if (providers.length > 0) {
      const providerList = providers.map((p) => `${p.id} (${p.toolCount})`).join(', ');
      lines.push(`Available providers (${visibleTools.length} tools total): ${providerList}.`);
    }
  }

  const compactBlock = lines.join('\n');
  return baseInstructions ? `${compactBlock}\n\n${baseInstructions}` : compactBlock;
}

function summarizeProvidersByCount(
  visibleTools: readonly AgentVisibleTool[]
): Array<{ id: string; toolCount: number }> {
  const counts = new Map<string, number>();
  for (const entry of visibleTools) {
    counts.set(entry.providerId, (counts.get(entry.providerId) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, toolCount]) => ({ id, toolCount }));
}

function tokenize(input: string): string[] {
  // Split camelCase boundaries before lowercasing so "getGmailMessages" tokenizes cleanly.
  const expanded = input.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2');
  const raw = expanded.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return Array.from(new Set(raw.filter(Boolean)));
}

function schemaParamNames(inputSchema: Tool['inputSchema'] | undefined): string[] {
  if (!isRecord(inputSchema) || !isRecord(inputSchema.properties)) return [];
  return Object.keys(inputSchema.properties).filter((key) => key !== AIRLOCK_CONTEXT_KEY);
}

/**
 * Remove Airlock-injected policy/upload guidance boilerplate before scoring so searching for
 * generic Airlock terms ("approval", "notify", "airlock", "reason") doesn't produce false matches
 * on every `ask`-gated or upload-annotated tool.
 */
function stripAirlockInjectedDescription(description: string): string {
  return description
    .replace(ASK_POLICY_TEXT, '')
    .replace(
      /Upload parameter "[^"]+": stage local files first with airlock_prepare_upload and pass the returned "airlock-upload:\/\/<id>" reference \(delivered as [^)]+\)\./g,
      ''
    );
}

function scoreToolMatch(
  entry: AgentVisibleTool,
  normalizedQuery: string,
  queryTokens: readonly string[]
): number {
  if (queryTokens.length === 0) return 0;

  const canonical = entry.tool.name.toLowerCase();
  const sanitized = sanitizeToolName(entry.tool.name).toLowerCase();
  const providerLower = entry.providerId.toLowerCase();
  const titleLower = (entry.tool.title ?? '').toLowerCase();
  const descriptionLower = stripAirlockInjectedDescription(
    entry.tool.description ?? ''
  ).toLowerCase();
  const nameTokens = tokenize(entry.tool.name);
  const providerTokens = tokenize(entry.providerId);
  const paramNames = schemaParamNames(entry.tool.inputSchema);
  const paramTokens = paramNames.flatMap((name) => tokenize(name));
  const descTokens = tokenize(`${titleLower} ${descriptionLower}`);

  let score = 0;

  if (canonical === normalizedQuery || sanitized === normalizedQuery) {
    score += 1000;
  } else if (canonical.includes(normalizedQuery) || sanitized.includes(normalizedQuery)) {
    score += 200;
  }

  let matchedTokens = 0;
  for (const token of queryTokens) {
    let tokenScore = 0;

    if (nameTokens.includes(token)) {
      tokenScore = Math.max(tokenScore, 45);
    } else if (nameTokens.some((t) => t.startsWith(token))) {
      tokenScore = Math.max(tokenScore, 30);
    } else if (canonical.includes(token) || sanitized.includes(token)) {
      tokenScore = Math.max(tokenScore, 20);
    }

    if (providerLower === token || providerTokens.includes(token)) {
      tokenScore = Math.max(tokenScore, 28);
    } else if (providerLower.startsWith(token)) {
      tokenScore = Math.max(tokenScore, 18);
    }

    if (paramTokens.includes(token)) {
      tokenScore = Math.max(tokenScore, 16);
    } else if (paramNames.some((p) => p.toLowerCase().includes(token))) {
      tokenScore = Math.max(tokenScore, 12);
    }

    if (descTokens.includes(token)) {
      tokenScore = Math.max(tokenScore, 12);
    } else if (descriptionLower.includes(token) || titleLower.includes(token)) {
      tokenScore = Math.max(tokenScore, 8);
    }

    if (tokenScore > 0) {
      matchedTokens += 1;
      score += tokenScore;
    }
  }

  if (matchedTokens === 0) return 0;

  // Reward full-query coverage heavily so tools matching every keyword always outrank partial hits.
  score += matchedTokens * 50;
  if (matchedTokens === queryTokens.length) {
    score += 300;
  }

  return score;
}
