import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newEscrow, apply, allowedActions, reputationOf, LIMITS } from '../src/machine.js';
import { decode, encode, VERSION } from '../src/strkey.js';
import { wallet, tokenAddr } from './helpers.js';

const C = wallet(), F = wallet(), T = tokenAddr(), T0 = 1_000_000;
const mk = (over = {}) => newEscrow({ id: 1, client: C.address, freelancer: F.address, token: T, milestones: ['1000', '3000'], now: T0, ...over });

test('strkey: round trip, checksum and type enforcement', () => {
  assert.equal(decode(C.address).type, 'account');
  assert.equal(decode(T).type, 'contract');
  assert.equal(decode(C.address.slice(0, -1) + (C.address.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(decode('nope'), null);
  assert.equal(encode(VERSION.account, decode(C.address).raw), C.address);
});

test('creation validates parties, token, amounts, limits', () => {
  assert.equal(mk().total, '4000');
  assert.throws(() => mk({ freelancer: C.address }), /differ/);
  assert.throws(() => mk({ client: 'bad' }), /client/);
  assert.throws(() => mk({ token: F.address }), /token/);
  assert.throws(() => mk({ milestones: [] }), /1-20/);
  assert.throws(() => mk({ milestones: Array(21).fill('1') }), /1-20/);
  assert.throws(() => mk({ milestones: ['0'] }), /positive/);
  assert.throws(() => mk({ milestones: ['-5'] }), /positive/);
  assert.throws(() => mk({ milestones: ['1.5'] }), /positive/);
  assert.throws(() => mk({ milestones: [(LIMITS.maxAmount + 1n).toString()] }), /maximum/);
  assert.throws(() => mk({ review_secs: 10 }), /review_secs/);
  assert.throws(() => mk({ fee_bps: 5000 }), /fee/);
});

test('happy path: submit -> approve pays freelancer (with fee), completes, rating', () => {
  let e = mk({ fee_bps: 250 });
  e = apply(e, 'submit', F.address, { index: 0 }, T0 + 10).escrow;
  let r = apply(e, 'approve', C.address, { index: 0 }, T0 + 20);
  assert.deepEqual(r.effects.payout, { to: F.address, amount: '975', fee: '25' });
  e = r.escrow;
  assert.equal(e.released, '1000'); assert.equal(e.status, 'active');
  r = apply(e, 'approve', C.address, { index: 1 }, T0 + 30); // client may pay without a submission
  assert.equal(r.escrow.status, 'completed');
  e = r.escrow;
  assert.throws(() => apply(e, 'approve', C.address, { index: 1 }, T0 + 40), /completed/);
  e = apply(e, 'rate', C.address, { score: 5 }, T0 + 50).escrow;
  assert.throws(() => apply(e, 'rate', C.address, { score: 4 }, T0 + 60), /already rated/);
  e = apply(e, 'rate', F.address, { score: 3 }, T0 + 60).escrow;
  assert.deepEqual(e.ratings, { client: 5, freelancer: 3 });
  assert.equal(reputationOf(F.address, [e]).average, 5);
  assert.equal(reputationOf(C.address, [e]).average, 3);
});

test('actor enforcement', () => {
  const e = mk(), X = wallet();
  assert.throws(() => apply(e, 'submit', C.address, { index: 0 }, T0), (x) => x.status === 403);
  assert.throws(() => apply(e, 'approve', F.address, { index: 0 }, T0), (x) => x.status === 403);
  assert.throws(() => apply(e, 'approve', X.address, { index: 0 }, T0), (x) => x.status === 403);
  assert.throws(() => apply(e, 'dispute', X.address, {}, T0), (x) => x.status === 403);
  const d = apply(e, 'dispute', C.address, {}, T0).escrow;
  assert.throws(() => apply(d, 'resolve', C.address, { freelancer_bps: 5000 }, T0), (x) => x.status === 403);
  assert.throws(() => apply(d, 'resolve', F.address, { freelancer_bps: 10000 }, T0), (x) => x.status === 403);
});

test('claim only after the review window; not before submission', () => {
  let e = mk({ review_secs: 3600 });
  assert.throws(() => apply(e, 'claim', F.address, { index: 0 }, T0), /not been submitted/);
  e = apply(e, 'submit', F.address, { index: 0 }, T0).escrow;
  assert.throws(() => apply(e, 'claim', F.address, { index: 0 }, T0 + 3599), /review window/);
  const r = apply(e, 'claim', F.address, { index: 0 }, T0 + 3600);
  assert.equal(r.effects.payout.amount, '1000');
});

test('dispute freezes everything; arbiter splits the remainder exactly', () => {
  let e = mk({ fee_bps: 100 });
  e = apply(e, 'approve', C.address, { index: 0 }, T0).escrow;       // 1000 gone, 3000 left
  e = apply(e, 'dispute', F.address, {}, T0 + 1).escrow;
  for (const [a, who] of [['submit', F], ['approve', C], ['cancel', C], ['claim', F]]) assert.throws(() => apply(e, a, who.address, { index: 1 }, T0 + 2), /status|disputed/i, a);
  assert.throws(() => apply(e, 'resolve', 'arbiter', { freelancer_bps: 10001 }, T0 + 3), /0-10000/);
  const r = apply(e, 'resolve', 'arbiter', { freelancer_bps: 3333 }, T0 + 3);
  const toF = BigInt(r.effects.payout.amount) + BigInt(r.effects.payout.fee), toC = BigInt(r.effects.refund.amount);
  assert.equal(toF + toC, 3000n, 'no tokens created or destroyed');
  assert.equal(toF, 999n);
  assert.equal(r.escrow.status, 'resolved');
});

test('timeout: anyone can settle 50/50 after 30 days, not before', () => {
  let e = mk(); e = apply(e, 'dispute', C.address, {}, T0).escrow;
  assert.throws(() => apply(e, 'resolve_timeout', wallet().address, {}, T0 + LIMITS.timeout - 1), /settled at/);
  const r = apply(e, 'resolve_timeout', wallet().address, {}, T0 + LIMITS.timeout);
  assert.equal(r.effects.payout.amount, '2000'); assert.equal(r.effects.refund.amount, '2000');
});

test('cancel refunds everything but only before any work', () => {
  const e = mk();
  assert.equal(apply(e, 'cancel', C.address, {}, T0).effects.refund.amount, '4000');
  const s = apply(e, 'submit', F.address, { index: 0 }, T0).escrow;
  assert.throws(() => apply(s, 'cancel', C.address, {}, T0), /work was submitted/);
});

test('apply never mutates its input; version increments', () => {
  const e = mk(), snap = JSON.stringify(e);
  const r = apply(e, 'submit', F.address, { index: 0 }, T0);
  assert.equal(JSON.stringify(e), snap); assert.equal(r.escrow.version, e.version + 1);
});

test('allowedActions mirrors the rules', () => {
  const e = mk();
  assert.deepEqual(allowedActions(e, F.address, T0).map((a) => a.action), ['submit', 'submit', 'dispute']);
  assert.ok(allowedActions(e, C.address, T0).some((a) => a.action === 'cancel'));
  assert.deepEqual(allowedActions(e, wallet().address, T0), []);
});

test('conservation invariant under random action sequences', () => {
  const rnd = (n) => Math.floor(Math.random() * n);
  for (let run = 0; run < 300; run++) {
    let e = mk({ fee_bps: rnd(1001), milestones: Array.from({ length: 1 + rnd(5) }, () => String(1 + rnd(10_000))) });
    let paid = 0n, t = T0;
    for (let step = 0; step < 25; step++) {
      t += rnd(2 * 86400);
      const who = [C.address, F.address, 'arbiter', wallet().address][rnd(4)];
      const act = ['submit', 'approve', 'claim', 'dispute', 'resolve', 'resolve_timeout', 'cancel'][rnd(7)];
      try {
        const r = apply(e, act, who, { index: rnd(e.milestones.length), freelancer_bps: rnd(10001) }, t);
        e = r.escrow;
        for (const k of ['payout', 'refund']) if (r.effects[k]) paid += BigInt(r.effects[k].amount) + BigInt(r.effects[k].fee ?? 0);
      } catch { /* rejected */ }
      assert.ok(paid <= BigInt(e.total), 'never pays out more than was deposited');
    }
    if (['completed', 'resolved', 'cancelled'].includes(e.status)) assert.equal(paid, BigInt(e.total), 'everything deposited is paid out exactly once');
  }
});
