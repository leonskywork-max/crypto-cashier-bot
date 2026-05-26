// Exchange rate fetching with daily KV cache.
// Source: CryptoBot's getExchangeRates (same provider as our invoices →
// rate is consistent with what client sees at payment time).

import * as cp from './cryptopay.js';
import * as db from './db.js';

const KEY_PREFIX = 'rate_USDT_RUB_';

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);  // YYYY-MM-DD
}

function rateKey(date: string): string {
  return `${KEY_PREFIX}${date}`;
}

// Returns RUB per 1 USDT (e.g., 71.14 means 1 USDT = 71.14 RUB).
// Cached per UTC date — one upstream call per day.
// On upstream failure, falls back to most recent cached rate (any day).
export async function getRubToUsdtRate(): Promise<number> {
  const today = todayUtc();
  const cached = db.getKv(rateKey(today));
  if (cached) {
    const n = Number(cached);
    if (Number.isFinite(n) && n > 0) return n;
  }
  try {
    const rates = await cp.getExchangeRates();
    const pair = rates.find(
      (r) => r.is_valid && r.source === 'USDT' && r.target === 'RUB'
    );
    if (!pair) throw new Error('USDT/RUB pair missing in getExchangeRates response');
    const n = Number(pair.rate);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`invalid rate value: ${pair.rate}`);
    db.setKv(rateKey(today), String(n));
    return n;
  } catch (e: any) {
    const stale = db.findLatestKv(KEY_PREFIX);
    if (stale) {
      const n = Number(stale);
      if (Number.isFinite(n) && n > 0) {
        console.warn(`[rates] fresh fetch failed (${e?.message ?? e}), using stale cache: ${n}`);
        return n;
      }
    }
    throw new Error(`Не получил курс USDT/RUB и нет старого кеша: ${e?.message ?? e}`);
  }
}
