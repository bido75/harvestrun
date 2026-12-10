-- Admin control of the adverse-weather pricing flag (Dispatch console > Delivery pricing).
--   * who switched it and when (the change itself is also in the hash-chained admin audit log)
--   * an optional auto-off time, so a forgotten switch can never keep surcharging customers
alter table pricing_zone_flags
  add column if not exists updated_by uuid references users(id),
  add column if not exists expires_at timestamptz;
