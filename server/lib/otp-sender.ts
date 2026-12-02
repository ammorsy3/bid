// Delivers sign-in codes by SMS. Bid makes and checks every code itself
// (server/lib/phone-otp.ts); a sender only carries the text to the phone, so
// changing SMS company means writing one more sender here and nothing else.
//
// Senders:
//   console  prints the code to the server log. Used in development and tests,
//            and the only one that exists until an SMS company is chosen.
//
// Pick with OTP_SMS_PROVIDER. In production nothing is picked by default: a
// production server with no real sender refuses to send rather than quietly
// printing people's codes to a log nobody reads.

export interface SmsSender {
  readonly name: string;
  send(toE164: string, text: string): Promise<void>;
}

const consoleSender: SmsSender = {
  name: "console",
  async send(to, text) {
    console.log(`[SMS:console] to ${to}: ${text}`);
  },
};

export class SmsNotConfiguredError extends Error {
  constructor() {
    super("No SMS sender is configured on this server");
    this.name = "SmsNotConfiguredError";
  }
}

/** The sender for this server, or null when phone sign-in can't send codes here. */
export function getSmsSender(): SmsSender | null {
  const chosen = (process.env.OTP_SMS_PROVIDER || "").trim().toLowerCase();
  if (chosen === "console") return consoleSender;
  if (!chosen && process.env.NODE_ENV !== "production") return consoleSender;
  return null;
}

/**
 * True when the code may be handed back in the API response so the person (or
 * a test) can finish without a phone. Only ever in local development with the
 * console sender: never on a deployed server.
 */
export function mayRevealDevCode(): boolean {
  return process.env.NODE_ENV === "development" && getSmsSender()?.name === "console";
}

export function signInSmsText(code: string, language: "ar" | "en"): string {
  return language === "ar" ? `رمز الدخول إلى بد: ${code}` : `Your Bid sign-in code: ${code}`;
}
