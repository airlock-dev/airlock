import { closeSync, createReadStream, openSync } from 'fs';
import { childLogger } from '../../util/logger.js';
import type { HitlProvider, HitlNotification, ApprovalApi } from './types.js';

const log = childLogger('hitl-tui');

// ANSI helpers
const ESC = '\x1b[';
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const RESET = `${ESC}0m`;
const GREEN = `${ESC}32m`;
const RED = `${ESC}31m`;
const YELLOW = `${ESC}33m`;
const CYAN = `${ESC}36m`;

interface PendingItem {
  req: HitlNotification;
  status: 'pending' | 'approved' | 'denied';
}

export class TuiHitlProvider implements HitlProvider {
  private tty?: { destroy?: () => void; setRawMode?: (mode: boolean) => void };
  private items: PendingItem[] = [];
  private selected = 0;
  private active = false;

  constructor(private approvalApi: ApprovalApi) {}

  async init(): Promise<void> {
    this.active = true;

    // Open /dev/tty only during init() so headless MCP hosts (Claude Code, Cursor, Desktop) do not
    // crash on startup with an unhandled ENXIO error from createReadStream('/dev/tty').
    let ttyFd: number | undefined;
    try {
      ttyFd = openSync('/dev/tty', 'r');
    } catch (err) {
      log.warn(
        { reason: err instanceof Error ? err.message : String(err) },
        'TUI HITL provider has no controlling terminal (/dev/tty unavailable); use approvals.provider.type: dashboard, macos, telegram, or slack for headless MCP hosts'
      );
      return;
    }

    try {
      const ttyMod = await import('tty');
      if (ttyMod.isatty(ttyFd)) {
        const ttyReadStream = new ttyMod.ReadStream(ttyFd);
        ttyReadStream.setRawMode(true);
        ttyReadStream.setEncoding('utf8');
        ttyReadStream.on('data', (key: string) => this.handleKey(key));
        ttyReadStream.on('error', (err) => {
          log.warn({ err }, 'TUI /dev/tty stream error');
        });
        ttyReadStream.resume();
        this.tty = ttyReadStream;
      } else {
        const stream = createReadStream('', { fd: ttyFd, encoding: 'utf8', autoClose: true });
        stream.on('data', (chunk: Buffer | string) => {
          for (const ch of String(chunk)) this.handleKey(ch);
        });
        stream.on('error', (err) => {
          log.warn({ err }, 'TUI stream error');
        });
        stream.resume();
        this.tty = stream;
      }
    } catch (err) {
      try {
        closeSync(ttyFd);
      } catch {
        /* ignore */
      }
      log.warn(
        { reason: err instanceof Error ? err.message : String(err) },
        'Failed to initialize TUI /dev/tty reader'
      );
      return;
    }

    log.info('TUI HITL provider ready — approve/deny from your terminal');
  }

  stop(): Promise<void> {
    this.active = false;
    try {
      this.tty?.setRawMode?.(false);
    } catch {
      /* swallow */
    }
    try {
      this.tty?.destroy?.();
    } catch {
      /* swallow */
    }
    this.tty = undefined;
    return Promise.resolve();
  }

  notify(requests: HitlNotification[]): Promise<void> {
    for (const req of requests) {
      this.items.push({ req, status: 'pending' });
    }
    this.render();
    return Promise.resolve();
  }

  private handleKey(key: string): void {
    if (!this.active) return;

    // Ctrl-C. Raw mode turns it into a plain byte instead of SIGINT, so re-raise the signal: the
    // process's own handler then runs a graceful shutdown. Checked before anything else so it works
    // with nothing pending too.
    if (key === '\x03') {
      process.kill(process.pid, 'SIGINT');
      return;
    }

    const pending = this.items.filter((i) => i.status === 'pending');
    if (pending.length === 0) return;

    // j / down arrow
    if (key === 'j' || key === `${ESC}B`) {
      this.selected = Math.min(this.selected + 1, pending.length - 1);
      this.render();
      return;
    }

    // k / up arrow
    if (key === 'k' || key === `${ESC}A`) {
      this.selected = Math.max(this.selected - 1, 0);
      this.render();
      return;
    }

    // A = approve every visible pending request (flagged ones excepted)
    if (key === 'A') {
      // Plans and questions need their own look, as do flagged calls.
      const routine = pending.filter(
        (item) => !item.req.escalated && (item.req.kind ?? 'call') === 'call'
      );
      for (const item of routine) {
        item.status = 'approved';
        this.approvalApi.approveByCode(item.req.code);
      }
      log.info({ count: routine.length }, 'Approved all via TUI');
      this.selected = 0;
      this.render();
      return;
    }

    if ((key === 'a' || key === 't') && pending[this.selected]?.req.kind === 'result') return;

    if ((key === 'a' || key === 't') && pending[this.selected]?.req.risk?.confirm) return;
    // t = approve and allow this tool for 15 minutes
    if (key === 't') {
      const item = pending[this.selected];
      if (item) {
        item.status = 'approved';
        try {
          this.approvalApi.approveByCode(item.req.code, {
            grant: { scope: 'tool', durationMs: 15 * 60_000 },
          });
        } catch (err) {
          log.warn({ err, code: item.req.code }, 'Grant rejected; approved once');
          this.approvalApi.approveByCode(item.req.code);
        }
        log.info({ code: item.req.code }, 'Approved with 15m tool grant via TUI');
        this.selected = Math.min(this.selected, Math.max(pending.length - 2, 0));
        this.render();
      }
      return;
    }

    // a = approve
    if (key === 'a') {
      const item = pending[this.selected];
      if (item) {
        item.status = 'approved';
        this.approvalApi.approveByCode(item.req.code);
        log.info({ code: item.req.code }, 'Approved via TUI');
        this.selected = Math.min(this.selected, Math.max(pending.length - 2, 0));
        this.render();
      }
      return;
    }

    // d = deny
    if (key === 'd' || key === 'D') {
      const item = pending[this.selected];
      if (item) {
        item.status = 'denied';
        this.approvalApi.denyByCode(item.req.code, 'Denied via TUI');
        log.info({ code: item.req.code }, 'Denied via TUI');
        this.selected = Math.min(this.selected, Math.max(pending.length - 2, 0));
        this.render();
      }
      return;
    }
  }

  private render(): void {
    const out = process.stderr;
    const pending = this.items.filter((i) => i.status === 'pending');
    const resolved = this.items.filter((i) => i.status !== 'pending');

    const lines: string[] = [];
    lines.push('');
    lines.push(
      `${BOLD}${CYAN}  Airlock Approvals${RESET}  ${DIM}[a]pprove  [A]pprove all  [t] allow tool 15m  [d]eny  [j/k] navigate${RESET}`
    );
    lines.push(`${DIM}  ${'─'.repeat(60)}${RESET}`);

    if (pending.length === 0) {
      lines.push(`${DIM}  No pending requests${RESET}`);
    } else {
      for (let i = 0; i < pending.length; i++) {
        const item = pending[i];
        const selected = i === this.selected;
        const prefix = selected ? `${BOLD}${YELLOW} ▸ ` : `${DIM}   `;
        const args = this.formatArgs(item.req.args);
        lines.push(
          `${prefix}${selected ? BOLD : ''}${item.req.tool}${RESET}` +
            `  ${DIM}agent:${item.req.agentId}${RESET}` +
            `  ${DIM}[${item.req.code}]${RESET}`
        );
        lines.push(`${selected ? '     ' : '     '}${DIM}${args}${RESET}`);
        if (item.req.risk)
          lines.push(
            `  ${item.req.risk.level.toUpperCase()} RISK · ${item.req.risk.reasons.join(', ')}${item.req.risk.confirm ? ' · Confirm in dashboard or companion' : ''}`
          );
        if (item.req.kind === 'result')
          lines.push(
            '     Open the dashboard or companion to review and share. Press d to withhold.'
          );
        if (item.req.context?.reason) {
          lines.push(
            `     ${YELLOW}request reason:${RESET} ${DIM}${item.req.context.reason}${RESET}`
          );
        }
        if (item.req.context?.note) {
          lines.push(`     ${CYAN}request note:${RESET} ${DIM}${item.req.context.note}${RESET}`);
        }
        if (item.req.sandbox) {
          const sandbox = item.req.sandbox.summary.join(' | ');
          lines.push(`     ${CYAN}sandbox:${RESET} ${DIM}${sandbox}${RESET}`);
        }
      }
    }

    // Show recently resolved
    const recent = resolved.slice(-3);
    if (recent.length > 0) {
      lines.push(`${DIM}  ${'─'.repeat(60)}${RESET}`);
      for (const item of recent) {
        const color = item.status === 'approved' ? GREEN : RED;
        lines.push(
          `${DIM}   ${color}${item.status}${RESET}${DIM}  ${item.req.tool}  [${item.req.code}]${RESET}`
        );
      }
    }

    lines.push('');

    // Clear previous output and write new
    out.write(`${ESC}2J${ESC}H`); // clear screen, cursor to top
    out.write(lines.join('\n'));
  }

  private formatArgs(args: Record<string, unknown>): string {
    const parts = Object.entries(args).map(([k, v]) => {
      const val =
        typeof v === 'string'
          ? v.length > 40
            ? `"${v.slice(0, 40)}..."`
            : `"${v}"`
          : JSON.stringify(v);
      return `${k}: ${val}`;
    });
    const str = parts.join(', ');
    return str.length > 70 ? str.slice(0, 70) + '...' : str;
  }
}
