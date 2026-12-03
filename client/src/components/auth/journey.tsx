// Building blocks for the sign-up journey screens (approved demo, 2026-12-02):
// the frame with its progress bar, labelled fields that slide in one at a
// time, the +966 phone field, the primary button, and the code screen.
//
// Copy rules from the client apply to every string these render: headings are
// plain labels (not chatty questions), digits are 0-9, and no "·" or "…".

import { useEffect, useState, type ReactNode } from "react";
import { BidLogo } from "@/components/brand/BidLogo";
import { LanguageSwitch } from "@/components/LanguageSwitch";
import { OnboardingLeftPanelAnimation } from "@/components/OnboardingLeftPanelAnimation";
import { useForceLightMode } from "@/hooks/useForceLightMode";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Loader2 } from "lucide-react";
import { CodeInput } from "./CodeInput";
import { mmss, journeyErrorKey, getDevSmsChoice, setDevSmsChoice, type DevSmsChoice } from "@/lib/journey-api";

export type JourneyStep = 1 | 2 | 3 | 4;
const STEP_KEYS: Record<JourneyStep, string> = {
  1: "journey.step.signIn",
  2: "journey.step.account",
  3: "journey.step.company",
  4: "journey.step.offerings",
};

/**
 * Cream page, white card, logo, optional progress bar. Full-screen on phones.
 * On wide screens the brand animation panel from the older onboarding pages
 * (components/onboarding-layout.tsx) sits beside the card.
 */
export function JourneyFrame({ step, children, wide }: { step?: JourneyStep; children: ReactNode; wide?: boolean }) {
  useForceLightMode();
  const { t } = useI18n();
  return (
    <div className="surface-cream min-h-dvh bg-[#F4EDE1] lg:flex lg:h-screen lg:overflow-hidden">
      <aside
        className="relative hidden flex-shrink-0 overflow-hidden lg:flex lg:w-[440px] xl:w-[480px]"
        style={{ background: "radial-gradient(ellipse at 60% 25%, #FCE9DC 0%, #F4EDE1 68%)" }}
        aria-hidden="true"
      >
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute -left-20 top-12 h-96 w-96 rounded-full bg-[#FE3C01]/[0.07] blur-3xl" />
          <div className="absolute bottom-10 right-0 h-80 w-80 rounded-full bg-[#FE3C01]/[0.05] blur-3xl" />
          <div
            className="absolute inset-0"
            style={{ backgroundImage: "radial-gradient(circle, rgba(11,9,7,0.45) 1px, transparent 1px)", backgroundSize: "24px 24px", opacity: 0.045 }}
          />
        </div>
        <div className="relative z-10 flex h-full w-full items-center justify-center p-8 xl:p-10">
          <OnboardingLeftPanelAnimation />
        </div>
      </aside>
      {/* my-auto (not items-center) centres the card but lets a card taller than
          the screen scroll from its top; items-center cut the top off. */}
      <div className="sm:flex sm:min-h-dvh sm:justify-center sm:p-6 lg:flex-1 lg:overflow-y-auto">
      <main
        className={cn(
          "flex min-h-dvh w-full flex-col bg-background px-5 pb-6 pt-5 sm:my-auto sm:min-h-0 sm:max-h-[calc(100dvh-3rem)] sm:rounded-3xl sm:border sm:border-[#E2D9CB] sm:px-8 sm:pb-8 sm:pt-7 sm:shadow-[0_12px_40px_-20px_rgba(26,22,19,0.25)]",
          wide ? "sm:max-w-[560px]" : "sm:max-w-[440px]",
        )}
      >
        <div className="relative mb-5 flex items-center justify-center">
          <a href="/" aria-label="Bid"><BidLogo variant="orange" size={34} /></a>
          <LanguageSwitch className="absolute end-0 top-1/2 -translate-y-1/2" />
        </div>
        {step && (
          <div className="mb-5" data-testid="journey-progress">
            <div className="grid grid-cols-4 gap-1" aria-hidden="true">
              {[1, 2, 3, 4].map((n) => (
                <span key={n} className={cn("h-[5px] rounded-full", n <= step ? "bg-[#FE3C01]" : "bg-[#E2D9CB]")} />
              ))}
            </div>
            <div className="mt-1.5 flex justify-between text-xs text-muted-foreground">
              <span className="font-semibold text-foreground">{t(STEP_KEYS[step])}</span>
              <span>{t("journey.stepOf", { n: step })}</span>
            </div>
          </div>
        )}
        {/* On tablet and desktop the card never grows past the screen: the
            logo and progress bar stay put and a long step (the classification
            list) scrolls inside the card. Phones scroll the page as usual. */}
        <div className="flex flex-1 flex-col sm:-mx-2 sm:min-h-0 sm:overflow-y-auto sm:px-2">{children}</div>
      </main>
      </div>
      {import.meta.env.DEV && <DevSmsSwitch />}
    </div>
  );
}

/**
 * Local development only (never in a production build): pick whether phone
 * codes arrive as a real SMS through Authentica or appear on screen as a dev
 * code. Developer tool, so English only and outside the copy rules.
 */
function DevSmsSwitch() {
  const [choice, setChoice] = useState<DevSmsChoice>(getDevSmsChoice);
  const flip = () => {
    const next: DevSmsChoice = choice === "real" ? "dev" : "real";
    setDevSmsChoice(next);
    setChoice(next);
  };
  return (
    <button
      type="button"
      dir="ltr"
      onClick={flip}
      data-testid="dev-sms-switch"
      title="Development only. Applies to the next code you send."
      className="fixed bottom-3 left-3 z-50 flex items-center gap-2 rounded-full border border-dashed border-[#1A1613]/30 bg-white/90 px-3 py-1.5 font-mono text-[11px] text-[#1A1613] shadow-sm backdrop-blur hover:bg-white"
    >
      <span className="rounded bg-[#1A1613] px-1.5 py-0.5 text-[10px] font-bold text-white">DEV</span>
      <span>SMS code:</span>
      <span className={cn("font-bold", choice === "real" ? "text-[#FE3C01]" : "text-muted-foreground")}>
        {choice === "real" ? "real text" : "show on screen"}
      </span>
    </button>
  );
}

export function Heading({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="mb-4">
      <h1 className="text-[22px] font-bold leading-snug text-foreground">{children}</h1>
      {sub && <p className="mt-1 text-sm text-muted-foreground">{sub}</p>}
    </div>
  );
}

/** A labelled block that slides in when it first appears. */
export function Reveal({ show = true, label, hint, children, className }: { show?: boolean; label?: ReactNode; hint?: ReactNode; children: ReactNode; className?: string }) {
  if (!show) return null;
  return (
    <div className={cn("journey-reveal mb-4 flex flex-col gap-1.5", className)}>
      {label && <label className="text-sm font-semibold text-foreground">{label}</label>}
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

export const inputClass =
  "h-12 w-full rounded-xl border-[1.5px] border-border bg-background px-3.5 text-[15px] text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-[#FE3C01] disabled:opacity-60";

export function PhoneField({ value, onChange, autoFocus, invalid, onEnter }: { value: string; onChange: (v: string) => void; autoFocus?: boolean; invalid?: boolean; onEnter?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex gap-2" dir="ltr">
      <span className="flex h-12 items-center rounded-xl border-[1.5px] border-border px-3 font-mono text-[15px] text-foreground">+966</span>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); onEnter?.(); } }}
        inputMode="tel"
        autoComplete="tel-national"
        placeholder="5X XXX XXXX"
        autoFocus={autoFocus}
        aria-label={t("journey.phoneLabel")}
        aria-invalid={invalid || undefined}
        data-testid="input-phone"
        className={cn(inputClass, "font-mono", invalid && "border-destructive")}
      />
    </div>
  );
}

export function PrimaryButton({ children, busy, disabled, onClick, type = "button", className, testId }: { children: ReactNode; busy?: boolean; disabled?: boolean; onClick?: () => void; type?: "button" | "submit"; className?: string; testId?: string }) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || busy}
      data-testid={testId}
      className={cn(
        "inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#FE3C01] px-4 text-base font-semibold text-white transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
    >
      {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
      {children}
    </button>
  );
}

export function TextLink({ children, onClick, disabled, testId, className }: { children: ReactNode; onClick?: () => void; disabled?: boolean; testId?: string; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-testid={testId}
      className={cn("mx-auto mt-3 block text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground disabled:no-underline disabled:opacity-60", className)}
    >
      {children}
    </button>
  );
}

export function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return <p role="alert" className="mb-3 text-sm text-destructive" data-testid="journey-error">{error}</p>;
}

/** Bottom area: pushes the main button to the bottom of the card on phones. */
export function Footer({ children }: { children: ReactNode }) {
  return <div className="mt-auto pt-4">{children}</div>;
}

function useCountdown(seconds: number, restartKey: unknown) {
  const [left, setLeft] = useState(seconds);
  useEffect(() => {
    setLeft(seconds);
    if (seconds <= 0) return;
    const started = Date.now();
    const id = setInterval(() => {
      const remaining = seconds - Math.floor((Date.now() - started) / 1000);
      setLeft(Math.max(0, remaining));
      if (remaining <= 0) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
  }, [seconds, restartKey]);
  return left;
}

export interface CodeSent { expiresInSeconds: number; resendInSeconds: number; devCode?: string }

/** "رمز التحقق": digit boxes, a visible countdown, and resend after a minute. */
export function CodeStep({
  target,
  sent,
  onVerify,
  onResend,
  onBack,
  backLabel,
}: {
  target: string;
  sent: CodeSent;
  onVerify: (code: string) => Promise<void>;
  onResend: () => Promise<CodeSent>;
  onBack?: () => void;
  backLabel?: string;
}) {
  const { t } = useI18n();
  const [info, setInfo] = useState(sent);
  const [round, setRound] = useState(0);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const expiresIn = useCountdown(info.expiresInSeconds, round);
  const resendIn = useCountdown(info.resendInSeconds, round);

  const showError = (err: unknown) => {
    const { key, vars } = journeyErrorKey(err);
    setError(t(key, vars));
  };

  const verify = async (value = code) => {
    if (value.length !== 4 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onVerify(value);
    } catch (err) {
      showError(err);
      setCode("");
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    setResending(true);
    setError(null);
    try {
      setInfo(await onResend());
      setRound((r) => r + 1);
      setCode("");
    } catch (err) {
      showError(err);
    } finally {
      setResending(false);
    }
  };

  return (
    <>
      <Heading sub={<>{t("journey.codeSentTo")} <span dir="ltr" className="font-mono">{target}</span></>}>{t("journey.codeTitle")}</Heading>
      <div className="journey-reveal">
        <CodeInput value={code} onChange={setCode} onComplete={(v) => verify(v)} disabled={busy} invalid={!!error} autoFocus ariaLabel={t("journey.codeTitle")} />
        <p className="mt-4 text-center text-sm text-muted-foreground" data-testid="code-timer">
          {expiresIn > 0 ? <>{t("journey.codeExpiresIn")} <span dir="ltr" className="font-mono">{mmss(expiresIn)}</span></> : t("journey.codeExpired")}
        </p>
        {info.devCode && (
          <p className="mt-2 text-center text-xs text-muted-foreground" data-testid="dev-code">
            {t("journey.devCode")} <span className="font-mono">{info.devCode}</span>
          </p>
        )}
      </div>
      <Footer>
        <ErrorLine error={error} />
        <PrimaryButton onClick={() => verify()} busy={busy} disabled={code.length !== 4} testId="button-verify-code">{t("journey.confirm")}</PrimaryButton>
        <TextLink onClick={resend} disabled={resendIn > 0 || resending} testId="button-resend-code">
          {resendIn > 0 ? t("journey.resendIn", { s: resendIn }) : t("journey.resend")}
        </TextLink>
        {onBack && <TextLink onClick={onBack} testId="button-code-back" className="mt-1">{backLabel}</TextLink>}
      </Footer>
    </>
  );
}
