import type { AgentConfig } from '../config/schema.js';
import type { Middleware } from './types.js';
import { compose } from './compose.js';
import { allowlistMiddleware } from './core/allowlist.js';
import { execPolicyMiddleware } from './core/exec-policy.js';
import { commandPolicyMiddleware } from './core/command-policy.js';
import { hitlGateMiddleware } from './core/hitl-gate.js';
import { readResultReviewMiddleware } from './core/read-result-review.js';
import { executeMiddleware } from './core/execute.js';
import { sandboxMiddleware } from './core/sandbox.js';
import { schemaValidatorMiddleware } from './core/schema-validator.js';
import { argPolicyMiddleware } from './core/arg-policy.js';
import { uploadPolicyMiddleware } from './core/upload-policy.js';
import { rateLimiterMiddleware } from './core/rate-limiter.js';
import { untrustedEnvelopeMiddleware } from './post/untrusted-envelope.js';
import { stripQueryParamsMiddleware } from './post/strip-query-params.js';
import { outputInjectionDetectorMiddleware } from './post/output-injection-detector.js';
import { canaryTokenInjectorMiddleware } from './post/canary-token-injector.js';
import { outputSizeLimiterMiddleware } from './post/output-size-limiter.js';
import { outputSummarizerMiddleware } from './post/output-summarizer.js';
import { injectionDetectorMiddleware } from './detectors/injection-detector.js';
import { sensitivityClassifierMiddleware } from './detectors/sensitivity-classifier.js';
import { matches } from '../allowlist/pattern.js';
import type { MiddlewareItemConfig } from '../config/schema.js';

function shouldRunForTool(toolName: string, tools?: string[], exclude?: string[]): boolean {
  if (exclude?.some((p) => matches(p, toolName))) return false;
  if (tools && !tools.some((p) => matches(p, toolName))) return false;
  return true;
}

function withToolFilter(mw: Middleware, item: MiddlewareItemConfig): Middleware {
  if (!item.tools && !item.exclude) return mw;
  return (ctx, next) => {
    if (!shouldRunForTool(ctx.toolName, item.tools, item.exclude)) return next();
    return mw(ctx, next);
  };
}

// The schema rejects `mode`/`backend` values a middleware does not support (see
// MIDDLEWARE_OPTION_VALUES), so the narrowing casts below are safe.
function resolveMiddleware(item: MiddlewareItemConfig): Middleware {
  switch (item.name) {
    case 'schema-validator':
      return schemaValidatorMiddleware();
    case 'rate-limiter':
      return rateLimiterMiddleware({
        max_requests: item.max_requests ?? 60,
        window_ms: item.window_ms ?? 60_000,
        per: item.per,
      });
    case 'untrusted-envelope':
      return untrustedEnvelopeMiddleware();
    case 'strip-query-params':
      return stripQueryParamsMiddleware();
    case 'output-injection-detector':
      return outputInjectionDetectorMiddleware({
        mode: item.mode as 'detect' | 'mangle' | undefined,
      });
    case 'canary-token-injector':
      return canaryTokenInjectorMiddleware({
        mode: item.mode as 'detect' | 'escalate' | undefined,
      });
    case 'output-size-limiter':
      return outputSizeLimiterMiddleware({
        max_lines: item.max_lines,
        max_chars: item.max_chars,
      });
    case 'output-summarizer':
      return outputSummarizerMiddleware({
        model: item.model ?? 'claude-haiku-4-5-20251001',
        threshold_chars: item.threshold_chars,
      });
    case 'injection-detector':
      return injectionDetectorMiddleware({
        backend: item.backend as 'regex' | 'deberta' | undefined,
        mode: item.mode,
        inference_url: item.inference_url,
        threshold: item.threshold,
      });
    case 'sensitivity-classifier':
      return sensitivityClassifierMiddleware({
        mode: item.mode as 'detect' | 'escalate' | undefined,
        threshold: item.threshold,
        backend: item.backend as 'heuristic' | 'llm' | undefined,
        model: item.model,
      });
    default:
      throw new Error(`Unknown middleware: ${(item as { name: string }).name}`);
  }
}

const DEFAULT_MIDDLEWARE: MiddlewareItemConfig[] = [
  { name: 'schema-validator', enabled: true },
  { name: 'untrusted-envelope', enabled: true },
  { name: 'output-injection-detector', mode: 'detect', enabled: true },
];

const CORE_USER_MIDDLEWARE_NAMES = new Set([
  'injection-detector',
  'sensitivity-classifier',
  'schema-validator',
]);

function resolveEnabledMiddleware(agentConfig: AgentConfig): MiddlewareItemConfig[] {
  const userMiddleware = agentConfig.middleware;

  // undefined  → defaults (schema-validator, untrusted-envelope, output-injection-detector)
  // []         → bare pipeline, no middlewares at all
  // [items...] → defaults + user items; use `enabled: false` to disable a default
  if (userMiddleware === undefined) {
    return DEFAULT_MIDDLEWARE;
  }
  if (userMiddleware.length === 0) {
    return [];
  }

  const disabledNames = new Set(
    userMiddleware.filter((m) => m.enabled === false).map((m) => m.name)
  );
  const userNames = new Set(userMiddleware.map((m) => m.name));
  const defaults = DEFAULT_MIDDLEWARE.filter(
    (m) => !disabledNames.has(m.name) && !userNames.has(m.name)
  );
  return [...defaults, ...userMiddleware.filter((m) => m.enabled !== false)];
}

/**
 * Builds the middleware chain for in-process gateway meta-tools (such as `airlock/search_tools`)
 * that perform their own transport-level authorization and argument parsing before entering the
 * pipeline. Runs configured post-zone middlewares (rate-limiter, untrusted-envelope,
 * output-injection-detector, canary-token-injector, output-size-limiter, etc.) around
 * `arg-policy`, configured input detectors, and `hitl-gate` so argument restrictions and detector
 * or canary escalations are enforced identically to normal tool calls.
 */
export function buildInProcessMiddlewareChain(agentConfig: AgentConfig): Middleware {
  const enabledMiddleware = resolveEnabledMiddleware(agentConfig);
  const detectors = enabledMiddleware.filter(
    (m) => CORE_USER_MIDDLEWARE_NAMES.has(m.name) && m.name !== 'schema-validator'
  );
  const postUserMiddleware = enabledMiddleware.filter(
    (m) => !CORE_USER_MIDDLEWARE_NAMES.has(m.name)
  );
  return compose([
    ...postUserMiddleware.map((m) => withToolFilter(resolveMiddleware(m), m)),
    argPolicyMiddleware(),
    ...detectors.map((m) => withToolFilter(resolveMiddleware(m), m)),
    hitlGateMiddleware(),
  ]);
}

/**
 * Builds the complete middleware chain for an agent.
 *
 * Core zone (fixed order, always present):
 *   allowlist → exec-policy → command-policy → schema-validator → arg-policy → [detectors from config] → sandbox → read-result-review → hitl-gate → execute
 *
 * Post zone (user-configurable, wraps around core):
 *   Applied in config order, each wraps the downstream response
 *
 * Default middlewares (schema-validator, untrusted-envelope, output-injection-detector)
 * are included unless explicitly disabled via `enabled: false`.
 */
export function buildMiddlewareChain(agentConfig: AgentConfig): Middleware {
  const enabledMiddleware = resolveEnabledMiddleware(agentConfig);

  // Separate core-zone middleware (detectors + schema-validator) from post middlewares
  const coreUserMiddleware = enabledMiddleware.filter((m) =>
    CORE_USER_MIDDLEWARE_NAMES.has(m.name)
  );
  const postUserMiddleware = enabledMiddleware.filter(
    (m) => !CORE_USER_MIDDLEWARE_NAMES.has(m.name)
  );

  // Extract schema-validator separately — it runs before detectors
  const schemaValidators = coreUserMiddleware.filter((m) => m.name === 'schema-validator');
  const detectors = coreUserMiddleware.filter((m) => m.name !== 'schema-validator');

  // Core zone: fixed security-critical order
  //   allowlist → exec-policy → command-policy → schema-validator → arg-policy → upload-policy → [detectors] → sandbox → read-result-review → hitl-gate → execute
  const coreMiddlewares: Middleware[] = [
    allowlistMiddleware(),
    execPolicyMiddleware(),
    commandPolicyMiddleware(),
    ...schemaValidators.map((m) => withToolFilter(resolveMiddleware(m), m)),
    argPolicyMiddleware(),
    uploadPolicyMiddleware(),
    ...detectors.map((m) => withToolFilter(resolveMiddleware(m), m)),
    sandboxMiddleware(),
    readResultReviewMiddleware(),
    hitlGateMiddleware(),
    executeMiddleware(),
  ];

  // Post zone: user-configurable
  const postMiddlewares: Middleware[] = postUserMiddleware.map((m) =>
    withToolFilter(resolveMiddleware(m), m)
  );

  // Post middlewares wrap the core chain
  // They run after execution (or wrap around it), so they go before core in compose order
  return compose([...postMiddlewares, ...coreMiddlewares]);
}
