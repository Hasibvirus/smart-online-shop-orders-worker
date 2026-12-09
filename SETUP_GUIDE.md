# Quick Setup Guide (English & বাংলা)

## English
- Required secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
- Database (`schema.sql` / Cloudflare D1) is **optional** and NOT needed for `telegram_only` mode.
- Endpoints: `GET /health`, `GET /status`, `POST /test-telegram`, `POST /orders`.

## বাংলা
- প্রয়োজনীয় সিক্রেট: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`।
- `telegram_only` মোডে কোনো D1 ডাটাবেস বা SQL সেটআপ প্রয়োজন নেই।
- Cloudflare-এ সিক্রেট সেভ করে `https://...workers.dev` URL অ্যাপে দিন এবং **Test Telegram Notification** চাপুন।