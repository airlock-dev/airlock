import type { AllowlistEngine, Decision } from '../allowlist/engine.js';
import type { Config } from '../config/loader.js';
import type { ToolRegistry } from '../registry/registry.js';
import { profilesForTool } from './runtime.js';

/**
 * Read-only view of the rules this gateway has loaded, so an approval UI can show them without a copy
 * of the config and without re-implementing pattern precedence: every decision comes from the
 * allowlist engine the request path uses.
 */
export interface PolicyView {
  agents: string[];
  tools: PolicyViewTool[];
}

export interface PolicyViewTool {
  /** The name agents call: a provider tool, or an alias from `tool_overrides`. */
  name: string;
  /** For an alias, the provider tool behind it. */
  alias_of?: string;
  /** Whether a provider currently offers the tool (for an alias: the tool behind it). */
  available: boolean;
  /** Profiles whose allow/ask lists cover the name. */
  profiles: string[];
  /**
   * The configured decision per agent. `deny` only where the config forbids a tool the agent would
   * otherwise have, `none` where it simply has no access. Grants come on top, see GET /hitl/grants.
   */
  agents: Record<string, { base: Decision | 'none' }>;
}

export interface PolicyViewDeps {
  config: Config;
  allowlist: Pick<AllowlistEngine, 'evaluate' | 'evaluateDetailed'>;
  registry: Pick<ToolRegistry, 'getAllTools'>;
}

/** Aliases over all agents and profiles; the first definition of a name wins. */
function aliases(config: Config): Map<string, string> {
  const out = new Map<string, string>();
  const holders = [...Object.values(config.agents), ...Object.values(config.profiles ?? {})];
  for (const holder of holders) {
    for (const [name, override] of Object.entries(holder.tool_overrides ?? {})) {
      if (override.alias_of && !out.has(name)) out.set(name, override.alias_of);
    }
  }
  return out;
}

function baseRule(
  allowlist: PolicyViewDeps['allowlist'],
  agent: string,
  tool: string
): Decision | 'none' {
  const decision = allowlist.evaluate(agent, tool);
  if (decision !== 'deny') return decision;
  const { candidates } = allowlist.evaluateDetailed(agent, tool);
  return candidates.some((c) => c.source !== 'deny') ? 'deny' : 'none';
}

/** Every tool a provider offers and every alias, with the decision each agent gets for it. */
export function buildPolicyView(deps: PolicyViewDeps): PolicyView {
  const { config, allowlist, registry } = deps;
  const offered = new Set(registry.getAllTools().map((t) => t.name));
  const aliasOf = aliases(config);
  const agents = Object.keys(config.agents).sort();
  const names = [...new Set([...offered, ...aliasOf.keys()])].sort();
  const tools = names.map((name): PolicyViewTool => {
    const target = aliasOf.get(name);
    return {
      name,
      ...(target ? { alias_of: target } : {}),
      available: offered.has(target ?? name),
      profiles: profilesForTool(config, name),
      agents: Object.fromEntries(
        agents.map((agentId) => [agentId, { base: baseRule(allowlist, agentId, name) }])
      ),
    };
  });
  return { agents, tools };
}
