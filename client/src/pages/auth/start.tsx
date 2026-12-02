// The one door: /login and /signup both open it (approved demo, 2026-12-02).
// A phone number + SMS code signs a known number in and starts the journey for
// a new one. Google, LinkedIn and Slack sit underneath. There is no email
// button: email is collected inside the journey, and an older email-only
// account is reached through that email step (see /api/onboarding/email/verify).

import { useEffect, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { useAuthStore } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { ClerkSocialButtons } from "@/components/ClerkSocialButtons";
import { JourneyFrame, Heading, Reveal, PhoneField, PrimaryButton, ErrorLine, CodeStep, type CodeSent } from "@/components/auth/journey";
import { journeyRequest, applySession, journeyErrorKey, type SessionPayload } from "@/lib/journey-api";
import { normalizeSaudiMobile, formatSaudiMobile } from "@shared/signup";
import { safeReturnTo, stashReturnTo } from "@/lib/return-to";
import { attributionForSignup } from "@/lib/attribution";
import { isMarketplaceSubdomain } from "@/lib/subdomain";
import { markJustSignedIn } from "@/components/desktop-recommendation-modal";

export default function StartPage() {
  const [, setLocation] = useLocation();
  const search = useSearch();
  const { t, language } = useI18n();
  const { user, activeCompany, sessionConfirmed } = useAuthStore();

  const params = new URLSearchParams(search);
  const invitationToken = params.get("token");
  const redirectUrl = safeReturnTo(params.get("redirect"));
  const returnTo = redirectUrl ?? (invitationToken ? `/invite/${encodeURIComponent(invitationToken)}` : null);

  const [stage, setStage] = useState<"phone" | "code">("phone");
  const [raw, setRaw] = useState("");
  const [phone, setPhone] = useState<string | null>(null);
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
      <ClerkSocialButtons mode="signin" layout="door" />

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
