import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { apiRequest, queryClient } from './queryClient';
import { clearAllOfferingDrafts } from './offering-draft';
import { attributionForSignup } from './attribution';

// ============================================================================
// TYPE DEFINITIONS
// ============================================================================

export interface User {
  id: string;
  username: string;
  email: string;
  name: string;
  isAdmin: boolean;
  profilePictureUrl: string | null;
  jobTitle: string | null;
  timezone: string | null;
  linkedinUrl: string | null;
  phoneNumber: string | null;
  tenderInquiryEmail: string | null;
  language: 'en' | 'ar' | null;
  emailVerified: boolean;
  otpVerified: boolean;
  /** Phone sign-in (0023): the verified number they sign in with, "+9665XXXXXXXX". */
  loginPhone?: string | null;
  phoneVerified?: boolean;
  /** True for a phone sign-up that hasn't confirmed an email yet (email is then ""). */
  needsEmail?: boolean;
}

interface CompanyProfile {
  displayName: string;
  bio: string | null;
  logoUrl: string | null;
  headerUrl: string | null;
  brochureUrl: string | null;
  socialLinks: Record<string, string> | null;
  isPublic: boolean;
  tractionSlug: string | null;
  tractionTheme: {
    themeId: string;
    primaryColor: string;
    accentColor: string;
    headerStyle: string;
    ctaText?: string;
    welcomeHeading?: string;
    welcomeSubtext?: string;
  } | null;
}

export interface Company {
  id: string;
  name: string;
  slug: string;
  accountType: 'company' | 'team' | 'individual';
  verificationStatus: string;
  onboardingState: string;
  rejectionReason: string | null;
  role: string; // User's role in this company: 'owner' | 'admin' | 'member' | 'viewer' | 'business_developer'
  profile: CompanyProfile | null;
}

interface AuthState {
  // User data
  user: User | null;
  token: string | null;
  
  // Company context
  activeCompany: Company | null;
  companies: Company[];
  
  // UI state
  isLoading: boolean;

  // True once the server has vouched for the signed-in user during this visit
  // (sign-in, sign-up, or /api/auth/me). A user restored from storage starts
  // unconfirmed: the session this device remembers may have expired.
  sessionConfirmed: boolean;

  // Actions
  login: (email: string, password: string, trustedBrowserToken?: string) => Promise<void>;
  register: (userData: any) => Promise<void>;
  loginWithClerk: (data: { user: User; token: string; activeCompany: Company | null; companies: Company[] }) => void;
  logout: () => void;
  checkAuth: () => Promise<void>;
  switchCompany: (companyId: string) => Promise<void>;
  updateCompanies: (companies: Company[], activeCompany: Company | null) => void;
}

// Sync language between DB and localStorage.
// DB is source of truth if it has a value; otherwise push localStorage value to DB.
function syncLanguageFromUser(user: User | null, token: string | null) {
  if (!user) return;
  const localLang = localStorage.getItem('language') as 'en' | 'ar' | null;

  if (user.language === 'ar' || user.language === 'en') {
    // DB has a value — use it as source of truth. Writing to localStorage alone
    // is not enough: I18nProvider's React state only reads localStorage once on
    // mount, so a background sync (e.g. from checkAuth on every page load) would
    // otherwise leave the displayed UI language silently out of sync with what
    // localStorage — and therefore what auth/OTP requests — actually use.
    if (user.language !== localLang) {
      localStorage.setItem('language', user.language);
      window.dispatchEvent(new CustomEvent('bid:language-sync', { detail: user.language }));
    }
  } else if ((localLang === 'ar' || localLang === 'en') && token) {
    // DB has no value but localStorage does — push to DB
    fetch('/api/user/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name: user.name, language: localLang }),
    }).catch(() => {});
  }
}

// ============================================================================
// AUTH STORE
// ============================================================================

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      user: null,
      token: null,
      activeCompany: null,
      companies: [],
      isLoading: false,
      sessionConfirmed: false,

      login: async (email: string, password: string, trustedBrowserToken?: string) => {
        set({ isLoading: true });
        try {
          const currentLanguage = localStorage.getItem('language');
          const response = await apiRequest('POST', '/api/auth/login', {
            email, password, trustedBrowserToken,
            language: currentLanguage === 'ar' || currentLanguage === 'en' ? currentLanguage : undefined,
          });
          const data = await response.json();
          
          set({
            user: data.user,
            token: data.token,
            activeCompany: data.activeCompany || null,
            companies: data.companies || [],
            isLoading: false,
            sessionConfirmed: true
          });

          // Set authorization header for future requests
          localStorage.setItem('token', data.token);
          syncLanguageFromUser(data.user, data.token);
        } catch (error) {
          set({ isLoading: false });
          throw error;
        }
      },

      register: async (userData: any) => {
        set({ isLoading: true });
        try {
          const currentLanguage = localStorage.getItem('language');
          const response = await apiRequest('POST', '/api/auth/register', {
            ...userData,
            language: currentLanguage === 'ar' || currentLanguage === 'en' ? currentLanguage : undefined,
            // Credits the influencer whose link first brought this visitor in.
            // Ignored by the server if there is no matching campaign.
            attribution: attributionForSignup(),
          });
          const data = await response.json();

          set({
            user: data.user,
            token: data.token,
            activeCompany: data.autoJoinedCompany ?? null,
            companies: data.companies ?? [],
            isLoading: false,
            sessionConfirmed: true
          });

          localStorage.setItem('token', data.token);
        } catch (error) {
          set({ isLoading: false });
          throw error;
        }
      },

      loginWithClerk: (data: { user: User; token: string; activeCompany: Company | null; companies: Company[] }) => {
        localStorage.setItem('token', data.token);
        set({
          user: data.user,
          token: data.token,
          activeCompany: data.activeCompany || null,
          companies: data.companies || [],
          isLoading: false,
          sessionConfirmed: true,
        });
        syncLanguageFromUser(data.user, data.token);
      },

      logout: () => {
        localStorage.removeItem('token');
        // Organization-private data never outlives the session on this device.
        clearAllOfferingDrafts();
        queryClient.removeQueries({ queryKey: ['offerings'] });
        // Note: trustedBrowserToken is intentionally kept — it should survive logout
        // so the user doesn't need OTP again on re-login within 7 days
        set({
          user: null,
          token: null,
          activeCompany: null,
          companies: [],
          sessionConfirmed: false
        });
      },

      checkAuth: async () => {
        const token = localStorage.getItem('token');
        if (!token) return;

        try {
          const response = await fetch('/api/auth/me', {
            headers: { Authorization: `Bearer ${token}` }
          });
          // A sign-in or sign-out that finished while this was in flight wins:
          // an expired token's 401 must not wipe the session the user just started.
          if (localStorage.getItem('token') !== token) return;

          if (response.ok) {
            const data = await response.json();
            set({
              user: data.user,
              token,
              activeCompany: data.companies.find((c: Company) => c.id === data.activeCompanyId) || null,
              companies: data.companies || [],
              sessionConfirmed: true
            });
            syncLanguageFromUser(data.user, token);
          } else if (response.status === 401 || response.status === 403) {
            // The server rejected the session itself: sign out.
            localStorage.removeItem('token');
            clearAllOfferingDrafts();
            queryClient.removeQueries({ queryKey: ['offerings'] });
            set({ 
              user: null, 
              token: null,
              activeCompany: null,
              companies: [],
              sessionConfirmed: false
            });
          }
          // Any other failure (5xx, e.g. the database blinked) says nothing
          // about the session: keep the token and let the next load retry.
        } catch (error) {
          // A network error is not an invalid session either: keep the token.
        }
      },

      switchCompany: async (companyId: string) => {
        set({ isLoading: true });
        try {
          const response = await apiRequest('POST', `/api/companies/switch/${companyId}`, {});
          const data = await response.json();
          
          set({ 
            token: data.token,
            activeCompany: data.activeCompany,
            isLoading: false 
          });

          // Update token in localStorage
          localStorage.setItem('token', data.token);
        } catch (error) {
          set({ isLoading: false });
          throw error;
        }
      },

      updateCompanies: (companies: Company[], activeCompany: Company | null) => {
        set({ companies, activeCompany });
      }
    }),
    {
      name: 'auth-storage',
      partialize: (state) => ({ 
        token: state.token, 
        user: state.user,
        activeCompany: state.activeCompany,
        companies: state.companies
      }),
    }
  )
);
