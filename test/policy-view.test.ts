import { describe, expect, it } from 'vitest';
import { AllowlistEngine } from '../src/allowlist/engine.js';
import type { BackendAdapter } from '../src/backend/types.js';
import type { Config } from '../src/config/loader.js';
import { AgentConfig } from '../src/config/schema.js';
import { buildPolicyView } from '../src/hitl/policy-view.js';
import { ToolRegistry } from '../src/registry/registry.js';

/** The view for these agents, built with the real allowlist engine and tool registry. */
async function view(
  agentInputs: Record<string, Record<string, unknown>>,
  offered: string[],
  profiles: Record<string, unknown> = {}
) {
  const agents = Object.fromEntries(
    Object.entries(agentInputs).map(([id, input]) => [id, AgentConfig.parse(input)])
  );
  const allowlist = new AllowlistEngine(agents);
  const adapter = {
    id: 'mcp:test',
    listTools: () => Promise.resolve(offered.map((name) => ({ name, inputSchema: {} }))),
  } as unknown as BackendAdapter;
  const registry = new ToolRegistry([adapter], allowlist, agents);
  await registry.refresh();
  return buildPolicyView({
    config: { agents, profiles } as unknown as Config,
    allowlist,
    registry,
  });
}

describe('policy view', () => {
  it('lists provider tools and aliases with the profiles that cover them', async () => {
    const v = await view(
      {
        mac: { ask: ['tv/*'], tool_overrides: { 'tv/install': { alias_of: 'up/install' } } },
        'agent-a': {},
      },
      ['up/install', 'up/key'],
      {
        tv: { allow: [], ask: ['tv/*'], deny: [] },
        remote: { allow: ['up/key'], ask: [], deny: [] },
      }
    );
    expect(v.agents).toEqual(['agent-a', 'mac']);
    expect(v.tools.map((t) => [t.name, t.profiles])).toEqual([
      ['tv/install', ['tv']],
      ['up/install', []],
      ['up/key', ['remote']],
    ]);
  });

  it('resolves an alias, its availability and the decision for each agent', async () => {
    const v = await view(
      {
        first: { ask: ['tv/*'], tool_overrides: { 'tv/install': { alias_of: 'up/install' } } },
        second: { allow: ['tv/*'], tool_overrides: { 'tv/install': { alias_of: 'gone/install' } } },
        without: { ask: ['tv/*'] },
      },
      ['up/install']
    );
    expect(v.tools.find((t) => t.name === 'tv/install')?.agents).toEqual({
      first: { decision: 'ask', alias_of: 'up/install', available: true },
      second: { decision: 'allow', alias_of: 'gone/install', available: false },
      without: { decision: 'ask', available: false },
    });
  });

  it('shows an alias that shadows a provider tool only for the agent that defines it', async () => {
    const v = await view(
      {
        plain: { allow: ['up/*'] },
        shadowed: { allow: ['up/*'], tool_overrides: { 'up/key': { alias_of: 'gone/key' } } },
      },
      ['up/key']
    );
    expect(v.tools).toEqual([
      {
        name: 'up/key',
        profiles: [],
        agents: {
          plain: { decision: 'allow', available: true },
          shadowed: { decision: 'allow', alias_of: 'gone/key', available: false },
        },
      },
    ]);
  });

  it('tells a ban on a tool the agent would have from no access at all', async () => {
    const v = await view(
      {
        banned: { allow: ['up/*'], deny: ['up/key'] },
        // A ban on something the agent does not have anyway is still no access.
        never: { deny: ['up/*'] },
        unlisted: {},
      },
      ['up/key']
    );
    expect(v.tools[0].agents).toEqual({
      banned: { decision: 'deny', available: true },
      never: { decision: 'none', available: true },
      unlisted: { decision: 'none', available: true },
    });
  });
});
