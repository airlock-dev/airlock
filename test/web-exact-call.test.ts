import { expect, it } from 'vitest';
import { buildGrantChoices } from '../web/src/inbox.js';
import { normalizePending } from '../web/src/store.js';

const request = normalizePending({
  id: 'req-1',
  tool: 'mail/read',
  agentId: 'research',
  kind: 'call',
  grantOptions: [{ scope: 'call', label: 'Same tool and arguments' }],
});

it('offers exact-call grants first and sends only the scope and duration', () => {
  const choices = buildGrantChoices(request);
  expect(choices.slice(0, 2).map((choice) => choice.options)).toEqual([
    { grantScope: 'call', durationMs: 900_000 },
    { grantScope: 'call', durationMs: 3_600_000 },
  ]);
  expect(choices[2].options.grantScope).toBe('tool');
});

it('hides exact-call grants unless offered for a routine tool request', () => {
  for (const pending of [
    { ...request, grantOptions: undefined },
    { ...request, tool: 'event:mail/new' },
    { ...request, escalated: true },
    ...(['plan', 'question', 'result'] as const).map((kind) => ({ ...request, kind })),
  ]) {
    expect(buildGrantChoices(pending).some((c) => c.options.grantScope === 'call')).toBe(false);
  }
});
