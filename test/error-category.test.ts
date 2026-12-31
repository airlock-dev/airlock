import { expect, it } from 'vitest';
import { errorCategory } from '../src/util/error-category.js';

it('keeps diagnostic categories without logging arbitrary provider data', () => {
  expect(errorCategory(new TypeError('private-url', { cause: { code: 'ENOTFOUND' } }))).toBe('dns');
  expect(errorCategory({ code: 'ECONNREFUSED' })).toBe('refused');
  expect(errorCategory({ code: 'CERT_HAS_EXPIRED' })).toBe('tls');
  expect(errorCategory(new DOMException('private-url', 'TimeoutError'))).toBe('timeout');
  expect(errorCategory({ code: 'EHOSTUNREACH' })).toBe('unreachable');
  expect(errorCategory({ code: 'ENETUNREACH' })).toBe('unreachable');
  expect(errorCategory({ code: 'SELF_SIGNED_CERT_IN_CHAIN' })).toBe('tls');
  expect(errorCategory({ status: 403 })).toBe('http_403');
  expect(errorCategory({ code: 'ENOSPC' })).toBe('disk_full');
  expect(errorCategory({ code: 'EACCES' })).toBe('permission');
  expect(errorCategory({ code: 'invalid_grant' })).toBe('invalid_grant');
  const err = { code: 'private-code', message: 'private-url', status: 'private-status', cause: {} };
  err.cause = err;
  expect(errorCategory(err)).toBe('unknown');
});
