import { useEffect } from "react";
import { useLocation } from "wouter";
import { useAuthStore } from "@/lib/auth";
import { useToast } from "@/hooks/use-toast";
import { useI18n } from "@/lib/i18n";
import Dashboard from "@/pages/Dashboard";

// Buyer-only dashboard routes: individuals don't source vendors or own RFPs,
// so a direct URL to these should bounce them back rather than render an
// empty/broken tab.
const BUYER_ONLY_ROUTES = ["/rfps", "/vendors"];

// Individuals must finish creating their public profile before they can reach
// the dashboard. onboardingState flips to 'completed' when they first save
// their profile. Gating here (rather than inside Dashboard) keeps Dashboard's
// hooks from running partially, and avoids flashing the dashboard before the
// redirect. This also blocks skipping the step via a direct /dashboard URL.
export default function DashboardGuard() {
  const activeCompany = useAuthStore((s) => s.activeCompany);
  const user = useAuthStore((s) => s.user);
  const [location, setLocation] = useLocation();
  const { toast } = useToast();
  const { t } = useI18n();

  const isIndividual = (activeCompany as any)?.accountType === "individual";
  const needsProfileSetup = isIndividual && (activeCompany as any)?.onboardingState !== "completed";
  const isBuyerOnlyRoute = isIndividual && BUYER_ONLY_ROUTES.includes(location);

  // Every account signs in with a verified mobile number now. An older one
  // without it adds it first (the journey's "add your mobile number" page).
  // Strictly false: a user saved before this field existed is undefined until
  // /api/auth/me refreshes it.
  const needsPhone = user?.phoneVerified === false;

  const redirectTo = needsPhone
    ? "/onboarding"
    : needsProfileSetup
    ? "/onboarding/individual-profile"
    : isBuyerOnlyRoute
      ? "/dashboard"
      : null;

  useEffect(() => {
    if (!redirectTo) return;
    if (isBuyerOnlyRoute && !needsProfileSetup && !needsPhone) {
      toast({
        title: t("dashboard.individualRestrictedTitle"),
        description: t("dashboard.individualRestrictedDesc"),
      });
    }
    setLocation(redirectTo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [redirectTo, setLocation]);

  if (redirectTo) return null;
  return <Dashboard />;
}
