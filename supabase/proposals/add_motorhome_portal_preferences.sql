-- Ergänzt die bestehende benutzergebundene Tabelle ohne Konten oder Profile zu verändern.

alter table public.motorhome_profiles
  add column if not exists portal_preferences jsonb not null default '{}'::jsonb;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'motorhome_profiles_portal_preferences_object'
      and conrelid = 'public.motorhome_profiles'::regclass
  ) then
    alter table public.motorhome_profiles
      add constraint motorhome_profiles_portal_preferences_object
      check (jsonb_typeof(portal_preferences) = 'object');
  end if;
end
$$;

comment on column public.motorhome_profiles.portal_preferences is
  'Exakte Auswahlwerte des Maut-und-Laenderinfo-Portals; Eigentum bleibt ueber user_id und bestehende RLS getrennt.';
