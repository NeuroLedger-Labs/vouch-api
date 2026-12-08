import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { apply, allowedActions, newEscrow, reputationOf, MachineError, ACTIONS, LIMITS } from './machine.js';
import { isAccount } from './strkey.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
class HttpError extends Error { constructor(status, message, code) { super(message); this.status = status; this.code = code; } }
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

/** Fixed-window limiter per key. In-memory: fine for one process; put a gateway in front for more. */
class Limiter {
  constructor(max, windowMs, now) { this.max = max; this.windowMs = windowMs; this.now = now; this.hits = new Map(); }
  take(key) {
    const t = this.now(), h = this.hits.get(key);
    if (!h || t - h.start >= this.windowMs) { this.hits.set(key, { start: t, n: 1 }); if (this.hits.size > 20_000) this.hits.clear(); return true; }
    return ++h.n <= this.max;
  }
}

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 32_768) throw new HttpError(413, 'body too large'); chunks.push(c); }
  if (!size) return {};
  try { const v = JSON.parse(Buffer.concat(chunks)); if (v === null || typeof v !== 'object' || Array.isArray(v)) throw 0; return v; } catch { throw new HttpError(400, 'body must be a JSON object'); }
}

export function createApp({ store, auth, arbiterKey = null, feeBps = 0, devAuth = false, webDir = null, corsOrigin = '*', clock = () => Math.floor(Date.now() / 1000), trustProxy = false, writeLimit = 120, loginLimit = 20 }) {
  const writes = new Limiter(writeLimit, 60_000, () => Date.now());
  const logins = new Limiter(loginLimit, 60_000, () => Date.now());

  const actorOf = (req) => {
    const key = req.headers['x-arbiter-key'];
    if (key) { if (arbiterKey && safeEq(key, arbiterKey)) return 'arbiter'; throw new HttpError(401, 'invalid arbiter key'); }
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer /i, '');
    if (bearer) { const a = auth.verifyToken(bearer); if (a) return a; throw new HttpError(401, 'invalid or expired token'); }
    if (devAuth && req.headers['x-dev-address']) { const a = String(req.headers['x-dev-address']); if (isAccount(a)) return a; throw new HttpError(401, 'invalid dev address'); }
    throw new HttpError(401, 'authentication required');
  };
  const must = (e) => { if (!e) throw new HttpError(404, 'escrow not found'); return e; };
  const idParam = (s) => { const n = Number(s); if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'escrow not found'); return n; };
  const view = (e) => ({ ...e, funded: true });

  async function route(req, url, ip) {
    const m = req.method, p = url.pathname;
    let g;
    if (m === 'GET' && p === '/v1/meta') return { actions: ACTIONS, limits: { ...LIMITS, maxAmount: LIMITS.maxAmount.toString() }, fee_bps: feeBps, dev_auth: devAuth };
    if (m === 'GET' && p === '/v1/stats') return store.stats();

    if (m === 'GET' && p === '/v1/auth/challenge') {
      if (!logins.take(ip)) throw new HttpError(429, 'too many login attempts');
      return auth.challenge(url.searchParams.get('address') ?? '');
    }
    if (m === 'POST' && p === '/v1/auth/token') {
      if (!logins.take(ip)) throw new HttpError(429, 'too many login attempts');
      const b = await readJson(req);
      return auth.exchange({ address: b.address, nonce: b.nonce, signature: b.signature });
    }

    if (m === 'GET' && p === '/v1/escrows') {
      const party = url.searchParams.get('party'); if (party && !isAccount(party)) throw new HttpError(400, 'party must be a Stellar account');
      const before = Number(url.searchParams.get('before')) || undefined;
      const data = store.list({ party: party ?? undefined, status: url.searchParams.get('status') ?? undefined, limit: Number(url.searchParams.get('limit')) || 50, before }).map(view);
      return { data, next_before: data.length ? data.at(-1).id : null };
    }
    if (m === 'POST' && p === '/v1/escrows') {
      if (!writes.take(ip)) throw new HttpError(429, 'rate limit exceeded');
      const actor = actorOf(req); if (actor === 'arbiter') throw new HttpError(403, 'arbiter cannot create escrows');
      const b = await readJson(req);
      if (b.client !== undefined && b.client !== actor) throw new HttpError(403, 'you can only create escrows as yourself (client)');
      const now = clock();
      try {
        const e = store.create((id) => newEscrow({ id, client: actor, freelancer: b.freelancer, token: b.token, milestones: b.milestones, review_secs: b.review_secs, fee_bps: feeBps, now }), now);
        store.addEvent(e.id, 'created', actor, { total: e.total, milestones: e.milestones.length }, now);
        return { status: 201, body: { escrow: view(e) } };
      } catch (err) { if (err instanceof MachineError) throw new HttpError(err.status, err.message, err.code); throw err; }
    }

    if ((g = p.match(/^\/v1\/escrows\/(\d+)$/)) && m === 'GET') {
      const e = must(store.get(idParam(g[1])));
      if (req.headers['if-none-match'] === `"${e.version}"`) return { status: 304, etag: e.version };
      return { status: 200, body: view(e), etag: e.version };
    }
    if ((g = p.match(/^\/v1\/escrows\/(\d+)\/actions$/)) && m === 'GET') {
      const e = must(store.get(idParam(g[1])));
      const as = url.searchParams.get('as') ?? ''; if (as !== 'arbiter' && !isAccount(as)) throw new HttpError(400, '?as= must be a Stellar account or "arbiter"');
      return { escrow_id: e.id, as, actions: allowedActions(e, as, clock()) };
    }
    if ((g = p.match(/^\/v1\/escrows\/(\d+)\/events$/)) && m === 'GET') { must(store.get(idParam(g[1]))); return store.events(idParam(g[1])); }
    if ((g = p.match(/^\/v1\/reputation\/(\w+)$/)) && m === 'GET') { if (!isAccount(g[1])) throw new HttpError(400, 'not a Stellar account'); return reputationOf(g[1], store.forParty(g[1])); }

    if ((g = p.match(/^\/v1\/escrows\/(\d+)\/([a-z-]+)$/)) && m === 'POST') {
      const action = g[2].replace('-', '_');
      if (!ACTIONS.includes(action)) throw new HttpError(404, 'unknown action');
      if (!writes.take(ip)) throw new HttpError(429, 'rate limit exceeded');
      const actor = actorOf(req), id = idParam(g[1]), body = await readJson(req);
      const idemKey = req.headers['idempotency-key'] ? String(req.headers['idempotency-key']).slice(0, 80) : null;
      if (idemKey) { const prior = store.idem(`${id}:${idemKey}`, actor); if (prior) return { status: prior.status, body: prior.body }; }
      const e = must(store.get(id));
      const ifMatch = req.headers['if-match'];
      if (ifMatch !== undefined && ifMatch !== `"${e.version}"`) throw new HttpError(412, `stale version (current is ${e.version})`, 'PreconditionFailed');
      const now = clock();
      let out;
      try { out = apply(e, action, actor, body, now); } catch (err) { if (err instanceof MachineError) throw new HttpError(err.status, err.message, err.code); throw err; }
      if (!store.save(out.escrow, e.version, { type: action, actor, payload: { ...body, effects: out.effects } }, now)) throw new HttpError(409, 'concurrent update, retry', 'Conflict');
      const res = { escrow: view(out.escrow), effects: out.effects };
      if (idemKey) store.saveIdem(`${id}:${idemKey}`, actor, 200, res, now);
      return { status: 200, body: res, etag: out.escrow.version };
    }
    throw new HttpError(404, 'not found');
  }

  async function serveStatic(res, pathname) {
    const rel = normalize(pathname === '/' ? '/index.html' : pathname).replace(/^([/\\])+/, '');
    const full = join(webDir, rel);
    if (!full.startsWith(webDir + sep) || !MIME[extname(full)]) { res.writeHead(404).end('not found'); return; }
    try { res.writeHead(200, { 'content-type': MIME[extname(full)], 'x-content-type-options': 'nosniff' }).end(await readFile(full)); } catch { res.writeHead(404).end('not found'); }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const ip = (trustProxy && req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.socket.remoteAddress || '?';
    const cors = { 'access-control-allow-origin': corsOrigin, 'access-control-allow-headers': 'authorization,content-type,if-match,if-none-match,idempotency-key,x-dev-address,x-arbiter-key', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-expose-headers': 'etag' };
    const send = (status, body, etag) => {
      const h = { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      if (etag !== undefined) h.etag = `"${etag}"`;
      res.writeHead(status, h).end(status === 304 ? undefined : JSON.stringify(body));
    };
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
      if (url.pathname === '/healthz') return send(200, { ok: true });
      if (!url.pathname.startsWith('/v1/')) {
        if (webDir && req.method === 'GET') return await serveStatic(res, url.pathname);
        return send(404, { error: 'not found' });
      }
      const out = await route(req, url, ip);
      if (out && typeof out === 'object' && 'status' in out && ('body' in out || out.status === 304)) send(out.status, out.body, out.etag); else send(200, out);
    } catch (e) {
      if (e instanceof HttpError || (Number.isInteger(e?.status) && e.status >= 400 && e.status < 500)) return send(e.status, { error: e.message, code: e.code });
      console.error(e); send(500, { error: 'internal error' });
    }
  });
  return server;
}
