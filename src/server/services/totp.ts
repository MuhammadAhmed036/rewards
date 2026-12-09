import crypto from "crypto";
import QRCode from "qrcode";
import { and, eq, gt, isNotNull } from "drizzle-orm";
import { db } from "../db";
import { users, verifications } from "../db/schema";
import { assertRateLimit } from "../security/rate-limit";
import { openSecret, sealSecret } from "@/lib/secret-box";
import { CodeError } from "./email-codes";
import {
  RECOVERY_CODE_COUNT,
  generateRecoveryCode,
  generateTotpSecret,
  hashRecoveryCode,
  matchTotp,
  normaliseRecoveryCode,
  otpauthUri,
} from "../auth/totp";

/**
 * Sign-in with an authenticator app (FR-008). Same promise as the emailed code, but the code comes from
 * the person's phone, so it still works if their inbox is the thing that was broken into.
 */

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const challengeKey = (userId: string, challengeId: string) => `totp-login:${userId}:${challengeId}`;
const issuer = () => process.env.NEXT_PUBLIC_APP_NAME || "Loyalty Platform";
const invalid = () => new CodeError("CODE_INVALID", "That code isn't right.");

export async function getTotpStatus(userId: string) {
  const [user] = await db
    .select({ enabledAt: users.totpEnabledAt, hashes: users.totpRecoveryHashes })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return { enabled: Boolean(user?.enabledAt), recoveryCodesLeft: user?.enabledAt ? (user.hashes ?? []).length : 0 };
}

/**
 * Step 1 of turning it on: makes a secret and returns it as a QR code. It does nothing at sign-in until
 * the person proves their app works by typing a code (enableTotp). Starting again replaces an unfinished setup.
 */
export async function beginTotpSetup(userId: string, email: string) {
  const [user] = await db.select({ enabledAt: users.totpEnabledAt }).from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw invalid();
  if (user.enabledAt) throw new CodeError("CODE_INVALID", "An authenticator app is already set up. Turn it off first to set up a new one.");

  const secret = generateTotpSecret();
  await db.update(users).set({ totpSecret: sealSecret(secret), totpLastStep: null }).where(eq(users.id, userId));

  const uri = otpauthUri({ secret, account: email, issuer: issuer() });
  const qrDataUrl = await QRCode.toDataURL(uri, { margin: 1, width: 240, errorCorrectionLevel: "M" });
  return { secret, uri, qrDataUrl };
}

function freshRecoveryCodes(userId: string) {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
  return { codes, hashes: codes.map((c) => hashRecoveryCode(userId, c)) };
}

/** Step 2: the first code from the app switches it on, and hands over the recovery codes (shown only this once). */
export async function enableTotp(userId: string, code: string) {
  await assertRateLimit(`totp-setup:${userId}`, 8, 600, "RATE_LIMITED: Too many wrong codes. Try again in 10 minutes.");
  return db.transaction(async (tx) => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for("update").limit(1);
    if (!user || !user.totpSecret || user.totpEnabledAt) throw new CodeError("CODE_INVALID", "Start the setup again.");

    const counter = matchTotp(openSecret(user.totpSecret), code.trim());
    if (counter === null) throw invalid();

    const { codes, hashes } = freshRecoveryCodes(userId);
    await tx
      .update(users)
      .set({ totpEnabledAt: new Date(), totpLastStep: counter, totpRecoveryHashes: hashes })
      .where(eq(users.id, userId));
    return { recoveryCodes: codes };
  });
}

export async function disableTotp(userId: string) {
  await db
    .update(users)
    .set({ totpSecret: null, totpEnabledAt: null, totpLastStep: null, totpRecoveryHashes: [] })
    .where(eq(users.id, userId));
}

/** Replaces all recovery codes (the old ones stop working). */
export async function regenerateRecoveryCodes(userId: string) {
  const { codes, hashes } = freshRecoveryCodes(userId);
  const updated = await db
    .update(users)
    .set({ totpRecoveryHashes: hashes })
    .where(and(eq(users.id, userId), isNotNull(users.totpEnabledAt)))
    .returning({ id: users.id });
  if (updated.length === 0) throw new CodeError("CODE_INVALID", "Set up an authenticator app first.");
  return { recoveryCodes: codes };
}

/**
 * Called right after the password was accepted. The challenge proves that step happened, so the second
 * step can't be reached with a code alone. It lasts 5 minutes.
 */
export async function startTotpChallenge(userId: string): Promise<string> {
  const challengeId = crypto.randomUUID();
  await db.insert(verifications).values({
    identifier: challengeKey(userId, challengeId),
    value: "totp",
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
  });
  return challengeId;
}

/** Is this challenge one that expects an authenticator code (rather than an emailed one)? */
export async function isTotpChallenge(userId: string, challengeId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: verifications.id })
    .from(verifications)
    .where(and(eq(verifications.identifier, challengeKey(userId, challengeId)), gt(verifications.expiresAt, new Date())))
    .limit(1);
  return Boolean(row);
}

/**
 * Finishes a TOTP sign-in with either the 6-digit app code or a recovery code. A code works once, and
 * after 8 tries in 10 minutes for this account (across any number of sign-in attempts) it stops answering.
 */
export async function verifyTotpLogin(params: { userId: string; challengeId: string; code: string }) {
  await assertRateLimit(`totp-try:${params.userId}`, 8, 600, "RATE_LIMITED: Too many wrong codes. Try again in 10 minutes.");

  const key = challengeKey(params.userId, params.challengeId);
  await db.transaction(async (tx) => {
    const [challenge] = await tx
      .select({ id: verifications.id })
      .from(verifications)
      .where(and(eq(verifications.identifier, key), gt(verifications.expiresAt, new Date())))
      .for("update")
      .limit(1);
    if (!challenge) throw invalid();

    const [user] = await tx.select().from(users).where(eq(users.id, params.userId)).for("update").limit(1);
    if (!user || user.deletedAt || !user.totpSecret || !user.totpEnabledAt) throw invalid();

    const typed = params.code.trim();
    if (/^\d{6}$/.test(typed)) {
      const counter = matchTotp(openSecret(user.totpSecret), typed, Date.now(), user.totpLastStep);
      if (counter === null) throw invalid();
      await tx.update(users).set({ totpLastStep: counter }).where(eq(users.id, user.id));
    } else {
      if (normaliseRecoveryCode(typed).length !== 10) throw invalid();
      const hash = hashRecoveryCode(user.id, typed);
      const hashes = user.totpRecoveryHashes ?? [];
      if (!hashes.includes(hash)) throw invalid();
      await tx
        .update(users)
        .set({ totpRecoveryHashes: hashes.filter((h) => h !== hash) })
        .where(eq(users.id, user.id));
    }
    await tx.delete(verifications).where(eq(verifications.id, challenge.id));
  });
}
