#!/usr/bin/env node
import { resolve } from 'node:path';
import { Store } from './store.js';
import { Auth } from './auth.js';
import { createApp } from './app.js';

const env = process.env;
if (!env.VOUCH_SECRET || env.VOUCH_SECRET.length < 16) {
  console.error('VOUCH_SECRET is required (16+ chars) to sign login tokens. Generate: node -e "console.log(require(\'crypto\').randomBytes(24).toString(\'hex\'))"');
  process.exit(1);
}
const devAuth = env.VOUCH_DEV_AUTH === '1';
if (devAuth) console.error('WARNING: VOUCH_DEV_AUTH=1 lets anyone act as any address. Local development only.');

const store = new Store(env.VOUCH_DB ?? './vouch.db');
const server = createApp({
  store, auth: new Auth({ secret: env.VOUCH_SECRET }), devAuth,
  arbiterKey: env.VOUCH_ARBITER_KEY && env.VOUCH_ARBITER_KEY.length >= 16 ? env.VOUCH_ARBITER_KEY : null,
  feeBps: Number(env.VOUCH_FEE_BPS) || 0,
  webDir: env.VOUCH_WEB_DIR ? resolve(env.VOUCH_WEB_DIR) : null,
  corsOrigin: env.VOUCH_CORS_ORIGIN ?? '*', trustProxy: env.VOUCH_TRUST_PROXY === '1',
});
const port = Number(env.PORT) || 8788, host = env.HOST ?? '127.0.0.1';
server.listen(port, host, () => console.error(`vouch-api on http://${host}:${port}`));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => server.close(() => { store.close(); process.exit(0); }));
