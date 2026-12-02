/**
 * `airlock init` — scaffold a minimal, no-secret starter `airlock.yaml`
 * from the bundled `examples/airlock.yaml` template.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { parseArgs } from 'util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_SCHEMA_URL = 'https://raw.githubusercontent.com/airlock-dev/airlock/main/schema.json';

export function getStarterConfigContent(): string {
  const starterPath = join(__dirname, '..', '..', 'examples', 'airlock.yaml');
  if (!existsSync(starterPath)) {
    throw new Error(`Bundled starter config not found at ${starterPath}`);
  }
  const raw = readFileSync(starterPath, 'utf-8');
  // Keep in sync with the top `$schema=` comment in `examples/airlock.yaml`.
  return raw.replace(
    /^# yaml-language-server: \$schema=\.\.\/schema\.json$/m,
    `# yaml-language-server: $schema=${PUBLIC_SCHEMA_URL}`
  );
}

export interface AutoInitCheckInput {
  allowAutoInit: boolean;
  explicitConfig: boolean;
  agent?: string;
  runtimeOnly?: boolean;
  configExists: boolean;
}

/**
 * Only bare interactive `airlock` (no subcommand, no `--agent`, no `--config`,
 * not `runtimeOnly`) should auto-create `./airlock.yaml` when missing.
 * Stdio (`--agent`), `gateway`, `serve`, and explicit `--config` paths fail
 * closed so a wrong working directory never silently applies a starter policy.
 */
export function shouldAutoCreateStarterConfig(input: AutoInitCheckInput): boolean {
  return (
    input.allowAutoInit &&
    !input.explicitConfig &&
    !input.agent &&
    !input.runtimeOnly &&
    !input.configExists
  );
}

export interface EnsureStarterResult {
  created: boolean;
  path: string;
}

export function ensureStarterConfig(
  targetPath: string,
  options: { force?: boolean } = {}
): EnsureStarterResult {
  const resolved = resolve(targetPath);
  mkdirSync(dirname(resolved), { recursive: true });
  try {
    writeFileSync(resolved, getStarterConfigContent(), {
      encoding: 'utf-8',
      mode: 0o644,
      flag: options.force ? 'w' : 'wx',
    });
    return { created: true, path: targetPath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return { created: false, path: targetPath };
    }
    throw err;
  }
}

export function runInit(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      output: { type: 'string', short: 'o' },
      force: { type: 'boolean', short: 'f', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    console.log(`
airlock init — create a minimal, no-secret starter airlock.yaml

Usage:
  airlock init [path] [options]

Options:
  -o, --output <path>   Destination path (default: ./airlock.yaml)
  -f, --force           Overwrite an existing file
  -h, --help            Show this help message
`);
    return;
  }

  if (positionals.length > 1) {
    throw new Error('Too many arguments. Pass at most one output path.');
  }
  if (values.output && positionals[0]) {
    throw new Error('Pass either a positional path or --output, not both.');
  }

  const targetPath = values.output ?? positionals[0] ?? './airlock.yaml';
  const result = ensureStarterConfig(targetPath, { force: values.force });

  if (!result.created) {
    throw new Error(`${targetPath} already exists. Pass --force to overwrite.`);
  }

  console.log(`✓ Created starter config at ${targetPath} (no secrets required)

Next steps:
  airlock                       # Start gateway (:4111) + Command Center (:4112)
  airlock --agent claude-code   # Or run in stdio mode for Claude Code
`);
}
