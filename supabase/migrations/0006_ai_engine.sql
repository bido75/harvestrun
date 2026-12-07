-- HarvestRun schema, part 6: Gemma AI layer.
--  * ai_decision_logs: every AI-assisted decision (model, latency, validated output, human override).
--  * offline_sync_events: idempotent replay log for actions recorded offline on a device.
--  * orders.order_number: short human number ("order 104") for voice commands and cards.
-- AI output is advisory: money, geofences and the 40°F rule stay in deterministic code.

create table ai_decision_logs (
  id               uuid primary key default gen_random_uuid(),
  feature          text not null check (feature in ('pickup_inspection', 'voice_command', 'optimize_dispatch', 'farm_insights', 'review_evidence')),
  model            text not null,          -- gemma-4-e2b, functiongemma-270m, gemma-4-26b-moe, gemma-4-31b, or deterministic
  source           text not null check (source in ('server', 'device', 'fallback')),
  status           text not null check (status in ('ok', 'fallback', 'invalid_output', 'timeout', 'error', 'disabled')),
  actor_id         uuid references users(id),
  subject_type     text,
  subject_id       uuid,
  input_summary    jsonb not null default '{}',
  output           jsonb,
  latency_ms       integer check (latency_ms >= 0),
  error            text,
  human_override   text not null default 'none' check (human_override in ('none', 'accepted', 'overridden', 'rejected')),
  override_by      uuid references users(id),
  override_reason  text,
  override_at      timestamptz,
  created_at       timestamptz not null default now()
);
create index ai_decision_logs_subject_idx on ai_decision_logs (subject_type, subject_id, created_at desc);
create index ai_decision_logs_feature_idx on ai_decision_logs (feature, created_at desc);

create table offline_sync_events (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references users(id),
  device_id        text not null,
  client_event_id  uuid not null,
  type             text not null,
  payload          jsonb not null,
  occurred_at      timestamptz not null,
  prev_hash        text,
  hash             text not null,
  status           text not null check (status in ('pending', 'applied', 'rejected', 'conflict')),
  result           jsonb,
  received_at      timestamptz not null default now(),
  unique (user_id, client_event_id)
);
create index offline_sync_events_user_idx on offline_sync_events (user_id, received_at desc);

-- Written and read only by the API's service context after it authorizes the caller.
alter table ai_decision_logs    enable row level security;
alter table offline_sync_events enable row level security;

alter table orders add column order_number bigint generated always as identity (start with 101);
create unique index orders_order_number_idx on orders (order_number);
