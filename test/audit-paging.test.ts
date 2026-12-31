import Fastify from 'fastify';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditApiPlugin } from '../src/audit/api.js';
import { AuditLogger } from '../src/audit/logger.js';
import type { AuditConfig } from '../src/config/schema.js';

// GET /audit?before=<id> and ?request_id=<id>[,<id>…]
let dir: string;
let logger: AuditLogger;
let app: ReturnType<typeof Fastify>;
const all = '9007199254740991';

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'audit-page-'));
  logger = new AuditLogger({
    db_path: join(dir, 'a.db'),
    redact_fields: [],
    retention_days: 0,
  } as unknown as AuditConfig);
  app = Fastify({ logger: false });
  await app.register(auditApiPlugin, { auditLogger: logger, authRequired: false });
  // ids 1..7, three calls, interleaved
  for (const [call, result] of [
    ['a', 'received'],
    ['b', 'received'],
    ['a', 'dispatched'],
    ['c', 'received'],
    ['a', 'success'],
    ['b', 'denied'],
    ['c', 'success'],
  ])
    logger.log({
      agent_id: call === 'b' ? 'agent-a' : 'mac',
      tool: 't',
      args: '{}',
      result,
      request_id: call,
    } as never);
});
afterEach(async () => {
  await app.close();
  (logger as unknown as { close?: () => void }).close?.();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (query: string) => {
  const res = await app.inject({ method: 'GET', url: `/audit${query}` });
  return { status: res.statusCode, body: res.json() };
};
const ids = async (query: string) => (await get(query)).body.map((r: { id: number }) => r.id);

describe('audit paging', () => {
  it('before is exclusive and newest first', async () => {
    expect(await ids('?before=5')).toEqual([4, 3, 2, 1]);
    expect(await ids('?before=1')).toEqual([]);
    expect(await ids(`?before=${all}`)).toEqual([7, 6, 5, 4, 3, 2, 1]);
  });

  it('pages through everything once, without gaps', async () => {
    const seen: number[] = [];
    for (let before = all; ; before = String(seen.at(-1))) {
      const page = await ids(`?before=${before}&limit=3`);
      if (!page.length) break;
      seen.push(...page);
    }
    expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1]);
  });

  it.each([1, 2, 3, 7])(
    'walks every row once from the first page on when timestamps are out of order (limit %i)',
    async (limit) => {
      const db = (logger as unknown as { db: { db: { prepare(s: string): { run(): void } } } }).db
        .db;
      db.prepare("UPDATE audit_log SET ts = '2099-01-01T00:00:00.000Z' WHERE id = 2").run();
      db.prepare("UPDATE audit_log SET ts = '2001-01-01T00:00:00.000Z' WHERE id = 6").run();

      const seen: number[] = [];
      let page = await ids(`?limit=${limit}`);
      while (page.length > 0) {
        seen.push(...page);
        page = await ids(`?limit=${limit}&before=${page.at(-1)}`);
      }
      expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1]);
    }
  );

  it('request_id returns all rows of these calls', async () => {
    expect(await ids('?request_id=a')).toEqual([5, 3, 1]);
    expect(await ids('?request_id=c,b')).toEqual([7, 6, 4, 2]);
    expect(await ids('?request_id=nope')).toEqual([]);
    expect(await ids('?request_id=a&before=5')).toEqual([3, 1]);
    expect(await ids('?request_id=a,b&limit=2')).toEqual([6, 5]);
    expect(await ids(`?before=${all}&agent=agent-a`)).toEqual([6, 2]);
  });

  it('binds ids instead of writing them into the SQL', async () => {
    const evil = encodeURIComponent("a') OR 1=1 --");
    expect(await ids(`?request_id=${evil}`)).toEqual([]);
    expect(await ids('?request_id=a')).toHaveLength(3);
  });

  it('accepts 200 ids and refuses 201', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `x${i}`);
    expect(await ids(`?request_id=${[...many(199), 'a'].join(',')}`)).toEqual([5, 3, 1]);
    expect((await get(`?request_id=${many(201).join(',')}`)).status).toBe(400);
  });

  it('refuses invalid values', async () => {
    for (const q of [
      'before=',
      'before=0',
      'before=-1',
      'before=1.5',
      'before=1e3',
      'before=0x10',
      'before=abc',
      'before=%201',
      'before=9007199254740992',
      'before=1&before=2',
      'request_id=',
      'request_id=a,,b',
      'request_id=,',
      'request_id=a&request_id=b',
    ]) {
      const res = await get(`?${q}`);
      expect([q, res.status, typeof res.body.error]).toEqual([q, 400, 'string']);
    }
  });

  it('returns the same rows and fields without the new parameters', async () => {
    const res = await get('');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(7);
    expect(Object.keys(res.body[0]).sort()).toEqual([
      'agent_id',
      'args',
      'duration_ms',
      'error',
      'hitl_code',
      'id',
      'request_id',
      'result',
      'tool',
      'ts',
    ]);
    expect(await get('?limit=2')).toMatchObject({ status: 200 });
    expect(await ids('?agent=agent-a')).toHaveLength(2);
  });
});
