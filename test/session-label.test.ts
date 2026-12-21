import { describe, expect, it, vi } from 'vitest';
import { HitlEngine } from '../src/hitl/engine.js';
import { fingerprintCall, type ApprovalSubject } from '../src/hitl/grants.js';
import { approvalSubjectFor } from '../src/middleware/core/hitl-gate.js';
import type { ToolCallContext } from '../src/middleware/types.js';

// the agent-supplied session id reaches the approver (pending list and webhook),
// while grants keep matching on the resolved downstream session id.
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

function subject(extra: Partial<ApprovalSubject> = {}): ApprovalSubject {
  return {
    agentId: 'agent-a',
    tool: 'tv/install',
    fingerprint: fingerprintCall('tv/install', {}),
    provider: 'tv',
    tier: 'destructive',
    escalated: false,
    ...extra,
  };
}

describe('session label in approval requests', () => {
  it('shows the agent-supplied session in pending requests and notifications', () => {
    const e = engine();
    const s = subject({ sessionId: 'opaque-1', sessionLabel: 'user@signal:agent-a:project-x:7f3' });
    const { id } = e.create({
      agentId: 'agent-a',
      tool: 'tv/install',
      args: {},
      kind: 'call',
      mode: 'sync',
      subject: s,
    });
    expect(e.getPending()[0].session).toBe('user@signal:agent-a:project-x:7f3');
    expect(e.buildNotification(id)?.session).toBe('user@signal:agent-a:project-x:7f3');
  });

  it('leaves the field out when the agent sent no session', () => {
    const e = engine();
    const { id } = e.create({
      agentId: 'agent-a',
      tool: 'tv/install',
      args: {},
      kind: 'call',
      mode: 'sync',
      subject: subject(),
    });
    expect(e.getPending()[0]).not.toHaveProperty('session');
    expect(e.buildNotification(id)).not.toHaveProperty('session');
  });

  it('copies the label from the call context into the approval subject', () => {
    const ctx = {
      agentId: 'agent-a',
      toolName: 'tv/install',
      args: {},
      meta: { downstreamSessionId: 'opaque-1', sessionLabel: 'agent-a:project-x' },
      deps: { registry: { toolTier: () => 'destructive' } },
    } as unknown as ToolCallContext;
    const s = approvalSubjectFor(ctx);
    expect(s.sessionLabel).toBe('agent-a:project-x');
    expect(s.sessionId).toBe('opaque-1');
  });
});
