// The phone-first sign-up journey (approved demo, 2026-12-02).
//
//   POST /api/auth/phone/send          text a 4-digit code to a Saudi mobile
//   POST /api/auth/phone/verify        check it: signs in, signs up, or (when
//                                      already signed in) adds the number to
//                                      the account
//   POST /api/auth/email/send          email a 4-digit code (the door's
//                                      "Continue with email")
//   POST /api/auth/email/verify        check it: signs in, or signs up an
//                                      account that still needs a phone
//   GET  /api/onboarding/state         where this person is in the journey
//   PUT  /api/onboarding/draft         save what they typed (and their name)
//   POST /api/onboarding/email/send    email a code to the address they typed
//   POST /api/onboarding/email/verify  check it; if the address belongs to an
//                                      older account, the phone moves to that
//                                      account and they are signed in to it
//   POST /api/onboarding/enrich        read their company website
//   POST /api/onboarding/describe      write or rewrite the description (AI)
//   POST /api/onboarding/logo          upload a logo before the company exists
//
// Every account ends up with both a verified phone and a verified email:
//   - signed up by phone: step ② asks for an email (typed + code) or a
//     Google/LinkedIn/Slack account. Until then it holds a placeholder email
//     (shared/signup.ts) and cannot create a company.
//   - signed up by email or Google/LinkedIn/Slack: step ② asks for a phone.
//   - older accounts with no verified phone are sent to add one before the
//     dashboard (client/src/pages/DashboardGuard.tsx).

import type { Express, Response } from "express";
import type multer from "multer";
import crypto from "crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { storage } from "../storage";
import { db } from "../db";
import { users, type User } from "@shared/schema";
import {
  normalizeSaudiMobile,
  formatSaudiMobile,
  placeholderEmailFor,
  isPlaceholderEmail,
  DRAFT_CLIENT_KEYS,
  parseSocialHandle,
  isValidCr,
  isValidSaudiVat,
  toWesternDigits,
  type OnboardingDraft,
} from "@shared/signup";
import { issuePhoneCode, checkPhoneCode, PhoneOtpError, PHONE_CODE_TTL_MS, RESEND_AFTER_MS } from "../lib/phone-otp";
import { getSmsSender, mayRevealDevCode, devSmsChoiceFrom } from "../lib/otp-sender";
import { enrichFromWebsite, EnrichError, writeDescription } from "../lib/company-enrich";
import { ObjectStorageService } from "../objectStorage";
import { sendVerificationOTP } from "../email";
import { attributeSignup } from "../lib/campaigns";
import type { AuthRequest } from "../middleware/auth-types";

type Middleware = (req: AuthRequest, res: Response, next: Function) => unknown;

interface Deps {
  authenticateToken: Middleware;
  generateToken: (payload: { userId: string; activeCompanyId: string | null; roleInCompany: string | null; isAdmin: boolean }) => string;
  upload: multer.Multer;
}

const EMAIL_CODE_LENGTH = 4;
const EMAIL_CODE_TTL_MS = 10 * 60 * 1000;
const EMAIL_MAX_SENDS = 5;
const EMAIL_SEND_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_MAX_FAILED = 5;

const lang = (v: unknown): "ar" | "en" | undefined => (v === "ar" || v === "en" ? v : undefined);

/** The user fields the browser keeps (same shape as /api/auth/me, plus phone sign-in fields). */
export function publicUser(user: User, language?: "ar" | "en") {
  return {
    id: user.id,
    username: user.username,
    email: isPlaceholderEmail(user.email) ? "" : user.email,
    name: user.name,
    isAdmin: user.isAdmin,
    profilePictureUrl: user.profilePictureUrl,
    jobTitle: user.jobTitle,
    timezone: user.timezone,
    linkedinUrl: user.linkedinUrl,
    phoneNumber: user.phoneNumber,
    language: language || user.language || "en",
    emailVerified: isPlaceholderEmail(user.email) ? false : user.emailVerified,
    otpVerified: user.otpVerified,
    loginPhone: user.loginPhone ?? null,
    phoneVerified: user.phoneVerified,
    needsEmail: isPlaceholderEmail(user.email),
  };
}

function companyView(uc: Awaited<ReturnType<typeof storage.getUserCompanies>>[number]) {
  return {
    id: uc.company.id,
    name: uc.company.name,
    slug: uc.company.slug,
    legalName: uc.company.legalName,
    crNumber: uc.company.crNumber,
    vatNumber: uc.company.vatNumber,
    city: uc.company.city,
    category: uc.company.category,
    accountType: uc.company.accountType,
    verificationStatus: uc.company.verificationStatus,
    onboardingState: uc.company.onboardingState,
    rejectionReason: uc.company.rejectionReason || null,
    role: uc.roleInCompany,
    profile: uc.profile || null,
  };
}

/** A fresh session for this user: token, user, active company, all companies. */
async function sessionFor(user: User, generateToken: Deps["generateToken"], language?: "ar" | "en") {
  const userCompanies = await storage.getUserCompanies(user.id);
  const roleOrder: Record<string, number> = { owner: 4, admin: 3, member: 2, viewer: 1 };
  const sorted = [...userCompanies].sort((a, b) => (roleOrder[b.roleInCompany] || 0) - (roleOrder[a.roleInCompany] || 0));
  const active = sorted[0];
  return {
    token: generateToken({
      userId: user.id,
      activeCompanyId: active?.companyId || null,
      roleInCompany: active?.roleInCompany || null,
      isAdmin: user.isAdmin,
    }),
    user: publicUser(user, language),
    activeCompany: active ? companyView(active) : null,
    companies: userCompanies.map(companyView),
  };
}

/** The signed-in user id from the Authorization header, if there is a valid one. */
function optionalUserId(req: AuthRequest): string | null {
  const token = req.headers["authorization"]?.split(" ")[1];
  if (!token || !process.env.JWT_SECRET) return null;
  try {
    return (jwt.verify(token, process.env.JWT_SECRET) as { userId?: string }).userId ?? null;
  } catch {
    return null;
  }
}

function sendOtpError(res: Response, err: PhoneOtpError) {
  return res.status(err.status).json({ code: err.code, message: err.code, ...err.details });
}

function draftOf(user: User): OnboardingDraft {
  const d = user.onboardingDraft;
  return d && typeof d === "object" && !Array.isArray(d) ? (d as OnboardingDraft) : {};
}

/**
 * A phone-only account has just proved an email: a typed address plus its
 * emailed code, or a Google/LinkedIn/Slack sign-in.
 *   - The address already has an account (an older email-and-password one, or
 *     a social one): the number moves there and they continue as that account
 *     ("merged"). The phone-only account stays behind empty, with no number
 *     and no company.
 *   - Otherwise the address becomes this account's email ("verified").
 */
async function attachVerifiedEmail(
  user: User,
  email: string,
  draft: OnboardingDraft,
  cleared: Record<string, unknown> = {},
): Promise<{ mode: "merged" | "verified"; user: User }> {
  const owner = await storage.getUserByEmailInsensitive(email);
  if (owner && owner.id !== user.id) {
    const phone = user.loginPhone;
    const merged = await db.transaction(async (tx) => {
      await tx.update(users).set({ ...cleared, loginPhone: null, phoneVerified: false, onboardingDraft: draft } as any).where(eq(users.id, user.id));
      const [o] = await tx.update(users).set({
        ...(phone ? { loginPhone: phone, phoneVerified: true } : {}),
        ...(owner.phoneNumber || !phone ? {} : { phoneNumber: formatSaudiMobile(phone) }),
        emailVerified: true,
        otpVerified: true,
        // What they already chose in the journey carries over to the account.
        onboardingDraft: { ...draftOf(owner), ...draft },
      } as any).where(eq(users.id, owner.id)).returning();
      return o;
    });
    return { mode: "merged", user: merged };
  }
  const updated = await storage.updateUser(user.id, {
    ...cleared,
    email: email.toLowerCase(),
    emailVerified: true,
    onboardingDraft: draft,
  } as any);
  return { mode: "verified", user: updated };
}

/**
 * Google/LinkedIn/Slack pressed on step ② by someone who signed up by phone:
 * their social email becomes the account's email (or takes them to the older
 * account that owns it). Returns a fresh session, or null when this account
 * already has a real email, so the caller signs in as usual.
 */
export async function linkSocialEmailToPhoneAccount(
  userId: string,
  email: string,
  generateToken: Deps["generateToken"],
  language?: "ar" | "en",
) {
  const user = await storage.getUser(userId);
  if (!user || !isPlaceholderEmail(user.email)) return null;
  const { pendingEmail: _unused, ...draft } = draftOf(user);
  const linked = await attachVerifiedEmail(user, email, draft);
  return { mode: linked.mode, ...(await sessionFor(linked.user, generateToken, language)) };
}

async function getUserByLoginPhone(phone: string): Promise<User | undefined> {
  const [u] = await db.select().from(users).where(eq(users.loginPhone, phone));
  return u;
}

/** Cleans what the browser sent for the draft; unknown keys are dropped. */
function cleanDraftPatch(body: any): OnboardingDraft {
  const out: Record<string, unknown> = {};
  for (const key of DRAFT_CLIENT_KEYS) {
    if (!(key in (body || {}))) continue;
    const v = body[key];
    switch (key) {
      case "accountType":
        if (v === "company" || v === "individual") out[key] = v;
        break;
      case "noWebsite":
        out[key] = v === true;
        break;
      case "linkedin":
      case "x":
        out[key] = v ? parseSocialHandle(key === "x" ? "x" : "linkedin", v) : null;
        break;
      case "crNumber":
      case "vatNumber":
        if (typeof v === "string") out[key] = toWesternDigits(v).replace(/\D/g, "").slice(0, 15);
        break;
      default:
        if (v === null) out[key] = null;
        else if (typeof v === "string") out[key] = v.slice(0, key === "bio" ? 1000 : 300);
    }
  }
  return out as OnboardingDraft;
}

export function registerSignupJourneyRoutes(app: Express, { authenticateToken, generateToken, upload }: Deps) {
  // ------------------------------------------------------------------ phone
  app.post("/api/auth/phone/send", async (req: AuthRequest, res) => {
    try {
      const phone = normalizeSaudiMobile(req.body?.phone);
      if (!phone) return res.status(400).json({ code: "INVALID_PHONE", message: "Enter a Saudi mobile number starting with 05." });

      // Adding a number to an account: refuse one that already signs in to
      // someone else before texting it.
      const signedInId = optionalUserId(req);
      if (signedInId) {
        const me = await storage.getUser(signedInId);
        if (me && !me.otpVerified) {
          return res.status(403).json({ code: "OTP_REQUIRED", message: "Please verify the code we emailed you before continuing.", requiresOtp: true });
        }
        const owner = await getUserByLoginPhone(phone);
        if (owner && owner.id !== signedInId) {
          return res.status(409).json({ code: "PHONE_TAKEN", message: "This number already belongs to another Bid account." });
        }
      }

      const sender = getSmsSender(devSmsChoiceFrom(req.headers["x-dev-sms"]));
      if (!sender) return res.status(503).json({ code: "SMS_NOT_CONFIGURED", message: "Sign-in by SMS is not available yet." });

      const code = await issuePhoneCode(phone);
      await sender.sendCode(phone, code, lang(req.body?.language) || "ar");
      res.json({
        sent: true,
        phone,
        expiresInSeconds: PHONE_CODE_TTL_MS / 1000,
        resendInSeconds: RESEND_AFTER_MS / 1000,
        ...(mayRevealDevCode(sender) ? { devCode: code } : {}),
      });
    } catch (err) {
      if (err instanceof PhoneOtpError) return sendOtpError(res, err);
      console.error("[phone] send failed:", err);
      res.status(500).json({ code: "SEND_FAILED", message: "Could not send the code. Try again." });
    }
  });

  app.post("/api/auth/phone/verify", async (req: AuthRequest, res) => {
    try {
      const phone = normalizeSaudiMobile(req.body?.phone);
      const code = typeof req.body?.code === "string" ? toWesternDigits(req.body.code).trim() : "";
      if (!phone || !/^\d{4}$/.test(code)) return res.status(400).json({ code: "WRONG_CODE", message: "WRONG_CODE" });
      const language = lang(req.body?.language);

      await checkPhoneCode(phone, code);

      // 1. Signed in already (Google/LinkedIn/Slack, or an older account): add the number.
      const signedInId = optionalUserId(req);
      if (signedInId) {
        const me = await storage.getUser(signedInId);
        // Only a FULLY signed-in session may add a number. A password login
        // gets its token before the emailed code is entered; letting that
        // half-session add a phone would let someone with only the password
        // add their own number and then sign in by SMS, skipping the email code.
        if (me && !me.otpVerified) {
          return res.status(403).json({ code: "OTP_REQUIRED", message: "Please verify the code we emailed you before continuing.", requiresOtp: true });
        }
        if (me) {
          const owner = await getUserByLoginPhone(phone);
          if (owner && owner.id !== me.id) {
            return res.status(409).json({ code: "PHONE_TAKEN", message: "This number already belongs to another Bid account." });
          }
          const updated = await storage.updateUser(me.id, {
            loginPhone: phone,
            phoneVerified: true,
            ...(me.phoneNumber ? {} : { phoneNumber: formatSaudiMobile(phone) }),
          } as any);
          return res.json({ mode: "attached", ...(await sessionFor(updated, generateToken, language)) });
        }
      }

      // 2. A number we know: sign in. The SMS code is the sign-in factor.
      const existing = await getUserByLoginPhone(phone);
      if (existing) {
        const updated = await storage.updateUser(existing.id, {
          otpVerified: true,
          ...(language && language !== existing.language ? { language } : {}),
        } as any);
        return res.json({ mode: "signed_in", isNewUser: false, ...(await sessionFor(updated, generateToken, language)) });
      }

      // 3. A new number: create the account now, with a placeholder email.
      let created: User;
      try {
        created = await storage.createUser({
          username: `u_${crypto.randomBytes(5).toString("hex")}`,
          email: placeholderEmailFor(crypto.randomUUID()),
          password: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10),
          name: "",
          isAdmin: false,
          emailVerified: false,
          otpVerified: true,
          loginPhone: phone,
          phoneVerified: true,
          phoneNumber: formatSaudiMobile(phone),
          language: language || "ar",
        } as any);
      } catch (err: any) {
        // Two verifies for the same number at once: the other one won; sign in to it.
        if (err?.code === "23505") {
          const winner = await getUserByLoginPhone(phone);
          if (winner) return res.json({ mode: "signed_in", isNewUser: false, ...(await sessionFor(winner, generateToken, language)) });
        }
        throw err;
      }
      await attributeSignup(created.id, req.body?.attribution, "phone");
      res.json({ mode: "signed_up", isNewUser: true, ...(await sessionFor(created, generateToken, language)) });
    } catch (err) {
      if (err instanceof PhoneOtpError) return sendOtpError(res, err);
      console.error("[phone] verify failed:", err);
      res.status(500).json({ code: "VERIFY_FAILED", message: "Could not check the code. Try again." });
    }
  });

  // ------------------------------------------------------------------ email door
  // "Continue with email" on the sign-in door. Codes live in phone_otps under
  // an "email:<address>" key, so the same limits apply (once a minute, 5 per
  // 15 minutes, 5 wrong tries lock it) without a new table.
  const emailKey = (email: string) => `email:${email}`;
  const readEmail = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
  const validEmail = (email: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 200 && !isPlaceholderEmail(email);

  app.post("/api/auth/email/send", async (req: AuthRequest, res) => {
    try {
      const email = readEmail(req.body?.email);
      if (!validEmail(email)) return res.status(400).json({ code: "INVALID_EMAIL", field: "email", message: "Enter a valid email address." });
      const language = lang(req.body?.language) || "ar";
      const code = await issuePhoneCode(emailKey(email), new Date(), EMAIL_CODE_TTL_MS);

      // Local development prints the code instead of emailing it (DEV_SEND_EMAIL=1 sends).
      const printedToLog = process.env.NODE_ENV === "development" && process.env.DEV_SEND_EMAIL !== "1";
      if (printedToLog) {
        console.log(`[email:dev] sign-in code for ${email}: ${code}`);
      } else {
        const known = await storage.getUserByEmailInsensitive(email);
        await sendVerificationOTP({ email, otp: code, recipientName: known?.name || "", language });
      }
      res.json({
        sent: true,
        email,
        expiresInSeconds: EMAIL_CODE_TTL_MS / 1000,
        resendInSeconds: RESEND_AFTER_MS / 1000,
        ...(printedToLog ? { devCode: code } : {}),
      });
    } catch (err) {
      if (err instanceof PhoneOtpError) return sendOtpError(res, err);
      console.error("[email-door] send failed:", err);
      res.status(500).json({ code: "SEND_FAILED", message: "Could not send the code. Try again." });
    }
  });

  app.post("/api/auth/email/verify", async (req: AuthRequest, res) => {
    try {
      const email = readEmail(req.body?.email);
      const code = typeof req.body?.code === "string" ? toWesternDigits(req.body.code).trim() : "";
      if (!validEmail(email) || !/^\d{4}$/.test(code)) return res.status(400).json({ code: "WRONG_CODE", message: "WRONG_CODE" });
      const language = lang(req.body?.language);

      await checkPhoneCode(emailKey(email), code);

      // A known address: sign in. The emailed code is the sign-in factor.
      const existing = await storage.getUserByEmailInsensitive(email);
      if (existing) {
        const updated = await storage.updateUser(existing.id, {
          otpVerified: true,
          emailVerified: true,
          ...(language && language !== existing.language ? { language } : {}),
        } as any);
        return res.json({ mode: "signed_in", isNewUser: false, ...(await sessionFor(updated, generateToken, language)) });
      }

      // A new address: create the account. Step ② then asks for their phone.
      let created: User;
      try {
        created = await storage.createUser({
          username: email.split("@")[0].replace(/[^a-z0-9]/g, "").slice(0, 20) + "_" + crypto.randomBytes(3).toString("hex"),
          email,
          password: await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10),
          name: "",
          isAdmin: false,
          emailVerified: true,
          otpVerified: true,
          language: language || "ar",
        } as any);
      } catch (err: any) {
        // Two verifies for the same address at once: the other one won; sign in to it.
        if (err?.code === "23505") {
          const winner = await storage.getUserByEmailInsensitive(email);
          if (winner) return res.json({ mode: "signed_in", isNewUser: false, ...(await sessionFor(winner, generateToken, language)) });
        }
        throw err;
      }
      await attributeSignup(created.id, req.body?.attribution, "email");
      res.json({ mode: "signed_up", isNewUser: true, ...(await sessionFor(created, generateToken, language)) });
    } catch (err) {
      if (err instanceof PhoneOtpError) return sendOtpError(res, err);
      console.error("[email-door] verify failed:", err);
      res.status(500).json({ code: "VERIFY_FAILED", message: "Could not check the code. Try again." });
    }
  });

  // ------------------------------------------------------------ journey state
  app.get("/api/onboarding/state", authenticateToken, async (req: AuthRequest, res) => {
    const user = await storage.getUser(req.auth!.userId);
    if (!user) return res.status(404).json({ message: "User not found" });
    const draft = draftOf(user);
    const { pendingEmail: _hidden, ...visibleDraft } = draft;
    res.set("Cache-Control", "private, no-store");
    res.json({ user: publicUser(user), draft: visibleDraft });
  });

  app.put("/api/onboarding/draft", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      const patch = cleanDraftPatch(req.body?.draft);
      const name = typeof req.body?.name === "string" ? req.body.name.trim().replace(/\s+/g, " ").slice(0, 80) : undefined;
      if (name !== undefined && name.length < 2) return res.status(400).json({ code: "NAME_REQUIRED", field: "name", message: "Enter your name." });
      const draft = { ...draftOf(user), ...patch };
      const updated = await storage.updateUser(user.id, { onboardingDraft: draft, ...(name ? { name } : {}) } as any);
      const { pendingEmail: _hidden, ...visibleDraft } = draft;
      res.json({ user: publicUser(updated), draft: visibleDraft });
    } catch (err) {
      console.error("[onboarding] draft save failed:", err);
      res.status(500).json({ message: "Could not save" });
    }
  });

  // ------------------------------------------------------------------ email
  app.post("/api/onboarding/email/send", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      if (!isPlaceholderEmail(user.email)) return res.status(400).json({ code: "EMAIL_ALREADY_SET", message: "Your email is already confirmed." });

      const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200 || isPlaceholderEmail(email)) {
        return res.status(400).json({ code: "INVALID_EMAIL", field: "email", message: "Enter a valid email address." });
      }

      const now = new Date();
      const windowStart = user.otpSendWindowStart ? new Date(user.otpSendWindowStart) : null;
      const windowOpen = windowStart && now.getTime() - windowStart.getTime() < EMAIL_SEND_WINDOW_MS;
      const sendCount = windowOpen ? user.otpSendCount || 0 : 0;
      if (sendCount >= EMAIL_MAX_SENDS) return res.status(429).json({ code: "TOO_MANY_CODES", message: "TOO_MANY_CODES" });

      const code = crypto.randomInt(0, 10 ** EMAIL_CODE_LENGTH).toString().padStart(EMAIL_CODE_LENGTH, "0");
      const language = lang(req.body?.language) || (user.language as "ar" | "en") || "ar";
      await storage.updateUser(user.id, {
        emailVerificationCode: code,
        emailVerificationExpiry: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
        otpSendCount: sendCount + 1,
        otpSendWindowStart: windowOpen ? windowStart! : now,
        otpFailedAttempts: 0,
        otpLockedUntil: null,
        onboardingDraft: { ...draftOf(user), pendingEmail: email },
      } as any);

      // Local development prints the code instead of emailing it, so test
      // sign-ups never send mail to made-up addresses (DEV_SEND_EMAIL=1 sends).
      const printedToLog = process.env.NODE_ENV === "development" && process.env.DEV_SEND_EMAIL !== "1";
      if (printedToLog) {
        console.log(`[email:dev] code for ${email}: ${code}`);
      } else {
        await sendVerificationOTP({ email, otp: code, recipientName: user.name || "", language });
      }
      res.json({
        sent: true,
        email,
        expiresInSeconds: EMAIL_CODE_TTL_MS / 1000,
        resendInSeconds: 60,
        ...(printedToLog ? { devCode: code } : {}),
      });
    } catch (err) {
      console.error("[onboarding] email send failed:", err);
      res.status(500).json({ code: "SEND_FAILED", message: "Could not send the code. Try again." });
    }
  });

  app.post("/api/onboarding/email/verify", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });
      const code = typeof req.body?.code === "string" ? toWesternDigits(req.body.code).trim() : "";
      const pending = draftOf(user).pendingEmail;
      const now = new Date();

      if (user.otpLockedUntil && now < new Date(user.otpLockedUntil)) {
        return res.status(429).json({ code: "LOCKED", retryAfterSeconds: Math.ceil((new Date(user.otpLockedUntil).getTime() - now.getTime()) / 1000) });
      }
      if (!pending || !user.emailVerificationCode || !user.emailVerificationExpiry) return res.status(400).json({ code: "NO_CODE" });
      if (now > new Date(user.emailVerificationExpiry)) return res.status(400).json({ code: "EXPIRED" });
      const given = Buffer.from(code);
      const stored = Buffer.from(user.emailVerificationCode);
      if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
        const attempts = (user.otpFailedAttempts || 0) + 1;
        if (attempts >= EMAIL_MAX_FAILED) {
          await storage.updateUser(user.id, {
            otpFailedAttempts: attempts,
            otpLockedUntil: new Date(now.getTime() + 15 * 60 * 1000),
            emailVerificationCode: null,
            emailVerificationExpiry: null,
          } as any);
          return res.status(429).json({ code: "TOO_MANY_ATTEMPTS", retryAfterSeconds: 900 });
        }
        await storage.updateUser(user.id, { otpFailedAttempts: attempts } as any);
        return res.status(400).json({ code: "WRONG_CODE", remainingAttempts: EMAIL_MAX_FAILED - attempts });
      }

      const { pendingEmail: _used, ...restDraft } = draftOf(user);
      const cleared = {
        emailVerificationCode: null,
        emailVerificationExpiry: null,
        otpFailedAttempts: 0,
        otpLockedUntil: null,
      };
      const language = lang(req.body?.language);

      const linked = await attachVerifiedEmail(user, pending, restDraft, cleared);
      if (linked.mode === "merged") return res.json({ mode: "merged", ...(await sessionFor(linked.user, generateToken, language)) });
      res.json({ mode: "verified", user: publicUser(linked.user, language) });
    } catch (err: any) {
      if (err?.code === "23505") return res.status(409).json({ code: "EMAIL_TAKEN", message: "This email was just used by another account." });
      console.error("[onboarding] email verify failed:", err);
      res.status(500).json({ code: "VERIFY_FAILED", message: "Could not check the code. Try again." });
    }
  });

  // ---------------------------------------------------------------- company
  app.post("/api/onboarding/enrich", authenticateToken, async (req: AuthRequest, res) => {
    const language = lang(req.body?.language) || "ar";
    try {
      const result = await enrichFromWebsite(req.body?.website, language);
      let logoUrl: string | null = null;
      if (result.logo) {
        try {
          const saved = await new ObjectStorageService().uploadPublicFile({
            buffer: result.logo.buffer,
            folder: "company-logos",
            filename: `logo.${result.logo.ext}`,
            contentType: result.logo.contentType,
          });
          logoUrl = saved.url;
        } catch (err) {
          console.error("[enrich] logo save failed:", (err as Error).message);
        }
      }
      res.json({
        website: result.website,
        name: result.name,
        description: result.description,
        logoUrl,
        linkedin: result.linkedin,
        x: result.x,
      });
    } catch (err) {
      if (err instanceof EnrichError) {
        return res.status(err.code === "INVALID_URL" ? 400 : 422).json({ code: err.code, message: err.code });
      }
      console.error("[enrich] failed:", err);
      res.status(422).json({ code: "UNREACHABLE", message: "UNREACHABLE" });
    }
  });

  app.post("/api/onboarding/describe", authenticateToken, async (req: AuthRequest, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 120) : "";
    if (name.length < 2) return res.status(400).json({ code: "NAME_REQUIRED", message: "Enter the company name first." });
    const description = await writeDescription({
      name,
      current: typeof req.body?.current === "string" ? req.body.current : null,
      language: lang(req.body?.language) || "ar",
    });
    if (!description) return res.status(503).json({ code: "AI_UNAVAILABLE", message: "Couldn't write a description right now." });
    res.json({ description });
  });

  app.post("/api/onboarding/logo", authenticateToken, upload.single("file"), async (req: AuthRequest, res) => {
    try {
      const file = (req as any).file;
      const allowed: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };
      if (!file || !allowed[file.mimetype]) return res.status(400).json({ code: "INVALID_FILE", message: "Upload a JPG, PNG or WebP image." });
      if (file.size > 5 * 1024 * 1024) return res.status(400).json({ code: "FILE_TOO_LARGE", message: "The logo must be under 5 MB." });
      const saved = await new ObjectStorageService().uploadPublicFile({
        buffer: file.buffer,
        folder: "company-logos",
        filename: `logo.${allowed[file.mimetype]}`,
        contentType: file.mimetype,
      });
      res.json({ url: saved.url });
    } catch (err) {
      console.error("[onboarding] logo upload failed:", err);
      res.status(500).json({ message: "Could not upload the logo." });
    }
  });
}

/** Checks the CR/VAT pair the journey submits with the company. Exported for the company route. */
export function journeyLegalProblem(crNumber: unknown, vatNumber: unknown): { field: string; code: string } | null {
  if (crNumber !== undefined && (typeof crNumber !== "string" || !isValidCr(crNumber))) return { field: "crNumber", code: "INVALID_CR" };
  if (vatNumber !== undefined && vatNumber !== null && vatNumber !== "" && (typeof vatNumber !== "string" || !isValidSaudiVat(vatNumber))) {
    return { field: "vatNumber", code: "INVALID_VAT" };
  }
  return null;
}
