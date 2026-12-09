import crypto from "crypto";

/**
 * Authenticator-app codes (TOTP, RFC 6238) built on Node's crypto: no extra package, works with
 * Google Authenticator, Microsoft Authenticator, Authy, 1Password and any other standard app.
 * Everything here is pure (no database, no environment) so it can be tested against the RFC's own vectors.
 */

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
/** Codes from one step before or after the current one are accepted, to allow for clock drift. */
export const TOTP_WINDOW_STEPS = 1;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) throw new Error("Invalid base32 character");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh 160-bit secret, as the base32 text an authenticator app expects. */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

/** HOTP (RFC 4226): the code for one counter value. */
export function hotp(secretBase32: string, counter: number, digits = TOTP_DIGITS): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", base32Decode(secretBase32)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

export const totpCounter = (atMs: number) => Math.floor(atMs / 1000 / TOTP_PERIOD_SECONDS);

/** The code an authenticator app shows at `atMs`. */
export function totpCode(secretBase32: string, atMs: number = Date.now()): string {
  return hotp(secretBase32, totpCounter(atMs));
}

/**
 * Checks a typed code. Returns the counter it matched, or null when it is wrong.
 * `lastUsedCounter` is the newest counter already accepted for this person: any code at or before it is
 * refused, so a code seen once (shoulder-surfed, or replayed) can never be used a second time.
 */
export function matchTotp(
  secretBase32: string,
  code: string,
  atMs: number = Date.now(),
  lastUsedCounter: number | null = null
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = totpCounter(atMs);
  const given = Buffer.from(code);
  let matched: number | null = null;
  // Check every step in the window without stopping early, so timing doesn't reveal which one was close
  for (let step = now - TOTP_WINDOW_STEPS; step <= now + TOTP_WINDOW_STEPS; step++) {
    const expected = Buffer.from(hotp(secretBase32, step));
    if (crypto.timingSafeEqual(given, expected) && (lastUsedCounter === null || step > lastUsedCounter)) {
      if (matched === null || step > matched) matched = step;
    }
  }
  return matched;
}

/** The otpauth:// link an authenticator app reads from the setup QR code. */
export function otpauthUri(params: { secret: string; account: string; issuer: string }): string {
  const label = `${encodeURIComponent(params.issuer)}:${encodeURIComponent(params.account)}`;
  const query = new URLSearchParams({
    secret: params.secret,
    issuer: params.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}

// ---- Recovery codes: single-use backup for a lost phone ----

// 32 symbols (no 0/O/1/I), so a random byte maps evenly and codes are easy to read out
const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const RECOVERY_CODE_COUNT = 8;

/** "K7QH2-9XMDP": 10 random symbols (50 bits), shown to the person once. */
export function generateRecoveryCode(): string {
  const bytes = crypto.randomBytes(10);
  let raw = "";
  for (const b of bytes) raw += RECOVERY_ALPHABET[b % 32];
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

/** Dashes, spaces and case don't matter when typing a recovery code. */
export const normaliseRecoveryCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Only this hash is stored, never the code itself; tied to the user so the same code means nothing elsewhere. */
export const hashRecoveryCode = (userId: string, code: string) =>
  crypto.createHash("sha256").update(`recovery:${userId}:${normaliseRecoveryCode(code)}`).digest("hex");
