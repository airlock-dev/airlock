import { describe, expect, it, vi } from 'vitest';
import { HitlEngine } from '../src/hitl/engine.js';
import { fingerprintCall, type ApprovalSubject } from '../src/hitl/grants.js';
import { parseGrantSpecInput } from '../src/hitl/grant-api.js';

function engine() {
  const audit = {
    insertHitl: vi.fn(),
    updateHitlStatus: vi.fn(),
    getHitlById: vi.fn(),
    getPendingHitl: vi.fn().mockReturnValue([]),
    log: vi.fn(),
  } as unknown as import('../src/audit/logger.js').AuditLogger;
  const provider = {
    init: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn().mockResolvedValue(undefined),
    updateApprovalStatus: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };
  return new HitlEngine(audit, provider, 5000);
}

function subject(
  args: Record<string, unknown>,
  extra: Partial<ApprovalSubject> = {}
): ApprovalSubject {
  return {
    agentId: 'agent-a',
    tool: 'tv/install',
    fingerprint: fingerprintCall('tv/install', args),
    provider: 'tv',
    tier: 'destructive',
    escalated: false,
    ...extra,
  };
}

function ask(e: HitlEngine, s: ApprovalSubject) {
  return e.create({
    agentId: s.agentId,
    tool: s.tool,
    args: {},
    kind: 'call',
    mode: 'sync',
    subject: s,
  });
}

describe('exact-call grants', () => {
  it('accepts scope=call in the API body', () => {
    expect(parseGrantSpecInput({ scope: 'call', duration_ms: 900000 }).spec).toEqual({
      scope: 'call',
      durationMs: 900000,
    });
  });

  it('covers the same arguments only', () => {
    const e = engine();
    const same = subject({ apk: 'a.apk' });
    const first = ask(e, same);
    const out = e.approve(first.id, { grant: { scope: 'call', durationMs: 900000 } });
    expect(out?.grant?.scope).toEqual({
      kind: 'call',
      tool: 'tv/install',
      fingerprint: same.fingerprint,
    });
    expect(e.consumeGrant(same)).toBeDefined();
    expect(e.consumeGrant(subject({ apk: 'b.apk' }))).toBeUndefined();
  });

  it('stays in its session when session-only', () => {
    const e = engine();
    const s1 = subject({ apk: 'a.apk' }, { sessionId: 's1' });
    const first = ask(e, s1);
    e.approve(first.id, { grant: { scope: 'call', durationMs: 900000, sessionOnly: true } });
    expect(e.consumeGrant(s1)).toBeDefined();
    expect(e.consumeGrant(subject({ apk: 'a.apk' }, { sessionId: 's2' }))).toBeUndefined();
  });
});
