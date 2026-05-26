// Thin client for CryptoBot's Crypto Pay API.
// Docs: https://help.send.tg/en/articles/10279948-crypto-pay-api
// Auth: header `Crypto-Pay-API-Token`, value from process.env.CRYPTOPAY_API_TOKEN.

const API_BASE = 'https://pay.crypt.bot/api';

export const SUPPORTED_ASSETS = [
  'USDT', 'TON', 'BTC', 'ETH', 'LTC', 'BNB', 'TRX', 'USDC', 'SOL', 'DOGE',
] as const;
export type Asset = (typeof SUPPORTED_ASSETS)[number];

export interface Invoice {
  invoice_id: number;
  hash: string;
  status: 'active' | 'paid' | 'expired';
  asset?: string;
  amount: string;
  description?: string;
  bot_invoice_url: string;
  mini_app_invoice_url?: string;
  web_app_invoice_url?: string;
  paid_at?: string;
  paid_amount?: string;
  paid_asset?: string;
  paid_anonymously?: boolean;
  expiration_date?: string;
  created_at: string;
  comment?: string;
  payload?: string;
}

export interface BalanceItem {
  currency_code: string;
  available: string;
  onhold: string;
}

export interface AppMe {
  app_id: number;
  name: string;
  payment_processing_bot_username: string;
}

interface ApiResponse<T> {
  ok: boolean;
  result?: T;
  error?: { code: number; name: string };
}

function getToken(): string {
  const t = process.env.CRYPTOPAY_API_TOKEN;
  if (!t) throw new Error('CRYPTOPAY_API_TOKEN is not set in env');
  return t;
}

async function call<T>(path: string, params?: Record<string, unknown>): Promise<T> {
  const init: RequestInit = {
    method: params ? 'POST' : 'GET',
    headers: {
      'Crypto-Pay-API-Token': getToken(),
      'Content-Type': 'application/json',
    },
  };
  if (params) init.body = JSON.stringify(params);
  const res = await fetch(`${API_BASE}/${path}`, init);
  const json = (await res.json()) as ApiResponse<T>;
  if (!json.ok || json.result === undefined) {
    const err = json.error ? `${json.error.code} ${json.error.name}` : `http ${res.status}`;
    throw new Error(`crypto-pay ${path}: ${err}`);
  }
  return json.result;
}

export interface CreateInvoiceParams {
  asset: string;
  amount: number | string;
  description?: string;
  expires_in?: number;     // seconds, 1..2678400
  payload?: string;        // up to 4KB
  hidden_message?: string;
}

export function createInvoice(p: CreateInvoiceParams): Promise<Invoice> {
  return call<Invoice>('createInvoice', { ...p, amount: String(p.amount) });
}

export function getInvoices(params: {
  invoice_ids?: number[];
  status?: 'active' | 'paid';
  count?: number;
  offset?: number;
}): Promise<{ items: Invoice[] }> {
  const q: Record<string, unknown> = {};
  if (params.invoice_ids?.length) q.invoice_ids = params.invoice_ids.join(',');
  if (params.status) q.status = params.status;
  if (params.count) q.count = params.count;
  if (params.offset) q.offset = params.offset;
  return call<{ items: Invoice[] }>('getInvoices', q);
}

export function getBalance(): Promise<BalanceItem[]> {
  return call<BalanceItem[]>('getBalance');
}

export function getMe(): Promise<AppMe> {
  return call<AppMe>('getMe');
}

export interface ExchangeRate {
  is_valid: boolean;
  is_crypto: boolean;
  is_fiat: boolean;
  source: string;
  target: string;
  rate: string;
}

export function getExchangeRates(): Promise<ExchangeRate[]> {
  return call<ExchangeRate[]>('getExchangeRates');
}
