-- Nur im ausdruecklichen Rollback-Fall ausfuehren.
-- Entfernt ausschliesslich die mit dieser Aenderung hinzugefuegte Spalte.

alter table public.motorhome_profiles
  drop column if exists portal_preferences;
