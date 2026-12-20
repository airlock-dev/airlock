import { describe, expect, it } from 'vitest';
import { GatewayConfig } from '../src/config/schema.js';
import { Gateway } from '../src/gateway.js';

type SessionIds = { downstreamSessionIdFor(agentId: string, key: string): string };
const gateway = (server: Record<string, unknown> = {}) =>
  new Gateway(GatewayConfig.parse({ agents: { a: {}, b: {} }, server })) as unknown as SessionIds;
const keyed = (key: string) => gateway({ session_id_key: key });

describe('stable session ids (server.session_id_key)', () => {
  it('are the same in a new process and differ per agent, session and key', () => {
    const id = keyed('key-1').downstreamSessionIdFor('a', 'a:chat');
    expect(keyed('key-1').downstreamSessionIdFor('a', 'a:chat')).toBe(id);
    expect(id).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    const others = [
      keyed('key-1').downstreamSessionIdFor('b', 'a:chat'),
      keyed('key-1').downstreamSessionIdFor('a', 'a:chat2'),
      keyed('key-2').downstreamSessionIdFor('a', 'a:chat'),
    ];
    expect(new Set([id, ...others]).size).toBe(4);
  });

  it('survive eviction from the per-agent cache', () => {
    const g = keyed('key-1');
    const id = g.downstreamSessionIdFor('a', 'a:chat');
    for (let i = 0; i < 10_001; i++) g.downstreamSessionIdFor('a', `a:${i}`);
    expect(g.downstreamSessionIdFor('a', 'a:chat')).toBe(id);
  });

  it('stay random without a key, also when a management secret is set', () => {
    for (const server of [{}, { management_api: { api_secret: 'management-secret' } }]) {
      const id = gateway(server).downstreamSessionIdFor('a', 'a:chat');
      expect(gateway(server).downstreamSessionIdFor('a', 'a:chat')).not.toBe(id);
    }
  });
});
