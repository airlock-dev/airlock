import { afterEach, expect, it, vi } from 'vitest';
import { AgentConfig, ProfileConfig } from '../src/config/schema.js';
import { resolveAgentPermissions } from '../src/config/profiles.js';
import { evaluateRisk } from '../src/risk.js';

afterEach(() => vi.unstubAllGlobals());
it('combines profile floors, MCP hints and argument rules across aliases', async () => {
  const agent = AgentConfig.parse({
    extends: ['bank'],
    risk: [
      { tools: ['alias/*'], level: 'low' },
      { tools: ['bank/*'], when: { field: 'amount', at_least: 100 }, labels: ['financial'] },
    ],
  });
  const policy = resolveAgentPermissions(agent, {
    bank: ProfileConfig.parse({ risk: [{ tools: ['bank/*'], level: 'high' }] }),
  });
  const check = (amount: number) =>
    evaluateRisk(
      { ...policy, risk_options: { annotations: true } },
      ['bank/pay', 'alias/send'],
      { amount },
      () => ({}),
      { openWorldHint: true }
    );
  expect(await check(99)).toMatchObject({ level: 'high', confirm: true, delayMs: 0 });
  expect(await check(100)).toMatchObject({
    level: 'critical',
    delayMs: 3000,
    reasons: expect.arrayContaining(['MCP · open_world', 'Argument amount · financial']),
  });
});
it('matches untrusted recipients and retains ordinary behavior when disabled', async () => {
  const rule = {
    tools: ['mail/*'],
    when: { field: 'to', outside: ['self'] },
    labels: ['external' as const],
  };
  const check = (to: unknown) => evaluateRisk({ risk: [rule] }, ['mail/send'], { to }, () => ({}));
  expect(await check('self')).toBeUndefined();
  expect(await check(['self', 'other'])).toMatchObject({ level: 'medium', confirm: false });
  expect(
    await evaluateRisk({}, ['mail/send'], {}, () => ({}), { destructiveHint: true })
  ).toBeUndefined();
});
it('combines labels from independent sources without lowering the floor', async () => {
  const risk = await evaluateRisk(
    {
      risk: [{ tools: ['*'], labels: ['production'] }],
      risk_options: {
        annotations: true,
        combinations: [{ all: ['production', 'destructive'], level: 'critical' }],
      },
    },
    ['db/drop'],
    {},
    () => ({}),
    { destructiveHint: true }
  );
  expect(risk?.level).toBe('critical');
});
it('only sends selected redacted scalar fields and accepts additive labels only', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const run = (content: string) => {
    fetchMock.mockResolvedValueOnce(Response.json({ choices: [{ message: { content } }] }));
    return evaluateRisk(
      {
        risk: [{ tools: ['*'], level: 'high' }],
        risk_options: {
          classifier: {
            endpoint: 'http://localhost/v1/chat/completions',
            tools: ['*'],
            fields: ['amount', 'memo'],
            model: 'fixture',
          },
        },
      },
      ['bank/pay'],
      { memo: 'private' },
      () => ({ amount: 100, memo: '[redacted]', other: 'private' })
    );
  };
  expect((await run('{"add_labels":[]}'))?.level).toBe('high');
  expect(JSON.parse(JSON.parse(fetchMock.mock.calls[0][1].body).messages[1].content)).toEqual({
    tool: 'bank/pay',
    args: { amount: 100, memo: '[redacted]' },
  });
  expect((await run('{"add_labels":["financial"]}'))?.level).toBe('critical');
  for (const invalid of [
    '{"level":"low","add_labels":[]}',
    '{"add_labels":["bogus"]}',
    'invalid',
  ]) {
    expect((await run(invalid))?.reasons).toContain('Classifier unavailable');
  }
});
