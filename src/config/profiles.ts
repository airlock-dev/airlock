import { isDeepStrictEqual } from 'util';
import { mergeSandboxOverride } from './schema.js';
import type {
  AgentConfig,
  AgentEventsConfig,
  CommandPolicyConfig,
  GatewayConfig,
  NormalizerName,
  ProfileConfig,
  ToolArgConstraintConfig,
  ToolArgPolicyConfig,
  ToolCatalogConfig,
  ToolCatalogMode,
  ToolOverride,
} from './schema.js';

export interface ResolvedPermissions {
  risk?: AgentConfig['risk'];
  allow: string[];
  ask: string[];
  deny: string[];
  events?: AgentEventsConfig;
  tool_catalog?: ToolCatalogConfig;
  tool_overrides: Record<string, ToolOverride>;
  arg_policy?: ToolArgPolicyConfig;
  arg_scope?: Record<string, string[]>;
  command_policy?: CommandPolicyConfig;
}

export interface PermissionProvenance {
  source: string;
  kind: 'profile' | 'agent';
}

export interface PermissionWithProvenance {
  pattern: string;
  sources: PermissionProvenance[];
}

export interface ArgScopeExplanation {
  dimension: string;
  valueSets: {
    name: string;
    values: unknown[];
    exposeValues: boolean;
    sources: PermissionProvenance[];
  }[];
  bindings: {
    tool: string;
    arg: string;
    constraint: ToolArgConstraintConfig;
  }[];
}

export interface AgentPermissionExplanation {
  agent: string;
  extendsTree: ExtendsTreeNode[];
  permissions: {
    allow: PermissionWithProvenance[];
    ask: PermissionWithProvenance[];
    deny: PermissionWithProvenance[];
  };
  argScope: ArgScopeExplanation[];
  argPolicy?: ToolArgPolicyConfig;
}

export interface ExtendsTreeNode {
  name: string;
  kind: 'agent' | 'profile';
  extends: ExtendsTreeNode[];
}

type PermissionSource = Pick<
  ProfileConfig | AgentConfig,
  | 'allow'
  | 'ask'
  | 'deny'
  | 'events'
  | 'tool_catalog'
  | 'risk'
  | 'tool_overrides'
  | 'arg_policy'
  | 'arg_scope'
  | 'command_policy'
>;

/**
 * Merges tool_overrides from one source into an accumulator, in extends order (parents first,
 * the agent last).
 *
 * Most fields are last-wins, so an agent can override what a profile said. Three exceptions, because
 * last-wins would silently destroy inherited config:
 *   - `description_append` accumulates, so several profiles can each contribute a note to one tool.
 *   - `sandbox_presets` unions, since it parses to `[]` by default and a plain spread would clobber
 *     an inherited preset list with an empty one.
 *   - `sandbox` (already resolved from each source's presets at parse time) is layered, so a later
 *     source refines the inherited sandbox instead of dropping the restrictions it carried.
 */
function mergeToolOverrides(
  target: Record<string, ToolOverride>,
  source: Record<string, ToolOverride> | undefined
): Record<string, ToolOverride> {
  if (!source) return target;

  for (const [toolName, override] of Object.entries(source)) {
    const existing = target[toolName];
    if (!existing) {
      target[toolName] = { ...override };
      continue;
    }

    const appended = [existing.description_append, override.description_append]
      .filter((value): value is string => Boolean(value?.trim()))
      .join('\n\n');
    const presets = Array.from(
      new Set([...(existing.sandbox_presets ?? []), ...(override.sandbox_presets ?? [])])
    );
    const sandbox =
      existing.sandbox && override.sandbox
        ? mergeSandboxOverride(existing.sandbox, override.sandbox)
        : (override.sandbox ?? existing.sandbox);
    const uploads =
      existing.uploads || override.uploads
        ? { ...(existing.uploads ?? {}), ...(override.uploads ?? {}) }
        : undefined;

    target[toolName] = {
      ...existing,
      ...override,
      sandbox_presets: presets,
      ...(sandbox ? { sandbox } : {}),
      ...(uploads ? { uploads } : {}),
      ...(appended ? { description_append: appended } : {}),
    };
  }

  return target;
}

function mergeCommandPolicy(
  target: CommandPolicyConfig,
  source: CommandPolicyConfig | undefined
): CommandPolicyConfig {
  if (!source) return target;

  for (const [toolName, byArg] of Object.entries(source)) {
    const targetTool = (target[toolName] ??= {});
    for (const [argName, rule] of Object.entries(byArg)) {
      const targetRule = (targetTool[argName] ??= { allow: [], ask: [], deny: [] });
      targetRule.allow = [...targetRule.allow, ...rule.allow];
      targetRule.ask = [...targetRule.ask, ...rule.ask];
      targetRule.deny = [...targetRule.deny, ...rule.deny];
      // `default` is a scalar, not a list — carry it through the merge (later sources, i.e. the
      // agent over its profiles, win). Without this it was dropped and every resolved rule fell
      // back to the middleware's fail-closed deny.
      if (rule.default !== undefined) targetRule.default = rule.default;
    }
  }

  return target;
}

function mergeArgPolicy(
  target: ToolArgPolicyConfig,
  source: ToolArgPolicyConfig | undefined
): ToolArgPolicyConfig {
  if (!source) return target;

  for (const [toolName, policy] of Object.entries(source)) {
    const targetPolicy = (target[toolName] ??= {});
    for (const [argName, constraints] of Object.entries(policy)) {
      targetPolicy[argName] = [...(targetPolicy[argName] ?? []), ...constraints];
    }
  }

  return target;
}

function mergeArgScope(
  target: Record<string, string[]>,
  source: Record<string, string[]> | undefined
): Record<string, string[]> {
  if (!source) return target;

  for (const [dimensionName, valueSetNames] of Object.entries(source)) {
    const targetValueSets = (target[dimensionName] ??= []);
    for (const valueSetName of valueSetNames) {
      if (!targetValueSets.includes(valueSetName)) {
        targetValueSets.push(valueSetName);
      }
    }
  }

  return target;
}

function unionPermissions(...sources: PermissionSource[]): ResolvedPermissions {
  const allow = new Set<string>();
  const ask = new Set<string>();
  const deny = new Set<string>();
  const eventAllow = new Set<string>();
  const eventAsk = new Set<string>();
  const eventDeny = new Set<string>();
  const eventArgPolicy: ToolArgPolicyConfig = {};
  let hasEvents = false;
  let hasToolCatalog = false;
  let toolCatalogMode: ToolCatalogMode | undefined;
  const toolCatalogPins = new Set<string>();
  const arg_policy: ToolArgPolicyConfig = {};
  const arg_scope: Record<string, string[]> = {};
  const command_policy: CommandPolicyConfig = {};
  const tool_overrides: Record<string, ToolOverride> = {};

  for (const source of sources) {
    for (const p of source.allow) allow.add(p);
    for (const p of source.ask) ask.add(p);
    for (const p of source.deny) deny.add(p);
    if (source.events) {
      hasEvents = true;
      for (const p of source.events.allow) eventAllow.add(p);
      for (const p of source.events.ask) eventAsk.add(p);
      for (const p of source.events.deny) eventDeny.add(p);
      mergeArgPolicy(eventArgPolicy, source.events.arg_policy);
    }
    if (source.tool_catalog) {
      hasToolCatalog = true;
      if (source.tool_catalog.mode !== undefined) {
        toolCatalogMode = source.tool_catalog.mode;
      }
      for (const p of source.tool_catalog.pin) toolCatalogPins.add(p);
    }
    mergeArgPolicy(arg_policy, source.arg_policy);
    mergeArgScope(arg_scope, source.arg_scope);
    mergeCommandPolicy(command_policy, source.command_policy);
    mergeToolOverrides(tool_overrides, source.tool_overrides);
  }

  return {
    ...(sources.some((s) => s.risk) ? { risk: sources.flatMap((s) => s.risk ?? []) } : {}),
    allow: Array.from(allow),
    ask: Array.from(ask),
    deny: Array.from(deny),
    ...(hasEvents
      ? {
          events: {
            allow: Array.from(eventAllow),
            ask: Array.from(eventAsk),
            deny: Array.from(eventDeny),
            ...(Object.keys(eventArgPolicy).length > 0 ? { arg_policy: eventArgPolicy } : {}),
          },
        }
      : {}),
    ...(hasToolCatalog
      ? {
          tool_catalog: {
            ...(toolCatalogMode !== undefined ? { mode: toolCatalogMode } : {}),
            pin: Array.from(toolCatalogPins),
          },
        }
      : {}),
    tool_overrides,
    ...(Object.keys(arg_policy).length > 0 ? { arg_policy } : {}),
    ...(Object.keys(arg_scope).length > 0 ? { arg_scope } : {}),
    ...(Object.keys(command_policy).length > 0 ? { command_policy } : {}),
  };
}

function toInlineConstraint(
  match: 'in' | 'glob_in' | 'each_in',
  label: string,
  values: unknown[],
  exposeValues: boolean,
  normalize?: NormalizerName[],
  path?: string
): ToolArgConstraintConfig {
  const base = {
    label,
    value_set: label,
    expose_values: exposeValues,
    ...(normalize ? { normalize } : {}),
    ...(path ? { path } : {}),
  };

  if (match === 'glob_in') {
    return { ...base, glob_allow: values.map((value) => String(value)) };
  }

  if (match === 'each_in') {
    return { ...base, each_allow: values };
  }

  return { ...base, allow: values };
}

function pushUnique(values: unknown[], nextValues: unknown[]): void {
  for (const nextValue of nextValues) {
    if (!values.some((value) => isDeepStrictEqual(value, nextValue))) {
      values.push(nextValue);
    }
  }
}

export function desugarArgScope(config: GatewayConfig, agent: AgentConfig): ToolArgPolicyConfig {
  const policy: ToolArgPolicyConfig = {};

  for (const [dimensionName, valueSetNames] of Object.entries(agent.arg_scope ?? {})) {
    const dimension = config.arg_dimensions[dimensionName];
    if (!dimension) {
      throw new Error(`arg_scope references unknown arg_dimension "${dimensionName}".`);
    }

    for (const valueSetName of valueSetNames) {
      const valueSet = config.value_sets[valueSetName];
      if (!valueSet) {
        throw new Error(
          `arg_scope.${dimensionName} references unknown value_set "${valueSetName}".`
        );
      }
    }

    const valueSets = valueSetNames.map((valueSetName) => ({
      name: valueSetName,
      config: config.value_sets[valueSetName],
    }));
    const label = valueSets.map(({ name }) => name).join(' + ');
    const exposeValues = valueSets.every(({ config: valueSet }) => valueSet.expose_values);
    const values: unknown[] = [];
    for (const { config: valueSet } of valueSets) {
      pushUnique(values, valueSet.values);
    }

    for (const [toolName, bindingPath] of Object.entries(dimension.bindings)) {
      mergeArgPolicy(policy, {
        [toolName]: {
          [bindingPath]: [
            toInlineConstraint(
              dimension.match,
              label,
              values,
              exposeValues,
              dimension.normalize,
              bindingPath
            ),
          ],
        },
      });
    }
  }

  return policy;
}

function resolveNamedSetConstraint(
  config: GatewayConfig,
  constraint: ToolArgConstraintConfig,
  location: string
): ToolArgConstraintConfig {
  const setRef = constraint.in ?? constraint.glob_in ?? constraint.each_in;
  if (!setRef) return constraint;

  const valueSet = config.value_sets[setRef];
  if (!valueSet) {
    throw new Error(`${location} references unknown value_set "${setRef}".`);
  }

  const base = {
    ...constraint,
    label: constraint.label ?? setRef,
    value_set: setRef,
    expose_values: constraint.expose_values ?? valueSet.expose_values,
  };

  delete base.in;
  delete base.glob_in;
  delete base.each_in;

  if (constraint.glob_in) {
    return { ...base, glob_allow: valueSet.values.map((value) => String(value)) };
  }

  if (constraint.each_in) {
    return { ...base, each_allow: valueSet.values };
  }

  return { ...base, allow: valueSet.values };
}

function resolveNamedSetPolicy(
  config: GatewayConfig,
  policy: ToolArgPolicyConfig | undefined,
  location: string
): ToolArgPolicyConfig | undefined {
  if (!policy) return undefined;

  const resolved: ToolArgPolicyConfig = {};
  for (const [toolName, toolPolicy] of Object.entries(policy)) {
    resolved[toolName] = {};
    for (const [argName, constraints] of Object.entries(toolPolicy)) {
      resolved[toolName][argName] = constraints.map((constraint) =>
        resolveNamedSetConstraint(config, constraint, `${location}.${toolName}.${argName}`)
      );
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export function resolveProfiles(
  profiles: Record<string, ProfileConfig>
): Record<string, ProfileConfig> {
  const resolved: Record<string, ProfileConfig> = {};
  const resolving = new Set<string>();

  function resolveProfile(profileName: string, path: string[]): ProfileConfig {
    const profile = profiles[profileName];
    if (!profile) {
      const parentName = path.length >= 2 ? path[path.length - 2] : profileName;
      throw new Error(`Profile "${parentName}" extends unknown profile "${profileName}".`);
    }

    if (resolved[profileName]) return resolved[profileName];

    if (resolving.has(profileName)) {
      const cycleStart = path.indexOf(profileName);
      const cyclePath = path.slice(cycleStart >= 0 ? cycleStart : 0).join(' -> ');
      throw new Error(`Profile extends cycle detected: ${cyclePath}.`);
    }

    resolving.add(profileName);
    const inherited = profile.extends.map((parentName) =>
      resolveProfile(parentName, [...path, parentName])
    );
    resolving.delete(profileName);

    const permissions = unionPermissions(...inherited, profile);
    const next: ProfileConfig = {
      ...profile,
      extends: [],
      ...permissions,
    };
    resolved[profileName] = next;
    return next;
  }

  for (const profileName of Object.keys(profiles)) {
    resolveProfile(profileName, [profileName]);
  }

  return resolved;
}

export function resolveAgentPermissions(
  agentConfig: AgentConfig,
  profiles: Record<string, ProfileConfig>
): ResolvedPermissions {
  const inherited = agentConfig.extends.map((profileName) => {
    const profile = profiles[profileName];
    if (!profile) {
      throw new Error(`Agent extends unknown profile "${profileName}".`);
    }
    return profile;
  });

  return unionPermissions(...inherited, agentConfig);
}

export function explainAgentPermissions(
  config: GatewayConfig,
  agentName: string
): AgentPermissionExplanation {
  const agent = config.agents[agentName];
  if (!agent) {
    throw new Error(`Unknown agent "${agentName}".`);
  }

  // Reuse the shared resolver first. This preserves cycle/unknown-profile
  // behavior and ensures the explanation is based on the same merged config
  // shape used by runtime profile application.
  const resolvedProfiles = resolveProfiles(config.profiles);
  const resolved = resolveAgentPermissions(agent, resolvedProfiles);
  const sourceEntries = collectAgentSources(config, agentName);
  const provenance = unionPermissionsWithProvenance(sourceEntries);
  const argScope = explainArgScope(config, sourceEntries, resolved.arg_scope ?? {});
  const argPolicy = resolveNamedSetPolicy(
    config,
    mergeArgPolicy(
      desugarArgScope(config, { ...agent, arg_scope: resolved.arg_scope }),
      resolved.arg_policy
    ),
    'agents.arg_policy'
  );

  return {
    agent: agentName,
    extendsTree: [buildAgentExtendsTree(config, agentName)],
    permissions: {
      allow: resolved.allow.map((pattern) => ({
        pattern,
        sources: provenance.allow.get(pattern) ?? [],
      })),
      ask: resolved.ask.map((pattern) => ({
        pattern,
        sources: provenance.ask.get(pattern) ?? [],
      })),
      deny: resolved.deny.map((pattern) => ({
        pattern,
        sources: provenance.deny.get(pattern) ?? [],
      })),
    },
    argScope,
    ...(argPolicy ? { argPolicy } : {}),
  };
}

interface SourceEntry {
  provenance: PermissionProvenance;
  source: PermissionSource;
}

function collectAgentSources(config: GatewayConfig, agentName: string): SourceEntry[] {
  const agent = config.agents[agentName];
  if (!agent) throw new Error(`Unknown agent "${agentName}".`);
  const entries = agent.extends.flatMap((profileName) =>
    collectProfileSources(config.profiles, profileName, [])
  );
  entries.push({
    provenance: { kind: 'agent', source: `agent:${agentName}` },
    source: agent,
  });
  return entries;
}

function collectProfileSources(
  profiles: Record<string, ProfileConfig>,
  profileName: string,
  path: string[]
): SourceEntry[] {
  const profile = profiles[profileName];
  if (!profile) {
    const parentName = path.length > 0 ? path[path.length - 1] : profileName;
    throw new Error(`Profile "${parentName}" extends unknown profile "${profileName}".`);
  }
  if (path.includes(profileName)) {
    const cyclePath = [...path.slice(path.indexOf(profileName)), profileName].join(' -> ');
    throw new Error(`Profile extends cycle detected: ${cyclePath}.`);
  }

  return [
    ...profile.extends.flatMap((parentName) =>
      collectProfileSources(profiles, parentName, [...path, profileName])
    ),
    {
      provenance: { kind: 'profile', source: `profile:${profileName}` },
      source: profile,
    },
  ];
}

function unionPermissionsWithProvenance(entries: SourceEntry[]): {
  allow: Map<string, PermissionProvenance[]>;
  ask: Map<string, PermissionProvenance[]>;
  deny: Map<string, PermissionProvenance[]>;
  argScope: Map<string, Map<string, PermissionProvenance[]>>;
} {
  const allow = new Map<string, PermissionProvenance[]>();
  const ask = new Map<string, PermissionProvenance[]>();
  const deny = new Map<string, PermissionProvenance[]>();
  const argScope = new Map<string, Map<string, PermissionProvenance[]>>();

  for (const entry of entries) {
    for (const pattern of entry.source.allow) pushProvenance(allow, pattern, entry.provenance);
    for (const pattern of entry.source.ask) pushProvenance(ask, pattern, entry.provenance);
    for (const pattern of entry.source.deny) pushProvenance(deny, pattern, entry.provenance);
    for (const [dimensionName, valueSetNames] of Object.entries(entry.source.arg_scope ?? {})) {
      const byValueSet = getOrCreate(
        argScope,
        dimensionName,
        () => new Map<string, PermissionProvenance[]>()
      );
      for (const valueSetName of valueSetNames) {
        pushProvenance(byValueSet, valueSetName, entry.provenance);
      }
    }
  }

  return { allow, ask, deny, argScope };
}

function pushProvenance(
  target: Map<string, PermissionProvenance[]>,
  key: string,
  provenance: PermissionProvenance
): void {
  const entries = getOrCreate(target, key, () => []);
  if (
    !entries.some((entry) => entry.kind === provenance.kind && entry.source === provenance.source)
  ) {
    entries.push(provenance);
  }
}

function getOrCreate<K, V>(target: Map<K, V>, key: K, create: () => V): V {
  const existing = target.get(key);
  if (existing !== undefined) return existing;
  const next = create();
  target.set(key, next);
  return next;
}

function explainArgScope(
  config: GatewayConfig,
  sourceEntries: SourceEntry[],
  resolvedArgScope: Record<string, string[]>
): ArgScopeExplanation[] {
  const provenance = unionPermissionsWithProvenance(sourceEntries).argScope;

  return Object.entries(resolvedArgScope).map(([dimensionName, valueSetNames]) => {
    const dimension = config.arg_dimensions[dimensionName];
    if (!dimension) {
      throw new Error(`arg_scope references unknown arg_dimension "${dimensionName}".`);
    }

    const valueSets = valueSetNames.map((valueSetName) => {
      const valueSet = config.value_sets[valueSetName];
      if (!valueSet) {
        throw new Error(
          `arg_scope.${dimensionName} references unknown value_set "${valueSetName}".`
        );
      }
      return {
        name: valueSetName,
        values: valueSet.expose_values ? valueSet.values : [],
        exposeValues: valueSet.expose_values,
        sources: provenance.get(dimensionName)?.get(valueSetName) ?? [],
      };
    });

    const policy = desugarArgScope(config, {
      ...emptyAgentConfig(),
      arg_scope: { [dimensionName]: valueSetNames },
    });

    return {
      dimension: dimensionName,
      valueSets,
      bindings: Object.entries(dimension.bindings).map(([tool, arg]) => {
        const constraint = policy[tool]?.[arg]?.[0];
        if (!constraint) {
          throw new Error(
            `arg_dimension "${dimensionName}" did not resolve binding ${tool}.${arg}.`
          );
        }
        return { tool, arg, constraint };
      }),
    };
  });
}

function emptyAgentConfig(): AgentConfig {
  return {
    extends: [],
    inherit_default: true,
    allow: [],
    remember_allow: [],
    ask: [],
    deny: [],
    tool_overrides: {},
    exec: { allow: [], ask: [], deny: [], env: {}, default_timeout_ms: 30000 },
    http: { domain_allowlist: [], max_response_bytes: 1048576, timeout_ms: 30000 },
    sandbox: {
      enabled: false,
      presets: [],
      filesystem: { allow_write: ['.', '/tmp'], deny_read: [], deny_write: [] },
      network: { allowed_domains: [], denied_domains: [] },
      overrides: {},
    },
    expose_tools_api: false,
  };
}

function buildAgentExtendsTree(config: GatewayConfig, agentName: string): ExtendsTreeNode {
  const agent = config.agents[agentName];
  if (!agent) throw new Error(`Unknown agent "${agentName}".`);
  return {
    name: agentName,
    kind: 'agent',
    extends: agent.extends.map((profileName) => buildProfileExtendsTree(config, profileName, [])),
  };
}

function buildProfileExtendsTree(
  config: GatewayConfig,
  profileName: string,
  path: string[]
): ExtendsTreeNode {
  const profile = config.profiles[profileName];
  if (!profile) {
    const parentName = path.length > 0 ? path[path.length - 1] : profileName;
    throw new Error(`Profile "${parentName}" extends unknown profile "${profileName}".`);
  }
  if (path.includes(profileName)) {
    const cyclePath = [...path.slice(path.indexOf(profileName)), profileName].join(' -> ');
    throw new Error(`Profile extends cycle detected: ${cyclePath}.`);
  }
  return {
    name: profileName,
    kind: 'profile',
    extends: profile.extends.map((parentName) =>
      buildProfileExtendsTree(config, parentName, [...path, profileName])
    ),
  };
}

export function applyProfiles(config: GatewayConfig): void {
  config.profiles = resolveProfiles(config.profiles);

  for (const agent of Object.values(config.agents)) {
    const resolved =
      agent.extends.length === 0
        ? unionPermissions(agent)
        : resolveAgentPermissions(agent, config.profiles);

    // Merge inherited overrides in BEFORE resolving named-set references, so that `args` declared
    // on a profile's tool_overrides get the same value_sets resolution as ones declared inline.
    agent.tool_overrides = resolved.tool_overrides;

    for (const [toolName, override] of Object.entries(agent.tool_overrides)) {
      if (!override.args) continue;
      override.args = resolveNamedSetPolicy(
        config,
        { [toolName]: override.args },
        `agents.tool_overrides.${toolName}.args`
      )?.[toolName];
    }

    agent.risk = resolved.risk;
    agent.allow = resolved.allow;
    agent.ask = resolved.ask;
    agent.deny = resolved.deny;
    agent.tool_catalog = resolved.tool_catalog;
    if (resolved.events) {
      agent.events = {
        ...resolved.events,
        ...(resolved.events.arg_policy
          ? {
              arg_policy: resolveNamedSetPolicy(
                config,
                resolved.events.arg_policy,
                'agents.events.arg_policy'
              ),
            }
          : {}),
      };
    }
    agent.arg_policy = resolveNamedSetPolicy(
      config,
      mergeArgPolicy(
        desugarArgScope(config, { ...agent, arg_scope: resolved.arg_scope }),
        resolved.arg_policy
      ),
      'agents.arg_policy'
    );
    agent.arg_scope = undefined;
    agent.command_policy = resolved.command_policy;
    agent.extends = [];
  }
}
