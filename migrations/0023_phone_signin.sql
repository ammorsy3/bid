-- 0023: phone sign-in for the new sign-up journey.
--
-- users.login_phone   the verified number a person signs in with, "+9665XXXXXXXX".
--                     Unique. Kept apart from users.phone_number, the free-text
--                     profile field, whose old values are unverified and may repeat.
-- users.phone_verified
-- users.onboarding_draft  what was typed in the sign-up journey before the company
--                     exists, so a person can leave and resume.
-- phone_otps          one pending SMS code per number (only its HMAC is stored).
--
-- Additive only. Must be applied to BOTH databases — run scripts/which-db.sh first.

BEGIN;

ALTER TABLE users ADD COLUMN IF NOT EXISTS login_phone text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_draft jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_login_phone_unique') THEN
    ALTER TABLE users ADD CONSTRAINT users_login_phone_unique UNIQUE (login_phone);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS phone_otps (
  phone           text PRIMARY KEY,
  code_hash       text NOT NULL,
  expires_at      timestamp NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0,
  send_count      integer NOT NULL DEFAULT 0,
  window_start    timestamp NOT NULL DEFAULT now(),
  last_sent_at    timestamp NOT NULL DEFAULT now(),
  locked_until    timestamp NULL
);

COMMIT;
