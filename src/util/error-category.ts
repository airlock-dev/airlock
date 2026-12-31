// Return only fixed labels. Provider messages and arbitrary error codes may contain credentials.
const categories = new Map<string, string>([
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['ECONNREFUSED', 'refused'],
  ['ECONNRESET', 'reset'],
  ['ETIMEDOUT', 'timeout'],
  ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
  ['CERT_HAS_EXPIRED', 'tls'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'tls'],
  ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'tls'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'],
  ['EACCES', 'permission'],
  ['EPERM', 'permission'],
  ['ENOSPC', 'disk_full'],
  ['EROFS', 'read_only'],
  ['ENOENT', 'missing'],
  ['invalid_grant', 'invalid_grant'],
  ['invalid_client', 'invalid_client'],
  ['unauthorized_client', 'unauthorized_client'],
  ['endpoint_retired', 'endpoint_retired'],
]);

export function errorCategory(error: unknown): string {
  // fetch wraps network failures in a TypeError. Bound traversal even for circular causes.
  for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth++) {
    if ('code' in error && typeof error.code === 'string') {
      const category = categories.get(error.code);
      if (category) return category;
    }
    if (
      'status' in error &&
      typeof error.status === 'number' &&
      Number.isInteger(error.status) &&
      error.status >= 400 &&
      error.status <= 599
    )
      return `http_${error.status}`;
    error = 'cause' in error ? error.cause : undefined;
  }
  return 'unknown';
}
