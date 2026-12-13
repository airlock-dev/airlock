import { formatBatch } from '../formatter.js';
import { applyApprovalCommand, parseApprovalCommand, type ParsedApproval } from '../parser.js';
import type { HitlProvider, HitlNotification, ApprovalApi } from './types.js';
import { childLogger } from '../../util/logger.js';

const log = childLogger('hitl-telegram');

interface TelegramConfig {
  bot_token: string;
  chat_id: string;
}

interface TelegramInlineKeyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

interface TelegramCallbackAction {
  type: 'approve' | 'deny' | 'provider' | 'approve-all' | 'deny-all';
  code: string;
}

interface TelegramCallbackQuery {
  id: string;
  data?: string;
  message?: { message_id: number; chat: { id: number } };
}

const APPROVAL_CODE = /^[A-Z0-9]{6,8}$/;
const PROVIDER_GRANT_DURATION_MS = 2 * 60 * 1000;

function parseCallbackAction(data: string | undefined): TelegramCallbackAction | null {
  if (!data) return null;
  const match = /^(approve|deny|provider|approve-all|deny-all):([A-Z0-9]{6,8})$/.exec(data);
  if (!match) return null;
  return { type: match[1] as TelegramCallbackAction['type'], code: match[2] };
}

export class TelegramHitlProvider implements HitlProvider {
  private polling = false;
  private lastUpdateId = 0;
  private pollTimer?: NodeJS.Timeout;

  constructor(
    private config: TelegramConfig,
    private approvalApi: ApprovalApi
  ) {}

  private get apiBase(): string {
    return `https://api.telegram.org/bot${this.config.bot_token}`;
  }

  init(): Promise<void> {
    this.polling = true;
    this.schedulePoll();
    log.info({ chat_id: this.config.chat_id }, 'Telegram HITL provider started');
    return Promise.resolve();
  }

  async notify(requests: HitlNotification[]): Promise<void> {
    const text = formatBatch(requests);
    const replyMarkup = this.keyboardFor(requests);
    const res = await fetch(`${this.apiBase}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // No parse_mode: the text is plain, and tool names like gmail/read_email contain Markdown
      // metacharacters that make Telegram reject the message outright.
      body: JSON.stringify({
        chat_id: this.config.chat_id,
        text,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });
    if (!res.ok) {
      log.error({ status: res.status }, 'Failed to send Telegram notification');
    }
  }

  private schedulePoll(): void {
    if (!this.polling) return;
    this.pollTimer = setTimeout(() => {
      void this.poll();
    }, 1000);
    this.pollTimer.unref();
  }

  private async poll(): Promise<void> {
    try {
      const allowedUpdates = encodeURIComponent(JSON.stringify(['message', 'callback_query']));
      const res = await fetch(
        `${this.apiBase}/getUpdates?offset=${this.lastUpdateId + 1}&timeout=25&allowed_updates=${allowedUpdates}`
      );
      if (!res.ok) throw new Error(`getUpdates failed: ${res.status}`);

      const data = (await res.json()) as { ok: boolean; result: TelegramUpdate[] };
      if (data.ok && data.result.length > 0) {
        for (const update of data.result) {
          this.lastUpdateId = Math.max(this.lastUpdateId, update.update_id);
          await this.handleUpdate(update);
        }
      }
    } catch (err) {
      log.warn({ err }, 'Telegram poll error');
    }
    this.schedulePoll();
  }

  private keyboardFor(requests: HitlNotification[]): TelegramInlineKeyboard | undefined {
    if (requests.length === 1) {
      const request = requests[0];
      const kind = request.kind ?? 'call';
      if (kind !== 'call' && kind !== 'plan') return undefined;
      if (!APPROVAL_CODE.test(request.code)) return undefined;

      const rows: TelegramInlineKeyboard['inline_keyboard'] = [
        [
          {
            text: kind === 'plan' ? 'Plan freigeben' : 'Einmal erlauben',
            callback_data: `approve:${request.code}`,
          },
        ],
      ];
      const canGrantProvider =
        kind === 'call' &&
        Boolean(request.provider) &&
        request.grantOptions?.some((option) => option.scope === 'provider');
      if (canGrantProvider) {
        rows.push([
          {
            text: `Alle ${this.providerLabel(request.provider!)}-Tools · 2 Min.`,
            callback_data: `provider:${request.code}`,
          },
        ]);
      }
      rows.push([{ text: 'Ablehnen', callback_data: `deny:${request.code}` }]);
      return { inline_keyboard: rows };
    }

    const batchCode = requests[0]?.batchCode;
    if (
      !batchCode ||
      !APPROVAL_CODE.test(batchCode) ||
      !requests.every(
        (request) =>
          request.batchCode === batchCode &&
          (request.kind ?? 'call') === 'call' &&
          !request.escalated
      )
    ) {
      return undefined;
    }
    return {
      inline_keyboard: [
        [{ text: 'Batch freigeben', callback_data: `approve-all:${batchCode}` }],
        [{ text: 'Batch ablehnen', callback_data: `deny-all:${batchCode}` }],
      ],
    };
  }

  private providerLabel(provider: string): string {
    const normalized = provider.toLowerCase();
    if (normalized.includes('calendar') || normalized.includes('kalender')) return 'Kalender';
    if (normalized.includes('mail')) return 'Mail';
    return `Provider ${provider}`;
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query) {
      await this.handleCallback(update.callback_query);
      return;
    }

    const chatId = update.message?.chat?.id;
    const text = update.message?.text ?? '';

    // Only process messages from the configured chat
    if (chatId === undefined || String(chatId) !== this.config.chat_id) {
      log.warn(
        { chatId, expected: this.config.chat_id },
        'Ignoring message from unauthorized chat'
      );
      return;
    }

    const parsed = parseApprovalCommand(text);
    if (!parsed) return;
    this.applyCommand(parsed);
  }

  private async handleCallback(query: TelegramCallbackQuery): Promise<void> {
    const chatId = query.message?.chat?.id;
    if (chatId === undefined || String(chatId) !== this.config.chat_id) {
      log.warn(
        { chatId, expected: this.config.chat_id },
        'Ignoring callback from unauthorized chat'
      );
      await this.answerCallback(query.id, 'Nicht autorisiert.', true);
      return;
    }

    const action = parseCallbackAction(query.data);
    if (!action) {
      await this.answerCallback(query.id, 'Ungültige oder veraltete Schaltfläche.', true);
      return;
    }

    const parsed: ParsedApproval = {
      type: action.type === 'deny' || action.type === 'deny-all' ? 'deny' : 'approve',
      code: action.code,
      ...(action.type === 'provider'
        ? { grant: { scope: 'provider', durationMs: PROVIDER_GRANT_DURATION_MS } }
        : {}),
    };
    let restricted = false;
    let applied: boolean;
    try {
      applied = this.applyCommand(parsed, () => {
        restricted = true;
      });
    } catch (err) {
      log.warn({ err, code: action.code }, 'Telegram button action failed');
      await this.answerCallback(query.id, 'Anfrage abgelaufen oder bereits erledigt.', true);
      await this.removeKeyboard(query);
      return;
    }
    if (!applied) {
      await this.answerCallback(query.id, 'Anfrage abgelaufen oder bereits erledigt.', true);
      await this.removeKeyboard(query);
      return;
    }

    const answer =
      action.type === 'deny' || action.type === 'deny-all'
        ? 'Ablehnung übermittelt.'
        : action.type === 'approve-all'
          ? 'Batch-Freigabe übermittelt.'
          : restricted
            ? 'Nur Einmalfreigabe verwendet.'
            : action.type === 'provider'
              ? 'Provider-Freigabe übermittelt (2 Min.).'
              : 'Einmalfreigabe übermittelt.';
    await this.answerCallback(query.id, answer);
    await this.removeKeyboard(query);
  }

  private applyCommand(parsed: ParsedApproval, onRestricted?: (err: unknown) => void): boolean {
    log.info(
      { code: parsed.code, grant: parsed.grant },
      parsed.type === 'approve' ? 'Approve via Telegram' : 'Deny via Telegram'
    );
    try {
      return applyApprovalCommand(this.approvalApi, parsed, (err) => {
        onRestricted?.(err);
        log.warn({ err, code: parsed.code }, 'Approval command restricted');
      });
    } catch (err) {
      log.warn({ err, code: parsed.code }, 'Telegram approval command failed');
      if (!onRestricted) return false;
      throw err;
    }
  }

  private async answerCallback(
    callbackQueryId: string,
    text: string,
    showAlert = false
  ): Promise<void> {
    await this.callTelegramApi('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text,
      ...(showAlert ? { show_alert: true } : {}),
    });
  }

  private async removeKeyboard(query: TelegramCallbackQuery): Promise<void> {
    const message = query.message;
    if (!message) return;
    await this.callTelegramApi('editMessageReplyMarkup', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      reply_markup: { inline_keyboard: [] },
    });
  }

  private async callTelegramApi(method: string, body: Record<string, unknown>): Promise<void> {
    try {
      const res = await fetch(`${this.apiBase}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${method} failed: ${res.status}`);
      const result =
        typeof res.json === 'function'
          ? ((await res.json().catch(() => undefined)) as
              | { ok?: boolean; description?: string }
              | undefined)
          : undefined;
      if (result?.ok === false) {
        throw new Error(`${method} failed: ${result.description ?? 'Telegram API error'}`);
      }
    } catch (err) {
      log.warn({ err, method }, 'Telegram callback response failed');
    }
  }

  stop(): Promise<void> {
    this.polling = false;
    clearTimeout(this.pollTimer);
    return Promise.resolve();
  }
}

interface TelegramUpdate {
  update_id: number;
  message?: { text?: string; chat?: { id: number } };
  callback_query?: TelegramCallbackQuery;
}
