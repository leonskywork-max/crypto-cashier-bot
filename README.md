# crypto-cashier-bot

Telegram-бот для приёма крипто-оплат через [CryptoBot Pay API](https://help.send.tg/en/articles/10279948-crypto-pay-api). Брендированные карточки счетов, кнопка share-to-client в один тап, автоконвертация RUB → USDT по курсу дня.

A Telegram bot that accepts crypto payments via CryptoBot Pay API. Branded invoice cards, one-tap share-to-client, daily-rate RUB→USDT auto-conversion. Bot strings are localized in Russian by default — see [Localization](#localization).

## Features

- **`/pay <сумма> [asset] [описание]`** — создаёт инвойс в USDT, TON, BTC, ETH, LTC, BNB, TRX, USDC, SOL или DOGE. Срок — 24 часа.
- **`/pay 30000 руб ...`** — счёт в рублях, бот конвертирует в USDT по курсу CryptoBot (кеш на сутки). В карточке показаны обе суммы:
  ```
  💼 Счёт #X — 421.69 USDT
  ≈ 30 000 ₽ (курс 71.14 ₽/USDT)
  ```
- **Брендированная фото-карточка** — присылаешь боту любое фото, оно становится логотипом каждого счёта. Заменяется при загрузке нового.
- **«📤 Отправить клиенту»** — кнопка под карточкой открывает системный chat-picker Telegram. Выбираешь чат → бот через inline mode постит туда фото-карточку с кнопкой оплаты. Без forward-стрелки, в один тап.
- **Авто-уведомления об оплате** — поллер каждые 30 секунд проверяет статус активных счетов и шлёт владельцу `✅ Оплачено: X USDT`. Атомарный claim защищает от двойных уведомлений.
- **`/invoices [N]`** — последние счета со статусом (✅ оплачен / ⌛ истёк / ⏳ ждём).
- **`/income`** — доход за месяц / всего + live баланс Crypto Pay.
- **Однопользовательский гейт** — бот принимает команды только от владельца (по `OWNER_TELEGRAM_USER_ID`), всё остальное молча игнорит.

## Stack

- Node.js 20+, TypeScript 5.6
- [grammy](https://grammy.dev/) — Telegram bot framework
- [better-sqlite3](https://github.com/WiseLibs/better-sqlite3) — single-file embedded DB
- [CryptoBot Pay API](https://help.send.tg/en/articles/10279948-crypto-pay-api) — provider крипто-инвойсов

## Setup

### 1. Создать Telegram-бот

1. Напиши [@BotFather](https://t.me/BotFather) → `/newbot` → следуй инструкциям.
2. Сохрани токен — он пойдёт в `CASHIER_BOT_TOKEN`.
3. **Включи Inline Mode** (нужно для кнопки «Отправить клиенту»):
   - `/mybots` → выбери своего бота → **Bot Settings → Inline Mode → Turn on**.
   - **Edit inline placeholder** → введи любой текст, например: `id счёта или пусто = последние 5`.

### 2. Создать Crypto Pay app

1. Напиши [@CryptoBot](https://t.me/CryptoBot) → **Crypto Pay** → **Create App**.
2. Получи API-токен → он пойдёт в `CRYPTOPAY_API_TOKEN`.

### 3. Узнать свой user_id

Напиши [@userinfobot](https://t.me/userinfobot) — он пришлёт твой numeric id. Это `OWNER_TELEGRAM_USER_ID`.

### 4. Развернуть

```bash
git clone https://github.com/leonskywork-max/crypto-cashier-bot.git
cd crypto-cashier-bot
cp .env.example .env
# Заполни 3 обязательных переменных в .env
npm install
npm run build
npm start
```

### 5. Запустить как systemd-сервис (опционально)

```bash
# Поправь пути и user в cashier.service.example, затем:
sudo cp cashier.service.example /etc/systemd/system/crypto-cashier-bot.service
sudo systemctl daemon-reload
sudo systemctl enable crypto-cashier-bot
sudo systemctl start crypto-cashier-bot
sudo journalctl -u crypto-cashier-bot -f
```

## Configuration

| Env var | Required | Default | Description |
|---|---|---|---|
| `CASHIER_BOT_TOKEN` | yes | — | Токен Telegram-бота от @BotFather |
| `OWNER_TELEGRAM_USER_ID` | yes | — | Numeric Telegram user_id владельца (только этот id может использовать команды) |
| `CRYPTOPAY_API_TOKEN` | yes | — | Crypto Pay API-токен от @CryptoBot |
| `CASHIER_BOT_NAME` | no | (не меняет) | Имя бота, выставляется через `setMyName` при старте |
| `CASHIER_LOGO_PATH` | no | `./brand/logo.jpg` | Путь к файлу логотипа (jpg/png) |
| `DB_PATH` | no | `./data/cashier.db` | Файл SQLite базы |

## Commands

- `/pay <amount> [asset|руб] [описание]` — создать счёт
- `/invoices [N]` — последние N счетов (default 10, max 20)
- `/income` — доход за месяц / всего + баланс Crypto Pay
- `/logo` — показать текущий логотип
- `/help` — справка
- **Любое фото** без команды → сохраняется как логотип

## Architecture notes

- **Polling vs webhook.** Бот через long polling Telegram и через polling каждые 30s проверяет CryptoBot. Webhook не используем — для standalone-деплоя на VPS без публичного TLS это проще и без потерь (eventual consistency 30s).
- **file_id-кеш логотипа.** После первой отправки фото через Telegram, его `file_id` кешируется в SQLite (`kv.cashier_logo_file_id`). Inline-mode результаты используют `InlineQueryResultCachedPhoto` с этим file_id — без повторной загрузки. При смене логотипа кеш инвалидируется.
- **Атомарный notify-claim.** При переходе invoice `active → paid` поллер делает `UPDATE invoices SET notified = 1 WHERE invoice_id = ? AND notified = 0`. Только тот поток, у которого `changes > 0`, шлёт уведомление — защита от двойных алертов на перекрывающихся тиках.
- **RUB cache.** Курс USDT/RUB кешируется в KV под ключом `rate_USDT_RUB_YYYY-MM-DD` (UTC) — один upstream-запрос в сутки. При фейле API — fallback на устаревший кеш (любая ближайшая дата).

## Localization

Все пользовательские строки в `src/payments.ts` написаны по-русски (проект делался для русскоязычного фрилансера). Если нужен английский — найди и замени их через grep по `src/`. Структурно ничего больше менять не надо.

## License

MIT — see [LICENSE](LICENSE).
