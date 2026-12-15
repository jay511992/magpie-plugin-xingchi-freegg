import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freeggAccessExpiresAt } from '../freegg-session.mjs';

test('FreeGG uses access_expires_at and ignores the longer refresh-session expiry', () => {
  const accessExpiry = 1_800_000_900;
  assert.equal(freeggAccessExpiresAt({
    access_expires_at: accessExpiry,
    session: { expires_at: 1_803_000_000 },
  }), accessExpiry * 1000);
});

test('FreeGG accepts access_expires_at expressed in milliseconds', () => {
  const accessExpiry = 1_800_000_900_000;
  assert.equal(freeggAccessExpiresAt({ access_expires_at: String(accessExpiry) }), accessExpiry);
});

test('FreeGG uses expires_in when the explicit access expiry is missing or invalid', () => {
  const now = 1_800_000_000_000;
  assert.equal(freeggAccessExpiresAt({ expires_in: 900, session: { expires_at: 1_803_000_000 } }, now), now + 900_000);
  assert.equal(freeggAccessExpiresAt({ access_expires_at: true, expires_in: '60' }, now), now + 60_000);
});

test('FreeGG uses the access JWT exp only when the response has no access expiry', () => {
  const now = 1_800_000_000_000;
  const exp = 1_800_000_900;
  const payload = Buffer.from(JSON.stringify({ exp }), 'utf8').toString('base64url');
  assert.equal(freeggAccessExpiresAt({ access_token: `header.${payload}.signature` }, now), exp * 1000);
});

test('FreeGG preserves an explicitly expired access token instead of extending it', () => {
  const now = 1_800_000_000_000;
  const expired = now - 1000;
  assert.equal(freeggAccessExpiresAt({ access_expires_at: expired, expires_in: 900 }, now), expired);
});

test('FreeGG falls back to the documented 15-minute access TTL, never the session TTL', () => {
  const now = 1_800_000_000_000;
  assert.equal(freeggAccessExpiresAt({
    access_expires_at: true,
    expires_in: false,
    access_token: 'not-a-jwt',
    session: { expires_at: now + 30 * 24 * 60 * 60 * 1000 },
  }, now), now + 15 * 60 * 1000);
});

test('FreeGG rejects an invalid clock value', () => {
  assert.throws(() => freeggAccessExpiresAt({}, NaN), /nowMs/);
});
