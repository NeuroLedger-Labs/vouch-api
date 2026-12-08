import { DatabaseSync } from 'node:sqlite';

export class Store {
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS escrows (
        id INTEGER PRIMARY KEY AUTOINCREMENT, client TEXT NOT NULL, freelancer TEXT NOT NULL,
        status TEXT NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS escrows_client ON escrows(client);
      CREATE INDEX IF NOT EXISTS escrows_freelancer ON escrows(freelancer);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, escrow_id INTEGER NOT NULL, type TEXT NOT NULL,
        actor TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS events_escrow ON events(escrow_id, id);
      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT NOT NULL, actor TEXT NOT NULL, status INTEGER NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (key, actor));
    `);
  }

  /** Reserve the next id and insert atomically, so ids in the escrow JSON always match the row id. */
  create(build, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const next = (this.db.prepare("SELECT COALESCE(seq,0)+1 AS n FROM sqlite_sequence WHERE name='escrows'").get()?.n) ?? 1;
      const e = build(next);
      this.db.prepare('INSERT INTO escrows (id, client, freelancer, status, version, data, updated_at) VALUES (?,?,?,?,?,?,?)').run(next, e.client, e.freelancer, e.status, e.version, JSON.stringify(e), now);
      this.db.exec('COMMIT');
      return e;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  get(id) { const r = this.db.prepare('SELECT data FROM escrows WHERE id=?').get(id); return r ? JSON.parse(r.data) : null; }

  list({ party, status, limit = 50, before } = {}) {
    const rows = this.db.prepare(`SELECT data FROM escrows WHERE (? IS NULL OR client=? OR freelancer=?) AND (? IS NULL OR status=?) AND (? IS NULL OR id<?)
      ORDER BY id DESC LIMIT ?`).all(party ?? null, party ?? null, party ?? null, status ?? null, status ?? null, before ?? null, before ?? null, Math.min(limit, 100));
    return rows.map((r) => JSON.parse(r.data));
  }

  forParty(address) { return this.list({ party: address, limit: 100 }); }

  /** Optimistic concurrency: only writes if the stored version is still `expectedVersion`. */
  save(e, expectedVersion, event, now) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db.prepare('UPDATE escrows SET status=?, version=?, data=?, updated_at=? WHERE id=? AND version=?').run(e.status, e.version, JSON.stringify(e), now, e.id, expectedVersion);
      if (res.changes !== 1) { this.db.exec('ROLLBACK'); return false; }
      this.db.prepare('INSERT INTO events (escrow_id, type, actor, payload, at) VALUES (?,?,?,?,?)').run(e.id, event.type, event.actor, JSON.stringify(event.payload ?? {}), now);
      this.db.exec('COMMIT');
      return true;
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }

  addEvent(escrow_id, type, actor, payload, now) {
    this.db.prepare('INSERT INTO events (escrow_id, type, actor, payload, at) VALUES (?,?,?,?,?)').run(escrow_id, type, actor, JSON.stringify(payload ?? {}), now);
  }
  events(escrow_id) { return this.db.prepare('SELECT type, actor, payload, at FROM events WHERE escrow_id=? ORDER BY id').all(escrow_id).map((r) => ({ ...r, payload: JSON.parse(r.payload) })); }

  idem(key, actor) { const r = this.db.prepare('SELECT status, body FROM idempotency WHERE key=? AND actor=?').get(key, actor); return r ? { status: r.status, body: JSON.parse(r.body) } : null; }
  saveIdem(key, actor, status, body, now) { this.db.prepare('INSERT OR IGNORE INTO idempotency (key, actor, status, body, at) VALUES (?,?,?,?,?)').run(key, actor, status, JSON.stringify(body), now); }

  stats() {
    const by = Object.fromEntries(this.db.prepare('SELECT status, COUNT(*) n FROM escrows GROUP BY status').all().map((r) => [r.status, r.n]));
    return { escrows: Object.values(by).reduce((a, b) => a + b, 0), by_status: by };
  }
  close() { this.db.close(); }
}
