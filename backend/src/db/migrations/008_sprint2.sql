-- Sprint 2: double-booking rule, session idle timeout, email verification,
-- live schedule-change events.
-- Apply on an existing DB with: node scripts/apply-migration.js 008_sprint2.sql
-- Safe to re-run.

-- 1. Database rule that blocks overlapping appointments for one provider
--    (sprint log #497). Second line of defense behind
--    services/conflictCheck.service.js. Cancelled visits don't count, so a
--    cancelled slot can be rebooked. Back-to-back (9:00-9:30, 9:30-10:00) is
--    fine because '[)' ranges don't include their end.
CREATE EXTENSION IF NOT EXISTS btree_gist;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_no_provider_overlap') THEN
    ALTER TABLE appointments ADD CONSTRAINT appointments_no_provider_overlap
      EXCLUDE USING gist (provider_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&)
      WHERE (status <> 'cancelled');
  END IF;
END $$;

-- 2. Session timeout after inactivity (sprint log #295). requireAuth bumps
--    last_seen_at on each request and rejects sessions idle too long.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- 3. Email verification on patient sign-up (sprint log #289). Accounts that
--    already exist count as verified, so nobody gets locked out by this.
CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id          SERIAL PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES accounts(id),
  token_hash  TEXT UNIQUE NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
UPDATE accounts SET email_verified_at = created_at WHERE email_verified_at IS NULL;

-- 4. Live schedule changes for providers (sprint log #432). A trigger records
--    every booking and cancellation, however it happened (portal, front desk,
--    reminder email link), so the schedule page can poll for "what changed".
--    No patient details are stored here.
CREATE TABLE IF NOT EXISTS schedule_events (
  id             BIGSERIAL PRIMARY KEY,
  appointment_id INTEGER NOT NULL REFERENCES appointments(id),
  provider_id    INTEGER NOT NULL REFERENCES accounts(id),
  event_type     TEXT NOT NULL CHECK (event_type IN ('booked', 'cancelled')),
  start_at       TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_schedule_events_provider ON schedule_events (provider_id, id);

CREATE OR REPLACE FUNCTION log_schedule_event() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.status = 'booked' THEN
    INSERT INTO schedule_events (appointment_id, provider_id, event_type, start_at)
    VALUES (NEW.id, NEW.provider_id, 'booked', NEW.start_at);
  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'cancelled' AND OLD.status <> 'cancelled' THEN
    INSERT INTO schedule_events (appointment_id, provider_id, event_type, start_at)
    VALUES (NEW.id, NEW.provider_id, 'cancelled', NEW.start_at);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS appointments_schedule_event ON appointments;
CREATE TRIGGER appointments_schedule_event
  AFTER INSERT OR UPDATE OF status ON appointments
  FOR EACH ROW EXECUTE FUNCTION log_schedule_event();
