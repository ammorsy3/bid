import type { Express, Request, Response } from "express";
import { createServer, type Server } from "http";
import crypto from "crypto";
import { storage } from "./storage";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import multer from "multer";
import {
  registerUserSchema,
  createCompanySchema,
  updateCompanyProfileSchema,
  createTenderSchema,
  createOfferSchema,
  createJoinRequestSchema,
  createTenderTemplateSchema,
  createMembershipRequestSchema,
  decideMembershipRequestSchema,
  inviteByEmailSchema,
  VENDOR_CATEGORIES,
  ACCOUNT_TYPES,
  type AccountType,
  type Company,
  type CompanyProfile,
} from "@shared/schema";
import { getEmailDomain, isPublicEmailDomain } from "./publicEmailDomains";
import { generateJoinCode, marketplaceAudienceFor, gateWhatsappVisibility } from "./lib/individual-sourcing";
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";
import { getObjectAclPolicy, getObjectProvenance, publishCompanyObject } from "./objectAcl";
import { referenceIsTrusted, attachProblem } from "./lib/object-provenance";
import { contactProblem } from "@shared/whatsapp";
import { lockedSpecChanges } from "@shared/tender-spec-lock";
import { StructuredRequestError } from "./lib/structured-request";
import { notifyRequesterOfProposal } from "./lib/proposal-notifications";
import { offerPrice, offerPriceContext } from "@shared/offer-price";
import { ItemsLockedError, SpecLockedError } from "./lib/items-lock";
import { registerCopilotRoutes } from "./ai/copilot";
import { registerCopilotV1Routes } from "./routes/v1/copilot";
import { registerWebhookAdapter } from "./routes/integrations/webhook";
import { registerMcpAdapter } from "./routes/integrations/mcp";
import { registerIntegrationsAdminRoutes } from "./routes/settings/integrations";
import { registerMarketingRoutes } from "./routes/marketing";
import { registerContactSalesRoutes } from "./routes/contact-sales";
import { registerBillingRoutes } from "./routes/billing";
import { registerCompanyVerificationRoutes, sendVerificationError } from "./routes/company-verification";
import { registerAdminPlanRoutes } from "./routes/admin-plans";
import { registerTenderItemRoutes } from "./routes/tender-items";
import { registerRfqPricingRoutes } from "./routes/rfq-pricing";
import { registerOfferingRoutes } from "./routes/offerings";
import { registerSignupJourneyRoutes, journeyLegalProblem, publicUser, linkSocialEmailToPhoneAccount } from "./routes/signup-journey";
import { isPlaceholderEmail, parseSocialHandle, socialUrl } from "@shared/signup";
import { initialVendorStatus } from "./lib/offering-store";
import { requireVendorRegistration } from "./lib/vendor-gate";
import { verificationStore, type VerificationDetailsPatch } from "./lib/company-verification-store";
import { CR_NUMBER_PATTERN, isUploadObjectPath, isVerificationDocumentType } from "@shared/company-verification";
import { sendPlanRequired, assertFeature, assertSeatAvailable, requireFeature, PlanRequiredError } from "./lib/entitlements";
import { attributeSignup } from "./lib/campaigns";
import { normalizeEmail } from "./lib/email-address";
import { tenderForAudience } from "./lib/tender-audience";
import { resolveTenderReadGrant, resolveSubmissionEligibility } from "./lib/tender-access";
import { findOfferFileProblem } from "./lib/offer-files";
import { trustedOfferProposalText } from "./lib/offer-file-extraction";
import { checkBrandAssetReference, classifyBrandValue, type BrandAssetCheck } from "./lib/brand-assets";
import { createCompanyWithOnboardingFiles, OnboardingFileError, type OnboardingDocument } from "./lib/company-onboarding";
import { assertTenderFilesAllowed, TenderFileError } from "./lib/tender-files";
import { db } from "./db";
import { rateLimiter } from "./middleware/rate-limit";
import {
  sendOfferDecisionNotification,
  sendAwardNotification,
  sendNegotiationActionNotification,
  sendTenderStatusNotification,
  sendTenderCreatedNotification,
  sendTenderClosedToVendorsNotification,
  sendTenderQuestionNotification,
  sendTenderAnswerNotification,
  sendCompanyVerificationNotification,
  sendMarketplaceTenderNotification,
  sendJoinRequestNotification,
  sendJoinRequestDecisionNotification,
  sendMembershipRequestNotification,
  sendMembershipDecisionNotification,
  sendVerificationOTP,
  sendTeamInviteEmail,
  sendTenderInvitationEmail,
  sendPasswordResetEmail,
} from "./email";
import {
  getOpenAIConfig,
  translateTexts,
  suggestTenderCategory,
  suggestTenderDescription,
  buildTenderTranslation,
} from "./lib/tender-ai";
import {
  launchTenderFromPayload,
  CompanyNotVerifiedError,
  MarketplaceValidationError,
  TenderContactError,
} from "./lib/launch-tender";

// Configure multer for file uploads (memory storage)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16) {
  throw new Error(
    "JWT_SECRET env var is required and must be at least 16 characters",
  );
}
const JWT_SECRET = process.env.JWT_SECRET;

// ============================================================================
// TYPE DEFINITIONS
// ============================================================================

import type { JWTPayload, AuthContext, AuthRequest } from "./middleware/auth-types";
import { respondToAuthError, isTokenVerificationError } from "./middleware/auth-errors";

// ============================================================================
// MIDDLEWARE - AUTHENTICATION & AUTHORIZATION
// ============================================================================

// Routes a signed-in but not-yet-OTP-verified user may still reach. Everything
// else is refused until the code is confirmed — see the check in
// authenticateToken below.
//
//   /api/auth/me           the client calls this on every load; a failure here
//                          wipes the stored token and bounces the user to the
//                          login page instead of the code screen.
//   send-otp / verify-otp  the code screen itself.
//   change-email           the "wrong address?" escape hatch on that screen.
const OTP_EXEMPT_PATHS = new Set([
  "/api/auth/me",
  "/api/auth/send-otp",
  "/api/auth/verify-otp",
  "/api/auth/change-email",
]);

// Middleware: Authenticate JWT and attach auth context
const authenticateToken = async (req: AuthRequest, res: Response, next: Function) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ message: 'Access token required' });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET) as JWTPayload;
    
    // Verify user exists
    const user = await storage.getUser(payload.userId);
    if (!user) {
      return res.status(403).json({ message: 'User not found' });
    }

    // Second factor, enforced server-side. Login hands out a token before the
    // emailed code is entered, and the code screen lives in the browser — so
    // without this check the code is decoration: anyone holding the password
    // could skip the screen and call the API with that token directly.
    if (!user.otpVerified && !OTP_EXEMPT_PATHS.has(req.path)) {
      return res.status(403).json({
        message: 'Please verify the code we emailed you before continuing.',
        requiresOtp: true,
      });
    }

    // Attach auth context
    req.auth = {
      userId: payload.userId,
      activeCompanyId: payload.activeCompanyId,
      roleInCompany: payload.roleInCompany,
      isAdmin: user.isAdmin
    };

    // Last-seen tracking. This used to drive the Discovery "active in last 30
    // days" cutoff; Discovery is gone, but lastLoginAt is still worth keeping as
    // general activity data. Throttled to once per hour per user to avoid a
    // write on every request.
    const ONE_HOUR_MS = 60 * 60 * 1000;
    if (!user.lastLoginAt || Date.now() - new Date(user.lastLoginAt).getTime() > ONE_HOUR_MS) {
      storage.updateUser(user.id, {
        lastLoginAt: new Date(),
      }).catch((err) => console.error('[Activity] Failed to update lastLoginAt:', err));
    }

    next();
  } catch (error) {
    // Bad/expired token -> 403 "Invalid token". A database or other server
    // failure -> 503, so a short outage never reads as an invalid session.
    return respondToAuthError(res, error);
  }
};

// Middleware: Require active company context.
//
// The company id and role arrive inside the JWT, which is valid for seven days
// and is never re-issued when the underlying membership changes. Trusting it
// meant a removed team member kept full access to their old company's tenders
// and bids for up to a week, and a demoted admin kept admin powers for the same
// period. So the membership is re-read here, and the live role overwrites
// whatever the token claimed — every inline `req.auth.roleInCompany` check
// further down now reads the current value.
const requireCompanyContext = async (req: AuthRequest, res: Response, next: Function) => {
  if (!req.auth?.activeCompanyId) {
    return res.status(400).json({
      message: 'No active company. Please select a company first.',
      requiresCompany: true
    });
  }

  // Express 4 does not catch a rejected promise from async middleware: the
  // request would hang rather than fail. Answer explicitly instead.
  try {
    const currentRole = await storage.getUserRoleInCompany(
      req.auth.userId,
      req.auth.activeCompanyId,
    );
    if (!currentRole) {
      return res.status(403).json({
        message: 'You no longer have access to this company',
        requiresCompany: true,
      });
    }
    req.auth.roleInCompany = currentRole;
  } catch (error) {
    console.error('requireCompanyContext membership check failed:', error);
    return res.status(500).json({ message: 'Server error' });
  }

  next();
};

// Middleware: Require the active company to be verified.
// Used to gate actions that need legal verification (creating tenders,
// submitting offers). Frontend should route the user to the verification
// form on receiving `requiresVerification: true`.
// Individual and team workspaces bypass legal verification entirely.
const requireVerifiedCompany = async (req: AuthRequest, res: Response, next: Function) => {
  if (!req.auth?.activeCompanyId) {
    return res.status(400).json({
      message: 'No active company. Please select a company first.',
      requiresCompany: true,
    });
  }
  const company = await storage.getCompany(req.auth.activeCompanyId);
  if (!company) {
    return res.status(404).json({ message: 'Company not found' });
  }
  // Individual and team workspaces are not subject to CR/VAT verification.
  //
  // ─── TEMPORARY: auto-verification (see below before changing) ──────────────
  // There are TWO mechanisms exempting individuals and teams, and they must be
  // removed together:
  //
  //   (A) this bypass — skips the check by account type. Leaves no trace;
  //       deleting these lines changes behaviour immediately.
  //   (B) `initialVerificationStatus` at workspace creation (search this file
  //       for it) — stamps verificationStatus='verified' into the ROW. This one
  //       persists: removing the code later does NOT un-verify accounts already
  //       stamped.
  //
  // Both exist because there is currently no lawful way to verify an individual
  // (companies have a CR number and documents; individuals do not). The
  // "Verified" badge on individual profiles reads (B).
  //
  // WHEN REAL VERIFICATION FOR INDIVIDUALS/TEAMS EXISTS, all three are required:
  //   1. delete this bypass,
  //   2. delete (B) so new workspaces start unverified,
  //   3. run a migration resetting existing individual/team rows to
  //      'not_verified' — otherwise every pre-existing account keeps a
  //      "verified" claim it never earned.
  // Doing only 1 and 2 leaves the database asserting something untrue.
  // ───────────────────────────────────────────────────────────────────────────
  if (company.accountType !== 'company' && company.accountType !== undefined) {
    return next();
  }
  if (company.verificationStatus !== 'verified') {
    return res.status(403).json({
      message: 'Your company must be verified before you can perform this action.',
      requiresVerification: true,
      verificationStatus: company.verificationStatus,
    });
  }
  next();
};

// Middleware: Require admin access (platform-level)
const requireAdmin = (req: AuthRequest, res: Response, next: Function) => {
  if (!req.auth?.isAdmin) {
    return res.status(403).json({ message: 'Admin access required' });
  }
  next();
};

// Middleware: Throttle a per-user action to at most once per minute (in-memory,
// good enough for a single-process cost-control guard on paid AI calls).
const SUGGEST_DESCRIPTION_MIN_INTERVAL_MS = 60 * 1000;
const suggestDescriptionLastRequestAt = new Map<string, number>();
const suggestDescriptionRateLimit = (req: AuthRequest, res: Response, next: Function) => {
  const userId = req.auth?.userId;
  if (!userId) return next();

  const now = Date.now();
  const last = suggestDescriptionLastRequestAt.get(userId);
  if (last && now - last < SUGGEST_DESCRIPTION_MIN_INTERVAL_MS) {
    const retryAfterSeconds = Math.ceil((SUGGEST_DESCRIPTION_MIN_INTERVAL_MS - (now - last)) / 1000);
    res.set('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({
      message: 'Please wait a moment before generating another description',
      retryAfterSeconds,
    });
  }
  suggestDescriptionLastRequestAt.set(userId, now);
  next();
};

// Roles a workspace admin may assign to somebody else — by invitation or by
// changing an existing member's role. 'owner' is deliberately absent: it is set
// at workspace creation and transferred, never handed out.
// Keep this in step with roleHierarchy below and with the role dropdowns in
// Settings.tsx and the onboarding invite pages. When these two lists disagreed,
// invitations were silently dropped: the server marked them 'invalid' and the
// onboarding page reported them as sent.
const ASSIGNABLE_ROLES = ['admin', 'business_developer', 'member', 'viewer'];

// A requester's tender payload failed validation (createTenderSchema). A bad
// quantity is named, with the reason the client translates (shared/quantity.ts:
// empty | invalid | precision | nonPositive | range); every other case keeps the
// documented generic body.
function sendTenderValidationError(res: Response, error: any) {
  const issue = error?.issues?.find((i: any) => /^(quantity|contact):\w+$/.test(i?.message ?? ''));
  if (!issue) return res.status(400).json({ message: "Invalid tender data" });
  const [kind, reason] = issue.message.split(':');
  return res.status(400).json({
    message: kind === 'quantity' ? "Invalid quantity" : "Invalid contact",
    code: kind === 'quantity' ? 'INVALID_QUANTITY' : 'INVALID_CONTACT',
    reason,
    field: issue.path.join('.'),
  });
}

// Middleware: Require minimum company role
const requireCompanyRole = (minRole: 'owner' | 'admin' | 'member' | 'viewer') => {
  // business_developer sits above member and below admin: it can do everything a
  // member can, but not manage the workspace or invite people. It is offered in
  // the team role dropdown and is the DEFAULT for new team invites
  // (client/src/pages/onboarding/team-invite.tsx:27), so leaving it out of this
  // map scored it 0 and failed every check below — including the member-level
  // ones its own UI implies it passes.
  const roleHierarchy: Record<string, number> = {
    'owner': 4,
    'admin': 3,
    'business_developer': 2.5,
    'member': 2,
    'viewer': 1
  };

  return async (req: AuthRequest, res: Response, next: Function) => {
    if (!req.auth?.activeCompanyId || !req.auth.roleInCompany) {
      return res.status(403).json({ message: 'Company access required' });
    }

    // Revalidate membership (protect against stale JWT)
    const currentRole = await storage.getUserRoleInCompany(
      req.auth.userId,
      req.auth.activeCompanyId
    );

    if (!currentRole) {
      return res.status(403).json({ 
        message: 'You no longer have access to this company',
        requiresCompany: true
      });
    }

    // Check role hierarchy
    const userRoleLevel = roleHierarchy[currentRole] || 0;
    const requiredRoleLevel = roleHierarchy[minRole] || 0;

    if (userRoleLevel < requiredRoleLevel) {
      return res.status(403).json({ 
        message: `This action requires ${minRole} role or higher` 
      });
    }

    next();
  };
};

// Middleware: Require the active workspace to be one of the given account types.
// Apply to buyer-side routes that only company accounts may use.
const requireAccountType = (...types: AccountType[]) => {
  return async (req: AuthRequest, res: Response, next: Function) => {
    if (!req.auth?.activeCompanyId) {
      return res.status(400).json({ message: 'No active company.', requiresCompany: true });
    }
    const company = await storage.getCompany(req.auth.activeCompanyId);
    if (!company) {
      return res.status(404).json({ message: 'Company not found' });
    }
    if (!types.includes(company.accountType as AccountType)) {
      return res.status(403).json({
        message: `This action is only available to ${types.join(' or ')} accounts.`,
        accountTypeRequired: types,
      });
    }
    next();
  };
};

// Middleware: Attach auth context if a valid JWT is present, otherwise continue
// unauthenticated. Used for public endpoints that can tailor their response
// when the caller is logged in (e.g. marketplace audience filtering).
const optionalAuth = async (req: AuthRequest, res: Response, next: Function) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return next();
  try {
    const payload = jwt.verify(token, JWT_SECRET) as JWTPayload;
    const user = await storage.getUser(payload.userId);
    // An unverified session is treated as anonymous here rather than rejected:
    // these endpoints serve logged-out visitors anyway.
    if (user && user.otpVerified) {
      req.auth = {
        userId: payload.userId,
        activeCompanyId: payload.activeCompanyId,
        roleInCompany: payload.roleInCompany,
        isAdmin: user.isAdmin,
      };
    }
  } catch (error) {
    // Invalid token — proceed unauthenticated. A server-side failure is not an
    // invalid token: answer 503 rather than silently serving the anonymous view.
    if (!isTokenVerificationError(error)) return respondToAuthError(res, error);
  }
  next();
};

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

// Returns a copy of a company profile with its WhatsApp number gated by the
// profile's visibility setting:
//   'public'     → number shown to everyone
//   'requesters' → number shown only to the profile owner and to requesters
//                  whose tenders this individual has applied to
// When withheld, whatsappNumber is nulled and whatsappLocked=true so the client
// can render an "unlocks when they apply to your tender" state.
const gateWhatsapp = async (profile: any, profileCompanyId: string, req: AuthRequest) => {
  if (!profile) return null;
  const isOwner = req.auth?.activeCompanyId === profileCompanyId;
  // Only look up the application relationship when it can actually matter.
  const viewerHasApplication =
    !!profile.whatsappNumber && !isOwner && profile.whatsappVisibility !== 'public' && !!req.auth?.activeCompanyId
      ? await storage.hasAppliedToRequester(profileCompanyId, req.auth.activeCompanyId)
      : false;
  const gated = gateWhatsappVisibility({
    number: profile.whatsappNumber,
    visibility: profile.whatsappVisibility,
    isOwner,
    viewerHasApplication,
  });
  return { ...profile, whatsappNumber: gated.number, whatsappLocked: gated.locked };
};

// Returns an error message if evaluationCriteria weights don't sum to 100 (±1 rounding tolerance).
// Both category weights and custom-criteria weights count toward the 100% total, matching the UI.
const validateEvalWeights = (ec: unknown): string | null => {
  if (!ec || typeof ec !== 'object' || Array.isArray(ec)) return null;
  const weights: any[] = Array.isArray((ec as any).weights) ? (ec as any).weights : [];
  if (weights.length === 0) return null;
  const categoryTotal = weights.reduce((sum: number, w: any) => sum + (Number(w.weight) || 0), 0);
  const customTotal = Array.isArray((ec as any).customCriteria)
    ? (ec as any).customCriteria.reduce((sum: number, c: any) => sum + (Number(c.weight) || 0), 0)
    : 0;
  const total = categoryTotal + customTotal;
  if (Math.abs(total - 100) > 1) {
    return `Evaluation criteria weights must sum to 100% (currently ${total.toFixed(1)}%)`;
  }
  return null;
};

// Generate slug from company name
const generateSlug = (name: string): string => {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
};

// Reusable workspace join code (see server/lib/individual-sourcing.ts).
const uniqueJoinCode = async (): Promise<string> => {
  for (let i = 0; i < 10; i++) {
    const code = generateJoinCode();
    if (!(await storage.getCompanyByJoinCode(code))) return code;
  }
  return generateJoinCode() + Date.now().toString(36).slice(-3).toUpperCase();
};

// Generate JWT token
const generateToken = (payload: JWTPayload): string => {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
};

// ============================================================================
// ROUTE REGISTRATION
// ============================================================================

export async function registerRoutes(app: Express): Promise<Server> {

  // Rate limiting for every route below. The policy itself lives in
  // server/middleware/rate-limit.ts — one table, first match wins.
  app.use(rateLimiter);

  
  // ==========================================================================
  // AUTH ROUTES
  // ==========================================================================

  // Exchange a verified Clerk session token for our platform JWT.
  // Used by social sign-in (Google, LinkedIn, etc.) via Clerk.
  // Finds-or-creates a user in our DB based on the Clerk-verified email.
  app.post("/api/auth/clerk-exchange", async (req, res) => {
    try {
      // The secret must belong to the same Clerk instance as the publishable key
      // the browser used, or the session token will not verify. That pairing is a
      // property of the deployment, not of NODE_ENV — on a serverless host
      // NODE_ENV is "production" even for a preview deploy, which would pick the
      // live secret to verify a token minted by the test instance. So the
      // environment supplies the key, exactly as it does for the client.
      const clerkSecretKey =
        process.env.CLERK_SECRET_KEY || process.env.CLERK_SECRET_KEY_PROD;

      if (!clerkSecretKey) {
        return res.status(500).json({ message: "Clerk is not configured on the server" });
      }
      const { token: clerkToken } = req.body || {};
      if (!clerkToken || typeof clerkToken !== 'string') {
        return res.status(400).json({ message: "Missing Clerk session token" });
      }
      // The language the person is using, as with password sign-in. Without
      // it a Google sign-up was saved as 'en' and the app flipped Arabic
      // users to English right after they joined.
      const clientLanguage: 'en' | 'ar' | undefined = req.body?.language === 'ar' || req.body?.language === 'en' ? req.body.language : undefined;

      const { createClerkClient, verifyToken } = await import('@clerk/backend');
      let claims: any;
      try {
        claims = await verifyToken(clerkToken, { secretKey: clerkSecretKey });
      } catch (verifyErr) {
        console.error('[Clerk] Token verification failed:', verifyErr);
        return res.status(401).json({ message: "Invalid Clerk session" });
      }

      const clerkUserId: string | undefined = claims?.sub;
      if (!clerkUserId) {
        return res.status(401).json({ message: "Invalid Clerk session payload" });
      }

      const clerkClient = createClerkClient({ secretKey: clerkSecretKey });
      const clerkUser = await clerkClient.users.getUser(clerkUserId);

      const primaryEmailObj = clerkUser.emailAddresses.find(
        (e: any) => e.id === clerkUser.primaryEmailAddressId
      ) || clerkUser.emailAddresses[0];
      const primaryEmail = primaryEmailObj?.emailAddress;

      if (!primaryEmail) {
        return res.status(400).json({ message: "No email associated with Clerk account" });
      }

      // Require Clerk to have verified the email before linking to an account.
      // Prevents takeover of existing local accounts via an unverified social email.
      const verificationStatus = (primaryEmailObj as any)?.verification?.status;
      if (verificationStatus !== 'verified') {
        return res.status(403).json({
          message: "Please verify your email with your social provider before signing in.",
        });
      }

      const emailLower = primaryEmail.toLowerCase().trim();
      const fullName = [clerkUser.firstName, clerkUser.lastName].filter(Boolean).join(' ').trim()
        || clerkUser.username
        || emailLower.split('@')[0];

      // Step ② of the sign-up journey: someone who signed up by phone pressed
      // Google/LinkedIn/Slack to give us their email. That email goes onto
      // their phone account (or takes them to the older account that owns it)
      // instead of starting a separate account.
      if (req.body?.link === true) {
        const bearer = req.headers["authorization"]?.split(" ")[1];
        let linkUserId: string | null = null;
        try {
          linkUserId = bearer ? ((jwt.verify(bearer, JWT_SECRET) as any)?.userId ?? null) : null;
        } catch { linkUserId = null; }
        if (linkUserId) {
          try {
            const linked = await linkSocialEmailToPhoneAccount(linkUserId, emailLower, generateToken, clientLanguage);
            if (linked) return res.json({ ...linked, isNewUser: false });
          } catch (linkErr: any) {
            if (linkErr?.code === "23505") return res.status(409).json({ code: "EMAIL_TAKEN", message: "This email was just used by another account." });
            throw linkErr;
          }
        }
      }

      // Case-insensitive so an account saved as "Ahmed@x.com" is found rather
      // than duplicated when its owner signs in with Google.
      let user = await storage.getUserByEmailInsensitive(emailLower);
      let isNewUser = false;

      if (!user) {
        isNewUser = true;
        const randomPw = crypto.randomBytes(32).toString('hex');
        const hashedPassword = await bcrypt.hash(randomPw, 10);
        const username = emailLower.split('@')[0].replace(/[^a-z0-9]/g, '') + '_' + Math.random().toString(36).slice(2, 7);

        user = await storage.createUser({
          username,
          email: emailLower,
          password: hashedPassword,
          name: fullName,
          isAdmin: false,
          emailVerified: true,
          otpVerified: true,
          profilePictureUrl: clerkUser.imageUrl || null,
          language: clientLanguage || 'en',
        } as any);

        // Credit the influencer whose link first sent them here, if any.
        // Best-effort by contract: attributeSignup swallows its own errors so a
        // tracking problem can never cost us a sign-in.
        await attributeSignup(user.id, req.body?.attribution, 'clerk');

        // No auto-join: new social sign-up users go through the onboarding
        // domain-match flow where they can request to join or create their org.
      } else {
        const languageChanged = !!clientLanguage && clientLanguage !== user.language;
        if (!user.otpVerified || !user.emailVerified || languageChanged) {
          await storage.updateUser(user.id, {
            otpVerified: true,
            emailVerified: true,
            ...(languageChanged ? { language: clientLanguage } : {}),
          } as any);
          user = { ...user, otpVerified: true, emailVerified: true, ...(languageChanged ? { language: clientLanguage! } : {}) };
        }
      }

      const userCompanies = await storage.getUserCompanies(user.id);
      const sortedCompanies = userCompanies.sort((a, b) => {
        const roleOrder: Record<string, number> = { owner: 4, admin: 3, member: 2, viewer: 1 };
        return (roleOrder[b.roleInCompany] || 0) - (roleOrder[a.roleInCompany] || 0);
      });
      const defaultCompany = sortedCompanies[0];

      const token = generateToken({
        userId: user.id,
        activeCompanyId: defaultCompany?.companyId || null,
        roleInCompany: defaultCompany?.roleInCompany || null,
        isAdmin: user.isAdmin,
      });

      res.json({
        token,
        isNewUser,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          name: user.name,
          isAdmin: user.isAdmin,
          profilePictureUrl: user.profilePictureUrl,
          jobTitle: user.jobTitle,
          timezone: user.timezone,
          linkedinUrl: user.linkedinUrl,
          phoneNumber: user.phoneNumber,
          language: clientLanguage || user.language || 'en',
          emailVerified: true,
          otpVerified: true,
          // Read by the journey and DashboardGuard: no verified phone yet means
          // they are asked for one before the dashboard.
          loginPhone: user.loginPhone ?? null,
          phoneVerified: !!user.phoneVerified,
          needsEmail: false,
        },
        activeCompany: defaultCompany ? {
          id: defaultCompany.company.id,
          name: defaultCompany.company.name,
          slug: defaultCompany.company.slug,
          legalName: defaultCompany.company.legalName,
          crNumber: defaultCompany.company.crNumber,
          vatNumber: defaultCompany.company.vatNumber,
          city: defaultCompany.company.city,
          category: defaultCompany.company.category,
          verificationStatus: defaultCompany.company.verificationStatus,
          onboardingState: defaultCompany.company.onboardingState,
          rejectionReason: defaultCompany.company.rejectionReason || null,
          role: defaultCompany.roleInCompany,
          profile: defaultCompany.profile || null,
        } : null,
        companies: userCompanies.map(uc => ({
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
        })),
      });
    } catch (error) {
      console.error('[Clerk] Exchange error:', error);
      res.status(500).json({ message: "Failed to sign in with Clerk" });
    }
  });

  // Register user (creates user account only, no company)
  app.post("/api/auth/register", async (req, res) => {
    try {
      const parsed = registerUserSchema.parse(req.body);
      // Saved lowercase, and checked in any capitalisation, so one address
      // can't become two accounts that differ only by capital letters.
      const userData = { ...parsed, email: normalizeEmail(parsed.email) };

      if (await storage.isEmailTaken(userData.email)) {
        return res.status(400).json({ message: "User already exists" });
      }

      // Hash password
      const hashedPassword = await bcrypt.hash(userData.password, 10);
      const username = userData.email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '') + '_' + Math.random().toString(36).slice(2, 7);
      const user = await storage.createUser({
        ...userData,
        username,
        password: hashedPassword,
        isAdmin: false
      });

      // Credit the influencer whose link first sent them here, if any.
      await attributeSignup(user.id, req.body?.attribution, 'password');

      // No auto-join on registration: users go through the onboarding
      // domain-match flow where they can choose to request to join or create their org.
      const token = generateToken({
        userId: user.id,
        activeCompanyId: null,
        roleInCompany: null,
        isAdmin: false
      });

      res.json({
        token,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          name: user.name,
          isAdmin: user.isAdmin,
          profilePictureUrl: user.profilePictureUrl,
          jobTitle: user.jobTitle,
          timezone: user.timezone,
          linkedinUrl: user.linkedinUrl,
          phoneNumber: user.phoneNumber,
          language: user.language || 'en',
          emailVerified: user.emailVerified,
          otpVerified: user.otpVerified,
        },
        companies: [],
        autoJoinedCompany: null,
      });
    } catch (error: any) {
      console.error('Registration error:', error);
      res.status(400).json({ message: "Invalid user data" });
    }
  });

  // Send OTP verification email
  app.post("/api/auth/send-otp", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      if (user.emailVerified && user.otpVerified) {
        return res.status(400).json({ message: "Email already verified" });
      }

      // Prefer the language currently shown in the client over the (possibly stale)
      // stored preference, and keep the two in sync.
      const clientLanguage: 'en' | 'ar' | undefined = req.body?.language === 'ar' || req.body?.language === 'en' ? req.body.language : undefined;
      const otpLanguage: 'en' | 'ar' = clientLanguage || (user.language as 'en' | 'ar') || 'en';
      if (clientLanguage && clientLanguage !== user.language) {
        await storage.updateUser(user.id, { language: clientLanguage });
      }

      // Rate limit: max 5 OTP requests per 15-minute window
      const now = new Date();
      const windowMs = 15 * 60 * 1000;
      const windowStart = user.otpSendWindowStart ? new Date(user.otpSendWindowStart) : null;
      let sendCount = user.otpSendCount || 0;

      if (!windowStart || now.getTime() - windowStart.getTime() > windowMs) {
        // Window expired — reset
        sendCount = 0;
      }

      if (sendCount >= 5) {
        return res.status(429).json({ message: "Too many requests. Please try again later." });
      }

      // Generate cryptographically secure 6-digit OTP
      const otp = crypto.randomInt(100000, 999999).toString();
      const expiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

      // Store OTP and update rate limit counters
      await storage.updateUser(user.id, {
        emailVerificationCode: otp,
        emailVerificationExpiry: expiry,
        otpSendCount: sendCount + 1,
        otpSendWindowStart: sendCount === 0 ? now : (windowStart || now),
        otpFailedAttempts: 0,
        otpLockedUntil: null as any,
      });

      // Send on the auth stream (sign-up codes)
      await sendVerificationOTP({
        email: user.email,
        otp,
        recipientName: user.name,
        language: otpLanguage,
      });

      res.json({ message: "Verification code sent" });
    } catch (error: any) {
      console.error('Send OTP error:', error);
      const message = error?.message?.includes("inactive")
        ? error.message
        : "Failed to send verification code";
      res.status(500).json({ message });
    }
  });

  // Verify OTP
  app.post("/api/auth/verify-otp", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { code, rememberBrowser } = req.body;
      if (!code || typeof code !== 'string') {
        return res.status(400).json({ message: "Verification code is required" });
      }

      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      if (user.emailVerified && user.otpVerified) {
        return res.status(400).json({ message: "Email already verified" });
      }

      // Check if account is locked due to too many failed attempts
      if (user.otpLockedUntil && new Date() < new Date(user.otpLockedUntil)) {
        const remainingMs = new Date(user.otpLockedUntil).getTime() - Date.now();
        const remainingMin = Math.ceil(remainingMs / 60000);
        return res.status(429).json({
          message: `Too many failed attempts. Please try again in ${remainingMin} minute(s).`,
          lockedUntil: user.otpLockedUntil,
        });
      }

      if (!user.emailVerificationCode || !user.emailVerificationExpiry) {
        return res.status(400).json({ message: "No verification code found. Please request a new one." });
      }

      if (new Date() > new Date(user.emailVerificationExpiry)) {
        return res.status(400).json({ message: "Verification code has expired. Please request a new one." });
      }

      if (user.emailVerificationCode !== code) {
        const attempts = (user.otpFailedAttempts || 0) + 1;
        const maxAttempts = 5;

        if (attempts >= maxAttempts) {
          // Lock for 15 minutes after 5 failed attempts
          await storage.updateUser(user.id, {
            otpFailedAttempts: attempts,
            otpLockedUntil: new Date(Date.now() + 15 * 60 * 1000),
            emailVerificationCode: null as any,
            emailVerificationExpiry: null as any,
          });
          return res.status(429).json({
            message: "Too many failed attempts. Your account has been locked for 15 minutes. Please request a new code after.",
          });
        }

        await storage.updateUser(user.id, { otpFailedAttempts: attempts });
        return res.status(400).json({
          message: `Invalid verification code. ${maxAttempts - attempts} attempt(s) remaining.`,
          remainingAttempts: maxAttempts - attempts,
        });
      }

      // Mark email as verified and clear OTP fields
      await storage.updateUser(user.id, {
        emailVerified: true,
        otpVerified: true,
        emailVerificationCode: null as any,
        emailVerificationExpiry: null as any,
        otpFailedAttempts: 0,
        otpLockedUntil: null as any,
      });

      // Generate trusted browser token if requested
      let trustedBrowserToken: string | undefined;
      if (rememberBrowser) {
        trustedBrowserToken = crypto.randomBytes(32).toString('hex');
        await storage.createTrustedBrowser({
          userId: user.id,
          token: trustedBrowserToken,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
        });
      }

      res.json({
        message: "Email verified successfully",
        verified: true,
        trustedBrowserToken,
      });
    } catch (error) {
      console.error('Verify OTP error:', error);
      res.status(500).json({ message: "Failed to verify code" });
    }
  });

  // Change email (only allowed before email is verified)
  app.post("/api/auth/change-email", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { email } = req.body;
      if (!email || typeof email !== 'string') {
        return res.status(400).json({ message: "Email is required" });
      }

      const normalized = email.toLowerCase().trim();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(normalized)) {
        return res.status(400).json({ message: "Invalid email address" });
      }

      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      if (user.emailVerified && user.otpVerified) {
        return res.status(400).json({ message: "Email already verified and cannot be changed here" });
      }

      const clientLanguage: 'en' | 'ar' | undefined = req.body?.language === 'ar' || req.body?.language === 'en' ? req.body.language : undefined;
      const otpLanguage: 'en' | 'ar' = clientLanguage || (user.language as 'en' | 'ar') || 'en';

      if (normalized === user.email.toLowerCase()) {
        return res.status(400).json({ message: "This is already your current email" });
      }

      if (await storage.isEmailTaken(normalized, user.id)) {
        return res.status(400).json({ message: "An account with this email already exists" });
      }

      // Update email and reset OTP/verification state so a fresh code can be sent
      await storage.updateUser(user.id, {
        email: normalized,
        emailVerified: false,
        otpVerified: false,
        emailVerificationCode: null as any,
        emailVerificationExpiry: null as any,
        otpFailedAttempts: 0,
        otpLockedUntil: null as any,
        otpSendCount: 0,
        otpSendWindowStart: null as any,
        ...(clientLanguage && clientLanguage !== user.language ? { language: clientLanguage } : {}),
      });

      // Immediately send a new OTP to the new address
      const otp = crypto.randomInt(100000, 999999).toString();
      const expiry = new Date(Date.now() + 10 * 60 * 1000);
      await storage.updateUser(user.id, {
        emailVerificationCode: otp,
        emailVerificationExpiry: expiry,
        otpSendCount: 1,
        otpSendWindowStart: new Date(),
      });

      await sendVerificationOTP({
        email: normalized,
        otp,
        recipientName: user.name,
        language: otpLanguage,
      });

      res.json({ message: "Email updated and verification code sent", email: normalized });
    } catch (error: any) {
      console.error('Change email error:', error);
      res.status(500).json({ message: "Failed to change email" });
    }
  });

  // Login
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { email, password, trustedBrowserToken } = req.body;
      const clientLanguage: 'en' | 'ar' | undefined = req.body?.language === 'ar' || req.body?.language === 'en' ? req.body.language : undefined;

      // Ignores capitals and stray spaces: phones capitalise the first letter
      // of an email, which used to make correct details "Invalid credentials".
      const user = typeof email === 'string' ? await storage.getUserByEmailInsensitive(email) : undefined;
      if (!user || typeof password !== 'string') {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      const validPassword = await bcrypt.compare(password, user.password);
      if (!validPassword) {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      // Check if this is a trusted browser — skip OTP if valid
      let skipOtp = false;
      if (trustedBrowserToken) {
        const trusted = await storage.getTrustedBrowser(trustedBrowserToken, user.id);
        if (trusted) {
          skipOtp = true;
        }
      }

      if (skipOtp) {
        // Trusted browser: mark OTP as verified, skip email
        await storage.updateUser(user.id, {
          otpVerified: true,
        });
      } else {
        // Generate cryptographically secure OTP for login verification
        const otp = crypto.randomInt(100000, 999999).toString();
        const expiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

        // Rate limit: max 5 OTP requests per 15-minute window for login too
        const now = new Date();
        const windowMs = 15 * 60 * 1000;
        const windowStart = user.otpSendWindowStart ? new Date(user.otpSendWindowStart) : null;
        let sendCount = user.otpSendCount || 0;

        if (!windowStart || now.getTime() - windowStart.getTime() > windowMs) {
          sendCount = 0;
        }

        if (sendCount >= 5) {
          return res.status(429).json({ message: "Too many login attempts. Please try again later." });
        }

        // Set otpVerified=false instead of resetting emailVerified — preserves email verification status
        await storage.updateUser(user.id, {
          otpVerified: false,
          emailVerificationCode: otp,
          emailVerificationExpiry: expiry,
          otpFailedAttempts: 0,
          otpLockedUntil: null as any,
          otpSendCount: sendCount + 1,
          otpSendWindowStart: sendCount === 0 ? now : (windowStart || now),
          ...(clientLanguage && clientLanguage !== user.language ? { language: clientLanguage } : {}),
        });

        // Send OTP email — await to ensure delivery before responding
        try {
          await sendVerificationOTP({
            email: user.email,
            otp,
            recipientName: user.name,
            language: clientLanguage || (user.language as 'en' | 'ar') || 'en',
          });
        } catch (emailErr) {
          console.error('[Email] Failed to send login OTP:', emailErr);
          return res.status(500).json({ message: "Failed to send verification code. Please try again." });
        }
      }

      // Get user's companies
      const userCompanies = await storage.getUserCompanies(user.id);

      // Default to first company (owner > admin > member > viewer)
      const sortedCompanies = userCompanies.sort((a, b) => {
        const roleOrder: Record<string, number> = { owner: 4, admin: 3, member: 2, viewer: 1 };
        return (roleOrder[b.roleInCompany] || 0) - (roleOrder[a.roleInCompany] || 0);
      });

      const defaultCompany = sortedCompanies[0];

      // Generate token
      const token = generateToken({
        userId: user.id,
        activeCompanyId: defaultCompany?.companyId || null,
        roleInCompany: defaultCompany?.roleInCompany || null,
        isAdmin: user.isAdmin
      });

      res.json({
        token,
        requiresOTP: !skipOtp,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          name: user.name,
          isAdmin: user.isAdmin,
          profilePictureUrl: user.profilePictureUrl,
          jobTitle: user.jobTitle,
          timezone: user.timezone,
          linkedinUrl: user.linkedinUrl,
          phoneNumber: user.phoneNumber,
          language: clientLanguage || user.language || 'en',
          emailVerified: user.emailVerified,
          otpVerified: skipOtp, // true if trusted browser, false until OTP verified
        },
        activeCompany: defaultCompany ? {
          id: defaultCompany.company.id,
          name: defaultCompany.company.name,
          slug: defaultCompany.company.slug,
          legalName: defaultCompany.company.legalName,
          crNumber: defaultCompany.company.crNumber,
          vatNumber: defaultCompany.company.vatNumber,
          city: defaultCompany.company.city,
          category: defaultCompany.company.category,
          accountType: defaultCompany.company.accountType,
          verificationStatus: defaultCompany.company.verificationStatus,
          onboardingState: defaultCompany.company.onboardingState,
          rejectionReason: defaultCompany.company.rejectionReason || null,
          role: defaultCompany.roleInCompany,
          profile: defaultCompany.profile || null
        } : null,
        companies: userCompanies.map(uc => ({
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
          profile: uc.profile || null
        }))
      });
    } catch (error) {
      console.error('Login error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Forgot password — send reset email
  app.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { email } = req.body;
      if (!email || typeof email !== 'string') {
        return res.status(400).json({ message: "Email is required" });
      }

      const user = await storage.getUserByEmailInsensitive(email);

      // Always respond 200 to prevent email enumeration
      if (!user) {
        return res.json({ message: "If an account exists, a reset email has been sent." });
      }

      // Generate secure token
      const token = crypto.randomBytes(32).toString('hex');
      const expiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await storage.updateUser(user.id, {
        passwordResetToken: token,
        passwordResetExpiry: expiry,
      } as any);

      try {
        await sendPasswordResetEmail({
          email: user.email,
          resetToken: token,
          recipientName: user.name,
          language: (user.language as 'en' | 'ar') || 'en',
        });
      } catch (emailErr) {
        console.error('[Email] Failed to send password reset email:', emailErr);
      }

      res.json({ message: "If an account exists, a reset email has been sent." });
    } catch (error) {
      console.error('Forgot password error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Reset password — validate token and set new password
  app.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { token, password } = req.body;
      if (!token || !password) {
        return res.status(400).json({ message: "Token and new password are required" });
      }
      if (password.length < 8) {
        return res.status(400).json({ message: "Password must be at least 8 characters" });
      }

      // Find user by reset token
      const user = await storage.getUserByPasswordResetToken(token);
      if (!user) {
        return res.status(400).json({ message: "Invalid or expired reset link" });
      }
      if (!user.passwordResetExpiry || new Date() > new Date(user.passwordResetExpiry)) {
        return res.status(400).json({ message: "This reset link has expired. Please request a new one." });
      }

      const hashedPassword = await bcrypt.hash(password, 10);
      await storage.updateUser(user.id, {
        password: hashedPassword,
        passwordResetToken: null,
        passwordResetExpiry: null,
      } as any);

      res.json({ message: "Password updated successfully" });
    } catch (error) {
      console.error('Reset password error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get current user + companies
  app.get("/api/auth/me", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const user = await storage.getUser(req.auth!.userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const userCompanies = await storage.getUserCompanies(user.id);

      res.json({
        user: publicUser(user),
        activeCompanyId: req.auth!.activeCompanyId,
        companies: userCompanies.map(uc => ({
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
          profile: uc.profile || null
        }))
      });
    } catch (error) {
      console.error('Get user error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ==========================================================================
  // USER PROFILE ROUTES
  // ==========================================================================

  // Update user profile (name and additional fields)
  app.patch("/api/user/profile", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { name, jobTitle, timezone, linkedinUrl, phoneNumber, language } = req.body;

      if (!name || typeof name !== 'string') {
        return res.status(400).json({ message: "Name is required" });
      }

      const user = await storage.getUser(req.auth!.userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      const updates: any = { name: name.trim() };
      if (jobTitle !== undefined) updates.jobTitle = jobTitle || null;
      if (timezone !== undefined) updates.timezone = timezone || null;
      if (linkedinUrl !== undefined) updates.linkedinUrl = linkedinUrl || null;
      if (phoneNumber !== undefined) updates.phoneNumber = phoneNumber || null;
      if (language === 'en' || language === 'ar') updates.language = language;

      await storage.updateUser(req.auth!.userId, updates);

      res.json({ message: "Profile updated successfully" });
    } catch (error) {
      console.error('Update user profile error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Save tender inquiry email preference
  app.patch("/api/user/tender-inquiry-email", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { tenderInquiryEmail } = req.body;

      // Validate email format if provided
      if (tenderInquiryEmail && typeof tenderInquiryEmail === 'string') {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(tenderInquiryEmail)) {
          return res.status(400).json({ message: "Invalid email format" });
        }
      }

      const user = await storage.getUser(req.auth!.userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      await storage.updateUser(req.auth!.userId, {
        tenderInquiryEmail: tenderInquiryEmail || null,
      });

      res.json({
        message: "Tender inquiry email saved successfully",
        tenderInquiryEmail: tenderInquiryEmail || null
      });
    } catch (error) {
      console.error('Save tender inquiry email error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Upload user profile picture
  app.post("/api/user/profile-picture", authenticateToken, upload.single('file'), async (req: AuthRequest, res) => {
    try {
      const file = (req as any).file;
      if (!file) {
        return res.status(400).json({ message: "No file provided" });
      }

      // Validate file type
      const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ message: "Invalid file type. Only jpg, jpeg, png, gif, webp are allowed." });
      }

      // Validate file size (10MB max)
      if (file.size > 10 * 1024 * 1024) {
        return res.status(400).json({ message: "File too large. Maximum size is 10MB." });
      }

      const objectStorage = new ObjectStorageService();
      
      // Upload to public storage
      const result = await objectStorage.uploadPublicFile({
        buffer: file.buffer,
        folder: 'profile-pictures',
        filename: file.originalname,
        contentType: file.mimetype,
      });
      
      // Update user profile with picture URL
      await storage.updateUser(req.auth!.userId, { profilePictureUrl: result.url });
      
      res.json({ message: "Profile picture uploaded successfully", url: result.url });
    } catch (error) {
      console.error('Upload profile picture error:', error);
      res.status(500).json({ message: "Failed to upload profile picture" });
    }
  });

  // Update company profile (active company from auth context)
  app.patch("/api/company/profile", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const companyId = req.auth!.activeCompanyId!;
      const { displayName, bio, tractionTheme } = req.body;

      // Verify user has admin access
      const role = req.auth!.roleInCompany;
      if (role !== 'owner' && role !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }

      // Update profile
      const profile = await storage.getCompanyProfile(companyId);
      if (!profile) {
        return res.status(404).json({ message: "Company profile not found" });
      }

      const updates: any = {
        displayName: displayName || profile.displayName,
        bio: bio !== undefined ? bio : profile.bio
      };
      if (tractionTheme !== undefined) {
        const validThemeIds = ['classic', 'modern', 'bold', 'minimal'];
        const validHeaderStyles = ['clean', 'gradient', 'solid', 'image'];
        const hexColorRegex = /^#[0-9a-fA-F]{6}$/;
        if (tractionTheme && typeof tractionTheme === 'object') {
          if (!validThemeIds.includes(tractionTheme.themeId)) {
            return res.status(400).json({ message: "Invalid theme ID" });
          }
          if (!hexColorRegex.test(tractionTheme.primaryColor) || !hexColorRegex.test(tractionTheme.accentColor)) {
            return res.status(400).json({ message: "Invalid color format. Use #RRGGBB." });
          }
          if (tractionTheme.headerStyle && !validHeaderStyles.includes(tractionTheme.headerStyle)) {
            return res.status(400).json({ message: "Invalid header style" });
          }
          if (tractionTheme.ctaText && tractionTheme.ctaText.length > 50) {
            return res.status(400).json({ message: "CTA text too long (max 50 chars)" });
          }
          if (tractionTheme.welcomeHeading && tractionTheme.welcomeHeading.length > 100) {
            return res.status(400).json({ message: "Welcome heading too long (max 100 chars)" });
          }
          if (tractionTheme.welcomeSubtext && tractionTheme.welcomeSubtext.length > 300) {
            return res.status(400).json({ message: "Welcome subtext too long (max 300 chars)" });
          }
        }
        updates.tractionTheme = tractionTheme;
      }

      await storage.updateCompanyProfile(companyId, updates);

      await storage.logMemberActivity({
        companyId,
        actorUserId: req.auth!.userId,
        action: 'company.profile_updated',
        targetType: 'company',
        targetId: companyId,
        summary: 'Updated company profile',
        metadata: { fields: Object.keys(updates) },
      });

      res.json({ message: "Company profile updated successfully" });
    } catch (error) {
      console.error('Update company profile error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Set/update traction slug
  app.patch("/api/company/traction-slug", authenticateToken, requireCompanyContext, requireFeature('traction'), async (req: AuthRequest, res) => {
    try {
      const companyId = req.auth!.activeCompanyId!;
      const role = req.auth!.roleInCompany;
      if (role !== 'owner' && role !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }

      const { slug } = req.body;
      if (!slug || typeof slug !== 'string') {
        return res.status(400).json({ message: "Slug is required" });
      }

      const sanitized = slug.toLowerCase().trim().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      if (sanitized.length < 2 || sanitized.length > 50) {
        return res.status(400).json({ message: "Slug must be between 2 and 50 characters" });
      }

      const existing = await storage.getCompanyProfileByTractionSlug(sanitized);
      if (existing && existing.companyId !== companyId) {
        return res.status(409).json({ message: "This slug is already taken. Try a different one." });
      }

      await storage.updateCompanyProfile(companyId, { tractionSlug: sanitized });

      res.json({ slug: sanitized, message: "Traction link updated" });
    } catch (error) {
      console.error('Update traction slug error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Upload company header image
  app.post("/api/company/header", authenticateToken, requireCompanyContext, upload.single('file'), async (req: AuthRequest, res) => {
    try {
      const companyId = req.auth!.activeCompanyId!;
      const role = req.auth!.roleInCompany;
      
      if (role !== 'owner' && role !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }

      const file = (req as any).file;
      if (!file) {
        return res.status(400).json({ message: "No file provided" });
      }

      const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ message: "Invalid file type. Only jpg, jpeg, png, gif, webp are allowed." });
      }

      if (file.size > 10 * 1024 * 1024) {
        return res.status(400).json({ message: "File too large. Maximum size is 10MB." });
      }
      
      const objectStorage = new ObjectStorageService();
      
      const result = await objectStorage.uploadPublicFile({
        buffer: file.buffer,
        folder: 'company-headers',
        filename: file.originalname,
        contentType: file.mimetype,
      });

      const isOriginal = req.query.kind === 'original';
      await storage.updateCompanyProfile(
        companyId,
        isOriginal ? { headerOriginalUrl: result.url } : { headerUrl: result.url },
      );

      await storage.logMemberActivity({
        companyId,
        actorUserId: req.auth!.userId,
        action: 'company.header_updated',
        targetType: 'company',
        targetId: companyId,
        summary: 'Updated company header image',
      });

      res.json({ message: "Company header uploaded successfully", url: result.url });
    } catch (error) {
      console.error('Upload company header error:', error);
      res.status(500).json({ message: "Failed to upload company header" });
    }
  });

  app.post("/api/company/logo", authenticateToken, requireCompanyContext, upload.single('file'), async (req: AuthRequest, res) => {
    try {
      const companyId = req.auth!.activeCompanyId!;
      const role = req.auth!.roleInCompany;
      
      if (role !== 'owner' && role !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }

      const file = (req as any).file;
      if (!file) {
        return res.status(400).json({ message: "No file provided" });
      }

      // Validate file type
      const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ message: "Invalid file type. Only jpg, jpeg, png, gif, webp are allowed." });
      }

      // Validate file size (10MB max)
      if (file.size > 10 * 1024 * 1024) {
        return res.status(400).json({ message: "File too large. Maximum size is 10MB." });
      }
      
      const objectStorage = new ObjectStorageService();
      
      // Upload to public storage
      const result = await objectStorage.uploadPublicFile({
        buffer: file.buffer,
        folder: 'company-logos',
        filename: file.originalname,
        contentType: file.mimetype,
      });

      const isOriginal = req.query.kind === 'original';
      await storage.updateCompanyProfile(
        companyId,
        isOriginal ? { logoOriginalUrl: result.url } : { logoUrl: result.url },
      );

      await storage.logMemberActivity({
        companyId,
        actorUserId: req.auth!.userId,
        action: 'company.logo_updated',
        targetType: 'company',
        targetId: companyId,
        summary: 'Updated company logo',
      });

      res.json({ message: "Company logo uploaded successfully", url: result.url });
    } catch (error) {
      console.error('Upload company logo error:', error);
      res.status(500).json({ message: "Failed to upload company logo" });
    }
  });

  // Upload company brochure (PDF)
  app.post("/api/company/brochure", authenticateToken, requireCompanyContext, upload.single('file'), async (req: AuthRequest, res) => {
    try {
      const companyId = req.auth!.activeCompanyId!;
      const role = req.auth!.roleInCompany;

      if (role !== 'owner' && role !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }

      const file = (req as any).file;
      if (!file) {
        return res.status(400).json({ message: "No file provided" });
      }

      const allowedTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ message: "Invalid file type. Only PDF, JPG, and PNG are allowed." });
      }

      if (file.size > 50 * 1024 * 1024) {
        return res.status(400).json({ message: "File too large. Maximum size is 50MB." });
      }

      const objectStorage = new ObjectStorageService();

      const result = await objectStorage.uploadPublicFile({
        buffer: file.buffer,
        folder: 'company-brochures',
        filename: file.originalname,
        contentType: file.mimetype,
      });

      await storage.updateCompanyProfile(companyId, { brochureUrl: result.url });

      res.json({ message: "Company brochure uploaded successfully", url: result.url });
    } catch (error) {
      console.error('Upload company brochure error:', error);
      res.status(500).json({ message: "Failed to upload company brochure" });
    }
  });

  // Upload credential document (certification or insurance policy)
  app.post("/api/company/credential-document", authenticateToken, requireCompanyContext, upload.single('file'), async (req: AuthRequest, res) => {
    try {
      const role = req.auth!.roleInCompany;

      if (role !== 'owner' && role !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }

      const file = (req as any).file;
      if (!file) {
        return res.status(400).json({ message: "No file provided" });
      }

      const allowedTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ message: "Invalid file type. Only PDF, JPG, and PNG are allowed." });
      }

      if (file.size > 50 * 1024 * 1024) {
        return res.status(400).json({ message: "File too large. Maximum size is 50MB." });
      }

      const objectStorage = new ObjectStorageService();

      const result = await objectStorage.uploadPublicFile({
        buffer: file.buffer,
        folder: 'credential-documents',
        filename: file.originalname,
        contentType: file.mimetype,
      });

      await storage.logMemberActivity({
        companyId: req.auth!.activeCompanyId!,
        actorUserId: req.auth!.userId,
        action: 'company.document_uploaded',
        targetType: 'document',
        targetId: file.originalname,
        summary: `Uploaded credential document: ${file.originalname}`,
      });

      res.json({ message: "Credential document uploaded successfully", url: result.url, name: file.originalname });
    } catch (error) {
      console.error('Upload credential document error:', error);
      res.status(500).json({ message: "Failed to upload credential document" });
    }
  });

  // Upload portfolio image
  app.post("/api/company/portfolio-image", authenticateToken, requireCompanyContext, upload.single('file'), async (req: AuthRequest, res) => {
    try {
      const role = req.auth!.roleInCompany;

      if (role !== 'owner' && role !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }

      const file = (req as any).file;
      if (!file) {
        return res.status(400).json({ message: "No file provided" });
      }

      const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
      if (!allowedTypes.includes(file.mimetype)) {
        return res.status(400).json({ message: "Invalid file type. Only JPG, PNG, and WebP are allowed." });
      }

      if (file.size > 10 * 1024 * 1024) {
        return res.status(400).json({ message: "File too large. Maximum size is 10MB." });
      }

      const objectStorage = new ObjectStorageService();

      const result = await objectStorage.uploadPublicFile({
        buffer: file.buffer,
        folder: 'portfolio-images',
        filename: file.originalname,
        contentType: file.mimetype,
      });

      res.json({ message: "Portfolio image uploaded successfully", url: result.url });
    } catch (error) {
      console.error('Upload portfolio image error:', error);
      res.status(500).json({ message: "Failed to upload portfolio image" });
    }
  });

  // ==========================================================================
  // ONBOARDING ROUTES
  // ==========================================================================

  // Get onboarding tasks status
  app.get("/api/onboarding-tasks", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const tasks = await storage.getOnboardingTasksStatus(
        req.auth!.userId,
        req.auth!.activeCompanyId!
      );
      res.json(tasks);
    } catch (error) {
      console.error('Get onboarding tasks error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Log marketplace exploration event
  app.post("/api/onboarding-tasks/marketplace-explored", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const alreadyExplored = await storage.hasUserExploredMarketplace(req.auth!.userId);
      if (!alreadyExplored) {
        await storage.logProductEvent({
          eventType: 'marketplace_explored',
          userId: req.auth!.userId,
          companyId: req.auth!.activeCompanyId || undefined,
          metadata: { timestamp: new Date().toISOString() }
        });
      }
      res.json({ success: true });
    } catch (error) {
      console.error('Log marketplace exploration error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Log settings visit event
  app.post("/api/onboarding-tasks/settings-visited", authenticateToken, async (req: AuthRequest, res) => {
    try {
      // Check if already logged to avoid duplicates
      const alreadyVisited = await storage.hasUserVisitedSettings(req.auth!.userId);
      if (!alreadyVisited) {
        await storage.logProductEvent({
          eventType: 'settings_visited',
          userId: req.auth!.userId,
          companyId: req.auth!.activeCompanyId || undefined,
          metadata: { timestamp: new Date().toISOString() }
        });
      }
      res.json({ success: true });
    } catch (error) {
      console.error('Log settings visit error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Domain-based workspace discovery — surface existing workspaces whose
  // members share the user's email domain so they can request to join
  // instead of creating a duplicate workspace.
  // Public email domains (gmail, hotmail, etc.) never match — see
  // ./publicEmailDomains.ts for the list.
  app.get("/api/onboarding/domain-match", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const domain = getEmailDomain(user.email);
      if (!domain || isPublicEmailDomain(domain)) {
        return res.json({ domain, isPublic: true, workspaces: [] });
      }

      const matches = await storage.findCompaniesByMemberDomain(domain, 5);

      // Annotate each match with whether the user already has a pending request
      const annotated = await Promise.all(matches.map(async (w) => {
        const existing = await storage.getPendingMembershipRequest(w.id, user.id);
        return { ...w, alreadyRequested: !!existing };
      }));

      res.json({ domain, isPublic: false, workspaces: annotated });
    } catch (error) {
      console.error('Domain-match error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Invitations sent to this user's email (e.g. a company invited them before
  // they even signed up). Surfaced on the "Join a Company" onboarding step so
  // the user can accept without needing the emailed link.
  app.get("/api/onboarding/pending-invitations", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const invites = await storage.getPendingTeamInvitationsForEmail(user.email);

      // Drop invites for companies the user already belongs to.
      const result = [];
      for (const inv of invites) {
        const role = await storage.getUserRoleInCompany(user.id, inv.companyId);
        if (role) continue;
        result.push({
          token: inv.token,
          role: inv.role,
          companyId: inv.companyId,
          companyName: inv.company.name,
          companySlug: inv.company.slug,
          inviterName: inv.inviter.name,
          expiresAt: inv.expiresAt,
        });
      }

      res.json(result);
    } catch (error) {
      console.error('Pending invitations error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Free-text company search for the "request to join any company" flow — lets
  // a user find a company by name (not just their email domain) and request access.
  app.get("/api/companies/search", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const q = String(req.query.q || "").trim();
      if (q.length < 2) return res.json([]);

      const user = await storage.getUser(req.auth!.userId);
      if (!user) return res.status(404).json({ message: "User not found" });

      const matches = await storage.searchCompaniesByName(q, 8);
      const annotated = await Promise.all(matches.map(async (c) => {
        const [role, pending] = await Promise.all([
          storage.getUserRoleInCompany(user.id, c.id),
          storage.getPendingMembershipRequest(c.id, user.id),
        ]);
        return { ...c, alreadyMember: !!role, alreadyRequested: !!pending };
      }));

      res.json(annotated);
    } catch (error) {
      console.error('Company search error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Create a membership request — user asks to join a workspace.
  // Rate-limited to 3 outstanding requests per user.
  app.post("/api/companies/:companyId/membership-requests", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { companyId } = req.params;
      const { message } = createMembershipRequestSchema.parse(req.body);

      const company = await storage.getCompany(companyId);
      if (!company) return res.status(404).json({ message: "Workspace not found" });

      // A freelancer's workspace is one person. The suggestion list no longer
      // offers these, but the list was never the only way in — this is the gate.
      // Mirrors join-by-code, which refuses individual workspaces too. (Q-058)
      if (company.accountType === 'individual') {
        return res.status(403).json({
          code: 'INDIVIDUAL_WORKSPACE',
          message: "This is a freelancer's personal workspace and can't take members.",
        });
      }

      // Already a member?
      const existingRole = await storage.getUserRoleInCompany(req.auth!.userId, companyId);
      if (existingRole) {
        return res.status(409).json({ code: 'ALREADY_MEMBER', message: "You're already a member of this workspace." });
      }

      // Already has a pending request for this workspace?
      const existing = await storage.getPendingMembershipRequest(companyId, req.auth!.userId);
      if (existing) {
        return res.status(409).json({ code: 'ALREADY_REQUESTED', message: "You already have a pending request for this workspace." });
      }

      // Per-user outstanding cap
      const outstanding = await storage.countOutstandingMembershipRequestsByUser(req.auth!.userId);
      if (outstanding >= 3) {
        return res.status(429).json({
          code: 'RATE_LIMIT',
          message: "You already have 3 pending join requests. Wait for a decision before sending more.",
        });
      }

      const created = await storage.createMembershipRequest({
        companyId,
        requesterUserId: req.auth!.userId,
        status: 'pending',
        message: message || null,
      });

      // Notify admins (best-effort, don't block on email)
      const requester = await storage.getUser(req.auth!.userId);
      sendMembershipRequestNotification({
        companyId,
        companyName: company.name,
        requesterName: requester?.name || requester?.email || 'A user',
        requesterEmail: requester?.email || '',
        message: message || null,
        requestId: created.id,
      }).catch(err => console.error('[Email] sendMembershipRequestNotification failed:', err));

      res.status(201).json({
        id: created.id,
        companyId: created.companyId,
        status: created.status,
        createdAt: created.createdAt,
      });
    } catch (error: any) {
      if (error?.name === 'ZodError') {
        return res.status(400).json({ message: error.issues?.[0]?.message || 'Invalid request' });
      }
      console.error('Create membership request error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // List pending/decided membership requests for the active workspace (admins only)
  app.get("/api/companies/:companyId/membership-requests",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const { companyId } = req.params;
        if (companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: 'Cannot read a different company' });
        }
        const status = typeof req.query.status === 'string' ? req.query.status : undefined;
        const requests = await storage.listMembershipRequestsByCompany(companyId, status);
        res.json(requests);
      } catch (error) {
        console.error('List membership requests error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Approve or reject a membership request (admins only)
  app.patch("/api/companies/:companyId/membership-requests/:reqId/decide",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const { companyId, reqId } = req.params;
        if (companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: 'Cannot modify a different company' });
        }

        const { decision, reason, role } = decideMembershipRequestSchema.parse(req.body);

        // Approving adds a person, so it needs a free seat (the free plan is one person).
        if (decision === 'approved') {
          try {
            await assertSeatAvailable(companyId);
          } catch (seatErr) {
            if (sendPlanRequired(res, seatErr)) return;
            throw seatErr;
          }
        }

        const reqRow = await storage.getMembershipRequestById(reqId);
        if (!reqRow || reqRow.companyId !== companyId) {
          return res.status(404).json({ message: 'Membership request not found' });
        }
        if (reqRow.status !== 'pending') {
          return res.status(409).json({ message: `This request has already been ${reqRow.status}.` });
        }

        const updated = await storage.decideMembershipRequest(reqId, decision, req.auth!.userId, reason);

        if (decision === 'approved') {
          await storage.addUserToCompany({
            userId: reqRow.requesterUserId,
            companyId,
            roleInCompany: role || 'member',
            invitedBy: req.auth!.userId,
          });
        }

        // Notify the requester (best-effort)
        const requester = await storage.getUser(reqRow.requesterUserId);
        const company = await storage.getCompany(companyId);
        if (requester && company) {
          sendMembershipDecisionNotification({
            requesterEmail: requester.email,
            requesterName: requester.name,
            companyName: company.name,
            decision,
            reason: reason || null,
          }).catch(err => console.error('[Email] sendMembershipDecisionNotification failed:', err));
        }

        res.json({
          id: updated.id,
          status: updated.status,
          decidedAt: updated.decidedAt,
        });
      } catch (error: any) {
        if (error?.name === 'ZodError') {
          return res.status(400).json({ message: error.issues?.[0]?.message || 'Invalid decision' });
        }
        console.error('Decide membership request error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // List the current user's outstanding join requests (so onboarding UI can
  // mark "already requested" workspaces and a pending-state UI can show them).
  app.get("/api/users/me/membership-requests", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const rows = await storage.listMembershipRequestsByUser(req.auth!.userId, status);
      res.json(rows);
    } catch (error) {
      console.error('List my membership requests error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ==========================================================================
  // TOUR PROGRESS ROUTES
  // ==========================================================================

  // Get all dismissed tours for the current user
  app.get("/api/tour-progress", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const dismissed = await storage.getDismissedTours(req.auth!.userId);
      res.json(dismissed);
    } catch (error) {
      console.error('Get tour progress error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Reset every tour for the user (for a global "Take the tour again" that should
  // re-arm guides on every page, not just the one it was clicked from)
  app.delete("/api/tour-progress", authenticateToken, async (req: AuthRequest, res) => {
    try {
      await storage.resetAllTourProgress(req.auth!.userId);
      res.json({ message: "OK" });
    } catch (error) {
      console.error('Reset all tours error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Reset a tour (for "Take the tour again")
  app.delete("/api/tour-progress/:tourId", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { tourId } = req.params;
      await storage.resetTourProgress(req.auth!.userId, tourId);
      res.json({ message: "OK" });
    } catch (error) {
      console.error('Reset tour error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Mark a tour as dismissed
  app.post("/api/tour-progress/:tourId", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { tourId } = req.params;
      if (!tourId || typeof tourId !== 'string') {
        return res.status(400).json({ message: "Invalid tourId" });
      }
      await storage.dismissTour(req.auth!.userId, tourId);
      res.json({ message: "OK" });
    } catch (error) {
      console.error('Dismiss tour error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ==========================================================================
  // COMPANY ROUTES
  // ==========================================================================

  // Check whether a CR number is already registered (for early form validation)
  app.get("/api/companies/check-cr/:crNumber", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { crNumber } = req.params;
      if (!/^\d{10}$/.test(crNumber)) {
        return res.json({ taken: false, valid: false });
      }
      const existing = await storage.getCompanyByCrNumber(crNumber);
      res.json({ taken: !!existing, valid: true });
    } catch (error) {
      console.error('Check CR error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Create company (and auto-add creator as owner)
  // Light onboarding: only name + category are required. Legal info
  // (legalName, crNumber, vatNumber, city) is optional here and collected
  // later via PATCH /api/companies/:id/verify-info.
  app.post("/api/companies", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { logoUrl, bio, websiteUrl, documents: rawDocuments, vendorIntent, socialLinks: rawSocialLinks, ...rest } = req.body;
      if (rest.vatNumber === "" || rest.vatNumber === null) delete rest.vatNumber;
      const companyData = createCompanySchema.parse(rest);

      // A phone sign-up holds a placeholder email until it confirms a real one;
      // every notification goes by email, so no company without one.
      const creator = await storage.getUser(req.auth!.userId);
      if (!creator || isPlaceholderEmail(creator.email)) {
        return res.status(403).json({ code: 'EMAIL_REQUIRED', message: "Confirm your email before creating a company." });
      }
      const legalProblem = journeyLegalProblem(companyData.crNumber, companyData.vatNumber);
      if (legalProblem) {
        return res.status(400).json({ code: legalProblem.code, field: legalProblem.field, message: legalProblem.code === 'INVALID_VAT' ? "VAT number must be 15 digits, starting and ending with 3." : "CR number must be exactly 10 digits." });
      }

      // Vendor registration (BID-OFFERING-CLASSIFICATION). A company says whether
      // it offers services/products or only requests them; teams and individuals
      // only offer. A vendor starts 'pending' and completes registration by
      // saving at least one offering (PUT /api/companies/:id/offerings) — never here.
      if (companyData.accountType === 'company' && vendorIntent !== 'vendor' && vendorIntent !== 'requester_only') {
        return res.status(400).json({ code: 'VENDOR_INTENT_REQUIRED', message: "Tell us whether your company offers services or products, or only requests them.", field: 'vendorIntent' });
      }
      if (companyData.accountType !== 'company' && vendorIntent !== undefined && vendorIntent !== 'vendor') {
        return res.status(400).json({ code: 'INVALID_VENDOR_INTENT', message: "Team and individual workspaces offer services.", field: 'vendorIntent' });
      }
      const vendorRegistrationStatus = initialVendorStatus(companyData.accountType, vendorIntent);

      // Onboarding files (documents and a private-upload logo) were uploaded before
      // the company existed, as pending onboarding uploads. They are bound to the
      // new company inside the creation transaction, all or nothing
      // (server/lib/company-onboarding.ts). Malformed entries are refused here, not
      // dropped; a public-bucket or external logo needs no binding.
      const logoKind = classifyBrandValue(logoUrl);
      if (logoKind === "invalid") {
        return res.status(400).json({ message: "Invalid logo", code: "INVALID_BRAND_ASSET", field: "logoUrl" });
      }
      if (rawDocuments !== undefined && !Array.isArray(rawDocuments)) {
        return res.status(400).json({ message: "Invalid documents", code: "INVALID_DOCUMENT" });
      }
      const inputDocuments: OnboardingDocument[] = [];
      for (const d of (rawDocuments ?? []) as any[]) {
        if (!d || !isVerificationDocumentType(d.documentType) || !isUploadObjectPath(d.fileUrl)) {
          return res.status(400).json({ message: "Invalid document", code: "INVALID_DOCUMENT", field: `documents.${d?.documentType ?? ""}` });
        }
        inputDocuments.push({ documentType: d.documentType, fileUrl: d.fileUrl, originalName: d.originalName ?? null, label: d.label ?? null });
      }

      // CR uniqueness only matters when one is supplied (light onboarding lets
      // workspaces start without a CR number and add it later via verify-info).
      if (companyData.crNumber) {
        const existingCompany = await storage.getCompanyByCrNumber(companyData.crNumber);
        if (existingCompany) {
          return res.status(409).json({
            code: 'CR_TAKEN',
            message: "This CR number is already registered to a workspace on Bid. If you're joining that company, ask one of its admins to invite you.",
          });
        }
      }

      // Generate unique slug
      let slug = generateSlug(companyData.name);
      let slugSuffix = 1;
      while (await storage.getCompanyBySlug(slug)) {
        slug = `${generateSlug(companyData.name)}-${slugSuffix}`;
        slugSuffix++;
      }

      // TEMPORARY (mechanism B of the auto-verification pair — see the long note
      // on requireVerifiedCompany above). Individuals and teams are stamped
      // 'verified' at creation because there is no lawful way to verify them yet,
      // and the "Verified" badge on their profile reads this column.
      //
      // This WRITES TO THE ROW, so it outlives the code: deleting these lines
      // later will not un-verify accounts already created. Removing
      // auto-verification therefore needs a migration resetting existing
      // individual/team rows to 'not_verified' as well.
      // A company starts 'not_verified' even with documents attached: uploading is
      // not submitting. The owner submits the request explicitly once the legal
      // details and required documents are in (POST .../verification/submit).
      const initialVerificationStatus = companyData.accountType === 'company'
        ? 'not_verified'
        : 'verified';

      // An individual workspace is one person — there is nobody to invite
      // into it, so it gets no join code. Companies and teams do. (Q-035)
      const joinCode = companyData.accountType === 'individual' ? null : await uniqueJoinCode();

      // Build social links from profile data
      const socialLinks: Record<string, string> = {};
      if (websiteUrl) socialLinks.website = websiteUrl;
      // LinkedIn and X from the sign-up journey arrive as account names or
      // pasted links; only a recognisable account is kept, stored as its link.
      if (rawSocialLinks && typeof rawSocialLinks === 'object') {
        const li = parseSocialHandle('linkedin', (rawSocialLinks as any).linkedin);
        const x = parseSocialHandle('x', (rawSocialLinks as any).x);
        if (li) socialLinks.linkedin = socialUrl('linkedin', li);
        if (x) socialLinks.twitter = socialUrl('x', x);
      }

      // Auto-generate a traction slug for individual accounts so their public
      // profile is immediately reachable (companies set their slug manually).
      let autoTractionSlug: string | null = null;
      if (companyData.accountType === 'individual') {
        let candidate = generateSlug(companyData.name);
        let suffix = 1;
        while (await storage.getCompanyProfileByTractionSlug(candidate)) {
          candidate = `${generateSlug(companyData.name)}-${suffix++}`;
        }
        autoTractionSlug = candidate;
      }

      // Company, profile, owner membership, documents and file bindings commit
      // together or not at all.
      let company: Company;
      let profile: CompanyProfile;
      try {
        ({ company, profile } = await createCompanyWithOnboardingFiles(db, {
          userId: req.auth!.userId,
          company: {
            ...companyData,
            slug,
            joinCode,
            verificationStatus: initialVerificationStatus,
            onboardingState: 'draft',
            ...(companyData.accountType !== 'company' && { ownerUserId: req.auth!.userId }),
          },
          profile: {
            displayName: companyData.name,
            bio: bio || null,
            tags: [],
            logoUrl: logoUrl || null,
            headerUrl: null,
            brochureUrl: null,
            socialLinks: Object.keys(socialLinks).length > 0 ? socialLinks : {},
            isPublic: false,
            tractionSlug: autoTractionSlug,
          },
          documents: inputDocuments,
          logoUploadPath: logoKind === "upload" ? (logoUrl as string) : null,
          vendorRegistrationStatus,
        }));
      } catch (bindError) {
        if (bindError instanceof OnboardingFileError) {
          return res.status(400).json({ message: bindError.message, code: 'ONBOARDING_FILE_NOT_BINDABLE', fields: bindError.fields });
        }
        throw bindError;
      }

      // Generate new token with active company
      const token = generateToken({
        userId: req.auth!.userId,
        activeCompanyId: company.id,
        roleInCompany: 'owner',
        isAdmin: req.auth!.isAdmin
      });

      // Log event
      await storage.logProductEvent({
        eventType: 'company_created',
        companyId: company.id,
        userId: req.auth!.userId,
        metadata: { verificationStatus: initialVerificationStatus }
      });

      res.json({
        token, // New token with active company
        company: {
          id: company.id,
          name: company.name,
          slug: company.slug,
          verificationStatus: initialVerificationStatus,
          onboardingState: company.onboardingState,
          vendorRegistrationStatus,
          role: 'owner',
          profile
        },
      });
    } catch (error: any) {
      console.error('Create company error:', error);
      if (error?.name === 'ZodError') {
        const firstIssue = error.issues?.[0];
        const message = firstIssue
          ? `${firstIssue.path.join('.')}: ${firstIssue.message}`
          : "Invalid company data";
        return res.status(400).json({ message, errors: error.issues });
      }
      if (error?.code === '23505') {
        const constraint = error?.constraint || '';
        if (constraint.includes('vat_number')) {
          return res.status(400).json({ message: "A company with this VAT number already exists" });
        }
        if (constraint.includes('cr_number')) {
          return res.status(409).json({
            code: 'CR_TAKEN',
            message: "This CR number is already registered to a workspace on Bid. If you're joining that company, ask one of its admins to invite you.",
          });
        }
        return res.status(400).json({ message: "A company with these details already exists" });
      }
      res.status(500).json({ message: error?.message || "Failed to create company" });
    }
  });

  // Read the active company's verification info (legal name, CR, VAT, city).
  // Private — only members of the company can read.
  app.get("/api/companies/:companyId/verify-info",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const { companyId } = req.params;
        if (companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: 'Cannot read a different company' });
        }
        const company = await storage.getCompany(companyId);
        if (!company) {
          return res.status(404).json({ message: 'Company not found' });
        }
        res.json({
          legalName: company.legalName ?? '',
          crNumber: company.crNumber ?? '',
          vatNumber: company.vatNumber ?? '',
          city: company.city ?? '',
          verificationStatus: company.verificationStatus,
          rejectionReason: company.verificationStatus === 'rejected' ? company.rejectionReason ?? null : null,
        });
      } catch (error) {
        console.error('Get verification info error:', error);
        res.status(500).json({ message: 'Server error' });
      }
    }
  );

  // PATCH verify-info lives in server/routes/company-verification.ts.

  // Invite team members to company
  app.post("/api/companies/:companyId/invite-team", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const { companyId } = req.params;
      const { invitations } = req.body; // Array of { email, role }

      if (!Array.isArray(invitations) || invitations.length === 0) {
        return res.status(400).json({ message: "At least one invitation is required" });
      }

      if (invitations.length > 20) {
        return res.status(400).json({ message: "Maximum 20 invitations at a time" });
      }

      // Verify the user is admin/owner of this company
      const userRole = await storage.getUserRoleInCompany(req.auth!.userId, companyId);
      if (!userRole || !['owner', 'admin'].includes(userRole)) {
        return res.status(403).json({ message: "Only owners and admins can invite team members" });
      }

      const company = await storage.getCompany(companyId);
      if (!company) {
        return res.status(404).json({ message: "Company not found" });
      }

      // Checked when the invite is SENT. An invitation already out is never
      // refused at accept time, and a pending one holds its seat meanwhile.
      try {
        await assertSeatAvailable(companyId, invitations.length);
      } catch (seatErr) {
        if (sendPlanRequired(res, seatErr)) return;
        throw seatErr;
      }

      const inviter = await storage.getUser(req.auth!.userId);
      if (!inviter) {
        return res.status(404).json({ message: "User not found" });
      }

      const results: { email: string; status: string }[] = [];

      for (const inv of invitations) {
        const { email, role } = inv;
        if (!email || !role || !ASSIGNABLE_ROLES.includes(role)) {
          results.push({ email: email || 'unknown', status: 'invalid' });
          continue;
        }

        // Check if user already exists and is in this company
        const existingUser = await storage.getUserByEmailInsensitive(email);
        if (existingUser) {
          const existingMembership = await storage.getUserRoleInCompany(existingUser.id, companyId);
          if (existingMembership) {
            results.push({ email, status: 'already_member' });
            continue;
          }
        }

        // Generate cryptographically secure invite token
        const inviteToken = crypto.randomBytes(32).toString('hex');

        // Persist invitation in database (expires in 7 days)
        await storage.createTeamInvitation({
          companyId,
          email,
          role,
          token: inviteToken,
          invitedBy: req.auth!.userId,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });

        // Send invitation email
        try {
          await sendTeamInviteEmail({
            email,
            inviterName: inviter.name,
            companyName: company.name,
            role,
            inviteToken,
            language: (inviter.language as 'en' | 'ar') || 'en',
          });
          results.push({ email, status: 'sent' });
          await storage.logMemberActivity({
            companyId,
            actorUserId: req.auth!.userId,
            action: 'member.invited',
            targetType: 'member',
            targetId: email,
            summary: `Invited ${email} as ${role}`,
            metadata: { email, role },
          });
        } catch (emailErr) {
          console.error(`[Email] Failed to send team invite to ${email}:`, emailErr);
          results.push({ email, status: 'email_failed' });
        }
      }

      res.json({ results });
    } catch (error) {
      console.error('Team invite error:', error);
      res.status(500).json({ message: "Failed to send invitations" });
    }
  });

  // Get team invitation details by token (public — no auth required so the page can load)
  app.get("/api/team-invitations/:token", async (req, res) => {
    try {
      const invitation = await storage.getTeamInvitationByToken(req.params.token);
      if (!invitation) {
        return res.status(404).json({ message: "Invitation not found" });
      }

      if (invitation.status !== 'pending') {
        return res.status(400).json({ message: "This invitation has already been used" });
      }

      if (new Date() > new Date(invitation.expiresAt)) {
        return res.status(400).json({ message: "This invitation has expired" });
      }

      res.json({
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        companyName: invitation.company.name,
        companyId: invitation.company.id,
        inviterName: invitation.inviter.name,
        expiresAt: invitation.expiresAt,
      });
    } catch (error) {
      console.error('Get team invitation error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Accept team invitation
  app.post("/api/team-invitations/:token/accept", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const invitation = await storage.getTeamInvitationByToken(req.params.token);
      if (!invitation) {
        return res.status(404).json({ message: "Invitation not found" });
      }

      if (invitation.status !== 'pending') {
        return res.status(400).json({ message: "This invitation has already been used" });
      }

      if (new Date() > new Date(invitation.expiresAt)) {
        return res.status(400).json({ message: "This invitation has expired" });
      }

      const user = await storage.getUser(req.auth!.userId);
      if (!user) {
        return res.status(404).json({ message: "User not found" });
      }

      // Verify the invitation is for this user's email
      if (user.email.toLowerCase() !== invitation.email.toLowerCase()) {
        return res.status(403).json({ message: "This invitation was sent to a different email address" });
      }

      // Check if already a member
      const existingRole = await storage.getUserRoleInCompany(user.id, invitation.companyId);
      if (existingRole) {
        // Mark invitation as accepted anyway
        await storage.updateTeamInvitation(invitation.id, { status: 'accepted', acceptedAt: new Date() } as any);
        return res.status(400).json({ message: "You are already a member of this company" });
      }

      // Add user to company with the invited role
      await storage.addUserToCompany({
        userId: user.id,
        companyId: invitation.companyId,
        roleInCompany: invitation.role,
        invitedBy: invitation.invitedBy,
      });

      // Mark invitation as accepted
      await storage.updateTeamInvitation(invitation.id, { status: 'accepted', acceptedAt: new Date() } as any);

      await storage.logMemberActivity({
        companyId: invitation.companyId,
        actorUserId: user.id,
        action: 'member.joined',
        targetType: 'member',
        targetId: user.id,
        summary: `Joined the company as ${invitation.role}`,
        metadata: { role: invitation.role, invitedBy: invitation.invitedBy },
      });

      // Generate new token with the new company as active
      const token = generateToken({
        userId: user.id,
        activeCompanyId: invitation.companyId,
        roleInCompany: invitation.role,
        isAdmin: user.isAdmin,
      });

      const company = invitation.company;
      const profile = await storage.getCompanyProfile(company.id);

      res.json({
        message: "Invitation accepted successfully",
        token,
        activeCompany: {
          id: company.id,
          name: company.name,
          slug: company.slug,
          verificationStatus: company.verificationStatus,
          onboardingState: company.onboardingState,
          role: invitation.role,
          profile: profile || null,
        },
      });
    } catch (error) {
      console.error('Accept team invitation error:', error);
      res.status(500).json({ message: "Failed to accept invitation" });
    }
  });

  // Get company members
  app.get("/api/companies/:companyId/members", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const { companyId } = req.params;
      const callerRole = await storage.getUserRoleInCompany(req.auth!.userId, companyId);
      if (!callerRole) {
        return res.status(403).json({ message: "Access denied" });
      }
      const members = await storage.getCompanyMembers(companyId);
      res.json(members.map(m => ({
        userId: m.userId,
        name: m.user.name,
        email: m.user.email,
        profilePictureUrl: m.user.profilePictureUrl,
        role: m.roleInCompany,
        joinedAt: m.joinedAt,
      })));
    } catch (error) {
      console.error('Get company members error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get member activity log (owners/admins only)
  app.get("/api/companies/:companyId/members/:userId/activity", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const { companyId, userId } = req.params;
      const callerRole = await storage.getUserRoleInCompany(req.auth!.userId, companyId);
      if (!callerRole || !['owner', 'admin'].includes(callerRole)) {
        return res.status(403).json({ message: "Only owners and admins can view member activity" });
      }
      const limit = Math.min(Number(req.query.limit) || 50, 100);
      const before = req.query.before ? new Date(String(req.query.before)) : undefined;
      const rows = await storage.getMemberActivity(companyId, userId, { limit, before });
      res.json(rows);
    } catch (error) {
      console.error('Get member activity error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Update member role
  app.patch("/api/companies/:companyId/members/:userId/role", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const { companyId, userId } = req.params;
      const { role } = req.body;

      const callerRole = await storage.getUserRoleInCompany(req.auth!.userId, companyId);
      if (!callerRole || (callerRole !== 'owner' && callerRole !== 'admin')) {
        return res.status(403).json({ message: "Only owners and admins can change roles" });
      }

      if (!ASSIGNABLE_ROLES.includes(role)) {
        return res.status(400).json({ message: "Invalid role" });
      }

      if (userId === req.auth!.userId) {
        return res.status(400).json({ message: "You cannot change your own role" });
      }

      const targetRole = await storage.getUserRoleInCompany(userId, companyId);
      if (!targetRole) {
        return res.status(404).json({ message: "Member not found" });
      }

      if (targetRole === 'owner') {
        return res.status(403).json({ message: "Cannot change the owner's role" });
      }

      if (callerRole === 'admin' && targetRole === 'admin') {
        return res.status(403).json({ message: "Admins cannot change other admins' roles" });
      }

      await storage.updateUserRole(userId, companyId, role);
      await storage.logMemberActivity({
        companyId,
        actorUserId: req.auth!.userId,
        action: 'member.role_changed',
        targetType: 'member',
        targetId: userId,
        summary: `Changed member role: ${targetRole} → ${role}`,
        metadata: { from: targetRole, to: role, memberId: userId },
      });
      res.json({ message: "Role updated successfully" });
    } catch (error) {
      console.error('Update member role error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Remove member from company
  app.delete("/api/companies/:companyId/members/:userId", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const { companyId, userId } = req.params;

      const callerRole = await storage.getUserRoleInCompany(req.auth!.userId, companyId);
      if (!callerRole || (callerRole !== 'owner' && callerRole !== 'admin')) {
        return res.status(403).json({ message: "Only owners and admins can remove members" });
      }

      if (userId === req.auth!.userId) {
        return res.status(400).json({ message: "You cannot remove yourself" });
      }

      const targetRole = await storage.getUserRoleInCompany(userId, companyId);
      if (!targetRole) {
        return res.status(404).json({ message: "Member not found" });
      }

      if (targetRole === 'owner') {
        return res.status(403).json({ message: "Cannot remove the company owner" });
      }

      if (callerRole === 'admin' && targetRole === 'admin') {
        return res.status(403).json({ message: "Admins cannot remove other admins" });
      }

      await storage.removeUserFromCompany(userId, companyId);
      await storage.logMemberActivity({
        companyId,
        actorUserId: req.auth!.userId,
        action: 'member.removed',
        targetType: 'member',
        targetId: userId,
        summary: `Removed team member`,
        metadata: { memberId: userId, previousRole: targetRole },
      });
      res.json({ message: "Member removed successfully" });
    } catch (error) {
      console.error('Remove member error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Switch active company
  app.post("/api/companies/switch/:companyId", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { companyId } = req.params;

      // Verify user has access to this company
      const role = await storage.getUserRoleInCompany(req.auth!.userId, companyId);
      if (!role) {
        return res.status(403).json({ message: "You don't have access to this company" });
      }

      // Get company details
      const company = await storage.getCompany(companyId);
      if (!company) {
        return res.status(404).json({ message: "Company not found" });
      }

      const profile = await storage.getCompanyProfile(companyId);

      // Generate new token with new active company
      const token = generateToken({
        userId: req.auth!.userId,
        activeCompanyId: companyId,
        roleInCompany: role,
        isAdmin: req.auth!.isAdmin
      });

      res.json({
        token,
        activeCompany: {
          id: company.id,
          name: company.name,
          slug: company.slug,
          accountType: company.accountType,
          verificationStatus: company.verificationStatus,
          onboardingState: company.onboardingState,
          rejectionReason: company.rejectionReason || null,
          role,
          profile: profile || null
        }
      });
    } catch (error) {
      console.error('Switch company error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Join a company/team instantly via its reusable join code, then switch into it.
  app.post("/api/companies/join-by-code", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const code = String(req.body.code || '').trim().toUpperCase();
      if (!code) return res.status(400).json({ message: "Join code is required" });

      const company = await storage.getCompanyByJoinCode(code);
      if (!company) return res.status(404).json({ code: 'INVALID_CODE', message: "That join code isn't valid." });
      if (company.accountType === 'individual') {
        return res.status(400).json({ message: "This code can't be used to join a workspace." });
      }

      let role = await storage.getUserRoleInCompany(req.auth!.userId, company.id);
      if (!role) {
        // The person typing the code isn't the one who can upgrade, so this is
        // a plain refusal with a message for them, not the owner's upgrade dialog.
        try {
          await assertSeatAvailable(company.id);
        } catch (seatErr) {
          if (seatErr instanceof PlanRequiredError) {
            return res.status(403).json({
              code: 'WORKSPACE_SEAT_LIMIT',
              message: "This workspace is on the free plan, which is for one person. Ask the workspace owner to upgrade so they can add you.",
            });
          }
          throw seatErr;
        }
        await storage.addUserToCompany({
          userId: req.auth!.userId,
          companyId: company.id,
          roleInCompany: 'member',
          invitedBy: null,
        });
        await storage.logMemberActivity({
          companyId: company.id,
          actorUserId: req.auth!.userId,
          action: 'member.joined',
          targetType: 'member',
          targetId: req.auth!.userId,
          summary: 'Joined via join code',
          metadata: { method: 'join_code' },
        });
        role = 'member';
      }

      const profile = await storage.getCompanyProfile(company.id);
      const token = generateToken({
        userId: req.auth!.userId,
        activeCompanyId: company.id,
        roleInCompany: role,
        isAdmin: req.auth!.isAdmin,
      });

      res.json({
        token,
        activeCompany: {
          id: company.id,
          name: company.name,
          slug: company.slug,
          accountType: company.accountType,
          verificationStatus: company.verificationStatus,
          onboardingState: company.onboardingState,
          rejectionReason: company.rejectionReason || null,
          role,
          profile: profile || null,
        },
      });
    } catch (error) {
      console.error('Join by code error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // View the active workspace's join code + shareable link (admins only).
  app.get("/api/company/join-code", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const roleInCompany = req.auth!.roleInCompany;
      if (roleInCompany !== 'owner' && roleInCompany !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }
      const company = await storage.getCompany(req.auth!.activeCompanyId!);
      if (!company) return res.status(404).json({ message: "Company not found" });
      // Individual workspaces have no join code (Q-035). This endpoint mints one
      // lazily when absent, so without this guard it would hand an individual
      // the very code we stopped creating.
      if (company.accountType === 'individual') {
        return res.status(403).json({ message: "Individual workspaces don't have a join code." });
      }
      let code = company.joinCode;
      if (!code) {
        code = await uniqueJoinCode();
        await storage.updateCompany(company.id, { joinCode: code });
      }
      res.json({ code, link: `/join/${code}` });
    } catch (error) {
      console.error('Get join code error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Regenerate the join code (admins only) — invalidates the old one.
  app.post("/api/company/join-code/regenerate", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const roleInCompany = req.auth!.roleInCompany;
      if (roleInCompany !== 'owner' && roleInCompany !== 'admin') {
        return res.status(403).json({ message: "Admin access required" });
      }
      const regenCompany = await storage.getCompany(req.auth!.activeCompanyId!);
      if (regenCompany?.accountType === 'individual') {
        return res.status(403).json({ message: "Individual workspaces don't have a join code." });
      }
      const code = await uniqueJoinCode();
      await storage.updateCompany(req.auth!.activeCompanyId!, { joinCode: code });
      res.json({ code, link: `/join/${code}` });
    } catch (error) {
      console.error('Regenerate join code error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get company profile by slug (public read)
  app.get("/api/companies/by-slug/:slug/profile", optionalAuth, async (req: AuthRequest, res) => {
    try {
      const { slug } = req.params;

      const company = await storage.getCompanyBySlug(slug);
      if (!company) {
        return res.status(404).json({ message: "Company not found" });
      }

      const profile = await storage.getCompanyProfile(company.id);

      const documents = (company.documents || {}) as Record<string, string | undefined>;
      const verifiedDocuments = company.verificationStatus === 'verified'
        ? ([
            'Commercial Registration',
            documents.vatCertificate ? 'VAT Certificate' : null,
            documents.gosiCertificate ? 'GOSI Certificate' : null,
            documents.nationalAddressCertificate ? 'National Address' : null,
          ].filter(Boolean) as string[])
        : [];

      // Gate the WhatsApp number by its visibility setting. 'public' → shown to
      // everyone; 'requesters' → only the profile owner and requesters whose
      // tenders this individual has applied to. Otherwise it's withheld and the
      // client shows a "unlocks when they apply to your tender" state.
      const safeProfile = await gateWhatsapp(profile, company.id, req);

      res.json({
        company: {
          id: company.id,
          name: company.name,
          slug: company.slug,
          legalName: company.legalName,
          category: company.category,
          city: company.city,
          accountType: company.accountType,
          verificationStatus: company.verificationStatus,
          certifications: company.certifications || [],
          crNumber: company.crNumber,
          vatNumber: company.vatNumber,
          createdAt: company.createdAt,
          verifiedAt: company.verifiedAt,
          verifiedDocuments,
        },
        profile: safeProfile,
      });
    } catch (error) {
      console.error('Get company profile by slug error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get company profile (public read; WhatsApp number gated by visibility)
  app.get("/api/companies/:companyId/profile", optionalAuth, async (req: AuthRequest, res) => {
    try {
      const { companyId } = req.params;

      const company = await storage.getCompany(companyId);
      if (!company) {
        return res.status(404).json({ message: "Company not found" });
      }

      const profile = await storage.getCompanyProfile(companyId);

      const documents = (company.documents || {}) as Record<string, string | undefined>;
      const verifiedDocuments = company.verificationStatus === 'verified'
        ? ([
            'Commercial Registration',
            documents.vatCertificate ? 'VAT Certificate' : null,
            documents.gosiCertificate ? 'GOSI Certificate' : null,
            documents.nationalAddressCertificate ? 'National Address' : null,
          ].filter(Boolean) as string[])
        : [];

      const safeProfile = await gateWhatsapp(profile, company.id, req);

      res.json({
        company: {
          id: company.id,
          name: company.name,
          slug: company.slug,
          legalName: company.legalName,
          category: company.category,
          city: company.city,
          accountType: company.accountType,
          verificationStatus: company.verificationStatus,
          certifications: company.certifications || [],
          crNumber: company.crNumber,
          vatNumber: company.vatNumber,
          createdAt: company.createdAt,
          verifiedAt: company.verifiedAt,
          verifiedDocuments,
        },
        profile: safeProfile,
      });
    } catch (error) {
      console.error('Get company profile error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Update company profile (and company details if provided)
  app.put("/api/companies/:companyId/profile", 
    authenticateToken, 
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const { companyId } = req.params;

        // Ensure user is updating their own company
        if (companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        const { displayName, bio, logoUrl, socialLinks, legalName, crNumber, vatNumber, city, category, tractionTheme, tags, companySize, portfolio, yearFounded, serviceAreas, languages, industriesServed, availabilityStatus, availabilityNote, introVideoUrl, stats, certifications: profileCertifications, insurancePolicies, whatsappNumber, whatsappVisibility, slug } = req.body;


        // Get current company
        const company = await storage.getCompany(companyId);
        if (!company) {
          return res.status(404).json({ message: "Company not found" });
        }

        // Check if profile exists
        const existingProfile = await storage.getCompanyProfile(companyId);
        if (!existingProfile) {
          return res.status(404).json({ message: "Company profile not found" });
        }

        // A managed logo must be a file issued for this company (any member's
        // upload); it is published once the profile is saved (S6). Re-sending the logo the profile already has is not
        // a change: it is accepted without an ownership check, without publishing
        // and without touching its ACL, so saving other fields works when a
        // colleague uploaded the logo — and saving never widens access to any file,
        // including a forged reference stored before S6. Checked before any write.
        const logoUnchanged = logoUrl !== undefined && logoUrl === existingProfile.logoUrl;
        const logoCheck: BrandAssetCheck = logoUnchanged
          ? { ok: true }
          : await checkBrandAssetReference(logoUrl, companyId, getObjectProvenance);
        if (!logoCheck.ok) {
          return res.status(400).json({ message: "Invalid logo", code: logoCheck.code, field: "logoUrl" });
        }

        // Legal details (legal name, CR, VAT, city) are verification data. They
        // are written through the verification store below, which refuses
        // changes while a request is under review and removes a verified badge
        // when the legal identity changes — never directly from here.
        const verificationPatch: VerificationDetailsPatch = {};
        if (legalName) verificationPatch.legalName = String(legalName);
        if (crNumber) verificationPatch.crNumber = String(crNumber);
        if (vatNumber !== undefined) verificationPatch.vatNumber = vatNumber === null ? null : String(vatNumber);
        if (city) verificationPatch.city = String(city);
        if (verificationPatch.crNumber && !CR_NUMBER_PATTERN.test(verificationPatch.crNumber.trim())) {
          return res.status(400).json({ message: "CR number must be exactly 10 digits" });
        }

        // Update company fields if provided
        const companyUpdates: any = {};
        if (category) companyUpdates.category = category;

        // Username (@handle) — stored as the company slug, drives /company/:slug.
        if (slug !== undefined && typeof slug === 'string') {
          const sanitized = slug.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
          if (sanitized !== company.slug) {
            if (sanitized.length < 3 || sanitized.length > 40) {
              return res.status(400).json({ message: "Username must be 3–40 characters (letters, numbers, dashes)" });
            }
            const existing = await storage.getCompanyBySlug(sanitized);
            if (existing && existing.id !== companyId) {
              return res.status(400).json({ message: "That username is already taken" });
            }
            companyUpdates.slug = sanitized;
          }
        }

        // Mark onboarding as completed if it was draft
        if (company.onboardingState === 'draft') {
          companyUpdates.onboardingState = 'completed';
        }

        // Locked, validated write of the legal details (see the note above).
        // Individuals and teams keep their status: they are auto-verified and
        // have no review path to send them back into (Q-015).
        if (Object.keys(verificationPatch).length > 0) {
          const { invalidated } = await verificationStore().saveDetails(companyId, req.auth!.userId, verificationPatch);
          if (invalidated) {
            await storage.logProductEvent({
              eventType: 'company_updated',
              companyId,
              userId: req.auth!.userId,
              metadata: { verificationReset: true, reason: 'legal_identity_changed' },
            });
          }
        }

        // Update company if there are changes
        if (Object.keys(companyUpdates).length > 0) {
          await storage.updateCompany(companyId, companyUpdates);
        }

        // Update profile
        const profileUpdates: any = {};
        if (displayName) profileUpdates.displayName = displayName;
        if (bio !== undefined) profileUpdates.bio = bio;
        if (logoUrl !== undefined) profileUpdates.logoUrl = logoUrl;
        if (socialLinks !== undefined) profileUpdates.socialLinks = socialLinks;
        if (whatsappNumber !== undefined) {
          profileUpdates.whatsappNumber = typeof whatsappNumber === 'string' && whatsappNumber.trim()
            ? whatsappNumber.trim().slice(0, 30)
            : null;
        }
        if (whatsappVisibility !== undefined) {
          if (!['requesters', 'public'].includes(whatsappVisibility)) {
            return res.status(400).json({ message: "Invalid whatsappVisibility" });
          }
          profileUpdates.whatsappVisibility = whatsappVisibility;
        }
        // WhatsApp is mandatory for individual profiles.
        if (company.accountType === 'individual') {
          const finalNumber = whatsappNumber !== undefined
            ? (typeof whatsappNumber === 'string' ? whatsappNumber.trim() : '')
            : existingProfile.whatsappNumber;
          if (!finalNumber) {
            return res.status(400).json({ message: "A WhatsApp number is required for individual profiles" });
          }
        }
        if (tractionTheme !== undefined) profileUpdates.tractionTheme = tractionTheme;
        if (tags !== undefined) profileUpdates.tags = tags;
        if (companySize !== undefined) profileUpdates.companySize = companySize;
        if (portfolio !== undefined) profileUpdates.portfolio = portfolio;
        if (yearFounded !== undefined) {
          const yf = yearFounded === null || yearFounded === '' ? null : Number(yearFounded);
          if (yf !== null && (!Number.isInteger(yf) || yf < 1800 || yf > new Date().getFullYear())) {
            return res.status(400).json({ message: "Invalid yearFounded" });
          }
          profileUpdates.yearFounded = yf;
        }
        if (serviceAreas !== undefined) profileUpdates.serviceAreas = Array.isArray(serviceAreas) ? serviceAreas.slice(0, 20) : [];
        if (languages !== undefined) profileUpdates.languages = Array.isArray(languages) ? languages.slice(0, 10) : [];
        if (industriesServed !== undefined) profileUpdates.industriesServed = Array.isArray(industriesServed) ? industriesServed.slice(0, 15) : [];
        if (availabilityStatus !== undefined) {
          const allowed = ['accepting', 'limited', 'booked'];
          if (availabilityStatus !== null && !allowed.includes(availabilityStatus)) {
            return res.status(400).json({ message: "Invalid availabilityStatus" });
          }
          profileUpdates.availabilityStatus = availabilityStatus;
        }
        if (availabilityNote !== undefined) {
          profileUpdates.availabilityNote = typeof availabilityNote === 'string' ? availabilityNote.slice(0, 200) : null;
        }
        if (introVideoUrl !== undefined) {
          if (introVideoUrl === null || introVideoUrl === '') {
            profileUpdates.introVideoUrl = null;
          } else if (typeof introVideoUrl === 'string') {
            const trimmed = introVideoUrl.trim().slice(0, 500);
            const isYouTube = /^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\//i.test(trimmed);
            const isVimeo = /^(https?:\/\/)?(www\.)?(vimeo\.com|player\.vimeo\.com)\//i.test(trimmed);
            if (!isYouTube && !isVimeo) {
              return res.status(400).json({ message: "Intro video must be a YouTube or Vimeo URL" });
            }
            profileUpdates.introVideoUrl = trimmed;
          } else {
            return res.status(400).json({ message: "Invalid introVideoUrl" });
          }
        }
        if (profileCertifications !== undefined) {
          if (!Array.isArray(profileCertifications)) {
            return res.status(400).json({ message: "Invalid certifications" });
          }
          if (profileCertifications.length > 15) {
            return res.status(400).json({ message: "Maximum 15 certifications allowed" });
          }
          const isIsoDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
          const cleaned = [] as any[];
          for (const item of profileCertifications) {
            if (!item || typeof item !== 'object') continue;
            const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : '';
            if (!name) continue;
            const entry: Record<string, unknown> = { name };
            if (typeof item.issuer === 'string' && item.issuer.trim()) entry.issuer = item.issuer.trim().slice(0, 120);
            if (item.expiryDate && isIsoDate(item.expiryDate)) entry.expiryDate = item.expiryDate;
            if (typeof item.documentUrl === 'string' && item.documentUrl.trim()) {
              entry.documentUrl = item.documentUrl.trim().slice(0, 1000);
              if (typeof item.documentName === 'string' && item.documentName.trim()) {
                entry.documentName = item.documentName.trim().slice(0, 200);
              }
            }
            cleaned.push(entry);
          }
          profileUpdates.certifications = cleaned;
        }
        if (insurancePolicies !== undefined) {
          if (!Array.isArray(insurancePolicies)) {
            return res.status(400).json({ message: "Invalid insurancePolicies" });
          }
          if (insurancePolicies.length > 5) {
            return res.status(400).json({ message: "Maximum 5 insurance policies allowed" });
          }
          const allowedTypes = ['general_liability', 'professional_indemnity', 'workers_compensation', 'public_liability', 'cyber', 'other'];
          const isIsoDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
          const cleaned = [] as any[];
          for (const item of insurancePolicies) {
            if (!item || typeof item !== 'object') continue;
            if (!allowedTypes.includes(item.type)) continue;
            const provider = typeof item.provider === 'string' ? item.provider.trim().slice(0, 120) : '';
            if (!provider) continue;
            const entry: Record<string, unknown> = { type: item.type, provider };
            if (item.coverageAmount != null && item.coverageAmount !== '') {
              const n = Number(item.coverageAmount);
              if (!Number.isFinite(n) || n < 0 || n > 1_000_000_000_000) {
                return res.status(400).json({ message: "Invalid coverageAmount" });
              }
              entry.coverageAmount = Math.floor(n);
            }
            if (typeof item.currency === 'string' && /^[A-Z]{3}$/.test(item.currency)) {
              entry.currency = item.currency;
            }
            if (item.expiryDate && isIsoDate(item.expiryDate)) entry.expiryDate = item.expiryDate;
            if (typeof item.documentUrl === 'string' && item.documentUrl.trim()) {
              entry.documentUrl = item.documentUrl.trim().slice(0, 1000);
              if (typeof item.documentName === 'string' && item.documentName.trim()) {
                entry.documentName = item.documentName.trim().slice(0, 200);
              }
            }
            cleaned.push(entry);
          }
          profileUpdates.insurancePolicies = cleaned;
        }
        if (stats !== undefined) {
          if (stats === null) {
            profileUpdates.stats = {};
          } else if (typeof stats === 'object' && !Array.isArray(stats)) {
            const allowedKeys = ['yearsInBusiness', 'projectsCompleted', 'clientsServed', 'repeatClientPct', 'citiesCovered', 'teamSize'] as const;
            const cleaned: Record<string, number> = {};
            for (const key of allowedKeys) {
              const raw = (stats as Record<string, unknown>)[key];
              if (raw === undefined || raw === null || raw === '') continue;
              const n = Number(raw);
              if (!Number.isFinite(n) || n < 0) {
                return res.status(400).json({ message: `Invalid stats.${key}` });
              }
              if (key === 'repeatClientPct' && n > 100) {
                return res.status(400).json({ message: "stats.repeatClientPct must be 0–100" });
              }
              if (n > 1_000_000) {
                return res.status(400).json({ message: `stats.${key} is too large` });
              }
              cleaned[key] = Math.floor(n);
            }
            profileUpdates.stats = cleaned;
          } else {
            return res.status(400).json({ message: "Invalid stats" });
          }
        }

        const profile = await storage.updateCompanyProfile(companyId, profileUpdates);
        if (logoCheck.publishPath) await publishCompanyObject(logoCheck.publishPath, companyId);

        res.json(profile);
      } catch (error: any) {
        if (sendVerificationError(res, error)) return;
        if (error?.code === '23505' && String(error?.constraint || '').includes('cr_number')) {
          return res.status(409).json({ code: 'CR_TAKEN', message: "This CR number is already registered to another workspace." });
        }
        console.error('Update company profile error:', error);
        res.status(400).json({ message: "Invalid profile data" });
      }
    }
  );

  // ==========================================================================
  // COMPANY DOCUMENT ROUTES
  // ==========================================================================

  // POST documents (attach a verification document) lives in
  // server/routes/company-verification.ts, with the explicit submit endpoint.

  // Get all documents for a company
  app.get("/api/companies/:companyId/documents",
    authenticateToken,
    async (req: AuthRequest, res) => {
      try {
        const { companyId } = req.params;
        const userId = req.auth!.userId;

        // Allow company members or platform admins
        if (!req.auth!.isAdmin) {
          const role = await storage.getUserRoleInCompany(userId, companyId);
          if (!role) {
            return res.status(403).json({ message: "Access denied" });
          }
        }

        const docs = await storage.getCompanyDocuments(companyId);
        res.json(docs);
      } catch (error) {
        console.error('Get company documents error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // ==========================================================================
  // TENDER ROUTES
  // ==========================================================================

  // Create tender
  app.post("/api/tenders",
    authenticateToken,
    requireCompanyContext,
    requireAccountType('company'),
    requireCompanyRole('admin'),
    requireVerifiedCompany,
    async (req: AuthRequest, res) => {
      try {
        const activeCompany = await storage.getCompany(req.auth!.activeCompanyId!);
        if (!activeCompany) {
          return res.status(404).json({ message: "Company not found" });
        }

        if (activeCompany.accountType !== 'company') {
          return res.status(403).json({
            message: 'Only company workspaces can create tenders.',
            code: 'ACCOUNT_TYPE_RESTRICTED',
          });
        }

        const {
          publishToMarketplace,
          marketplaceTenderType,
          marketplaceDocumentFee,
          marketplaceInquiryDeadline,
          marketplacePoFiles,
        } = req.body as {
          publishToMarketplace?: boolean;
          marketplaceTenderType?: string;
          marketplaceDocumentFee?: number | null;
          marketplaceInquiryDeadline?: string | null;
          marketplacePoFiles?: { fileUrl: string; originalName?: string | null }[];
        };

        const evalWeightError = validateEvalWeights(req.body.evaluationCriteria);
        if (evalWeightError) {
          return res.status(400).json({ message: evalWeightError });
        }

        const audienceTypes: unknown[] = req.body.targetAudienceTypes ?? ['company'];
        if (
          !Array.isArray(audienceTypes) ||
          audienceTypes.length === 0 ||
          !audienceTypes.every(t => ACCOUNT_TYPES.includes(t as AccountType))
        ) {
          return res.status(400).json({
            message: "targetAudienceTypes must be a non-empty array containing only 'company', 'team', or 'individual'",
          });
        }

        const result = await launchTenderFromPayload(req.body, {
          company: { id: activeCompany.id, verificationStatus: activeCompany.verificationStatus },
          user: { id: req.auth!.userId },
          source: 'web',
          marketplace: {
            publishToMarketplace,
            marketplaceTenderType,
            marketplaceDocumentFee,
            marketplaceInquiryDeadline,
            marketplacePoFiles,
          },
        });

        res.json(result.tender);
      } catch (error) {
        if (error instanceof CompanyNotVerifiedError) {
          return res.status(403).json({ message: error.message, requiresVerification: true });
        }
        if (sendPlanRequired(res, error)) return;
        if (error instanceof TenderFileError) {
          return res.status(400).json({ message: error.message, code: error.code, field: error.field });
        }
        if (error instanceof MarketplaceValidationError) {
          return res.status(400).json({ message: error.message });
        }
        if (error instanceof TenderContactError) {
          return res.status(400).json({ message: error.message, code: error.code, reason: error.reason, field: 'emailContact' });
        }
        if (error instanceof StructuredRequestError) return res.status(error.status).json(error.toBody());
        if ((error as any)?.name === 'ZodError') return sendTenderValidationError(res, error);
        console.error('Create tender error:', error);
        res.status(400).json({ message: "Invalid tender data" });
      }
    }
  );

  // Get company tenders
  app.get("/api/tenders",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const tenders = await storage.getTendersByCompany(req.auth!.activeCompanyId!);

        // Two grouped queries for every tender at once, instead of two
        // per-tender queries each (was 120 queries for 60 tenders).
        const tenderIds = tenders.map(t => t.id);
        const [offerCounts, invitedCounts] = await Promise.all([
          storage.getOfferCountsByTenders(tenderIds),
          storage.getInvitationCountsByTenders(tenderIds),
        ]);
        const tendersWithCounts = tenders.map((tender) => ({
          ...tender,
          offersCount: offerCounts.get(tender.id) ?? 0,
          invitedCount: invitedCounts.get(tender.id) ?? 0,
        }));

        res.json(tendersWithCounts);
      } catch (error) {
        console.error('Get tenders error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Invite an individual to one of the caller company's tenders. Companies only.
  // If the tender's audience doesn't include individuals, the client must
  // confirm adding that audience (addAudience=true); otherwise we return
  // AUDIENCE_MISMATCH so it can prompt the requester.
  app.post("/api/tenders/:id/invite-individual",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tenderId = req.params.id;
        const { individualCompanyId, addAudience } = req.body;
        if (!individualCompanyId) {
          return res.status(400).json({ message: "individualCompanyId is required" });
        }

        // Only company accounts may invite individuals.
        const requester = await storage.getCompany(req.auth!.activeCompanyId!);
        if (!requester || requester.accountType !== 'company') {
          return res.status(403).json({ message: "Only companies can invite individuals" });
        }

        const tender = await storage.getTender(tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== requester.id) {
          return res.status(403).json({ message: "You can only invite to your own tenders" });
        }

        const individual = await storage.getCompany(individualCompanyId);
        if (!individual || individual.accountType !== 'individual') {
          return res.status(404).json({ message: "Individual not found" });
        }

        // A finished tender stays finished. Widening the audience is a change to
        // who may bid, so it's only meaningful while the tender can still take
        // offers — draft (not yet out) or published (live). Once it's closed or
        // cancelled, neither the invite nor the audience change is allowed.
        // Published only, matching the picker in InviteToTenderModal. This was
        // an exclusion list ('closed' or 'cancelled') that disagreed with the
        // client's own exclusion list, so each accepted things the other
        // refused. Stating the one allowed status keeps them from drifting
        // apart again. (Q-020/Q-040)
        if (tender.status !== 'published') {
          return res.status(400).json({
            code: 'TENDER_NOT_OPEN',
            message: "Only published RFPs can have individuals invited to them.",
            status: tender.status,
          });
        }

        // Audience gate — confirm before widening the tender's audience.
        const audience: string[] = Array.isArray(tender.targetAudienceTypes)
          ? (tender.targetAudienceTypes as string[])
          : [];
        if (!audience.includes('individual')) {
          if (!addAudience) {
            return res.status(409).json({
              code: 'AUDIENCE_MISMATCH',
              message: "This tender isn't open to individuals yet.",
            });
          }
          await storage.updateTender(tenderId, { targetAudienceTypes: [...audience, 'individual'] } as any);
        }

        // Don't invite the same individual twice.
        const existing = await storage.getInvitationsByTender(tenderId);
        if (existing.some((inv) => inv.companyId === individualCompanyId)) {
          return res.status(409).json({ code: 'ALREADY_INVITED', message: "This individual is already invited." });
        }

        const invitation = await storage.createInvitation({
          tenderId,
          companyId: individualCompanyId,
          invitationToken: crypto.randomUUID(),
          status: 'pending',
        } as any);

        // Tell the invitee. Without this the invitation existed only as a row:
        // they were never emailed, and would find it only by chance in the
        // "Invited to you" strip on the marketplace.
        //
        // The tender's own invitationToken is used, not the invitation row's —
        // /invite/:id resolves the tender by that token, so it is the link that
        // actually opens the RFP.
        //
        // Deliberately not awaited and wrapped in its own catch: a mail failure
        // must not roll back or 500 an invitation that was created successfully.
        (async () => {
          try {
            const members = await storage.getCompanyMembers(individualCompanyId);
            const recipients = members
              .filter(m => m.user?.email)
              .map(m => ({ email: m.user.email, name: m.user.name, language: (m.user.language as any) || 'en' }));
            if (recipients.length === 0) return;
            await sendTenderInvitationEmail({
              recipients,
              requesterName: requester.name,
              tenderTitle: tender.title,
              tenderCategory: tender.category,
              deadline: tender.deadline ?? null,
              invitationToken: tender.invitationToken,
            });
          } catch (err) {
            console.error('[Invite] Failed to notify invited workspace:', err);
          }
        })();

        res.status(201).json({ id: invitation.id, tenderId, status: invitation.status });
      } catch (error) {
        console.error('Invite individual error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Invite a vendor to a tender by email address — including someone who has no
  // Bid account yet, which `invite-individual` cannot express because it takes a
  // workspace id. The recipient gets a link to the public RFP page, which already
  // serves logged-out visitors and hands them back to the RFP after they sign up.
  //
  // No expiry column is consulted: the invitation is good for exactly as long as
  // the tender is open. `GET /api/tenders/:id/invite` already refuses anything
  // that isn't published or draft, so a closed tender closes its invitations too.
  app.post("/api/tenders/:id/invite-by-email",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tenderId = req.params.id;
        const { email } = inviteByEmailSchema.parse(req.body);

        // Same three gates as invite-individual, in the same order, so the two
        // invite paths cannot drift apart on who may invite whom.
        const requester = await storage.getCompany(req.auth!.activeCompanyId!);
        if (!requester || requester.accountType !== 'company') {
          return res.status(403).json({ message: "Only companies can invite vendors" });
        }

        const tender = await storage.getTender(tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== requester.id) {
          return res.status(403).json({ message: "You can only invite to your own RFPs" });
        }
        if (tender.status !== 'published') {
          return res.status(400).json({
            code: 'TENDER_NOT_OPEN',
            message: "Only published RFPs can have vendors invited to them.",
            status: tender.status,
          });
        }

        const existing = await storage.getInvitationLinkByTenderAndEmail(tenderId, email);
        if (existing) {
          return res.status(409).json({ code: 'ALREADY_INVITED', message: "That address has already been invited to this RFP." });
        }

        const link = await storage.createInvitationLink({
          requesterCompanyId: requester.id,
          tenderId,
          vendorEmail: email,
          token: crypto.randomBytes(32).toString('hex'),
          status: 'pending',
        });

        // The email is the whole point of this endpoint, so unlike
        // invite-individual it is awaited: if it fails, the caller is told the
        // invitation did not go out rather than being shown a row that nobody
        // will ever receive.
        let delivery: { sent: string[]; failed: string[] } = { sent: [], failed: [] };
        try {
          const existingUser = await storage.getUserByEmailInsensitive(email);
          delivery = await sendTenderInvitationEmail({
            recipients: [{
              email,
              name: existingUser?.name || email,
              language: (existingUser?.language as any) || 'en',
            }],
            requesterName: requester.name,
            tenderTitle: tender.title,
            tenderCategory: tender.category,
            deadline: tender.deadline ?? null,
            invitationToken: tender.invitationToken,
            inviteRef: link.token,
          });
        } catch (err) {
          console.error('[Invite] Failed to email invited vendor:', err);
        }

        // Send failures come back as a `failed` entry, not a thrown error,
        // so checking only for exceptions would report every undelivered
        // invitation as sent.
        if (delivery.sent.length === 0) {
          // Drop the row. It only means "we emailed this address", which is now
          // false — and keeping it would make the duplicate check refuse the
          // retry the message is asking for.
          await storage.deleteInvitationLink(link.id);
          return res.status(502).json({
            code: 'EMAIL_FAILED',
            message: "We couldn't send the invitation email. Please try again.",
          });
        }

        res.status(201).json({
          id: link.id,
          email: link.vendorEmail,
          status: link.status,
          createdAt: link.createdAt,
        });
      } catch (error: any) {
        if (error?.name === 'ZodError') {
          return res.status(400).json({ message: error.issues?.[0]?.message || 'Invalid request' });
        }
        console.error('Invite by email error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Record that an emailed invitation was opened. Public on purpose — the whole
  // point is that the recipient has no account yet. The token is the only thing
  // proving anything, so an unknown one is a silent no-op rather than a 404 that
  // would let someone probe for valid tokens.
  app.post("/api/invitation-links/:token/opened", async (req, res) => {
    try {
      await storage.markInvitationLinkAccepted(req.params.token);
      res.json({ ok: true });
    } catch (error) {
      console.error('Mark invitation link opened error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Who has been invited to this RFP by email, and whether they've opened it.
  app.get("/api/tenders/:id/invite-links",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId!) {
          return res.status(403).json({ message: "You can only see invitations to your own RFPs" });
        }
        const links = await storage.getInvitationLinksByTender(req.params.id);
        res.json(links.map(l => ({
          id: l.id,
          email: l.vendorEmail,
          status: l.status,
          createdAt: l.createdAt,
          acceptedAt: l.acceptedAt,
        })));
      } catch (error) {
        console.error('List invite links error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Tenders the active workspace has been invited to (the "Invited" list).
  app.get("/api/my-invitations", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const invites = await storage.getInvitationsByCompany(req.auth!.activeCompanyId!);
      res.json(invites.map((inv) => ({
        id: inv.id,
        status: inv.status,
        invitedAt: inv.invitedAt,
        tender: {
          id: inv.tender.id,
          title: inv.tender.title,
          category: inv.tender.category,
          deadline: inv.tender.deadline,
          tenderType: inv.tender.tenderType,
          invitationToken: inv.tender.invitationToken,
        },
        requester: { id: inv.requester.id, name: inv.requester.name, slug: inv.requester.slug },
      })));
    } catch (error) {
      console.error('Get my invitations error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Individual Discovery was removed, not paused. Companies can no longer be
  // shown suggested individuals for a tender, and individuals are no longer
  // shown recommended tenders — both directions are gone. Individuals still see
  // the ordinary marketplace listing, audience-filtered to them. See Q-022/Q-024.

  // Get tender by ID
  app.get("/api/tenders/:id",
    authenticateToken,
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }

        // Live membership only (PB-1): a stale token's active company grants nothing.
        const claimedCompanyId = req.auth!.activeCompanyId;
        const userCompanyId = claimedCompanyId && (await storage.getUserRoleInCompany(req.auth!.userId, claimedCompanyId)) ? claimedCompanyId : null;

        // Owner company always has access
        if (tender.companyId === userCompanyId) {
          return res.json(tender);
        }

        // Everyone else: the shared read policy — approved marketplace (published),
        // invited (published/closed), offer holder (published/closed/cancelled),
        // never a draft (server/lib/tender-access.ts). Hidden price fields are withheld.
        const grant = await resolveTenderReadGrant(tender, { userId: req.auth!.userId, companyId: userCompanyId }, storage);
        if (grant) {
          return res.json(tenderForAudience(tender, userCompanyId));
        }

        return res.status(403).json({ message: "Access denied" });
      } catch (error) {
        console.error('Get tender error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get tender by invitation token (public endpoint for vendors)
  app.get("/api/tenders/by-token/:token", async (req, res) => {
    try {
      const tender = await storage.getTenderByInvitationToken(req.params.token);
      if (!tender) {
        return res.status(404).json({ message: "Tender not found or invitation expired" });
      }
      // A public link never serves a draft (only the owner may see one).
      if (tender.status === 'draft') {
        return res.status(404).json({ message: "Tender not found or invitation expired" });
      }

      // Unauthenticated: always the non-owner view.
      res.json(tenderForAudience(tender));
    } catch (error) {
      console.error('Get tender by token error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get tender for invitation page (public endpoint)
  app.get("/api/tenders/:id/invite", async (req, res) => {
    try {
      const idOrToken = req.params.id;
      let tender: any = null;
      let company: any = null;
      let profile: any = null;

      const tokenResult = await storage.getTenderByInvitationToken(idOrToken);
      if (tokenResult) {
        tender = tokenResult;
        company = tokenResult.company;
        profile = tokenResult.profile;
      } else {
        tender = await storage.getTender(idOrToken);
        if (tender) {
          company = await storage.getCompany(tender.companyId);
          profile = company ? await storage.getCompanyProfile(company.id) : null;
        }
      }

      if (!tender) {
        return res.status(404).json({ message: "Tender not found" });
      }

      // Only show published tenders — never a draft through a public link
      if (tender.status !== 'published') {
        return res.status(404).json({ message: "Tender not available" });
      }

      // Public endpoint: the non-owner view (hidden price fields and milestone amounts withheld).
      const view = tenderForAudience(tender);

      // Return only public information
      res.json({
        id: tender.id,
        title: tender.title,
        description: tender.description,
        budget: view.budget,
        budgetRange: view.budgetRange,
        deadline: tender.deadline,
        duration: tender.duration,
        status: tender.status,
        skills: tender.skills,
        scope: tender.scope,
        pricingModel: tender.pricingModel,
        milestones: view.milestones,
        voiceNoteUrl: tender.voiceNoteUrl,
        videoUrl: tender.videoUrl,
        projectTimeline: tender.projectTimeline,
        startDate: tender.startDate,
        endDate: tender.endDate,
        // Submission process fields
        submissionType: tender.submissionType,
        requestType: tender.requestType,
        itemizedPricing: tender.itemizedPricing,
        videoRequired: tender.videoRequired,
        // Inquiry/contact fields
        inquiryType: tender.inquiryType,
        whatsappContact: tender.whatsappContact,
        emailContact: tender.emailContact,
        // Evaluation and scope
        evaluationCriteria: tender.evaluationCriteria,
        objective: tender.objective,
        deliverables: tender.deliverables,
        vendorRequirements: tender.vendorRequirements,
        // Price display settings
        showPriceToVendors: tender.showPriceToVendors,
        projectSize: tender.projectSize,
        budgetMin: view.budgetMin,
        budgetMax: view.budgetMax,
        category: tender.category,
        attachments: tender.attachments,
        formCards: tender.formCards,
        language: tender.language || 'en',
        allowTranslation: tender.allowTranslation || false,
        translatedContent: tender.translatedContent ?? null,
        createdAt: tender.createdAt,
        company: company ? {
          id: company.id,
          name: company.name
        } : null,
        profile: profile ? {
          displayName: profile.displayName,
          logoUrl: profile.logoUrl
        } : null
      });
    } catch (error) {
      console.error('Get tender invite error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ============================================================================
  // TRANSLATION ENDPOINT
  // ============================================================================

  // Translate text content for a tender (used by vendor-side language toggle as fallback)
  app.post("/api/translate", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { texts, targetLanguage } = req.body;

      if (!texts || !Array.isArray(texts) || !targetLanguage) {
        return res.status(400).json({ message: "texts (array) and targetLanguage are required" });
      }

      if (!['en', 'ar'].includes(targetLanguage)) {
        return res.status(400).json({ message: "targetLanguage must be 'en' or 'ar'" });
      }

      const translations = await translateTexts(texts, targetLanguage as 'en' | 'ar');
      res.json({ translations });
    } catch (error) {
      console.error('Translation error:', error);
      res.status(500).json({ message: "Translation failed" });
    }
  });

  // Suggest a project description from the title + deliverables (custom form builder
  // and Bid Recommended template's "Suggest with AI" option on the description field)
  app.post("/api/tenders/suggest-description", authenticateToken, requireFeature('aiBuilder'), suggestDescriptionRateLimit, async (req: AuthRequest, res) => {
    try {
      const { title, deliverables, startDate, endDate, milestones, language } = req.body;

      if (!Array.isArray(deliverables) || deliverables.length === 0) {
        return res.status(400).json({ message: "deliverables (non-empty array) is required" });
      }

      const description = await suggestTenderDescription({
        title,
        deliverables,
        startDate: typeof startDate === 'string' ? startDate : undefined,
        endDate: typeof endDate === 'string' ? endDate : undefined,
        milestones: Array.isArray(milestones) ? milestones : undefined,
        language: language === 'ar' ? 'ar' : 'en',
      });

      if (!description) {
        return res.status(502).json({ message: "Could not generate a description" });
      }
      res.json({ description });
    } catch (error) {
      console.error('Suggest description error:', error);
      res.status(500).json({ message: "Failed to generate description" });
    }
  });

  // ============================================================================
  // TENDER Q&A ENDPOINTS
  // ============================================================================

  // Get questions for a tender (public - anonymous, no user info returned)
  app.get("/api/tenders/:id/questions", async (req, res) => {
    try {
      const tender = await storage.getTender(req.params.id);
      if (!tender) {
        return res.status(404).json({ message: "Tender not found" });
      }

      const questions = await storage.getTenderQuestions(req.params.id);

      let isOwner = false;
      const authHeader = req.headers.authorization;
      if (authHeader) {
        try {
          const token = authHeader.replace('Bearer ', '');
          const decoded = jwt.verify(token, process.env.JWT_SECRET || '') as any;
          if (decoded.activeCompanyId === tender.companyId) {
            const role = decoded.roleInCompany;
            if (role === 'owner' || role === 'admin') {
              isOwner = true;
            }
          }
        } catch {}
      }

      const result = await Promise.all(questions.map(async (q) => {
        const base: any = {
          id: q.id,
          question: q.question,
          answer: q.answer,
          answeredAt: q.answeredAt,
          createdAt: q.createdAt,
        };
        if (isOwner && q.askedByCompanyId) {
          const company = await storage.getCompany(q.askedByCompanyId);
          if (company) {
            base.askedByCompany = {
              id: company.id,
              name: company.name,
              legalName: company.legalName,
              crNumber: company.crNumber,
              vatNumber: company.vatNumber,
              city: company.city,
              category: company.category,
              verificationStatus: company.verificationStatus,
            };
            const profile = await storage.getCompanyProfile(company.id);
            if (profile) {
              base.askedByCompany.logoUrl = profile.logoUrl;
              base.askedByCompany.displayName = profile.displayName;
              base.askedByCompany.bio = profile.bio;
            }
          }
        }
        return base;
      }));

      res.json(result);
    } catch (error) {
      console.error('Get tender questions error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Post a question on a tender (requires login)
  app.post("/api/tenders/:id/questions",
    authenticateToken,
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }

        if (tender.status !== 'published') {
          return res.status(400).json({ message: "Tender is not accepting questions" });
        }

        if (tender.inquiryType !== 'inside_bid') {
          return res.status(400).json({ message: "This tender does not support platform Q&A" });
        }

        const { question } = req.body;
        if (!question || typeof question !== 'string' || question.trim().length === 0) {
          return res.status(400).json({ message: "Question is required" });
        }

        if (question.trim().length > 1000) {
          return res.status(400).json({ message: "Question must be under 1000 characters" });
        }

        const created = await storage.createTenderQuestion({
          tenderId: req.params.id,
          askedByUserId: req.auth!.userId,
          askedByCompanyId: req.auth!.activeCompanyId || null,
          question: question.trim(),
        });

        // Return anonymous version
        res.status(201).json({
          id: created.id,
          question: created.question,
          answer: created.answer,
          answeredAt: created.answeredAt,
          createdAt: created.createdAt,
        });

        // Fire-and-forget: notify tender owner admins of new question
        (async () => {
          try {
            const members = await storage.getCompanyMembers(tender.companyId!);
            const recipientsAll = members
              .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
              .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
            const recipients = await storage.filterRecipientsByPreference(
              recipientsAll, tender.companyId!, 'qa_activity', 'email',
            );
            await sendTenderQuestionNotification({
              tenderTitle: tender.title || 'Untitled Tender',
              tenderId: tender.id,
              questionText: created.question,
              recipients,
            });
          } catch (emailErr) {
            console.error('[Email] Tender question notification failed:', emailErr);
          }
        })();
      } catch (error) {
        console.error('Post tender question error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Answer a question (tender owner only)
  app.patch("/api/tenders/:id/questions/:questionId/answer",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }

        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Only the tender owner can answer questions" });
        }

        const { answer } = req.body;
        if (!answer || typeof answer !== 'string' || answer.trim().length === 0) {
          return res.status(400).json({ message: "Answer is required" });
        }

        const updated = await storage.answerTenderQuestion(req.params.questionId, answer.trim());

        res.json({
          id: updated.id,
          question: updated.question,
          answer: updated.answer,
          answeredAt: updated.answeredAt,
          createdAt: updated.createdAt,
        });

        // Fire-and-forget: notify all vendors who submitted offers that Q&A was updated.
        // Q&A pref is filtered against the vendor's own company prefs (their incoming inbox).
        (async () => {
          try {
            const offers = await storage.getOffersByTender(req.params.id);
            const uniqueCompanyIds = Array.from(new Set(offers.map(o => o.companyId)));
            const vendorRecipients: { email: string; name?: string; language?: 'en' | 'ar' }[] = [];
            for (const companyId of uniqueCompanyIds) {
              const members = await storage.getCompanyMembers(companyId);
              const perCompanyAll = members
                .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
                .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
              const perCompany = await storage.filterRecipientsByPreference(
                perCompanyAll, companyId, 'qa_activity', 'email',
              );
              for (const r of perCompany) {
                vendorRecipients.push({ email: r.email, name: r.name, language: r.language });
              }
            }
            await sendTenderAnswerNotification({
              tenderTitle: tender.title || 'Untitled Tender',
              tenderId: tender.id,
              questionText: updated.question,
              answerText: updated.answer || '',
              vendorRecipients,
            });
          } catch (emailErr) {
            console.error('[Email] Tender answer notification failed:', emailErr);
          }
        })();
      } catch (error) {
        console.error('Answer tender question error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Update tender
  app.patch("/api/tenders/:id",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }

        // Verify ownership
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        // Only allow editing draft or published tenders (not closed/cancelled)
        if (!['draft', 'published'].includes(tender.status)) {
          return res.status(400).json({ message: "Cannot edit closed or cancelled tenders" });
        }

        const evalWeightError = validateEvalWeights(req.body.evaluationCriteria);
        if (evalWeightError) {
          return res.status(400).json({ message: evalWeightError });
        }

        // A contact the request already has is not re-validated when it comes back
        // unchanged, so requests saved before the WhatsApp rule stay editable.
        const body = { ...req.body };
        if (typeof body.whatsappContact === 'string' && body.whatsappContact === tender.whatsappContact) delete body.whatsappContact;
        const updates = createTenderSchema.partial().parse(body);
        // Itemized requests: items, their mirror and the submission method are fixed
        // from publication (proposal §7); storage.updateTender enforces it too.
        if (tender.itemizedPricing) {
          const itemFields = (["deliverables", "submissionType"] as const).filter((k) => k in updates && !(k === "submissionType" && updates.submissionType === tender.submissionType));
          if (itemFields.length) return res.status(409).json({ message: new ItemsLockedError(itemFields).message, code: 'ITEMS_LOCKED', fields: itemFields });
        }
        // P8: once vendors have offered, what they priced against stays fixed.
        const specChanges = lockedSpecChanges(tender as Record<string, unknown>, updates as Record<string, unknown>);
        if (specChanges.length > 0 && (await storage.getOffersByTender(tender.id)).length > 0) {
          return res.status(409).json({ message: "This request already has offers, so its specification and quantities can no longer be changed.", code: 'SPEC_LOCKED', fields: specChanges });
        }
        if (contactProblem({ ...tender, ...updates })) {
          return res.status(400).json({ message: "Add a WhatsApp number or an email address for vendor questions.", code: 'INVALID_CONTACT', reason: 'missing', field: 'emailContact' });
        }
        // Newly added request files must be issued for this company (r8); files
        // already on the request are existing references and stay as they are.
        await assertTenderFilesAllowed(updates, tender, tender.companyId!, getObjectProvenance);
        if ((updates as { inquiryType?: string | null }).inquiryType === 'inside_bid' && tender.inquiryType !== 'inside_bid') {
          await assertFeature(tender.companyId!, 'qa');
        }
        const updatedTender = await storage.updateTender(req.params.id, updates);
        await storage.logMemberActivity({
          companyId: tender.companyId!,
          actorUserId: req.auth!.userId,
          action: 'tender.updated',
          targetType: 'tender',
          targetId: tender.id,
          summary: `Edited tender: ${tender.title || 'Untitled'}`,
          metadata: { tenderId: tender.id, fields: Object.keys(updates) },
        });
        res.json(updatedTender);
      } catch (error) {
        if (sendPlanRequired(res, error)) return;
        if (error instanceof TenderFileError) {
          return res.status(400).json({ message: error.message, code: error.code, field: error.field });
        }
        if (error instanceof ItemsLockedError) return res.status(409).json({ message: error.message, code: error.code, fields: error.fields });
        if (error instanceof SpecLockedError) return res.status(409).json({ message: error.message, code: error.code, fields: error.fields });
        if ((error as any)?.name === 'ZodError') return sendTenderValidationError(res, error);
        console.error('Update tender error:', error);
        res.status(400).json({ message: "Invalid tender data" });
      }
    }
  );

  // Update tender status
  app.patch("/api/tenders/:id/status",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }

        // Verify ownership
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        const { status } = req.body;
        if (!['draft', 'published', 'closed', 'cancelled'].includes(status)) {
          return res.status(400).json({ message: "Invalid status" });
        }

        if (tender.isMarketplace && tender.marketplaceStatus === 'approved' && ['cancelled', 'draft'].includes(status)) {
          return res.status(400).json({
            message: `Cannot ${status === 'draft' ? 'unpublish' : 'cancel'} a tender that is live on the marketplace. Contact admin to remove it first.`
          });
        }

        const validTransitions: Record<string, string[]> = {
          'draft': ['published', 'cancelled'],
          'published': ['draft', 'closed', 'cancelled'],
          'closed': [],
          'cancelled': []
        };

        if (!validTransitions[tender.status]?.includes(status)) {
          return res.status(400).json({ 
            message: `Cannot transition from ${tender.status} to ${status}` 
          });
        }

        await storage.updateTenderStatus(req.params.id, status);
        await storage.logMemberActivity({
          companyId: tender.companyId!,
          actorUserId: req.auth!.userId,
          action: 'tender.status_changed',
          targetType: 'tender',
          targetId: tender.id,
          summary: `Tender status: ${tender.status} → ${status}`,
          metadata: { tenderId: tender.id, from: tender.status, to: status },
        });
        res.json({ success: true });

        // Fire-and-forget: status change notifications
        (async () => {
          try {
            // Always notify requester team
            const members = await storage.getCompanyMembers(tender.companyId!);
            const requesterAll = members
              .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
              .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
            const requesterRecipients = await storage.filterRecipientsByPreference(
              requesterAll, tender.companyId!, 'tender_lifecycle', 'email',
            );

            if (['published', 'closed', 'cancelled'].includes(status)) {
              await sendTenderStatusNotification({
                newStatus: status as 'published' | 'closed' | 'cancelled',
                tenderTitle: tender.title || 'Untitled Tender',
                tenderId: tender.id,
                recipients: requesterRecipients,
              });
            }

            // When closing, also notify all vendors who submitted offers
            if (status === 'closed') {
              const requesterProfile = await storage.getCompanyProfile(tender.companyId!);
              const requesterCompany = await storage.getCompany(tender.companyId!);
              const requesterName = requesterProfile?.displayName || requesterCompany?.name || 'Unknown';

              const offers = await storage.getOffersByTender(tender.id);
              const uniqueCompanyIds = Array.from(new Set(offers.map(o => o.companyId)));
              const vendorRecipients: { email: string; name?: string; language?: 'en' | 'ar' }[] = [];
              for (const companyId of uniqueCompanyIds) {
                const vendorMembers = await storage.getCompanyMembers(companyId);
                const perCompanyAll = vendorMembers
                  .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
                  .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
                const perCompany = await storage.filterRecipientsByPreference(
                  perCompanyAll, companyId, 'tender_lifecycle', 'email',
                );
                for (const r of perCompany) {
                  vendorRecipients.push({ email: r.email, name: r.name, language: r.language });
                }
              }
              await sendTenderClosedToVendorsNotification({
                tenderTitle: tender.title || 'Untitled Tender',
                tenderId: tender.id,
                requesterCompanyName: requesterName,
                vendorRecipients,
              });
            }
          } catch (emailErr) {
            console.error('[Email] Tender status notification failed:', emailErr);
          }
        })();
      } catch (error) {
        console.error('Update tender status error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Delete tender
  app.delete("/api/tenders/:id",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }

        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        if (tender.isMarketplace && tender.marketplaceStatus === 'approved') {
          return res.status(400).json({ message: "Cannot delete a tender published on the marketplace. Contact admin to remove it first." });
        }

        await storage.deleteTender(req.params.id);
        await storage.logMemberActivity({
          companyId: tender.companyId!,
          actorUserId: req.auth!.userId,
          action: 'tender.deleted',
          targetType: 'tender',
          targetId: tender.id,
          summary: `Deleted tender: ${tender.title || 'Untitled'}`,
          metadata: { tenderId: tender.id },
        });
        res.json({ success: true });
      } catch (error) {
        console.error('Delete tender error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // ==========================================================================
  // AI BUDGET ESTIMATION ROUTES
  // ==========================================================================

  // Estimate budget using AI
  app.post("/api/ai/estimate-budget",
    authenticateToken,
    requireFeature('aiBuilder'),
    async (req: AuthRequest, res) => {
      try {
        const { title, projectType, projectObjective, keyDeliverables, projectDescription, voiceNoteUrl } = req.body;

        // Check if OpenAI API key is configured
        const openaiApiKey = process.env.OPENAI_API_KEY;
        if (!openaiApiKey) {
          return res.status(503).json({
            message: "AI budget estimation is not available. Please configure an OpenAI API key to use this feature."
          });
        }

        // Build context for AI
        const projectContext = `
Project Title: ${title || "Not specified"}
Project Type: ${projectType === "time-bound" ? "Time-bound project" : "Deliverable-based project"}
Project Objective: ${projectObjective || "Not specified"}
Key Deliverables: ${keyDeliverables?.length ? keyDeliverables.join(", ") : "Not specified"}
Project Description: ${projectDescription || "Not specified"}
${voiceNoteUrl ? "Note: Client has provided a voice note with additional details." : ""}
        `.trim();

        // Call OpenAI API
        const response = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${openaiApiKey}`,
          },
          body: JSON.stringify({
            model: "gpt-4o-mini",
            messages: [
              {
                role: "system",
                content: `You are a professional project cost estimator specializing in freelance and agency projects in Saudi Arabia.
Your task is to provide realistic budget estimates in Saudi Riyals (SAR).

Project Size Categories:
- Small Projects: Under 50,000 SAR
- Medium Projects: 50,000 - 250,000 SAR
- Large Projects: 250,000+ SAR

Guidelines for estimation by project type:
- Small advertising campaigns: 15,000 - 40,000 SAR
- Medium marketing campaigns: 50,000 - 150,000 SAR
- Large integrated campaigns: 200,000 - 500,000 SAR
- Web development (basic): 20,000 - 45,000 SAR
- Web development (e-commerce/complex): 60,000 - 180,000 SAR
- Enterprise web platforms: 250,000 - 600,000 SAR
- Mobile app development (simple): 40,000 - 80,000 SAR
- Mobile app development (complex): 100,000 - 300,000 SAR
- Logo and branding package: 10,000 - 40,000 SAR
- Full brand identity: 50,000 - 150,000 SAR
- Social media management (3 months): 30,000 - 80,000 SAR
- Video production (corporate): 25,000 - 100,000 SAR
- Video production (commercial): 80,000 - 250,000 SAR
- Content writing & strategy: 15,000 - 60,000 SAR

Always provide a realistic estimate based on Saudi Arabian market rates.
Response must be valid JSON with this exact structure:
{
  "estimatedBudget": <number>,
  "budgetRange": { "min": <number>, "max": <number> },
  "breakdown": [{ "item": "<string>", "amount": <number> }],
  "reasoning": "<brief explanation in 1-2 sentences>"
}`
              },
              {
                role: "user",
                content: `Please estimate the budget for this project:\n\n${projectContext}`
              }
            ],
            temperature: 0.7,
            max_tokens: 500,
          }),
        });

        if (!response.ok) {
          const errorData = await response.json().catch(() => ({}));
          console.error("OpenAI API error:", errorData);
          throw new Error("Failed to get AI estimate");
        }

        const data = await response.json();
        const content = data.choices?.[0]?.message?.content;

        if (!content) {
          throw new Error("Empty response from AI");
        }

        // Parse the JSON response
        let estimate;
        try {
          // Try to extract JSON from the response (in case there's extra text)
          const jsonMatch = content.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            estimate = JSON.parse(jsonMatch[0]);
          } else {
            throw new Error("No JSON found in response");
          }
        } catch (parseError) {
          console.error("Failed to parse AI response:", content);
          // Provide a fallback estimate
          estimate = {
            estimatedBudget: 7500,
            budgetRange: { min: 5000, max: 10000 },
            breakdown: [
              { item: "Project execution", amount: 5000 },
              { item: "Management & coordination", amount: 2500 }
            ],
            reasoning: "Based on typical project costs in the Saudi market."
          };
        }

        res.json(estimate);
      } catch (error) {
        console.error("AI budget estimation error:", error);
        res.status(500).json({ message: "Failed to estimate budget. Please try again." });
      }
    }
  );

  // Suggest category using AI
  app.post("/api/ai/suggest-category",
    authenticateToken,
    async (req: AuthRequest, res) => {
      try {
        const { title, description, objective, skills, deliverables } = req.body;
        const category = await suggestTenderCategory({ title, description, objective, skills, deliverables });
        res.json({ category });
      } catch (error) {
        console.error("AI category suggestion error:", error);
        res.status(500).json({ message: "Failed to suggest category." });
      }
    }
  );

  // ==========================================================================
  // AI PROPOSAL ANALYSIS ROUTES
  // ==========================================================================

  // Get existing proposal analyses for a tender
  app.get("/api/ai/proposal-analysis/:tenderId",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Only the tender owner can view analyses" });
        }

        const analyses = await storage.getProposalAnalysesByTender(req.params.tenderId);
        // Join with offer + company data
        const offersData = await storage.getOffersByTender(req.params.tenderId);
        const enriched = analyses.map(analysis => {
          const offerData = offersData.find(o => o.id === analysis.offerId);
          return {
            ...analysis,
            offer: offerData ? {
              id: offerData.id,
              quotePrice: offerData.quotePrice,
              pricingTotal: offerData.pricingTotal,
              pricingSubtotal: offerData.pricingSubtotal,
              pricingVat: offerData.pricingVat,
              vatApplied: offerData.vatApplied,
              vatRateBp: offerData.vatRateBp,
              alternativesCount: offerPrice(offerData)?.kind === "itemized" ? (offerPrice(offerData) as { alternatives: number }).alternatives : 0,
              notes: offerData.notes,
              technicalFileUrl: offerData.technicalFileUrl,
              financialFileUrl: offerData.financialFileUrl,
              combinedFileUrl: offerData.combinedFileUrl,
              videoUrl: offerData.videoUrl,
              status: offerData.status,
              submittedAt: offerData.submittedAt,
            } : null,
            company: offerData ? {
              id: offerData.company.id,
              name: offerData.company.name,
              category: offerData.company.category,
              verificationStatus: offerData.company.verificationStatus,
              displayName: (offerData as any).profile?.displayName,
              logoUrl: (offerData as any).profile?.logoUrl,
            } : null,
          };
        });

        res.json(enriched);
      } catch (error) {
        console.error("Proposal analysis fetch error:", error);
        res.status(500).json({ message: "Failed to fetch analyses" });
      }
    }
  );

  // Retry helper for AI API calls with exponential backoff
  async function fetchWithRetry(url: string, options: RequestInit, maxRetries = 4): Promise<globalThis.Response> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const response = await fetch(url, options);
      if (response.status === 429 && attempt < maxRetries) {
        const retryAfter = response.headers.get('retry-after');
        const waitMs = retryAfter ? parseInt(retryAfter) * 1000 : Math.min(5000 * Math.pow(2, attempt), 60000);
        console.log(`Rate limited (429), retrying in ${waitMs}ms (attempt ${attempt + 1}/${maxRetries})`);
        await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
      }
      return response;
    }
    throw new Error("Max retries exceeded for AI API call");
  }

  // ─── Agent 1: RFP Analyst (gpt-4.1 for accurate document extraction) ───────
  // Runs ONCE per tender. Reads only RFP data and extracts a list of
  // specific, concrete, measurable requirements. Result is cached on the tender.
  async function extractRFPRequirements(
    config: { url: string; key: string },
    tender: any,
    language: 'en' | 'ar' = 'en',
  ): Promise<string[]> {
    const lines: string[] = [];

    if (tender.deliverables && Array.isArray(tender.deliverables)) {
      tender.deliverables.forEach((d: any) => {
        lines.push(`Deliverable: ${d.name}${d.description ? ' — ' + d.description : ''}${d.quantity ? ' (Qty: ' + d.quantity + ' ' + (d.unit || '') + ')' : ''}`);
      });
    }
    if (tender.vendorRequirements && Array.isArray(tender.vendorRequirements)) {
      tender.vendorRequirements.forEach((r: any) => {
        lines.push(`[${r.type?.toUpperCase() || 'REQUIREMENT'}] ${r.text}`);
      });
    }
    if (tender.evaluationCriteria && typeof tender.evaluationCriteria === 'object') {
      const ec = tender.evaluationCriteria as any;
      if (Array.isArray(ec.requirements)) {
        ec.requirements.forEach((r: any) => lines.push(`Criterion: ${r.categoryId}/${r.requirementId}: ${r.value}`));
      }
      if (Array.isArray(ec.customCriteria)) {
        ec.customCriteria.forEach((c: any) => lines.push(`Criterion: ${c.text || c.name}`));
      }
    }
    if (tender.milestones && Array.isArray(tender.milestones)) {
      tender.milestones.forEach((m: any) => {
        lines.push(`Milestone: ${m.name}${m.amount ? ' — SAR ' + m.amount : ''}${m.dueDate ? ' (due: ' + m.dueDate + ')' : ''}`);
      });
    }

    const rfpContext = [
      `Title: ${tender.title}`,
      `Description: ${tender.description}`,
      tender.budget ? `Budget: ${tender.budget} ${tender.currency || 'SAR'}` : null,
      lines.length > 0 ? lines.join("\n") : null,
    ].filter(Boolean).join("\n\n");

    const aiResponse = await fetchWithRetry(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.key}` },
      body: JSON.stringify({
        model: "gpt-4.1",
        messages: [
          {
            role: "system",
            content: language === 'ar'
              ? `تعليمات حاسمة: اكتب بالكامل بالعربية وبأسلوب سعودي. تخيّل أنك محلل مشتريات سعودي يستخرج اشتراطات من كراسة شروط ومواصفات. استخدم المصطلحات السعودية المعتمدة في المناقصات مثل: "اشتراط"، "مواصفة"، "شهادة GOSI"، "سجل تجاري"، "خطاب ضمان ابتدائي". لا تستخدم الإنجليزية أبداً.

أنت محلل مشتريات. مهمتك الوحيدة هي قراءة المناقصة واستخراج قائمة باشتراطات محددة وقابلة للقياس يجب على أي مورد فائز تلبيتها.

القواعد:
- استخرج من 5 إلى 15 اشتراطاً. كن محدداً — لا "قدرة تقنية" بل "شهادة ISO 27001".
- شمّل: الشهادات، الكميات، الميزانيات، الجداول الزمنية، مواصفات التسليمات، المؤهلات الإلزامية.
- كل اشتراط يجب أن يكون عبارة قصيرة (3–10 كلمات)، وليس جملة.
- اكتب كل المتطلبات باللغة العربية فقط. مثال: ["شهادة جودة ISO 27001", "ميزانية 500,000 ريال", "5 تقارير شهرية", "شهادة GOSI"]
- أجب بمصفوفة JSON فقط.`
              : `You are a Saudi procurement analyst specializing in evaluating tenders and vendor proposals. Your only job is to read a tender/RFP and extract a list of specific, concrete, measurable requirements that any winning vendor must address. Think like a procurement officer reviewing a Scope of Work document — focus on what is contractually required, not general capabilities.

Domain context: This is a Saudi procurement context. Requirements may include Saudi-specific items such as GOSI certificate, commercial registration (CR), Zakat certificate, bid bond, performance bond, Nitaqat compliance, SASO certification, and VAT registration.

Rules:
- Extract 5–15 requirements. Be specific — not "technical capability" but "ISO 27001 certification".
- Include: certifications, quantities, budgets, timelines, deliverable specs, mandatory qualifications.
- Each requirement must be a short phrase (3–10 words), not a sentence.
- Respond with ONLY a JSON array of strings. Example: ["GOSI certificate", "SAR 500,000 budget cap", "5 monthly reports", "ISO 27001 certification", "commercial registration (CR)"]`,
          },
          {
            role: "user",
            content: `Extract the specific requirements from this RFP:\n\n${rfpContext}`,
          },
        ],
        temperature: 0.1,
        max_tokens: 600,
      }),
    });

    if (!aiResponse.ok) throw new Error(`RFP Agent returned ${aiResponse.status}`);
    const data = await aiResponse.json();
    const content = data.choices?.[0]?.message?.content || "";
    const match = content.match(/\[[\s\S]*\]/);
    if (!match) return [];
    try {
      const parsed = JSON.parse(match[0]);
      return Array.isArray(parsed) ? parsed.filter((r: any) => typeof r === 'string') : [];
    } catch {
      return [];
    }
  }

  // ─── Translation helper: EN requirements → AR requirements ─────────────────
  // Translates the canonical English requirement list to Arabic for display,
  // keeping a 1:1 mapping so coverage results are consistent across languages.
  async function translateRequirements(
    config: { url: string; key: string },
    enRequirements: string[],
  ): Promise<string[]> {
    const aiResponse = await fetchWithRetry(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.key}` },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `أنت مترجم متخصص في مصطلحات المشتريات والمناقصات السعودية. ترجم كل عنصر من الإنجليزية إلى العربية بأسلوب سعودي رسمي. حافظ على نفس عدد العناصر وبنفس الترتيب. استخدم المصطلحات السعودية المعتمدة (مثل: "شهادة GOSI"، "سجل تجاري"، "شهادة زكاة"). أجب بمصفوفة JSON فقط.`,
          },
          {
            role: "user",
            content: `Translate these procurement requirements to Arabic:\n${JSON.stringify(enRequirements)}`,
          },
        ],
        temperature: 0.1,
        max_tokens: 600,
      }),
    });

    if (!aiResponse.ok) throw new Error(`Translation returned ${aiResponse.status}`);
    const data = await aiResponse.json();
    const content = data.choices?.[0]?.message?.content || "";
    const match = content.match(/\[[\s\S]*\]/);
    if (!match) return enRequirements;
    try {
      const parsed = JSON.parse(match[0]);
      if (!Array.isArray(parsed) || parsed.length !== enRequirements.length) return enRequirements;
      const allStrings = parsed.every((r: any) => typeof r === 'string' && r.trim().length > 0);
      if (!allStrings) return enRequirements;
      return parsed as string[];
    } catch {
      return enRequirements;
    }
  }

  // ─── Agent 2: Proposal Extractor ────────────────────────────────────────────
  // Runs once per offer. Reads ONLY the vendor's proposal document and extracts
  // raw facts: structure, deliverables, and financials. No RFP context needed.
  async function extractProposalFacts(
    config: { url: string; key: string },
    companyName: string,
    proposalText: string,
    priceContext?: string | null,
    notes?: string | null,
    language: 'en' | 'ar' = 'en',
  ): Promise<{
    executiveSummary: string | null;
    tableOfContents: { section: string; pageRange: string }[] | null;
    deliverables: string[] | null;
    financial: { total?: number; breakdown?: { item: string; amount: number }[]; paymentTerms?: string; vat?: number } | null;
  }> {
    const offerContext = [
      `Vendor: ${companyName}`,
      priceContext ?? null,
      notes ? `Vendor Notes: ${notes}` : null,
      proposalText || "Note: No proposal document provided",
    ].filter(Boolean).join("\n\n");

    const aiResponse = await fetchWithRetry(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.key}` },
      body: JSON.stringify({
        model: "gpt-4.1",
        messages: [
          {
            role: "system",
            content: language === 'ar'
              ? `تعليمات حاسمة: يجب أن تكتب بالكامل باللغة العربية وبأسلوب سعودي أصيل. تخيّل أنك موظف مشتريات سعودي يكتب تقرير تقييم عرض مقدّم. استخدم المصطلحات السعودية المتعارف عليها في المناقصات والمشتريات الحكومية والخاصة مثل: "المورّد" أو "المقاول"، "الجهة المالكة"، "كراسة الشروط والمواصفات"، "ترسية"، "اشتراطات"، "بند"، "دفعة"، "خطاب ضمان"، "مستخلص". اكتب الملخص التنفيذي كأنه مكتوب من شخص سعودي يشتغل في إدارة المشتريات — مباشر وواضح وبدون تكلّف. الأرقام تبقى أرقام. لا تستخدم الإنجليزية أبداً في أي حقل نصي.

أنت مستخرج وثائق عروض. مهمتك الوحيدة هي قراءة عرض المورّد واستخراج محتواه الحقيقي.

استخرج الحقائق فقط. لا آراء، لا درجات، لا مقارنات مع كراسة الشروط.

قواعد حاسمة لاستخراج المالية:
- حقل "total" يجب أن يكون السعر الإجمالي كما ذكره المورّد بالضبط. إذا ذكر المورّد رسوم شهرية (مثل "1000 ريال/شهر")، استخدم هذا المبلغ كما هو — لا تضربه أو تحسبه سنوياً.
- لا تجمع المبالغ لحساب الإجمالي. أذكر الإجمالي فقط إذا ذكره المورّد صراحة.
- بنود التفصيل يجب أن تكون بنود مختلفة فعلاً. لا تكرر نفس التكلفة بأسماء مختلفة (مثل "شروط الدفع" و"رسوم شهرية" إذا كانوا نفس المبلغ).
- شروط الدفع تُنقل كما وردت في العرض (مثل "1000 ريال شهرياً" أو "50% مقدم و50% عند التسليم").

أجب بـ JSON صالح فقط بهذا الهيكل بالضبط:
{
  "executiveSummary": "<4 أسطر كحد أقصى. لخّص العرض بأسلوب سعودي مباشر — وش قدّم المورّد وكم السعر وايش أبرز النقاط؟>",
  "tableOfContents": [{ "section": "اسم القسم بالعربية", "pageRange": "..." }],
  "deliverables": ["<التسليمات كما وردت في العرض بالعربية>"],
  "financial": { "total": <number or null — فقط إذا ذكره المورّد صراحة>, "breakdown": [{ "item": "اسم البند بالعربية", "amount": <number> }], "paymentTerms": "<شروط الدفع كما وردت في العرض أو null>", "vat": <number or null> }
}`
              : `You are a Saudi procurement officer writing a proposal evaluation report. Your only job is to read a vendor's proposal and extract its factual content — as if you are documenting what the vendor actually offered for an internal procurement review.

Extract facts only. No opinions, no scores, no comparisons to any RFP. Be direct and precise, the way a procurement team would document a submitted bid.

Domain context: This is a Saudi procurement context. Financial figures are in SAR. Deliverables, payment terms, and milestones should be captured verbatim as the vendor described them.

CRITICAL financial extraction rules:
- The "total" field must be the total price as explicitly stated by the vendor in their proposal. If the vendor states a monthly/recurring fee (e.g. "1000 SAR/month"), use that single amount as the total — do NOT multiply or annualize it.
- Do NOT calculate or sum up amounts to produce a total. Only report the total if the vendor explicitly states one.
- Breakdown items must be distinct line items from the proposal. Do NOT list the same cost twice under different labels (e.g. "payment terms" and "monthly fee" referring to the same amount should only appear once).
- Payment terms should capture the payment structure verbatim (e.g. "1000 SAR per month", "50% upfront, 50% on delivery").

Respond with ONLY valid JSON in this exact structure:
{
  "executiveSummary": "<4 lines max. Factual and direct — what did the vendor propose, at what price, and what are the key highlights?>",
  "tableOfContents": [{ "section": "...", "pageRange": "..." }],
  "deliverables": ["<verbatim deliverable from proposal>"],
  "financial": { "total": <number or null — only if explicitly stated by vendor>, "breakdown": [{ "item": "...", "amount": <number> }], "paymentTerms": "<verbatim payment structure from proposal or null>", "vat": <number or null> }
}`,
          },
          {
            role: "user",
            content: `Extract facts from this proposal:\n\n${offerContext}`,
          },
        ],
        temperature: 0.1,
        max_tokens: 1500,
      }),
    });

    if (!aiResponse.ok) throw new Error(`Proposal Extractor returned ${aiResponse.status}`);
    const data = await aiResponse.json();
    const content = data.choices?.[0]?.message?.content || "";
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return { executiveSummary: null, tableOfContents: null, deliverables: null, financial: null };
    try {
      const parsed = JSON.parse(match[0]);
      return {
        executiveSummary: parsed.executiveSummary || null,
        tableOfContents: parsed.tableOfContents || null,
        deliverables: parsed.deliverables || null,
        financial: parsed.financial || null,
      };
    } catch {
      return { executiveSummary: null, tableOfContents: null, deliverables: null, financial: null };
    }
  }

  // ─── Agent 3: Requirements Checker ──────────────────────────────────────────
  // Runs once per offer. Given the RFP requirements list (from Agent 1) and the
  // proposal text, determines which requirements are addressed and on which page.
  async function checkRequirementsCoverage(
    config: { url: string; key: string },
    requirements: string[],
    proposalText: string,
    language: 'en' | 'ar' = 'en',
  ): Promise<Record<string, string>> {
    if (requirements.length === 0 || !proposalText) return {};

    const aiResponse = await fetchWithRetry(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.key}` },
      body: JSON.stringify({
        model: "gpt-4.1",
        messages: [
          {
            role: "system",
            content: language === 'ar'
              ? `تعليمات حاسمة: اكتب بالكامل بالعربية بأسلوب سعودي. استخدم مفاتيح الاشتراطات العربية كما هي في مفاتيح JSON. مراجع الصفحات تكون بالعربي: "صفحة X". إذا ما لقيت الاشتراط اكتب: "غير موجود". لا تستخدم الإنجليزية.

أنت مدقق امتثال في إدارة المشتريات. لديك قائمة باشتراطات المناقصة وعرض المورّد. لكل اشتراط، ابحث عن الصفحة المحددة في العرض التي تعالجه.

القواعد:
- إذا تمت معالجته، أجب بـ "صفحة X" (مثال: "صفحة 4") أو "صفحات X–Y".
- إذا لم يُذكر في أي مكان بالعرض، اكتب: "غير موجود".
- كن صارماً — لا تعتبره موجوداً إلا إذا تناوله العرض صراحةً.
- استخدم نصوص الاشتراطات كما هي مفاتيح JSON بالضبط.
أجب بـ JSON object فقط. مثال:
{ "شهادة GOSI": "صفحة 7", "شهادة ISO 27001": "غير موجود", "5 تقارير شهرية": "صفحة 12" }`
              : `You are a compliance officer on a Saudi procurement evaluation team. You are given a list of RFP requirements and a vendor's proposal. For each requirement, find the exact page in the proposal where it is addressed — as if you are filling out a compliance checklist for an official bid evaluation.

Important: The proposal document may be written in Arabic. Match requirements by meaning and concept, not just exact English wording. For example, "Strong analytical skills" should match "مهارات تحليلية قوية" in the proposal.

Rules:
- If addressed (in any language), respond with "page X" (e.g. "page 4") or "pages X–Y".
- If not addressed anywhere in the proposal, respond with "Not Found".
- Be strict — only mark as found if the proposal explicitly addresses it. Inferred or implied coverage does not count.
- Use the requirement strings exactly as given as JSON keys.
Respond with ONLY a JSON object. Example:
{ "GOSI certificate": "page 7", "ISO 27001 certification": "Not Found", "5 monthly reports": "page 12", "commercial registration (CR)": "page 2" }`,
          },
          {
            role: "user",
            content: `RFP Requirements:\n${requirements.map((r, i) => `${i + 1}. ${r}`).join("\n")}\n\nProposal:\n${proposalText}`,
          },
        ],
        temperature: 0.1,
        max_tokens: 800,
      }),
    });

    if (!aiResponse.ok) throw new Error(`Requirements Checker returned ${aiResponse.status}`);
    const data = await aiResponse.json();
    const content = data.choices?.[0]?.message?.content || "";
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return {};
    try {
      const parsed = JSON.parse(match[0]);
      return typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  // ─── Orchestrator ────────────────────────────────────────────────────────────
  // Coordinates the 3 agents for a single offer. Agent 1 result is cached on
  // the tender so it only runs once even when analyzing multiple vendors.
  async function analyzeOfferWithAI(
    config: { url: string; key: string },
    tender: any,
    offerData: any,
    language: 'en' | 'ar' = 'en',
  ) {
    const companyName = (offerData as any).profile?.displayName || offerData.company.name;

    // Check if video-only with no other data
    const isVideoOnly = tender.submissionType === 'video_only' &&
      !offerData.quotePrice && !offerData.pricingTotal && !offerData.notes && !offerData.technicalFileUrl && !offerData.financialFileUrl;

    if (isVideoOnly) {
      return await storage.createProposalAnalysis({
        tenderId: tender.id,
        offerId: offerData.id,
        status: "skipped",
        errorMessage: "Video-only submission requires manual review",
        createdAt: new Date(),
      });
    }

    // ── Step 1: Get RFP requirements (Agent 1) — always extract in English first
    // to ensure consistency, then translate for Arabic display.
    let enRequirements: string[] = tender.rfpRequirements || [];
    if (enRequirements.length === 0) {
      try {
        enRequirements = await extractRFPRequirements(config, tender, 'en');
        await storage.updateTender(tender.id, { rfpRequirements: enRequirements } as any);
        tender.rfpRequirements = enRequirements;
      } catch (err) {
        console.error(`Agent 1 (RFP Analyst) failed for tender ${tender.id}:`, err);
      }
    }

    let requirements = enRequirements;
    if (language === 'ar' && enRequirements.length > 0) {
      let arRequirements: string[] = tender.rfpRequirementsAr || [];
      if (arRequirements.length === 0) {
        try {
          arRequirements = await translateRequirements(config, enRequirements);
          await storage.updateTender(tender.id, { rfpRequirementsAr: arRequirements } as any);
          tender.rfpRequirementsAr = arRequirements;
        } catch (err) {
          console.error(`Requirements translation failed for tender ${tender.id}:`, err);
          arRequirements = enRequirements;
        }
      }
      requirements = arRequirements;
    }

    // ── Step 2: Extract proposal text (shared input for Agents 2 & 3)
    let proposalText = "";
    try {
      // Only files the offer really owns are read (server/lib/offer-file-extraction.ts).
      const { fetchAndExtractFile } = await import("./textExtraction");
      const { text, withheld } = await trustedOfferProposalText(offerData, { getObjectProvenance, extract: fetchAndExtractFile });
      proposalText += text;
      if (withheld.length > 0) console.warn(`[ai] offer ${offerData.id}: withheld untrusted files ${withheld.join(",")}`);
    } catch (err) {
      console.error(`File extraction failed for offer ${offerData.id}:`, err);
    }

    try {
      // ── Step 3: Run Agent 2 and Agent 3 in parallel
      // Agent 3 always checks against ENGLISH requirements for consistency,
      // then we remap keys to display language (Arabic) if needed.
      const [facts, enCriteriaMapping] = await Promise.all([
        extractProposalFacts(config, companyName, proposalText, offerPriceContext(offerPrice(offerData)), offerData.notes, language),
        checkRequirementsCoverage(config, enRequirements, proposalText, 'en'),
      ]);
      // PB-4: for an itemized offer the stored totals are authoritative; the model's
      // reading of the documents never replaces them.
      const authoritative = offerPrice(offerData);
      if (authoritative?.kind === "itemized") {
        const lines = ((offerData.pricingSnapshot as any)?.totals?.lines ?? []) as { itemId: string; countedLine: string }[];
        const names = new Map((((offerData.pricingSnapshot as any)?.items ?? []) as { id: string; name: string }[]).map((i) => [i.id, i.name]));
        facts.financial = {
          ...(facts.financial ?? {}),
          total: Number(authoritative.total),
          // The comparison view reads financial.vat as a percentage.
          vat: authoritative.vatApplied ? authoritative.vatRateBp / 100 : 0,
          breakdown: lines.map((l) => ({ item: names.get(l.itemId) ?? l.itemId, amount: Number(l.countedLine) })),
        };
      }

      let criteriaMapping = enCriteriaMapping;
      if (language === 'ar' && requirements.length === enRequirements.length) {
        const remapped: Record<string, string> = {};
        for (let i = 0; i < enRequirements.length; i++) {
          const enKey = enRequirements[i];
          const arKey = requirements[i];
          const value = enCriteriaMapping[enKey];
          if (value === undefined) {
            remapped[arKey] = 'غير موجود';
          } else {
            const normalized = value.trim().toLowerCase();
            const translatedValue = normalized === 'not found' ? 'غير موجود'
              : value.replace(/^pages?\s/i, (m: string) => m.toLowerCase().startsWith('pages') ? 'صفحات ' : 'صفحة ');
            remapped[arKey] = translatedValue;
          }
        }
        criteriaMapping = remapped;
      }

      const modelUsed = "gpt-4.1";

      const existing = await storage.getProposalAnalysisByOffer(offerData.id);
      if (existing) {
        await storage.updateProposalAnalysis(existing.id, {
          executiveSummary: facts.executiveSummary,
          tableOfContents: facts.tableOfContents,
          criteriaMapping: Object.keys(criteriaMapping).length > 0 ? criteriaMapping : null,
          deliverables: facts.deliverables,
          financial: facts.financial,
          modelUsed,
          status: "completed",
          analyzedAt: new Date(),
        });
        return { ...existing, ...facts, criteriaMapping, status: "completed" };
      }

      return await storage.createProposalAnalysis({
        tenderId: tender.id,
        offerId: offerData.id,
        executiveSummary: facts.executiveSummary,
        tableOfContents: facts.tableOfContents,
        criteriaMapping: Object.keys(criteriaMapping).length > 0 ? criteriaMapping : null,
        deliverables: facts.deliverables,
        financial: facts.financial,
        modelUsed,
        status: "completed",
        analyzedAt: new Date(),
        createdAt: new Date(),
      });
    } catch (err: any) {
      console.error(`AI analysis failed for offer ${offerData.id}:`, err);
      const existing = await storage.getProposalAnalysisByOffer(offerData.id);
      if (existing) {
        await storage.updateProposalAnalysis(existing.id, {
          status: "failed",
          errorMessage: err.message || "Analysis failed",
        });
        return { ...existing, status: "failed" };
      }
      return await storage.createProposalAnalysis({
        tenderId: tender.id,
        offerId: offerData.id,
        status: "failed",
        errorMessage: err.message || "Analysis failed",
        createdAt: new Date(),
      });
    }
  }

  // Analyze a single offer
  app.post("/api/ai/analyze-offer/:offerId",
    authenticateToken,
    requireCompanyContext,
    requireFeature('aiAnalysis'),
    async (req: AuthRequest, res) => {
      try {
        const config = getOpenAIConfig();
        if (!config) {
          return res.status(503).json({ message: "AI is not configured. Please set up an OpenAI API key." });
        }

        const offer = await storage.getOffer(req.params.offerId);
        if (!offer) return res.status(404).json({ message: "Offer not found" });

        const tender = await storage.getTender(offer.tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Only the tender owner can analyze proposals" });
        }

        // Get full offer data with company info
        const offersData = await storage.getOffersByTender(tender.id);
        const offerData = offersData.find(o => o.id === offer.id);
        if (!offerData) return res.status(404).json({ message: "Offer data not found" });

        const outputLanguage: 'en' | 'ar' = req.body?.language === 'ar' ? 'ar' : 'en';
        const analysis = await analyzeOfferWithAI(config, tender, offerData, outputLanguage);
        res.json(analysis);
      } catch (error) {
        console.error("Single offer analysis error:", error);
        res.status(500).json({ message: "Failed to analyze offer" });
      }
    }
  );

  // Analyze all proposals for a tender
  app.post("/api/ai/analyze-proposals/:tenderId",
    authenticateToken,
    requireCompanyContext,
    requireFeature('aiAnalysis'),
    async (req: AuthRequest, res) => {
      try {
        const config = getOpenAIConfig();
        if (!config) {
          return res.status(503).json({ message: "AI is not configured. Please set up an OpenAI API key." });
        }

        const tender = await storage.getTender(req.params.tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Only the tender owner can analyze proposals" });
        }

        const offersData = await storage.getOffersByTender(req.params.tenderId);
        if (offersData.length === 0) {
          return res.status(400).json({ message: "No proposals to analyze" });
        }

        // Delete existing analyses for fresh run
        await storage.deleteProposalAnalysesByTender(req.params.tenderId);

        const outputLanguage: 'en' | 'ar' = req.body?.language === 'ar' ? 'ar' : 'en';

        // Clear both EN and AR cached requirements so Agent 1 re-runs from scratch
        // and the Arabic translation is regenerated from the new English list
        await storage.updateTender(req.params.tenderId, { rfpRequirements: null, rfpRequirementsAr: null } as any);
        (tender as any).rfpRequirements = null;
        (tender as any).rfpRequirementsAr = null;

        // Analyze each offer using the shared helper
        for (const offerData of offersData) {
          await analyzeOfferWithAI(config, tender, offerData, outputLanguage);
        }

        // Return enriched analyses
        const allAnalyses = await storage.getProposalAnalysesByTender(req.params.tenderId);
        const enriched = allAnalyses.map(analysis => {
          const offerData = offersData.find(o => o.id === analysis.offerId);
          return {
            ...analysis,
            offer: offerData ? {
              id: offerData.id,
              quotePrice: offerData.quotePrice,
              pricingTotal: offerData.pricingTotal,
              pricingSubtotal: offerData.pricingSubtotal,
              pricingVat: offerData.pricingVat,
              vatApplied: offerData.vatApplied,
              vatRateBp: offerData.vatRateBp,
              alternativesCount: offerPrice(offerData)?.kind === "itemized" ? (offerPrice(offerData) as { alternatives: number }).alternatives : 0,
              notes: offerData.notes,
              technicalFileUrl: offerData.technicalFileUrl,
              financialFileUrl: offerData.financialFileUrl,
              combinedFileUrl: offerData.combinedFileUrl,
              videoUrl: offerData.videoUrl,
              status: offerData.status,
              submittedAt: offerData.submittedAt,
            } : null,
            company: offerData ? {
              id: offerData.company.id,
              name: offerData.company.name,
              category: offerData.company.category,
              verificationStatus: offerData.company.verificationStatus,
              displayName: (offerData as any).profile?.displayName,
              logoUrl: (offerData as any).profile?.logoUrl,
            } : null,
          };
        });

        res.json(enriched);
      } catch (error) {
        console.error("Proposal analysis error:", error);
        res.status(500).json({ message: "Failed to analyze proposals" });
      }
    }
  );

  // ==========================================================================
  // OFFER ROUTES
  // ==========================================================================

  // Submit offer
  app.post("/api/tenders/:id/offers",
    authenticateToken,
    requireCompanyContext,
    // Viewers are read-only (approved P5); member and above may submit.
    requireCompanyRole('member'),
    requireVerifiedCompany,
    // Offering requires a completed vendor registration (server/lib/vendor-gate.ts).
    requireVendorRegistration(),
    async (req: AuthRequest, res) => {
      try {
        const company = await storage.getCompany(req.auth!.activeCompanyId!);
        if (!company) {
          return res.status(404).json({ message: "Company not found" });
        }

        // Check if tender exists and get deadline
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }
        // Itemized requests take offers only through the pricing path, which
        // checks every item response (Amendment A1); this route never accepts one.
        if (tender.itemizedPricing) {
          return res.status(409).json({ message: "This request needs item-by-item pricing.", code: "ITEMIZED_SUBMISSION_REQUIRED" });
        }

        // Enforce target audience restriction.
        // Each workspace is tested against its own account type. 'team' used to
        // be folded into 'company' here, which meant a tender targeted at
        // ['team'] alone was submittable by nobody — teams tested 'company'
        // (absent), companies tested 'company' (absent), individuals tested
        // 'individual' (absent). Teams are a first-class audience now; existing
        // open tenders were backfilled so they keep the access they had.
        //
        // A direct invitation beats the audience filter. The audience says who
        // may find this RFP on their own; it was never meant to overrule the
        // requester naming somebody. Without this, inviting an email address is
        // a dead end: the invitee reads the RFP, signs up as whatever suits
        // them, and is then told they may not bid. Only this one check is
        // waived — deadline, published status and verification all still apply.
        if (tender.targetAudienceTypes && tender.targetAudienceTypes.length > 0) {
          const audienceType = company.accountType as string;
          if (!tender.targetAudienceTypes.includes(audienceType as any)) {
            const submitter = await storage.getUser(req.auth!.userId);
            const invited = submitter?.email
              ? await storage.getInvitationLinkByTenderAndEmail(req.params.id, submitter.email)
              : undefined;
            if (!invited) {
              return res.status(403).json({
                message: 'This tender is not open to your workspace type.',
                code: 'AUDIENCE_RESTRICTED',
              });
            }
          }
        }

        // Check if tender is still accepting submissions (deadline not passed)
        if (tender.deadline) {
          const deadlineDate = new Date(tender.deadline);
          // Set deadline to end of day
          deadlineDate.setHours(23, 59, 59, 999);
          const now = new Date();

          if (now > deadlineDate) {
            return res.status(403).json({
              message: "Submission deadline has passed. This tender is no longer accepting proposals.",
              deadline: tender.deadline
            });
          }
        }

        // Check if tender is published (not closed or cancelled)
        if (tender.status !== 'published') {
          return res.status(403).json({
            message: `This tender is ${tender.status} and not accepting proposals.`,
            status: tender.status
          });
        }

        // Require verified company before submitting proposals (skip for individual/team — middleware handles their gate)
        if (company.accountType === 'company' && company.verificationStatus !== 'verified') {
          return res.status(403).json({
            message: "Your company must be verified before submitting proposals. Upload your documents in Settings to begin the verification process.",
            requiresVerification: true,
            verificationStatus: company.verificationStatus
          });
        }

        // Explicit eligibility (S7): marketplace, an invitation, the request's own
        // link token, or an authorized resubmission — never the requester's own
        // company, never just knowing the tender id. Decided before any write.
        const eligibility = await resolveSubmissionEligibility(
          tender,
          { userId: req.auth!.userId, companyId: req.auth!.activeCompanyId, invitationToken: req.get("x-invitation-token") ?? null },
          storage,
        );
        if (!eligibility.ok) {
          return res.status(403).json({
            message: eligibility.code === 'SELF_SUBMISSION'
              ? "You cannot submit a proposal to your own company's request."
              : "You are not invited to submit a proposal to this request.",
            code: eligibility.code,
          });
        }

        // Validate before touching any existing offer, so a malformed
        // resubmission cannot supersede the current offer and then fail.
        const parsedOffer = createOfferSchema.safeParse(req.body ?? {});
        if (!parsedOffer.success) {
          return res.status(400).json({ message: "Invalid offer data" });
        }
        // Each document must be issued for this company and uploaded by the
        // submitter — checked before any existing offer is superseded (S5).
        const fileProblem = await findOfferFileProblem(
          parsedOffer.data,
          { userId: req.auth!.userId, companyId: req.auth!.activeCompanyId! },
          getObjectProvenance,
        );
        if (fileProblem) {
          return res.status(400).json({ message: "Invalid offer data", code: fileProblem.code, field: fileProblem.field });
        }

        // Check for existing offer from this company for this tender
        const existingOffer = await storage.getOfferByTenderAndCompany(
          req.params.id,
          req.auth!.activeCompanyId!
        );
        if (existingOffer) {
          // Allow resubmission if the resubmissionAllowed flag is set
          if (existingOffer.resubmissionAllowed) {
            await storage.updateOfferStatus(existingOffer.id, 'superseded', req.auth!.userId);
          } else {
            return res.status(409).json({
              message: "You have already submitted an offer for this tender",
              existingOfferId: existingOffer.id
            });
          }
        }

        // Only the allowlisted vendor fields come from the request; ownership,
        // workflow and decision fields are always set here.
        const offer = await storage.createOffer({
          ...parsedOffer.data,
          tenderId: req.params.id,
          companyId: req.auth!.activeCompanyId!,
          createdBy: req.auth!.userId,
          conditionalSubmission: false,
          status: 'pending',
          resubmissionAllowed: false,
          decidedBy: null,
          decidedAt: null,
        });

        // Log event
        await storage.logProductEvent({
          eventType: 'proposal_submitted',
          companyId: req.auth!.activeCompanyId!,
          userId: req.auth!.userId,
          metadata: { tenderId: req.params.id }
        });

        await storage.logMemberActivity({
          companyId: req.auth!.activeCompanyId!,
          actorUserId: req.auth!.userId,
          action: 'offer.submitted',
          targetType: 'offer',
          targetId: offer.id,
          summary: `Submitted offer for tender: ${tender.title || 'Untitled'}`,
          metadata: { tenderId: tender.id, offerId: offer.id },
        });

        // Auto-add vendor to requester's vendors base on submission.
        // Legacy tenders can have no owning company; there's no base to add to.
        try {
          const isAlreadyInBase = !tender.companyId || await storage.isVendorInBase(tender.companyId, req.auth!.activeCompanyId!);
          if (!isAlreadyInBase && tender.companyId) {
            await storage.addVendorToBase({
              requesterCompanyId: tender.companyId,
              vendorCompanyId: req.auth!.activeCompanyId!,
              joinMethod: 'proposal_submitted',
              addedBy: req.auth!.userId
            });
          }
        } catch (err) {
          console.error('Auto-add vendor to base failed:', err);
        }

        res.json(offer);

        // After the offer is stored: the requester's "new proposal" email (shared policy, never throws).
        void notifyRequesterOfProposal({
          tender, vendorCompanyId: req.auth!.activeCompanyId!, vendorCompanyName: company.name,
          submittedAt: offer.submittedAt ? new Date(offer.submittedAt) : new Date(),
        });
      } catch (error) {
        console.error('Submit offer error:', error);
        res.status(400).json({ message: "Invalid offer data" });
      }
    }
  );

  // Get tender offers (for tender owner)
  app.get("/api/tenders/:id/offers",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.id);
        if (!tender) {
          return res.status(404).json({ message: "Tender not found" });
        }

        // Only tender owner can view offers
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        const offers = await storage.getOffersByTender(req.params.id);
        res.json(offers);
      } catch (error) {
        console.error('Get offers error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get company's offer for a specific tender
  app.get("/api/tenders/:id/my-offer",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const offer = await storage.getOfferByTenderAndCompany(
          req.params.id,
          req.auth!.activeCompanyId!
        );
        res.json(offer || null);
      } catch (error) {
        console.error('Get my offer error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get company's submitted offers
  app.get("/api/my-offers",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const offers = await storage.getOffersByCompany(req.auth!.activeCompanyId!);
        // The nested tender belongs to the requester: the vendor gets the non-owner view.
        res.json(offers.map((o) => ({ ...o, tender: tenderForAudience(o.tender, req.auth!.activeCompanyId) })));
      } catch (error) {
        console.error('Get my offers error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get incoming offers on company's tenders (with view status)
  app.get("/api/my-tenders/offers",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const offers = await storage.getIncomingOffersByCompanyWithViews(
          req.auth!.activeCompanyId!,
          req.auth!.userId
        );
        res.json(offers);
      } catch (error) {
        console.error('Get incoming offers error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Mark an offer as viewed
  app.post("/api/offers/:offerId/view",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const { offerId } = req.params;
        
        // Verify this offer belongs to a tender owned by the user's company
        const incomingOffers = await storage.getIncomingOffersByCompany(req.auth!.activeCompanyId!);
        const hasAccess = incomingOffers.some(o => o.id === offerId);
        
        if (!hasAccess) {
          return res.status(403).json({ message: "You don't have access to this offer" });
        }
        
        await storage.markOfferViewed(offerId, req.auth!.userId);
        res.json({ success: true });
      } catch (error) {
        console.error('Mark offer viewed error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Update offer status (accept/reject)
  app.patch("/api/offers/:offerId/status",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const { offerId } = req.params;
        const { status } = req.body;
        
        if (!['accepted', 'rejected', 'pending', 'shortlisted'].includes(status)) {
          return res.status(400).json({ message: "Invalid status. Must be 'accepted', 'rejected', 'pending', or 'shortlisted'" });
        }
        
        // Get the offer with tender info to verify ownership
        const offerResults = await storage.getIncomingOffersByCompany(req.auth!.activeCompanyId!);
        const offer = offerResults.find(o => o.id === offerId);
        
        if (!offer) {
          return res.status(404).json({ message: "Offer not found or you don't have access" });
        }
        
        const updatedOffer = await storage.updateOfferStatus(offerId, status, req.auth!.userId);

        await storage.logMemberActivity({
          companyId: req.auth!.activeCompanyId!,
          actorUserId: req.auth!.userId,
          action: 'offer.status_changed',
          targetType: 'offer',
          targetId: offerId,
          summary: `Marked offer ${status}`,
          metadata: { offerId, tenderId: offer.tenderId, status },
        });

        // When accepting a proposal, automatically add the vendor to the Vendors Base
        if (status === 'accepted') {
          const isAlreadyInBase = await storage.isVendorInBase(req.auth!.activeCompanyId!, offer.companyId);
          
          if (!isAlreadyInBase) {
            await storage.addVendorToBase({
              requesterCompanyId: req.auth!.activeCompanyId!,
              vendorCompanyId: offer.companyId,
              joinMethod: 'proposal_accepted',
              addedBy: req.auth!.userId
            });
            
            // Log vendor added event
            await storage.logProductEvent({
              eventType: 'vendor_added_from_proposal',
              companyId: req.auth!.activeCompanyId!,
              userId: req.auth!.userId,
              metadata: { vendorCompanyId: offer.companyId, offerId, tenderId: offer.tenderId }
            });
          }
        }
        
        // Log event
        await storage.logProductEvent({
          eventType: status === 'accepted' ? 'proposal_accepted' : status === 'rejected' ? 'proposal_rejected' : 'proposal_shortlisted',
          companyId: req.auth!.activeCompanyId!,
          userId: req.auth!.userId,
          metadata: { offerId, tenderId: offer.tenderId, status }
        });
        
        res.json(updatedOffer);

        // Fire-and-forget: notify vendor of decision (accepted or rejected)
        if (status === 'accepted' || status === 'rejected') {
          (async () => {
            try {
              const tender = await storage.getTender(offer.tenderId);
              const requesterProfile = await storage.getCompanyProfile(req.auth!.activeCompanyId!);
              const requesterCompany = await storage.getCompany(req.auth!.activeCompanyId!);
              const requesterName = requesterProfile?.displayName || requesterCompany?.name || 'Unknown';

              const vendorMembers = await storage.getCompanyMembers(offer.companyId);
              const recipientsAll = vendorMembers
                .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
                .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
              // Filter against the vendor company's prefs — their incoming inbox.
              const recipients = await storage.filterRecipientsByPreference(
                recipientsAll, offer.companyId, 'proposal_decision', 'email',
              );

              await sendOfferDecisionNotification({
                outcome: status,
                tenderTitle: tender?.title || 'Untitled Tender',
                tenderId: offer.tenderId,
                requesterCompanyName: requesterName,
                recipients,
              });
            } catch (emailErr) {
              console.error('[Email] Offer decision notification failed:', emailErr);
            }
          })();
        }
      } catch (error) {
        console.error('Update offer status error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // ==========================================================================
  // VENDORS BASE ROUTES
  // ==========================================================================

  // Get vendors in base
  app.get("/api/vendors-base",
    authenticateToken,
    requireCompanyContext,
    requireAccountType('company'),
    async (req: AuthRequest, res) => {
      try {
        const searchQuery = req.query.search as string | undefined;
        const vendors = await storage.getVendorsInBase(req.auth!.activeCompanyId!, searchQuery);

        // Log event
        await storage.logProductEvent({
          eventType: 'vendors_base_viewed',
          companyId: req.auth!.activeCompanyId!,
          userId: req.auth!.userId,
          metadata: { searchQuery: searchQuery || null }
        });

        // Transform to flat format expected by frontend
        const formattedVendors = vendors.map(v => ({
          id: v.id,
          companyId: v.vendorCompanyId,
          slug: v.vendorCompany.slug,
          hasProfile: !!v.profile,
          company: v.profile?.displayName || v.vendorCompany.name,
          legalName: v.vendorCompany.legalName,
          category: v.vendorCompany.category || null, // client shows its own translated "no category" text
          city: v.vendorCompany.city,
          crNumber: v.vendorCompany.crNumber,
          vatNumber: v.vendorCompany.vatNumber,
          bio: v.profile?.bio || '',
          logoUrl: v.profile?.logoUrl || null,
          email: '', // Contact email would come from user if needed
          verificationStatus: v.vendorCompany.verificationStatus,
          joinMethod: v.joinMethod,
          joinedAt: v.addedAt
        }));

        res.json(formattedVendors);
      } catch (error) {
        console.error('Get vendors base error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Remove vendor from base
  app.delete("/api/vendors-base/:rowId",
    authenticateToken,
    requireCompanyContext,
    requireAccountType('company'),
    async (req: AuthRequest, res) => {
      try {
        await storage.removeVendorFromBase(req.auth!.activeCompanyId!, req.params.rowId);
        res.json({ success: true });
      } catch (error) {
        console.error('Remove vendor from base error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Add a vendor (company or individual) to the caller company's vendors base.
  // Companies only. Reached from the Vendors Base tab; it was previously
  // labelled a directory feature, but the directory was only ever one of
  // several entry points and no longer exists.
  app.post("/api/vendors-base",
    authenticateToken,
    requireCompanyContext,
    requireAccountType('company'),
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const { vendorCompanyId } = req.body;
        if (!vendorCompanyId) return res.status(400).json({ message: "vendorCompanyId is required" });

        const requesterId = req.auth!.activeCompanyId!;
        if (vendorCompanyId === requesterId) {
          return res.status(400).json({ message: "You can't add yourself" });
        }

        const vendor = await storage.getCompany(vendorCompanyId);
        if (!vendor || vendor.deletedAt) {
          return res.status(404).json({ message: "Vendor not found" });
        }

        if (await storage.isVendorInBase(requesterId, vendorCompanyId)) {
          return res.status(409).json({ code: 'ALREADY_IN_BASE', message: "Already in your vendors base." });
        }

        const row = await storage.addVendorToBase({
          requesterCompanyId: requesterId,
          vendorCompanyId,
          joinMethod: 'manual',
          addedBy: req.auth!.userId,
        } as any);

        await storage.logProductEvent({
          eventType: 'vendor_added_to_base',
          companyId: requesterId,
          userId: req.auth!.userId,
          metadata: { vendorCompanyId, method: 'manual' },
        }).catch(() => {});

        res.status(201).json({ id: row.id });
      } catch (error) {
        console.error('Add vendor to base error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // ==========================================================================
  // TENDER SAVINGS ROUTES
  // ==========================================================================

  // Save vendor selection + savings data
  app.post("/api/tenders/:tenderId/savings",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Only the tender owner can record savings" });
        }

        const { selectedOfferId, selectedCompanyId, selectedPrice, highestPrice, lowestPrice } = req.body;
        if (!selectedOfferId || !selectedCompanyId || selectedPrice == null || highestPrice == null || lowestPrice == null) {
          return res.status(400).json({ message: "Missing required fields" });
        }

        const savingsAmount = highestPrice - selectedPrice;
        const savingsPercentage = highestPrice > 0 ? Math.round((savingsAmount / highestPrice) * 100) : 0;

        const savings = await storage.createTenderSavings({
          tenderId: req.params.tenderId,
          selectedOfferId,
          selectedCompanyId,
          selectedPrice,
          highestPrice,
          lowestPrice,
          savingsAmount,
          savingsPercentage,
          selectedBy: req.auth!.userId,
        });

        res.json(savings);
      } catch (error) {
        console.error('Create tender savings error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get savings for a tender
  app.get("/api/tenders/:tenderId/savings",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        const savings = await storage.getTenderSavings(req.params.tenderId);
        res.json(savings || null);
      } catch (error) {
        console.error('Get tender savings error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // ==========================================================================
  // NEGOTIATION ACTION ROUTES
  // ==========================================================================

  // Create negotiation action(s) - batch support
  app.post("/api/tenders/:tenderId/negotiation-actions",
    authenticateToken,
    requireCompanyContext,
    // Awarding a tender and rejecting everybody else is the single most
    // consequential thing a buyer does. It was reachable by any member,
    // including a viewer.
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Only the tender owner can perform negotiation actions" });
        }
        if (tender.status !== 'closed') {
          return res.status(400).json({ message: "Negotiation actions are only allowed on closed tenders" });
        }

        const { actions } = req.body as {
          actions: {
            offerId: string;
            companyId: string;
            actionType: string;
            message: string;
            comment?: string;
            metadata?: any;
          }[];
        };

        if (!actions || !Array.isArray(actions) || actions.length === 0) {
          return res.status(400).json({ message: "At least one action is required" });
        }

        // Every action names an offer and a company. Those came from the request
        // body and were previously used as-is — so a requester who owned any one
        // closed tender could pass an offer id belonging to somebody else's
        // tender and have this handler accept it, reopen it, award it, and mail
        // that vendor in their name. Bind both ids to the tender in the URL
        // before anything is written.
        const tenderOffers = await storage.getOffersByTender(req.params.tenderId);
        const offersById = new Map(tenderOffers.map(o => [o.id, o]));

        const createdActions = [];
        const autoRejectedVendors: { companyId: string; message: string }[] = [];

        for (const action of actions) {
          // Validate actionType
          if (!['resubmission_request', 'discount_request', 'award', 'rejection', 'free_message'].includes(action.actionType)) {
            return res.status(400).json({ message: `Invalid action type: ${action.actionType}` });
          }

          const targetOffer = offersById.get(action.offerId);
          if (!targetOffer) {
            return res.status(404).json({
              code: 'OFFER_NOT_ON_TENDER',
              message: 'That offer is not on this tender.',
            });
          }
          if (targetOffer.companyId !== action.companyId) {
            return res.status(400).json({
              code: 'OFFER_COMPANY_MISMATCH',
              message: 'The offer and the company do not match.',
            });
          }

          // For award: check no existing award for this tender
          if (action.actionType === 'award') {
            const existingAward = await storage.getBlockedAwards();
            const tenderAwards = existingAward.filter(a => a.tenderId === req.params.tenderId);
            // Also check for non-blocked awards
            const offers = await storage.getOffersByTender(req.params.tenderId);
            const acceptedOffer = offers.find(o => o.status === 'accepted');
            if (tenderAwards.length > 0 || acceptedOffer) {
              return res.status(409).json({ message: "An award already exists for this tender" });
            }
          }

          const created = await storage.createNegotiationAction({
            tenderId: req.params.tenderId,
            offerId: action.offerId,
            companyId: action.companyId,
            actionType: action.actionType,
            message: action.message,
            comment: action.comment || null,
            metadata: action.metadata || null,
            status: 'sent',
            createdBy: req.auth!.userId,
          });

          createdActions.push(created);

          // Side effects based on action type
          if (action.actionType === 'resubmission_request') {
            await storage.allowOfferResubmission(action.offerId);
          }

          if (action.actionType === 'award') {
            // Accept the winning offer
            await storage.updateOfferStatus(action.offerId, 'accepted', req.auth!.userId);

            // Create award record — always awarded regardless of vendor verification status
            await storage.createAward({
              tenderId: req.params.tenderId,
              companyId: action.companyId,
              offerId: action.offerId,
              status: 'awarded',
              awardedBy: req.auth!.userId,
              awardedAt: new Date(),
            });

            // Auto-add vendor to vendors base
            const isInBase = await storage.isVendorInBase(req.auth!.activeCompanyId!, action.companyId);
            if (!isInBase) {
              await storage.addVendorToBase({
                requesterCompanyId: req.auth!.activeCompanyId!,
                vendorCompanyId: action.companyId,
                joinMethod: 'awarded',
                addedBy: req.auth!.userId,
              });
            }

            // Auto-reject all other pending offers
            const allOffers = await storage.getOffersByTender(req.params.tenderId);
            const rejectionMessage = action.metadata?.rejectionMessage || 'Another vendor has been selected for this tender.';
            for (const otherOffer of allOffers) {
              if (otherOffer.id !== action.offerId && otherOffer.status === 'pending') {
                await storage.updateOfferStatus(otherOffer.id, 'rejected', req.auth!.userId);
                // Create rejection negotiation action for each rejected vendor
                await storage.createNegotiationAction({
                  tenderId: req.params.tenderId,
                  offerId: otherOffer.id,
                  companyId: otherOffer.companyId,
                  actionType: 'rejection',
                  message: rejectionMessage,
                  comment: null,
                  metadata: { rejectionMessage },
                  status: 'sent',
                  createdBy: req.auth!.userId,
                });
                autoRejectedVendors.push({ companyId: otherOffer.companyId, message: rejectionMessage });
              }
            }
          }
        }

        res.json(createdActions);

        // Fire-and-forget: email notifications for each action
        (async () => {
          try {
            const requesterProfile = await storage.getCompanyProfile(req.auth!.activeCompanyId!);
            const requesterCompany = await storage.getCompany(req.auth!.activeCompanyId!);
            const requesterName = requesterProfile?.displayName || requesterCompany?.name || 'Unknown';

            for (const action of createdActions) {
              const vendorMembers = await storage.getCompanyMembers(action.companyId);
              const vendorRecipientsAll = vendorMembers
                .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
                .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));

              if (action.actionType === 'award') {
                // Filter against vendor company prefs — `award_outcome` covers wins.
                const awardRecipients = await storage.filterRecipientsByPreference(
                  vendorRecipientsAll, action.companyId, 'award_outcome', 'email',
                );
                await sendAwardNotification({
                  tenderTitle: tender.title || 'Untitled Tender',
                  tenderId: tender.id,
                  requesterCompanyName: requesterName,
                  message: action.message || undefined,
                  recipients: awardRecipients,
                });
              } else if (['resubmission_request', 'discount_request', 'free_message'].includes(action.actionType)) {
                const negotiationRecipients = await storage.filterRecipientsByPreference(
                  vendorRecipientsAll, action.companyId, 'negotiation_activity', 'email',
                );
                await sendNegotiationActionNotification({
                  actionType: action.actionType as 'resubmission_request' | 'discount_request' | 'free_message' | 'rejection',
                  tenderTitle: tender.title || 'Untitled Tender',
                  tenderId: tender.id,
                  requesterCompanyName: requesterName,
                  message: action.message,
                  recipients: negotiationRecipients,
                });
              }
            }

            // Auto-rejected vendors are NOT notified by email — no inbox spam for non-selected vendors
          } catch (emailErr) {
            console.error('[Email] Negotiation action notification failed:', emailErr);
          }
        })();
      } catch (error) {
        console.error('Create negotiation action error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get negotiation actions for a tender
  app.get("/api/tenders/:tenderId/negotiation-actions",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const tender = await storage.getTender(req.params.tenderId);
        if (!tender) return res.status(404).json({ message: "Tender not found" });
        if (tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        const actions = await storage.getNegotiationActionsByTender(req.params.tenderId);
        res.json(actions);
      } catch (error) {
        console.error('Get negotiation actions error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get vendor contact info for an offer
  app.get("/api/offers/:offerId/contact-info",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const offer = await storage.getOffer(req.params.offerId);
        if (!offer) return res.status(404).json({ message: "Offer not found" });

        // Verify requester owns the tender
        const tender = await storage.getTender(offer.tenderId);
        if (!tender || tender.companyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        const company = await storage.getCompany(offer.companyId);
        if (!company) return res.status(404).json({ message: "Company not found" });

        const profile = await storage.getCompanyProfile(offer.companyId);

        // Get the user who created the offer for contact info
        const offerCreator = await storage.getUser(offer.createdBy);

        res.json({
          companyName: company.name,
          displayName: profile?.displayName || company.name,
          logoUrl: profile?.logoUrl || null,
          city: company.city || null,
          email: offerCreator?.email || offerCreator?.tenderInquiryEmail || null,
          phoneNumber: offerCreator?.phoneNumber || null,
          socialLinks: profile?.socialLinks || null,
        });
      } catch (error) {
        console.error('Get contact info error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // ==========================================================================
  // JOIN REQUEST ROUTES
  // ==========================================================================

  // Get join requests (for requester company)
  app.get("/api/join-requests",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const status = req.query.status as string | undefined;
        const requests = await storage.getJoinRequestsByRequester(req.auth!.activeCompanyId!, status);

        // Map to the shape the frontend expects
        const mapped = await Promise.all(requests.map(async (r) => {
          const createdByUser = r.createdBy ? await storage.getUser(r.createdBy) : undefined;
          return {
            id: r.id,
            requesterId: r.requesterId,
            vendorId: r.vendorCompanyId,
            status: r.status,
            rejectionReason: r.rejectionReason,
            createdAt: r.createdAt,
            decidedAt: r.decidedAt,
            vendor: {
              id: r.vendorCompany.id,
              slug: r.vendorCompany.slug,
              hasProfile: !!r.profile,
              name: createdByUser?.name || r.profile?.displayName || r.vendorCompany.name,
              email: createdByUser?.email || null,
              company: r.profile?.displayName || r.vendorCompany.name,
              expertise: r.vendorCompany.category,
              verificationStatus: r.vendorCompany.verificationStatus || 'not_verified',
              logoUrl: r.profile?.logoUrl || null,
              bio: r.profile?.bio || null,
              websiteUrl: r.profile?.socialLinks?.website || null,
            },
          };
        }));

        res.json(mapped);
      } catch (error) {
        console.error('Get join requests error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get pending join requests count
  app.get("/api/join-requests/pending-count",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const count = await storage.getPendingJoinRequestsCount(req.auth!.activeCompanyId!);
        res.json({ count });
      } catch (error) {
        console.error('Get pending count error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Approve join request
  app.post("/api/join-requests/:id/approve",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const { id } = req.params;
        const joinRequest = await storage.getJoinRequestById(id);
        
        if (!joinRequest) {
          return res.status(404).json({ message: "Join request not found" });
        }

        if (joinRequest.requesterCompanyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        if (!joinRequest.vendorCompanyId) {
          return res.status(400).json({ message: "Join request has no vendor company" });
        }

        // Check if vendor already in base — if so, just mark the request as approved
        const alreadyInBase = await storage.isVendorInBase(
          req.auth!.activeCompanyId!,
          joinRequest.vendorCompanyId
        );
        if (alreadyInBase) {
          const updated = await storage.updateJoinRequestStatus(id, 'approved', req.auth!.userId);
          return res.json({ ...updated, message: "Vendor is already in your base — request marked as approved" });
        }

        // Update join request
        const updated = await storage.updateJoinRequestStatus(id, 'approved', req.auth!.userId);

        // Add to vendors base
        await storage.addVendorToBase({
          requesterCompanyId: req.auth!.activeCompanyId!,
          vendorCompanyId: joinRequest.vendorCompanyId,
          joinMethod: 'traction',
          addedBy: req.auth!.userId
        });

        // Log event
        await storage.logProductEvent({
          eventType: 'join_request_decided',
          companyId: req.auth!.activeCompanyId!,
          userId: req.auth!.userId,
          metadata: { status: 'APPROVED', joinRequestId: id }
        });

        res.json({ ...updated, message: "Vendor approved and added to your base" });

        // Fire-and-forget: notify vendor of approval
        (async () => {
          try {
            const vendorMembers = await storage.getCompanyMembers(joinRequest.vendorCompanyId!);
            const recipientsAll = vendorMembers
              .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
              .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
            const recipients = await storage.filterRecipientsByPreference(
              recipientsAll, joinRequest.vendorCompanyId!, 'company_admin', 'email',
            );
            const requesterProfile = await storage.getCompanyProfile(joinRequest.requesterCompanyId!);
            const requesterCompany = await storage.getCompany(joinRequest.requesterCompanyId!);
            const requesterName = requesterProfile?.displayName || requesterCompany?.name || 'Unknown';
            const vendorProfile = await storage.getCompanyProfile(joinRequest.vendorCompanyId!);
            const vendorCompany = await storage.getCompany(joinRequest.vendorCompanyId!);
            const vendorName = vendorProfile?.displayName || vendorCompany?.name || 'Unknown';
            await sendJoinRequestDecisionNotification({
              decision: 'approved',
              vendorCompanyName: vendorName,
              requesterCompanyName: requesterName,
              recipients,
            });
          } catch (emailErr) {
            console.error('[Email] Join request approval notification failed:', emailErr);
          }
        })();
      } catch (error) {
        console.error('Approve join request error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Reject join request
  app.post("/api/join-requests/:id/reject",
    authenticateToken,
    requireCompanyContext,
    requireCompanyRole('admin'),
    async (req: AuthRequest, res) => {
      try {
        const { id } = req.params;
        const joinRequest = await storage.getJoinRequestById(id);
        
        if (!joinRequest) {
          return res.status(404).json({ message: "Join request not found" });
        }

        if (joinRequest.requesterCompanyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        const updated = await storage.updateJoinRequestStatus(id, 'rejected', req.auth!.userId);

        // Log event
        await storage.logProductEvent({
          eventType: 'join_request_decided',
          companyId: req.auth!.activeCompanyId!,
          userId: req.auth!.userId,
          metadata: { status: 'REJECTED', joinRequestId: id }
        });

        res.json({ ...updated, message: "Join request rejected" });

        // Fire-and-forget: notify vendor of rejection
        (async () => {
          try {
            const vendorMembers = await storage.getCompanyMembers(joinRequest.vendorCompanyId!);
            const recipientsAll = vendorMembers
              .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
              .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
            const recipients = await storage.filterRecipientsByPreference(
              recipientsAll, joinRequest.vendorCompanyId!, 'company_admin', 'email',
            );
            const requesterProfile = await storage.getCompanyProfile(joinRequest.requesterCompanyId!);
            const requesterCompany = await storage.getCompany(joinRequest.requesterCompanyId!);
            const requesterName = requesterProfile?.displayName || requesterCompany?.name || 'Unknown';
            const vendorProfile = await storage.getCompanyProfile(joinRequest.vendorCompanyId!);
            const vendorCompany = await storage.getCompany(joinRequest.vendorCompanyId!);
            const vendorName = vendorProfile?.displayName || vendorCompany?.name || 'Unknown';
            await sendJoinRequestDecisionNotification({
              decision: 'rejected',
              vendorCompanyName: vendorName,
              requesterCompanyName: requesterName,
              recipients,
            });
          } catch (emailErr) {
            console.error('[Email] Join request rejection notification failed:', emailErr);
          }
        })();
      } catch (error) {
        console.error('Reject join request error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // Get vendor profile for a join request
  app.get("/api/join-requests/:id/profile",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const { id } = req.params;
        const joinRequest = await storage.getJoinRequestById(id);

        if (!joinRequest) {
          return res.status(404).json({ message: "Join request not found" });
        }

        if (joinRequest.requesterCompanyId !== req.auth!.activeCompanyId) {
          return res.status(403).json({ message: "Access denied" });
        }

        if (!joinRequest.vendorCompanyId) {
          return res.status(404).json({ message: "Vendor not found" });
        }

        const vendorCompany = await storage.getCompany(joinRequest.vendorCompanyId);
        const profile = await storage.getCompanyProfile(joinRequest.vendorCompanyId);
        const createdByUser = joinRequest.createdBy ? await storage.getUser(joinRequest.createdBy) : undefined;

        res.json({
          vendor: {
            id: vendorCompany?.id,
            name: createdByUser?.name || profile?.displayName || vendorCompany?.name || 'Unknown',
            email: createdByUser?.email || null,
            company: vendorCompany?.name || 'Unknown',
            verificationStatus: vendorCompany?.verificationStatus || 'not_verified',
          },
          profile: profile ? {
            displayName: profile.displayName,
            logoUrl: profile.logoUrl,
            headerUrl: profile.headerUrl,
            bio: profile.bio,
            category: vendorCompany?.category || null,
            profileFileUrl: profile.brochureUrl || null,
            linkedinUrl: profile.socialLinks?.linkedin || null,
            xUrl: profile.socialLinks?.twitter || null,
            websiteUrl: profile.socialLinks?.website || null,
          } : null,
        });
      } catch (error) {
        console.error('Get join request profile error:', error);
        res.status(500).json({ message: "Server error" });
      }
    }
  );

  // ==========================================================================
  // TRACTION LINK ROUTES (PUBLIC)
  // ==========================================================================

  // Get traction link (public)
  app.get("/api/r/:slug", async (req, res) => {
    try {
      const { slug } = req.params;
      const result = await storage.getCompanyProfileByTractionSlug(slug);
      
      if (!result) {
        return res.status(404).json({ message: "Company not found" });
      }

      // Log event
      await storage.logProductEvent({
        eventType: 'traction_link_opened',
        companyId: result.company.id,
        userId: null,
        metadata: { slug }
      });

      res.json({
        company: {
          id: result.company.id,
          name: result.company.name,
          // accountType + slug let the page redirect a non-company traction URL
          // to that workspace's real profile instead of rendering a storefront
          // for a workspace type that shouldn't have one. (Q-034)
          accountType: result.company.accountType,
          slug: result.company.slug,
          category: result.company.category,
          city: result.company.city,
          verificationStatus: result.company.verificationStatus,
        },
        profile: {
          displayName: result.displayName,
          bio: result.bio,
          logoUrl: result.logoUrl,
          headerUrl: result.headerUrl,
          socialLinks: result.socialLinks,
          tags: result.tags || [],
          tractionTheme: result.tractionTheme || null
        }
      });
    } catch (error) {
      console.error('Get traction link error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Apply via traction link
  app.post("/api/r/:slug/apply",
    authenticateToken,
    requireCompanyContext,
    async (req: AuthRequest, res) => {
      try {
        const { slug } = req.params;
        const result = await storage.getCompanyProfileByTractionSlug(slug);
        
        if (!result) {
          return res.status(404).json({ message: "Company not found" });
        }

        // Check if vendor is already in the requester's base
        const alreadyInBase = await storage.isVendorInBase(
          result.company.id,
          req.auth!.activeCompanyId!
        );
        if (alreadyInBase) {
          return res.status(409).json({
            code: "ALREADY_IN_BASE",
            message: "You are already in this company's Vendors Base"
          });
        }

        // Check for existing pending join request
        const existingRequest = await storage.getJoinRequestByCompanies(
          req.auth!.activeCompanyId!,
          result.company.id
        );

        if (existingRequest && existingRequest.status === 'pending') {
          return res.status(409).json({
            code: "REQUEST_ALREADY_PENDING",
            message: "You already have a pending request to join this company's Vendors Base"
          });
        }

        // Anti-spam cooldown applies only after a rejection — measured from
        // the decision time. An approved request that was later removed from
        // the base must not block a fresh application (alreadyInBase above
        // already handles the still-in-base case).
        if (existingRequest && existingRequest.status === 'rejected') {
          const decidedAt = existingRequest.decidedAt ?? existingRequest.createdAt;
          if (decidedAt) {
            const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
            if (new Date(decidedAt) > dayAgo) {
              return res.status(409).json({
                code: "REQUEST_RECENTLY_REJECTED",
                message: "Your previous request was declined. You can re-apply 24 hours after the decision."
              });
            }
          }
        }

        // Create join request
        const joinRequest = await storage.createJoinRequest({
          requesterCompanyId: result.company.id,
          vendorCompanyId: req.auth!.activeCompanyId!,
          createdBy: req.auth!.userId,
          status: 'pending',
          rejectionReason: null,
          decidedBy: null
        });

        // Log event
        await storage.logProductEvent({
          eventType: 'join_request_submitted',
          companyId: req.auth!.activeCompanyId!,
          userId: req.auth!.userId,
          metadata: { slug, requesterCompanyId: result.company.id }
        });

        res.json({
          ...joinRequest,
          message: "Request sent to " + result.company.name
        });

        // Fire-and-forget: notify requester company admins of new join request
        (async () => {
          try {
            const requesterMembers = await storage.getCompanyMembers(result.company.id);
            const recipientsAll = requesterMembers
              .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
              .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
            const recipients = await storage.filterRecipientsByPreference(
              recipientsAll, result.company.id, 'company_admin', 'email',
            );
            const vendorProfile = await storage.getCompanyProfile(req.auth!.activeCompanyId!);
            const vendorCompany = await storage.getCompany(req.auth!.activeCompanyId!);
            const vendorName = vendorProfile?.displayName || vendorCompany?.name || 'Unknown Vendor';
            await sendJoinRequestNotification({
              vendorCompanyName: vendorName,
              requesterCompanyName: result.displayName || result.company.name,
              recipients,
            });
          } catch (emailErr) {
            console.error('[Email] Join request notification failed:', emailErr);
          }
        })();
      } catch (error) {
        console.error('Submit join request error:', error);
        res.status(400).json({ message: "Failed to submit join request" });
      }
    }
  );

  // ==========================================================================
  // OBJECT STORAGE ROUTES
  // ==========================================================================

  // Intentionally public: shown on public RFP/company pages without login
  app.get("/objects/profile-pictures/:filename", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "public, max-age=3600");
      const objectStorageService = new ObjectStorageService();
      const objectPath = `/objects/profile-pictures/${req.params.filename}`;
      const objectFile = await objectStorageService.getPublicFile(objectPath);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving public profile picture:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  app.get("/objects/company-logos/:filename", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "public, max-age=3600");
      const objectStorageService = new ObjectStorageService();
      const objectPath = `/objects/company-logos/${req.params.filename}`;
      const objectFile = await objectStorageService.getPublicFile(objectPath);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving public company logo:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  app.get("/objects/company-headers/:filename", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "public, max-age=3600");
      const objectStorageService = new ObjectStorageService();
      const objectPath = `/objects/company-headers/${req.params.filename}`;
      const objectFile = await objectStorageService.getPublicFile(objectPath);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving public company header:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  app.get("/objects/credential-documents/:filename", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "public, max-age=3600");
      const objectStorageService = new ObjectStorageService();
      const objectPath = `/objects/credential-documents/${req.params.filename}`;
      const objectFile = await objectStorageService.getPublicFile(objectPath);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving credential document:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  app.get("/objects/portfolio-images/:filename", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "public, max-age=3600");
      const objectStorageService = new ObjectStorageService();
      const objectPath = `/objects/portfolio-images/${req.params.filename}`;
      const objectFile = await objectStorageService.getPublicFile(objectPath);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving portfolio image:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  // Authenticated-only: brochures and portfolio images are company-sensitive materials
  app.get("/objects/company-brochures/:filename", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const objectStorageService = new ObjectStorageService();
      const objectPath = `/objects/company-brochures/${req.params.filename}`;
      const objectFile = await objectStorageService.getPublicFile(objectPath);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error serving company brochure:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  // Note: /objects/uploads/* is deliberately NOT handled here. It falls through
  // to the "/objects/:objectPath(*)" handler below, which enforces the object
  // ACL (owner, tender access, and company-level access to offer files).
  // An earlier handler here authenticated the caller but never checked the ACL,
  // so any logged-in user could read any other company's private uploads.

  const MAX_UPLOAD_SIZE = 50 * 1024 * 1024; // 50MB
  const ALLOWED_MIME_TYPES = [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'image/png',
    'image/jpeg',
    'image/jpg',
  ];

  // Get upload URL
  app.post("/api/objects/upload", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const { fileSize, fileType } = req.body || {};

      if (fileSize && fileSize > MAX_UPLOAD_SIZE) {
        return res.status(400).json({ error: `File too large (${(fileSize / (1024 * 1024)).toFixed(1)}MB). Maximum size is ${MAX_UPLOAD_SIZE / (1024 * 1024)}MB.` });
      }

      if (fileType && !ALLOWED_MIME_TYPES.includes(fileType) && 
          !fileType.startsWith('audio/') && !fileType.startsWith('video/')) {
        return res.status(400).json({ error: `File type "${fileType}" is not allowed. Accepted types: PDF, DOC, DOCX, XLS, XLSX, PNG, JPG, audio, and video.` });
      }

      // Provenance is fixed here (migrations/0017). An upload belongs to the active
      // company — re-checked against current membership, not the token alone —
      // unless the client is preparing a company that does not exist yet
      // (purpose "onboarding"), or there is no active company at all; those are
      // pending onboarding uploads, bindable once when the company is created.
      const onboarding = req.body?.purpose === "onboarding" || !req.auth!.activeCompanyId;
      let companyId: string | null = null;
      if (!onboarding) {
        const role = await storage.getUserRoleInCompany(req.auth!.userId, req.auth!.activeCompanyId!);
        if (!role) {
          return res.status(403).json({ error: "You no longer have access to this company", requiresCompany: true });
        }
        companyId = req.auth!.activeCompanyId!;
      }

      const objectStorageService = new ObjectStorageService();
      const { uploadURL } = await objectStorageService.issueObjectEntityUpload(req.auth!.userId, companyId);
      res.json({ uploadURL });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ error: "Failed to get upload URL" });
    }
  });

  // Serve protected objects with ACL check
  app.get("/objects/:objectPath(*)", authenticateToken, async (req: AuthRequest, res) => {
    const userId = req.auth!.userId;
    const activeCompanyId = req.auth!.activeCompanyId;
    const objectStorageService = new ObjectStorageService();
    try {
      const objectFile = await objectStorageService.getObjectEntityFile(req.path);
      const filePath = req.path;

      // Live company context. A company-derived grant needs CURRENT membership:
      // the token's activeCompanyId outlives a removed member (R8-R2), so every
      // rule below uses `companyId`, which is null when the caller is no longer
      // a member of the token's company. Independently authorized access does not
      // depend on it: public objects, invitation link/email, marketplace, and a
      // personal (pending onboarding or legacy) upload's own uploader.
      const companyId = activeCompanyId && (await storage.getUserRoleInCompany(userId, activeCompanyId)) ? activeCompanyId : null;
      const isCurrentMember = async (candidate: string | null | undefined) =>
        !!candidate && (candidate === companyId || !!(await storage.getUserRoleInCompany(userId, candidate)));

      // Provenance: a record that merely names a file does not make it that
      // record's file. Whether a reference counts is decided by the file's ACL
      // provenance, written by the server when the upload was issued
      // (server/lib/object-provenance.ts): a company-issued file counts for
      // records of the same company (any member's upload, including people who
      // have left); a legacy file (pre-0017) counts only when its uploader
      // authored the record; a pending onboarding upload counts for none. So an
      // offer, request, profile or verification document that names another
      // party's file grants nothing.
      const acl = await getObjectProvenance(filePath);
      const belongsTo = (owner: string | null | undefined, authorId: string | null | undefined) =>
        referenceIsTrusted(acl, { companyId: owner, authorId });

      // Direct ACL grants. Public objects are public. The uploader reads their
      // own file — but a company-issued file belongs to the company, so only
      // while they are still a member of it; pending onboarding and legacy files
      // stay personal to their uploader. A legacy per-user grant (tenderAccess,
      // written by the ACL backfill for the requester of an offer) holds only
      // while that user is still a member of the request's company.
      let canAccess = objectFile.isPublic || acl?.visibility === "public";
      if (!canAccess && acl?.ownerId === userId) {
        canAccess = acl.provenance === "company" ? await isCurrentMember(acl.ownerCompanyId) : true;
      }
      if (!canAccess) {
        const legacyGrant = (await getObjectAclPolicy(objectFile))?.tenderAccess;
        if (legacyGrant?.allowedUserIds?.includes(userId)) {
          const grantTender = await storage.getTender(legacyGrant.tenderId);
          canAccess = !!grantTender && (await isCurrentMember(grantTender.companyId));
        }
      }

      // Offer documents are sealed bids: the offering company and the company that
      // owns the request, nobody else. Request visibility (marketplace, invitation,
      // link) never opens an offer file.
      if (!canAccess && companyId) {
        for (const offer of [...(await storage.getOffersByFileUrl(filePath)), ...((await storage.getOffersByAlternativeImageUrl(filePath)) ?? [])]) {
          if (!belongsTo(offer.companyId, offer.createdBy)) continue;
          if (offer.companyId === companyId) { canAccess = true; break; }
          const tender = await storage.getTender(offer.tenderId);
          if (tender && tender.companyId === companyId) { canAccess = true; break; }
        }
      }

      // A request's own files — voice note, video, attachments — follow the
      // request's read policy (server/lib/tender-access.ts), including the
      // lifecycle rules. A signed-in caller holding the invitation link may send
      // its token as X-Invitation-Token to open this one request's files.
      if (!canAccess) {
        const requestTenders = [
          ...(await storage.getTendersByMediaUrl(filePath)),
          ...(await storage.getTendersByAttachmentUrl(filePath)),
          // Item images (RFQ, Amendment A6): the same policy as the request's files.
          ...((await storage.getTendersByItemImageUrl(filePath)) ?? []),
        ];
        const viewer = { userId, companyId, invitationToken: req.get("x-invitation-token") ?? null };
        for (const tender of requestTenders) {
          if (!belongsTo(tender.companyId, tender.createdBy)) continue;
          if (await resolveTenderReadGrant(tender, viewer, storage, { forFiles: true })) { canAccess = true; break; }
        }
      }

      // Brand assets (logo, header, brochure) are public by intent. New ones are
      // published explicitly: setting a profile logo to a file issued for that
      // company marks it public (PUT /api/companies/:id/profile, company creation),
      // so the ACL check above already serves it. This rule covers the rest: a
      // company-issued file on that company's own profile, or a legacy
      // private-folder asset the backfill attributed to the company's owner.
      if (!canAccess) {
        for (const brand of await storage.getCompaniesByBrandAssetUrl(filePath)) {
          if (belongsTo(brand.companyId, brand.ownerUserId)) { canAccess = true; break; }
        }
      }

      // Company verification documents (CR, VAT, ...). Readable by current
      // members of the company the document belongs to, and by platform admins,
      // who have to open them to approve or reject a pending company
      // registration — but only when the file really is that company's (R8-R1):
      // a document row that names another company's file (or, for legacy files,
      // a file its uploader did not attach) grants nobody anything, admins
      // included.
      //
      // Deliberately scoped to these documents rather than granting admins
      // blanket read on every object: offer documents are sealed bids and stay
      // restricted to the parties to the tender.
      if (!canAccess) {
        for (const companyDoc of await storage.getCompanyDocumentsByFileUrl(filePath)) {
          if (!belongsTo(companyDoc.companyId, companyDoc.uploadedBy)) continue;
          if (req.auth!.isAdmin || companyDoc.companyId === companyId) { canAccess = true; break; }
        }
      }

      if (!canAccess) {
        console.warn(
          `[objects] 403 path=${filePath} userId=${userId} activeCompanyId=${activeCompanyId}`,
        );
        return res.sendStatus(403);
      }
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error accessing object:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  // Set file metadata after upload
  app.put("/api/objects/metadata", authenticateToken, async (req: AuthRequest, res) => {
    if (!req.body.fileURL) {
      return res.status(400).json({ error: "fileURL is required" });
    }

    const userId = req.auth!.userId;

    try {
      const objectStorageService = new ObjectStorageService();
      
      const normalizedPath = objectStorageService.normalizeObjectEntityPath(req.body.fileURL);
      
      if (!normalizedPath.startsWith("/objects/")) {
        return res.status(400).json({ error: "Invalid file URL" });
      }

      const objectFile = await objectStorageService.getObjectEntityFile(normalizedPath);
      const { getObjectAclPolicy } = await import("./objectAcl");
      const existingAcl = await getObjectAclPolicy(objectFile);

      // Only the user the upload was issued to may finalize it. An object with
      // no ACL row was never issued through POST /api/objects/upload (or predates
      // issuance-time ownership) and cannot be claimed here.
      if (!existingAcl || existingAcl.owner !== userId) {
        return res.status(403).json({ error: "Not authorized to modify this file" });
      }

      const fileSize = await objectStorageService.getObjectSize(objectFile);
      if (fileSize > MAX_UPLOAD_SIZE) {
        return res.status(400).json({ error: `File too large (${(fileSize / (1024 * 1024)).toFixed(1)}MB). Maximum size is ${MAX_UPLOAD_SIZE / (1024 * 1024)}MB.` });
      }

      const objectPath = await objectStorageService.trySetObjectEntityAclPolicy(
        req.body.fileURL,
        {
          owner: userId,
          visibility: "private",
        },
      );

      res.status(200).json({
        objectPath: objectPath,
      });
    } catch (error) {
      console.error("Error setting file metadata:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.status(404).json({ error: "File not found" });
      }
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // ==========================================================================
  // ADMIN ROUTES
  // ==========================================================================

  // Get admin dashboard metrics
  app.get("/api/admin/metrics", authenticateToken, requireAdmin, async (req, res) => {
    try {
      const metrics = await storage.getAdminMetrics();
      res.json(metrics);
    } catch (error) {
      console.error('Get admin metrics error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get pending companies for verification
  app.get("/api/admin/companies/pending", authenticateToken, requireAdmin, async (req, res) => {
    try {
      const companies = await storage.getCompaniesWithPendingVerification();
      res.json(companies);
    } catch (error) {
      console.error('Get pending companies error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get pending freelancer (individual) verifications
  app.get("/api/admin/freelancers/pending", authenticateToken, requireAdmin, async (req, res) => {
    try {
      const freelancers = await storage.getFreelancersWithPendingVerification();
      res.json(freelancers);
    } catch (error) {
      console.error('Get pending freelancers error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Verify company
  app.post("/api/admin/companies/:companyId/verify", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { companyId } = req.params;
      const { notes } = req.body;
      await storage.verifyCompany(companyId, req.auth!.userId, notes);
      res.json({ message: "Company verified successfully" });

      // Fire-and-forget: notify company owners/admins of verification
      (async () => {
        try {
          const members = await storage.getCompanyMembers(companyId);
          const recipientsAll = members
            .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
            .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
          const recipients = await storage.filterRecipientsByPreference(
            recipientsAll, companyId, 'company_admin', 'email',
          );
          const profile = await storage.getCompanyProfile(companyId);
          const company = await storage.getCompany(companyId);
          const companyName = profile?.displayName || company?.name || 'Your Company';
          await sendCompanyVerificationNotification({
            outcome: 'verified',
            companyName,
            recipients,
          });
        } catch (emailErr) {
          console.error('[Email] Company verification notification failed:', emailErr);
        }
      })();
    } catch (error) {
      console.error('Verify company error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Reject company
  app.post("/api/admin/companies/:companyId/reject", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { companyId } = req.params;
      const { reason } = req.body;
      if (!reason) {
        return res.status(400).json({ message: "Rejection reason is required" });
      }
      await storage.rejectCompany(companyId, reason, req.auth!.userId);
      res.json({ message: "Company rejected" });

      // Fire-and-forget: notify company owners/admins of rejection
      (async () => {
        try {
          const members = await storage.getCompanyMembers(companyId);
          const recipientsAll = members
            .filter(m => (m.roleInCompany === 'owner' || m.roleInCompany === 'admin') && m.user.email)
            .map(m => ({ userId: m.user.id, email: m.user.email as string, name: m.user.name || undefined, language: (m.user.language || 'en') as 'en' | 'ar' }));
          const recipients = await storage.filterRecipientsByPreference(
            recipientsAll, companyId, 'company_admin', 'email',
          );
          const profile = await storage.getCompanyProfile(companyId);
          const company = await storage.getCompany(companyId);
          const companyName = profile?.displayName || company?.name || 'Your Company';
          await sendCompanyVerificationNotification({
            outcome: 'rejected',
            companyName,
            rejectionReason: reason,
            recipients,
          });
        } catch (emailErr) {
          console.error('[Email] Company rejection notification failed:', emailErr);
        }
      })();
    } catch (error) {
      console.error('Reject company error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get all join requests (admin view)
  app.get("/api/admin/join-requests", authenticateToken, requireAdmin, async (req, res) => {
    try {
      const { status } = req.query;
      const joinRequests = await storage.getAllJoinRequests(status as string | undefined);
      res.json(joinRequests);
    } catch (error) {
      console.error('Get join requests error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Approve join request (admin)
  app.post("/api/admin/join-requests/:id/approve", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { id } = req.params;
      await storage.approveJoinRequestByAdmin(id, req.auth!.userId);
      res.json({ message: "Join request approved" });
    } catch (error: any) {
      console.error('Admin approve join request error:', error);
      res.status(error.message === 'Join request not found' ? 404 : 500).json({ message: error.message || "Server error" });
    }
  });

  // Reject join request (admin)
  app.post("/api/admin/join-requests/:id/reject", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      if (!reason) {
        return res.status(400).json({ message: "Rejection reason is required" });
      }
      await storage.rejectJoinRequestByAdmin(id, reason, req.auth!.userId);
      res.json({ message: "Join request rejected" });
    } catch (error: any) {
      console.error('Admin reject join request error:', error);
      res.status(500).json({ message: error.message || "Server error" });
    }
  });

  // Get blocked awards
  app.get("/api/admin/awards/blocked", authenticateToken, requireAdmin, async (req, res) => {
    try {
      const awards = await storage.getBlockedAwards();
      res.json(awards);
    } catch (error) {
      console.error('Get blocked awards error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Unblock award
  app.post("/api/admin/awards/:awardId/unblock", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { awardId } = req.params;
      await storage.unblockAward(awardId, req.auth!.userId);
      res.json({ message: "Award unblocked successfully" });
    } catch (error: any) {
      console.error('Unblock award error:', error);
      res.status(error.message?.includes('not verified') ? 400 : 500)
        .json({ message: error.message || "Server error" });
    }
  });

  // Get audit logs
  app.get("/api/admin/audit-logs", authenticateToken, requireAdmin, async (req, res) => {
    try {
      const { limit } = req.query;
      const logs = await storage.getAuditLogs(limit ? parseInt(limit as string) : 50);
      res.json(logs);
    } catch (error) {
      console.error('Get audit logs error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Search/list users (admin)
  app.get("/api/admin/users", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { q } = req.query;
      const searchTerm = (q as string || '').trim();
      const allUsers = await storage.searchUsers(searchTerm);
      res.json(allUsers);
    } catch (error) {
      console.error('Admin search users error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // List all companies (admin)
  app.get("/api/admin/companies", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { status } = req.query;
      const allCompanies = await storage.getAllCompaniesAdmin(status as string | undefined);
      res.json(allCompanies);
    } catch (error) {
      console.error('Admin list companies error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Promote user to admin
  app.post("/api/admin/users/:userId/promote", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { userId } = req.params;
      
      const userBefore = await storage.getUser(userId);
      if (!userBefore) {
        return res.status(404).json({ message: "User not found" });
      }
      
      if (userBefore.isAdmin) {
        return res.status(400).json({ message: "User is already an admin" });
      }
      
      const user = await storage.makeUserAdmin(userId, req.auth!.userId);

      res.json({ message: "User promoted to admin", user });
    } catch (error) {
      console.error('Promote user error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ============================================================================
  // TENDER TEMPLATES API
  // ============================================================================

  // Create a new template
  app.post("/api/templates", authenticateToken, requireCompanyContext, requireCompanyRole('admin'), requireFeature('ownTemplates'), async (req: AuthRequest, res) => {
    try {
      const validatedData = createTenderTemplateSchema.parse(req.body);

      const template = await storage.createTenderTemplate({
        ...validatedData,
        userId: req.auth!.userId,
        companyId: req.auth!.activeCompanyId!,
      });

      await storage.logMemberActivity({
        companyId: req.auth!.activeCompanyId!,
        actorUserId: req.auth!.userId,
        action: 'template.created',
        targetType: 'template',
        targetId: template.id,
        summary: `Created tender template: ${template.name || 'Untitled'}`,
        metadata: { templateId: template.id },
      });

      res.status(201).json(template);
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ message: 'Invalid template data', errors: error.issues });
      }
      console.error('Create template error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get all templates for current company
  app.get("/api/templates", authenticateToken, requireCompanyContext, async (req: AuthRequest, res) => {
    try {
      const templates = await storage.getTenderTemplates(req.auth!.activeCompanyId!);
      res.json(templates);
    } catch (error) {
      console.error('Get templates error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Get a specific template
  app.get("/api/templates/:id", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const template = await storage.getTenderTemplate(req.params.id);

      if (!template) {
        return res.status(404).json({ message: "Template not found" });
      }

      // Check access - user must belong to the company or template is public
      if (!template.isPublic && template.companyId !== req.auth!.activeCompanyId) {
        return res.status(403).json({ message: "Access denied" });
      }

      res.json(template);
    } catch (error) {
      console.error('Get template error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Update a template
  app.patch("/api/templates/:id", authenticateToken, requireCompanyContext, requireCompanyRole('admin'), async (req: AuthRequest, res) => {
    try {
      const template = await storage.getTenderTemplate(req.params.id);

      if (!template) {
        return res.status(404).json({ message: "Template not found" });
      }

      // Check ownership
      if (template.companyId !== req.auth!.activeCompanyId) {
        return res.status(403).json({ message: "Access denied" });
      }

      const updated = await storage.updateTenderTemplate(req.params.id, req.body);
      await storage.logMemberActivity({
        companyId: template.companyId!,
        actorUserId: req.auth!.userId,
        action: 'template.updated',
        targetType: 'template',
        targetId: template.id,
        summary: `Edited tender template: ${template.name || 'Untitled'}`,
        metadata: { templateId: template.id },
      });
      res.json(updated);
    } catch (error) {
      console.error('Update template error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Delete a template
  app.delete("/api/templates/:id", authenticateToken, requireCompanyContext, requireCompanyRole('admin'), async (req: AuthRequest, res) => {
    try {
      const template = await storage.getTenderTemplate(req.params.id);

      if (!template) {
        return res.status(404).json({ message: "Template not found" });
      }

      // Check ownership
      if (template.companyId !== req.auth!.activeCompanyId) {
        return res.status(403).json({ message: "Access denied" });
      }

      await storage.deleteTenderTemplate(req.params.id);
      await storage.logMemberActivity({
        companyId: template.companyId!,
        actorUserId: req.auth!.userId,
        action: 'template.deleted',
        targetType: 'template',
        targetId: template.id,
        summary: `Deleted tender template: ${template.name || 'Untitled'}`,
        metadata: { templateId: template.id },
      });
      res.json({ message: "Template deleted" });
    } catch (error) {
      console.error('Delete template error:', error);
      res.status(500).json({ message: "Server error" });
    }
  });

  registerCopilotRoutes(app, authenticateToken);
  registerCopilotV1Routes(app);
  registerWebhookAdapter(app);
  registerMcpAdapter(app);
  registerIntegrationsAdminRoutes(app, { authenticateToken, requireCompanyContext, requireCompanyRole, requireAccountType });
  registerMarketingRoutes(app, { authenticateToken, requireAdmin });
  registerBillingRoutes(app, { authenticateToken, requireCompanyContext, requireCompanyRole, requireAdmin });
  registerContactSalesRoutes(app, { authenticateToken, requireAdmin });
  registerCompanyVerificationRoutes(app, { authenticateToken, requireCompanyContext });
  registerAdminPlanRoutes(app, { authenticateToken });
  registerTenderItemRoutes(app, { authenticateToken });
  registerRfqPricingRoutes(app, { authenticateToken, requireCompanyContext });
  registerOfferingRoutes(app, { authenticateToken, requireCompanyContext });
  registerSignupJourneyRoutes(app, { authenticateToken, generateToken: generateToken as any, upload });

  // Deployment switches the client needs before sign-in (no secrets).
  app.get("/api/features", (_req, res) => {
    res.json({ structuredPricing: true });
  });

  // ============================================================================
  // AI CHAT HISTORY
  // ============================================================================

  app.get("/api/ai-chat-sessions", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const sessions = await storage.getAiChatSessions(
        req.auth!.userId,
        req.auth!.activeCompanyId || undefined
      );
      res.json(sessions);
    } catch (error) {
      console.error("Error fetching AI chat sessions:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/ai-chat-sessions/:id", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const session = await storage.getAiChatSession(req.params.id);
      if (!session || session.userId !== req.auth!.userId) {
        return res.status(404).json({ message: "Session not found" });
      }
      const messages = await storage.getAiChatMessages(req.params.id);
      res.json({ ...session, messages });
    } catch (error) {
      console.error("Error fetching AI chat session:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/ai-chat-sessions", authenticateToken, requireFeature('aiBuilder'), async (req: AuthRequest, res) => {
    try {
      const MAX_SESSIONS_PER_USER = 100;
      const userId = req.auth!.userId;
      const companyId = req.auth!.activeCompanyId || undefined;
      const existing = await storage.getAiChatSessions(userId, companyId);
      if (existing.length >= MAX_SESSIONS_PER_USER) {
        return res.status(409).json({
          message: `You've reached the limit of ${MAX_SESSIONS_PER_USER} chat sessions. Delete some old ones to start a new chat.`,
          limit: MAX_SESSIONS_PER_USER,
        });
      }
      const session = await storage.createAiChatSession({
        userId,
        companyId: companyId ?? null,
        title: req.body.title || "New Chat",
        tenderId: req.body.tenderId || null,
        tenderData: req.body.tenderData || null,
      });
      res.status(201).json(session);
    } catch (error) {
      console.error("Error creating AI chat session:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.patch("/api/ai-chat-sessions/:id", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const session = await storage.getAiChatSession(req.params.id);
      if (!session || session.userId !== req.auth!.userId) {
        return res.status(404).json({ message: "Session not found" });
      }
      const allowedFields: Record<string, any> = {};
      if (req.body.title) allowedFields.title = String(req.body.title).slice(0, 200);
      if (req.body.tenderData !== undefined) allowedFields.tenderData = req.body.tenderData;
      const updated = await storage.updateAiChatSession(req.params.id, allowedFields);
      res.json(updated);
    } catch (error) {
      console.error("Error updating AI chat session:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.delete("/api/ai-chat-sessions/:id", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const session = await storage.getAiChatSession(req.params.id);
      if (!session || session.userId !== req.auth!.userId) {
        return res.status(404).json({ message: "Session not found" });
      }
      await storage.deleteAiChatSession(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting AI chat session:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/ai-chat-sessions/:id/messages", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const session = await storage.getAiChatSession(req.params.id);
      if (!session || session.userId !== req.auth!.userId) {
        return res.status(404).json({ message: "Session not found" });
      }
      const role = req.body.role;
      const content = req.body.content;
      if (!role || !content || !["user", "assistant"].includes(role)) {
        return res.status(400).json({ message: "Invalid role or content" });
      }
      const message = await storage.createAiChatMessage({
        sessionId: req.params.id,
        role,
        content: String(content),
        suggestions: Array.isArray(req.body.suggestions) ? req.body.suggestions : null,
        tenderData: req.body.tenderData || null,
      });
      await storage.updateAiChatSession(req.params.id, {});
      res.status(201).json(message);
    } catch (error) {
      console.error("Error creating AI chat message:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ============================================================================
  // NOTIFICATION PREFERENCES
  // ============================================================================

  // Allow-lists kept in routes.ts so an unknown category/channel from the
  // client can never accidentally land in the table.
  const NOTIF_CATEGORIES = [
    "new_proposal",
    "proposal_decision",
    "award_outcome",
    "negotiation_activity",
    "tender_lifecycle",
    "qa_activity",
    "company_admin",
    "billing",
  ] as const;
  const NOTIF_CHANNELS = ["email", "in_app", "sms"] as const;

  app.get("/api/notification-preferences", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const auth = req.auth!;
      const userId = auth.userId;
      const companyId = auth.activeCompanyId;
      if (!companyId) {
        return res.status(400).json({ message: "No active company on this auth context" });
      }
      const rows = await storage.getNotificationPreferences(userId, companyId);
      res.json(
        rows.map((r) => ({
          category: r.category,
          channel: r.channel,
          enabled: r.enabled,
        })),
      );
    } catch (error) {
      console.error("Error fetching notification preferences:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.patch("/api/notification-preferences", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const auth = req.auth!;
      const userId = auth.userId;
      const companyId = auth.activeCompanyId;
      if (!companyId) {
        return res.status(400).json({ message: "No active company on this auth context" });
      }
      const { category, channel, enabled } = req.body ?? {};
      if (typeof category !== "string" || !(NOTIF_CATEGORIES as readonly string[]).includes(category)) {
        return res.status(400).json({ message: "Invalid category" });
      }
      if (typeof channel !== "string" || !(NOTIF_CHANNELS as readonly string[]).includes(channel)) {
        return res.status(400).json({ message: "Invalid channel" });
      }
      if (typeof enabled !== "boolean") {
        return res.status(400).json({ message: "`enabled` must be a boolean" });
      }
      const row = await storage.setNotificationPreference(
        userId,
        companyId,
        category,
        channel,
        enabled,
      );
      res.json({ category: row.category, channel: row.channel, enabled: row.enabled });
    } catch (error) {
      console.error("Error updating notification preference:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ============================================================================
  // ERROR LOGGING
  // ============================================================================

  app.post("/api/errors", async (req, res) => {
    try {
      let userId: string | undefined;
      let companyId: string | undefined;
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        try {
          const jwt = await import("jsonwebtoken");
          const decoded = jwt.default.verify(authHeader.slice(7), process.env.JWT_SECRET!) as any;
          userId = decoded.userId;
          companyId = decoded.activeCompanyId;
        } catch {}
      }

      const { message, stack, path, statusCode, method, metadata } = req.body;
      if (!message) {
        return res.status(400).json({ error: "Error message is required" });
      }

      await storage.createErrorLog({
        userId: userId || null,
        companyId: companyId || null,
        source: 'client',
        method: method || null,
        path: path || null,
        statusCode: statusCode || null,
        errorMessage: String(message).substring(0, 5000),
        stack: stack ? String(stack).substring(0, 10000) : null,
        userAgent: req.headers['user-agent'] || null,
        metadata: metadata || null,
      });

      res.json({ ok: true });
    } catch (error) {
      console.error("Error saving error log:", error);
      res.status(500).json({ error: "Failed to log error" });
    }
  });

  app.get("/api/admin/errors", authenticateToken, requireAdmin, async (_req, res) => {
    try {
      const logs = await storage.getErrorLogs(200);
      res.json(logs);
    } catch (error) {
      console.error("Error fetching error logs:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Verification analytics — funnel of doc uploads vs verification, by account type
  app.get("/api/admin/verification-analytics", authenticateToken, requireAdmin, async (_req, res) => {
    try {
      const analytics = await storage.getUserVerificationAnalytics();
      res.json(analytics);
    } catch (error) {
      console.error("Error fetching verification analytics:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Tenders overview — published RFPs, owners, and offers per tender
  app.get("/api/admin/tenders-overview", authenticateToken, requireAdmin, async (_req, res) => {
    try {
      const overview = await storage.getTendersOverview(100);
      res.json(overview);
    } catch (error) {
      console.error("Error fetching tenders overview:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Admin notifications feed
  app.get("/api/admin/notifications", authenticateToken, requireAdmin, async (req, res) => {
    try {
      const unreadOnly = req.query.unreadOnly === 'true';
      const notifications = await storage.getAdminNotifications({ limit: 100, unreadOnly });
      res.json(notifications);
    } catch (error) {
      console.error("Error fetching admin notifications:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/admin/notifications/:id/read", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      await storage.markAdminNotificationRead(req.params.id, req.auth!.userId);
      res.json({ ok: true });
    } catch (error) {
      console.error("Error marking notification read:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/admin/notifications/read-all", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      await storage.markAllAdminNotificationsRead(req.auth!.userId);
      res.json({ ok: true });
    } catch (error) {
      console.error("Error marking all notifications read:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ==========================================================================
  // MARKETPLACE ROUTES (PUBLIC)
  // ==========================================================================

  app.get("/api/marketplace/tenders", optionalAuth, async (req: AuthRequest, res) => {
    try {
      const { search, category, city, tenderType, sort, page, limit } = req.query;

      // If caller has an active workspace, note their account type.
      let callerAccountType: string | undefined;
      if (req.auth?.activeCompanyId) {
        const activeCompany = await storage.getCompany(req.auth.activeCompanyId);
        callerAccountType = activeCompany?.accountType ?? undefined;
      }

      // Individuals only see tenders open to individual applicants (their
      // dedicated marketplace section). Companies/teams keep the full view.
      const audienceType = marketplaceAudienceFor(callerAccountType);

      const result = await storage.getMarketplaceTenders({
        search: search as string,
        category: category as string,
        city: city as string,
        tenderType: tenderType as string,
        sort: sort as string,
        page: page ? parseInt(page as string) : 1,
        limit: limit ? parseInt(limit as string) : 6,
        callerAccountType,
        audienceType,
      });
      // Public list: each tender in its non-owner view (an owner still sees its own in full).
      res.json({ ...result, tenders: result.tenders.map((t) => tenderForAudience(t, req.auth?.activeCompanyId)) });
    } catch (error) {
      console.error("Error fetching marketplace tenders:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/marketplace/categories", async (_req, res) => {
    try {
      const categories = await storage.getMarketplaceCategories();
      res.json({ categories });
    } catch (error) {
      console.error("Error fetching marketplace categories:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/marketplace/stats", async (_req, res) => {
    try {
      const stats = await storage.getMarketplaceStats();
      res.json(stats);
    } catch (error) {
      console.error("Error fetching marketplace stats:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ==========================================================================
  // MARKETPLACE ROUTES (AUTHENTICATED)
  // ==========================================================================

  app.post("/api/tenders/:id/marketplace-submit", authenticateToken, requireCompanyContext, requireCompanyRole('admin'), requireFeature('marketplace'), async (req: AuthRequest, res) => {
    try {
      const tender = await storage.getTender(req.params.id);
      if (!tender) return res.status(404).json({ message: "Tender not found" });
      if (tender.companyId !== req.auth!.activeCompanyId) {
        return res.status(403).json({ message: "Not authorized" });
      }
      if (tender.status !== 'published') {
        return res.status(400).json({ message: "Tender must be published before submitting to marketplace" });
      }
      if (tender.isMarketplace && tender.marketplaceStatus === 'pending') {
        return res.status(400).json({ message: "Already submitted to marketplace" });
      }
      if (tender.isMarketplace && tender.marketplaceStatus === 'approved') {
        return res.status(400).json({ message: "Already on marketplace" });
      }

      const VALID_TENDER_TYPES = ['open_tender', 'direct_purchase', 'framework_agreement'];
      const { tenderType: reqTenderType, documentFee: reqDocFee, inquiryDeadline: reqInquiryDeadline } = req.body;

      // BID-125: this route only accepts metadata. PO files must be uploaded
      // separately via POST /api/tenders/:id/purchase-orders. Reject explicitly
      // so callers don't silently lose PO data and end up with a tender stuck
      // in "pending" because the verified-PO check at admin approval can't find one.
      if (req.body.marketplacePoFiles !== undefined) {
        return res.status(400).json({
          message: "marketplacePoFiles is not accepted on this route. Upload POs via POST /api/tenders/:id/purchase-orders before calling marketplace-submit."
        });
      }

      if (reqTenderType && !VALID_TENDER_TYPES.includes(reqTenderType)) {
        return res.status(400).json({ message: "Invalid tender type" });
      }
      if (reqDocFee !== undefined && reqDocFee !== null) {
        const fee = Number(reqDocFee);
        if (!Number.isInteger(fee) || fee < 0 || fee > 100_000) {
          return res.status(400).json({ message: "Document fee must be a non-negative integer up to 100,000 SAR" });
        }
      }
      if (reqInquiryDeadline) {
        const d = new Date(reqInquiryDeadline);
        if (isNaN(d.getTime()) || d >= new Date(tender.deadline)) {
          return res.status(400).json({ message: "Inquiry deadline must be a valid date before the tender deadline" });
        }
      }

      const refNum = `BID-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      await storage.updateTender(tender.id, {
        isMarketplace: true,
        marketplaceStatus: 'pending',
        referenceNumber: refNum,
        tenderType: reqTenderType || 'open_tender',
        documentFee: reqDocFee || null,
        inquiryDeadline: reqInquiryDeadline || null,
      });

      await storage.logProductEvent({
        eventType: 'marketplace_submission',
        companyId: req.auth!.activeCompanyId!,
        userId: req.auth!.userId,
        metadata: { tenderId: tender.id },
      });

      res.json({ message: "Submitted to marketplace for review", referenceNumber: refNum });

      // Fire-and-forget: record an admin notification + email the shared inbox and
      // every admin. Marketplace tenders are the ones that need immediate attention.
      (async () => {
        try {
          const company = await storage.getCompany(req.auth!.activeCompanyId!);
          const submitter = await storage.getUser(req.auth!.userId);
          const companyName = company?.name || 'A company';

          await storage.createAdminNotification({
            type: 'marketplace_submission',
            title: `New marketplace tender: ${tender.title}`,
            body: `${companyName} submitted "${tender.title}" to the marketplace (ref ${refNum}). Pending your review.`,
            severity: 'warning',
            link: '/admin/marketplace',
            relatedId: tender.id,
            metadata: { referenceNumber: refNum, companyId: company?.id },
          });

          const admins = await storage.getAdminUsers();
          const recipientMap = new Map<string, { email: string; name?: string }>();
          // Shared inbox always gets it.
          recipientMap.set('info@bidapp.sa', { email: 'info@bidapp.sa' });
          for (const a of admins) {
            if (a.email) recipientMap.set(a.email.toLowerCase(), { email: a.email, name: a.name || undefined });
          }
          await sendMarketplaceTenderNotification({
            tenderTitle: tender.title,
            tenderId: tender.id,
            referenceNumber: refNum,
            companyName,
            submittedByName: submitter?.name,
            tenderType: reqTenderType || 'open_tender',
            documentFee: reqDocFee || null,
            recipients: Array.from(recipientMap.values()),
          });
        } catch (notifyErr) {
          console.error('[Admin] Marketplace submission notification failed:', notifyErr);
        }
      })();
    } catch (error) {
      console.error("Error submitting to marketplace:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ==========================================================================
  // MARKETPLACE ADMIN ROUTES
  // ==========================================================================

  app.get("/api/admin/marketplace/pending", authenticateToken, requireAdmin, async (_req: AuthRequest, res) => {
    try {
      const pending = await storage.getPendingMarketplaceRequests();
      res.json(pending);
    } catch (error) {
      console.error("Error fetching pending marketplace:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/admin/marketplace/approved", authenticateToken, requireAdmin, async (_req: AuthRequest, res) => {
    try {
      const approved = await storage.getApprovedMarketplaceTenders();
      res.json(approved);
    } catch (error) {
      console.error("Error fetching approved marketplace:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/admin/marketplace/:id/approve", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const tender = await storage.getTender(req.params.id);
      if (!tender) return res.status(404).json({ message: "Tender not found" });
      if (!tender.isMarketplace || tender.marketplaceStatus !== 'pending') {
        return res.status(400).json({ message: "Tender is not pending marketplace approval" });
      }

      const company = await storage.getCompany(tender.companyId!);
      if (!company || company.verificationStatus !== 'verified') {
        return res.status(400).json({
          message: "Company must be verified before its tender can be approved for the marketplace.",
          requiresVerification: true,
          verificationStatus: company?.verificationStatus ?? 'unknown',
        });
      }

      const purchaseOrders = await storage.getPurchaseOrdersByTender(tender.id);
      const verifiedPO = purchaseOrders.find(po => po.status === 'verified');
      if (!verifiedPO) {
        return res.status(400).json({ 
          message: "No verified Purchase Order found. A verified PO is required before approving marketplace publication.",
          requiresPO: true,
          existingPOs: purchaseOrders.length,
        });
      }

      await storage.approveMarketplaceTender(tender.id, req.auth!.userId);
      res.json({ message: "Marketplace tender approved" });
    } catch (error) {
      console.error("Error approving marketplace tender:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/admin/marketplace/:id/reject", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { reason } = req.body;
      if (!reason) return res.status(400).json({ message: "Rejection reason required" });
      
      const tender = await storage.getTender(req.params.id);
      if (!tender) return res.status(404).json({ message: "Tender not found" });
      if (!tender.isMarketplace || !['pending', 'approved'].includes(tender.marketplaceStatus || '')) {
        return res.status(400).json({ message: "Tender is not eligible for marketplace rejection/removal" });
      }

      await storage.rejectMarketplaceTender(tender.id, reason, req.auth!.userId);
      res.json({ message: tender.marketplaceStatus === 'approved' ? "Tender removed from marketplace" : "Marketplace tender rejected" });
    } catch (error) {
      console.error("Error rejecting marketplace tender:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ==========================================================================
  // PURCHASE ORDER ROUTES
  // ==========================================================================

  // Purchase orders are private documents of the requesting company (SEC-PO-AUTHZ-R1).
  //   list / download   current members of the request's company (live membership,
  //                     not the token's company claim), and platform admins
  //   create / delete   current members of that company with a writer role
  //                     (owner, admin, business_developer, member — not viewer);
  //                     platform admins may delete (moderation) but not create
  // A PO's file is a reference like any other (server/lib/object-provenance.ts):
  // it must be the caller's own upload issued for the request's company when it
  // is attached, and the stored reference is re-checked before every download —
  // for admins too — so a forged or pre-existing foreign reference opens nothing.
  const PO_WRITER_ROLES = ['owner', 'admin', 'business_developer', 'member'];
  async function purchaseOrderAccess(req: AuthRequest, tender: { companyId: string | null } | undefined) {
    const companyId = tender?.companyId ?? null;
    const role = companyId && req.auth!.activeCompanyId === companyId
      ? await storage.getUserRoleInCompany(req.auth!.userId, companyId)
      : null;
    return {
      read: !!role || req.auth!.isAdmin,
      write: !!role && PO_WRITER_ROLES.includes(role),
      moderate: req.auth!.isAdmin,
    };
  }

  app.post("/api/tenders/:id/purchase-orders", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const tender = await storage.getTender(req.params.id);
      if (!tender) return res.status(404).json({ message: "Tender not found" });

      if (!(await purchaseOrderAccess(req, tender)).write) {
        return res.status(403).json({ message: "Not authorized" });
      }

      const { fileUrl, originalName, notes } = req.body;
      if (!fileUrl) return res.status(400).json({ message: "File URL required" });
      if (typeof fileUrl !== 'string' || !isUploadObjectPath(fileUrl)
        || attachProblem(await getObjectProvenance(fileUrl), tender.companyId, req.auth!.userId)) {
        return res.status(400).json({ code: "INVALID_FILE", message: "Upload the file again, then attach it." });
      }

      const po = await storage.createPurchaseOrder({
        tenderId: tender.id,
        uploadedBy: req.auth!.userId,
        fileUrl,
        originalName: originalName || null,
        notes: notes || null,
        status: 'pending',
      });

      res.json(po);
    } catch (error) {
      console.error("Error creating purchase order:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.get("/api/tenders/:id/purchase-orders", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const tender = await storage.getTender(req.params.id);
      if (!tender) return res.status(404).json({ message: "Tender not found" });

      if (!(await purchaseOrderAccess(req, tender)).read) {
        return res.status(403).json({ message: "Not authorized — PO is private" });
      }

      const pos = await storage.getPurchaseOrdersByTender(tender.id);
      res.json(pos);
    } catch (error) {
      console.error("Error fetching purchase orders:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Serve a PO's file by PO ID.
  app.get("/api/purchase-orders/:id/file", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const po = await storage.getPurchaseOrder(req.params.id);
      if (!po) return res.status(404).json({ message: "Purchase order not found" });

      const tender = await storage.getTender(po.tenderId);
      if (!(await purchaseOrderAccess(req, tender)).read) {
        return res.status(403).json({ message: "Not authorized" });
      }

      // Only a private upload that really is the request company's file is served:
      // no public-bucket fallback, no raw legacy paths.
      const fileUrl = po.fileUrl;
      if (!fileUrl || !isUploadObjectPath(fileUrl)
        || !referenceIsTrusted(await getObjectProvenance(fileUrl), { companyId: tender?.companyId, authorId: po.uploadedBy })) {
        return res.status(403).json({ message: "Not authorized" });
      }

      const objectStorageService = new ObjectStorageService();
      const objectFile = await objectStorageService.getObjectEntityFile(fileUrl);
      return objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      if (error instanceof ObjectNotFoundError) return res.status(404).json({ message: "File not found in storage" });
      console.error("Error serving PO file:", error);
      if (!res.headersSent) res.status(500).json({ message: "Server error" });
    }
  });

  app.patch("/api/purchase-orders/:id", authenticateToken, requireAdmin, async (req: AuthRequest, res) => {
    try {
      const { status } = req.body;
      if (!status || !['pending', 'verified', 'rejected'].includes(status)) {
        return res.status(400).json({ message: "Invalid status. Must be pending, verified, or rejected." });
      }
      const po = await storage.updatePurchaseOrder(req.params.id, { status });
      res.json(po);
    } catch (error) {
      console.error("Error updating purchase order:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.delete("/api/purchase-orders/:id", authenticateToken, async (req: AuthRequest, res) => {
    try {
      const po = await storage.getPurchaseOrder(req.params.id);
      if (!po) return res.status(404).json({ message: "Purchase order not found" });

      const tender = await storage.getTender(po.tenderId);
      if (!tender) return res.status(404).json({ message: "Tender not found" });

      const access = await purchaseOrderAccess(req, tender);
      if (!access.write && !access.moderate) {
        return res.status(403).json({ message: "Not authorized" });
      }

      if (po.status === 'verified') {
        return res.status(400).json({ message: "Cannot delete a verified purchase order" });
      }

      await storage.deletePurchaseOrder(req.params.id);
      res.json({ message: "Purchase order deleted" });
    } catch (error) {
      console.error("Error deleting purchase order:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // ── Dev-only: reset onboarding state ──────────────────────────────────────
  // Soft-removes all workspace memberships for the calling user so they can
  // re-enter the onboarding fork. Never available in production.
  if (process.env.NODE_ENV !== 'production') {
    app.post("/api/dev/reset-onboarding", authenticateToken, async (req: AuthRequest, res) => {
      try {
        await storage.resetUserWorkspaceMemberships(req.auth!.userId);
        res.json({ ok: true });
      } catch (error) {
        console.error("Dev reset-onboarding error:", error);
        res.status(500).json({ message: "Server error" });
      }
    });
  }

  // Global server-side error logging middleware
  app.use(async (err: any, req: any, res: any, next: any) => {
    let userId: string | undefined;
    let companyId: string | undefined;
    try {
      const authHeader = req.headers?.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        const jwt = await import("jsonwebtoken");
        const decoded = jwt.default.verify(authHeader.slice(7), process.env.JWT_SECRET!) as any;
        userId = decoded.userId;
        companyId = decoded.activeCompanyId;
      }
    } catch {}

    try {
      await storage.createErrorLog({
        userId: userId || null,
        companyId: companyId || null,
        source: 'server',
        method: req.method || null,
        path: req.originalUrl || req.path || null,
        statusCode: err.status || err.statusCode || 500,
        errorMessage: err.message || 'Unknown server error',
        stack: err.stack || null,
        userAgent: req.headers?.['user-agent'] || null,
        metadata: null,
      });
    } catch (logErr) {
      console.error("Failed to save error log:", logErr);
    }

    console.error("Unhandled error:", err);
    if (!res.headersSent) {
      res.status(err.status || 500).json({ message: err.message || "Internal server error" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
