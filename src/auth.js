import { createHmac, createHash, createPublicKey, verify as edVerify, randomBytes, timingSafeEqual } from 'node:crypto';
import { decode } from './strkey.js';

const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex'); // DER prefix for a raw ed25519 public key

/** SEP-53 style message signing: sign sha256("Stellar Signed Message:\n" + message). */
export const signedMessageHash = (message) => createHash('sha256').update('Stellar Signed Message:\n' + message).digest();

export function verifySignature(address, message, signatureB64) {
  const k = decode(address);
  if (k?.type !== 'account') return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, k.raw]), format: 'der', type: 'spki' });
    return edVerify(null, signedMessageHash(message), key, Buffer.from(signatureB64, 'base64'));
  } catch { return false; }
}

const CHALLENGE_TTL = 5 * 60, TOKEN_TTL = 24 * 3600;
const b64u = (b) => Buffer.from(b).toString('base64url');
const mac = (secret, s) => createHmac('sha256', secret).update(s).digest('base64url');
const safeEq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export class Auth {
  constructor({ secret, now = () => Math.floor(Date.now() / 1000) }) {
    if (!secret || secret.length < 16) throw new Error('auth secret must be at least 16 characters');
    this.secret = secret; this.now = now; this.challenges = new Map();
  }

  challenge(address) {
    if (decode(address)?.type !== 'account') throw Object.assign(new Error('address must be a Stellar account (G…)'), { status: 400 });
    for (const [n, c] of this.challenges) if (c.exp < this.now()) this.challenges.delete(n); // opportunistic GC
    if (this.challenges.size > 10_000) throw Object.assign(new Error('too many pending challenges'), { status: 429 });
    const nonce = randomBytes(18).toString('base64url');
    const exp = this.now() + CHALLENGE_TTL;
    this.challenges.set(nonce, { address, exp });
    return { nonce, message: `vouch login\naddress: ${address}\nnonce: ${nonce}\nexpires: ${exp}`, expires_at: exp };
  }

  /** Single-use: the challenge is consumed whether or not the signature is valid. */
  exchange({ address, nonce, signature }) {
    const c = this.challenges.get(nonce); this.challenges.delete(nonce);
    const fail = () => Object.assign(new Error('invalid or expired challenge/signature'), { status: 401 });
    if (!c || c.address !== address || c.exp < this.now()) throw fail();
    const message = `vouch login\naddress: ${address}\nnonce: ${nonce}\nexpires: ${c.exp}`;
    if (!verifySignature(address, message, String(signature))) throw fail();
    const exp = this.now() + TOKEN_TTL;
    const body = b64u(JSON.stringify({ sub: address, exp }));
    return { token: `${body}.${mac(this.secret, body)}`, expires_at: exp };
  }

  /** Returns the address for a valid bearer token, otherwise null. */
  verifyToken(token) {
    const [body, sig] = String(token ?? '').split('.');
    if (!body || !sig || !safeEq(sig, mac(this.secret, body))) return null;
    try { const p = JSON.parse(Buffer.from(body, 'base64url')); return p.exp > this.now() ? p.sub : null; } catch { return null; }
  }
}
