# Sign-up journey (phone first)

Built 2026-12-02 from the client-approved clickable demo
(https://claude.ai/artifact/RRMicSN8mYLKoUxpK9crT8). **The demo is the spec.**

## What a person sees

1. **The door** (`/login` and `/signup`, `client/src/pages/auth/start.tsx`):
   - A mobile number with a fixed `+966`, then "أرسل رمز التحقق".
   - Under it, Google (full width), then LinkedIn and Slack side by side.
   - Under those, **Continue with email**: an email field, then a 4-digit emailed code (no password). A known address signs in; a new one starts the journey.
2. **Code screen** (`CodeStep` in `client/src/components/auth/journey.tsx`):
   - 4 digit boxes, a countdown, and resend after 60 seconds.
   - A known number goes straight to the dashboard. A new number starts the journey.
3. **② حسابك** (`client/src/pages/onboarding/journey.tsx`, `AccountStep`). Fields appear one at a time:
   - account type;
   - name;
   - then the contact they didn't sign in with: for a phone sign-up, an email (typed, then a code) **or** a Google/LinkedIn/Slack account, whose email is added to the phone account; for an email, Google, LinkedIn or Slack sign-up, a phone.
   - That contact then gets its own code.
4. **③ شركتك**:
   - **Website**, then "جاري قراءة الموقع".
   - **Confirm**, revealed one group at a time:
     - logo and name;
     - description, with AI write/rewrite;
     - LinkedIn and X.
   - **CR and VAT.** VAT is optional. The company is created here (`POST /api/companies`).
5. **④ التصنيف**: `OfferingsEditor` plus "نطلب العروض فقط" (requester only).
6. **Welcome**, then the dashboard.

Copy rules from the client:
- headings are plain labels, not chatty questions;
- Western digits only;
- no "·" or "…";
- never the word "مورد".

## Accounts without an email yet

A phone sign-up gets an account immediately with a placeholder email,
`<uuid>@phone.bid.invalid` (`shared/signup.ts`). The `.invalid` domain is
reserved, so nothing can ever be delivered there.

- **What the browser sees:** the API shows such a user with `email: ""` and `needsEmail: true`.
- **No company until a real email:** `POST /api/companies` refuses while the email is a placeholder (`EMAIL_REQUIRED`).
- **Older accounts.** If the email typed in step ② already belongs to an account (an older email-and-password one, or Google):
  - the code goes to that address;
  - after the code, the phone number moves to that account and the person continues as it;
  - the phone-only account is left behind with no number and no company.
  - This is how older accounts reach phone sign-in. There is no extra button.

## SMS

`server/lib/otp-sender.ts`:

- **Who makes the codes:** Bid makes and checks every code (`server/lib/phone-otp.ts`); a sender only delivers the text.
- **Senders:** today there is only the `console` sender, which prints the code to the server log.
- **Configuration:**
  - `OTP_SMS_PROVIDER=console` turns it on explicitly.
  - In development it is the default.
  - In production, with nothing configured, phone sign-in answers `SMS_NOT_CONFIGURED` (`503`) rather than printing codes to a log.
- **Adding an SMS company:** write one more sender in that file and select it with `OTP_SMS_PROVIDER`.
- **Dev convenience:** in local development the code also comes back in the API response (`devCode`) and is shown under the boxes.

Code rules:
- Phone code: 4 digits, valid 5 minutes. At most one new code a minute, and 5 per 15 minutes.
- Wrong tries: 5 lock the number for 15 minutes.
- Storage: only an HMAC of the code is kept (`phone_otps`).
- Email code: 4 digits, valid 10 minutes.
- Local email: development prints the email code instead of sending it, unless `DEV_SEND_EMAIL=1`.

## Website reading

`server/lib/company-enrich.ts`:

- **What it reads:**
  - the name, from `og:site_name` or the title;
  - the description: AI if `OPENAI_API_KEY` works, otherwise the page's meta description;
  - a logo: touch icon, then a large icon, then the share image, then the favicon. It is copied into the public bucket.
  - LinkedIn and X, **only from links on the page**. Nothing is guessed from the company name.
- **Safety:** http(s) on default ports only, and every resolved address must be public (checked at connect time). Redirects are re-checked, there is an 8-second limit, and the page is capped at 1.5 MB.

## Plugging in the client's classification (step ④)

Replace the body of `OfferingsStep` in `client/src/pages/onboarding/journey.tsx`.
It runs after the company exists (`activeCompany` is set), and must call
`onDone()` when finished; that shows the welcome screen.

## Database (migration 0023, applied to dev and prod)

- `users.login_phone`: unique, always "+9665XXXXXXXX".
- `users.phone_verified`.
- `users.onboarding_draft`: jsonb, so leaving and coming back resumes.
- `phone_otps`.

`users.phone_number` is still the free-text profile field; it was never unique.

## Old pages

- **Retired:** `/onboarding/account-type`, `company-profile`, `company-documents` and `invite-team` were removed. Their addresses redirect to `/onboarding`.
- **Still reachable by address only:** the email-and-password forms, at `/login/email` and `/signup/email`.
- **Older accounts without a verified phone:** `/dashboard`, `/rfps`, `/proposals` and `/vendors` send them to `/onboarding`, which shows "Add your mobile number" (`AddPhoneStep`). After the code they go to the dashboard.
- **Email door codes** reuse `phone_otps` under an `email:<address>` key (valid 10 minutes, same send and lock limits). Routes: `POST /api/auth/email/send` and `/verify`.
- **Still served:** the join / add-workspace page, at `/onboarding?join=1` and `?addAccount=1`.
