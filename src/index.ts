import 'dotenv/config';
import { initDb } from './db.js';
import { setupCashierBot } from './payments.js';

const token = process.env.CASHIER_BOT_TOKEN;
const ownerId = Number(process.env.OWNER_TELEGRAM_USER_ID);

if (!token) {
  console.error('CASHIER_BOT_TOKEN is not set. Copy .env.example to .env and fill in the values.');
  process.exit(1);
}
if (!ownerId || Number.isNaN(ownerId)) {
  console.error('OWNER_TELEGRAM_USER_ID is not set or invalid. Get yours from @userinfobot.');
  process.exit(1);
}
if (!process.env.CRYPTOPAY_API_TOKEN) {
  console.error('CRYPTOPAY_API_TOKEN is not set. Create one in @CryptoBot → Crypto Pay → your app.');
  process.exit(1);
}

initDb();
setupCashierBot(token, ownerId);
