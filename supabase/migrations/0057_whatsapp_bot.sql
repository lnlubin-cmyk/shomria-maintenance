-- =====================================================================
-- WhatsApp bot for maintenance staff (עדכון קריאות דרך וואטסאפ).
--
-- whatsapp_messages — the conversation log, one row per message in or out.
--   * Gives the bot short-term memory (so "כן" can confirm "לסגור את 412?").
--   * wa_message_id is unique, so a webhook the provider retries is handled
--     once (no double update, no double SMS to the resident).
--   * Doubles as an audit trail of every change made over WhatsApp.
-- Touched only by the service role; no RLS policies.
-- =====================================================================

create table if not exists whatsapp_messages (
  id             uuid primary key default uuid_generate_v4(),
  wa_message_id  text unique,                                  -- provider id (incoming only)
  phone          text not null,                                -- E.164
  user_id        uuid references users (id) on delete set null,
  direction      text not null check (direction in ('in', 'out')),
  body           text not null,
  created_at     timestamptz not null default now()
);

create index if not exists whatsapp_messages_phone_idx on whatsapp_messages (phone, created_at desc);

alter table whatsapp_messages enable row level security;
