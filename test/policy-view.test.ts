import { describe, expect, it } from 'vitest';
import { AllowlistEngine } from '../src/allowlist/engine.js';
import type { Config } from '../src/config/loader.js';
import type { AgentConfig } from '../src/config/schema.js';
import { buildPolicyView } from '../src/hitl/policy-view.js';

const list = (o: Record<string, unknown>) => ({ allow: [], ask: [], deny: [], ...o });
const overrides = {
  'tv/install-app': { alias_of: 'up/install', tier: 'destructive' },
  'tv/logs': { alias_of: 'up/logs', tier: 'read' },
};
const config = {
  agents: {
    mac: list({ ask: ['tv/*'], allow: ['up/key'], tool_overrides: overrides }),
    'agent-a': list({ ask: ['tv/install-app'], tool_overrides: overrides }),
  },
  profiles: {
    tv: list({ ask: ['tv/*'] }),
    remote: list({ allow: ['up/key'] }),
  },
} as unknown as Config;
const view = () =>
  buildPolicyView({
    config,
    allowlist: new AllowlistEngine(config.agents as unknown as Record<string, AgentConfig>),
    registry: {
      getAllTools: () => [{ name: 'up/install' }, { name: 'up/key' }],
    } as never,
  });

describe('policy view', () => {
  it('lists provider tools and aliases, with availability and covering profiles', () => {
    const v = view();
    expect(v.agents).toEqual(['agent-a', 'mac']);
    expect(v.tools.map((t) => [t.name, t.alias_of, t.available, t.profiles])).toEqual([
      ['tv/install-app', 'up/install', true, ['tv']],
      ['tv/logs', 'up/logs', false, ['tv']],
      ['up/install', undefined, true, []],
      ['up/key', undefined, true, ['remote']],
    ]);
  });

  it('gives the configured decision per agent, from the allowlist engine', () => {
    expect(Object.fromEntries(view().tools.map((t) => [t.name, t.agents]))).toEqual({
      'tv/install-app': { 'agent-a': { base: 'ask' }, mac: { base: 'ask' } },
      'tv/logs': { 'agent-a': { base: 'none' }, mac: { base: 'ask' } },
      'up/install': { 'agent-a': { base: 'none' }, mac: { base: 'none' } },
      'up/key': { 'agent-a': { base: 'none' }, mac: { base: 'allow' } },
    });
  });

  it('tells a ban on a tool the agent would have from no access at all', () => {
    const base = (o: Record<string, unknown>) =>
      buildPolicyView({
        config,
        allowlist: new AllowlistEngine({ mac: list(o) } as unknown as Record<string, AgentConfig>),
        registry: { getAllTools: () => [] } as never,
      }).tools.map((t) => t.agents.mac.base);
    // Order: tv/install-app, tv/logs
    expect(base({ allow: ['tv/*'], deny: ['tv/install-app'] })).toEqual(['deny', 'allow']);
    // A ban on something the agent does not have anyway is still no access.
    expect(base({ deny: ['tv/*'] })).toEqual(['none', 'none']);
  });
});
