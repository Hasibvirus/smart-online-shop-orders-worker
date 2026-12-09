/**
 * Landing Studio Pro — Cloudflare Worker Telegram Order Backend
 * Project: Smart Online Shop
 * Default Mode: telegram_only
 *
 * MODES:
 * - telegram_only (Recommended Basic Setup):
 *     No D1 database, no DB binding, and no SQL schema required.
 *     Validates order payloads and forwards directly to Telegram.
 * - telegram_with_d1 (Optional Order Storage):
 *     Saves incoming orders into Cloudflare D1 (ORDERS_DB) first,
 *     tracks telegram_status, and supports manual/cron retries.
 *
 * SECURITY RULES:
 * 1. Store TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID via `wrangler secret put`.
 * 2. Never put tokens in HTML, JS, wrangler.toml, logs, or API responses.
 * 3. Configure ALLOWED_ORIGINS in wrangler.toml for production domains.
 */

const DEFAULT_STORAGE_MODE = "telegram_only";
const TRUSTED_PRICING_CONFIG = {"unitPriceBdt":550,"deliveryEnabled":true,"insideDhakaFeeBdt":60,"outsideDhakaFeeBdt":120,"customDeliveryFeeBdt":60,"maxDiscountBdt":0,"variations":{}};
const MAX_PAYLOAD_BYTES = 32768;
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX_REQUESTS = 15;
const CONFIRMED_ORDER_TTL_MS = 10 * 60 * 1000;
const rateBuckets = new Map();
const confirmedOrderIds = new Map();

function recordConfirmedOrder(orderId) {
  const now = Date.now();
  confirmedOrderIds.set(orderId, now);
  if (confirmedOrderIds.size > 1000) {
    for (const [id, ts] of confirmedOrderIds.entries()) {
      if (now - ts >= CONFIRMED_ORDER_TTL_MS) {
        confirmedOrderIds.delete(id);
      }
    }
  }
}

function isDuplicateConfirmedOrder(orderId) {
  const ts = confirmedOrderIds.get(orderId);
  if (!ts) return false;
  if (Date.now() - ts >= CONFIRMED_ORDER_TTL_MS) {
    confirmedOrderIds.delete(orderId);
    return false;
  }
  return true;
}

function parseNonNegativeInt(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return null;
  return n;
}

function getStorageMode(env) {
  const raw = String((env && env.ORDER_STORAGE_MODE) || DEFAULT_STORAGE_MODE)
    .trim()
    .toLowerCase();
  if (raw === "telegram_with_d1" || raw === "d1" || raw === "database") {
    return "telegram_with_d1";
  }
  return "telegram_only";
}

function isDatabaseModeEnabled(env) {
  return getStorageMode(env) === "telegram_with_d1";
}

function escHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function redactToken(text, env) {
  let safe = String(text || "");
  const token = String((env && env.TELEGRAM_BOT_TOKEN) || "").trim();
  if (token) {
    safe = safe.split(token).join("[REDACTED]");
  }
  return safe.replace(/bot\d{5,}:[A-Za-z0-9_-]+/g, "bot[REDACTED]");
}

function corsHeaders(request, env) {
  const origin = (request.headers.get("Origin") || "").trim();
  const allowedRaw = String((env && env.ALLOWED_ORIGINS) || "").trim();
  const allowedList = allowedRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const wildcard = allowedList.includes("*");
  const originMatched = Boolean(origin) && allowedList.includes(origin);
  const originAllowed = !origin || wildcard || originMatched;

  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "Content-Type": "application/json; charset=utf-8"
  };

  if (originMatched) {
    headers["Access-Control-Allow-Origin"] = origin;
  } else if (wildcard) {
    headers["Access-Control-Allow-Origin"] = "*";
  }
  return { headers, originAllowed };
}

function checkRateLimit(request, env) {
  const limit = Number((env && env.RATE_LIMIT_MAX) || RATE_LIMIT_MAX_REQUESTS);
  if (!Number.isFinite(limit) || limit <= 0) return true;
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    "local";
  const now = Date.now();
  const recent = (rateBuckets.get(ip) || []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= limit) {
    rateBuckets.set(ip, recent);
    return false;
  }
  recent.push(now);
  rateBuckets.set(ip, recent);
  if (rateBuckets.size > 500) {
    for (const [k, list] of rateBuckets.entries()) {
      if (!list.some((ts) => now - ts < RATE_LIMIT_WINDOW_MS)) {
        rateBuckets.delete(k);
      }
    }
  }
  return true;
}

function jsonResponse(payload, status, headers) {
  return new Response(JSON.stringify(payload), { status, headers });
}

function formatTelegramText(order) {
  const lines = ["<b>New Order — " + escHtml(order.businessName || order.project || "Landing Store") + "</b>"];
  if (true) lines.push("Order ID: <code>" + escHtml(order.orderId) + "</code>");
  if (true && order.customerName) lines.push("Customer: " + escHtml(order.customerName));
  if (true && order.customerPhone) lines.push("Phone: " + escHtml(order.customerPhone));
  if (true && order.customerAddress) lines.push("Address: " + escHtml(order.customerAddress));
  if (true && order.productName) lines.push("Product: " + escHtml(order.productName));
  if (true && order.variationOption) {
    lines.push("Variation: " + escHtml(order.variationOption));
  }
  if (true && (order.sizeOption || order.colorOption)) {
    lines.push("Options: " + escHtml([order.sizeOption, order.colorOption].filter(Boolean).join(" / ")));
  }
  if (true) lines.push("Qty: " + Number(order.quantity || 1));
  if (true) lines.push("Unit Price: ৳" + Number(order.unitPriceBdt || 0));
  if (true && Number(order.subtotalBdt || 0) > 0 && (Number(order.quantity || 1) > 1 || Number(order.discountBdt || 0) > 0)) {
    lines.push("Subtotal: ৳" + Number(order.subtotalBdt));
  }
  if (true && Number(order.discountBdt || 0) > 0) {
    lines.push("Discount: -৳" + Number(order.discountBdt));
  }
  if (true) {
    lines.push("Delivery (" + escHtml(order.deliveryZone) + "): ৳" + Number(order.deliveryFeeBdt || 0));
  }
  if (true) lines.push("<b>Total: ৳" + Number(order.totalBdt || 0) + "</b>");
  if (true) lines.push("Payment: " + escHtml(order.paymentMethod || "COD"));
  if (true && order.transactionId) {
    lines.push("Transaction ID: <code>" + escHtml(order.transactionId) + "</code>");
  }
  if (true && (order.message || order.customField)) {
    lines.push("Note: " + escHtml([order.message, order.customField].filter(Boolean).join(" | ")));
  }
  if (true) lines.push("Time: " + escHtml(order.submittedAt));
  return lines.join("\n");
}

function classifyTelegramFailure(statusCode, description) {
  const lower = String(description || "").toLowerCase();
  if (statusCode === 401 || lower.includes("unauthorized") || (lower.includes("not found") && lower.includes("method"))) {
    return "invalid_bot_token";
  }
  if (lower.includes("chat not found") || lower.includes("chat_id is empty") || lower.includes("group chat was upgraded")) {
    return "invalid_chat_id";
  }
  return "telegram_api_error";
}

async function sendTelegramHtml(env, htmlText) {
  const botToken = String((env && env.TELEGRAM_BOT_TOKEN) || "").trim();
  const chatId = String((env && env.TELEGRAM_CHAT_ID) || "").trim();
  if (!botToken) {
    return {
      ok: false,
      missingSecrets: true,
      diagnosticCode: "telegram_token_missing",
      httpStatus: 500,
      error: "TELEGRAM_BOT_TOKEN secret is not configured on Worker."
    };
  }
  if (!chatId) {
    return {
      ok: false,
      missingSecrets: true,
      diagnosticCode: "telegram_chat_id_missing",
      httpStatus: 500,
      error: "TELEGRAM_CHAT_ID secret is not configured on Worker."
    };
  }
  try {
    const res = await fetch("https://api.telegram.org/bot" + encodeURIComponent(botToken) + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      const desc = redactToken(data.description || ("Telegram API HTTP " + res.status), env);
      return {
        ok: false,
        missingSecrets: false,
        diagnosticCode: classifyTelegramFailure(res.status, desc),
        httpStatus: 502,
        error: desc
      };
    }
    return {
      ok: true,
      missingSecrets: false,
      diagnosticCode: "telegram_delivered",
      httpStatus: 200,
      error: null
    };
  } catch (err) {
    return {
      ok: false,
      missingSecrets: false,
      diagnosticCode: "telegram_api_error",
      httpStatus: 502,
      error: redactToken((err && err.message) || "Network error reaching Telegram API", env)
    };
  }
}

async function dispatchTelegram(env, order) {
  return sendTelegramHtml(env, formatTelegramText(order));
}

async function handleTestTelegram(request, env, headers) {
  let body = {};
  try {
    const raw = await request.text();
    if (raw && raw.trim()) body = JSON.parse(raw);
  } catch {
    body = {};
  }
  const projectLabel = escHtml(String(body.projectName || "Smart Online Shop"));
  const msg = [
    "<b>✅ Test Notification — " + projectLabel + "</b>",
    "Your Cloudflare Worker is connected to Telegram!",
    "Mode: <code>" + escHtml(getStorageMode(env)) + "</code>"
  ].join("\n");
  const tg = await sendTelegramHtml(env, msg);
  return jsonResponse(
    {
      ok: tg.ok,
      mode: getStorageMode(env),
      diagnosticCode: tg.diagnosticCode,
      notificationSent: tg.ok,
      telegramTokenPresent: Boolean(String((env && env.TELEGRAM_BOT_TOKEN) || "").trim()),
      telegramChatIdPresent: Boolean(String((env && env.TELEGRAM_CHAT_ID) || "").trim()),
      message: tg.ok ? "Test notification delivered to Telegram." : tg.error,
      error: tg.ok ? null : tg.error
    },
    tg.httpStatus,
    headers
  );
}

function resolveAuthoritativePricing(body, env) {
  const rawQty = (body.quantity === undefined || body.quantity === null || body.quantity === "") ? 1 : Number(body.quantity);
  if (!Number.isFinite(rawQty) || !Number.isInteger(rawQty) || rawQty <= 0 || rawQty > 50) {
    return { ok: false, error: "Quantity must be an integer between 1 and 50" };
  }
  const quantity = rawQty;

  let pricingCfg = TRUSTED_PRICING_CONFIG;
  if (env && env.TRUSTED_PRICING_JSON) {
    try {
      pricingCfg = JSON.parse(String(env.TRUSTED_PRICING_JSON));
    } catch {
      return { ok: false, error: "Invalid server TRUSTED_PRICING_JSON configuration" };
    }
  }

  const variations = (pricingCfg && pricingCfg.variations && typeof pricingCfg.variations === "object")
    ? pricingCfg.variations
    : {};
  const selectedVariation = String(body.variationOption || "").trim();
  let authoritativeUnit;
  if (selectedVariation && variations[selectedVariation] !== undefined) {
    authoritativeUnit = parseNonNegativeInt(variations[selectedVariation], null);
  } else if (selectedVariation && Object.keys(variations).length > 0) {
    return { ok: false, error: "Selected product variation is invalid." };
  } else {
    authoritativeUnit = parseNonNegativeInt(pricingCfg.unitPriceBdt, 0);
  }

  const deliveryEnabled = pricingCfg.deliveryEnabled !== false;
  const zone = String(body.deliveryZone || "dhaka").trim().toLowerCase();
  let authoritativeDeliveryFee;
  if (!deliveryEnabled || zone === "none") {
    authoritativeDeliveryFee = 0;
  } else if (zone === "outside" || zone === "outside_dhaka") {
    authoritativeDeliveryFee = parseNonNegativeInt(pricingCfg.outsideDhakaFeeBdt, 0);
  } else if (zone === "custom" && pricingCfg.customDeliveryFeeBdt !== undefined) {
    authoritativeDeliveryFee = parseNonNegativeInt(pricingCfg.customDeliveryFeeBdt, 0);
  } else {
    authoritativeDeliveryFee = parseNonNegativeInt(pricingCfg.insideDhakaFeeBdt, 0);
  }

  const maxDiscount = parseNonNegativeInt(pricingCfg.maxDiscountBdt, 0) || 0;
  const rawClientDiscount = parseNonNegativeInt(body.discountBdt, maxDiscount);
  const clientUnit = parseNonNegativeInt(body.unitPriceBdt, authoritativeUnit);
  const clientDelivery = parseNonNegativeInt(body.deliveryFeeBdt, authoritativeDeliveryFee);
  const discountSavedBdt = parseNonNegativeInt(body.discountSavedBdt, 0);

  if (
    authoritativeUnit === null ||
    authoritativeDeliveryFee === null ||
    rawClientDiscount === null ||
    clientUnit === null ||
    clientDelivery === null ||
    discountSavedBdt === null
  ) {
    return { ok: false, error: "Pricing, delivery fee, and discount must be non-negative integers" };
  }
  if (clientUnit !== authoritativeUnit) {
    return { ok: false, error: "Client unit price does not match catalog price.", expectedUnitPriceBdt: authoritativeUnit };
  }
  if (clientDelivery !== authoritativeDeliveryFee) {
    return { ok: false, error: "Client delivery fee does not match configured delivery rate.", expectedDeliveryFeeBdt: authoritativeDeliveryFee };
  }
  if (rawClientDiscount > maxDiscount) {
    return { ok: false, error: "Client discount exceeds authorized discount limit." };
  }

  const subtotalBdt = authoritativeUnit * quantity;
  const discountBdt = Math.min(rawClientDiscount, subtotalBdt);
  const computedTotalBdt = authoritativeUnit > 0
    ? (subtotalBdt + authoritativeDeliveryFee - discountBdt)
    : parseNonNegativeInt(body.totalBdt, 0);

  if (computedTotalBdt === null || computedTotalBdt < 0) {
    return { ok: false, error: "Invalid order total amount" };
  }

  if (authoritativeUnit > 0 && body.totalBdt !== undefined && body.totalBdt !== null && body.totalBdt !== "") {
    const clientTotal = Number(body.totalBdt);
    if (!Number.isFinite(clientTotal) || clientTotal !== computedTotalBdt) {
      return {
        ok: false,
        error: "Order total mismatch with computed breakdown",
        expectedTotalBdt: computedTotalBdt
      };
    }
  }

  return {
    ok: true,
    quantity,
    unitPriceBdt: authoritativeUnit,
    subtotalBdt,
    deliveryFeeBdt: authoritativeDeliveryFee,
    discountBdt,
    discountSavedBdt,
    totalBdt: computedTotalBdt
  };
}

async function handleHealthCheck(env, headers) {
  const mode = getStorageMode(env);
  const tokenPresent = Boolean(String((env && env.TELEGRAM_BOT_TOKEN) || "").trim());
  const chatIdPresent = Boolean(String((env && env.TELEGRAM_CHAT_ID) || "").trim());
  const telegramConfigured = tokenPresent && chatIdPresent;

  if (mode === "telegram_only") {
    const ok = telegramConfigured;
    return jsonResponse(
      {
        ok,
        mode,
        telegramConfigured,
        telegramTokenPresent: tokenPresent,
        telegramChatIdPresent: chatIdPresent,
        databaseEnabled: false,
        databaseConfigured: false,
        pricingVerificationMode: "authoritative_config",
        message: !tokenPresent
          ? "Worker reachable, but TELEGRAM_BOT_TOKEN secret is missing."
          : !chatIdPresent
            ? "Worker reachable, but TELEGRAM_CHAT_ID secret is missing."
            : "Worker healthy in telegram_only mode (no database required)."
      },
      ok ? 200 : 503,
      headers
    );
  }

  const hasDb = Boolean(env && env.ORDERS_DB);
  if (!hasDb) {
    return jsonResponse(
      {
        ok: false,
        mode,
        telegramConfigured,
        telegramTokenPresent: tokenPresent,
        telegramChatIdPresent: chatIdPresent,
        databaseEnabled: true,
        databaseConfigured: false,
        pricingVerificationMode: "authoritative_config",
        error: "D1 binding ORDERS_DB is missing while ORDER_STORAGE_MODE=telegram_with_d1."
      },
      503,
      headers
    );
  }

  try {
    await env.ORDERS_DB.prepare("SELECT 1 AS ok").first();
  } catch (dbErr) {
    return jsonResponse(
      {
        ok: false,
        mode,
        telegramConfigured,
        telegramTokenPresent: tokenPresent,
        telegramChatIdPresent: chatIdPresent,
        databaseEnabled: true,
        databaseConfigured: false,
        pricingVerificationMode: "authoritative_config",
        error: "D1 health query failed: " + ((dbErr && dbErr.message) || "unknown error")
      },
      503,
      headers
    );
  }

  return jsonResponse(
    {
      ok: telegramConfigured,
      mode,
      telegramConfigured,
      telegramTokenPresent: tokenPresent,
      telegramChatIdPresent: chatIdPresent,
      databaseEnabled: true,
      databaseConfigured: true,
      pricingVerificationMode: "authoritative_config",
      message: telegramConfigured
        ? "Worker healthy with Cloudflare D1 and Telegram configured."
        : "D1 connected, but TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID secret is missing."
    },
    telegramConfigured ? 200 : 503,
    headers
  );
}

async function handleTelegramOnlyOrder(normalizedOrder, env, headers) {
  const tg = await dispatchTelegram(env, normalizedOrder);
  if (!tg.ok) {
    return jsonResponse(
      {
        ok: false,
        mode: "telegram_only",
        orderId: normalizedOrder.orderId,
        orderSaved: false,
        notificationSent: false,
        telegramStatus: "failed",
        diagnosticCode: tg.diagnosticCode,
        pricingVerificationMode: "authoritative_config",
        error: tg.error,
        warning: "Order was NOT saved because database storage is disabled in telegram_only mode."
      },
      tg.httpStatus || 502,
      headers
    );
  }
  recordConfirmedOrder(normalizedOrder.orderId);
  return jsonResponse(
    {
      ok: true,
      mode: "telegram_only",
      orderId: normalizedOrder.orderId,
      totalBdt: normalizedOrder.totalBdt,
      orderSaved: false,
      notificationSent: true,
      telegramStatus: "sent",
      message: "Order forwarded to Telegram (Telegram-only mode, no database)."
    },
    200,
    headers
  );
}

async function handleDatabaseOrder(normalizedOrder, env, headers) {
  if (!env || !env.ORDERS_DB) {
    return jsonResponse(
      {
        ok: false,
        mode: "telegram_with_d1",
        orderId: normalizedOrder.orderId,
        orderSaved: false,
        notificationSent: false,
        telegramStatus: "failed",
        error: "D1 binding ORDERS_DB is not configured on this Worker."
      },
      500,
      headers
    );
  }

  // 1. Save to D1 Database BEFORE attempting Telegram notification
  try {
    await env.ORDERS_DB.prepare(
      `INSERT INTO orders (
        order_id, project_name, business_name, product_name,
        customer_name, customer_phone, customer_email, customer_address,
        variation_option, size_option, color_option, quantity, unit_price_bdt, subtotal_bdt,
        discount_bdt, discount_saved_bdt, delivery_zone, delivery_fee_bdt, total_bdt,
        payment_method, transaction_id, customer_message, custom_field, raw_payload,
        telegram_status, telegram_attempts, next_retry_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, datetime('now'))`
    ).bind(
      normalizedOrder.orderId,
      normalizedOrder.project,
      normalizedOrder.businessName,
      normalizedOrder.productName,
      normalizedOrder.customerName,
      normalizedOrder.customerPhone,
      normalizedOrder.customerEmail,
      normalizedOrder.customerAddress,
      normalizedOrder.variationOption,
      normalizedOrder.sizeOption,
      normalizedOrder.colorOption,
      normalizedOrder.quantity,
      normalizedOrder.unitPriceBdt,
      normalizedOrder.subtotalBdt,
      normalizedOrder.discountBdt,
      normalizedOrder.discountSavedBdt,
      normalizedOrder.deliveryZone,
      normalizedOrder.deliveryFeeBdt,
      normalizedOrder.totalBdt,
      normalizedOrder.paymentMethod,
      normalizedOrder.transactionId,
      normalizedOrder.message,
      normalizedOrder.customField,
      JSON.stringify(normalizedOrder)
    ).run();
  } catch (dbErr) {
    return jsonResponse(
      {
        ok: false,
        mode: "telegram_with_d1",
        orderId: normalizedOrder.orderId,
        orderSaved: false,
        notificationSent: false,
        error: "Database save failed"
      },
      500,
      headers
    );
  }

  recordConfirmedOrder(normalizedOrder.orderId);

  // 2. Dispatch Telegram Alert (never rolls back saved order if Telegram fails)
  const tg = await dispatchTelegram(env, normalizedOrder);
  const nextStatus = tg.ok ? "sent" : "failed_retry_pending";

  await env.ORDERS_DB.prepare(
    `UPDATE orders
     SET telegram_status = ?,
         telegram_attempts = 1,
         telegram_error = ?,
         next_retry_at = CASE WHEN ? = 'sent' THEN NULL ELSE datetime('now', '+5 minutes') END
     WHERE order_id = ?`
  ).bind(nextStatus, tg.error, nextStatus, normalizedOrder.orderId).run();

  return jsonResponse(
    {
      ok: true,
      mode: "telegram_with_d1",
      orderId: normalizedOrder.orderId,
      totalBdt: normalizedOrder.totalBdt,
      orderSaved: true,
      notificationSent: tg.ok,
      telegramStatus: nextStatus,
      error: tg.ok ? null : tg.error,
      message: tg.ok
        ? "Order saved in D1 and Telegram alert sent."
        : "Order saved in D1; Telegram notification failed and was queued for retry."
    },
    200,
    headers
  );
}

function isAdminAuthorized(request, env) {
  const configuredKey = String((env && env.ADMIN_API_KEY) || "").trim();
  if (!configuredKey) return true;
  const auth = String(request.headers.get("Authorization") || "").trim();
  return auth === "Bearer " + configuredKey;
}

async function handleListOrders(request, env, headers) {
  if (!isDatabaseModeEnabled(env)) {
    return jsonResponse(
      {
        ok: false,
        mode: "telegram_only",
        error: "Order history is unavailable because database storage is disabled."
      },
      400,
      headers
    );
  }
  if (!isAdminAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401, headers);
  }
  if (!env || !env.ORDERS_DB) {
    return jsonResponse({ ok: false, error: "ORDERS_DB binding is missing." }, 500, headers);
  }
  const rows = await env.ORDERS_DB.prepare(
    `SELECT order_id, customer_name, customer_phone, product_name, total_bdt,
            telegram_status, telegram_attempts, telegram_error, created_at
     FROM orders
     ORDER BY id DESC
     LIMIT 50`
  ).all();
  return jsonResponse(
    { ok: true, mode: "telegram_with_d1", orders: rows.results || [] },
    200,
    headers
  );
}

async function handleRetryOrder(request, env, headers) {
  if (!isDatabaseModeEnabled(env)) {
    return jsonResponse(
      {
        ok: false,
        mode: "telegram_only",
        error: "Retry queue requires Cloudflare D1 storage mode (telegram_with_d1)."
      },
      400,
      headers
    );
  }
  if (!isAdminAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401, headers);
  }
  if (!env || !env.ORDERS_DB) {
    return jsonResponse({ ok: false, error: "ORDERS_DB binding is missing." }, 500, headers);
  }
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON payload" }, 400, headers);
  }
  const orderId = String((body && body.orderId) || "").trim();
  if (!orderId) {
    return jsonResponse({ ok: false, error: "orderId is required" }, 400, headers);
  }
  const row = await env.ORDERS_DB.prepare(
    `SELECT order_id, raw_payload, telegram_attempts FROM orders WHERE order_id = ?`
  ).bind(orderId).first();
  if (!row) {
    return jsonResponse({ ok: false, error: "Order not found" }, 404, headers);
  }
  const order = JSON.parse(row.raw_payload);
  const tg = await dispatchTelegram(env, order);
  const attempts = Number(row.telegram_attempts || 0) + 1;
  const nextStatus = tg.ok ? "sent" : (attempts >= 5 ? "failed_permanent" : "failed_retry_pending");
  await env.ORDERS_DB.prepare(
    `UPDATE orders
     SET telegram_status = ?,
         telegram_attempts = ?,
         telegram_error = ?,
         next_retry_at = CASE WHEN ? = 'sent' THEN NULL ELSE datetime('now', '+10 minutes') END
     WHERE order_id = ?`
  ).bind(nextStatus, attempts, tg.error, nextStatus, orderId).run();

  return jsonResponse(
    {
      ok: tg.ok,
      mode: "telegram_with_d1",
      orderId,
      orderSaved: true,
      notificationSent: tg.ok,
      telegramStatus: nextStatus,
      attempts,
      error: tg.ok ? null : tg.error
    },
    tg.ok ? 200 : 502,
    headers
  );
}

export default {
  async fetch(request, env) {
    const { headers, originAllowed } = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (!originAllowed) {
      return jsonResponse({ ok: false, error: "Origin not allowed" }, 403, headers);
    }

    const pathname = new URL(request.url).pathname.replace(/\/+$/, "") || "/";

    if (request.method === "GET" && (pathname === "/" || pathname === "/health" || pathname === "/status")) {
      return handleHealthCheck(env, headers);
    }
    if (request.method === "POST" && pathname === "/test-telegram") {
      return handleTestTelegram(request, env, headers);
    }
    if (request.method === "GET" && pathname === "/orders") {
      return handleListOrders(request, env, headers);
    }
    if (request.method === "POST" && pathname === "/retry") {
      return handleRetryOrder(request, env, headers);
    }
    if (request.method !== "POST" || (pathname !== "/" && pathname !== "/order" && pathname !== "/orders")) {
      return jsonResponse({ ok: false, error: "Method or route not found" }, 405, headers);
    }

    if (!checkRateLimit(request, env)) {
      return jsonResponse({ ok: false, error: "Rate limit exceeded. Please try again shortly." }, 429, headers);
    }

    const rawBody = await request.text();
    if (rawBody.length > MAX_PAYLOAD_BYTES) {
      return jsonResponse({ ok: false, error: "Payload too large" }, 413, headers);
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ ok: false, error: "Invalid JSON payload" }, 400, headers);
    }

    // Silent honeypot drop for bots
    if (body.website_hp && String(body.website_hp).trim() !== "") {
      return jsonResponse(
        { ok: true, mode: getStorageMode(env), orderSaved: false, notificationSent: false, ignored: true },
        200,
        headers
      );
    }

    const cleanedPhone = String(body.customerPhone || "").replace(/[\s-]/g, "");
    if (true && !/^(\+?88)?01[3-9]\d{8}$/.test(cleanedPhone)) {
      return jsonResponse({ ok: false, error: "Invalid Bangladesh phone number" }, 400, headers);
    }

    const pricingCheck = resolveAuthoritativePricing(body, env);
    if (!pricingCheck.ok) {
      return jsonResponse(
        {
          ok: false,
          error: pricingCheck.error,
          expectedUnitPriceBdt: pricingCheck.expectedUnitPriceBdt,
          expectedDeliveryFeeBdt: pricingCheck.expectedDeliveryFeeBdt,
          expectedTotalBdt: pricingCheck.expectedTotalBdt
        },
        400,
        headers
      );
    }
    const quantity = pricingCheck.quantity;
    const unitPriceBdt = pricingCheck.unitPriceBdt;
    const subtotalBdt = pricingCheck.subtotalBdt;
    const deliveryFeeBdt = pricingCheck.deliveryFeeBdt;
    const discountBdt = pricingCheck.discountBdt;
    const discountSavedBdt = pricingCheck.discountSavedBdt;
    const computedTotalBdt = pricingCheck.totalBdt;

    const orderId = String(body.orderId || ("ORD-" + Date.now().toString().slice(-6))).trim().slice(0, 64);
    if (!orderId) {
      return jsonResponse({ ok: false, error: "Invalid orderId" }, 400, headers);
    }
    if (isDuplicateConfirmedOrder(orderId)) {
      return jsonResponse(
        { ok: false, orderId, error: "Duplicate order submission ignored." },
        409,
        headers
      );
    }

    const normalizedOrder = {
      orderId,
      project: String(body.project || "Smart Online Shop").slice(0, 120),
      businessName: String(body.businessName || "Smart Online Shop").slice(0, 120),
      productName: String(body.productName || "Shart And pants collection ").slice(0, 160),
      variationOption: String(body.variationOption || "").slice(0, 80),
      unitPriceBdt,
      subtotalBdt,
      discountBdt,
      discountSavedBdt,
      quantity,
      deliveryZone: String(body.deliveryZone || "dhaka").slice(0, 40),
      deliveryFeeBdt,
      totalBdt: computedTotalBdt,
      paymentMethod: String(body.paymentMethod || "COD").slice(0, 40),
      transactionId: String(body.transactionId || "").slice(0, 120),
      customerName: String(body.customerName || "").slice(0, 120),
      customerPhone: cleanedPhone.slice(0, 24),
      customerEmail: String(body.customerEmail || "").slice(0, 120),
      customerAddress: String(body.customerAddress || "").slice(0, 400),
      sizeOption: String(body.sizeOption || "").slice(0, 80),
      colorOption: String(body.colorOption || "").slice(0, 80),
      message: String(body.message || "").slice(0, 500),
      customField: String(body.customField || "").slice(0, 200),
      submittedAt: String(body.submittedAt || new Date().toISOString()).slice(0, 64)
    };

    if (isDatabaseModeEnabled(env)) {
      return handleDatabaseOrder(normalizedOrder, env, headers);
    }
    return handleTelegramOnlyOrder(normalizedOrder, env, headers);
  },

  // Automatic Cron Retry runs only when ORDER_STORAGE_MODE=telegram_with_d1 and ORDERS_DB is bound
  async scheduled(_event, env) {
    if (!isDatabaseModeEnabled(env) || !env || !env.ORDERS_DB) {
      return;
    }
    const pending = await env.ORDERS_DB.prepare(
      `SELECT order_id, raw_payload, telegram_attempts
       FROM orders
       WHERE telegram_status IN ('pending', 'failed_retry_pending')
         AND telegram_attempts < 5
         AND (next_retry_at IS NULL OR next_retry_at <= datetime('now'))
       ORDER BY id ASC
       LIMIT 20`
    ).all();

    for (const row of pending.results || []) {
      const order = JSON.parse(row.raw_payload);
      const tg = await dispatchTelegram(env, order);
      const attempts = Number(row.telegram_attempts || 0) + 1;
      const status = tg.ok ? "sent" : (attempts >= 5 ? "failed_permanent" : "failed_retry_pending");
      await env.ORDERS_DB.prepare(
        `UPDATE orders
         SET telegram_status = ?,
             telegram_attempts = ?,
             telegram_error = ?,
             next_retry_at = CASE WHEN ? = 'sent' THEN NULL ELSE datetime('now', '+15 minutes') END
         WHERE order_id = ?`
      ).bind(status, attempts, tg.error, status, row.order_id).run();
    }
  }
};