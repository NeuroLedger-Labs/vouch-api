// Pure escrow state machine. Mirrors vouch-contracts so the API can tell a UI exactly what is allowed
// and what money moves, without touching the network. Amounts are integer strings (raw token units).
import { isAccount, isContract } from './strkey.js';

export const LIMITS = { maxMilestones: 20, maxAmount: 10n ** 18n, minReview: 3600, maxReview: 30 * 86400, timeout: 30 * 86400, maxFeeBps: 1000 };
export const ACTIONS = ['submit', 'approve', 'claim', 'dispute', 'resolve', 'resolve_timeout', 'cancel', 'rate'];

export class MachineError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status; }
}
const bad = (code, msg) => new MachineError(code, msg, 400);
const no = (code, msg) => new MachineError(code, msg, 409);
const forbidden = (msg) => new MachineError('Unauthorized', msg, 403);

const big = (s, what) => {
  if (typeof s !== 'string' || !/^[1-9]\d{0,24}$/.test(s)) throw bad('InvalidAmount', `${what} must be a positive integer string`);
  const v = BigInt(s);
  if (v > LIMITS.maxAmount) throw bad('InvalidAmount', `${what} exceeds the maximum`);
  return v;
};

export function newEscrow({ id, client, freelancer, token, milestones, review_secs = 7 * 86400, fee_bps = 0, now }) {
  if (!isAccount(client)) throw bad('InvalidParty', 'client must be a Stellar account (G…)');
  if (!isAccount(freelancer)) throw bad('InvalidParty', 'freelancer must be a Stellar account (G…)');
  if (client === freelancer) throw bad('InvalidParty', 'client and freelancer must differ');
  if (!isContract(token)) throw bad('InvalidToken', 'token must be a Soroban token contract (C…)');
  if (!Array.isArray(milestones) || milestones.length < 1 || milestones.length > LIMITS.maxMilestones) throw bad('InvalidMilestones', `1-${LIMITS.maxMilestones} milestones required`);
  let total = 0n;
  const ms = milestones.map((m, i) => { const a = big(m?.amount ?? m, `milestone ${i} amount`); total += a; return { title: typeof m === 'object' ? String(m.title ?? '').slice(0, 120) : '', amount: a.toString(), status: 'pending', submitted_at: null }; });
  if (total > LIMITS.maxAmount) throw bad('InvalidAmount', 'total exceeds the maximum');
  if (!Number.isInteger(review_secs) || review_secs < LIMITS.minReview || review_secs > LIMITS.maxReview) throw bad('InvalidReviewWindow', 'review_secs must be between 1 hour and 30 days');
  if (!Number.isInteger(fee_bps) || fee_bps < 0 || fee_bps > LIMITS.maxFeeBps) throw bad('InvalidFee', 'fee_bps out of range');
  return {
    id, client, freelancer, token, status: 'active', total: total.toString(), released: '0', milestones: ms,
    review_secs, fee_bps, created_at: now, disputed_at: null, disputed_by: null, resolution: null,
    ratings: { client: null, freelancer: null }, version: 1,
  };
}

const role = (e, actor) => (actor === e.client ? 'client' : actor === e.freelancer ? 'freelancer' : null);
const fee = (amount, bps) => (amount * BigInt(bps)) / 10000n;
const idx = (e, i) => {
  if (!Number.isInteger(i) || i < 0 || i >= e.milestones.length) throw bad('InvalidMilestone', 'milestone index out of range');
  return e.milestones[i];
};
const payout = (e, to, gross) => { const f = fee(gross, e.fee_bps); return { to, amount: (gross - f).toString(), fee: f.toString() }; };

/** apply(escrow, action, actor, args, now) -> { escrow, effects }. Never mutates its input. actor: address, or 'arbiter'. */
export function apply(input, action, actor, args = {}, now) {
  const e = structuredClone(input);
  const r = role(e, actor);
  let effects = {};
  const remaining = () => BigInt(e.total) - BigInt(e.released);
  const release = (m) => { m.status = 'released'; e.released = (BigInt(e.released) + BigInt(m.amount)).toString(); effects = { payout: payout(e, e.freelancer, BigInt(m.amount)) }; if (e.milestones.every((x) => x.status === 'released')) e.status = 'completed'; };

  switch (action) {
    case 'submit': {
      if (r !== 'freelancer') throw forbidden('only the freelancer can submit');
      if (e.status !== 'active') throw no('InvalidStatus', `escrow is ${e.status}`);
      const m = idx(e, args.index);
      if (m.status !== 'pending') throw no('InvalidMilestoneStatus', `milestone is ${m.status}`);
      m.status = 'submitted'; m.submitted_at = now; break;
    }
    case 'approve': {
      if (r !== 'client') throw forbidden('only the client can approve');
      if (e.status !== 'active') throw no('InvalidStatus', `escrow is ${e.status}`);
      const m = idx(e, args.index);
      if (m.status === 'released') throw no('AlreadyReleased', 'milestone already released');
      release(m); break;
    }
    case 'claim': {
      if (r !== 'freelancer') throw forbidden('only the freelancer can claim');
      if (e.status !== 'active') throw no('InvalidStatus', `escrow is ${e.status}`);
      const m = idx(e, args.index);
      if (m.status !== 'submitted') throw no('NotSubmitted', 'milestone has not been submitted');
      if (now < m.submitted_at + e.review_secs) throw no('ReviewWindowActive', `review window ends at ${m.submitted_at + e.review_secs}`);
      release(m); break;
    }
    case 'dispute': {
      if (!r) throw forbidden('only the client or freelancer can dispute');
      if (e.status !== 'active') throw no('InvalidStatus', `escrow is ${e.status}`);
      e.status = 'disputed'; e.disputed_at = now; e.disputed_by = r; break;
    }
    case 'resolve':
    case 'resolve_timeout': {
      if (e.status !== 'disputed') throw no('InvalidStatus', `escrow is ${e.status}`);
      let bps;
      if (action === 'resolve') {
        if (actor !== 'arbiter') throw forbidden('only the arbiter can resolve');
        bps = args.freelancer_bps;
        if (!Number.isInteger(bps) || bps < 0 || bps > 10000) throw bad('InvalidSplit', 'freelancer_bps must be an integer 0-10000');
      } else {
        if (now < e.disputed_at + LIMITS.timeout) throw no('NotExpired', `dispute can be settled at ${e.disputed_at + LIMITS.timeout}`);
        bps = 5000;
      }
      const rem = remaining(), toF = (rem * BigInt(bps)) / 10000n, toC = rem - toF;
      effects = { payout: payout(e, e.freelancer, toF), refund: { to: e.client, amount: toC.toString() } };
      e.released = e.total; e.status = 'resolved'; e.resolution = { freelancer_bps: bps, by: action === 'resolve' ? 'arbiter' : 'timeout', at: now }; break;
    }
    case 'cancel': {
      if (r !== 'client') throw forbidden('only the client can cancel');
      if (e.status !== 'active') throw no('InvalidStatus', `escrow is ${e.status}`);
      if (e.milestones.some((m) => m.status !== 'pending')) throw no('WorkStarted', 'cannot cancel after work was submitted or paid; open a dispute instead');
      effects = { refund: { to: e.client, amount: e.total } }; e.status = 'cancelled'; e.released = e.total; break;
    }
    case 'rate': {
      if (!r) throw forbidden('only the client or freelancer can rate');
      if (e.status !== 'completed' && e.status !== 'resolved') throw no('InvalidStatus', 'ratings open once the escrow is finished');
      const s = args.score;
      if (!Number.isInteger(s) || s < 1 || s > 5) throw bad('InvalidScore', 'score must be an integer 1-5');
      if (e.ratings[r] !== null) throw no('AlreadyRated', 'you already rated this escrow');
      e.ratings[r] = s; break;
    }
    default: throw bad('UnknownAction', `unknown action "${action}"`);
  }
  e.version += 1;
  return { escrow: e, effects };
}

/** Which actions would succeed right now for `actor`? Powers UI buttons without duplicating rules. */
export function allowedActions(e, actor, now) {
  const out = [];
  const tryIt = (action, args) => { try { apply(e, action, actor, args, now); out.push({ action, ...args }); } catch { /* not allowed */ } };
  e.milestones.forEach((_, index) => { tryIt('submit', { index }); tryIt('approve', { index }); tryIt('claim', { index }); });
  for (const a of ['dispute', 'cancel', 'resolve_timeout']) tryIt(a, {});
  if (actor === 'arbiter') tryIt('resolve', { freelancer_bps: 5000 });
  for (const score of [5]) tryIt('rate', { score });
  return out;
}

/** Reputation from finished escrows: ratings received, average, and dispute record. */
export function reputationOf(address, escrows) {
  let count = 0, sum = 0, completed = 0, disputed = 0, volume = 0n;
  for (const e of escrows) {
    const r = role(e, address); if (!r) continue;
    const given = r === 'client' ? e.ratings.freelancer : e.ratings.client; // rating the OTHER party gave me
    if (given !== null) { count++; sum += given; }
    if (e.status === 'completed') { completed++; volume += BigInt(e.total); }
    if (e.status === 'resolved' || e.disputed_at) disputed++;
  }
  return { address, ratings: count, average: count ? Math.round((sum / count) * 100) / 100 : null, completed, disputed, volume: volume.toString() };
}
