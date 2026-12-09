-- Landing Studio Pro — Optional Cloudflare D1 Order & Telegram Notification Schema
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL UNIQUE,
  project_name TEXT NOT NULL,
  business_name TEXT NOT NULL,
  product_name TEXT NOT NULL,
  customer_name TEXT,
  customer_phone TEXT NOT NULL,
  customer_email TEXT,
  customer_address TEXT,
  variation_option TEXT,
  size_option TEXT,
  color_option TEXT,
  quantity INTEGER NOT NULL DEFAULT 1,
  unit_price_bdt INTEGER NOT NULL DEFAULT 0,
  subtotal_bdt INTEGER NOT NULL DEFAULT 0,
  discount_bdt INTEGER NOT NULL DEFAULT 0,
  discount_saved_bdt INTEGER NOT NULL DEFAULT 0,
  delivery_zone TEXT,
  delivery_fee_bdt INTEGER NOT NULL DEFAULT 0,
  total_bdt INTEGER NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL DEFAULT 'COD',
  transaction_id TEXT,
  customer_message TEXT,
  custom_field TEXT,
  raw_payload TEXT NOT NULL,
  telegram_status TEXT NOT NULL DEFAULT 'pending',
  telegram_attempts INTEGER NOT NULL DEFAULT 0,
  telegram_error TEXT,
  next_retry_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_tg_retry ON orders(telegram_status, next_retry_at);