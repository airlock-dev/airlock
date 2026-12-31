// Return only fixed labels. Provider messages and arbitrary error codes may contain credentials.
const categories = new Map<string, string>([
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['EAI_NONAME', 'dns'],
  ['EAI_FAIL', 'dns'],
  ['EHOSTUNREACH', 'unreachable'],
  ['ENETUNREACH', 'unreachable'],
  ['EHOSTDOWN', 'unreachable'],
  ['EADDRNOTAVAIL', 'address_unavailable'],
  ['ERR_INVALID_URL', 'invalid_url'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'tls'],
  ['CERT_NOT_YET_VALID', 'tls'],
  ['ERR_SSL_WRONG_VERSION_NUMBER', 'tls'],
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
  ['EIO', 'io_error'],
  ['server_error', 'server_error'],
  ['temporarily_unavailable', 'temporarily_unavailable'],
  ['EROFS', 'read_only'],
  ['ENOENT', 'missing'],
  ['invalid_grant', 'invalid_grant'],
  ['invalid_client', 'invalid_client'],
  ['unauthorized_client', 'unauthorized_client'],
  ['endpoint_retired', 'endpoint_retired'],
]);

// Select a prebuilt label so even an exception with custom getters cannot supply log text.
const httpCategories = new Map(
  Array.from({ length: 200 }, (_, i) => [400 + i, `http_${400 + i}`] as const)
);

export function errorCategory(error: unknown): string {
  // fetch wraps network failures in a TypeError. Bound traversal even for circular causes.
  for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth++) {
    if ('name' in error && error.name === 'TimeoutError') return 'timeout';
    if ('code' in error && typeof error.code === 'string') {
      const category = categories.get(error.code);
      if (category) return category;
    }
    if ('status' in error && typeof error.status === 'number') {
      const category = httpCategories.get(error.status);
      if (category) return category;
    }
    error = 'cause' in error ? error.cause : undefined;
  }
  return 'unknown';
}
