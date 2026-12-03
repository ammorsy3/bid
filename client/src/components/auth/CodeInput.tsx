// One box per digit. Typing moves to the next box, backspace to the previous,
// and pasting (or the phone's SMS autofill) fills all boxes at once. Arabic
// digits are accepted and shown as 0-9.

import { useEffect, useRef } from "react";
import { toWesternDigits } from "@shared/signup";
import { cn } from "@/lib/utils";

interface Props {
  length?: number;
  value: string;
  onChange: (value: string) => void;
  onComplete?: (value: string) => void;
  disabled?: boolean;
  invalid?: boolean;
  autoFocus?: boolean;
  ariaLabel: string;
}

export function CodeInput({ length = 4, value, onChange, onComplete, disabled, invalid, autoFocus, ariaLabel }: Props) {
  const refs = useRef<(HTMLInputElement | null)[]>([]);

  useEffect(() => {
    if (autoFocus) refs.current[0]?.focus();
  }, [autoFocus]);

  const set = (next: string) => {
    const clean = toWesternDigits(next).replace(/\D/g, "").slice(0, length);
    onChange(clean);
    if (clean.length === length) onComplete?.(clean);
    return clean;
  };

  const handleInput = (i: number, raw: string) => {
    const digits = toWesternDigits(raw).replace(/\D/g, "");
    if (!digits) return;
    // A paste or autofill into any box fills from that box on.
    const next = (value.slice(0, i) + digits).slice(0, length);
    const clean = set(next);
    refs.current[Math.min(clean.length, length - 1)]?.focus();
  };

  const handleKey = (i: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace") {
      e.preventDefault();
      if (value[i]) set(value.slice(0, i) + value.slice(i + 1));
      else if (i > 0) {
        set(value.slice(0, i - 1) + value.slice(i));
        refs.current[i - 1]?.focus();
      }
    } else if (e.key === "ArrowLeft" && i > 0) refs.current[i - 1]?.focus();
    else if (e.key === "ArrowRight" && i < length - 1) refs.current[i + 1]?.focus();
  };

  return (
    <div className="flex justify-center gap-2.5" dir="ltr" role="group" aria-label={ariaLabel}>
      {Array.from({ length }, (_, i) => (
        <input
          key={i}
          ref={(el) => { refs.current[i] = el; }}
          value={value[i] ?? ""}
          onChange={(e) => handleInput(i, e.target.value)}
          onKeyDown={(e) => handleKey(i, e)}
          onFocus={(e) => e.target.select()}
          inputMode="numeric"
          autoComplete={i === 0 ? "one-time-code" : "off"}
          maxLength={length}
          disabled={disabled}
          aria-label={`${ariaLabel} ${i + 1}`}
          data-testid={`code-digit-${i}`}
          className={cn(
            "h-14 w-12 rounded-xl border-[1.5px] bg-background text-center font-mono text-2xl text-foreground outline-none transition-colors",
            "focus:border-[#FE3C01] disabled:opacity-60",
            invalid ? "border-destructive" : value[i] ? "border-[#FE3C01]" : "border-border",
          )}
        />
      ))}
    </div>
  );
}
