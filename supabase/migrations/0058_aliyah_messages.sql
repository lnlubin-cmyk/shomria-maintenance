-- =====================================================================
-- Donation SMS to עולים לתורה (הודעות לעולים לתורה).
--
-- After Shabbat / a holiday the gabbai picks the people who were called up to
-- the Torah — residents from the list, or a phone + free name for a guest —
-- and the system texts each one a uniform message with the synagogue's
-- Nedarim Plus donation link.
--
-- aliyah_messages — one row per SMS. Inserted before contacting the SMS
-- provider (never lost), then updated with the delivery result. Also the
-- history the gabbai sees, so nobody is texted twice for the same Shabbat.
-- Touched only by the service role (server actions check the gabbai/admin
-- role); no RLS policies.
-- =====================================================================

create table if not exists aliyah_messages (
  id                uuid primary key default uuid_generate_v4(),
  batch_id          uuid not null,                                     -- one "send" click
  occasion_kind     text not null check (occasion_kind in ('shabbat', 'holiday')),
  occasion          text not null,                                     -- e.g. "ויחי" / "ראש השנה"
  resident_id       text references residents (id) on delete set null, -- null = guest by phone
  recipient_name    text,
  phone             text not null,                                     -- E.164
  body              text not null,
  sms_ok            boolean,
  sms_status        text,
  sent_by_user_id   uuid references users (id) on delete set null,
  created_at        timestamptz not null default now()
);

create index if not exists aliyah_messages_created_idx on aliyah_messages (created_at desc);

alter table aliyah_messages enable row level security;
