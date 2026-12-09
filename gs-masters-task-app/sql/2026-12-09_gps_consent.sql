-- GPS consent + clock-in/clock-out location snapshot (Scott, 2026-12-09).
-- Crews agree once to one location snapshot at clock-in and one at clock-out
-- (never in between, never after hours, no tracking). The app saves when they
-- agreed and which wording they agreed to; they can turn it off themselves.
-- Each check-in also records why a snapshot is missing, so the office sees
-- "location turned off" vs "no signal" instead of a silent blank.
--
-- Crew can already update their own field_profiles row (profiles_update_self)
-- and field_profiles_guard_privileged only protects name/role/access/pay
-- columns, so no new policy is needed. Both tables use COLUMN-level grants,
-- so the new columns must be granted explicitly: without SELECT on them,
-- every "select *" on these tables would start failing.
--
-- UNDO (dropping the columns also removes their grants and the check):
--   alter table public.field_profiles drop column if exists gps_consent_at,
--     drop column if exists gps_consent_version, drop column if exists gps_off;
--   alter table public.field_checkins drop column if exists loc_in_status,
--     drop column if exists loc_out_status;

alter table public.field_profiles
  add column if not exists gps_consent_at timestamptz,
  add column if not exists gps_consent_version text,
  add column if not exists gps_off boolean not null default false;

alter table public.field_checkins
  add column if not exists loc_in_status text,
  add column if not exists loc_out_status text;

alter table public.field_checkins drop constraint if exists field_checkins_loc_status_chk;
alter table public.field_checkins add constraint field_checkins_loc_status_chk check (
  (loc_in_status  is null or loc_in_status  in ('ok','off','not_agreed','denied','unavailable')) and
  (loc_out_status is null or loc_out_status in ('ok','off','not_agreed','denied','unavailable'))
);

-- Column grants, matching how the existing columns are granted (each
-- privilege names its own columns, so nothing becomes table-wide).
grant select (gps_consent_at, gps_consent_version, gps_off) on public.field_profiles to authenticated;
grant update (gps_consent_at, gps_consent_version, gps_off) on public.field_profiles to authenticated;
grant select (loc_in_status, loc_out_status) on public.field_checkins to anon, authenticated;
grant insert (loc_in_status, loc_out_status) on public.field_checkins to anon, authenticated;
grant update (loc_out_status) on public.field_checkins to authenticated;
