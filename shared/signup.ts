// Small pure helpers for the phone-first sign-up journey, shared by the server
// and the browser so both read input the same way.

/** Arabic-Indic (٠-٩) and Persian (۰-۹) digits become 0-9. */
export function toWesternDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * A Saudi mobile number in any common spelling, as "+9665XXXXXXXX", or null.
 * Accepts 05XXXXXXXX, 5XXXXXXXX, 9665..., 009665..., +966 5..., with spaces,
 * dashes, brackets and Arabic digits.
 */
export function normalizeSaudiMobile(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let d = toWesternDigits(input).replace(/[\s\-().]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("966")) d = d.slice(3);
  if (d.startsWith("0")) d = d.slice(1);
  return /^5\d{8}$/.test(d) ? `+966${d}` : null;
}

/** "+966512345678" → "+966 51 234 5678" (for showing a number back to its owner). */
export function formatSaudiMobile(e164: string): string {
  const m = /^\+966(5\d)(\d{3})(\d{4})$/.exec(e164);
  return m ? `+966 ${m[1]} ${m[2]} ${m[3]}` : e164;
}

// A person who signs up by phone has no email until they confirm one inside the
// journey, but users.email is required and unique. Until then the account holds
// a placeholder on a reserved, undeliverable domain (.invalid, RFC 2606).
export const PLACEHOLDER_EMAIL_DOMAIN = "phone.bid.invalid";
export function placeholderEmailFor(id: string): string {
  return `${id}@${PLACEHOLDER_EMAIL_DOMAIN}`;
}
export function isPlaceholderEmail(email: string | null | undefined): boolean {
  return !!email && email.toLowerCase().endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`);
}

/** Saudi VAT number: 15 digits, starting and ending with 3. */
export function isValidSaudiVat(input: string): boolean {
  return /^3\d{13}3$/.test(input);
}

/** Saudi CR number: 10 digits. */
export function isValidCr(input: string): boolean {
  return /^\d{10}$/.test(input);
}

export type SocialNetwork = "linkedin" | "x";

const HANDLE_RE = /^[A-Za-z0-9_.\-]{1,100}$/;
// Paths on x.com that are pages, not accounts.
const X_RESERVED = new Set(["home", "intent", "share", "i", "search", "explore", "hashtag", "settings", "login", "signup", "messages", "notifications", "compose"]);

/**
 * The account name inside whatever a person typed or pasted, or null.
 *   linkedin: "alufuq", "linkedin.com/company/alufuq", "https://www.linkedin.com/company/alufuq/about/?x=1"
 *   x:        "alufuq", "@alufuq", "https://x.com/alufuq?s=21", "twitter.com/alufuq"
 * A LinkedIn personal profile (/in/...) is not a company page, so it is refused.
 */
export function parseSocialHandle(network: SocialNetwork, raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let s = toWesternDigits(raw).trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\//i, "").replace(/^(www\.|m\.|mobile\.)/i, "");
  if (network === "linkedin") {
    // Country subdomains too: links copied in Saudi are often sa.linkedin.com/...
    const m = /^(?:[a-z]{2}\.)?linkedin\.com\/(company|showcase|school)\/([^/?#\s]+)/i.exec(s);
    if (m) s = m[2];
    else if (/^(?:[a-z]{2}\.)?linkedin\.com\//i.test(s) || s.includes("/")) return null;
  } else {
    s = s.replace(/^@/, "");
    const m = /^(?:x|twitter)\.com\/([^/?#\s]+)/i.exec(s);
    if (m) s = m[1].replace(/^@/, "");
    else if (/^(?:x|twitter)\.com\//i.test(s) || s.includes("/")) return null;
    if (X_RESERVED.has(s.toLowerCase())) return null;
  }
  try { s = decodeURIComponent(s); } catch { /* keep as is */ }
  return HANDLE_RE.test(s) ? s : null;
}

/** The full public link for a stored account name. */
export function socialUrl(network: SocialNetwork, handle: string): string {
  return network === "linkedin" ? `https://www.linkedin.com/company/${handle}` : `https://x.com/${handle}`;
}

// What the journey remembers between screens (users.onboarding_draft). Only
// these keys are accepted from the browser; pendingEmail is set by the server.
export interface OnboardingDraft {
  accountType?: "company" | "individual";
  website?: string | null;
  noWebsite?: boolean;
  companyName?: string;
  logoUrl?: string | null;
  bio?: string;
  linkedin?: string | null;
  x?: string | null;
  crNumber?: string;
  vatNumber?: string;
  pendingEmail?: string;
}
export const DRAFT_CLIENT_KEYS = ["accountType", "website", "noWebsite", "companyName", "logoUrl", "bio", "linkedin", "x", "crNumber", "vatNumber"] as const;
