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
  return raw.replace(
    /^# yaml-language-server: \$schema=\.\.\/schema\.json$/m,
    `# yaml-language-server: $schema=${PUBLIC_SCHEMA_URL}`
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
  if (existsSync(resolved) && !options.force) {
    return { created: false, path: targetPath };
  }
  mkdirSync(dirname(resolved), { recursive: true });
  writeFileSync(resolved, getStarterConfigContent(), { encoding: 'utf-8', mode: 0o644 });
  return { created: true, path: targetPath };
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
    process.exit(0);
  }

  const targetPath = values.output ?? positionals[0] ?? './airlock.yaml';
  const result = ensureStarterConfig(targetPath, { force: values.force });

  if (!result.created) {
    console.error(`${targetPath} already exists. Pass --force to overwrite.`);
    process.exit(1);
  }

  console.log(`✓ Created starter config at ${targetPath} (no secrets required)

Next steps:
  airlock                       # Start gateway (:4111) + Command Center (:4112)
  airlock --agent claude-code   # Or run in stdio mode for Claude Code
`);
}
