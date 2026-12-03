// The sign-up journey after the door (approved demo, 2026-12-02):
//
//   ② حسابك     account type, name, then the contact they didn't sign in with
//                (email for a phone sign-up, phone for Google/LinkedIn/Slack),
//                then its code
//   ③ شركتك     website → reading → confirm (logo, name, description, LinkedIn
//                and X) → CR and VAT; the company is created here
//   ④ التصنيف   what they offer (OfferingsEditor until the client's version lands)
//   welcome
//
// On every page with several fields the fields appear one at a time. What they
// type is saved to the server as they go (users.onboarding_draft), so leaving
// and coming back resumes. /onboarding?join=1 and ?addAccount=1 still open the
// older join / add-workspace page.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation } from "wouter";
import { Loader2, Check, ImagePlus } from "lucide-react";
import { SiLinkedin, SiX } from "react-icons/si";
import { useAuthStore } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  JourneyFrame, Heading, Reveal, PhoneField, PrimaryButton, TextLink, ErrorLine, Footer, CodeStep, inputClass, type CodeSent,
} from "@/components/auth/journey";
import { journeyRequest, applySession, journeyErrorKey, type SessionPayload } from "@/lib/journey-api";
import {
  normalizeSaudiMobile, formatSaudiMobile, parseSocialHandle, isValidCr, isValidSaudiVat, toWesternDigits, type OnboardingDraft,
} from "@shared/signup";
import { OfferingsEditor } from "@/components/offerings/OfferingsEditor";
import { ClerkSocialButtons } from "@/components/ClerkSocialButtons";
import { RequesterOnlyButton } from "@/components/offerings/RequesterOnlyButton";
import OnboardingChoice from "./index";

/** The individual-consultant card shows "coming soon" until the client switches it on. */
const INDIVIDUAL_COMING_SOON = true;

type Phase =
  | { name: "loading" }
  | { name: "account" }
  | { name: "addPhone" }
  | { name: "accountCode"; kind: "email" | "phone"; target: string; sent: CodeSent }
  | { name: "site" }
  | { name: "reading" }
  | { name: "confirm" }
  | { name: "legal" }
  | { name: "offerings" }
  | { name: "welcome" };

const stepOf: Record<Phase["name"], 2 | 3 | 4 | undefined> = {
  loading: undefined, account: 2, addPhone: undefined, accountCode: 2, site: 3, reading: 3, confirm: 3, legal: 3, offerings: 4, welcome: undefined,
};

function useErrorText() {
  const { t } = useI18n();
  return (err: unknown) => {
    const { key, vars } = journeyErrorKey(err);
    return t(key, vars);
  };
}

export default function OnboardingJourney() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("join") === "1" || params.get("addAccount") === "1") return <OnboardingChoice />;
  return <Journey />;
}

function Journey() {
  const [, setLocation] = useLocation();
  const { user, activeCompany } = useAuthStore();
  const { language } = useI18n();
  const [phase, setPhase] = useState<Phase>({ name: "loading" });
  const [draft, setDraft] = useState<OnboardingDraft>({});
  const [found, setFound] = useState<{ linkedin: boolean; x: boolean; fromSite: boolean }>({ linkedin: false, x: false, fromSite: false });
  const [readFailed, setReadFailed] = useState(false);
  const started = useRef(false);

  // Where to start: from the server's view of this person, so a reload resumes.
  useEffect(() => {
    if (started.current) return;
    if (!localStorage.getItem("token")) { setLocation("/login"); return; }
    if (!user) { useAuthStore.getState().checkAuth(); return; } // store still loading
    if (!user.otpVerified) { setLocation("/verify-email"); return; }
    started.current = true;
    const wantOfferings = new URLSearchParams(window.location.search).get("step") === "offerings";
    // An older account with a company but no verified phone: add one, then the dashboard.
    if (activeCompany && !user.needsEmail && user.phoneVerified === false) {
      setPhase({ name: "addPhone" });
      return;
    }
    if (activeCompany && !user.needsEmail) {
      setPhase(wantOfferings ? { name: "offerings" } : { name: "welcome" });
      if (!wantOfferings) setLocation("/dashboard");
      return;
    }
    (async () => {
      try {
        const state = await journeyRequest<{ user: any; draft: OnboardingDraft }>("GET", "/api/onboarding/state");
        const d = state.draft || {};
        setDraft(d);
        const u = state.user;
        const accountDone = !!d.accountType && (u.name || "").trim().length >= 2 && !u.needsEmail && u.phoneVerified;
        if (!accountDone) setPhase({ name: "account" });
        else if (d.crNumber || d.vatNumber) setPhase({ name: "legal" });
        else if (d.companyName) setPhase({ name: "confirm" });
        else setPhase({ name: "site" });
      } catch {
        setPhase({ name: "account" });
      }
    })();
  }, [user, activeCompany, setLocation]);

  const saveDraft = async (patch: Partial<OnboardingDraft>, name?: string) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    const res = await journeyRequest<{ user: any; draft: OnboardingDraft }>("PUT", "/api/onboarding/draft", { draft: patch, ...(name ? { name } : {}) });
    if (name) useAuthStore.setState((s) => ({ user: s.user ? { ...s.user, name: res.user.name } : s.user }));
    return res;
  };

  // An older account adding its phone isn't in the 4-step sign-up, so no step bar.
  const step = activeCompany && phase.name === "accountCode" ? undefined : stepOf[phase.name];
  let body: ReactNode = null;
  switch (phase.name) {
    case "loading":
      body = <div className="flex flex-1 items-center justify-center py-24"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>;
      break;
    case "account":
      body = <AccountStep draft={draft} saveDraft={saveDraft} onCode={(p) => setPhase(p)} onDone={() => setPhase({ name: "site" })} />;
      break;
    case "addPhone":
      body = <AddPhoneStep onCode={(p) => setPhase(p)} />;
      break;
    case "accountCode":
      body = (
        <AccountCode
          phase={phase}
          onBack={() => setPhase(activeCompany && phase.kind === "phone" ? { name: "addPhone" } : { name: "account" })}
          onDone={(goDashboard) => {
            // Someone who already has a company (an older account adding its phone) is done.
            if (goDashboard || useAuthStore.getState().activeCompany) { window.location.assign(localStorage.getItem("postOnboardingRedirect") || "/dashboard"); return; }
            if (new URLSearchParams(window.location.search).get("then") === "join") { setLocation("/onboarding?join=1"); return; }
            setPhase(draft.companyName ? { name: "confirm" } : { name: "site" });
          }}
        />
      );
      break;
    case "site":
      body = (
        <SiteStep
          initial={draft.website || ""}
          onRead={async (website) => {
            setPhase({ name: "reading" });
            setReadFailed(false);
            try {
              const r = await journeyRequest<{ website: string; name: string | null; description: string | null; logoUrl: string | null; linkedin: string | null; x: string | null }>(
                "POST", "/api/onboarding/enrich", { website, language },
              );
              setFound({ linkedin: !!r.linkedin, x: !!r.x, fromSite: true });
              await saveDraft({
                website: r.website, noWebsite: false,
                companyName: r.name || draft.companyName || "", bio: r.description || draft.bio || "",
                logoUrl: r.logoUrl || draft.logoUrl || null, linkedin: r.linkedin, x: r.x,
              }).catch(() => {});
            } catch {
              // No error wall: they fill the details in by hand on the next screen.
              setReadFailed(true);
              setFound({ linkedin: false, x: false, fromSite: false });
              await saveDraft({ website, noWebsite: false }).catch(() => {});
            }
            setPhase({ name: "confirm" });
          }}
          onNoWebsite={async () => {
            setFound({ linkedin: false, x: false, fromSite: false });
            setReadFailed(false);
            await saveDraft({ website: null, noWebsite: true }).catch(() => {});
            setPhase({ name: "confirm" });
          }}
        />
      );
      break;
    case "reading":
      body = <ReadingStep />;
      break;
    case "confirm":
      body = (
        <ConfirmStep
          draft={draft}
          found={found}
          readFailed={readFailed}
          onBack={() => setPhase({ name: "site" })}
          onDone={async (patch) => { await saveDraft(patch); setPhase({ name: "legal" }); }}
        />
      );
      break;
    case "legal":
      body = (
        <LegalStep
          draft={draft}
          saveDraft={saveDraft}
          onBack={() => setPhase({ name: "confirm" })}
          onCreated={() => {
            window.history.replaceState(null, "", "/onboarding?step=offerings");
            setPhase({ name: "offerings" });
          }}
        />
      );
      break;
    case "offerings":
      body = <OfferingsStep onDone={() => setPhase({ name: "welcome" })} />;
      break;
    case "welcome":
      body = <WelcomeStep />;
      break;
  }

  return <JourneyFrame step={step} wide={phase.name === "offerings"}>{body}</JourneyFrame>;
}

// ===================================================================== ② account

function AccountStep({
  draft, saveDraft, onCode, onDone,
}: {
  draft: OnboardingDraft;
  saveDraft: (patch: Partial<OnboardingDraft>, name?: string) => Promise<unknown>;
  onCode: (p: Extract<Phase, { name: "accountCode" }>) => void;
  onDone: () => void;
}) {
  const { t, language } = useI18n();
  const [, setLocation] = useLocation();
  const errorText = useErrorText();
  const { user } = useAuthStore();
  const needsEmail = !!user?.needsEmail;
  const needsPhone = !needsEmail && !user?.phoneVerified;
  const contactNeeded = needsEmail || needsPhone;

  const [type, setType] = useState<"company" | "individual" | null>(draft.accountType ?? null);
  const [name, setName] = useState(user?.name || "");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  // How many groups show: 1 type, 2 name, 3 contact.
  const [shown, setShown] = useState(type ? (user?.name ? (contactNeeded ? 3 : 2) : 2) : 1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const contactRef = useRef<HTMLInputElement>(null);
  const total = contactNeeded ? 3 : 2;

  const pick = (v: "company" | "individual") => {
    if (v === "individual" && INDIVIDUAL_COMING_SOON) return;
    setType(v);
    setError(null);
    if (shown < 2) { setShown(2); setTimeout(() => nameRef.current?.focus(), 50); }
  };

  const advance = async () => {
    setError(null);
    if (shown === 1) {
      if (!type) return pick("company");
      setShown(2);
      return;
    }
    if (shown === 2) {
      if (name.trim().length < 2) { setError(t("journey.err.nameRequired")); return; }
      if (contactNeeded) { setShown(3); setTimeout(() => contactRef.current?.focus(), 50); return; }
    }
    // Last group: save, then send the code (or move on when nothing is missing).
    setBusy(true);
    try {
      await saveDraft({ accountType: type || "company" }, name.trim());
      if (needsEmail) {
        const res = await journeyRequest<CodeSent & { email: string }>("POST", "/api/onboarding/email/send", { email, language });
        onCode({ name: "accountCode", kind: "email", target: res.email, sent: res });
      } else if (needsPhone) {
        const normalized = normalizeSaudiMobile(phone);
        if (!normalized) { setError(t("journey.err.invalidPhone")); return; }
        const res = await journeyRequest<CodeSent & { phone: string }>("POST", "/api/auth/phone/send", { phone: normalized, language });
        onCode({ name: "accountCode", kind: "phone", target: res.phone, sent: res });
      } else {
        onDone();
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const last = shown >= total;
  return (
    <>
      <Heading>{t("journey.accountTitle")}</Heading>
      <Reveal label={t("journey.accountType")}>
        <div className="grid grid-cols-2 gap-2.5" role="radiogroup" aria-label={t("journey.accountType")}>
          <TypeCard selected={type === "company"} onClick={() => pick("company")} title={t("journey.typeCompany")} desc={t("journey.typeCompanyDesc")} testId="card-type-company" />
          <TypeCard selected={type === "individual"} onClick={() => pick("individual")} title={t("journey.typeIndividual")} desc={t("journey.typeIndividualDesc")} disabled={INDIVIDUAL_COMING_SOON} badge={INDIVIDUAL_COMING_SOON ? t("journey.comingSoon") : undefined} testId="card-type-individual" />
        </div>
      </Reveal>
      <Reveal show={shown >= 2} label={t("journey.nameLabel")}>
        <input ref={nameRef} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); advance(); } }} autoComplete="name" className={inputClass} data-testid="input-name" />
      </Reveal>
      {needsEmail && (
        <Reveal show={shown >= 3} label={t("journey.emailLabel")} hint={t("journey.emailHint")}>
          <input ref={contactRef} value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); advance(); } }} type="email" inputMode="email" autoComplete="email" dir="ltr" placeholder="name@company.sa" className={cn(inputClass, "font-mono text-left")} data-testid="input-email" />
        </Reveal>
      )}
      {needsEmail && shown >= 3 && (
        // Instead of typing an email: the Google/LinkedIn/Slack account's
        // email is added to this phone account (ClerkCallback, link mode).
        <div className="mt-4" data-testid="link-social-accounts">
          <div className="mb-3 flex items-center gap-3 text-xs text-muted-foreground" aria-hidden="true">
            <span className="h-px flex-1 bg-border" />
            {t("journey.orConnectAccount")}
            <span className="h-px flex-1 bg-border" />
          </div>
          <ClerkSocialButtons
            mode="signin"
            layout="door"
            link
            beforeRedirect={async () => {
              setError(null);
              if (name.trim().length < 2) { setError(t("journey.err.nameRequired")); return false; }
              try {
                await saveDraft({ accountType: type || "company" }, name.trim());
                return true;
              } catch (err) {
                setError(errorText(err));
                return false;
              }
            }}
          />
        </div>
      )}
      {needsPhone && (
        <Reveal show={shown >= 3} label={t("journey.phoneLabel")}>
          <PhoneField value={phone} onChange={setPhone} onEnter={advance} />
        </Reveal>
      )}
      <Footer>
        <ErrorLine error={error} />
        <PrimaryButton onClick={advance} busy={busy} testId="button-account-next">
          {last ? (contactNeeded ? t("journey.sendCode") : t("journey.next")) : t("journey.next")}
        </PrimaryButton>
        <TextLink
          testId="link-join-company"
          onClick={() => {
            // Joining still needs a confirmed contact; finish this page first, then go.
            if (contactNeeded) { window.history.replaceState(null, "", "/onboarding?then=join"); setError(t("journey.joinAfterAccount")); return; }
            setLocation("/onboarding?join=1");
          }}
        >
          {t("journey.joinCompany")}
        </TextLink>
      </Footer>
    </>
  );
}

function TypeCard({ selected, onClick, title, desc, disabled, badge, testId }: { selected: boolean; onClick: () => void; title: string; desc: string; disabled?: boolean; badge?: string; testId: string }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-disabled={disabled || undefined}
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "relative flex flex-col items-center gap-1 rounded-2xl border-[1.5px] px-2 py-3.5 text-center transition-colors",
        selected ? "border-2 border-[#FE3C01]" : "border-border hover:border-[#FE3C01]/50",
        disabled && "cursor-not-allowed opacity-60 hover:border-border",
      )}
    >
      {badge && <span className="absolute -top-2.5 rounded-full bg-[#FE3C01] px-2 py-0.5 text-[11px] font-semibold text-white">{badge}</span>}
      <span className="text-[15px] font-bold text-foreground">{title}</span>
      <span className="text-xs leading-5 text-muted-foreground">{desc}</span>
    </button>
  );
}

/** An older account with a company but no verified phone adds one before the dashboard. */
function AddPhoneStep({ onCode }: { onCode: (p: Extract<Phase, { name: "accountCode" }>) => void }) {
  const { t, language } = useI18n();
  const errorText = useErrorText();
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const normalized = normalizeSaudiMobile(phone);
    if (!normalized) { setError(t("journey.err.invalidPhone")); return; }
    setBusy(true);
    setError(null);
    try {
      const res = await journeyRequest<CodeSent & { phone: string }>("POST", "/api/auth/phone/send", { phone: normalized, language });
      onCode({ name: "accountCode", kind: "phone", target: res.phone, sent: res });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Heading sub={t("journey.addPhoneSub")}>{t("journey.addPhoneTitle")}</Heading>
      <Reveal label={t("journey.phoneLabel")}>
        <PhoneField value={phone} onChange={(v) => { setPhone(v); setError(null); }} autoFocus invalid={!!error} onEnter={submit} />
      </Reveal>
      <Footer>
        <ErrorLine error={error} />
        <PrimaryButton onClick={submit} busy={busy} testId="button-add-phone">{t("journey.sendCode")}</PrimaryButton>
      </Footer>
    </>
  );
}

function AccountCode({ phase, onBack, onDone }: { phase: Extract<Phase, { name: "accountCode" }>; onBack: () => void; onDone: (goDashboard: boolean) => void }) {
  const { t, language } = useI18n();
  const isEmail = phase.kind === "email";
  return (
    <CodeStep
      target={isEmail ? phase.target : formatSaudiMobile(phase.target)}
      sent={phase.sent}
      onBack={onBack}
      backLabel={isEmail ? t("journey.changeEmail") : t("journey.changeNumber")}
      onResend={() =>
        isEmail
          ? journeyRequest("POST", "/api/onboarding/email/send", { email: phase.target, language })
          : journeyRequest("POST", "/api/auth/phone/send", { phone: phase.target, language })
      }
      onVerify={async (code) => {
        if (isEmail) {
          const res = await journeyRequest<any>("POST", "/api/onboarding/email/verify", { code, language });
          if (res.mode === "merged") {
            // The email belongs to an older account: they are now signed in to it.
            applySession(res as SessionPayload);
            onDone(!!res.activeCompany);
            return;
          }
          useAuthStore.setState((s) => ({ user: s.user ? { ...s.user, ...res.user } : res.user }));
        } else {
          const res = await journeyRequest<SessionPayload>("POST", "/api/auth/phone/verify", { phone: phase.target, code, language });
          applySession(res);
        }
        onDone(false);
      }}
    />
  );
}

// ===================================================================== ③ company

function SiteStep({ initial, onRead, onNoWebsite }: { initial: string; onRead: (website: string) => void; onNoWebsite: () => void }) {
  const { t } = useI18n();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    const v = value.trim();
    if (!/^(https?:\/\/)?[^\s/.]+\.[^\s]{2,}$/i.test(v)) { setError(t("journey.err.invalidWebsite")); return; }
    onRead(v);
  };
  return (
    <>
      <Heading sub={t("journey.siteSub")}>{t("journey.siteTitle")}</Heading>
      <Reveal>
        <input
          value={value}
          onChange={(e) => { setValue(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } }}
          inputMode="url"
          autoComplete="url"
          dir="ltr"
          placeholder="company.sa"
          autoFocus
          aria-label={t("journey.siteTitle")}
          className={cn(inputClass, "font-mono text-left")}
          data-testid="input-website"
        />
      </Reveal>
      <Footer>
        <ErrorLine error={error} />
        <PrimaryButton onClick={submit} testId="button-site-next">{t("journey.next")}</PrimaryButton>
        <TextLink onClick={onNoWebsite} testId="link-no-website">{t("journey.noWebsite")}</TextLink>
      </Footer>
    </>
  );
}

function ReadingStep() {
  const { t } = useI18n();
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-5 py-24 text-center" role="status" data-testid="reading-site">
      <span className="h-11 w-11 animate-spin rounded-full border-4 border-[#E2D9CB] border-t-[#FE3C01] motion-reduce:animate-none" aria-hidden="true" />
      <p className="text-xl font-bold text-foreground">{t("journey.reading")}</p>
    </div>
  );
}

function ConfirmStep({
  draft, found, readFailed, onBack, onDone,
}: {
  draft: OnboardingDraft;
  found: { linkedin: boolean; x: boolean; fromSite: boolean };
  readFailed: boolean;
  onBack: () => void;
  onDone: (patch: Partial<OnboardingDraft>) => Promise<void>;
}) {
  const { t, language } = useI18n();
  const errorText = useErrorText();
  const fromSite = found.fromSite;
  const [shown, setShown] = useState(1);
  const [name, setName] = useState(draft.companyName || "");
  const [logoUrl, setLogoUrl] = useState<string | null>(draft.logoUrl || null);
  const [bio, setBio] = useState(draft.bio || "");
  const [linkedin, setLinkedin] = useState(draft.linkedin || "");
  const [x, setX] = useState(draft.x || "");
  const [uploading, setUploading] = useState(false);
  const [writing, setWriting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const uploadLogo = async (file: File) => {
    setUploading(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/onboarding/logo", { method: "POST", headers: { Authorization: `Bearer ${localStorage.getItem("token")}` }, body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "upload failed");
      setLogoUrl(data.url);
    } catch {
      setError(t("journey.err.logoUpload"));
    } finally {
      setUploading(false);
    }
  };

  const describe = async () => {
    if (name.trim().length < 2) { setError(t("journey.err.companyNameRequired")); return; }
    setWriting(true);
    setError(null);
    try {
      const res = await journeyRequest<{ description: string }>("POST", "/api/onboarding/describe", { name: name.trim(), current: bio || null, language });
      setBio(res.description);
    } catch (err) {
      setError((err as any)?.code === "AI_UNAVAILABLE" ? t("journey.err.aiUnavailable") : errorText(err));
    } finally {
      setWriting(false);
    }
  };

  const advance = async () => {
    setError(null);
    if (shown === 1) {
      if (!logoUrl) { setError(t("journey.err.logoRequired")); return; }
      if (name.trim().length < 2) { setError(t("journey.err.companyNameRequired")); return; }
      setShown(2);
      return;
    }
    if (shown === 2) {
      if (bio.trim().length < 10) { setError(t("journey.err.bioRequired")); return; }
      setShown(3);
      return;
    }
    const li = linkedin.trim() ? parseSocialHandle("linkedin", linkedin) : null;
    const xh = x.trim() ? parseSocialHandle("x", x) : null;
    if (linkedin.trim() && !li) { setError(t("journey.err.linkedinInvalid")); return; }
    if (x.trim() && !xh) { setError(t("journey.err.xInvalid")); return; }
    setBusy(true);
    try {
      await onDone({ companyName: name.trim(), logoUrl, bio: bio.trim(), linkedin: li, x: xh });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Heading sub={readFailed ? t("journey.readFailed") : undefined}>{fromSite ? t("journey.confirmTitle") : t("journey.companyInfoTitle")}</Heading>
      <Reveal>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className={cn(
              "relative flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl text-xs font-semibold",
              logoUrl ? "border border-border bg-white" : "border-[1.5px] border-dashed border-[#E2D9CB] text-muted-foreground",
            )}
            aria-label={logoUrl ? t("journey.changeLogo") : t("journey.addLogo")}
            data-testid="button-logo"
          >
            {uploading ? <Loader2 className="h-5 w-5 animate-spin" /> : logoUrl ? <img src={logoUrl} alt="" className="h-full w-full object-contain p-1" /> : <ImagePlus className="h-5 w-5" aria-hidden="true" />}
          </button>
          <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadLogo(f); e.target.value = ""; }} />
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("journey.companyName")} aria-label={t("journey.companyName")} className={inputClass} data-testid="input-company-name" />
        </div>
        {!logoUrl && <p className="text-xs text-muted-foreground">{t("journey.logoHint")}</p>}
      </Reveal>
      <Reveal show={shown >= 2}>
        <textarea
          value={bio}
          onChange={(e) => setBio(e.target.value)}
          rows={3}
          placeholder={t("journey.bioPlaceholder")}
          aria-label={t("journey.bioPlaceholder")}
          className={cn(inputClass, "h-auto resize-none py-2.5 leading-6")}
          data-testid="input-bio"
        />
        <button type="button" onClick={describe} disabled={writing} className="inline-flex items-center gap-1.5 self-start text-sm font-semibold text-[#FE3C01] disabled:opacity-60" data-testid="button-write-bio">
          {writing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          {bio.trim() ? t("journey.rewriteBio") : t("journey.writeBio")}
        </button>
      </Reveal>
      <Reveal show={shown >= 3} label={<>{t("journey.socialTitle")} <span className="font-normal text-muted-foreground">{t("journey.optional")}</span></>}>
        <SocialRow network="linkedin" value={linkedin} onChange={setLinkedin} foundOnSite={fromSite && found.linkedin && !!draft.linkedin} />
        <SocialRow network="x" value={x} onChange={setX} foundOnSite={fromSite && found.x && !!draft.x} />
        <p className="text-xs text-muted-foreground">{t("journey.socialHint")}</p>
        <div className="flex gap-4 text-xs font-semibold">
          <a href="https://www.linkedin.com" target="_blank" rel="noopener noreferrer" className="whitespace-nowrap text-[#FE3C01] underline underline-offset-2">{t("journey.openLinkedIn")}</a>
          <a href="https://x.com" target="_blank" rel="noopener noreferrer" className="whitespace-nowrap text-[#FE3C01] underline underline-offset-2">{t("journey.openX")}</a>
        </div>
      </Reveal>
      <Footer>
        <ErrorLine error={error} />
        <PrimaryButton onClick={advance} busy={busy} testId="button-confirm-next">
          {shown >= 3 ? (fromSite ? t("journey.infoCorrect") : t("journey.next")) : t("journey.next")}
        </PrimaryButton>
        <TextLink onClick={onBack} testId="link-back-site">{t("journey.back")}</TextLink>
      </Footer>
    </>
  );
}

/** One LinkedIn/X row: found on their site (with "تغيير"), or a field for the account name with "لصق". */
function SocialRow({ network, value, onChange, foundOnSite }: { network: "linkedin" | "x"; value: string; onChange: (v: string) => void; foundOnSite: boolean }) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(!foundOnSite || !value);
  const [pasted, setPasted] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const prefix = network === "linkedin" ? "company/" : "x.com/";
  const Logo = network === "linkedin" ? SiLinkedin : SiX;
  const logo = (
    <span className={cn("flex h-6 w-6 shrink-0 items-center justify-center rounded-md", network === "linkedin" ? "bg-[#0A66C2]" : "bg-black")} aria-hidden="true">
      <Logo className="h-3.5 w-3.5 text-white" />
    </span>
  );

  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      const handle = parseSocialHandle(network, text);
      if (handle) { onChange(handle); setPasted(true); return; }
    } catch { /* clipboard blocked: let them paste by hand */ }
    inputRef.current?.focus();
  };

  if (!editing) {
    return (
      <div className="journey-reveal flex items-center gap-2.5 rounded-xl border-[1.5px] border-border px-3 py-2" data-testid={`social-${network}-found`}>
        {logo}
        <div className="min-w-0 flex-1 leading-tight">
          <p dir="ltr" className="truncate text-end font-mono text-sm font-semibold text-foreground rtl:text-right ltr:text-left">{prefix}{value}</p>
          <p className="text-xs text-muted-foreground">{t("journey.foundOnSite")}</p>
        </div>
        <button type="button" onClick={() => { setEditing(true); setTimeout(() => { inputRef.current?.focus(); inputRef.current?.select(); }, 30); }} className="shrink-0 rounded-full border-[1.5px] border-foreground px-3 py-0.5 text-[13px] font-semibold" data-testid={`button-change-${network}`}>
          {t("journey.change")}
        </button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 rounded-xl border-[1.5px] border-border px-2.5 focus-within:border-[#FE3C01]" data-testid={`social-${network}-field`}>
      {logo}
      <label className="flex min-w-0 flex-1 items-center font-mono text-[14px]" dir="ltr">
        <span className="shrink-0 text-muted-foreground">{prefix}</span>
        <input
          ref={inputRef}
          value={value}
          onChange={(e) => { setPasted(false); onChange(parseSocialHandle(network, e.target.value) ?? e.target.value.trim()); }}
          placeholder={t("journey.accountName")}
          aria-label={network === "linkedin" ? t("journey.linkedinAria") : t("journey.xAria")}
          className="min-w-0 flex-1 bg-transparent py-2.5 text-foreground outline-none placeholder:font-sans placeholder:text-muted-foreground"
          data-testid={`input-${network}`}
        />
      </label>
      {pasted && value ? (
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-[var(--state-won)]/10 px-2 py-0.5 text-xs font-semibold text-[var(--state-won)]"><Check className="h-3 w-3" />{t("journey.done")}</span>
      ) : (
        <button type="button" onClick={paste} className="shrink-0 rounded-full border-[1.5px] border-foreground px-3 py-0.5 text-[13px] font-semibold" data-testid={`button-paste-${network}`}>
          {t("journey.paste")}
        </button>
      )}
    </div>
  );
}

function LegalStep({ draft, saveDraft, onBack, onCreated }: { draft: OnboardingDraft; saveDraft: (patch: Partial<OnboardingDraft>) => Promise<unknown>; onBack: () => void; onCreated: () => void }) {
  const { t } = useI18n();
  const errorText = useErrorText();
  const [, setLocation] = useLocation();
  const [shown, setShown] = useState(draft.crNumber ? 2 : 1);
  const [cr, setCr] = useState(draft.crNumber || "");
  const [vat, setVat] = useState(draft.vatNumber || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [crTaken, setCrTaken] = useState(false);
  const vatRef = useRef<HTMLInputElement>(null);
  const digits = (v: string, max: number) => toWesternDigits(v).replace(/\D/g, "").slice(0, max);

  const advance = async () => {
    setError(null);
    setCrTaken(false);
    if (!isValidCr(cr)) { setError(t("journey.err.invalidCr")); return; }
    if (shown === 1) { setShown(2); setTimeout(() => vatRef.current?.focus(), 50); saveDraft({ crNumber: cr }).catch(() => {}); return; }
    if (vat && !isValidSaudiVat(vat)) { setError(t("journey.err.invalidVat")); return; }
    setBusy(true);
    try {
      await saveDraft({ crNumber: cr, vatNumber: vat });
      const res = await journeyRequest<{ token: string }>("POST", "/api/companies", {
        name: draft.companyName,
        accountType: "company",
        crNumber: cr,
        vatNumber: vat || undefined,
        logoUrl: draft.logoUrl || undefined,
        bio: draft.bio || undefined,
        websiteUrl: draft.website || undefined,
        vendorIntent: "vendor",
        socialLinks: { linkedin: draft.linkedin || null, x: draft.x || null },
      });
      localStorage.setItem("token", res.token);
      await useAuthStore.getState().checkAuth();
      onCreated();
    } catch (err) {
      if ((err as any)?.code === "CR_TAKEN") setCrTaken(true);
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Heading sub={t("journey.legalSub")}>{t("journey.legalTitle")}</Heading>
      <Reveal label={t("journey.crLabel")} hint={t("journey.crHint")}>
        <input value={cr} onChange={(e) => setCr(digits(e.target.value, 10))} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); advance(); } }} inputMode="numeric" dir="ltr" autoFocus placeholder="7012345678" className={cn(inputClass, "font-mono text-left")} data-testid="input-cr" />
      </Reveal>
      <Reveal show={shown >= 2} label={<>{t("journey.vatLabel")} <span className="font-normal text-muted-foreground">{t("journey.optional")}</span></>} hint={t("journey.vatHint")}>
        <input ref={vatRef} value={vat} onChange={(e) => setVat(digits(e.target.value, 15))} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); advance(); } }} inputMode="numeric" dir="ltr" placeholder="3XXXXXXXXXXXXX3" className={cn(inputClass, "font-mono text-left")} data-testid="input-vat" />
      </Reveal>
      <Footer>
        <ErrorLine error={error} />
        {crTaken && <TextLink onClick={() => setLocation("/onboarding?join=1")} className="mb-3 mt-0">{t("journey.joinCompany")}</TextLink>}
        <PrimaryButton onClick={advance} busy={busy} testId="button-legal-next">{t("journey.next")}</PrimaryButton>
        <TextLink onClick={onBack} testId="link-back-confirm">{t("journey.back")}</TextLink>
      </Footer>
    </>
  );
}

// ===================================================================== ④ + welcome

function OfferingsStep({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const { activeCompany } = useAuthStore();
  if (!activeCompany) return null;
  return (
    <>
      <Heading sub={t("journey.offeringsSub")}>{t("journey.offeringsTitle")}</Heading>
      <OfferingsEditor
        companyId={activeCompany.id}
        mode="onboarding"
        hideIntro
        layout="picker"
        onSaved={() => onDone()}
        footerExtra={<RequesterOnlyButton companyId={activeCompany.id} onDone={onDone} />}
      />
    </>
  );
}

function WelcomeStep() {
  const { t } = useI18n();
  const { user, activeCompany } = useAuthStore();
  const logo = activeCompany?.profile?.logoUrl;
  const go = () => {
    const next = localStorage.getItem("postOnboardingRedirect");
    localStorage.removeItem("postOnboardingRedirect");
    window.location.assign(next && next.startsWith("/") && !next.startsWith("//") ? next : "/dashboard");
  };
  return (
    <>
      <div className="flex flex-1 flex-col items-center justify-center gap-5 py-10 text-center" data-testid="journey-welcome">
        <span className="h-11 w-11 rounded-full bg-[#FE3C01]" aria-hidden="true" />
        <h1 className="text-[22px] font-bold text-foreground">{t("journey.welcomeTitle", { name: user?.name || "" })}</h1>
        {activeCompany && (
          <div className="flex items-center gap-3 rounded-2xl border border-border px-4 py-3 text-start">
            {logo ? <img src={logo} alt="" className="h-12 w-12 rounded-xl border border-border bg-white object-contain p-1" /> : <span className="h-12 w-12 rounded-xl bg-[#1A1613]" />}
            <div>
              <p className="font-bold text-foreground">{activeCompany.name}</p>
              <p className="text-sm text-muted-foreground">{t("journey.profileReady")}</p>
            </div>
          </div>
        )}
      </div>
      <Footer>
        <PrimaryButton onClick={go} testId="button-start-now">{t("journey.startNow")}</PrimaryButton>
      </Footer>
    </>
  );
}
