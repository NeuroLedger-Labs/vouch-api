import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { Auth } from '../src/auth.js';
import { createApp } from '../src/app.js';
import { wallet, tokenAddr } from './helpers.js';

let now = 2_000_000;
const clock = () => now;
const store = new Store();
const auth = new Auth({ secret: 's'.repeat(32), now: clock });
const ARB = 'arbiter-key-0123456789';
const app = createApp({ store, auth, arbiterKey: ARB, feeBps: 100, clock, writeLimit: 1000, loginLimit: 1000 });
await new Promise((r) => app.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${app.address().port}`;
after(() => { app.close(); app.closeAllConnections?.(); store.close(); });

const C = wallet(), F = wallet(), T = tokenAddr();
const j = async (path, { token, headers, body, method } = {}) => {
  const res = await fetch(base + path, { method: method ?? (body ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body && JSON.stringify(body) });
  return { status: res.status, headers: res.headers, json: res.status === 204 || res.status === 304 ? null : await res.json() };
};
async function login(w) {
  const ch = await j(`/v1/auth/challenge?address=${w.address}`);
  const r = await j('/v1/auth/token', { body: { address: w.address, nonce: ch.json.nonce, signature: w.signMessage(ch.json.message) } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}

test('wallet-signature login: valid, wrong key, replayed challenge, tampered token', async () => {
  const tok = await login(C);
  assert.ok(tok);
  const other = wallet();
  const ch = await j(`/v1/auth/challenge?address=${C.address}`);
  const bad = await j('/v1/auth/token', { body: { address: C.address, nonce: ch.json.nonce, signature: other.signMessage(ch.json.message) } });
  assert.equal(bad.status, 401);
  const again = await j('/v1/auth/token', { body: { address: C.address, nonce: ch.json.nonce, signature: C.signMessage(ch.json.message) } });
  assert.equal(again.status, 401, 'challenge is single use even after a failed attempt');
  const ch2 = await j(`/v1/auth/challenge?address=${C.address}`);
  now += 301;
  const expired = await j('/v1/auth/token', { body: { address: C.address, nonce: ch2.json.nonce, signature: C.signMessage(ch2.json.message) } });
  assert.equal(expired.status, 401);
  assert.equal((await j('/v1/escrows', { token: tok + 'x', body: {} })).status, 401);
  assert.equal((await j('/v1/auth/challenge?address=nope')).status, 400);
});

test('full escrow lifecycle over HTTP with ETag, If-Match and idempotency', async () => {
  const ct = await login(C), ft = await login(F);
  assert.equal((await j('/v1/escrows', { body: { freelancer: F.address, token: T, milestones: ['5000'] } })).status, 401);
  assert.equal((await j('/v1/escrows', { token: ct, body: { client: F.address, freelancer: F.address, token: T, milestones: ['5000'] } })).status, 403);
  assert.equal((await j('/v1/escrows', { token: ct, body: { freelancer: F.address, token: T, milestones: ['-1'] } })).status, 400);

  const created = await j('/v1/escrows', { token: ct, body: { freelancer: F.address, token: T, milestones: [{ title: 'Design', amount: '5000' }, '5000'], review_secs: 3600 } });
  assert.equal(created.status, 201);
  const id = created.json.escrow.id;
  assert.equal(created.json.escrow.client, C.address);

  const got = await j(`/v1/escrows/${id}`);
  assert.equal(got.headers.get('etag'), '"1"');
  const cached = await fetch(`${base}/v1/escrows/${id}`, { headers: { 'if-none-match': '"1"' } });
  assert.equal(cached.status, 304);

  const acts = await j(`/v1/escrows/${id}/actions?as=${F.address}`);
  assert.ok(acts.json.actions.some((a) => a.action === 'submit' && a.index === 0));

  assert.equal((await j(`/v1/escrows/${id}/submit`, { token: ct, body: { index: 0 } })).status, 403, 'client cannot submit');
  const stale = await j(`/v1/escrows/${id}/submit`, { token: ft, body: { index: 0 }, headers: { 'if-match': '"99"' } });
  assert.equal(stale.status, 412);
  const sub = await j(`/v1/escrows/${id}/submit`, { token: ft, body: { index: 0 }, headers: { 'if-match': '"1"', 'idempotency-key': 'k1' } });
  assert.equal(sub.status, 200); assert.equal(sub.headers.get('etag'), '"2"');
  const replay = await j(`/v1/escrows/${id}/submit`, { token: ft, body: { index: 0 }, headers: { 'idempotency-key': 'k1' } });
  assert.equal(replay.status, 200, 'same idempotency key replays the stored result instead of failing');
  assert.equal(replay.json.escrow.version, 2);
  assert.equal((await j(`/v1/escrows/${id}/submit`, { token: ft, body: { index: 0 } })).status, 409, 'without the key a repeat is rejected');

  const ap = await j(`/v1/escrows/${id}/approve`, { token: ct, body: { index: 0 } });
  assert.deepEqual(ap.json.effects.payout, { to: F.address, amount: '4950', fee: '50' });
  now += 3601;
  await j(`/v1/escrows/${id}/submit`, { token: ft, body: { index: 1 } });
  now += 3601;
  const cl = await j(`/v1/escrows/${id}/claim`, { token: ft, body: { index: 1 } });
  assert.equal(cl.json.escrow.status, 'completed');

  await j(`/v1/escrows/${id}/rate`, { token: ct, body: { score: 5 } });
  await j(`/v1/escrows/${id}/rate`, { token: ft, body: { score: 4 } });
  const rep = await j(`/v1/reputation/${F.address}`);
  assert.equal(rep.json.average, 5); assert.equal(rep.json.completed, 1); assert.equal(rep.json.volume, '10000');
  const events = await j(`/v1/escrows/${id}/events`);
  assert.deepEqual(events.json.map((e) => e.type), ['created', 'submit', 'approve', 'submit', 'claim', 'rate', 'rate']);
  const list = await j(`/v1/escrows?party=${C.address}`);
  assert.equal(list.json.data.length, 1);
});

test('dispute and arbiter resolution; arbiter key required', async () => {
  const ct = await login(C), ft = await login(F);
  const id = (await j('/v1/escrows', { token: ct, body: { freelancer: F.address, token: T, milestones: ['1000'] } })).json.escrow.id;
  assert.equal((await j(`/v1/escrows/${id}/dispute`, { token: ft, body: {} })).status, 200);
  assert.equal((await j(`/v1/escrows/${id}/resolve`, { token: ct, body: { freelancer_bps: 0 } })).status, 403, 'a party cannot resolve');
  assert.equal((await j(`/v1/escrows/${id}/resolve`, { headers: { 'x-arbiter-key': 'wrong-key-wrong-key!!' }, body: { freelancer_bps: 0 } })).status, 401);
  const r = await j(`/v1/escrows/${id}/resolve`, { headers: { 'x-arbiter-key': ARB }, body: { freelancer_bps: 7000 } });
  assert.equal(r.status, 200); assert.equal(r.json.escrow.status, 'resolved');
  assert.equal(r.json.effects.refund.amount, '300');
});

test('concurrent updates: exactly one wins', async () => {
  const ct = await login(C), ft = await login(F);
  const id = (await j('/v1/escrows', { token: ct, body: { freelancer: F.address, token: T, milestones: ['1000'] } })).json.escrow.id;
  const rs = await Promise.all([j(`/v1/escrows/${id}/cancel`, { token: ct, body: {} }), j(`/v1/escrows/${id}/submit`, { token: ft, body: { index: 0 } })]);
  const ok = rs.filter((r) => r.status === 200).length;
  assert.equal(ok, 1, JSON.stringify(rs.map((r) => r.status)));
});

test('input hardening: bad ids, huge bodies, arrays, unknown actions, static traversal off', async () => {
  assert.equal((await j('/v1/escrows/0')).status, 404);
  assert.equal((await j('/v1/escrows/abc')).status, 404);
  assert.equal((await j('/v1/escrows/1/explode', { method: 'POST', body: {} })).status, 404);
  const ct = await login(C);
  const big = await fetch(`${base}/v1/escrows`, { method: 'POST', headers: { authorization: `Bearer ${ct}`, 'content-type': 'application/json' }, body: JSON.stringify({ x: 'a'.repeat(40_000) }) });
  assert.equal(big.status, 413);
  const arr = await fetch(`${base}/v1/escrows`, { method: 'POST', headers: { authorization: `Bearer ${ct}`, 'content-type': 'application/json' }, body: '[1]' });
  assert.equal(arr.status, 400);
  assert.equal((await j('/v1/escrows?party=nope')).status, 400);
  assert.equal((await j('/v1/stats')).json.escrows >= 3, true);
});

test('login endpoint is rate limited by default', async () => {
  const s2 = new Store(), a2 = createApp({ store: s2, auth: new Auth({ secret: 's'.repeat(32), now: clock }), clock });
  await new Promise((r) => a2.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${a2.address().port}`;
  let last;
  for (let i = 0; i < 22; i++) last = (await fetch(`${b}/v1/auth/challenge?address=${C.address}`)).status;
  assert.equal(last, 429);
  a2.close(); a2.closeAllConnections?.(); s2.close();
});
