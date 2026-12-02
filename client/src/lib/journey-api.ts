// Requests for the sign-up journey. Unlike apiRequest, the caller decides
// whether the session token is sent: the sign-in door must NOT send a token a
// device still remembers, or "verify this phone" would add the number to that
// old account instead of signing in with it.

import { ApiError } from "./queryClient";
import { useAuthStore, type User, type Company } from "./auth";

// Local development only: does a phone code go out as a real SMS, or show up
// on screen as a dev code? Kept per browser; the server ignores the header
// unless it runs with NODE_ENV=development. Production builds drop all of this.
export type DevSmsChoice = "real" | "dev";
const DEV_SMS_KEY = "bid.dev.smsDelivery";
export function getDevSmsChoice(): DevSmsChoice {
  try { return localStorage.getItem(DEV_SMS_KEY) === "dev" ? "dev" : "real"; } catch { return "real"; }
}
export function setDevSmsChoice(choice: DevSmsChoice) {
  try { localStorage.setItem(DEV_SMS_KEY, choice); } catch { /* private window: stays "real" */ }
}

export async function journeyRequest<T = any>(
  method: "GET" | "POST" | "PUT",
  url: string,
  body?: unknown,
  opts: { auth?: boolean } = { auth: true },
): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = opts.auth !== false ? localStorage.getItem("token") : null;
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (import.meta.env.DEV) headers["X-Dev-Sms"] = getDevSmsChoice();
  const res = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    throw new ApiError(data?.message || res.statusText || "Request failed", res.status, data?.code, data || undefined);
  }
  return data as T;
}

export interface SessionPayload {
  token: string;
  user: User;
  activeCompany: Company | null;
  companies: Company[];
}

/** Store a session the server just handed back (phone sign-in, merge...). */
export function applySession(data: SessionPayload) {
  // Written to the persisted store too, so a hard navigation lands signed in.
  localStorage.setItem("token", data.token);
  localStorage.setItem(
    "auth-storage",
    JSON.stringify({ state: { token: data.token, user: data.user, activeCompany: data.activeCompany || null, companies: data.companies || [] }, version: 0 }),
  );
  useAuthStore.getState().loginWithClerk({
    user: data.user,
    token: data.token,
    activeCompany: data.activeCompany || null,
    companies: data.companies || [],
  });
}

/** Seconds → "04:52". */
export function mmss(total: number): string {
  const s = Math.max(0, Math.floor(total));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** The translation key for a journey error code from the server. */
export function journeyErrorKey(err: unknown): { key: string; vars?: Record<string, string | number> } {
  const e = err as ApiError & { details?: Record<string, any> };
  const d = e?.details || {};
  const minutes = d.retryAfterSeconds ? Math.max(1, Math.ceil(Number(d.retryAfterSeconds) / 60)) : 15;
  switch (e?.code) {
    case "INVALID_PHONE": return { key: "journey.err.invalidPhone" };
    case "WRONG_CODE": return d.remainingAttempts ? { key: "journey.err.wrongCodeLeft", vars: { n: d.remainingAttempts } } : { key: "journey.err.wrongCode" };
    case "EXPIRED": return { key: "journey.err.expired" };
    case "NO_CODE": return { key: "journey.err.noCode" };
    case "LOCKED":
    case "TOO_MANY_ATTEMPTS": return { key: "journey.err.locked", vars: { n: minutes } };
    case "TOO_MANY_CODES": return { key: "journey.err.tooManyCodes", vars: { n: minutes } };
    case "RESEND_TOO_SOON": return { key: "journey.err.resendTooSoon", vars: { n: d.retryAfterSeconds || 60 } };
    case "PHONE_TAKEN": return { key: "journey.err.phoneTaken" };
    case "SMS_NOT_CONFIGURED": return { key: "journey.err.smsUnavailable" };
    case "INVALID_EMAIL": return { key: "journey.err.invalidEmail" };
    case "EMAIL_TAKEN": return { key: "journey.err.emailTaken" };
    case "NAME_REQUIRED": return { key: "journey.err.nameRequired" };
    case "CR_TAKEN": return { key: "journey.err.crTaken" };
    case "INVALID_CR": return { key: "journey.err.invalidCr" };
    case "INVALID_VAT": return { key: "journey.err.invalidVat" };
    default:
      // The app-wide rate limiter answers 429 without a code.
      if (e?.statusCode === 429) return { key: "journey.err.slowDown" };
      return { key: "journey.err.generic" };
  }
}
