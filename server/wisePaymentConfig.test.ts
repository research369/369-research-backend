import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { assertWiseSetupPrincipal, encryptWiseToken, decryptWiseToken, validateWiseReadToken } from './wisePaymentConfig.js';

const secret = randomBytes(32).toString('hex');
const token = 'isolated-wise-read-token-do-not-use';
const recipient = { profileId: 82107617, type: 'Balance', isInternal: true, ownedByCustomer: true, currency: 'EUR', details: { targetProfile: '82107617', balanceId: '146183881' } };
function mockFetch(patch: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const request = (async (input: any, options: any) => {
    const url = String(input); calls.push(url);
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    const body = url.endsWith('/profiles') ? [{ id: 82107617, type: 'BUSINESS' }] : url.includes('/accounts/') ? { ...recipient, ...patch } : [];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { calls, request };
}
test('Wise token uses randomized authenticated ciphertext; no token in stored value', () => {
  const first = encryptWiseToken(token, secret);
  const second = encryptWiseToken(token, secret);
  assert.notEqual(first, second);
  assert.ok(!first.includes(token));
  assert.equal(decryptWiseToken(first, secret), token);
});
test('tampered token, wrong key and weak keys fail closed with fixed errors', () => {
  const encrypted = encryptWiseToken(token, secret);
  const fields = encrypted.split('.');
  const bytes = Buffer.from(fields[3], 'base64url'); bytes[0] ^= 1; fields[3] = bytes.toString('base64url');
  assert.throws(() => decryptWiseToken(fields.join('.'), secret), /WISE_CREDENTIAL_UNAVAILABLE/);
  assert.throws(() => decryptWiseToken(encrypted, randomBytes(32).toString('hex')), /WISE_CREDENTIAL_UNAVAILABLE/);
  for (const weak of ['dev-secret-change-me', 'a'.repeat(64), 'short']) assert.throws(() => encryptWiseToken(token, weak), /WISE_CREDENTIAL_KEY_UNAVAILABLE/);
  assert.throws(() => encryptWiseToken('mtr_fake_not_a_real_token', secret), /WISE_TOKEN_INVALID/);
});
test('only existing admin or specifically authorized account may configure; other roles never touch DB', async () => {
  await assert.rejects(assertWiseSetupPrincipal(null), error => (error as any).code === 'UNAUTHORIZED');
  for (const principal of [{ id: 3, username: 'product_manager', role: 'product_manager' }, { id: 2, username: 'other', role: 'product_manager' }, { id: 2, username: 'product_manager', role: 'packing' }]) {
    await assert.rejects(assertWiseSetupPrincipal(principal), error => (error as any).code === 'FORBIDDEN');
  }
  await assertWiseSetupPrincipal({ id: 1, username: 'admin', role: 'admin' });
});
test('token validation reads business profile, verified own EUR balance and actual transfer access only', async () => {
  const { calls, request } = mockFetch();
  await validateWiseReadToken(token, request);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(url => url.startsWith('https://api.wise.com/2026Q4/')));
  assert.ok(calls[2].includes('profile=82107617'));
});
test('foreign recipient, external bank, another balance/currency or non-owned account cannot be enabled', async () => {
  for (const patch of [{ profileId: 222 }, { type: 'iban' }, { isInternal: false }, { ownedByCustomer: false }, { currency: 'USD' }, { details: { targetProfile: '82107617', balanceId: '111' } }]) {
    await assert.rejects(validateWiseReadToken(token, mockFetch(patch).request), /WISE_TARGET_NOT_CONFIRMED/);
  }
});
test('Wise API failure never returns provider body or submitted token', async () => {
  const request = (async () => new Response(JSON.stringify({ error: token }), { status: 403 })) as typeof fetch;
  await assert.rejects(validateWiseReadToken(token, request), error => (error as Error).message === 'WISE_READ_ACCESS_NOT_CONFIRMED');
});
