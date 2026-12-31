import crypto from "node:crypto";

export const PLANS = Object.freeze({
  free: Object.freeze({
    id: "free",
    name: "Free",
    priceUsdMonthly: 0,
    priceLabel: "$0/mo",
    maxStores: 1,
    trialDays: 0,
    billingChannel: "Shopify App Pricing",
    summary: "Read-only dry-run diffs & policy rules",
    highlights: Object.freeze([
      "Unlimited pre-write dry-run SKU/catalog/discount/content diffs",
      "Deterministic guardrail policy configuration",
      "Scoped Store MCP API tokens (dry-run previews only)",
      "Zero live Shopify writes executed",
      "Connect Claude Code, Cursor, or Claude Desktop via shopfoil-mcp"
    ])
  }),
  pro: Object.freeze({
    id: "pro",
    name: "Pro",
    priceUsdMonthly: 29,
    priceLabel: "$29/mo",
    maxStores: 1,
    trialDays: 14,
    billingChannel: "Shopify App Pricing",
    summary: "Guarded live commits, approvals & 1-click rollback",
    highlights: Object.freeze([
      "Everything in Free",
      "Unlimited guarded live commits & approvals",
      "Human approval queue in Shopify Admin",
      "Independent GraphQL 2026-10 read-back verification",
      "1-click snapshot rollback & Ed25519 signed receipts"
    ])
  })
});

const SHOP_DOMAIN_RE = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const ENC_V1_PREFIX = "enc:v1:";

export function isValidShopDomain(shopDomain) {
  if (typeof shopDomain !== "string") {
    return false;
  }
  const normalized = shopDomain.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) {
    return false;
  }
  return SHOP_DOMAIN_RE.test(normalized);
}

function timingSafeStringEqual(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export function verifyShopifyWebhookHmac(rawBodyBuffer, hmacHeader, apiSecret) {
  if (typeof apiSecret !== "string" || apiSecret.length === 0) {
    return false;
  }
  if (typeof hmacHeader !== "string" || hmacHeader.trim().length === 0) {
    return false;
  }
  if (rawBodyBuffer == null) {
    return false;
  }

  let bodyBuf;
  if (Buffer.isBuffer(rawBodyBuffer)) {
    bodyBuf = rawBodyBuffer;
  } else if (rawBodyBuffer instanceof Uint8Array) {
    bodyBuf = Buffer.from(rawBodyBuffer);
  } else if (typeof rawBodyBuffer === "string") {
    bodyBuf = Buffer.from(rawBodyBuffer, "utf8");
  } else {
    return false;
  }

  const computedBase64 = crypto
    .createHmac("sha256", apiSecret)
    .update(bodyBuf)
    .digest("base64");

  return timingSafeStringEqual(computedBase64, hmacHeader.trim());
}

function normalizeQueryEntries(queryParams) {
  const entries = new Map();

  const addEntry = (rawKey, rawValue) => {
    const key = String(rawKey);
    const val = rawValue == null ? "" : String(rawValue);
    if (!entries.has(key)) {
      entries.set(key, []);
    }
    entries.get(key).push(val);
  };

  if (queryParams instanceof URLSearchParams) {
    for (const [k, v] of queryParams.entries()) {
      addEntry(k, v);
    }
  } else if (typeof queryParams === "string") {
    const parsed = new URLSearchParams(queryParams.startsWith("?") ? queryParams.slice(1) : queryParams);
    for (const [k, v] of parsed.entries()) {
      addEntry(k, v);
    }
  } else if (queryParams && typeof queryParams === "object") {
    for (const [k, v] of Object.entries(queryParams)) {
      if (Array.isArray(v)) {
        for (const item of v) {
          addEntry(k, item);
        }
      } else if (v !== undefined) {
        addEntry(k, v);
      }
    }
  } else {
    return null;
  }

  return entries;
}

export function verifyShopifyOAuthHmac(queryParams, apiSecret) {
  if (typeof apiSecret !== "string" || apiSecret.length === 0) {
    return false;
  }

  const entries = normalizeQueryEntries(queryParams);
  if (!entries) {
    return false;
  }

  const hmacValues = entries.get("hmac");
  if (!hmacValues || hmacValues.length !== 1) {
    return false;
  }
  const providedHmac = hmacValues[0].trim().toLowerCase();
  if (!HEX64_RE.test(providedHmac)) {
    return false;
  }

  const pairs = [];
  for (const [key, values] of entries.entries()) {
    if (key === "hmac" || key === "signature") {
      continue;
    }
    if (key.endsWith("[]")) {
      const cleanKey = key.slice(0, -2);
      const formatted = `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
      pairs.push([cleanKey, formatted]);
    } else if (values.length > 1) {
      const formatted = `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
      pairs.push([key, formatted]);
    } else {
      pairs.push([key, values[0]]);
    }
  }

  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const message = pairs.map(([k, v]) => `${k}=${v}`).join("&");

  const computedHex = crypto
    .createHmac("sha256", apiSecret)
    .update(message, "utf8")
    .digest("hex")
    .toLowerCase();

  return timingSafeStringEqual(computedHex, providedHmac);
}

function decodeBase64UrlJson(segment) {
  if (typeof segment !== "string" || segment.length === 0 || !BASE64URL_RE.test(segment)) {
    return null;
  }
  try {
    const normalized = segment.replaceAll("-", "+").replaceAll("_", "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const raw = Buffer.from(normalized + "=".repeat(padLen), "base64").toString("utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function verifyAppBridgeSessionToken(jwtToken, options = {}) {
  const { apiKey, apiSecret, clockToleranceSec = 10, nowSec } = options || {};

  if (typeof jwtToken !== "string" || jwtToken.length === 0) {
    return { valid: false, reason: "Missing session token", shopDomain: null, payload: null };
  }
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    return { valid: false, reason: "Missing Shopify API key configuration", shopDomain: null, payload: null };
  }
  if (typeof apiSecret !== "string" || apiSecret.length === 0) {
    return { valid: false, reason: "Missing Shopify API secret configuration", shopDomain: null, payload: null };
  }

  const parts = jwtToken.split(".");
  if (parts.length !== 3) {
    return { valid: false, reason: "Malformed JWT structure", shopDomain: null, payload: null };
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!BASE64URL_RE.test(headerB64) || !BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(signatureB64)) {
    return { valid: false, reason: "Invalid JWT base64url encoding", shopDomain: null, payload: null };
  }

  const header = decodeBase64UrlJson(headerB64);
  if (!header || header.alg !== "HS256") {
    return { valid: false, reason: "Unsupported or invalid JWT algorithm", shopDomain: null, payload: null };
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSigB64 = crypto
    .createHmac("sha256", apiSecret)
    .update(signingInput, "utf8")
    .digest("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

  if (!timingSafeStringEqual(expectedSigB64, signatureB64)) {
    return { valid: false, reason: "Invalid JWT signature", shopDomain: null, payload: null };
  }

  const payload = decodeBase64UrlJson(payloadB64);
  if (!payload) {
    return { valid: false, reason: "Invalid JWT payload", shopDomain: null, payload: null };
  }

  if (payload.aud !== apiKey) {
    return { valid: false, reason: "JWT audience does not match Shopify API key", shopDomain: null, payload: null };
  }

  const currentSec = typeof nowSec === "number" && Number.isFinite(nowSec)
    ? nowSec
    : Math.floor(Date.now() / 1000);
  const tolerance = typeof clockToleranceSec === "number" && clockToleranceSec >= 0 ? clockToleranceSec : 0;

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return { valid: false, reason: "JWT missing numeric exp claim", shopDomain: null, payload: null };
  }
  if (currentSec >= payload.exp + tolerance) {
    return { valid: false, reason: "JWT has expired", shopDomain: null, payload: null };
  }

  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
      return { valid: false, reason: "JWT has non-numeric nbf claim", shopDomain: null, payload: null };
    }
    if (currentSec < payload.nbf - tolerance) {
      return { valid: false, reason: "JWT is not yet valid (nbf)", shopDomain: null, payload: null };
    }
  }

  if (typeof payload.dest !== "string" || payload.dest.length === 0) {
    return { valid: false, reason: "JWT missing dest claim", shopDomain: null, payload: null };
  }

  let destUrl;
  try {
    destUrl = new URL(payload.dest);
  } catch {
    return { valid: false, reason: "JWT dest is not a valid URL", shopDomain: null, payload: null };
  }

  if (destUrl.protocol !== "https:") {
    return { valid: false, reason: "JWT dest must use https", shopDomain: null, payload: null };
  }

  const shopDomain = destUrl.hostname.toLowerCase();
  if (!isValidShopDomain(shopDomain)) {
    return { valid: false, reason: "JWT dest is not a valid myshopify.com domain", shopDomain: null, payload: null };
  }

  if (typeof payload.iss !== "string" || payload.iss.trim().length === 0) {
    return { valid: false, reason: "JWT missing iss claim", shopDomain: null, payload: null };
  }
  let issUrl;
  try {
    issUrl = new URL(payload.iss);
  } catch {
    return { valid: false, reason: "JWT iss is not a valid URL", shopDomain: null, payload: null };
  }
  if (issUrl.protocol !== "https:" || issUrl.hostname.toLowerCase() !== shopDomain) {
    return { valid: false, reason: "JWT iss host does not match dest shop", shopDomain: null, payload: null };
  }
  if (issUrl.pathname !== "/admin" && !issUrl.pathname.startsWith("/admin/")) {
    return { valid: false, reason: "JWT iss path must be /admin", shopDomain: null, payload: null };
  }

  return {
    valid: true,
    reason: "ok",
    shopDomain,
    payload,
    header,
    sub: payload.sub ?? null,
    aud: payload.aud,
    dest: payload.dest,
    iss: payload.iss,
    exp: payload.exp,
    nbf: payload.nbf ?? null
  };
}

const ADMIN_STORE_PATH_RE = /^\/store\/([a-z0-9][a-z0-9-]*)\/?$/i;
const SHOP_ADMIN_PATH_RE = /^\/admin\/?$/i;

function decodeShopifyHostParam(hostParam) {
  if (typeof hostParam !== "string" || hostParam.trim().length === 0) {
    return null;
  }
  const trimmed = hostParam.trim();
  if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    return null;
  }
  try {
    const normalized = trimmed.replaceAll("-", "+").replaceAll("_", "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const decoded = Buffer.from(normalized + "=".repeat(padLen), "base64").toString("utf8").trim();
    if (!decoded || /[\r\n\s]/.test(decoded)) {
      return null;
    }
    const candidate = new URL(`https://${decoded.replace(/^https?:\/\//i, "")}`);
    if (
      candidate.username ||
      candidate.password ||
      candidate.port ||
      candidate.search ||
      candidate.hash
    ) {
      return null;
    }
    const hostname = candidate.hostname.toLowerCase();
    const adminMatch = hostname === "admin.shopify.com" ? candidate.pathname.match(ADMIN_STORE_PATH_RE) : null;
    const isAdminHost = Boolean(
      adminMatch && isValidShopDomain(`${adminMatch[1].toLowerCase()}.myshopify.com`)
    );
    const isShopAdminHost = isValidShopDomain(hostname) && SHOP_ADMIN_PATH_RE.test(candidate.pathname);
    if (!isAdminHost && !isShopAdminHost) {
      return null;
    }
    const cleanPath = candidate.pathname.replace(/\/+$/, "");
    return `https://${hostname}${cleanPath}`;
  } catch {
    return null;
  }
}

export function deriveShopDomainFromHostParam(hostParam) {
  const decodedHostBase = decodeShopifyHostParam(hostParam);
  if (!decodedHostBase) {
    return null;
  }
  try {
    const parsed = new URL(decodedHostBase);
    const hostname = parsed.hostname.toLowerCase();
    if (isValidShopDomain(hostname)) {
      return hostname;
    }
    if (hostname === "admin.shopify.com") {
      const match = parsed.pathname.match(ADMIN_STORE_PATH_RE);
      if (match) {
        const derived = `${match[1].toLowerCase()}.myshopify.com`;
        if (isValidShopDomain(derived)) {
          return derived;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function buildCspHeader(shopDomain, hostParam) {
  if (isValidShopDomain(shopDomain)) {
    return `frame-ancestors https://${shopDomain.trim().toLowerCase()} https://admin.shopify.com;`;
  }
  const derivedShop = deriveShopDomainFromHostParam(hostParam);
  if (derivedShop) {
    return `frame-ancestors https://${derivedShop} https://admin.shopify.com;`;
  }
  return "frame-ancestors 'none';";
}

function toBase64Url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fromBase64Url(segment) {
  if (typeof segment !== "string") {
    throw new Error("Invalid base64url segment");
  }
  if (segment.length === 0) {
    return Buffer.alloc(0);
  }
  if (!BASE64URL_RE.test(segment)) {
    throw new Error("Invalid base64url encoding");
  }
  const normalized = segment.replaceAll("-", "+").replaceAll("_", "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  return Buffer.from(normalized + "=".repeat(padLen), "base64");
}

function deriveAes256Key(keyMaterial) {
  if (Buffer.isBuffer(keyMaterial)) {
    if (keyMaterial.length === 0) {
      throw new Error("Encryption key material is required");
    }
    return crypto.createHash("sha256").update(keyMaterial).digest();
  }
  if (typeof keyMaterial !== "string" || keyMaterial.trim().length === 0) {
    throw new Error("Encryption key material is required");
  }
  return crypto.createHash("sha256").update(keyMaterial, "utf8").digest();
}

export function encryptSecretValue(plaintext, keyMaterial, aad = "") {
  if (plaintext === null || plaintext === undefined) {
    return plaintext;
  }
  const key = deriveAes256Key(keyMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(String(aad || ""), "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(String(plaintext), "utf8"),
    cipher.final()
  ]);
  const tag = cipher.getAuthTag();
  return `${ENC_V1_PREFIX}${toBase64Url(iv)}.${toBase64Url(tag)}.${toBase64Url(ciphertext)}`;
}

export function decryptSecretValue(value, keyMaterial, aad = "") {
  if (!value) {
    return value;
  }
  const str = String(value);
  if (!str.startsWith(ENC_V1_PREFIX)) {
    if (/^enc:/i.test(str)) {
      throw new Error("Unsupported encrypted secret format prefix");
    }
    return value;
  }
  const key = deriveAes256Key(keyMaterial);
  const body = str.slice(ENC_V1_PREFIX.length);
  const parts = body.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted secret payload");
  }
  const [ivB64, tagB64, cipherB64] = parts;
  const iv = fromBase64Url(ivB64);
  const tag = fromBase64Url(tagB64);
  const ciphertext = fromBase64Url(cipherB64);
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid AES-256-GCM IV or authentication tag length");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(String(aad || ""), "utf8"));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final()
  ]);
  return plaintext.toString("utf8");
}

export function buildPostAuthRedirectUrl(shopOrOpts, hostArg, apiKeyArg, demoModeArg = false) {
  let shop;
  let host;
  let shopifyApiKey;
  let demoMode;
  if (shopOrOpts && typeof shopOrOpts === "object") {
    ({ shop, host, shopifyApiKey, demoMode = false } = shopOrOpts);
  } else {
    shop = shopOrOpts;
    host = hostArg;
    shopifyApiKey = apiKeyArg;
    demoMode = Boolean(demoModeArg);
  }

  const normalizedShop = String(shop || "").trim().toLowerCase();
  const apiKey = String(shopifyApiKey || "").trim();

  if (apiKey) {
    const decodedHostBase = decodeShopifyHostParam(host);
    const derivedHostShop = deriveShopDomainFromHostParam(host);
    if (decodedHostBase && derivedHostShop && derivedHostShop === normalizedShop) {
      return `${decodedHostBase}/apps/${encodeURIComponent(apiKey)}`;
    }
    if (!demoMode && isValidShopDomain(normalizedShop)) {
      const storeHandle = normalizedShop.replace(/\.myshopify\.com$/i, "");
      return `https://admin.shopify.com/store/${encodeURIComponent(storeHandle)}/apps/${encodeURIComponent(apiKey)}`;
    }
  }

  return `/?shop=${encodeURIComponent(normalizedShop)}&installed=1`;
}
