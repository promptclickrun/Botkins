import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const shopHost = s => typeof s === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(s);
export const money = n => Number.isSafeInteger(n) && n > 0 && n <= 1_000_000_000;
export function periodStart(period, now) {
  const t = new Date(now);
  if (period === 'total') return 0;
  if (period === 'month') return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1);
  if (period !== 'week') throw new Error('Choose a spending period.');
  return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - (t.getUTCDay() + 6) % 7);
}

// The checkout key, not an idempotency key supplied by a model, owns the attempt.
// The provider still decides eligibility. Open attempts count across UTC resets.
export class ShopLedger {
  constructor(dir, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(join(dir, 'shop-orders.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, checkout TEXT NOT NULL UNIQUE, shop TEXT NOT NULL, currency TEXT NOT NULL,
        amount INTEGER NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, orderId TEXT, permission TEXT,
        owner TEXT NOT NULL, tries INTEGER DEFAULT 0, due INTEGER, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS shop_balance ON orders(shop,currency,at);
      CREATE TABLE IF NOT EXISTS grants (shop TEXT PRIMARY KEY, data TEXT NOT NULL);`);
  }
  close() { this.db.close(); }
  saveGrant(p) {
    this.db.prepare('INSERT OR REPLACE INTO grants VALUES (?,?)').run(p.shop, JSON.stringify(p));
  }
  grants() { return this.db.prepare('SELECT data FROM grants').all().map(x => JSON.parse(x.data)); }
  forget(shop) { this.db.prepare('DELETE FROM grants WHERE shop=?').run(shop); }
  clearGrants() { this.db.exec('DELETE FROM grants'); }
  balance(p) {
    const start = periodStart(p.period, this.now());
    const {used,pending} = this.db.prepare(`SELECT
      coalesce(sum(CASE WHEN status IN ('ordered','refunded','partially_refunded') AND at>=? THEN amount ELSE 0 END),0) AS used,
      coalesce(sum(CASE WHEN status IN ('pending','uncertain') THEN amount ELSE 0 END),0) AS pending
      FROM orders WHERE shop=? AND currency=? AND permission=?`).get(start,p.shop,p.currency,p.id);
    const {id,shop,currency,limit,perOrder,period,active} = p;
    return {id,shop,currency,limit,perOrder,period,active,used,pending,
      remaining: active ? Math.max(0, Math.min(limit-used-pending, (p.available ?? limit)-pending)) : 0};
  }
  reserve(row, permission) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!money(row.amount)) throw new Error('Review the total.');
      if (permission) {
        const p = this.grants().find(g => g.id === permission && g.active && g.shop === row.shop && g.currency === row.currency);
        if (!p || row.amount > p.perOrder || row.amount > this.balance(p).remaining) throw new Error('This purchase needs individual review.');
      }
      const now = this.now(), id = randomUUID();
      const result = this.db.prepare(`INSERT OR IGNORE INTO orders(id,checkout,shop,currency,amount,at,status,permission,owner,due,updated)
        VALUES (?,?,?,?,?,?,'pending',?,?,?,?)`).run(id,row.checkout,row.shop,row.currency,row.amount,now,permission ?? null,row.owner,now+600000,now);
      if (!result.changes) throw new Error('Already attempted. Check the existing order in Wallet.');
      this.db.exec('COMMIT'); return id;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  abandonBeforeDispatch(id) {
    this.db.prepare("DELETE FROM orders WHERE id=? AND status='pending' AND tries=0").run(id);
  }
  finish(id, status, orderId) {
    if (!['ordered','uncertain','declined','canceled','refunded','partially_refunded'].includes(status)) throw new Error('Unknown purchase outcome.');
    const row = this.get(id);
    if (!row || ['declined','canceled','refunded'].includes(row.status) || (row.orderId && (!orderId || orderId !== row.orderId))) return;
    if (status === 'ordered' && !orderId) throw new Error('Missing order confirmation.');
    const due = status === 'uncertain' ? row.due : null;
    this.db.prepare('UPDATE orders SET status=?,orderId=?,updated=?,due=? WHERE id=?').run(status,orderId ?? null,this.now(),due,id);
  }
  checked(id) {
    this.db.prepare(`UPDATE orders SET tries=tries+1, status='uncertain', due=CASE WHEN tries=0 AND at+1800000>? THEN at+1800000 END
      WHERE id=? AND status IN ('pending','uncertain')`).run(this.now(),id);
  }
  get(id) { return this.db.prepare('SELECT * FROM orders WHERE id=?').get(id); }
  due() { return this.db.prepare('SELECT * FROM orders WHERE due IS NOT NULL AND due<=? ORDER BY due LIMIT 10').all(this.now()); }
  list() { return this.db.prepare('SELECT id,shop,currency,amount,status,orderId,at FROM orders ORDER BY at DESC,rowid DESC LIMIT 100').all().map(({orderId,...r})=>orderId?{...r,orderId}:r); }
}
