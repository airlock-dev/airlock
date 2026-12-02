import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ensureStarterConfig,
  getStarterConfigContent,
  runInit,
  shouldAutoCreateStarterConfig,
} from './cli.js';
import { loadConfigDetailed } from '../config/loader.js';

describe('init starter config', () => {
  const dirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'airlock-init-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('produces a valid starter config with public schema URL', () => {
    const content = getStarterConfigContent();
    expect(content).toContain(
      '# yaml-language-server: $schema=https://raw.githubusercontent.com/airlock-dev/airlock/main/schema.json'
    );
    expect(content).toContain('claude-code:');
  });

  it('creates starter config and passes strict schema validation', () => {
    const dir = makeTempDir();
    const target = join(dir, 'nested', 'airlock.yaml');

    const res = ensureStarterConfig(target);
    expect(res.created).toBe(true);
    expect(existsSync(target)).toBe(true);

    const loaded = loadConfigDetailed(target, { strict: true });
    expect(loaded.diagnostics.filter((d) => d.level === 'error')).toEqual([]);
    expect(loaded.config?.agents['claude-code']).toBeDefined();
  });

  it('does not overwrite an existing file unless force is true', () => {
    const dir = makeTempDir();
    const target = join(dir, 'airlock.yaml');
    writeFileSync(target, 'custom: true\n', 'utf-8');

    const first = ensureStarterConfig(target);
    expect(first.created).toBe(false);
    expect(readFileSync(target, 'utf-8')).toBe('custom: true\n');

    const forced = ensureStarterConfig(target, { force: true });
    expect(forced.created).toBe(true);
    expect(readFileSync(target, 'utf-8')).toContain('claude-code:');
  });

  it('rejects conflicting positional and --output arguments in runInit', () => {
    expect(() => runInit(['a.yaml', '--output', 'b.yaml'])).toThrow(
      'Pass either a positional path or --output, not both.'
    );
    expect(() => runInit(['a.yaml', 'b.yaml'])).toThrow(
      'Too many arguments. Pass at most one output path.'
    );
  });

  it('throws when runInit targets an existing file without --force', () => {
    const dir = makeTempDir();
    const target = join(dir, 'airlock.yaml');
    writeFileSync(target, 'existing: true\n', 'utf-8');

    expect(() => runInit(['--output', target])).toThrow('already exists');
  });

  it('only auto-creates starter config for bare interactive airlock', () => {
    // Bare `airlock` with missing ./airlock.yaml -> auto-create
    expect(
      shouldAutoCreateStarterConfig({
        allowAutoInit: true,
        explicitConfig: false,
        configExists: false,
      })
    ).toBe(true);

    // Already exists -> do not recreate
    expect(
      shouldAutoCreateStarterConfig({
        allowAutoInit: true,
        explicitConfig: false,
        configExists: true,
      })
    ).toBe(false);

    // Explicit `--config` pointing to missing file -> fail loudly
    expect(
      shouldAutoCreateStarterConfig({
        allowAutoInit: true,
        explicitConfig: true,
        configExists: false,
      })
    ).toBe(false);

    // Stdio `--agent` mode -> never auto-create in arbitrary cwd
    expect(
      shouldAutoCreateStarterConfig({
        allowAutoInit: true,
        explicitConfig: false,
        agent: 'claude-code',
        configExists: false,
      })
    ).toBe(false);

    // Headless `airlock gateway` / `airlock serve` -> never auto-create
    expect(
      shouldAutoCreateStarterConfig({
        allowAutoInit: false,
        explicitConfig: false,
        configExists: false,
      })
    ).toBe(false);
    expect(
      shouldAutoCreateStarterConfig({
        allowAutoInit: true,
        explicitConfig: false,
        runtimeOnly: true,
        configExists: false,
      })
    ).toBe(false);
  });
});
