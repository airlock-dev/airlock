import { z } from 'zod';
import { matches } from './allowlist/pattern.js';
import { labels, modelRequest, prediction, type Label } from './risk-model.js';

const levels = ['low', 'medium', 'high', 'critical'] as const;
type Level = (typeof levels)[number];
const defaults: Record<Label, Level> = {
  financial: 'critical',
  external: 'medium',
  public: 'high',
  destructive: 'high',
  privileged: 'high',
  sensitive: 'medium',
  production: 'high',
  irreversible: 'high',
  open_world: 'medium',
  new_recipient: 'high',
};
const condition = z
  .object({
    field: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9_.-]+$/),
    equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
    outside: z.array(z.string()).optional(),
    at_least: z.number().optional(),
  })
  .strict()
  .refine((c) => Object.keys(c).length === 2, 'Choose one argument comparison');
export const riskRules = z.array(
  z
    .object({
      tools: z.array(z.string().min(1)).min(1),
      when: condition.optional(),
      labels: z.array(z.enum(labels)).optional(),
      level: z.enum(levels).optional(),
      delay_ms: z.number().int().min(0).max(60000).optional(),
    })
    .strict()
    .refine((r) => r.level || r.labels?.length, 'Specify labels or a risk level')
);
export const riskOptions = z
  .object({
    annotations: z.boolean().optional(),
    levels: z.partialRecord(z.enum(labels), z.enum(levels)).optional(),
    combinations: z
      .array(z.object({ all: z.array(z.enum(labels)).min(2), level: z.enum(levels) }).strict())
      .optional(),
    critical_delay_ms: z.number().int().min(0).max(60000).optional(),
    classifier: z
      .object({
        endpoint: z.url().refine((u) => {
          const url = new URL(u);
          return (
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash &&
            (url.protocol === 'https:' ||
              (url.protocol === 'http:' &&
                ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
          );
        }),
        model: z.string().min(1),
        tools: z.array(z.string().min(1)).min(1),
        fields: z.array(z.string()),
        timeout_ms: z.number().int().positive().max(60000).optional(),
        api_key_env: z
          .string()
          .regex(/^[A-Z_][A-Z_0-9]*$/)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
type Policy = { risk?: z.infer<typeof riskRules>; risk_options?: z.infer<typeof riskOptions> };
export interface Risk {
  level: Level;
  reasons: string[];
  delayMs: number;
  confirm: boolean;
}
export function classifierFor(policy: Policy, tools: string[]) {
  const model = policy.risk_options?.classifier;
  return model?.tools.some((pattern) => tools.some((tool) => matches(pattern, tool)))
    ? model
    : undefined;
}

export async function evaluateRisk(
  policy: Policy,
  tools: string[],
  args: Record<string, unknown>,
  redact: () => Record<string, unknown>,
  annotations?: { openWorldHint?: boolean; destructiveHint?: boolean },
  flagged = false
): Promise<Risk | undefined> {
  const opts = policy.risk_options;
  if (!policy.risk?.length && !opts) return;
  const applies = (patterns: string[]) => patterns.some((p) => tools.some((t) => matches(p, t)));
  const detected = new Set<Label>();
  const reasons = new Set<string>();
  let rank = 0,
    delayMs = 0;
  function raise(level: Level, source: string) {
    rank = Math.max(rank, levels.indexOf(level));
    reasons.add(source);
  }
  function add(label: Label, source: string) {
    detected.add(label);
    raise(opts?.levels?.[label] ?? defaults[label], source + ' · ' + label);
  }
  if (flagged) raise('high', 'Security check');
  if (opts?.annotations) {
    if (annotations?.openWorldHint) add('open_world', 'MCP');
    if (annotations?.destructiveHint) add('destructive', 'MCP');
  }
  for (const rule of policy.risk ?? []) {
    if (!applies(rule.tools)) continue;
    const c = rule.when;
    if (c) {
      const value = Object.hasOwn(args, c.field) ? args[c.field] : undefined;
      if (c.equals !== undefined && value !== c.equals) continue;
      if (
        c.outside &&
        (!Array.isArray(value) || value.length > 0) &&
        (Array.isArray(value) ? value : [value]).every(
          (v) => typeof v === 'string' && c.outside!.includes(v)
        )
      )
        continue;
      if (c.at_least !== undefined && typeof value === 'number' && value < c.at_least) continue;
    }
    const source = c ? 'Argument ' + c.field : 'Policy';
    if (rule.level) raise(rule.level, source + ' · ' + rule.level);
    for (const label of rule.labels ?? []) add(label, source);
    delayMs = Math.max(delayMs, rule.delay_ms ?? 0);
  }
  const model = classifierFor(policy, tools);
  if (model) {
    try {
      const fields = Object.fromEntries(
        Object.entries(redact()).filter(
          ([k, v]) => model.fields.includes(k) && ['number', 'boolean', 'string'].includes(typeof v)
        )
      );
      const body = JSON.stringify(modelRequest(model.model, tools[0], fields));
      if (body.length > 8192) throw Error();
      const key = model.api_key_env ? process.env[model.api_key_env] : undefined;
      if (model.api_key_env && !key) throw Error();
      const response = await fetch(model.endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: 'Bearer ' + key } : {}),
        },
        body,
        signal: AbortSignal.timeout(model.timeout_ms ?? 15000),
      });
      if (!response.ok) throw Error();
      const result = (await response.json()) as { choices: { message: { content: string } }[] };
      for (const label of prediction.parse(JSON.parse(result.choices[0].message.content))
        .add_labels)
        add(label, 'Model');
    } catch {
      raise('high', 'Classifier unavailable');
    }
  }
  for (const rule of opts?.combinations ?? []) {
    if (rule.all.every((label) => detected.has(label)))
      raise(rule.level, 'Policy · ' + rule.all.join(' + '));
  }
  if (!reasons.size) return;
  if (rank === 3) delayMs = Math.max(delayMs, opts?.critical_delay_ms ?? 3000);
  return {
    level: levels[rank],
    reasons: [...reasons].sort(),
    delayMs,
    confirm: rank >= 2 || delayMs > 0,
  };
}
