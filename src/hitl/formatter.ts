import type { HitlNotification } from './providers/types.js';

function formatArgValue(v: unknown, fullArgs: boolean): string {
  if (typeof v === 'string' && !fullArgs) {
    return v.length > 200 ? `"${v.slice(0, 200)}..." (truncated)` : `"${v}"`;
  }
  return JSON.stringify(v);
}

function formatPlan(req: HitlNotification, fullArgs: boolean): string {
  const calls = req.plan ?? [];
  const lines = calls.map((call, index) => {
    const args = Object.entries(call.args)
      .map(([k, v]) => `${k}=${formatArgValue(v, fullArgs)}`)
      .join(', ');
    return `  ${index + 1}. ${call.tool}${args ? ` (${args})` : ''}`;
  });
  return [`Plan: ${calls.length} call(s), each runnable once after approval`, ...lines].join('\n');
}

function grantHint(req: HitlNotification): string | undefined {
  if (!req.grantOptions?.length) return undefined;
  const words = ['tool'];
  if (req.tier === 'read') words.push('reads');
  else if (req.tier === 'write') words.push('writes');
  words.push('provider');
  return `Also allow similar calls: approve ${req.code} 15m [${words.join('|')}]`;
}

export function formatNotification(
  req: HitlNotification,
  options: { fullArgs?: boolean } = {}
): string {
  const timeoutMin = Math.round(req.timeoutMs / 60000);
  if (req.kind === 'result') {
    return `Share the result of ${req.tool} with ${req.agentId}? Open the dashboard or companion to review and share it. To withhold, reply with deny ${req.code}`;
  }
  if (req.kind === 'plan') {
    return [
      `🔒 APPROVE PLAN? [${req.code}]`,
      ``,
      `Agent: ${req.agentId}`,
      req.context?.reason ? `Request reason: ${req.context.reason}` : undefined,
      formatPlan(req, options.fullArgs === true),
      ``,
      `approve ${req.code} / deny ${req.code}`,
      timeoutMin > 0 ? `Expires: ${timeoutMin}m` : undefined,
    ]
      .filter(Boolean)
      .join('\n');
  }
  const argLines = Object.entries(req.args)
    .map(([k, v]) => `  ${k}: ${formatArgValue(v, options.fullArgs === true)}`)
    .join('\n');

  const sandboxLines = req.sandbox
    ? [
        req.sandbox.presets.length > 0
          ? `Sandbox presets: ${req.sandbox.presets.join(', ')}`
          : undefined,
        req.sandbox.toolPresets.length > 0
          ? `Tool sandbox presets: ${req.sandbox.toolPresets.join(', ')}`
          : undefined,
        req.sandbox.summary.length > 0 ? `Sandbox: ${req.sandbox.summary.join(' | ')}` : undefined,
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  return [
    `🔒 APPROVE? [${req.code}]`,
    ``,
    `Agent: ${req.agentId}`,
    `Tool:  ${req.tool}`,
    req.risk ? `${req.risk.level.toUpperCase()} RISK · ${req.risk.reasons.join(', ')}` : undefined,
    req.escalated
      ? req.escalationReason
        ? `⚠️ Flagged by a security check: ${req.escalationReason}`
        : `⚠️ Flagged by a security check — review individually`
      : undefined,
    req.context?.reason ? `Request reason: ${req.context.reason}` : undefined,
    req.context?.note ? `Request note: ${req.context.note}` : undefined,
    argLines,
    sandboxLines,
    ``,
    req.risk?.confirm
      ? `Confirm in the dashboard or companion / deny ${req.code}`
      : `approve ${req.code} / deny ${req.code}`,
    grantHint(req),
    timeoutMin > 0 ? `Expires: ${timeoutMin}m` : undefined,
  ]
    .filter(Boolean)
    .join('\n');
}

export function formatBatch(
  requests: HitlNotification[],
  options: { fullArgs?: boolean } = {}
): string {
  if (requests.length === 1) return formatNotification(requests[0], options);

  const batchCode = requests[0]?.batchCode;
  const flagged = requests.filter((r) => r.escalated || (r.kind ?? 'call') !== 'call').length;
  const header = [
    `🔒 ${requests.length} APPROVAL REQUESTS`,
    batchCode
      ? `approve all ${batchCode} / deny all ${batchCode}${flagged > 0 ? ` (approve all skips ${flagged} flagged call(s), plan(s) or question(s))` : ''}`
      : undefined,
  ]
    .filter(Boolean)
    .join('\n');
  const items = requests.map((r) => formatNotification(r, options)).join('\n\n---\n\n');
  return `${header}\n\n${items}`;
}
