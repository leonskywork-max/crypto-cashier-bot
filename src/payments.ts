import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'grammy';
import type { InlineQueryResult } from 'grammy/types';
import { Bot, InlineKeyboard, InputFile } from 'grammy';
import * as cp from './cryptopay.js';
import * as db from './db.js';
import { getRubToUsdtRate } from './rates.js';

const SUPPORTED_ASSETS = new Set<string>(cp.SUPPORTED_ASSETS as readonly string[]);
const DEFAULT_EXPIRES_IN = 24 * 3600;  // 24 ч
const POLL_INTERVAL_MS = 30_000;
const POLL_INITIAL_DELAY_MS = 5_000;
const CASHIER_LOGO_PATH = process.env.CASHIER_LOGO_PATH ?? './brand/logo.jpg';
const LOGO_FILE_ID_KEY = 'cashier_logo_file_id';

function logoFile(): string | null {
  try {
    if (fs.statSync(CASHIER_LOGO_PATH).isFile()) return CASHIER_LOGO_PATH;
  } catch {/* not found */}
  return null;
}

interface InvoiceLike {
  invoice_id: number;
  amount: number;
  asset: string;
  description: string | null;
  bot_invoice_url: string;
  original_amount?: number | null;
  original_currency?: string | null;
  rate?: number | null;
}

const RUB_FMT = new Intl.NumberFormat('ru-RU');

function buildInvoiceCaption(inv: InvoiceLike): string {
  const lines: string[] = [];
  lines.push(`💼 <b>Счёт #${inv.invoice_id}</b> — ${fmtAmount(inv.amount)} ${escHtml(inv.asset)}`);
  if (inv.description) {
    lines.push('');
    lines.push(`Назначение: ${escHtml(inv.description)}`);
  }
  if (inv.original_amount && inv.original_currency === 'RUB' && inv.rate) {
    lines.push(`≈ ${RUB_FMT.format(inv.original_amount)} ₽ (курс ${inv.rate.toFixed(2)} ₽/USDT)`);
  }
  lines.push(`Срок: 24 часа`);
  lines.push('');
  lines.push(`<a href="${inv.bot_invoice_url}">➜ Открыть для оплаты</a>`);
  return lines.join('\n');
}

function buildInvoiceInlineResult(inv: db.InvoiceRow): InlineQueryResult {
  const caption = buildInvoiceCaption(inv);
  const reply_markup = {
    inline_keyboard: [[{ text: '💳 Оплатить', url: inv.bot_invoice_url }]],
  };
  const fileId = db.getKv(LOGO_FILE_ID_KEY);
  if (fileId) {
    return {
      type: 'photo',
      id: `inv-${inv.invoice_id}`,
      photo_file_id: fileId,
      caption,
      parse_mode: 'HTML',
      reply_markup,
    };
  }
  return {
    type: 'article',
    id: `inv-${inv.invoice_id}`,
    title: `Счёт #${inv.invoice_id} — ${fmtAmount(inv.amount)} ${inv.asset}`,
    description: inv.description ?? 'без описания',
    input_message_content: {
      message_text: caption,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    },
    reply_markup,
  };
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fmtDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtAmount(n: number): string {
  // Trim trailing zeros for clean display: 1500 → "1500", 1.5 → "1.5", 0.001 → "0.001"
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(8)));
}

interface ParsedPay {
  amount: number;
  asset: string;
  description: string;
  sourceCurrency?: 'RUB';
  sourceAmount?: number;
}

const RUB_ALIAS_RE = /^(руб|рубл[а-я]*|rub|₽)$/i;

function parsePayArgs(raw: string): ParsedPay | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      error:
        'Формат: /pay &lt;сумма&gt; [актив|руб] [назначение]\n' +
        'Примеры:\n' +
        '<code>/pay 1500 USDT за лендинг</code>\n' +
        '<code>/pay 30000 руб за лендинг</code> — конвертит в USDT по курсу дня',
    };
  }
  const tokens = trimmed.split(/\s+/);
  const amount = Number(tokens[0].replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: `Сумма "${escHtml(tokens[0])}" — не число. Пример: <code>/pay 30000 руб за лендинг</code>` };
  }
  let asset = 'USDT';
  let sourceCurrency: 'RUB' | undefined;
  let sourceAmount: number | undefined;
  let descTokens = tokens.slice(1);
  if (descTokens.length > 0) {
    const first = descTokens[0];
    const upper = first.toUpperCase();
    if (SUPPORTED_ASSETS.has(upper)) {
      asset = upper;
      descTokens = descTokens.slice(1);
    } else if (RUB_ALIAS_RE.test(first)) {
      sourceCurrency = 'RUB';
      sourceAmount = amount;
      // asset stays 'USDT' — actual amount is computed in handlePay after fetching rate
      descTokens = descTokens.slice(1);
    }
  }
  return {
    amount,
    asset,
    description: descTokens.join(' ').trim(),
    sourceCurrency,
    sourceAmount,
  };
}

export async function handlePay(ctx: Context, rawArgs: string): Promise<void> {
  const parsed = parsePayArgs(rawArgs);
  if ('error' in parsed) {
    await ctx.reply(parsed.error, { parse_mode: 'HTML' });
    return;
  }
  const { description, sourceCurrency, sourceAmount } = parsed;
  let amount = parsed.amount;
  let asset = parsed.asset;
  let rate: number | null = null;

  if (sourceCurrency === 'RUB' && sourceAmount !== undefined) {
    try {
      rate = await getRubToUsdtRate();
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 300);
      await ctx.reply(`❌ Не получил курс RUB/USDT: <code>${escHtml(msg)}</code>`, { parse_mode: 'HTML' });
      return;
    }
    amount = Math.round((sourceAmount / rate) * 100) / 100;  // 2 decimals
    asset = 'USDT';
    if (amount <= 0) {
      await ctx.reply(`❌ После конвертации сумма ≤ 0. Курс ${rate.toFixed(2)} ₽/USDT, исходно ${sourceAmount} ₽.`);
      return;
    }
  }

  let invoice;
  try {
    invoice = await cp.createInvoice({
      asset,
      amount,
      description: description || undefined,
      expires_in: DEFAULT_EXPIRES_IN,
    });
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    await ctx.reply(`❌ Crypto Pay отказал: <code>${escHtml(msg)}</code>`, { parse_mode: 'HTML' });
    return;
  }

  db.recordInvoice({
    invoice_id: invoice.invoice_id,
    asset,
    amount,
    description: description || null,
    status: invoice.status,
    bot_invoice_url: invoice.bot_invoice_url,
    original_amount: sourceAmount ?? null,
    original_currency: sourceCurrency ?? null,
    rate,
  });

  const caption = buildInvoiceCaption({
    invoice_id: invoice.invoice_id,
    amount,
    asset,
    description: description || null,
    bot_invoice_url: invoice.bot_invoice_url,
    original_amount: sourceAmount ?? null,
    original_currency: sourceCurrency ?? null,
    rate,
  });

  const kb = new InlineKeyboard()
    .url('💳 Оплатить', invoice.bot_invoice_url).row()
    .switchInlineChosen('📤 Отправить клиенту', {
      query: String(invoice.invoice_id),
      allow_user_chats: true,
      allow_group_chats: true,
      allow_channel_chats: false,
      allow_bot_chats: false,
    });
  const logo = logoFile();

  if (logo) {
    const sent = await ctx.replyWithPhoto(new InputFile(logo), {
      caption,
      parse_mode: 'HTML',
      reply_markup: kb,
    });
    const fid = sent.photo?.at(-1)?.file_id;
    if (fid) db.setKv(LOGO_FILE_ID_KEY, fid);
  } else {
    await ctx.reply(caption, {
      parse_mode: 'HTML',
      reply_markup: kb,
      link_preview_options: { is_disabled: true },
    });
    await ctx.reply(
      '<i>💡 Пришли мне фото — буду прикреплять его к каждой следующей карточке счёта.</i>',
      { parse_mode: 'HTML' }
    );
  }
}

export async function handleInvoices(ctx: Context, arg: string | undefined): Promise<void> {
  const n = arg ? Math.max(1, Math.min(20, Number(arg) || 10)) : 10;
  const rows = db.getRecentInvoices(n);
  if (rows.length === 0) {
    await ctx.reply('Счетов ещё не было. Создай первый: <code>/pay 1500 USDT</code>', { parse_mode: 'HTML' });
    return;
  }
  const lines: string[] = [`<b>Последние ${rows.length}:</b>`];
  for (const r of rows) {
    const emoji = r.status === 'paid' ? '✅' : r.status === 'expired' ? '⌛️' : '⏳';
    const desc = r.description ? ` — ${escHtml(r.description).slice(0, 60)}` : '';
    lines.push('');
    lines.push(`${emoji} <b>#${r.invoice_id}</b> ${fmtAmount(r.amount)} ${escHtml(r.asset)} • ${fmtDateTime(r.created_at)}${desc}`);
    if (r.status === 'active') {
      lines.push(`   <a href="${r.bot_invoice_url}">оплатить</a>`);
    } else if (r.status === 'paid' && r.paid_at) {
      lines.push(`   оплачен ${fmtDateTime(r.paid_at)}`);
    }
  }
  await ctx.reply(lines.join('\n'), {
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
  });
}

export async function handleIncome(ctx: Context): Promise<void> {
  const month = db.getIncomeStats('month');
  const all = db.getIncomeStats('all');
  const active = db.getActiveInvoicesCount();

  const lines: string[] = ['<b>Доход</b>', ''];
  lines.push('<b>В этом месяце:</b>');
  if (month.length === 0) {
    lines.push('  пусто');
  } else {
    for (const r of month) {
      lines.push(`  ${fmtAmount(r.total)} ${escHtml(r.asset)} (${r.count} шт.)`);
    }
  }
  lines.push('');
  lines.push('<b>Всего:</b>');
  if (all.length === 0) {
    lines.push('  пусто');
  } else {
    for (const r of all) {
      lines.push(`  ${fmtAmount(r.total)} ${escHtml(r.asset)} (${r.count} шт.)`);
    }
  }
  lines.push('');
  lines.push(`Активных счетов: ${active}`);

  try {
    const balance = await cp.getBalance();
    const nonZero = balance.filter((b) => Number(b.available) > 0 || Number(b.onhold) > 0);
    if (nonZero.length > 0) {
      lines.push('');
      lines.push('<b>Crypto Pay баланс:</b>');
      for (const b of nonZero) {
        const held = Number(b.onhold) > 0 ? ` (+${b.onhold} held)` : '';
        lines.push(`  ${b.available} ${escHtml(b.currency_code)}${held}`);
      }
    }
  } catch (e: any) {
    console.warn('[payments] getBalance failed:', e?.message ?? e);
  }

  await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
}

export function startInvoicePoller(bot: Bot<Context>, ownerChatId: number): void {
  let inFlight = false;

  const tick = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      const ids = db.getActiveInvoiceIds();
      if (ids.length === 0) return;
      const res = await cp.getInvoices({ invoice_ids: ids });
      for (const inv of res.items) {
        if (inv.status === 'paid') {
          const paidAtMs = inv.paid_at ? Date.parse(inv.paid_at) : Date.now();
          const local = db.getInvoice(inv.invoice_id);
          if (local && local.status === 'active') {
            db.markInvoicePaid(inv.invoice_id, paidAtMs);
          }
          // Atomic claim: only one notification per invoice
          if (!db.tryClaimNotify(inv.invoice_id)) continue;
          const fresh = db.getInvoice(inv.invoice_id) ?? local;
          const lines: string[] = [];
          lines.push(`✅ <b>Оплачено</b>: ${fmtAmount(fresh?.amount ?? Number(inv.amount))} ${escHtml(fresh?.asset ?? inv.asset ?? '')}`);
          if (fresh?.description) lines.push(`Назначение: ${escHtml(fresh.description)}`);
          lines.push(`Время: ${fmtDateTime(paidAtMs)}`);
          lines.push(`Счёт <code>#${inv.invoice_id}</code>`);
          try {
            await bot.api.sendMessage(ownerChatId, lines.join('\n'), { parse_mode: 'HTML' });
          } catch (e: any) {
            console.warn('[payments-poller] sendMessage failed:', e?.message ?? e);
          }
        } else if (inv.status === 'expired') {
          db.markInvoiceExpired(inv.invoice_id);
        }
      }
    } catch (e: any) {
      console.warn('[payments-poller]', e?.message ?? e);
    } finally {
      inFlight = false;
    }
  };

  setTimeout(() => { void tick(); }, POLL_INITIAL_DELAY_MS);
  setInterval(() => { void tick(); }, POLL_INTERVAL_MS);
  console.log(`[payments] poller started (every ${POLL_INTERVAL_MS / 1000}s, owner=${ownerChatId})`);
}

// Standalone cashier bot — separate Telegram bot for branded payment workflows.
// Only the owner can use it. Handles only /pay /invoices /income (and /start /help).
export function setupCashierBot(token: string, ownerId: number): void {
  const cashier = new Bot(token);

  cashier.use(async (ctx, next) => {
    if (ctx.from?.id !== ownerId) {
      console.log(`[cashier] ignore non-owner ${ctx.from?.id} (${ctx.from?.username})`);
      return;
    }
    await next();
  });

  cashier.command('start', async (ctx) => {
    await ctx.reply(
      'Бот-кассир. Только владелец может выставлять счета.\n\n' +
      '<b>/pay 1500 USDT за лендинг</b> — счёт в USDT\n' +
      '<b>/pay 30000 руб за лендинг</b> — счёт в рублях, конвертит в USDT по курсу дня\n' +
      '<b>/invoices</b> — последние счета\n' +
      '<b>/income</b> — доход и баланс\n' +
      '<b>/logo</b> — показать текущий лого\n\n' +
      '<i>Пришли фото — будет логотипом на каждой карточке.</i>',
      { parse_mode: 'HTML' }
    );
  });

  cashier.command('help', async (ctx) => {
    await ctx.reply(
      '/pay &lt;сумма&gt; [актив|руб] [назначение] — счёт. Дефолт USDT, срок 24ч.\n' +
      '   Активы: USDT, TON, BTC, ETH, LTC, BNB, TRX, USDC, SOL, DOGE.\n' +
      '   <code>руб</code> (или RUB, ₽) — счёт в рублях, конвертит в USDT по курсу CryptoBot.\n' +
      '/invoices [N] — последние N счетов (default 10, max 20)\n' +
      '/income — доход за месяц/всего + баланс Crypto Pay\n' +
      '/logo — показать текущий лого\n\n' +
      'Любое фото без команды → сохраняется как лого карточек.',
      { parse_mode: 'HTML' }
    );
  });

  cashier.command('logo', async (ctx) => {
    const logo = logoFile();
    if (!logo) {
      await ctx.reply('Логотип не задан. Пришли фото — сохраню и буду подставлять в карточки.');
      return;
    }
    const stat = fs.statSync(logo);
    const sizeKb = Math.round(stat.size / 1024);
    await ctx.replyWithPhoto(new InputFile(logo), {
      caption: `Текущий логотип • ${sizeKb} KB\nПришли новое фото — перезапишу.`,
    });
  });

  // Any photo sent without a command → save as cashier logo.
  cashier.on('message:photo', async (ctx) => {
    const photos = ctx.message.photo;
    if (!photos || photos.length === 0) return;
    const largest = photos[photos.length - 1];
    try {
      const file = await ctx.api.getFile(largest.file_id);
      if (!file.file_path) {
        await ctx.reply('❌ Telegram не дал file_path');
        return;
      }
      const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
      const res = await fetch(url);
      if (!res.ok) {
        await ctx.reply(`❌ скачать не вышло: HTTP ${res.status}`);
        return;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      fs.mkdirSync(path.dirname(CASHIER_LOGO_PATH), { recursive: true });
      fs.writeFileSync(CASHIER_LOGO_PATH, buf);
      db.deleteKv(LOGO_FILE_ID_KEY);
      const sizeKb = Math.round(buf.length / 1024);
      await ctx.reply(
        `✅ логотип сохранён (${sizeKb} KB, ${largest.width}×${largest.height})\n` +
        `Следующий /pay пойдёт с этой фоткой.`
      );
    } catch (e: any) {
      console.warn('[cashier] photo save failed:', e?.message ?? e);
      await ctx.reply(`❌ ошибка сохранения: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  });

  cashier.command('pay', async (ctx) => {
    const text = ctx.message?.text ?? '';
    const firstSpace = text.indexOf(' ');
    const args = firstSpace > 0 ? text.slice(firstSpace + 1) : '';
    await handlePay(ctx, args);
  });

  cashier.command('invoices', async (ctx) => {
    const text = ctx.message?.text ?? '';
    const arg = text.split(/\s+/)[1];
    await handleInvoices(ctx, arg);
  });

  cashier.command('income', async (ctx) => {
    await handleIncome(ctx);
  });

  cashier.on('inline_query', async (ctx) => {
    // Defensive auth: cashier.use middleware already drops non-owner updates,
    // but explicit empty-answer is faster than waiting for Telegram timeout.
    if (ctx.from?.id !== ownerId) {
      try { await ctx.answerInlineQuery([], { cache_time: 1 }); } catch {/* ignore */}
      return;
    }
    const raw = ctx.inlineQuery.query.trim();
    let invoices: db.InvoiceRow[];
    if (raw === '') {
      invoices = db.getActiveInvoices(5);
    } else {
      const id = Number(raw);
      if (!Number.isFinite(id) || id <= 0) {
        invoices = [];
      } else {
        const inv = db.getInvoice(id);
        invoices = inv && inv.status === 'active' ? [inv] : [];
      }
    }
    try {
      const results = invoices.map(buildInvoiceInlineResult);
      await ctx.answerInlineQuery(results, { cache_time: 0, is_personal: true });
    } catch (e: any) {
      console.warn('[cashier-inline]', e?.message ?? e);
      try { await ctx.answerInlineQuery([], { cache_time: 1 }); } catch {/* ignore */}
    }
  });

  cashier.catch((err) => {
    console.error('[cashier error]', err);
  });

  const setupIdentity = async (): Promise<void> => {
    const swallow = async (fn: () => Promise<unknown>): Promise<void> => {
      try { await fn(); } catch (e: any) {
        if (!/not modified/i.test(String(e?.description ?? e?.message ?? e))) {
          console.warn('[cashier setup]', String(e?.description ?? e?.message ?? e));
        }
      }
    };
    await swallow(() => cashier.api.setMyCommands([
      { command: 'pay',      description: 'выставить счёт (USDT по умолчанию)' },
      { command: 'invoices', description: 'последние счета и их статус' },
      { command: 'income',   description: 'доход за месяц / всего + баланс' },
      { command: 'logo',     description: 'показать текущий логотип' },
      { command: 'help',     description: 'короткая справка' },
    ]));
    const desiredName = process.env.CASHIER_BOT_NAME;
    if (desiredName) {
      await swallow(() => cashier.api.setMyName(desiredName));
    }
    await swallow(() => cashier.api.setMyShortDescription(
      'Кассир. Приём оплат в крипте.'
    ));
    await swallow(() => cashier.api.setMyDescription(
      'Принимаю оплаты в USDT, TON, BTC и других криптовалютах через CryptoBot.\n\n' +
      'Команды доступны только владельцу.'
    ));
  };

  cashier.start({
    drop_pending_updates: true,
    onStart: async (me) => {
      console.log(`[cashier] running as @${me.username}`);
      await setupIdentity();
      console.log('[cashier] identity (commands + description) synced');
      startInvoicePoller(cashier, ownerId);
    },
  });
}
