-- Optional two-step sign-in (TOTP, RFC 6238). The secret is stored encrypted (AES-256-GCM, key derived
-- from AUTH_SECRET). totp_enabled_at is null until the first code is confirmed, so a half-finished
-- enrolment never changes sign-in. totp_last_step blocks replaying a code within its window.
alter table users
  add column if not exists totp_secret_enc  text,
  add column if not exists totp_enabled_at  timestamptz,
  add column if not exists totp_last_step   bigint;
