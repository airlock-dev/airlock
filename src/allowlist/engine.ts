import { bestSpecificity, specificity } from './pattern.js';
import { isAirlockApprovalTool, isAirlockCompactTool } from '../airlock/tools.js';
import type { AgentConfig } from '../config/schema.js';

export type Decision = 'allow' | 'ask' | 'deny';
export type DetailedDecision = Decision | 'default-deny';

export interface AllowlistMatch {
  pattern: string;
  specificity: number;
  source: 'deny' | 'remember_allow' | 'ask' | 'allow';
}

export interface AllowlistEvaluation {
  decision: DetailedDecision;
  match?: AllowlistMatch;
  candidates: AllowlistMatch[];
}

export class AllowlistEngine {
  constructor(private agents: Record<string, AgentConfig>) {}

  reload(agents: Record<string, AgentConfig>): void {
    this.agents = agents;
  }

  hasAgent(agentId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.agents, agentId);
  }

  evaluate(agentId: string, toolName: string): Decision {
    const result = this.evaluateDetailed(agentId, toolName);
    return result.decision === 'default-deny' ? 'deny' : result.decision;
  }

  /** Evaluate SEP-3415 MCP event access (`events.allow` / `events.ask` / `events.deny`). */
  evaluateEvent(agentId: string, eventName: string): Decision {
    const result = this.evaluateEventDetailed(agentId, eventName);
    return result.decision === 'default-deny' ? 'deny' : result.decision;
  }

  evaluateEventDetailed(agentId: string, eventName: string): AllowlistEvaluation {
    const events = this.agents[agentId]?.events;
    if (!events) return { decision: 'default-deny', candidates: [] };

    const candidates = [
      ...matchingPatterns(events.deny, eventName, 'deny'),
      ...matchingPatterns(events.ask, eventName, 'ask'),
      ...matchingPatterns(events.allow, eventName, 'allow'),
    ];

    const denySpec = bestSpecificity(events.deny, eventName);
    const askSpec = bestSpecificity(events.ask, eventName);
    const allowSpec = bestSpecificity(events.allow, eventName);

    const best = Math.max(denySpec, askSpec, allowSpec);
    if (best < 0) return { decision: 'default-deny', candidates };

    const winningSource = denySpec === best ? 'deny' : askSpec === best ? 'ask' : 'allow';
    const match = candidates
      .filter((candidate) => candidate.source === winningSource && candidate.specificity === best)
      .sort((a, b) => b.pattern.length - a.pattern.length)[0];

    return { decision: winningSource, match, candidates };
  }

  evaluateDetailed(agentId: string, toolName: string): AllowlistEvaluation {
    const agent = this.agents[agentId];
    if (!agent) return { decision: 'default-deny', candidates: [] };

    // Pure specificity: most specific matching pattern wins across all tiers.
    // Ties break deny > remembered allow > ask > allow. Remembered allow is an
    // operator-approved exception that can override an exact ask rule, either
    // permanently or until it expires.
    const rememberedAllow = (agent.remember_allow ?? [])
      .filter((rule) => !rule.expires_at || Date.parse(rule.expires_at) > Date.now())
      .map((rule) => rule.tool);
    const candidates = [
      ...matchingPatterns(agent.deny, toolName, 'deny'),
      ...matchingPatterns(rememberedAllow, toolName, 'remember_allow'),
      ...matchingPatterns(agent.ask, toolName, 'ask'),
      ...matchingPatterns(agent.allow, toolName, 'allow'),
    ];

    const denySpec = bestSpecificity(agent.deny, toolName);
    const rememberedAllowSpec = bestSpecificity(rememberedAllow, toolName);
    const askSpec = bestSpecificity(agent.ask, toolName);
    const allowSpec = bestSpecificity(agent.allow, toolName);

    const best = Math.max(denySpec, rememberedAllowSpec, askSpec, allowSpec);
    if (best < 0) {
      if (isAirlockApprovalTool(toolName) && canNeedApproval(agent)) {
        // Implicitly available to any agent that can hit an approval at all.
        return { decision: 'allow', candidates };
      }
      if (isAirlockCompactTool(toolName) && agent.tool_catalog?.mode === 'compact') {
        // Implicitly available to agents configured for compact catalog mode unless denied.
        return { decision: 'allow', candidates };
      }
      return { decision: 'default-deny', candidates };
    }

    const winningSource =
      denySpec === best
        ? 'deny'
        : rememberedAllowSpec === best
          ? 'remember_allow'
          : askSpec === best
            ? 'ask'
            : 'allow';
    const match = candidates
      .filter((candidate) => candidate.source === winningSource && candidate.specificity === best)
      .sort((a, b) => b.pattern.length - a.pattern.length)[0];

    return {
      decision: winningSource === 'remember_allow' ? 'allow' : winningSource,
      match,
      candidates,
    };
  }
}

function matchingPatterns(
  patterns: string[],
  toolName: string,
  source: AllowlistMatch['source']
): AllowlistMatch[] {
  return patterns
    .map((pattern) => ({ pattern, specificity: specificity(pattern, toolName), source }))
    .filter((match) => match.specificity >= 0);
}

/**
 * Whether anything in the agent's config can route a call to human approval: an ask rule, an exec
 * or command policy ask, or a detector in escalate mode.
 */
function canNeedApproval(agent: AgentConfig): boolean {
  return (
    agent.ask.length > 0 ||
    (agent.events?.ask.length ?? 0) > 0 ||
    (agent.exec?.ask.length ?? 0) > 0 ||
    agent.command_policy !== undefined ||
    (agent.middleware ?? []).some(
      (item) =>
        item.enabled !== false &&
        // canary-token-injector escalates unless told otherwise.
        (item.mode === 'escalate' ||
          (item.name === 'canary-token-injector' && item.mode === undefined))
    )
  );
}
