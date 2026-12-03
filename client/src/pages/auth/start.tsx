// The one door: /login and /signup both open it (approved demo, 2026-12-02).
// A phone number + SMS code signs a known number in and starts the journey for
// a new one. Google, LinkedIn, Slack and "Continue with email" (an emailed
// code, no password) sit underneath.
//
// Every account ends up with both: whoever came in by phone is asked for an
// email (or Google/LinkedIn/Slack) in step ②, and whoever came in another way
// is asked for their phone.

import { useEffect, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { Mail } from "lucide-react";
import { useAuthStore } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { ClerkSocialButtons } from "@/components/ClerkSocialButtons";
import { JourneyFrame, Heading, Reveal, PhoneField, PrimaryButton, TextLink, ErrorLine, CodeStep, inputClass, type CodeSent } from "@/components/auth/journey";
import { journeyRequest, applySession, journeyErrorKey, type SessionPayload } from "@/lib/journey-api";
import { normalizeSaudiMobile, formatSaudiMobile } from "@shared/signup";
import { safeReturnTo, stashReturnTo } from "@/lib/return-to";
import { attributionForSignup } from "@/lib/attribution";
import { isMarketplaceSubdomain } from "@/lib/subdomain";
import { markJustSignedIn } from "@/components/desktop-recommendation-modal";
import { cn } from "@/lib/utils";

export default function StartPage() {
  const [, setLocation] = useLocation();
  const search = useSearch();
  const { t, language } = useI18n();
  const { user, activeCompany, sessionConfirmed } = useAuthStore();

  const params = new URLSearchParams(search);
  const invitationToken = params.get("token");
  const redirectUrl = safeReturnTo(params.get("redirect"));
  const returnTo = redirectUrl ?? (invitationToken ? `/invite/${encodeURIComponent(invitationToken)}` : null);

  const [stage, setStage] = useState<"phone" | "code" | "email" | "emailCode">("phone");
  const [raw, setRaw] = useState("");
  const [phone, setPhone] = useState<string | null>(null);
  const [emailRaw, setEmailRaw] = useState("");
  const [email, setEmail] = useState<string | null>(null);
  const [sent, setSent] = useState<CodeSent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Social sign-in leaves the site and comes back to /auth/clerk-callback, so
  // park the destination where the callback can find it.
  useEffect(() => { stashReturnTo(returnTo); }, [returnTo]);

  // Someone already signed in (or who just finished the code) moves on.
  useEffect(() => {
    if (!user || !sessionConfirmed) return;
    const go = (path: string) => {
      if (isMarketplaceSubdomain()) {
        const main = window.location.hostname.replace(/^marketplace\./, "");
        window.location.href = `${window.location.protocol}//${main}${window.location.port ? ":" + window.location.port : ""}${path}`;
      } else setLocation(path);
    };
    if (activeCompany && !user.needsEmail) {
      stashReturnTo(null);
      go(returnTo ?? "/dashboard");
    } else {
      if (returnTo) localStorage.setItem("postOnboardingRedirect", returnTo);
      go("/onboarding");
    }
  }, [user, sessionConfirmed, activeCompany, returnTo, setLocation]);

  const send = async (number: string): Promise<CodeSent> => {
    return journeyRequest("POST", "/api/auth/phone/send", { phone: number, language }, { auth: false });
  };

  const submitPhone = async () => {
    const normalized = normalizeSaudiMobile(raw);
    if (!normalized) { setError(t("journey.err.invalidPhone")); return; }
    setBusy(true);
    setError(null);
    try {
      const res = await send(normalized);
      setPhone(normalized);
      setSent(res);
      setStage("code");
    } catch (err) {
      const { key, vars } = journeyErrorKey(err);
      setError(t(key, vars));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (code: string) => {
    const data = await journeyRequest<SessionPayload & { mode: string }>(
      "POST",
      "/api/auth/phone/verify",
      { phone, code, language, attribution: attributionForSignup() },
      { auth: false },
    );
    markJustSignedIn();
    applySession(data); // the effect above routes on
  };

  const sendEmail = async (address: string): Promise<CodeSent> => {
    return journeyRequest("POST", "/api/auth/email/send", { email: address, language }, { auth: false });
  };

  const submitEmail = async () => {
    const address = emailRaw.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) { setError(t("journey.err.invalidEmail")); return; }
    setBusy(true);
    setError(null);
    try {
      const res = await sendEmail(address);
      setEmail(address);
      setSent(res);
      setStage("emailCode");
    } catch (err) {
      const { key, vars } = journeyErrorKey(err);
      setError(t(key, vars));
    } finally {
      setBusy(false);
    }
  };

  const verifyEmail = async (code: string) => {
    const data = await journeyRequest<SessionPayload & { mode: string }>(
      "POST",
      "/api/auth/email/verify",
      { email, code, language, attribution: attributionForSignup() },
      { auth: false },
    );
    markJustSignedIn();
    applySession(data); // the effect above routes on
  };

  if (stage === "emailCode" && email && sent) {
    return (
      <JourneyFrame step={1}>
        <CodeStep
          target={email}
          sent={sent}
          onVerify={verifyEmail}
          onResend={() => sendEmail(email)}
          onBack={() => { setStage("email"); setError(null); }}
          backLabel={t("journey.changeEmail")}
        />
      </JourneyFrame>
    );
  }

  if (stage === "email") {
    return (
      <JourneyFrame step={1}>
        <Heading sub={t("journey.emailDoorSub")}>{t("journey.doorTitle")}</Heading>
        <Reveal label={t("journey.emailLabel")}>
          <input
            value={emailRaw}
            onChange={(e) => { setEmailRaw(e.target.value); setError(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submitEmail(); } }}
            type="email"
            inputMode="email"
            autoComplete="email"
            autoFocus
            dir="ltr"
            placeholder="name@company.sa"
            aria-invalid={!!error || undefined}
            className={cn(inputClass, "font-mono text-left")}
            data-testid="input-door-email"
          />
        </Reveal>
        <ErrorLine error={error} />
        <PrimaryButton onClick={submitEmail} busy={busy} testId="button-send-email-code">{t("journey.sendCode")}</PrimaryButton>
        <TextLink testId="link-use-phone" onClick={() => { setStage("phone"); setError(null); }}>{t("journey.usePhoneInstead")}</TextLink>
      </JourneyFrame>
    );
  }

  if (stage === "code" && phone && sent) {
    return (
      <JourneyFrame step={1}>
        <CodeStep
          target={formatSaudiMobile(phone)}
          sent={sent}
          onVerify={verify}
          onResend={() => send(phone)}
          onBack={() => { setStage("phone"); setError(null); }}
          backLabel={t("journey.changeNumber")}
        />
      </JourneyFrame>
    );
  }

  return (
    <JourneyFrame step={1}>
      <Heading sub={t("journey.doorSub")}>{t("journey.doorTitle")}</Heading>
      <Reveal label={t("journey.phoneLabel")}>
        <PhoneField value={raw} onChange={(v) => { setRaw(v); setError(null); }} autoFocus invalid={!!error} onEnter={submitPhone} />
      </Reveal>
      <ErrorLine error={error} />
      <PrimaryButton onClick={submitPhone} busy={busy} testId="button-send-code">{t("journey.sendCode")}</PrimaryButton>

      <div className="my-5 flex items-center gap-3 text-xs text-muted-foreground" aria-hidden="true">
        <span className="h-px flex-1 bg-border" />
        {t("journey.or")}
        <span className="h-px flex-1 bg-border" />
      </div>
      <div className="space-y-2.5">
        <ClerkSocialButtons mode="signin" layout="door" />
        <button
          type="button"
          onClick={() => { setStage("email"); setError(null); }}
          data-testid="button-door-email"
          className="inline-flex h-12 w-full items-center justify-center gap-2.5 rounded-xl border-[1.5px] border-border bg-background text-[15px] font-semibold text-foreground transition-colors hover:bg-muted"
        >
          <Mail className="h-4 w-4" aria-hidden="true" />
          {t("journey.continueWithEmail")}
        </button>
      </div>

      <p className="mt-auto pt-6 text-center text-xs text-muted-foreground">
        {t("journey.termsPrefix")}{" "}
        <a href="/terms" className="underline underline-offset-2">{t("journey.terms")}</a>{" "}
        {/* Arabic "و" joins the next word ("وسياسة"); English "and" stands apart. */}
        {language === "ar" ? "و" : `${t("journey.and")} `}
        <a href="/privacy" className="underline underline-offset-2">{t("journey.privacy")}</a>
      </p>
    </JourneyFrame>
  );
}
