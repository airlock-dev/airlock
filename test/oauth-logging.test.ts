import { execFile } from 'child_process';
import { expect, it, vi } from 'vitest';
import { FileOAuthProvider } from '../src/pool/oauth-provider.js';

const log = vi.hoisted(() => vi.fn());
vi.mock('../src/util/logger.js', () => ({
  childLogger: () => ({ info: log, warn: log, error: log, debug: log }),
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
