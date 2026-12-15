const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

function positiveNumber(value) {
  if (typeof value === 'boolean' || value === null || value === undefined) return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

function jwtExpiresAt(token) {
  const payload = String(token ?? '').split('.')[1];
  if (!payload) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return positiveNumber(claims?.exp) * 1000 || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Return the short-lived access-token expiry as epoch milliseconds.
 * `session.expires_at` is deliberately ignored: it is the refresh session TTL,
 * not the access token TTL. If the API omits its expiry, New API's documented
 * 15-minute access-token TTL is the scheduling fallback.
 */
export function freeggAccessExpiresAt(bundle, nowMs = Date.now()) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0) {
    throw new TypeError('nowMs must be a finite, non-negative number');
  }

  const explicit = positiveNumber(bundle?.access_expires_at);
  if (explicit !== undefined) return explicit > 1e12 ? explicit : explicit * 1000;

  const expiresIn = positiveNumber(bundle?.expires_in);
  if (expiresIn !== undefined) return nowMs + expiresIn * 1000;

  const tokenExpiry = jwtExpiresAt(bundle?.access_token);
  if (tokenExpiry !== undefined) return tokenExpiry;

  return nowMs + ACCESS_TOKEN_TTL_MS;
}
