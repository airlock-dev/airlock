import { execFile } from 'child_process';
import { expect, it, vi } from 'vitest';
import { FileOAuthProvider } from '../src/pool/oauth-provider.js';

const log = vi.hoisted(() => vi.fn());
vi.mock('../src/util/logger.js', () => ({
  childLogger: (_component: string, bindings: object) => {
    const record = (...args: unknown[]) => log(bindings, ...args);
    return { info: record, warn: record, error: record, debug: record };
  },
}));
vi.mock('child_process', () => ({ execFile: vi.fn() }));

it('passes OAuth state to the browser without recording the authorization URL', async () => {
  const provider = new FileOAuthProvider('test-server', 18432);
  const url = new URL('https://example.org/auth?state=private-state&login_hint=private-user');
  await provider.redirectToAuthorization(url);
  expect(execFile).toHaveBeenCalledWith(expect.any(String), [url.toString()]);
  expect(log).toHaveBeenCalledWith(
    { serverId: 'test-server' },
    'Opening browser for OAuth authorization'
  );
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-state|private-user|example\.org/);
});

it('identifies the provider and cause of a grant read failure without the storage path', async () => {
  const provider = new FileOAuthProvider('storage-test', 18432, undefined, undefined, undefined, {
    storage: 'readonly',
  });
  vi.spyOn(provider.store, 'read').mockRejectedValue(
    Object.assign(new Error('private-path'), { code: 'EACCES' })
  );
  await provider.tokens();
  expect(log).toHaveBeenCalledWith(
    { serverId: 'storage-test' },
    { category: 'permission' },
    expect.stringContaining('Could not read OAuth grant')
  );
  expect(JSON.stringify(log.mock.calls)).not.toContain('private-path');
});
