// Delivers sign-in codes by SMS. Bid makes and checks every code itself
// (server/lib/phone-otp.ts); a sender only carries the code to the phone, so
// changing SMS company means writing one more sender here and nothing else.
//
// Senders:
//   authentica  Authentica (authentica.sa). We pass our own code in the `otp`
//               field of POST /send-otp; Authentica puts it into the SMS
//               template set on its dashboard and sends it from its approved
//               "Authentica" sender (a "Bid" sender name comes later, as a
//               dashboard setting). We never call their /verify-otp: the code
//               is ours, so phone-otp.ts checks it.
//   console     prints the code to the server log. Used in development and tests.
//
// Picking one:
//   OTP_SMS_PROVIDER=authentica|console wins when set, everywhere.
//   Production uses Authentica when AUTHENTICA_API_KEY is set. A production
//   server with no real sender refuses to send rather than quietly printing
//   people's codes to a log nobody reads.
//   Local development (NODE_ENV=development) sends real SMS by default when
//   the key is set. The developer can switch to a dev code per browser with
//   the "DEV" switch on the sign-in screens; it sends the X-Dev-Sms header
//   ("real" or "dev"), which only a development server reads.
//
// Optional: AUTHENTICA_SMS_TEMPLATE_ID_AR / AUTHENTICA_SMS_TEMPLATE_ID_EN pick
// the dashboard template per language. Unset, Authentica uses the app's default.

export interface SmsSender {
  readonly name: string;
  sendCode(toE164: string, code: string, language: "ar" | "en"): Promise<void>;
}

const consoleSender: SmsSender = {
  name: "console",
  async sendCode(to, code, language) {
    console.log(`[SMS:console] to ${to}: ${signInSmsText(code, language)}`);
  },
};

const AUTHENTICA_BASE = "https://api.authentica.sa/api/v2";
const AUTHENTICA_TIMEOUT_MS = 15_000;

/** Authentica refused or failed. The message is for the server log only. */
export class SmsSendError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "SmsSendError";
  }
}

function authenticaHeaders(apiKey: string): Record<string, string> {
  return { "X-Authorization": apiKey, Accept: "application/json", "Content-Type": "application/json" };
}

function templateIdFor(language: "ar" | "en"): number | undefined {
  const raw = language === "ar" ? process.env.AUTHENTICA_SMS_TEMPLATE_ID_AR : process.env.AUTHENTICA_SMS_TEMPLATE_ID_EN;
  const n = Number(raw);
  return raw && Number.isInteger(n) && n > 0 ? n : undefined;
}

async function readBody(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function authenticaSender(apiKey: string): SmsSender {
  return {
    name: "authentica",
    async sendCode(to, code, language) {
      const templateId = templateIdFor(language);
      const body = { method: "sms", phone: to, otp: code, ...(templateId ? { template_id: templateId } : {}) };
      let res: Response;
      try {
        res = await fetch(`${AUTHENTICA_BASE}/send-otp`, {
          method: "POST",
          headers: authenticaHeaders(apiKey),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(AUTHENTICA_TIMEOUT_MS),
        });
      } catch (err) {
        throw new SmsSendError(`Authentica unreachable: ${(err as Error).message}`);
      }
      const data = await readBody(res);
      // Sends are not idempotent (a retry can text a second code and spend a
      // second credit), so we never retry here; the person taps "resend".
      if (!res.ok || data?.success !== true) {
        // Log the number's last 3 digits only.
        console.error(`[SMS:authentica] send to ***${to.slice(-3)} failed: HTTP ${res.status}`, data);
        throw new SmsSendError(`Authentica send-otp failed with HTTP ${res.status}`, res.status);
      }
    },
  };
}

export type DevSmsChoice = "real" | "dev";

/** The developer's choice from the X-Dev-Sms header. Ignored unless this is a local development server. */
export function devSmsChoiceFrom(headerValue: unknown): DevSmsChoice | undefined {
  if (process.env.NODE_ENV !== "development") return undefined;
  return headerValue === "dev" || headerValue === "real" ? headerValue : undefined;
}

/** The sender for this server, or null when phone sign-in can't send codes here. */
export function getSmsSender(devChoice?: DevSmsChoice): SmsSender | null {
  const chosen = (process.env.OTP_SMS_PROVIDER || "").trim().toLowerCase();
  const apiKey = (process.env.AUTHENTICA_API_KEY || "").trim();
  if (chosen === "console") return consoleSender;
  if (chosen === "authentica") return apiKey ? authenticaSender(apiKey) : null;
  if (chosen) return null;
  if (process.env.NODE_ENV === "production") return apiKey ? authenticaSender(apiKey) : null;
  if (process.env.NODE_ENV === "development" && devChoice !== "dev" && apiKey) return authenticaSender(apiKey);
  return consoleSender;
}

/** Credits left on the Authentica account, or null when there's no key or the call fails. */
export async function getAuthenticaBalance(): Promise<number | null> {
  const apiKey = (process.env.AUTHENTICA_API_KEY || "").trim();
  if (!apiKey) return null;
  try {
    const res = await fetch(`${AUTHENTICA_BASE}/balance`, {
      headers: authenticaHeaders(apiKey),
      signal: AbortSignal.timeout(AUTHENTICA_TIMEOUT_MS),
    });
    const data = await readBody(res);
    const n = Number(data?.data?.balance);
    return res.ok && Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * True when the code may be handed back in the API response so the person (or
 * a test) can finish without a phone. Only ever in local development when the
 * code went to the console: never on a deployed server, never with a real SMS.
 */
export function mayRevealDevCode(sender: SmsSender): boolean {
  return process.env.NODE_ENV === "development" && sender.name === "console";
}

/** The SMS wording, used by the console sender (Authentica's wording lives in its dashboard template). */
export function signInSmsText(code: string, language: "ar" | "en"): string {
  return language === "ar" ? `رمز الدخول إلى بد: ${code}` : `Your Bid sign-in code: ${code}`;
}
