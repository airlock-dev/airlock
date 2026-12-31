import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter, Readable } from 'stream';
import { StdioHitlProvider } from '../src/hitl/providers/stdio.js';
import { TelegramHitlProvider } from '../src/hitl/providers/telegram.js';
import { formatBatch } from '../src/hitl/formatter.js';
import { parseApprovalCommand } from '../src/hitl/parser.js';
import type { ApprovalApi, HitlNotification } from '../src/hitl/providers/types.js';

// ─── parseApprovalCommand (shared parser) ────────────────────────────────────

describe('parseApprovalCommand()', () => {
  it('parses approve command', () => {
    const result = parseApprovalCommand('approve ABC123');
    expect(result).toEqual({ type: 'approve', code: 'ABC123' });
  });

  it('parses deny command', () => {
    const result = parseApprovalCommand('deny ABC123');
    expect(result).toEqual({ type: 'deny', code: 'ABC123' });
  });

  it('parses deny with reason', () => {
    const result = parseApprovalCommand('deny ABC123 too risky');
    expect(result).toEqual({ type: 'deny', code: 'ABC123', reason: 'too risky' });
  });

  it('is case-insensitive', () => {
    expect(parseApprovalCommand('APPROVE abc123')).toMatchObject({
      type: 'approve',
      code: 'ABC123',
    });
    expect(parseApprovalCommand('Deny ABC123')).toMatchObject({ type: 'deny', code: 'ABC123' });
  });

  it('returns null for non-matching input', () => {
    expect(parseApprovalCommand('hello world')).toBeNull();
    expect(parseApprovalCommand('approve')).toBeNull(); // no code
    expect(parseApprovalCommand('approve SHORT')).toBeNull(); // too short (5 chars)
    expect(parseApprovalCommand('approve TOOLONGCODE1')).toBeNull(); // too long (11 chars)
    expect(parseApprovalCommand('')).toBeNull();
  });

  it('parses openclaw-style prefixed commands', () => {
    expect(parseApprovalCommand('hitl approve ABC123')).toEqual({
      type: 'approve',
      code: 'ABC123',
    });
    expect(parseApprovalCommand('hitl deny ABC123 reason here')).toEqual({
      type: 'deny',
      code: 'ABC123',
      reason: 'reason here',
    });
  });
});

// ─── StdioHitlProvider ────────────────────────────────────────────────────────

function makeApprovalApi() {
  return { approve: vi.fn(), deny: vi.fn(), approveByCode: vi.fn(), denyByCode: vi.fn() };
}

function makeNotification(overrides: Partial<HitlNotification> = {}): HitlNotification {
  return {
    id: '1',
    code: 'ABC123',
    agentId: 'agent1',
    tool: 'github/create_pr',
    args: {},
    timeoutMs: 300000,
    ...overrides,
  };
}

describe('StdioHitlProvider', () => {
  it('calls approve when "approve <CODE>" line received', async () => {
    const api = makeApprovalApi();
    const stream = new Readable({ read() {} });
    const provider = new StdioHitlProvider(api, stream);
    await provider.init();
    stream.push('approve ABC123\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(api.approveByCode).toHaveBeenCalledWith('ABC123');
  });

  it('calls deny when "deny <CODE>" line received', async () => {
    const api = makeApprovalApi();
    const stream = new Readable({ read() {} });
    const provider = new StdioHitlProvider(api, stream);
    await provider.init();
    stream.push('deny ABC123\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(api.denyByCode).toHaveBeenCalledWith('ABC123', undefined);
  });

  it('calls deny with reason', async () => {
    const api = makeApprovalApi();
    const stream = new Readable({ read() {} });
    const provider = new StdioHitlProvider(api, stream);
    await provider.init();
    stream.push('deny ABC123 not today\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(api.denyByCode).toHaveBeenCalledWith('ABC123', 'not today');
  });

  it('ignores non-approval input', async () => {
    const api = makeApprovalApi();
    const stream = new Readable({ read() {} });
    const provider = new StdioHitlProvider(api, stream);
    await provider.init();
    stream.push('hello world\n');
    stream.push('random text\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(api.approveByCode).not.toHaveBeenCalled();
    expect(api.denyByCode).not.toHaveBeenCalled();
  });

  it('is case-insensitive for commands', async () => {
    const api = makeApprovalApi();
    const stream = new Readable({ read() {} });
    const provider = new StdioHitlProvider(api, stream);
    await provider.init();
    stream.push('APPROVE ABC123\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(api.approveByCode).toHaveBeenCalledWith('ABC123');
  });

  it('writes formatted notification to stderr on notify()', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const provider = new StdioHitlProvider(makeApprovalApi());
    await provider.notify([makeNotification({ code: 'XYZ999' })]);
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('XYZ999'));
    stderrSpy.mockRestore();
  });

  it('stop() closes readline without throwing', async () => {
    const stream = new Readable({ read() {} });
    const provider = new StdioHitlProvider(makeApprovalApi(), stream);
    await provider.init();
    await expect(provider.stop()).resolves.not.toThrow();
  });
});

// ─── TelegramHitlProvider ─────────────────────────────────────────────────────

function makeTelegramProvider(api: ApprovalApi = makeApprovalApi()) {
  return new TelegramHitlProvider({ bot_token: 'test-token', chat_id: '12345' }, api);
}

function makeFetchWithUpdates(
  updates: Array<{ update_id: number; message?: { text: string; chat?: { id: number } } }>
) {
  return vi.fn().mockImplementation((url: string) => {
    if (url.includes('getUpdates')) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true, result: updates }),
      });
    }
    // sendMessage
    return Promise.resolve({ ok: true, status: 200 });
  });
}

describe('TelegramHitlProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('sends notification via sendMessage API', async () => {
    const fetch = makeFetchWithUpdates([]);
    vi.stubGlobal('fetch', fetch);
    const provider = makeTelegramProvider();
    await provider.init();
    await provider.notify([makeNotification({ code: 'TG1234' })]);
    const sendCall = (fetch as ReturnType<typeof vi.fn>).mock.calls.find(([url]: [string]) =>
      url.includes('sendMessage')
    );
    expect(sendCall).toBeDefined();
    const body = JSON.parse(sendCall[1].body);
    expect(body.chat_id).toBe('12345');
    expect(body.text).toContain('TG1234');
    await provider.stop();
  });

  it('sends long approval details in full and places buttons on the final part', async () => {
    const fetch = makeFetchWithUpdates([]);
    vi.stubGlobal('fetch', fetch);
    const provider = makeTelegramProvider();
    const request = makeNotification({
      code: 'TG1234',
      tool: 'mail/mail_send_email',
      args: { attachments: Array.from({ length: 10 }, (_, i) => `${i}-${'📎'.repeat(240)}.pdf`) },
    });
    await provider.notify([request]);
    const bodies = fetch.mock.calls.map((call) => JSON.parse(call[1].body));
    expect(bodies.length).toBeGreaterThan(1);
    expect(bodies.every((body) => body.text.length <= 4096)).toBe(true);
    expect(bodies.slice(0, -1).every((body) => !body.reply_markup)).toBe(true);
    expect(bodies.at(-1).reply_markup).toBeDefined();
    expect(bodies.map((body) => body.text.replace(/^\[TG1234 \d+\/\d+\]\n/, '')).join('')).toBe(
      formatBatch([request], { fullArgs: true })
    );
  });

  it('does not send later parts or approval buttons when a part fails', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    vi.stubGlobal('fetch', fetch);
    const provider = makeTelegramProvider();
    await provider.notify([makeNotification({ args: { files: ['x'.repeat(8000)] } })]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body).reply_markup).toBeUndefined();
  });

  it('serializes simultaneous notifications and blocks approvals until delivery completes', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const fetch = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) await gate;
      return { ok: true, status: 200 };
    });
    vi.stubGlobal('fetch', fetch);
    const api = makeApprovalApi();
    const provider = makeTelegramProvider(api);
    const requestA = makeNotification({ code: 'AAA111', args: { files: ['a'.repeat(8000)] } });
    const requestB = makeNotification({ code: 'BBB222', args: { files: ['b'.repeat(8000)] } });
    const a = provider.notify([requestA]);
    const b = provider.notify([requestB]);
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    const handle = provider as unknown as { handleUpdate: (update: unknown) => Promise<void> };
    await handle.handleUpdate({ message: { chat: { id: 12345 }, text: 'approve AAA111' } });
    expect(api.approveByCode).not.toHaveBeenCalled();
    releaseFirst();
    await Promise.all([a, b]);
    const bodies = fetch.mock.calls.map((call) => JSON.parse(call[1].body));
    const ids = bodies.map((body) => body.text.match(/^\[(AAA111|BBB222) /)?.[1]);
    expect(ids).toEqual([
      ...ids.filter((id) => id === 'AAA111'),
      ...ids.filter((id) => id === 'BBB222'),
    ]);
    expect(ids.filter((id) => id === 'AAA111').length).toBeGreaterThan(1);
    expect(ids.filter((id) => id === 'BBB222').length).toBeGreaterThan(1);
    await handle.handleUpdate({ message: { chat: { id: 12345 }, text: 'approve AAA111' } });
    expect(api.approveByCode).toHaveBeenCalledWith('AAA111');
  });

  it('blocks manual batch approval after incomplete delivery', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    vi.stubGlobal('fetch', fetch);
    const api = makeApprovalApi();
    const provider = makeTelegramProvider(api);
    await provider.notify([
      makeNotification({
        code: 'AAA111',
        batchCode: 'BAT123',
        args: { files: ['x'.repeat(8000)] },
      }),
      makeNotification({ code: 'BBB222', batchCode: 'BAT123' }),
    ]);
    const handle = provider as unknown as { handleUpdate: (update: unknown) => Promise<void> };
    await handle.handleUpdate({ message: { chat: { id: 12345 }, text: 'approve all BAT123' } });
    expect(api.approveByCode).not.toHaveBeenCalled();
  });

  it('limits grants to one call while any Telegram notification is incomplete', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetch);
    const api = makeApprovalApi();
    const provider = makeTelegramProvider(api);
    await provider.notify([makeNotification({ code: 'AAA111' })]);
    await provider.notify([makeNotification({ code: 'BBB222' })]);
    const handle = provider as unknown as { handleUpdate: (update: unknown) => Promise<void> };
    await handle.handleUpdate({
      message: { chat: { id: 12345 }, text: 'approve BBB222 2m provider' },
    });
    expect(api.approveByCode).toHaveBeenCalledWith('BBB222');
  });

  it('clears a failed notification after successful denial so later grants can proceed', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetch);
    const api = makeApprovalApi();
    api.denyByCode.mockReturnValue(true);
    const provider = makeTelegramProvider(api);
    await provider.notify([makeNotification({ code: 'AAA111', timeoutMs: 0 })]);
    const handle = provider as unknown as { handleUpdate: (update: unknown) => Promise<void> };
    await handle.handleUpdate({ message: { chat: { id: 12345 }, text: 'deny AAA111' } });
    await provider.notify([makeNotification({ code: 'BBB222' })]);
    await handle.handleUpdate({
      message: { chat: { id: 12345 }, text: 'approve BBB222 2m provider' },
    });
    expect(api.approveByCode).toHaveBeenCalledWith('BBB222', {
      grant: { scope: 'provider', durationMs: 120000 },
    });
  });

  it('continues the queue when an earlier send times out', async () => {
    const abort = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(abort.signal);
    const fetch = vi
      .fn()
      .mockImplementationOnce(
        (_url, options) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new Error('timeout')));
          })
      )
      .mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetch);
    const provider = makeTelegramProvider();
    const first = provider.notify([makeNotification({ code: 'AAA111' })]);
    const second = provider.notify([makeNotification({ code: 'BBB222' })]);
    await Promise.resolve();
    abort.abort();
    await expect(first).rejects.toThrow('timeout');
    await second;
    expect(fetch).toHaveBeenCalledTimes(2);
    timeout.mockRestore();
  });

  it('blocks approval and reports a request too large to display', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetch);
    const api = makeApprovalApi();
    const provider = makeTelegramProvider(api);
    await provider.notify([
      makeNotification({ code: 'AAA111', args: { body: 'x'.repeat(80000) } }),
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body).text).toContain(
      'could not be displayed in full'
    );
    const handle = provider as unknown as { handleUpdate: (update: unknown) => Promise<void> };
    await handle.handleUpdate({ message: { chat: { id: 12345 }, text: 'approve AAA111' } });
    expect(api.approveByCode).not.toHaveBeenCalled();
  });

  it('calls approve when polling returns approve message', async () => {
    vi.useRealTimers();
    const api = makeApprovalApi();
    const fetch = makeFetchWithUpdates([
      { update_id: 1, message: { text: 'approve AB1234', chat: { id: 99 } } },
    ]);
    vi.stubGlobal('fetch', fetch);
    const provider = new TelegramHitlProvider({ bot_token: 'tok', chat_id: '99' }, api);
    await provider.init();
    // Let poll run
    await new Promise((r) => setTimeout(r, 1100));
    await provider.stop();
    expect(api.approveByCode).toHaveBeenCalledWith('AB1234');
    vi.useFakeTimers();
  });

  it('calls deny when polling returns deny message', async () => {
    vi.useRealTimers();
    const api = makeApprovalApi();
    const fetch = makeFetchWithUpdates([
      { update_id: 2, message: { text: 'deny AB1234 nope', chat: { id: 99 } } },
    ]);
    vi.stubGlobal('fetch', fetch);
    const provider = new TelegramHitlProvider({ bot_token: 'tok', chat_id: '99' }, api);
    await provider.init();
    await new Promise((r) => setTimeout(r, 1100));
    await provider.stop();
    expect(api.denyByCode).toHaveBeenCalledWith('AB1234', 'nope');
    vi.useFakeTimers();
  });

  it('ignores messages from unauthorized chats', async () => {
    vi.useRealTimers();
    const api = makeApprovalApi();
    const fetch = makeFetchWithUpdates([
      { update_id: 1, message: { text: 'approve AB1234', chat: { id: 777 } } },
    ]);
    vi.stubGlobal('fetch', fetch);
    const provider = new TelegramHitlProvider({ bot_token: 'tok', chat_id: '99' }, api);
    await provider.init();
    await new Promise((r) => setTimeout(r, 1100));
    await provider.stop();
    expect(api.approveByCode).not.toHaveBeenCalled();
    vi.useFakeTimers();
  });

  it('advances lastUpdateId to prevent re-processing', async () => {
    vi.useRealTimers();
    const api = makeApprovalApi();
    let callCount = 0;
    const fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('getUpdates')) {
        callCount++;
        // First call returns update, second returns empty (since offset advanced)
        const result =
          callCount === 1
            ? [{ update_id: 5, message: { text: 'approve AB1234', chat: { id: 99 } } }]
            : [];
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ ok: true, result }),
        });
      }
      return Promise.resolve({ ok: true, status: 200 });
    });
    vi.stubGlobal('fetch', fetch);
    const provider = new TelegramHitlProvider({ bot_token: 'tok', chat_id: '99' }, api);
    await provider.init();
    await new Promise((r) => setTimeout(r, 2200)); // two poll cycles
    await provider.stop();
    // approve should only be called once
    expect(api.approveByCode).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
  });

  it('stop() prevents further polling', async () => {
    vi.useRealTimers();
    const fetch = makeFetchWithUpdates([]);
    vi.stubGlobal('fetch', fetch);
    const provider = makeTelegramProvider();
    await provider.init();
    await provider.stop();
    const callsBefore = (fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    await new Promise((r) => setTimeout(r, 1500));
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(callsBefore);
    vi.useFakeTimers();
  });
});
