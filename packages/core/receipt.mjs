import {
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import { canonicalStringify, sha256Hex } from "./canonical.mjs";

const RECEIPT_VERSION = "shopfoil.receipt.v1";
const RECEIPT_ALGORITHM = "Ed25519";
const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_EVEN_RE = /^[0-9a-f]+$/;

function deriveKeyId(publicKeyPem) {
  return `sfk_${sha256Hex(publicKeyPem).slice(0, 16)}`;
}

function buildSigningMessage(canonicalPayload) {
  return Buffer.from(`${RECEIPT_VERSION}:${canonicalPayload}`, "utf8");
}

/**
 * Generate a fresh Ed25519 signing key pair and deterministic keyId.
 *
 * @returns {{ publicKeyPem: string, privateKeyPem: string, keyId: string }}
 */
export function generateSigningKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  return {
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
    keyId: deriveKeyId(publicKey),
  };
}

/**
 * Sign a receipt payload with an Ed25519 private key in PEM format.
 *
 * @param {Record<string, unknown>} payload
 * @param {{ privateKeyPem: string, keyId?: string }} keyConfig
 */
export function signReceipt(payload, { privateKeyPem, keyId } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypeError("signReceipt requires a plain payload object");
  }
  if (typeof privateKeyPem !== "string" || !privateKeyPem.trim()) {
    throw new TypeError("signReceipt requires a PEM-encoded Ed25519 privateKeyPem");
  }

  const derivedPub = createPublicKey(privateKeyPem).export({ type: "spki", format: "pem" });
  const derivedKeyId = deriveKeyId(derivedPub);
  if (keyId !== undefined && keyId !== null && String(keyId).trim() !== "") {
    if (String(keyId).trim() !== derivedKeyId) {
      throw new TypeError("Provided keyId does not match privateKeyPem");
    }
  }
  const resolvedKeyId = derivedKeyId;
  const signedPayload = {
    ...payload,
    keyId: resolvedKeyId,
  };

  const canonicalPayload = canonicalStringify(signedPayload);
  const payloadHash = sha256Hex(canonicalPayload);
  const signatureHex = cryptoSign(null, buildSigningMessage(canonicalPayload), privateKeyPem).toString("hex");

  return {
    version: RECEIPT_VERSION,
    keyId: resolvedKeyId,
    algorithm: RECEIPT_ALGORITHM,
    payload: signedPayload,
    payloadHash,
    signatureHex,
  };
}

/**
 * Offline cryptographic verification of a signed ShopFoil receipt.
 * Never throws on malformed or tampered inputs; returns a structured verdict.
 * Enforces that receipt.keyId (and payload.keyId when present) matches deriveKeyId(publicKeyPem).
 *
 * @param {Record<string, unknown>} receipt
 * @param {string} publicKeyPem
 * @returns {{ valid: boolean, reason: string, payloadHashMatches: boolean, signatureValid: boolean, keyIdMatches: boolean }}
 */
export function verifyReceipt(receipt, publicKeyPem) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return {
      valid: false,
      reason: "Receipt must be a non-null object",
      payloadHashMatches: false,
      signatureValid: false,
      keyIdMatches: false,
    };
  }

  if (typeof publicKeyPem !== "string" || !publicKeyPem.trim()) {
    return {
      valid: false,
      reason: "Missing publicKeyPem for receipt verification",
      payloadHashMatches: false,
      signatureValid: false,
      keyIdMatches: false,
    };
  }

  if (receipt.version !== RECEIPT_VERSION) {
    return {
      valid: false,
      reason: `Unsupported receipt version: ${String(receipt.version)}`,
      payloadHashMatches: false,
      signatureValid: false,
      keyIdMatches: false,
    };
  }

  if (receipt.algorithm !== RECEIPT_ALGORITHM) {
    return {
      valid: false,
      reason: `Unsupported receipt algorithm: ${String(receipt.algorithm)}`,
      payloadHashMatches: false,
      signatureValid: false,
      keyIdMatches: false,
    };
  }

  if (!receipt.payload || typeof receipt.payload !== "object" || Array.isArray(receipt.payload)) {
    return {
      valid: false,
      reason: "Receipt payload must be a non-null object",
      payloadHashMatches: false,
      signatureValid: false,
      keyIdMatches: false,
    };
  }

  let normalizedPubPem;
  try {
    normalizedPubPem = createPublicKey(publicKeyPem).export({ type: "spki", format: "pem" });
  } catch {
    return {
      valid: false,
      reason: "Invalid publicKeyPem for receipt verification",
      payloadHashMatches: false,
      signatureValid: false,
      keyIdMatches: false,
    };
  }

  const expectedKeyId = deriveKeyId(normalizedPubPem);
  const expectedKeyIdBuf = Buffer.from(expectedKeyId, "utf8");
  const providedKeyId = typeof receipt.keyId === "string" ? receipt.keyId.trim() : "";
  const providedKeyIdBuf = Buffer.from(providedKeyId, "utf8");
  const topKeyIdMatches =
    providedKeyIdBuf.length === expectedKeyIdBuf.length &&
    timingSafeEqual(providedKeyIdBuf, expectedKeyIdBuf);
  const payloadHasKeyId = Object.prototype.hasOwnProperty.call(receipt.payload, "keyId");
  let payloadKeyIdMatches = !payloadHasKeyId;
  if (payloadHasKeyId && typeof receipt.payload.keyId === "string") {
    const payloadKeyIdBuf = Buffer.from(receipt.payload.keyId, "utf8");
    payloadKeyIdMatches =
      payloadKeyIdBuf.length === expectedKeyIdBuf.length &&
      timingSafeEqual(payloadKeyIdBuf, expectedKeyIdBuf);
  }
  const keyIdMatches = topKeyIdMatches && payloadKeyIdMatches;

  let canonicalPayload;
  try {
    canonicalPayload = canonicalStringify(receipt.payload);
  } catch (err) {
    return {
      valid: false,
      reason: `Failed to canonicalize receipt payload: ${err.message}`,
      payloadHashMatches: false,
      signatureValid: false,
      keyIdMatches,
    };
  }

  const expectedHash = sha256Hex(canonicalPayload);
  const providedHash = typeof receipt.payloadHash === "string" ? receipt.payloadHash.toLowerCase() : "";
  const payloadHashMatches =
    HEX_64_RE.test(providedHash) &&
    timingSafeEqual(Buffer.from(expectedHash, "utf8"), Buffer.from(providedHash, "utf8"));

  const sigHex = typeof receipt.signatureHex === "string" ? receipt.signatureHex.toLowerCase() : "";
  let signatureValid = false;
  if (sigHex.length === 128 && HEX_EVEN_RE.test(sigHex)) {
    try {
      signatureValid = cryptoVerify(
        null,
        buildSigningMessage(canonicalPayload),
        normalizedPubPem,
        Buffer.from(sigHex, "hex"),
      );
    } catch {
      signatureValid = false;
    }
  }

  const valid = payloadHashMatches && signatureValid && keyIdMatches;
  let reason = "Valid Ed25519 receipt signature, keyId, and payload hash";
  if (!payloadHashMatches && !signatureValid) {
    reason = "Payload hash mismatch and invalid Ed25519 signature";
  } else if (!payloadHashMatches) {
    reason = "Payload hash mismatch (receipt payload does not match payloadHash)";
  } else if (!signatureValid) {
    reason = "Invalid Ed25519 signature for receipt payload";
  } else if (!keyIdMatches) {
    reason = "Receipt keyId mismatch with provided publicKeyPem";
  }

  return {
    valid,
    reason,
    payloadHashMatches,
    signatureValid,
    keyIdMatches,
  };
}
