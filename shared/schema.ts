import { sql } from "drizzle-orm";
import { pgTable, text, varchar, timestamp, boolean, jsonb, integer, numeric, uniqueIndex, index, primaryKey, foreignKey } from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { parseQuantity } from "./quantity";
import { normalizeSaudiMobile, isValidContactEmail } from "./whatsapp";

// ============================================================================
// CORE TABLES - Company-Centric Model
// ============================================================================

// Users - Lightweight authentication only
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  username: text("username").notNull().unique(),
  email: text("email").notNull().unique(),
  password: text("password").notNull(),
  name: text("name").notNull(),
  isAdmin: boolean("is_admin").default(false).notNull(),
  
  // Profile fields
  profilePictureUrl: text("profile_picture_url"),
  jobTitle: text("job_title"),
  timezone: text("timezone"),
  linkedinUrl: text("linkedin_url"),
  phoneNumber: text("phone_number"),
  tenderInquiryEmail: text("tender_inquiry_email"),
  language: text("language").default("en"),

  // Email verification
  emailVerified: boolean("email_verified").default(false).notNull(),
  emailVerificationCode: text("email_verification_code"),
  emailVerificationExpiry: timestamp("email_verification_expiry"),

  // Password reset
  passwordResetToken: text("password_reset_token"),
  passwordResetExpiry: timestamp("password_reset_expiry"),

  // OTP security: rate limiting & lockout
  otpVerified: boolean("otp_verified").default(false).notNull(),
  otpFailedAttempts: integer("otp_failed_attempts").default(0).notNull(),
  otpLockedUntil: timestamp("otp_locked_until"),
  otpSendCount: integer("otp_send_count").default(0).notNull(),
  otpSendWindowStart: timestamp("otp_send_window_start"),

  // Phone sign-in (0023). loginPhone is the verified number a person signs in
  // with, always "+9665XXXXXXXX". It is separate from the free-text profile
  // field phoneNumber above, which holds older, unverified and possibly
  // duplicated values and so could never be unique.
  loginPhone: text("login_phone").unique(),
  phoneVerified: boolean("phone_verified").default(false).notNull(),
  // What a person typed in the sign-up journey before their company exists
  // (account type, website, CR...), so leaving and coming back resumes. Also
  // holds pendingEmail between "send code" and "verify code".
  onboardingDraft: jsonb("onboarding_draft"),

  // Last-seen tracking, updated (throttled) on authenticated requests. This
  // originally existed to drive the Discovery "active in last 30 days" cutoff;
  // Discovery is gone but the signal is still generally useful.
  // `inactivityWarningSentAt` was removed with it — see 0007_remove_discovery.sql.
  lastLoginAt: timestamp("last_login_at"),

  // Legacy columns (preserved from old role-based schema)
  role: text("role"),
  company: text("company"),
  expertise: text("expertise"),
  rating: integer("rating"),
  verificationStatus: text("verification_status"),
  onboardingState: text("onboarding_state"),

  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// One pending SMS sign-in code per phone number (0023). Keyed by the number,
// not a user, because the person may not have an account yet. The code itself
// is never stored, only its HMAC. A row is deleted once its code is used.
export const phoneOtps = pgTable("phone_otps", {
  phone: text("phone").primaryKey(),
  codeHash: text("code_hash").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  failedAttempts: integer("failed_attempts").default(0).notNull(),
  sendCount: integer("send_count").default(0).notNull(),
  windowStart: timestamp("window_start").defaultNow().notNull(),
  lastSentAt: timestamp("last_sent_at").defaultNow().notNull(),
  lockedUntil: timestamp("locked_until"),
});
export type PhoneOtp = typeof phoneOtps.$inferSelect;

// Companies - Central entity for all business operations
export const companies = pgTable("companies", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  // Basic Info
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(), // For URLs and lookups

  // Reusable join code — anyone who enters it joins this workspace instantly.
  // Admins can view and regenerate it. Shared as a code or an invite link.
  joinCode: varchar("join_code").unique(),

  // Account Type — discriminator for workspace kind
  // 'company' (default) | 'team' | 'individual'
  accountType: text("account_type").notNull().default("company"),

  // Legal & Compliance (Private - for admin review)
  // Nullable so users can sign up with just name+category and provide
  // verification info later via PATCH /api/companies/:id/verify-info.
  legalName: text("legal_name"),
  crNumber: text("cr_number").unique(),
  vatNumber: text("vat_number").unique(),
  city: text("city"),
  category: text("category"),
  // `accountType` and `nationalIdNumber` were each declared twice here, from two
  // branches that both shipped a migration numbered 0002. The later declaration
  // silently won in both cases (tsc did flag it as TS1117, but `npm run check`
  // was already failing for unrelated reasons, so nobody saw it).
  //
  // accountType: the duplicates were identical, so behaviour never differed —
  // the single declaration above is retained.
  //
  // nationalIdNumber: removed entirely. Collecting it was found to be unlawful,
  // and commit c6c5f61 scoped that removal to the UI layer only, leaving the
  // column, a unique constraint, a zod validator, an unused lookup and a
  // permanently-null field on every auth response behind. See migration
  // 0006_drop_national_id.sql.
  certifications: jsonb("certifications").$type<string[]>().default([]),
  documents: jsonb("documents").$type<{
    vatCertificate?: string;
    gosiCertificate?: string;
    nationalAddressCertificate?: string;
    [key: string]: string | undefined;
  }>(),

  // Status & State
  verificationStatus: text("verification_status").notNull().default("not_verified"), // 'not_verified', 'under_review', 'verified', 'rejected'
  verifiedAt: timestamp("verified_at"),
  onboardingState: text("onboarding_state").notNull().default("draft"), // 'draft', 'completed'
  rejectionReason: text("rejection_reason"),

  // Owner — sole user for individual accounts, creator admin for teams
  ownerUserId: varchar("owner_user_id").references(() => users.id),

  // Soft Delete
  deletedAt: timestamp("deleted_at"),

  // The company's customer record in StreamPay (payments). Set the first time
  // someone starts a checkout. See migrations/0014_billing.sql.
  streampayConsumerId: text("streampay_consumer_id"), // not unique: one StreamPay customer can serve several workspaces of the same payer

  // Features this company already used before plan limits went live and keeps on
  // the free plan (see shared/entitlements.ts GRANDFATHERABLE, migration 0015).
  grandfatheredFeatures: text("grandfathered_features").array().notNull().default(sql`'{}'::text[]`),

  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Company Profiles - Public-facing company information
export const companyProfiles = pgTable("company_profiles", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id).unique(),
  
  // Public Display
  displayName: text("display_name").notNull(),
  bio: text("bio"),
  tags: jsonb("tags").$type<string[]>().default([]),
  
  // Company Details
  companySize: text("company_size"), // '1-10', '11-50', '51-200', '201-500', '500+'
  yearFounded: integer("year_founded"),
  serviceAreas: jsonb("service_areas").$type<string[]>().default([]),
  languages: jsonb("languages").$type<string[]>().default([]),
  industriesServed: jsonb("industries_served").$type<string[]>().default([]),
  availabilityStatus: text("availability_status"), // 'accepting' | 'limited' | 'booked' | null
  availabilityNote: text("availability_note"),

  // Media
  logoUrl: text("logo_url"),
  logoOriginalUrl: text("logo_original_url"),
  headerUrl: text("header_url"),
  headerOriginalUrl: text("header_original_url"),
  brochureUrl: text("brochure_url"), // Company profile PDF

  // Intro Video (YouTube or Vimeo URL)
  introVideoUrl: text("intro_video_url"),

  // Self-reported track record stats
  stats: jsonb("stats").$type<{
    yearsInBusiness?: number;
    projectsCompleted?: number;
    clientsServed?: number;
    repeatClientPct?: number;
    citiesCovered?: number;
    teamSize?: number;
  }>().default({}),

  // Structured certifications (with optional uploaded documents and expiry)
  certifications: jsonb("certifications").$type<{
    name: string;
    issuer?: string;
    expiryDate?: string; // ISO date
    documentUrl?: string;
    documentName?: string;
  }[]>().default([]),

  // Insurance policies
  insurancePolicies: jsonb("insurance_policies").$type<{
    type: 'general_liability' | 'professional_indemnity' | 'workers_compensation' | 'public_liability' | 'cyber' | 'other';
    provider: string;
    coverageAmount?: number;
    currency?: string;
    expiryDate?: string;
    documentUrl?: string;
    documentName?: string;
  }[]>().default([]),

  // Portfolio
  portfolio: jsonb("portfolio").$type<{
    title: string;
    description?: string;
    images: { url: string; caption?: string }[];
    imageUrl?: string; // legacy field — kept for backward compat
  }[]>().default([]),
  
  // Social Links (extensible — website, linkedin, twitter/x, behance, instagram, …)
  socialLinks: jsonb("social_links").$type<{
    website?: string;
    linkedin?: string;
    twitter?: string;
    [key: string]: string | undefined;
  }>(),

  // WhatsApp contact — required for individual profiles. Visibility controls who
  // can see the number: 'requesters' (default/min — only requesters whose tenders
  // the individual has applied to) or 'public' (shown to everyone on the profile).
  whatsappNumber: text("whatsapp_number"),
  whatsappVisibility: text("whatsapp_visibility").notNull().default("requesters"), // 'requesters' | 'public'

  // Visibility of the traction/storefront page. (There was also a
  // `discoverable` flag here, the individual's opt-in to the Discovery
  // directory. Discovery has been removed — see 0007_remove_discovery.sql.)
  isPublic: boolean("is_public").default(true).notNull(),
  
  // Vendors Base (for requesters)
  tractionSlug: text("traction_slug").unique(),
  tractionTheme: jsonb("traction_theme").$type<{
    themeId: 'classic' | 'modern' | 'bold' | 'minimal';
    primaryColor: string;
    accentColor: string;
    headerStyle: 'clean' | 'gradient' | 'solid' | 'image';
    ctaText?: string;
    welcomeHeading?: string;
    welcomeSubtext?: string;
  }>(),
  
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Company Documents - Uploaded verification documents
export const companyDocuments = pgTable("company_documents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id),
  // 'cr_certificate' | 'vat_certificate' | 'gosi_certificate' | 'national_address_certificate' | 'other'
  // ('national_id_card' was removed along with National-ID collection — no
  // upload slot ever offered it after that, and neither admin label map had an
  // entry for it, so any surviving row rendered unlabelled. Migration
  // 0006_drop_national_id.sql deletes those rows.)
  documentType: text("document_type").notNull(),
  fileUrl: text("file_url").notNull(),            // /objects/uploads/{uuid} path
  originalName: text("original_name"),            // display file name
  label: text("label"),                           // custom label for 'other' type
  uploadedBy: varchar("uploaded_by").notNull().references(() => users.id),
  uploadedAt: timestamp("uploaded_at").defaultNow().notNull(),
});

export const insertCompanyDocumentSchema = createInsertSchema(companyDocuments);
export type CompanyDocument = typeof companyDocuments.$inferSelect;
export type InsertCompanyDocument = typeof companyDocuments.$inferInsert;

// User-Company Junction - Many-to-many with roles
export const userCompanies = pgTable("user_companies", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  companyId: varchar("company_id").notNull().references(() => companies.id),
  
  // Role within company
  roleInCompany: text("role_in_company").notNull(), // 'owner', 'admin', 'member', 'viewer'
  
  // Metadata
  invitedBy: varchar("invited_by").references(() => users.id),
  joinedAt: timestamp("joined_at").defaultNow().notNull(),
  
  // Soft Delete
  deletedAt: timestamp("deleted_at"),
}, (t) => ({
  // Every company-scoped request now re-reads this row to confirm the caller is
  // still a member (server/routes.ts requireCompanyContext). Without this index
  // that lookup is a sequential scan of the whole table on every request.
  byUserCompany: index("user_companies_user_company_idx").on(t.userId, t.companyId),
}));

// ============================================================================
// DOMAIN TABLES - Business Operations
// ============================================================================

// Tenders - RFX/procurement requests
export const tenders = pgTable("tenders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").references(() => companies.id),
  createdBy: varchar("created_by").references(() => users.id),
  
  // Legacy columns (preserved from old role-based schema)
  requesterId: varchar("requester_id"),
  
  // Tender Details
  title: text("title").notNull(),
  description: text("description").notNull(),
  category: text("category"), // IT Services, Logistics, Construction, Consulting, Manufacturing, Other
  deadline: text("deadline").notNull(),
  
  // Skills & Scope
  skills: text("skills").array(), // Required skills for the project
  scope: text("scope"), // 'large', 'medium', 'small'
  
  // Budget Fields
  budget: text("budget"), // Budget amount in SAR
  budgetRange: text("budget_range"), // Legacy field for backwards compatibility
  budgetMin: integer("budget_min"), // Optional minimum
  budgetMax: integer("budget_max"), // Optional maximum
  currency: text("currency").default("SAR"),
  projectSize: text("project_size"), // 'small' (<50K SAR), 'medium' (50-250K SAR), 'large' (250K+ SAR)
  showPriceToVendors: boolean("show_price_to_vendors").default(true), // Whether to show exact price to vendors
  pricingModel: text("pricing_model"), // 'fixed' or 'milestone' (legacy)
  milestones: jsonb("milestones"), // Array of {name, amount} for milestone-based pricing (legacy)
  
  duration: text("duration"),
  projectTimeline: text("project_timeline"),
  startDate: text("start_date"),
  endDate: text("end_date"),
  status: text("status").notNull().default("draft"), // 'draft', 'published', 'closed', 'cancelled'

  // Submission Process
  submissionType: text("submission_type"), // 'quote_only', 'tech_fin_proposal', 'video_only', 'tech_fin_with_video'
  videoRequired: boolean("video_required"), // For 'tech_fin_with_video' type, whether video is mandatory

  // Inquiry Mechanism / Q&A
  inquiryType: text("inquiry_type"), // 'inside_bid', 'email_whatsapp'
  whatsappContact: text("whatsapp_contact"), // WhatsApp number/link if inquiryType is 'email_whatsapp'
  emailContact: text("email_contact"), // Email address if inquiryType is 'email_whatsapp'

  // Evaluation Criteria (Optional)
  evaluationCriteria: jsonb("evaluation_criteria"), // Evaluation criteria - array of IDs or structured object {requirements, weights, customCriteria}

  // Project Scope Details
  objective: text("objective"), // Project objective from wizard
  deliverables: jsonb("deliverables").$type<{
    id: string;
    name: string;
    description: string;
    unit: string;
    quantity: number;
  }[]>(), // Bill of Quantities - key deliverables with structured data

  // Vendor Requirements (qualification checklist set by requester)
  vendorRequirements: jsonb("vendor_requirements").$type<{
    id: string;
    text: string;
    type: 'mandatory' | 'preferred';
  }[]>(),

  // Advanced Options
  voiceNoteUrl: text("voice_note_url"), // Recorded voice note about the project
  videoUrl: text("video_url"), // Video link about the project
  
  // Tender Attachments (supporting documents uploaded by requester)
  attachments: jsonb("attachments").$type<{
    id: string;
    name: string;
    url: string;
    size: number;
    type: string;
  }[]>(),

  // Form Builder Cards (preserves custom fields for display)
  formCards: jsonb("form_cards"),

  // Structured RFQ pricing (migration 0018). request_type is business behaviour:
  // 'rfq' means the item list is the commercial basis (always itemized).
  requestType: varchar("request_type", { length: 8 }).notNull().default("rfp"),
  itemizedPricing: boolean("itemized_pricing").notNull().default(false),
  showReferencePrices: boolean("show_reference_prices").notNull().default(false),
  itemColumns: jsonb("item_columns").$type<{ id: string; label: string; type: "text" | "number" | "date"; position: number }[] | null>(),
  itemsRevision: integer("items_revision").notNull().default(1),

  // RFP Language — the language the RFP was created in ('en' or 'ar')
  language: text("language").default("en"),
  // Whether vendors can translate the published RFP to the other language
  allowTranslation: boolean("allow_translation").default(false),
  // Pre-translated content keyed by language: { en: { title, description, ... }, ar: { ... } }
  translatedContent: jsonb("translated_content").$type<Record<string, Record<string, string>>>(),

  // Cached RFP requirements extracted by AI — English and Arabic versions
  rfpRequirements: jsonb("rfp_requirements").$type<string[]>(),
  rfpRequirementsAr: jsonb("rfp_requirements_ar").$type<string[]>(),

  // Audience Targeting — which account types can respond to this RFP
  // Values: 'company' | 'team' | 'individual' (multi-select)
  targetAudienceTypes: text("target_audience_types").array().default(sql`'{company}'::text[]`),

  // Invitation & Access
  invitationToken: varchar("invitation_token").notNull().unique(),
  
  // Policy Gates
  allowConditionalSubmission: boolean("allow_conditional_submission").default(false).notNull(), // Allow unverified companies to submit

  // Marketplace Fields
  isMarketplace: boolean("is_marketplace").default(false).notNull(),
  marketplaceStatus: text("marketplace_status"), // 'pending', 'approved', 'rejected'
  marketplaceApprovedBy: varchar("marketplace_approved_by").references(() => users.id),
  marketplaceApprovedAt: timestamp("marketplace_approved_at"),
  marketplaceRejectionReason: text("marketplace_rejection_reason"),
  referenceNumber: text("reference_number"), // Unique reference for marketplace tenders
  documentFee: integer("document_fee"), // Fee in SAR, null means free
  tenderType: text("tender_type"), // 'open_tender', 'direct_purchase', 'framework_agreement'
  inquiryDeadline: text("inquiry_deadline"), // Last date for clarification questions

  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Offers - Proposals submitted to tenders
export const offers = pgTable("offers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  companyId: varchar("company_id").notNull().references(() => companies.id), // Company submitting offer
  createdBy: varchar("created_by").notNull().references(() => users.id), // User who submitted it
  
  // Proposal Files
  technicalFileUrl: text("technical_file_url"),
  financialFileUrl: text("financial_file_url"),
  combinedFileUrl: text("combined_file_url"),
  notes: text("notes"),

  // Submission Type-specific Fields
  quotePrice: integer("quote_price"), // For quote_only submissions - price in SAR
  videoUrl: text("video_url"), // For video_only and tech_fin_with_video submissions

  // Status Gates
  conditionalSubmission: boolean("conditional_submission").default(false).notNull(), // Was company unverified at submission?
  
  // Resubmission
  resubmissionAllowed: boolean("resubmission_allowed").default(false).notNull(),

  // Proposal Status
  // Enforced by offers_status_check (migrations/0010). 'shortlisted' was a real,
  // shipped status that this comment had never mentioned — that gap is Q-049.
  status: text("status").notNull().default("pending"), // 'pending', 'shortlisted', 'accepted', 'rejected', 'superseded'
  decidedBy: varchar("decided_by").references(() => users.id),
  decidedAt: timestamp("decided_at"),
  
  submittedAt: timestamp("submitted_at").defaultNow().notNull(),

  // Itemized offers (migration 0018). quote_price stays NULL for them; the
  // stored totals and snapshot are what the requester sees.
  itemsRevision: integer("items_revision"),
  vatApplied: boolean("vat_applied"),
  vatRateBp: integer("vat_rate_bp"),
  taxPolicy: varchar("tax_policy", { length: 32 }),
  pricingSubtotal: numeric("pricing_subtotal", { precision: 15, scale: 2 }),
  pricingVat: numeric("pricing_vat", { precision: 15, scale: 2 }),
  pricingTotal: numeric("pricing_total", { precision: 15, scale: 2 }),
  pricingSnapshot: jsonb("pricing_snapshot"),
  pricingSnapshotSha256: varchar("pricing_snapshot_sha256", { length: 64 }),
  submissionKey: varchar("submission_key", { length: 64 }),
  submissionRequestSha256: varchar("submission_request_sha256", { length: 64 }),
}, (table) => ({
  // One non-superseded offer per user per tender, regardless of which workspace they used
  offersTenderUserUniq: uniqueIndex("offers_tender_user_uniq")
    .on(table.tenderId, table.createdBy)
    .where(sql`status != 'superseded'`),
}));

// Bill of quantities (migration 0018). Authoritative for itemized requests;
// tenders.deliverables is only a derived mirror. Immutable once published.
export const tenderItems = pgTable("tender_items", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull().default(1),
  position: integer("position").notNull(),
  name: varchar("name", { length: 300 }).notNull(),
  description: varchar("description", { length: 2000 }),
  unit: varchar("unit", { length: 40 }).notNull(),
  quantity: numeric("quantity", { precision: 14, scale: 4 }).notNull(),
  referenceUnitPrice: numeric("reference_unit_price", { precision: 12, scale: 2 }),
  imageUrl: text("image_url"),
  customValues: jsonb("custom_values").$type<Record<string, string> | null>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type TenderItem = typeof tenderItems.$inferSelect;

// One shared pricing draft per (tender, vendor company); optimistic `version`.
export const offerPricingDrafts = pgTable("offer_pricing_drafts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id, { onDelete: "cascade" }),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  itemsRevision: integer("items_revision").notNull(),
  payload: jsonb("payload").notNull(),
  version: integer("version").notNull().default(1),
  updatedBy: varchar("updated_by").notNull().references(() => users.id),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  tenderCompany: uniqueIndex("offer_pricing_drafts_tender_id_company_id_key").on(t.tenderId, t.companyId),
}));
export type OfferPricingDraft = typeof offerPricingDrafts.$inferSelect;

export const offerItemResponses = pgTable("offer_item_responses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  offerId: varchar("offer_id").notNull().references(() => offers.id, { onDelete: "cascade" }),
  tenderItemId: varchar("tender_item_id").notNull().references(() => tenderItems.id),
  state: varchar("state", { length: 16 }).notNull(),
  unitPrice: numeric("unit_price", { precision: 12, scale: 2 }),
  lineTotal: numeric("line_total", { precision: 15, scale: 2 }),
});

export const offerItemAlternatives = pgTable("offer_item_alternatives", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  responseId: varchar("response_id").notNull().references(() => offerItemResponses.id, { onDelete: "cascade" }).unique(),
  role: varchar("role", { length: 16 }).notNull(),
  name: varchar("name", { length: 300 }).notNull(),
  description: varchar("description", { length: 2000 }),
  unit: varchar("unit", { length: 40 }).notNull(),
  quantity: numeric("quantity", { precision: 14, scale: 4 }).notNull(),
  unitPrice: numeric("unit_price", { precision: 12, scale: 2 }).notNull(),
  lineTotal: numeric("line_total", { precision: 15, scale: 2 }).notNull(),
  imageUrl: text("image_url"),
  reason: varchar("reason", { length: 2000 }).notNull(),
});

// Offer Views - Track which users have viewed each notification/offer
export const offerViews = pgTable("offer_views", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  offerId: varchar("offer_id").notNull().references(() => offers.id),
  viewerId: varchar("viewer_id").notNull().references(() => users.id), // User who viewed the notification
  viewedAt: timestamp("viewed_at").defaultNow().notNull(),
});

// Proposal Analyses - AI-powered scoring and comparison of vendor proposals
export const proposalAnalyses = pgTable("proposal_analyses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  offerId: varchar("offer_id").notNull().references(() => offers.id),

  scores: jsonb("scores").$type<Record<string, { score: number; justification: string }>>(),
  overallScore: integer("overall_score"), // 0-100 weighted
  extractedData: jsonb("extracted_data").$type<{
    timeline?: string;
    pricing?: { amount?: number; breakdown?: string };
    keyStrengths?: string[];
    weaknesses?: string[];
    approach?: string;
  }>(),

  recommendation: text("recommendation"),
  modelUsed: text("model_used"),
  status: text("status").notNull().default("pending"), // 'pending', 'completed', 'failed', 'skipped'
  errorMessage: text("error_message"),

  // New factual extraction fields
  executiveSummary: text("executive_summary"),
  tableOfContents: jsonb("table_of_contents").$type<{ section: string; pageRange: string }[]>(),
  criteriaMapping: jsonb("criteria_mapping").$type<Record<string, string>>(),
  deliverables: jsonb("deliverables").$type<string[]>(),
  financial: jsonb("financial").$type<{ total?: number; breakdown?: { item: string; amount: number }[]; paymentTerms?: string; vat?: number }>(),

  analyzedAt: timestamp("analyzed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Tender Savings - Track vendor selection and cost savings
export const tenderSavings = pgTable("tender_savings", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  selectedOfferId: varchar("selected_offer_id").notNull().references(() => offers.id),
  selectedCompanyId: varchar("selected_company_id").notNull().references(() => companies.id),
  selectedPrice: integer("selected_price").notNull(),
  highestPrice: integer("highest_price").notNull(),
  lowestPrice: integer("lowest_price").notNull(),
  savingsAmount: integer("savings_amount").notNull(),
  savingsPercentage: integer("savings_percentage").notNull(),
  selectedBy: varchar("selected_by").notNull().references(() => users.id),
  selectedAt: timestamp("selected_at").defaultNow().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Purchase Orders - Official PO documents for marketplace tenders
export const purchaseOrders = pgTable("purchase_orders", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  uploadedBy: varchar("uploaded_by").notNull().references(() => users.id),
  fileUrl: text("file_url").notNull(),
  originalName: text("original_name"),
  status: text("status").notNull().default("pending"), // 'pending', 'verified', 'rejected'
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Invitations - Tender invitations to specific vendors
export const invitations = pgTable("invitations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  companyId: varchar("company_id").references(() => companies.id), // Invited company (nullable for email invitations)
  vendorEmail: text("vendor_email"), // For inviting unregistered companies
  vendorName: text("vendor_name"),
  invitationToken: varchar("invitation_token").unique(),
  status: text("status").notNull().default("pending"), // 'pending', 'accepted', 'declined'
  
  invitedAt: timestamp("invited_at").defaultNow().notNull(),
});

// Vendors Base - Private catalog of approved vendors per requester company
export const vendorsBase = pgTable("vendors_base", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  requesterCompanyId: varchar("requester_company_id").references(() => companies.id),
  vendorCompanyId: varchar("vendor_company_id").references(() => companies.id),
  joinMethod: text("join_method").notNull(),
  
  addedBy: varchar("added_by").references(() => users.id),
  addedAt: timestamp("added_at").defaultNow().notNull(),

  // Legacy columns (preserved from old role-based schema)
  requesterId: varchar("requester_id"),
  vendorId: varchar("vendor_id"),
});

// Join Requests - Vendor applications to join requester's vendor base
export const joinRequests = pgTable("join_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  requesterCompanyId: varchar("requester_company_id").references(() => companies.id),
  vendorCompanyId: varchar("vendor_company_id").references(() => companies.id),
  createdBy: varchar("created_by").references(() => users.id),
  
  // Status
  status: text("status").notNull().default("pending"),
  rejectionReason: text("rejection_reason"),
  
  decidedBy: varchar("decided_by").references(() => users.id),
  decidedAt: timestamp("decided_at"),
  
  // Legacy columns (preserved from old role-based schema)
  requesterId: varchar("requester_id"),
  
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Membership Requests — a USER asks to join an existing company workspace
// (distinct from `joinRequests` above, which is buyer ↔ vendor base.)
export const membershipRequests = pgTable("membership_requests", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id),
  requesterUserId: varchar("requester_user_id").notNull().references(() => users.id),

  status: text("status").notNull().default("pending"), // 'pending' | 'approved' | 'rejected'
  message: text("message"), // optional message from requester
  decisionReason: text("decision_reason"), // optional reason when rejecting. Column name kept: the table is
  // empty and renaming it buys nothing users can see.

  decidedBy: varchar("decided_by").references(() => users.id),
  decidedAt: timestamp("decided_at"),

  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => ({
  byCompanyStatus: index("membership_requests_company_status_idx").on(table.companyId, table.status),
  byRequester: index("membership_requests_requester_idx").on(table.requesterUserId),
}));

// Trusted Browsers - Remember device for OTP skip
export const trustedBrowsers = pgTable("trusted_browsers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  token: varchar("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Team Invitations - Inviting users to join a company
export const teamInvitations = pgTable("team_invitations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id),
  email: text("email").notNull(),
  role: text("role").notNull(), // see ASSIGNABLE_ROLES in server/routes.ts: 'admin', 'business_developer', 'member', 'viewer'
  token: varchar("token").notNull().unique(),
  invitedBy: varchar("invited_by").notNull().references(() => users.id),
  status: text("status").notNull().default("pending"), // 'pending', 'accepted', 'expired'
  expiresAt: timestamp("expires_at").notNull(),
  acceptedAt: timestamp("accepted_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Invitation Links - Direct vendor invites (instant add to base)
export const invitationLinks = pgTable("invitation_links", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  requesterCompanyId: varchar("requester_company_id").notNull().references(() => companies.id),
  tenderId: varchar("tender_id").references(() => tenders.id),
  vendorEmail: text("vendor_email").notNull(),
  token: varchar("token").notNull().unique(),
  status: text("status").notNull().default("pending"), // 'pending', 'accepted', 'expired'
  
  createdAt: timestamp("created_at").defaultNow().notNull(),
  acceptedAt: timestamp("accepted_at"),
});

// Awards - Tender awards and status
export const awards = pgTable("awards", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  companyId: varchar("company_id").notNull().references(() => companies.id), // Winning company
  offerId: varchar("offer_id").notNull().references(() => offers.id),
  
  status: text("status").notNull().default("pending"), // 'pending', 'blocked', 'awarded'
  blockReason: text("block_reason"), // e.g., 'company_not_verified'
  
  awardedBy: varchar("awarded_by").references(() => users.id),
  awardedAt: timestamp("awarded_at"),
  
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Negotiation Actions - Communication between requester and vendors during negotiation phase
export const negotiationActions = pgTable("negotiation_actions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  offerId: varchar("offer_id").notNull().references(() => offers.id),
  companyId: varchar("company_id").notNull().references(() => companies.id),
  actionType: text("action_type").notNull(),
  // 'resubmission_request' | 'discount_request' | 'award' | 'rejection' | 'free_message'
  message: text("message").notNull(),
  comment: text("comment"),
  metadata: jsonb("metadata").$type<{
    discountPercentage?: number;
    resubmissionOptions?: { allowResubmission: boolean; requestQualificationFiles: boolean };
    rejectionMessage?: string;
  }>(),
  status: text("status").notNull().default("sent"), // 'sent' | 'acknowledged' | 'completed'
  createdBy: varchar("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ============================================================================
// ANALYTICS & OBSERVABILITY
// ============================================================================

// Product Events - Append-only event log for analytics
export const productEvents = pgTable("product_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  eventType: text("event_type").notNull(), // e.g., 'company_created', 'company_verified', 'proposal_submitted'
  
  // Context
  companyId: varchar("company_id").references(() => companies.id),
  userId: varchar("user_id").references(() => users.id),
  
  // Event Data
  metadata: jsonb("metadata").$type<Record<string, any>>(),
  
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Tour Progress - tracks which guided tours a user has completed/dismissed
export const tourProgress = pgTable("tour_progress", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }),
  tourId: text("tour_id").notNull(), // e.g. 'dashboard', 'tender-create', 'ai-copilot'
  dismissedAt: timestamp("dismissed_at").defaultNow().notNull(),
}, (t) => ({
  uniq: uniqueIndex("tour_progress_user_tour_uniq").on(t.userId, t.tourId),
}));

export type TourProgressRecord = typeof tourProgress.$inferSelect;

// Tender Templates - User-saved form structures
export const tenderTemplates = pgTable("tender_templates", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  companyId: varchar("company_id").notNull().references(() => companies.id),

  // Template Info
  name: text("name").notNull(),
  description: text("description"),

  // Form Structure - Array of card configurations (with optional pre-filled values)
  cards: jsonb("cards").$type<{
    id: string;
    type: string;
    label: string;
    isRequired: boolean;
    placeholder?: string;
    options?: string[];
    value?: any; // Pre-filled value from when template was saved
  }[]>().notNull(),

  // A saved template can carry RFQ behaviour (migration 0018).
  requestType: varchar("request_type", { length: 8 }).notNull().default("rfp"),
  itemizedPricing: boolean("itemized_pricing").notNull().default(false),

  // Visibility
  isPublic: boolean("is_public").default(false).notNull(),

  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Audit Log - Admin actions tracking
export const auditLog = pgTable("audit_log", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  adminId: varchar("admin_id").notNull().references(() => users.id),
  
  // Action Details
  action: text("action").notNull(), // e.g., 'company_verified', 'join_request_approved'
  targetType: text("target_type").notNull(), // e.g., 'company', 'join_request'
  targetId: varchar("target_id").notNull(),
  
  // State Tracking
  beforeState: text("before_state"), // JSON snapshot
  afterState: text("after_state"), // JSON snapshot
  notes: text("notes"),
  
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Member Activity Log - Per-member feed of actions inside a company
export const memberActivityLog = pgTable("member_activity_log", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  actorUserId: varchar("actor_user_id").notNull().references(() => users.id),
  action: varchar("action", { length: 64 }).notNull(),
  targetType: varchar("target_type", { length: 32 }),
  targetId: varchar("target_id", { length: 128 }),
  summary: text("summary"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byCompanyActor: index("mal_company_actor_idx").on(t.companyId, t.actorUserId, t.createdAt),
}));

export type MemberActivityLog = typeof memberActivityLog.$inferSelect;
export type InsertMemberActivityLog = typeof memberActivityLog.$inferInsert;

// API Keys - Per-tenant programmatic auth for external integrations
// (webhook adapter, MCP server, direct API access). Keys are prefix-indexed
// for O(1) lookup; the full key is bcrypt-hashed and only returned once on
// creation.
export const apiKeys = pgTable("api_keys", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  // First ~12 chars of the raw key (e.g. 'bidc_live_ab'), indexed for lookup.
  prefix: varchar("prefix", { length: 24 }).notNull(),
  hashedKey: text("hashed_key").notNull(),
  scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  createdBy: varchar("created_by").notNull().references(() => users.id),
  lastUsedAt: timestamp("last_used_at"),
  revokedAt: timestamp("revoked_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byPrefix: index("api_keys_prefix_idx").on(t.prefix),
  byCompany: index("api_keys_company_idx").on(t.companyId),
}));

export type ApiKey = typeof apiKeys.$inferSelect;
export type InsertApiKey = typeof apiKeys.$inferInsert;

// Integrations - One row per external channel (webhook, MCP, Slack-later) per
// company. Holds NON-secret config only (persona, default language, etc.).
// Tenant secrets (Slack bot tokens, webhook signing secrets) live in env vars
// keyed by companyId — see server/lib/tenant-env.ts.
export const integrations = pgTable("integrations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  channel: varchar("channel", { length: 32 }).notNull(), // 'webhook' | 'mcp' | 'slack' (reserved)
  name: text("name").notNull(),
  config: jsonb("config").$type<{
    persona?: string;
    defaultLanguage?: "en" | "ar";
    defaultCategory?: string;
    autoLaunch?: boolean;
    [k: string]: unknown;
  }>().notNull().default(sql`'{}'::jsonb`),
  // External-system identifier (e.g. Slack workspace id) used to route inbound
  // webhooks. Nullable for channels that don't need it.
  externalIdentifier: text("external_identifier"),
  enabled: boolean("enabled").default(true).notNull(),
  createdBy: varchar("created_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  byCompany: index("integrations_company_idx").on(t.companyId),
  byChannelExt: uniqueIndex("integrations_channel_external_uniq").on(t.channel, t.externalIdentifier),
}));

export type Integration = typeof integrations.$inferSelect;
export type InsertIntegration = typeof integrations.$inferInsert;

// Integration Logs - One row per external message/launch/error so customer
// admins (and platform admins) can debug design-partner setups without DB
// access. 30-day retention is expected but not enforced here; a cron task
// trims old rows separately.
export const integrationLogs = pgTable("integration_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  integrationId: varchar("integration_id").references(() => integrations.id, { onDelete: "set null" }),
  apiKeyId: varchar("api_key_id").references(() => apiKeys.id, { onDelete: "set null" }),
  sessionId: varchar("session_id").references(() => aiChatSessions.id, { onDelete: "set null" }),
  action: varchar("action", { length: 32 }).notNull(), // 'message' | 'launch' | 'error'
  status: varchar("status", { length: 32 }).notNull(), // 'ok' | '4xx' | '5xx' | 'rate_limited' | 'idempotent_replay'
  errorCode: varchar("error_code", { length: 64 }),
  requestBytes: integer("request_bytes"),
  responseBytes: integer("response_bytes"),
  latencyMs: integer("latency_ms"),
  requestPreview: text("request_preview"),
  responsePreview: text("response_preview"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byCompany: index("integration_logs_company_idx").on(t.companyId, t.createdAt),
  byIntegration: index("integration_logs_integration_idx").on(t.integrationId, t.createdAt),
}));

export type IntegrationLog = typeof integrationLogs.$inferSelect;
export type InsertIntegrationLog = typeof integrationLogs.$inferInsert;

// Notification Preferences — one row per (user, company, category, channel).
// Missing rows default to enabled=true so existing users are never silently
// muted. Each row controls only that user's own incoming notifications;
// there is no path to mute another user.
export const notificationPreferences = pgTable("notification_preferences", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  // 'new_proposal' | 'proposal_decision' | 'award_outcome' | 'negotiation_activity'
  // | 'tender_lifecycle' | 'qa_activity' | 'company_admin'
  category: varchar("category", { length: 32 }).notNull(),
  // 'email' | 'in_app' | 'sms'
  channel: varchar("channel", { length: 16 }).notNull(),
  enabled: boolean("enabled").notNull().default(true),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  uniq: uniqueIndex("notif_prefs_unique").on(t.userId, t.companyId, t.category, t.channel),
  byUserCompany: index("notif_prefs_user_company_idx").on(t.userId, t.companyId),
}));

export type NotificationPreference = typeof notificationPreferences.$inferSelect;
export type InsertNotificationPreference = typeof notificationPreferences.$inferInsert;

// Tender Q&A - Anonymous questions from vendors, answered by requester
export const tenderQuestions = pgTable("tender_questions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tenderId: varchar("tender_id").notNull().references(() => tenders.id),
  askedByUserId: varchar("asked_by_user_id").notNull().references(() => users.id),
  askedByCompanyId: varchar("asked_by_company_id").references(() => companies.id),
  question: text("question").notNull(),
  answer: text("answer"),
  answeredAt: timestamp("answered_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Error Logs
export const errorLogs = pgTable("error_logs", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  companyId: varchar("company_id").references(() => companies.id),
  source: varchar("source", { length: 20 }).notNull(),
  method: varchar("method", { length: 10 }),
  path: text("path"),
  statusCode: integer("status_code"),
  errorMessage: text("error_message").notNull(),
  stack: text("stack"),
  userAgent: text("user_agent"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type ErrorLog = typeof errorLogs.$inferSelect;
export type InsertErrorLog = typeof errorLogs.$inferInsert;

// Admin Notifications — internal feed for platform admins. One row per event
// that needs (or may need) admin attention. Read state is shared across the
// admin team (whoever clears it clears it for everyone).
export const adminNotifications = pgTable("admin_notifications", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  // 'marketplace_submission' | 'company_verification' | 'freelancer_verification' | 'join_request' | 'blocked_award'
  type: varchar("type", { length: 40 }).notNull(),
  title: text("title").notNull(),
  body: text("body"),
  severity: varchar("severity", { length: 16 }).notNull().default("info"), // 'info' | 'warning' | 'critical'
  link: text("link"), // admin URL to act on the item
  relatedId: varchar("related_id"), // tender / company / join-request id
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  isRead: boolean("is_read").default(false).notNull(),
  readAt: timestamp("read_at"),
  readBy: varchar("read_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  createdIdx: index("admin_notif_created_idx").on(t.createdAt),
  unreadIdx: index("admin_notif_unread_idx").on(t.isRead),
}));

export type AdminNotification = typeof adminNotifications.$inferSelect;
export type InsertAdminNotification = typeof adminNotifications.$inferInsert;

// ============================================================================
// LEGACY TABLES - Preserved from old role-based schema (production data)
// ============================================================================

export const requesterProfiles = pgTable("requester_profiles", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id"),
  companyName: text("company_name"),
  industry: text("industry"),
  description: text("description"),
  logoUrl: text("logo_url"),
  website: text("website"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const analyticsEvents = pgTable("analytics_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  eventType: text("event_type"),
  userId: varchar("user_id"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const vendorQualifications = pgTable("vendor_qualifications", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  vendorId: varchar("vendor_id"),
  qualificationType: text("qualification_type"),
  status: text("status"),
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const adminSetupToken = pgTable("admin_setup_token", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  token: text("token"),
  used: boolean("used").default(false),
  createdAt: timestamp("created_at").defaultNow(),
});

// ============================================================================
// AI COPILOT CHAT HISTORY
// ============================================================================

export const aiChatSessions = pgTable("ai_chat_sessions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id),
  companyId: varchar("company_id").references(() => companies.id),
  title: text("title").notNull(),
  tenderId: varchar("tender_id").references(() => tenders.id),
  tenderData: jsonb("tender_data"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const aiChatMessages = pgTable("ai_chat_messages", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sessionId: varchar("session_id").notNull().references(() => aiChatSessions.id, { onDelete: 'cascade' }),
  role: text("role").notNull(),
  content: text("content").notNull(),
  suggestions: jsonb("suggestions").$type<string[]>(),
  tenderData: jsonb("tender_data"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export type AiChatSession = typeof aiChatSessions.$inferSelect;
export type InsertAiChatSession = typeof aiChatSessions.$inferInsert;
export type AiChatMessage = typeof aiChatMessages.$inferSelect;
export type InsertAiChatMessage = typeof aiChatMessages.$inferInsert;

// ============================================================================
// INFLUENCER / MARKETING CAMPAIGNS
// ============================================================================
//
// Three tables, one job: tell us which influencer actually brought us users.
//
//   marketing_campaigns  the definition — one row per influencer per push.
//                        Owns the short code (/r/<code>) and the UTM values,
//                        so the link an influencer posts is generated from
//                        the row rather than typed by hand into a doc.
//   campaign_visits      every click, whether it arrived through the short
//                        link or as a raw UTM URL. campaign_id is nullable on
//                        purpose: traffic carrying UTMs we don't recognise is
//                        still worth counting, and shows up as "unmatched".
//   campaign_attributions  first touch, frozen at signup. One row per user.
//
// Deliberately NOT stored here: the activation milestones (company created,
// company verified, first tender). Those are derived at read time by joining
// user_companies / companies / tenders, so they can never drift out of sync
// with the tables that own them, and no write path anywhere else has to
// remember this feature exists.

export const INFLUENCER_PLATFORMS = [
  'instagram', 'tiktok', 'x', 'snapchat', 'youtube', 'linkedin',
  'whatsapp', 'telegram', 'podcast', 'newsletter', 'other',
] as const;
export type InfluencerPlatform = typeof INFLUENCER_PLATFORMS[number];

export const CAMPAIGN_STATUSES = ['active', 'paused', 'ended'] as const;
export type CampaignStatus = typeof CAMPAIGN_STATUSES[number];

export const marketingCampaigns = pgTable("marketing_campaigns", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  // The short code an influencer shares: https://bidapp.sa/r/<code>
  code: varchar("code", { length: 64 }).notNull().unique(),

  name: text("name").notNull(),              // internal label, e.g. "Sara — IG launch"
  influencerName: text("influencer_name"),
  influencerHandle: text("influencer_handle"), // stored without the leading @

  platform: varchar("platform", { length: 24 }).notNull(),

  // The UTM values the short link redirects with. Kept as real columns rather
  // than derived from platform/name so an existing campaign's reporting label
  // never silently changes when someone renames the campaign.
  utmSource: text("utm_source").notNull(),
  utmMedium: text("utm_medium").notNull().default("influencer"),
  utmCampaign: text("utm_campaign").notNull(),
  utmContent: text("utm_content"),
  utmTerm: text("utm_term"),

  // Where the link lands. Path only ("/", "/signup", "/marketplace") — the
  // origin comes from the request, so the same row works on every deploy.
  landingPath: text("landing_path").notNull().default("/"),

  // What we're paying, for cost-per-signup. Whole currency units, no decimals.
  feeAmount: integer("fee_amount"),
  currency: varchar("currency", { length: 8 }).default("SAR"),

  notes: text("notes"),
  status: varchar("status", { length: 16 }).notNull().default("active"),
  startsAt: timestamp("starts_at"),
  endsAt: timestamp("ends_at"),

  createdBy: varchar("created_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  // Raw-UTM landings (someone copied the expanded link) are matched back to a
  // campaign on these two columns, so the lookup needs to be indexed.
  utmLookupIdx: index("marketing_campaigns_utm_idx").on(t.utmCampaign, t.utmContent),
  statusIdx: index("marketing_campaigns_status_idx").on(t.status),
}));

export const campaignVisits = pgTable("campaign_visits", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").references(() => marketingCampaigns.id, { onDelete: 'cascade' }),

  // Anonymous, client-generated, stored in the visitor's localStorage. This is
  // what links a click to a later signup; it is not a user id and never
  // identifies a person on its own.
  visitorId: varchar("visitor_id", { length: 64 }).notNull(),

  source: varchar("source", { length: 16 }).notNull(), // 'shortlink' | 'landing'

  utmSource: text("utm_source"),
  utmMedium: text("utm_medium"),
  utmCampaign: text("utm_campaign"),
  utmContent: text("utm_content"),
  utmTerm: text("utm_term"),

  landingPath: text("landing_path"),
  referrer: text("referrer"),
  userAgent: text("user_agent"),
  country: varchar("country", { length: 2 }),

  // Salted SHA-256, never the address itself — PDPL. Used only to spot one
  // person refreshing a link a hundred times.
  ipHash: varchar("ip_hash", { length: 64 }),

  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  campaignIdx: index("campaign_visits_campaign_idx").on(t.campaignId, t.createdAt),
  visitorIdx: index("campaign_visits_visitor_idx").on(t.visitorId),
}));

export const campaignAttributions = pgTable("campaign_attributions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  campaignId: varchar("campaign_id").notNull().references(() => marketingCampaigns.id, { onDelete: 'cascade' }),

  // One campaign per user, forever: first touch wins. The unique constraint is
  // the whole enforcement — a second influencer cannot claim the same signup.
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: 'cascade' }).unique(),

  visitorId: varchar("visitor_id", { length: 64 }),
  signupMethod: varchar("signup_method", { length: 16 }), // 'password' | 'clerk'

  // The UTMs exactly as the browser saw them at first touch, kept verbatim so
  // a mis-typed link can be diagnosed after the fact.
  utmSnapshot: jsonb("utm_snapshot").$type<Record<string, string>>(),

  firstTouchAt: timestamp("first_touch_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  campaignIdx: index("campaign_attributions_campaign_idx").on(t.campaignId),
}));

export type MarketingCampaign = typeof marketingCampaigns.$inferSelect;
export type InsertMarketingCampaign = typeof marketingCampaigns.$inferInsert;
export type CampaignVisit = typeof campaignVisits.$inferSelect;
export type CampaignAttribution = typeof campaignAttributions.$inferSelect;

// A campaign code lives in a URL an influencer pastes into a bio, so it is
// restricted to what survives that trip intact and stays readable.
export const campaignCodeSchema = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, "Use lowercase letters, numbers and hyphens");

const utmValueSchema = z
  .string()
  .trim()
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, "Use lowercase letters, numbers, dots, underscores and hyphens");

export const createCampaignSchema = z.object({
  name: z.string().trim().min(2).max(160),
  code: campaignCodeSchema.optional(), // derived from the name when omitted
  influencerName: z.string().trim().max(160).optional(),
  influencerHandle: z.string().trim().max(80).optional(),
  platform: z.enum(INFLUENCER_PLATFORMS),
  utmCampaign: utmValueSchema,
  utmContent: utmValueSchema.optional(),
  utmTerm: utmValueSchema.optional(),
  utmMedium: utmValueSchema.default("influencer"),
  utmSource: utmValueSchema.optional(), // defaults to the platform
  landingPath: z.string().trim().max(300).default("/"),
  feeAmount: z.number().int().min(0).max(100_000_000).nullable().optional(),
  currency: z.string().trim().length(3).default("SAR"),
  notes: z.string().trim().max(2000).optional(),
  startsAt: z.string().datetime().nullable().optional(),
  endsAt: z.string().datetime().nullable().optional(),
});

export const updateCampaignSchema = createCampaignSchema
  .partial()
  .omit({ code: true })
  .extend({ status: z.enum(CAMPAIGN_STATUSES).optional() });

// What the browser sends: first-touch attribution it captured on landing.
export const attributionPayloadSchema = z.object({
  visitorId: z.string().trim().min(8).max(64),
  code: z.string().trim().max(64).optional(),
  utmSource: z.string().trim().max(200).optional(),
  utmMedium: z.string().trim().max(200).optional(),
  utmCampaign: z.string().trim().max(200).optional(),
  utmContent: z.string().trim().max(200).optional(),
  utmTerm: z.string().trim().max(200).optional(),
  landingPath: z.string().trim().max(300).optional(),
  referrer: z.string().trim().max(500).optional(),
  firstTouchAt: z.string().datetime().optional(),
});

export type AttributionPayload = z.infer<typeof attributionPayloadSchema>;

// ============================================================================
// BILLING (StreamPay) — see migrations/0014_billing.sql and server/lib/billing.ts
// ============================================================================

// What the payer typed in the checkout step, saved as they type. Every field
// is optional: whatever is already known elsewhere in the app (user phone,
// company legal name, CR, VAT) is used instead and never asked for twice.
export const billingProfiles = pgTable("billing_profiles", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }).unique(),
  billingName: text("billing_name"),
  billingEmail: text("billing_email"),
  billingPhone: text("billing_phone"), // E.164, +9665XXXXXXXX
  vatNumber: text("vat_number"),
  crNumber: text("cr_number"),
  // Building + street. StreamPay needs it (with city) to bill a company as a
  // business, i.e. a tax invoice in the company's name.
  address: text("address"),
  city: text("city"),
  updatedByUserId: varchar("updated_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const CHECKOUT_STATUSES = ["draft", "redirected", "paid", "failed", "abandoned"] as const;
export type CheckoutStatus = typeof CHECKOUT_STATUSES[number];

// One row per checkout attempt. 'draft' while on Bid's details step,
// 'redirected' once sent to StreamPay, then paid / failed. The follow-up job
// turns a stale unfinished one into 'abandoned' when it emails about it.
export const billingCheckouts = pgTable("billing_checkouts", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  plan: varchar("plan", { length: 16 }).notNull(), // PaidPlan
  term: varchar("term", { length: 16 }).notNull(), // BillingTerm
  status: varchar("status", { length: 16 }).notNull().default("draft"),
  paymentLinkId: text("payment_link_id").unique(),
  failureReason: text("failure_reason"), // StreamPay's message, e.g. "INSUFFICIENT FUNDS"
  lastActivityAt: timestamp("last_activity_at").defaultNow().notNull(),
  followupSentAt: timestamp("followup_sent_at"),
  completedAt: timestamp("completed_at"),
  promoCode: varchar("promo_code", { length: 32 }), // e.g. "tested" — first month free, once per company
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  companyIdx: index("billing_checkouts_company_idx").on(t.companyId, t.createdAt),
}));

// Leads from the public /contact-sales form ("Get a personalized Bid Tour").
// Admins work them in Admin → Growth → Contact sales.
export const CONTACT_SALES_TEAM_SIZES = ["1-10", "11-50", "51-200", "200+"] as const;
export const CONTACT_SALES_STATUSES = ["new", "contacted", "closed"] as const;

export const contactSalesLeads = pgTable("contact_sales_leads", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  email: text("email").notNull(),
  teamSize: varchar("team_size", { length: 16 }),
  message: text("message"),
  language: varchar("language", { length: 4 }).notNull().default("en"),
  status: varchar("status", { length: 16 }).notNull().default("new"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type ContactSalesLead = typeof contactSalesLeads.$inferSelect;

// The company's plan as last read from StreamPay. Only syncCompanySubscription
// writes here; StreamPay is the source of truth.
export const companySubscriptions = pgTable("company_subscriptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }).unique(),
  plan: varchar("plan", { length: 16 }).notNull(),
  term: varchar("term", { length: 16 }).notNull(),
  // StreamPay's status, lower-cased: active | trialing | canceled | expired | frozen | inactive | trial_pending
  status: varchar("status", { length: 24 }).notNull(),
  streampaySubscriptionId: text("streampay_subscription_id").notNull(),
  currentPeriodEnd: timestamp("current_period_end"),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Administrative plan grants (migration 0019). A platform admin gives a company
// a paid plan without a payment; never a subscription, never an invoice. At most
// one active (revoked_at IS NULL) grant per company. See server/lib/plan-grants.ts.
export const companyPlanGrants = pgTable("company_plan_grants", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  plan: varchar("plan", { length: 16 }).notNull(),
  reason: text("reason").notNull(),
  startsAt: timestamp("starts_at").defaultNow().notNull(),
  endsAt: timestamp("ends_at"),
  grantedBy: varchar("granted_by").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  revokedAt: timestamp("revoked_at"),
  revokedBy: varchar("revoked_by").references(() => users.id),
  revokeReason: text("revoke_reason"),
});
export type CompanyPlanGrant = typeof companyPlanGrants.$inferSelect;

// ============================================================================
// VENDOR OFFERINGS (migrations 0020 + 0021; BID-OFFERING-CLASSIFICATION)
// ============================================================================
// Catalogue: main sector → specialized sector → offering group, plus listed
// items (offering details) inside groups. Stable IDs from the source sheet /
// shared/offering-catalogue/item-ids.json; filled by the generated, idempotent
// migrations/0021_offering_catalogue_seed.sql. Non-sensitive.
export const offeringCatalogueVersions = pgTable("offering_catalogue_versions", {
  version: varchar("version", { length: 64 }).primaryKey(),
  sourceUrl: text("source_url").notNull(),
  sourceRevisionId: text("source_revision_id").notNull(),
  sourceModifiedAt: timestamp("source_modified_at"),
  retrievedAt: timestamp("retrieved_at").notNull(),
  checksum: text("checksum").notNull(),
  importedAt: timestamp("imported_at").defaultNow().notNull(),
});

export const offeringSectors = pgTable("offering_sectors", {
  id: varchar("id", { length: 16 }).primaryKey(),
  labelSource: text("label_source").notNull(),
  labelEn: text("label_en").notNull(),
  labelAr: text("label_ar").notNull(),
  status: varchar("status", { length: 16 }).notNull(),
  introducedIn: varchar("introduced_in", { length: 64 }).notNull().references(() => offeringCatalogueVersions.version),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const offeringSpecializations = pgTable("offering_specializations", {
  id: varchar("id", { length: 24 }).primaryKey(),
  sectorId: varchar("sector_id", { length: 16 }).notNull().references(() => offeringSectors.id),
  labelSource: text("label_source").notNull(),
  labelEn: text("label_en").notNull(),
  labelAr: text("label_ar").notNull(),
  status: varchar("status", { length: 16 }).notNull(),
  introducedIn: varchar("introduced_in", { length: 64 }).notNull().references(() => offeringCatalogueVersions.version),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  bySector: index("offering_specializations_sector_idx").on(t.sectorId),
}));

export const offeringGroups = pgTable("offering_groups", {
  id: varchar("id", { length: 32 }).primaryKey(),
  specializationId: varchar("specialization_id", { length: 24 }).notNull().references(() => offeringSpecializations.id),
  offeringType: varchar("offering_type", { length: 24 }).notNull(),
  examplesSource: text("examples_source").notNull(),
  labelSource: text("label_source").notNull(),
  labelEn: text("label_en").notNull(),
  labelAr: text("label_ar").notNull(),
  status: varchar("status", { length: 16 }).notNull(),
  introducedIn: varchar("introduced_in", { length: 64 }).notNull().references(() => offeringCatalogueVersions.version),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  bySpecialization: index("offering_groups_specialization_idx").on(t.specializationId),
}));

export const offeringItems = pgTable("offering_items", {
  id: varchar("id", { length: 48 }).primaryKey(),
  groupId: varchar("group_id", { length: 32 }).notNull().references(() => offeringGroups.id),
  provenance: varchar("provenance", { length: 24 }).notNull(),
  labelSource: text("label_source").notNull(),
  labelEn: text("label_en").notNull(),
  labelAr: text("label_ar").notNull(),
  status: varchar("status", { length: 16 }).notNull(),
  introducedIn: varchar("introduced_in", { length: 64 }).notNull().references(() => offeringCatalogueVersions.version),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => ({
  byGroup: index("offering_items_group_idx").on(t.groupId),
  idInGroup: uniqueIndex("offering_items_id_group_key").on(t.id, t.groupId),
}));

// Vendor registration state of an organization — PRIVATE to its members. Kept
// out of `companies` on purpose: many responses spread whole company rows, and
// this must never reach another organization. Statuses:
//   legacy_unclassified  existed before classification; unknown, NOT "offers nothing"
//   requester_only       a company that only requests offers; claims no offerings
//   pending              vendor registration started, no effective offering yet
//   registered           at least one effective offering (server-enforced)
// `revision` increments on every successful offerings save (optimistic concurrency).
export const VENDOR_REGISTRATION_STATUSES = ["legacy_unclassified", "requester_only", "pending", "registered"] as const;
export type VendorRegistrationStatus = typeof VENDOR_REGISTRATION_STATUSES[number];

export const companyVendorRegistrations = pgTable("company_vendor_registrations", {
  companyId: varchar("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  status: varchar("status", { length: 24 }).notNull(),
  revision: integer("revision").notNull().default(0),
  catalogueVersion: varchar("catalogue_version", { length: 64 }).references(() => offeringCatalogueVersions.version),
  registeredAt: timestamp("registered_at"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  updatedBy: varchar("updated_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => ({
  byStatus: index("company_vendor_registrations_status_idx").on(t.status),
}));
export type CompanyVendorRegistration = typeof companyVendorRegistrations.$inferSelect;

// Explicit positive item selections — the source of truth for item offerings.
export const companyOfferingItems = pgTable("company_offering_items", {
  companyId: varchar("company_id").notNull().references(() => companyVendorRegistrations.companyId, { onDelete: "cascade" }),
  itemId: varchar("item_id", { length: 48 }).notNull(),
  groupId: varchar("group_id", { length: 32 }).notNull(),
  catalogueVersion: varchar("catalogue_version", { length: 64 }).notNull().references(() => offeringCatalogueVersions.version),
  selectedAt: timestamp("selected_at").defaultNow().notNull(),
  selectedBy: varchar("selected_by").references(() => users.id, { onDelete: "set null" }),
}, (t) => ({
  pk: primaryKey({ columns: [t.companyId, t.itemId] }),
  itemInGroup: foreignKey({ columns: [t.itemId, t.groupId], foreignColumns: [offeringItems.id, offeringItems.groupId] }),
  byItem: index("company_offering_items_item_idx").on(t.itemId, t.companyId),
  byGroup: index("company_offering_items_group_idx").on(t.groupId, t.companyId),
}));

// Group-level declarations, distinguishable from item selections. A
// declaration never implies the group's listed items.
export const companyOfferingGroups = pgTable("company_offering_groups", {
  companyId: varchar("company_id").notNull().references(() => companyVendorRegistrations.companyId, { onDelete: "cascade" }),
  groupId: varchar("group_id", { length: 32 }).notNull().references(() => offeringGroups.id),
  catalogueVersion: varchar("catalogue_version", { length: 64 }).notNull().references(() => offeringCatalogueVersions.version),
  declaredAt: timestamp("declared_at").defaultNow().notNull(),
  declaredBy: varchar("declared_by").references(() => users.id, { onDelete: "set null" }),
}, (t) => ({
  pk: primaryKey({ columns: [t.companyId, t.groupId] }),
  byGroup: index("company_offering_groups_group_idx").on(t.groupId, t.companyId),
}));

// Free trials (migration 0022). A promo code gives the company a paid plan for a
// while with no card and nothing at StreamPay; near the end Bid asks for payment.
// One per company, ever. See server/lib/trials.ts.
export const companyTrials = pgTable("company_trials", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  companyId: varchar("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }).unique(),
  plan: varchar("plan", { length: 16 }).notNull(),
  promoCode: varchar("promo_code", { length: 32 }).notNull(),
  startedBy: varchar("started_by").notNull().references(() => users.id),
  startsAt: timestamp("starts_at").defaultNow().notNull(),
  endsAt: timestamp("ends_at").notNull(),
  reminderSentAt: timestamp("reminder_sent_at"),
  endedSentAt: timestamp("ended_sent_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type CompanyTrial = typeof companyTrials.$inferSelect;

// Every verified StreamPay webhook. The unique index drops re-deliveries.
export const billingEvents = pgTable("billing_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  eventType: varchar("event_type", { length: 64 }).notNull(),
  entityType: varchar("entity_type", { length: 32 }),
  entityId: text("entity_id").notNull(),
  signatureTs: varchar("signature_ts", { length: 32 }).notNull(),
  companyId: varchar("company_id").references(() => companies.id, { onDelete: "set null" }),
  payload: jsonb("payload").notNull(),
  receivedAt: timestamp("received_at").defaultNow().notNull(),
}, (t) => ({
  dedupe: uniqueIndex("billing_events_dedupe_idx").on(t.eventType, t.entityId, t.signatureTs),
}));

export type BillingProfile = typeof billingProfiles.$inferSelect;
export type BillingCheckout = typeof billingCheckouts.$inferSelect;
export type CompanySubscription = typeof companySubscriptions.$inferSelect;
export type BillingEvent = typeof billingEvents.$inferSelect;

// ============================================================================
// RELATIONS
// ============================================================================

export const usersRelations = relations(users, ({ many }) => ({
  userCompanies: many(userCompanies),
  createdTenders: many(tenders),
  createdOffers: many(offers),
  productEvents: many(productEvents),
  auditActions: many(auditLog),
  tenderTemplates: many(tenderTemplates),
}));

export const companiesRelations = relations(companies, ({ one, many }) => ({
  profile: one(companyProfiles, {
    fields: [companies.id],
    references: [companyProfiles.companyId],
  }),
  userCompanies: many(userCompanies),
  tenders: many(tenders),
  offers: many(offers),
  vendorsInBase: many(vendorsBase, { relationName: 'requesterVendors' }),
  requestersBase: many(vendorsBase, { relationName: 'vendorRequesters' }),
  joinRequestsReceived: many(joinRequests, { relationName: 'requesterJoinRequests' }),
  joinRequestsSubmitted: many(joinRequests, { relationName: 'vendorJoinRequests' }),
  awards: many(awards),
  productEvents: many(productEvents),
  tenderTemplates: many(tenderTemplates),
}));

export const companyProfilesRelations = relations(companyProfiles, ({ one }) => ({
  company: one(companies, {
    fields: [companyProfiles.companyId],
    references: [companies.id],
  }),
}));

export const userCompaniesRelations = relations(userCompanies, ({ one }) => ({
  user: one(users, {
    fields: [userCompanies.userId],
    references: [users.id],
  }),
  company: one(companies, {
    fields: [userCompanies.companyId],
    references: [companies.id],
  }),
}));

export const tendersRelations = relations(tenders, ({ one, many }) => ({
  company: one(companies, {
    fields: [tenders.companyId],
    references: [companies.id],
  }),
  createdByUser: one(users, {
    fields: [tenders.createdBy],
    references: [users.id],
  }),
  offers: many(offers),
  invitations: many(invitations),
  awards: many(awards),
  negotiationActions: many(negotiationActions),
  purchaseOrders: many(purchaseOrders),
}));

export const purchaseOrdersRelations = relations(purchaseOrders, ({ one }) => ({
  tender: one(tenders, {
    fields: [purchaseOrders.tenderId],
    references: [tenders.id],
  }),
  uploadedByUser: one(users, {
    fields: [purchaseOrders.uploadedBy],
    references: [users.id],
  }),
}));

export const offersRelations = relations(offers, ({ one }) => ({
  tender: one(tenders, {
    fields: [offers.tenderId],
    references: [tenders.id],
  }),
  company: one(companies, {
    fields: [offers.companyId],
    references: [companies.id],
  }),
  createdByUser: one(users, {
    fields: [offers.createdBy],
    references: [users.id],
  }),
}));

export const invitationsRelations = relations(invitations, ({ one }) => ({
  tender: one(tenders, {
    fields: [invitations.tenderId],
    references: [tenders.id],
  }),
  company: one(companies, {
    fields: [invitations.companyId],
    references: [companies.id],
  }),
}));

export const vendorsBaseRelations = relations(vendorsBase, ({ one }) => ({
  requesterCompany: one(companies, {
    fields: [vendorsBase.requesterCompanyId],
    references: [companies.id],
    relationName: 'requesterVendors',
  }),
  vendorCompany: one(companies, {
    fields: [vendorsBase.vendorCompanyId],
    references: [companies.id],
    relationName: 'vendorRequesters',
  }),
}));

export const joinRequestsRelations = relations(joinRequests, ({ one }) => ({
  requesterCompany: one(companies, {
    fields: [joinRequests.requesterCompanyId],
    references: [companies.id],
    relationName: 'requesterJoinRequests',
  }),
  vendorCompany: one(companies, {
    fields: [joinRequests.vendorCompanyId],
    references: [companies.id],
    relationName: 'vendorJoinRequests',
  }),
  createdByUser: one(users, {
    fields: [joinRequests.createdBy],
    references: [users.id],
  }),
}));

export const awardsRelations = relations(awards, ({ one }) => ({
  tender: one(tenders, {
    fields: [awards.tenderId],
    references: [tenders.id],
  }),
  company: one(companies, {
    fields: [awards.companyId],
    references: [companies.id],
  }),
  offer: one(offers, {
    fields: [awards.offerId],
    references: [offers.id],
  }),
}));

export const negotiationActionsRelations = relations(negotiationActions, ({ one }) => ({
  tender: one(tenders, {
    fields: [negotiationActions.tenderId],
    references: [tenders.id],
  }),
  offer: one(offers, {
    fields: [negotiationActions.offerId],
    references: [offers.id],
  }),
  company: one(companies, {
    fields: [negotiationActions.companyId],
    references: [companies.id],
  }),
  createdByUser: one(users, {
    fields: [negotiationActions.createdBy],
    references: [users.id],
  }),
}));

export const productEventsRelations = relations(productEvents, ({ one }) => ({
  company: one(companies, {
    fields: [productEvents.companyId],
    references: [companies.id],
  }),
  user: one(users, {
    fields: [productEvents.userId],
    references: [users.id],
  }),
}));

export const auditLogRelations = relations(auditLog, ({ one }) => ({
  admin: one(users, {
    fields: [auditLog.adminId],
    references: [users.id],
  }),
}));

export const tenderTemplatesRelations = relations(tenderTemplates, ({ one }) => ({
  user: one(users, {
    fields: [tenderTemplates.userId],
    references: [users.id],
  }),
  company: one(companies, {
    fields: [tenderTemplates.companyId],
    references: [companies.id],
  }),
}));

// ============================================================================
// VALIDATION SCHEMAS
// ============================================================================

// Account type discriminator
export const ACCOUNT_TYPES = ["company", "team", "individual"] as const;
export type AccountType = typeof ACCOUNT_TYPES[number];

// Fixed category options
export const VENDOR_CATEGORIES = [
  "Construction & Infrastructure",
  "Information Technology",
  "Healthcare & Medical Supplies",
  "Transportation & Logistics",
  "Professional Services",
  "Manufacturing & Production",
  "Food & Beverage",
  "Energy & Utilities",
  "Education & Training",
  "Telecommunications",
  "Facility Management",
  "Security Services",
  "Marketing & Advertising",
  "Legal Services",
  "Financial Services",
] as const;

// User schemas
export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
});

// Only what the old password sign-up form sends. It used to omit a few fields
// from the full user row instead, which left otpVerified (and every other
// security column) settable by the caller: a crafted "otpVerified": true
// skipped the emailed code. A whitelist can't leak a column added later.
export const registerUserSchema = insertUserSchema.pick({
  email: true,
  name: true,
  language: true,
}).extend({
  password: z.string().min(8, "Password must be at least 8 characters"),
});

// Company schemas
export const insertCompanySchema = createInsertSchema(companies).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
});

// Light onboarding: only name + category required at workspace creation.
// Legal info (legalName, crNumber, vatNumber, city) is collected later via
// the verification flow — see verifyCompanySchema below.
export const createCompanySchema = insertCompanySchema.omit({
  slug: true,
  verificationStatus: true,
  onboardingState: true,
  rejectionReason: true,
  verifiedAt: true,
  ownerUserId: true,
}).extend({
  name: z.string().min(2, "Company name is required"),
  accountType: z.enum(ACCOUNT_TYPES).optional().default("company"),
  legalName: z.string().min(2).optional(),
  crNumber: z.string().regex(/^\d{10}$/, "CR number must be exactly 10 digits").optional(),
  vatNumber: z.string().optional(),
  city: z.string().optional(),
  category: z.enum(VENDOR_CATEGORIES, {
    error: "Please select a valid category"
  }).optional(),
});

// Submitted when a workspace completes verification.
// Required fields are the bare minimum needed for legal review.
export const verifyCompanySchema = z.object({
  legalName: z.string().min(2, "Legal name is required"),
  crNumber: z.string().regex(/^\d{10}$/, "CR number must be exactly 10 digits"),
  vatNumber: z.string().optional(),
  city: z.string().min(1, "City is required"),
});

// Company Profile schemas
export const insertCompanyProfileSchema = createInsertSchema(companyProfiles).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const updateCompanyProfileSchema = insertCompanyProfileSchema.omit({
  companyId: true,
}).extend({
  bio: z.string().min(5).max(500).optional(),
  displayName: z.string().min(2).max(100),
});

// User-Company schemas
export const insertUserCompanySchema = createInsertSchema(userCompanies).omit({
  id: true,
  joinedAt: true,
  deletedAt: true,
});

// Tender schemas
export const itemColumnSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().trim().min(1).max(60),
  type: z.enum(["text", "number", "date"]),
  position: z.number().int().min(0).max(9),
}).strict();

export const insertTenderSchema = createInsertSchema(tenders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  itemColumns: z.array(itemColumnSchema).max(10).nullish(),
});

// What a requester may write when creating (launchTenderFromPayload) or editing
// (PATCH /api/tenders/:id) a request — an explicit allowlist (S8). Everything
// else is set by the server only: ownership (companyId, createdBy, requesterId),
// lifecycle (status), the invitation token, policy gates, marketplace moderation
// and listing (isMarketplace, marketplaceStatus, marketplaceApprovedBy/At,
// marketplaceRejectionReason, referenceNumber, tenderType, documentFee,
// inquiryDeadline — through the marketplace submission and admin review paths),
// and server-generated caches (translatedContent, rfpRequirements,
// rfpRequirementsAr). Unknown keys are stripped.
// A deliverable as a requester sends it. The quantity follows the shared rule
// (shared/quantity.ts): > 0, ≤ 1,000,000,000, ≤ 4 decimal places, never rounded.
// A rejected quantity carries the message "quantity:<error>" for the client.
export const deliverableInputSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().max(500),
  description: z.string().max(5000).optional().default(""),
  unit: z.string().max(200),
  quantity: z.union([z.number(), z.string()]).transform((v, ctx) => {
    const r = parseQuantity(v);
    if (!r.ok) {
      ctx.addIssue({ code: "custom", message: `quantity:${r.error}` });
      return z.NEVER;
    }
    return r.value;
  }),
});

export const createTenderSchema = insertTenderSchema.pick({
  title: true,
  description: true,
  category: true,
  deadline: true,
  skills: true,
  scope: true,
  budget: true,
  budgetRange: true,
  budgetMin: true,
  budgetMax: true,
  currency: true,
  projectSize: true,
  showPriceToVendors: true,
  pricingModel: true,
  milestones: true,
  duration: true,
  projectTimeline: true,
  startDate: true,
  endDate: true,
  submissionType: true,
  videoRequired: true,
  inquiryType: true,
  whatsappContact: true,
  emailContact: true,
  evaluationCriteria: true,
  objective: true,
  deliverables: true,
  vendorRequirements: true,
  voiceNoteUrl: true,
  videoUrl: true,
  attachments: true,
  formCards: true,
  language: true,
  allowTranslation: true,
  targetAudienceTypes: true,
}).extend({
  deliverables: z.array(deliverableInputSchema).max(2000).nullish(),
  // A Saudi mobile in any usual spelling, stored as "9665XXXXXXXX" (shared/whatsapp.ts).
  // An empty string clears it. A rejected value carries "contact:whatsapp".
  whatsappContact: z.string().max(200).nullish().transform((v, ctx) => {
    if (v == null) return v;
    if (v.trim() === "") return null;
    const mobile = normalizeSaudiMobile(v);
    if (!mobile) {
      ctx.addIssue({ code: "custom", message: "contact:whatsapp" });
      return z.NEVER;
    }
    return mobile;
  }),
  emailContact: z.string().max(254).nullish().transform((v, ctx) => {
    if (v == null) return v;
    if (v.trim() === "") return null;
    if (!isValidContactEmail(v)) {
      ctx.addIssue({ code: "custom", message: "contact:email" });
      return z.NEVER;
    }
    return v.trim();
  }),
});

// Offer schemas
export const insertOfferSchema = createInsertSchema(offers).omit({
  id: true,
  submittedAt: true,
});

// What a vendor may send when submitting an offer — an explicit allowlist.
// Ownership, workflow and decision fields (tenderId, companyId, createdBy,
// conditionalSubmission, status, resubmissionAllowed, decidedBy, decidedAt)
// are set by the server; unknown keys are stripped.
export const createOfferSchema = insertOfferSchema.pick({
  technicalFileUrl: true,
  financialFileUrl: true,
  combinedFileUrl: true,
  notes: true,
  quotePrice: true,
  videoUrl: true,
});

// Offer View schemas
export const insertOfferViewSchema = createInsertSchema(offerViews).omit({
  id: true,
  viewedAt: true,
});

// Other domain schemas
export const insertInvitationSchema = createInsertSchema(invitations).omit({
  id: true,
  invitedAt: true,
});

export const insertInvitationLinkSchema = createInsertSchema(invitationLinks).omit({
  id: true,
  createdAt: true,
  acceptedAt: true,
});

// What a requester types when inviting a vendor who has no Bid account yet.
export const inviteByEmailSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
});

export const insertVendorBaseSchema = createInsertSchema(vendorsBase).omit({
  id: true,
  addedAt: true,
});

export const insertJoinRequestSchema = createInsertSchema(joinRequests).omit({
  id: true,
  createdAt: true,
  decidedAt: true,
});

export const createJoinRequestSchema = insertJoinRequestSchema.omit({
  requesterCompanyId: true,
  vendorCompanyId: true,
  createdBy: true,
  status: true,
  rejectionReason: true,
  decidedBy: true,
});

export const insertMembershipRequestSchema = createInsertSchema(membershipRequests).omit({
  id: true,
  createdAt: true,
  decidedAt: true,
  decidedBy: true,
  decisionReason: true,
});

export const createMembershipRequestSchema = z.object({
  message: z.string().max(500, "Message must not exceed 500 characters").optional(),
});

export const decideMembershipRequestSchema = z.object({
  decision: z.enum(["approved", "rejected"], {
    error: "Decision must be 'approved' or 'rejected'",
  }),
  reason: z.string().max(500).optional(),
  role: z.enum(["admin", "member", "viewer"]).optional(), // role to assign on approval
});

export const insertProductEventSchema = createInsertSchema(productEvents).omit({
  id: true,
  createdAt: true,
});

export const insertAuditLogSchema = createInsertSchema(auditLog).omit({
  id: true,
  createdAt: true,
});

export const insertAwardSchema = createInsertSchema(awards).omit({
  id: true,
  createdAt: true,
});

export const insertTenderTemplateSchema = createInsertSchema(tenderTemplates).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const createTenderTemplateSchema = insertTenderTemplateSchema.omit({
  userId: true,
  companyId: true,
});

export const insertTenderQuestionSchema = createInsertSchema(tenderQuestions).omit({
  id: true,
  answeredAt: true,
  createdAt: true,
});

// Negotiation Action schemas
export const insertNegotiationActionSchema = createInsertSchema(negotiationActions).omit({
  id: true,
  createdAt: true,
});

// ============================================================================
// TYPES
// ============================================================================

export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type RegisterUser = z.infer<typeof registerUserSchema>;

export type Company = typeof companies.$inferSelect;
export type InsertCompany = z.infer<typeof insertCompanySchema>;
export type CreateCompany = z.infer<typeof createCompanySchema>;

export type CompanyProfile = typeof companyProfiles.$inferSelect;
export type InsertCompanyProfile = z.infer<typeof insertCompanyProfileSchema>;
export type UpdateCompanyProfile = z.infer<typeof updateCompanyProfileSchema>;

export type UserCompany = typeof userCompanies.$inferSelect;
export type InsertUserCompany = z.infer<typeof insertUserCompanySchema>;

export type Tender = typeof tenders.$inferSelect;
export type InsertTender = z.infer<typeof insertTenderSchema>;
export type CreateTender = z.infer<typeof createTenderSchema>;

export type Offer = typeof offers.$inferSelect;
export type InsertOffer = z.infer<typeof insertOfferSchema>;
export type CreateOffer = z.infer<typeof createOfferSchema>;

export type OfferView = typeof offerViews.$inferSelect;
export type InsertOfferView = z.infer<typeof insertOfferViewSchema>;

export type Invitation = typeof invitations.$inferSelect;
export type InsertInvitation = z.infer<typeof insertInvitationSchema>;

export type VendorBase = typeof vendorsBase.$inferSelect;
export type InsertVendorBase = z.infer<typeof insertVendorBaseSchema>;

export type JoinRequest = typeof joinRequests.$inferSelect;
export type InsertJoinRequest = z.infer<typeof insertJoinRequestSchema>;
export type CreateJoinRequest = z.infer<typeof createJoinRequestSchema>;
export type MembershipRequest = typeof membershipRequests.$inferSelect;
export type InsertMembershipRequest = z.infer<typeof insertMembershipRequestSchema>;
export type CreateMembershipRequest = z.infer<typeof createMembershipRequestSchema>;
export type DecideMembershipRequest = z.infer<typeof decideMembershipRequestSchema>;

export type InvitationLink = typeof invitationLinks.$inferSelect;
export type InsertInvitationLink = z.infer<typeof insertInvitationLinkSchema>;
export type InviteByEmail = z.infer<typeof inviteByEmailSchema>;

export type Award = typeof awards.$inferSelect;
export type InsertAward = z.infer<typeof insertAwardSchema>;

export type ProductEvent = typeof productEvents.$inferSelect;
export type InsertProductEvent = z.infer<typeof insertProductEventSchema>;

export type AuditLog = typeof auditLog.$inferSelect;
export type InsertAuditLog = z.infer<typeof insertAuditLogSchema>;

export type TenderTemplate = typeof tenderTemplates.$inferSelect;
export type InsertTenderTemplate = z.infer<typeof insertTenderTemplateSchema>;
export type CreateTenderTemplate = z.infer<typeof createTenderTemplateSchema>;

export type TenderQuestion = typeof tenderQuestions.$inferSelect;
export type InsertTenderQuestion = z.infer<typeof insertTenderQuestionSchema>;

export type NegotiationAction = typeof negotiationActions.$inferSelect;
export type InsertNegotiationAction = z.infer<typeof insertNegotiationActionSchema>;

export type ProposalAnalysis = typeof proposalAnalyses.$inferSelect;
export type InsertProposalAnalysis = typeof proposalAnalyses.$inferInsert;

export type TenderSavings = typeof tenderSavings.$inferSelect;
export type InsertTenderSavings = typeof tenderSavings.$inferInsert;

export type TrustedBrowser = typeof trustedBrowsers.$inferSelect;
export type InsertTrustedBrowser = typeof trustedBrowsers.$inferInsert;

export type TeamInvitation = typeof teamInvitations.$inferSelect;
export type InsertTeamInvitation = typeof teamInvitations.$inferInsert;

export type PurchaseOrder = typeof purchaseOrders.$inferSelect;
export type InsertPurchaseOrder = typeof purchaseOrders.$inferInsert;

export const insertPurchaseOrderSchema = createInsertSchema(purchaseOrders).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

// Chat models for AI integrations
export * from "./models/chat";
