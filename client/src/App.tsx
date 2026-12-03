import { useEffect, useMemo } from "react";
import { Router, Route, Switch, Redirect } from "wouter";
import { QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider as AriaI18nProvider } from "react-aria-components";
import { DirectionProvider as RadixDirectionProvider } from "@radix-ui/react-direction";
import { queryClient } from "@/lib/queryClient";
import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/react";
import { Toaster } from "@/components/ui/toaster";
import { NavigationProgress } from "@/components/ui/navigation-progress";
import { ScrollToTopOnNavigate } from "@/components/scroll-to-top";
import { DesktopRecommendationModal } from "@/components/desktop-recommendation-modal";
import { RequireVerified } from "@/components/RequireVerified";
import { I18nProvider, useI18n } from "@/lib/i18n";
import { useAuthStore } from "@/lib/auth";
import { withViewTransitionNav } from "@/lib/view-transition";
import Dashboard from "@/pages/Dashboard";
import DashboardGuard from "@/pages/DashboardGuard";
import Login from "@/pages/login";
import StartPage from "@/pages/auth/start";
import OnboardingJourney from "@/pages/onboarding/journey";
import Register from "@/pages/register";
import ResetPassword from "@/pages/reset-password";
import VerifyEmail from "@/pages/verify-email";
import CompanyBasics from "@/pages/onboarding/company-basics";
import IndividualBasics from "@/pages/onboarding/individual-basics";
import TeamBasics from "@/pages/onboarding/team-basics";
import TeamInviteOnboarding from "@/pages/onboarding/team-invite";
import OnboardingOfferings from "@/pages/onboarding/offerings";
import AdminDashboard from "@/pages/AdminDashboard";
import AdminVendors from "@/pages/AdminVendors";
import TenderDetails from "@/pages/tender-details";
import RfqPricingPage from "@/pages/RfqPricingPage";
import TenderEditPage from "@/pages/TenderEditPage";
import TenderCreateChoice from "@/pages/TenderCreateChoice";
import TenderTitleStep from "@/pages/TenderTitleStep";
import TenderStartMethodStep from "@/pages/TenderStartMethodStep";
import TenderProjectScopeStep from "@/pages/TenderProjectScopeStep";
import TenderAIBudgetStep from "@/pages/TenderAIBudgetStep";
import TenderSubmissionProcessStep from "@/pages/TenderSubmissionProcessStep";
import TenderEvaluationCriteriaStep from "@/pages/TenderEvaluationCriteriaStep";
import TenderVendorRequirementsStep from "@/pages/TenderVendorRequirementsStep";
import TenderBriefStep from "@/pages/TenderBriefStep";
import TenderFormBuilder from "@/pages/TenderFormBuilder";
import TenderFormFill from "@/pages/TenderFormFill";
import TenderReview from "@/pages/TenderReview";
import TenderAICopilot from "@/pages/TenderAICopilot";
import TenderInviteLink from "@/pages/TenderInviteLink";
import TeamInvite from "@/pages/team-invite";
import TractionLink from "@/pages/TractionLink";
import TractionLinkEditor from "@/pages/TractionLinkEditor";
import Landing from "@/pages/Landing";
import Pricing from "@/pages/Pricing";
import ContactSales from "@/pages/ContactSales";
import Settings from "@/pages/Settings";
import SettingsIntegrations from "@/pages/SettingsIntegrations";
import SettingsOfferings from "@/pages/SettingsOfferings";
import DocsPage from "@/pages/docs/DocsPage";
import CompanyProfilePage from "@/pages/CompanyProfilePage";
import CompanyProfileEditor from "@/pages/CompanyProfileEditor";
import ProfileEditorRouter from "@/pages/ProfileEditorRouter";
import IndividualProfileEditor from "@/pages/IndividualProfileEditor";
import JoinByCode from "@/pages/JoinByCode";
import Marketplace from "@/pages/Marketplace";
import AdminMarketplace from "@/pages/AdminMarketplace";
import AdminAwards from "@/pages/AdminAwards";
import AdminUsers from "@/pages/AdminUsers";
import AdminAuditLogs from "@/pages/AdminAuditLogs";
import AdminErrors from "@/pages/AdminErrors";
import AdminNotifications from "@/pages/AdminNotifications";
import AdminJoinRequests from "@/pages/AdminJoinRequests";
import AdminCampaigns from "@/pages/AdminCampaigns";
import AdminCheckouts from "@/pages/AdminCheckouts";
import AdminContactSales from "@/pages/AdminContactSales";
import Upgrade from "@/pages/Upgrade";
import { UpgradeDialog } from "@/components/billing/UpgradeDialog";
import { RequirePlan } from "@/components/billing/RequirePlan";
import ClerkCallback from "@/pages/ClerkCallback";
import Terms from "@/pages/Terms";
import Privacy from "@/pages/Privacy";
import Cookies from "@/pages/Cookies";
import GettingStarted from "@/pages/GettingStarted";
import FAQ from "@/pages/FAQ";
import NotFound from "@/pages/not-found";

import { isMarketplaceSubdomain } from "@/lib/subdomain";
import { captureAttribution } from "@/lib/attribution";

// react-aria's date pickers default to the Hijri calendar for Arabic locales;
// force Gregorian regardless of language so dates never render as Hijri.
// Radix UI (Select, DropdownMenu, Tabs, etc. — most of client/src/components/ui)
// doesn't read the page's dir="rtl"; without this provider every one of those
// menus lays out left-to-right even on Arabic pages.
function AriaLocaleProvider({ children }: { children: React.ReactNode }) {
  const { language } = useI18n();
  return (
    <RadixDirectionProvider dir={language === "ar" ? "rtl" : "ltr"}>
      <AriaI18nProvider locale={language === "ar" ? "ar-SA-u-ca-gregory-nu-latn" : "en-US"}>
        {children}
      </AriaI18nProvider>
    </RadixDirectionProvider>
  );
}

export default function App() {
  const checkAuth = useAuthStore((s) => s.checkAuth);
  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // Read the campaign parameters off the URL before anything routes away from
  // it. Runs on every entry point, marketplace subdomain included, because an
  // influencer link can legitimately land anywhere.
  useEffect(() => {
    captureAttribution();
  }, []);

  const isMarketplace = useMemo(() => isMarketplaceSubdomain(), []);

  if (isMarketplace) {
    return (
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <AriaLocaleProvider>
            <Router aroundNav={withViewTransitionNav}>
              <NavigationProgress />
              <ScrollToTopOnNavigate />
              <DesktopRecommendationModal />
              <Switch>
                <Route path="/" component={Marketplace} />
                <Route path="/invite/:id" component={TenderInviteLink} />
                <Route path="/login" component={StartPage} />
                <Route path="/signup" component={StartPage} />
                <Route path="/auth/clerk-callback" component={ClerkCallback} />
                <Route path="/sso-callback" component={ClerkCallback} />
                <Route path="/terms" component={Terms} />
                <Route path="/privacy" component={Privacy} />
              <Route path="/cookies" component={Cookies} />
                <Route path="/:rest*">{() => { window.location.href = '/'; return null; }}</Route>
              </Switch>
              <Toaster />
              <Analytics />
              <SpeedInsights />
            </Router>
          </AriaLocaleProvider>
        </I18nProvider>
      </QueryClientProvider>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <AriaLocaleProvider>
          <Router aroundNav={withViewTransitionNav}>
            <NavigationProgress />
            <ScrollToTopOnNavigate />
            <DesktopRecommendationModal />
            <Switch>
              <Route path="/" component={Landing} />
              <Route path="/pricing" component={Pricing} />
              <Route path="/contact-sales" component={ContactSales} />
              <Route path="/login" component={StartPage} />
              <Route path="/signup" component={StartPage} />
              {/* The old email-and-password forms, kept reachable by address only
                  (no link points here) for accounts that have no phone yet. */}
              <Route path="/login/email" component={Login} />
              <Route path="/signup/email" component={Register} />
              <Route path="/join/:code" component={JoinByCode} />
              <Route path="/auth/clerk-callback" component={ClerkCallback} />
              <Route path="/sso-callback" component={ClerkCallback} />
              <Route path="/reset-password" component={ResetPassword} />
              {/* Retired: the old standalone company create/edit form. Kept as a
                  redirect so stale bookmarks and open tabs land on the real
                  onboarding flow instead of a 404. */}
              <Route path="/company-onboarding"><Redirect to="/onboarding" /></Route>
              <Route path="/verify-email" component={VerifyEmail} />
              <Route path="/onboarding" component={OnboardingJourney} />
              {/* Retired onboarding pages: old links land on the new journey. */}
              <Route path="/onboarding/account-type"><Redirect to="/onboarding" /></Route>
              <Route path="/onboarding/company-profile"><Redirect to="/onboarding" /></Route>
              <Route path="/onboarding/company-documents"><Redirect to="/onboarding" /></Route>
              <Route path="/onboarding/invite-team"><Redirect to="/onboarding" /></Route>
              <Route path="/onboarding/company-basics" component={CompanyBasics} />
              <Route path="/onboarding/individual-basics" component={IndividualBasics} />
              <Route path="/onboarding/individual-profile" component={IndividualProfileEditor} />
              <Route path="/onboarding/team-basics" component={TeamBasics} />
              <Route path="/onboarding/team-invite" component={TeamInviteOnboarding} />
              <Route path="/onboarding/offerings" component={OnboardingOfferings} />
              <Route path="/dashboard" component={DashboardGuard} />
              <Route path="/rfps" component={DashboardGuard} />
              <Route path="/proposals" component={DashboardGuard} />
              <Route path="/vendors" component={DashboardGuard} />
              <Route path="/admin/dashboard" component={AdminDashboard} />
              <Route path="/admin/notifications" component={AdminNotifications} />
              <Route path="/admin/vendors" component={AdminVendors} />
              <Route path="/tenders/new" component={TenderCreateChoice} />
              <Route path="/tenders/new/ai">{() => <RequireVerified><RequirePlan feature="aiBuilder"><TenderAICopilot /></RequirePlan></RequireVerified>}</Route>
              <Route path="/tenders/new/manual">{() => <RequireVerified><TenderStartMethodStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/title">{() => <RequireVerified><TenderTitleStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/project-scope">{() => <RequireVerified><TenderProjectScopeStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/ai-budget">{() => <RequireVerified><TenderAIBudgetStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/submission-process">{() => <RequireVerified><TenderSubmissionProcessStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/evaluation-criteria">{() => <RequireVerified><TenderEvaluationCriteriaStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/vendor-requirements">{() => <RequireVerified><TenderVendorRequirementsStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/brief">{() => <RequireVerified><TenderBriefStep /></RequireVerified>}</Route>
              <Route path="/tenders/new/form-builder">{() => <RequireVerified><TenderFormBuilder /></RequireVerified>}</Route>
              <Route path="/tenders/new/fill">{() => <RequireVerified><TenderFormFill /></RequireVerified>}</Route>
              <Route path="/tenders/new/review">{() => <RequireVerified><TenderReview /></RequireVerified>}</Route>
              <Route path="/invite/:id" component={TenderInviteLink} />
              <Route path="/team-invite/:token" component={TeamInvite} />
              <Route path="/tenders/:id/edit" component={TenderEditPage} />
              <Route path="/tenders/:id/pricing" component={RfqPricingPage} />
              <Route path="/tenders/:id" component={TenderDetails} />
              <Route path="/company/edit" component={ProfileEditorRouter} />
              <Route path="/company/:slug" component={CompanyProfilePage} />
              <Route path="/people/:slug" component={CompanyProfilePage} />
              <Route path="/traction/:slug/edit" component={TractionLinkEditor} />
              <Route path="/traction/:slug" component={TractionLink} />
              <Route path="/marketplace" component={Marketplace} />
              <Route path="/admin/marketplace" component={AdminMarketplace} />
              <Route path="/admin/awards" component={AdminAwards} />
              <Route path="/admin/users" component={AdminUsers} />
              <Route path="/admin/join-requests" component={AdminJoinRequests} />
              <Route path="/admin/campaigns" component={AdminCampaigns} />
              <Route path="/admin/checkouts" component={AdminCheckouts} />
              <Route path="/admin/contact-sales" component={AdminContactSales} />
              <Route path="/admin/audit-logs" component={AdminAuditLogs} />
              <Route path="/admin/errors" component={AdminErrors} />
              <Route path="/upgrade" component={Upgrade} />
              <Route path="/settings/integrations" component={SettingsIntegrations} />
              <Route path="/settings/offerings" component={SettingsOfferings} />
              <Route path="/settings" component={Settings} />
              <Route path="/docs" component={DocsPage} />
              <Route path="/docs/:slug" component={DocsPage} />
              <Route path="/getting-started" component={GettingStarted} />
              <Route path="/faq" component={FAQ} />
              <Route path="/terms" component={Terms} />
              <Route path="/privacy" component={Privacy} />
              <Route path="/cookies" component={Cookies} />
              <Route component={NotFound} />
            </Switch>
            <UpgradeDialog />
            <Toaster />
            <Analytics />
            <SpeedInsights />
          </Router>
        </AriaLocaleProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
}
