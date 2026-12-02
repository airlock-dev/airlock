import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureStarterConfig, getStarterConfigContent } from './cli.js';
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
});
