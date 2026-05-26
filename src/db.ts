import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const DB_PATH = process.env.DB_PATH ?? './data/cashier.db';

let db: Database.Database;

export function initDb(): void {
  const dir = path.dirname(DB_PATH);
  if (dir && dir !== '.' && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoices (
      invoice_id      INTEGER PRIMARY KEY,
      asset           TEXT    NOT NULL,
      amount          REAL    NOT NULL,
      description     TEXT,
      status          TEXT    NOT NULL,
      bot_invoice_url TEXT    NOT NULL,
      created_at      INTEGER NOT NULL,
      paid_at         INTEGER,
      notified        INTEGER NOT NULL DEFAULT 0,
      original_amount   REAL,
      original_currency TEXT,
      rate              REAL
    );
    CREATE INDEX IF NOT EXISTS idx_invoices_status     ON invoices(status);
    CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON invoices(created_at);
    CREATE INDEX IF NOT EXISTS idx_invoices_paid_at    ON invoices(paid_at);

    CREATE TABLE IF NOT EXISTS kv (
      key        TEXT PRIMARY KEY,
      value      TEXT    NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

// ---- Invoices -----------------------------------------------------------

export interface InvoiceRow {
  invoice_id: number;
  asset: string;
  amount: number;
  description: string | null;
  status: string;            // active | paid | expired
  bot_invoice_url: string;
  created_at: number;        // unix ms
  paid_at: number | null;
  notified: number;          // 0 | 1
  original_amount: number | null;     // for fiat-input invoices (e.g., RUB)
  original_currency: string | null;   // 'RUB' if owner entered in rubles
  rate: number | null;                // rate at creation: original_currency per 1 asset
}

export function recordInvoice(args: {
  invoice_id: number;
  asset: string;
  amount: number;
  description: string | null;
  status: string;
  bot_invoice_url: string;
  original_amount?: number | null;
  original_currency?: string | null;
  rate?: number | null;
}): void {
  db.prepare(
    `INSERT INTO invoices (
       invoice_id, asset, amount, description, status, bot_invoice_url, created_at,
       original_amount, original_currency, rate
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(invoice_id) DO NOTHING`
  ).run(
    args.invoice_id,
    args.asset,
    args.amount,
    args.description,
    args.status,
    args.bot_invoice_url,
    Date.now(),
    args.original_amount ?? null,
    args.original_currency ?? null,
    args.rate ?? null
  );
}

export function getInvoice(invoiceId: number): InvoiceRow | null {
  const row = db.prepare(`SELECT * FROM invoices WHERE invoice_id = ?`).get(invoiceId) as InvoiceRow | undefined;
  return row ?? null;
}

export function getActiveInvoiceIds(): number[] {
  const rows = db.prepare(`SELECT invoice_id FROM invoices WHERE status = 'active'`).all() as { invoice_id: number }[];
  return rows.map((r) => r.invoice_id);
}

export function getActiveInvoices(limit: number): InvoiceRow[] {
  const safe = Math.max(1, Math.min(50, Math.floor(limit)));
  return db
    .prepare(`SELECT * FROM invoices WHERE status = 'active' ORDER BY created_at DESC LIMIT ?`)
    .all(safe) as InvoiceRow[];
}

export function getActiveInvoicesCount(): number {
  return (db.prepare(`SELECT COUNT(*) AS c FROM invoices WHERE status = 'active'`).get() as { c: number }).c;
}

export function markInvoicePaid(invoiceId: number, paidAtMs: number): void {
  db.prepare(`UPDATE invoices SET status = 'paid', paid_at = ? WHERE invoice_id = ?`).run(paidAtMs, invoiceId);
}

export function markInvoiceExpired(invoiceId: number): void {
  db.prepare(`UPDATE invoices SET status = 'expired' WHERE invoice_id = ?`).run(invoiceId);
}

export function tryClaimNotify(invoiceId: number): boolean {
  // Atomic: only one caller per invoice gets `true`. Prevents double-notify on
  // overlapping poll ticks.
  const res = db.prepare(`UPDATE invoices SET notified = 1 WHERE invoice_id = ? AND notified = 0`).run(invoiceId);
  return res.changes > 0;
}

export function getRecentInvoices(limit: number = 10): InvoiceRow[] {
  const safe = Math.max(1, Math.min(50, Math.floor(limit)));
  return db
    .prepare(`SELECT * FROM invoices ORDER BY created_at DESC LIMIT ?`)
    .all(safe) as InvoiceRow[];
}

export interface IncomeRow { asset: string; total: number; count: number; }

export function getIncomeStats(period: 'month' | 'all'): IncomeRow[] {
  if (period === 'all') {
    return db.prepare(
      `SELECT asset, SUM(amount) AS total, COUNT(*) AS count
       FROM invoices WHERE status = 'paid'
       GROUP BY asset ORDER BY total DESC`
    ).all() as IncomeRow[];
  }
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  return db.prepare(
    `SELECT asset, SUM(amount) AS total, COUNT(*) AS count
     FROM invoices WHERE status = 'paid' AND paid_at >= ?
     GROUP BY asset ORDER BY total DESC`
  ).all(monthStart) as IncomeRow[];
}

// ---- KV (file_id cache, rate cache, etc) --------------------------------

export function getKv(key: string): string | null {
  const row = db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setKv(key: string, value: string): void {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, Date.now());
}

export function deleteKv(key: string): void {
  db.prepare(`DELETE FROM kv WHERE key = ?`).run(key);
}

export function findLatestKv(keyPrefix: string): string | null {
  const row = db.prepare(
    `SELECT value FROM kv WHERE key LIKE ? ORDER BY updated_at DESC LIMIT 1`
  ).get(`${keyPrefix}%`) as { value: string } | undefined;
  return row?.value ?? null;
}
