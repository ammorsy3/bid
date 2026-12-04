// Sends one email through Resend.
//
// Every email in the app goes through sendAuthEmail / sendEmail below. The
// templates in server/email.ts don't know how email is sent.
//
// Two kinds of email, kept on separate sending subdomains so a burst of
// notifications that gets flagged as spam can't drag sign-up codes down with it:
//   "auth"         sign-up codes, password resets  → no-reply@auth.bidapp.sa
//   "notification" everything else                 → info@mail.bidapp.sa
// Replies always go to info@bidapp.sa, the inbox that actually exists.
// Each email is tagged stream=auth|notification for filtering in Resend.

import { randomUUID } from "crypto";

export type EmailStream = "auth" | "notification";

export const CONTACT_EMAIL = "info@bidapp.sa";

const RESEND_API_URL = "https://api.resend.com/emails";

const RESEND_FROM: Record<EmailStream, string> = {
  auth: "Bid <no-reply@auth.bidapp.sa>",
  notification: "Bid <info@mail.bidapp.sa>",
};

// Resend allows 10 requests per second per team. Notifications are spaced out
// to stay under that (a new marketplace tender emails every matching vendor at
// once). Sign-up codes skip the line: someone is waiting for them.
const RESEND_SPACING_MS = 125; // 8 per second
const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 5000;

let nextResendSlot = 0;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForResendSlot(): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, nextResendSlot);
  nextResendSlot = slot + RESEND_SPACING_MS;
  if (slot > now) await sleep(slot - now);
}

function retryWaitMs(response: Response, attempt: number): number {
  const header = Number(response.headers.get("retry-after"));
  const ms = Number.isFinite(header) && header > 0 ? header * 1000 : 500 * attempt;
  return Math.min(ms, MAX_RETRY_WAIT_MS);
}

async function deliver(stream: EmailStream, to: string | string[], subject: string, html: string): Promise<boolean> {
  const recipients = (Array.isArray(to) ? to : [to]).map((r) => r.trim()).filter(Boolean);
  if (recipients.length === 0) {
    console.warn(`[Email] No recipients for "${subject}" — skipping`);
    return false;
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.error(`[Email] RESEND_API_KEY not set — skipping ${stream} email "${subject}" to ${recipients.join(", ")}`);
    return false;
  }
  // Same key on every attempt, so a retry after a timeout can't send twice.
  const idempotencyKey = randomUUID();
  const body = JSON.stringify({
    from: RESEND_FROM[stream],
    to: recipients,
    reply_to: CONTACT_EMAIL,
    subject,
    html,
    tags: [{ name: "stream", value: stream }],
  });

  if (stream === "notification") await waitForResendSlot();

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await fetch(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body,
      });
    } catch (err) {
      console.error(`[Email] Resend request failed (attempt ${attempt}/${MAX_ATTEMPTS}):`, err);
      if (attempt < MAX_ATTEMPTS) {
        await sleep(500 * attempt);
        continue;
      }
      return false;
    }

    if (response.ok) {
      const result = (await response.json().catch(() => ({}))) as { id?: string };
      console.log(`[Email] Resend ${stream} sent to ${recipients.join(", ")}: "${subject}" — id: ${result.id ?? "?"}`);
      return true;
    }

    const errorBody = await response.text().catch(() => "");
    let errorName = "";
    try {
      errorName = JSON.parse(errorBody)?.name ?? "";
    } catch {
      // not JSON; the raw body is logged below
    }

    // Only "too many per second" and Resend-side outages are worth retrying.
    // Quota, validation and unverified-domain errors will fail the same way again.
    const retryable =
      (response.status === 429 && errorName === "rate_limit_exceeded") ||
      response.status >= 500 ||
      (response.status === 409 && errorName !== "invalid_idempotent_request");

    console.error(
      `[Email] Resend ${stream} returned ${response.status} (attempt ${attempt}/${MAX_ATTEMPTS}) for ${recipients.join(", ")}: ${errorBody}`,
    );
    if (!retryable) return false;
    if (attempt === MAX_ATTEMPTS) return false;
    await sleep(retryWaitMs(response, attempt));
  }
  return false;
}

/** Sign-up codes and password resets. */
export function sendAuthEmail(to: string, subject: string, html: string): Promise<boolean> {
  return deliver("auth", to, subject, html);
}

/** Every other email: notifications, invites, trials, receipts. */
export function sendEmail(to: string | string[], subject: string, html: string): Promise<boolean> {
  return deliver("notification", to, subject, html);
}

/** Test-only: forget the notification pacing between tests. */
export function __resetEmailTransportForTests(): void {
  nextResendSlot = 0;
}
