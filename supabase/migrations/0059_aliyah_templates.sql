-- =====================================================================
-- Editable default wording for the הודעות לעולים לתורה SMS.
--
-- One row per occasion kind ('shabbat' / 'holiday'). A row exists only once
-- a gabbai/admin saved their own wording; with no row, the screen uses the
-- built-in default from the code (src/lib/aliyah.ts). Saving also keeps the
-- wording consistent for עולים added later to an occasion already sent.
-- Touched only by the service role (server actions check the role).
-- =====================================================================

create table if not exists aliyah_templates (
  kind               text primary key check (kind in ('shabbat', 'holiday')),
  body               text not null,
  updated_by_user_id uuid references users (id) on delete set null,
  updated_at         timestamptz not null default now()
);

alter table aliyah_templates enable row level security;
