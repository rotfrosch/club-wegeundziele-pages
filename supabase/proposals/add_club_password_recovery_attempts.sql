create table if not exists public.club_password_recovery_attempts (
  id uuid primary key default gen_random_uuid(),
  email_hash text not null check (length(email_hash) = 64),
  status text not null check (status in ('pending','sent','ignored','failed')),
  provider_message_id text,
  error_code text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

create index if not exists club_password_recovery_attempts_email_created_idx
  on public.club_password_recovery_attempts (email_hash, created_at desc);

alter table public.club_password_recovery_attempts enable row level security;
revoke all on public.club_password_recovery_attempts from anon, authenticated;

comment on table public.club_password_recovery_attempts is
  'Datensparsame Missbrauchsbegrenzung fuer Club-Passwort-E-Mails; speichert nur den SHA-256-Hash der Adresse.';
