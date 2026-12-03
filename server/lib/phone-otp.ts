// SMS sign-in codes: issue, check, limit. One row per phone number in
// phone_otps, because the person may not have an account yet.
//
// Rules (also what the sign-in screen tells people):
//   - 4 digits, valid 5 minutes, only the newest code works
//   - a new code at most once a minute, and 5 per 15 minutes per number
//   - 5 wrong tries lock the number for 15 minutes
// Only an HMAC of the code is stored, so a database read never reveals one.

import crypto from "crypto";
import { eq, sql } from "drizzle-orm";
import { db } from "../db";
import { phoneOtps } from "@shared/schema";

export const PHONE_CODE_LENGTH = 4;
export const PHONE_CODE_TTL_MS = 5 * 60 * 1000;
export const RESEND_AFTER_MS = 60 * 1000;
const SEND_WINDOW_MS = 15 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 5;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;

export type PhoneOtpErrorCode =
  | "RESEND_TOO_SOON"
  | "TOO_MANY_CODES"
  | "LOCKED"
  | "NO_CODE"
  | "EXPIRED"
  | "WRONG_CODE"
  | "TOO_MANY_ATTEMPTS";

export class PhoneOtpError extends Error {
  constructor(
    public readonly code: PhoneOtpErrorCode,
    public readonly status: number,
    public readonly details: Record<string, number> = {},
  ) {
    super(code);
    this.name = "PhoneOtpError";
  }
}

function hashCode(phone: string, code: string): string {
  const secret = process.env.JWT_SECRET || "";
  return crypto.createHmac("sha256", secret).update(`${phone}:${code}`).digest("hex");
}

function secondsUntil(date: Date, now: Date): number {
  return Math.max(1, Math.ceil((date.getTime() - now.getTime()) / 1000));
}

/**
 * Makes and stores a new code for this number and returns it, or throws a PhoneOtpError.
 * The email sign-in door reuses this with an "email:<address>" key and a longer life.
 */
export async function issuePhoneCode(phone: string, now = new Date(), ttlMs = PHONE_CODE_TTL_MS): Promise<string> {
  const [row] = await db.select().from(phoneOtps).where(eq(phoneOtps.phone, phone));

  if (row?.lockedUntil && row.lockedUntil > now) {
    throw new PhoneOtpError("LOCKED", 429, { retryAfterSeconds: secondsUntil(row.lockedUntil, now) });
  }
  if (row && now.getTime() - row.lastSentAt.getTime() < RESEND_AFTER_MS) {
    const at = new Date(row.lastSentAt.getTime() + RESEND_AFTER_MS);
    throw new PhoneOtpError("RESEND_TOO_SOON", 429, { retryAfterSeconds: secondsUntil(at, now) });
  }
  const windowOpen = row && now.getTime() - row.windowStart.getTime() < SEND_WINDOW_MS;
  const sendCount = windowOpen ? row!.sendCount : 0;
  if (sendCount >= MAX_SENDS_PER_WINDOW) {
    const at = new Date(row!.windowStart.getTime() + SEND_WINDOW_MS);
    throw new PhoneOtpError("TOO_MANY_CODES", 429, { retryAfterSeconds: secondsUntil(at, now) });
  }

  const code = crypto.randomInt(0, 10 ** PHONE_CODE_LENGTH).toString().padStart(PHONE_CODE_LENGTH, "0");
  const values = {
    phone,
    codeHash: hashCode(phone, code),
    expiresAt: new Date(now.getTime() + ttlMs),
    failedAttempts: 0,
    sendCount: sendCount + 1,
    windowStart: windowOpen ? row!.windowStart : now,
    lastSentAt: now,
    lockedUntil: null,
  };
  await db.insert(phoneOtps).values(values).onConflictDoUpdate({ target: phoneOtps.phone, set: values });
  return code;
}

/** Checks a code; on success the code is used up. Throws a PhoneOtpError otherwise. */
export async function checkPhoneCode(phone: string, code: string, now = new Date()): Promise<void> {
  const [row] = await db.select().from(phoneOtps).where(eq(phoneOtps.phone, phone));
  if (!row) throw new PhoneOtpError("NO_CODE", 400);
  if (row.lockedUntil && row.lockedUntil > now) {
    throw new PhoneOtpError("LOCKED", 429, { retryAfterSeconds: secondsUntil(row.lockedUntil, now) });
  }
  if (row.expiresAt <= now) throw new PhoneOtpError("EXPIRED", 400);

  const given = Buffer.from(hashCode(phone, String(code).trim()));
  const stored = Buffer.from(row.codeHash);
  if (given.length === stored.length && crypto.timingSafeEqual(given, stored)) {
    // Delete only the row we checked, so a code issued meanwhile isn't lost.
    await db.delete(phoneOtps).where(sql`${phoneOtps.phone} = ${phone} AND ${phoneOtps.codeHash} = ${row.codeHash}`);
    return;
  }

  // Count the miss atomically so parallel guesses can't each see the old count.
  const [updated] = await db
    .update(phoneOtps)
    .set({ failedAttempts: sql`${phoneOtps.failedAttempts} + 1` })
    .where(eq(phoneOtps.phone, phone))
    .returning({ failedAttempts: phoneOtps.failedAttempts });
  const attempts = updated?.failedAttempts ?? MAX_FAILED_ATTEMPTS;
  if (attempts >= MAX_FAILED_ATTEMPTS) {
    await db
      .update(phoneOtps)
      .set({ lockedUntil: new Date(now.getTime() + LOCK_MS), expiresAt: now })
      .where(eq(phoneOtps.phone, phone));
    throw new PhoneOtpError("TOO_MANY_ATTEMPTS", 429, { retryAfterSeconds: LOCK_MS / 1000 });
  }
  throw new PhoneOtpError("WRONG_CODE", 400, { remainingAttempts: MAX_FAILED_ATTEMPTS - attempts });
}
