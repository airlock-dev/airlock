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
  /** Profiles whose allow/ask lists cover the name. */
  profiles: string[];
  /** What the name means for each agent. Aliases are per agent, so two agents can differ. */
  agents: Record<string, PolicyViewAgentTool>;
}

export interface PolicyViewAgentTool {
  /**
   * The configured decision. `deny` only where the config forbids a tool the agent would otherwise
   * have, `none` where it simply has no access. Grants come on top, see GET /hitl/grants.
   */
  decision: Decision | 'none';
  /** The provider tool a call reaches, when the name is an alias for this agent. */
  alias_of?: string;
  /** Whether a provider currently offers the tool a call reaches. */
  available: boolean;
}

export interface PolicyViewDeps {
  config: Config;
  allowlist: Pick<AllowlistEngine, 'evaluateDetailed'>;
  registry: Pick<ToolRegistry, 'getAllTools' | 'resolveToolName'>;
}

function configuredDecision(
  allowlist: PolicyViewDeps['allowlist'],
  agentId: string,
  tool: string
): PolicyViewAgentTool['decision'] {
  const { decision, candidates } = allowlist.evaluateDetailed(agentId, tool);
  if (decision === 'default-deny') return 'none';
  if (decision === 'deny' && candidates.every((c) => c.source === 'deny')) return 'none';
  return decision;
}

/** Every tool a provider offers and every alias, with what it means for each agent. */
export function buildPolicyView(deps: PolicyViewDeps): PolicyView {
  const { config, allowlist, registry } = deps;
  const offered = new Set(registry.getAllTools().map((t) => t.name));
  const aliases = Object.values(config.agents).flatMap((agent) =>
    Object.entries(agent.tool_overrides)
      .filter(([, override]) => override.alias_of)
      .map(([name]) => name)
  );
  const agents = Object.keys(config.agents).sort();
  const names = [...new Set([...offered, ...aliases])].sort();

  const forAgent = (agentId: string, name: string): PolicyViewAgentTool => {
    const target = registry.resolveToolName(name, agentId);
    return {
      decision: configuredDecision(allowlist, agentId, name),
      ...(target !== name ? { alias_of: target } : {}),
      available: offered.has(target),
    };
  };
  const tools = names.map((name) => ({
    name,
    profiles: profilesForTool(config, name),
    agents: Object.fromEntries(agents.map((agentId) => [agentId, forAgent(agentId, name)])),
  }));
  return { agents, tools };
}
