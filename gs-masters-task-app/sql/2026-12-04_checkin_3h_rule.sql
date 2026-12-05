-- 1 check-in per crew member per job within 3 hours.
--
-- Crew may start at one job, leave for another, and come back later -- fine.
-- What this stops is the accidental double check-in (49 of 278 check-ins
-- had a second one at the same job within 3h, 45 of them within 10 minutes).
--
-- * Applies to app users (crew/admin signed in -> auth.uid() set).
-- * Office corrections through GSM's service-role functions
--   (crew-checkin-admin) are NOT blocked: auth.uid() is null there.
-- * Advisory lock per crew+job so two taps landing at the same instant
--   cannot both slip through.
-- * errcode 23505 -> PostgREST answers 409; the app shows a clear message
--   and its offline queue treats 409 as "already saved" (drops the dup).
--   (Never 40001 here: PostgREST retries that forever -- 12/2 outage.)

create or replace function public.field_checkins_3h_rule()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'auth'
as $$
declare prev timestamptz;
begin
  if auth.uid() is null or new.crew_id is null or new.job_id is null or new.check_in is null then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtext('field_checkin:' || new.crew_id || ':' || new.job_id));
  select c.check_in into prev
    from public.field_checkins c
   where c.crew_id = new.crew_id
     and c.job_id = new.job_id
     and c.id is distinct from new.id
     and c.check_in > new.check_in - interval '3 hours'
     and c.check_in < new.check_in + interval '3 hours'
   order by c.check_in desc
   limit 1;
  if prev is not null then
    raise exception 'checkin_too_soon'
      using errcode = '23505',
            detail = 'Already checked in at this job at ' || to_char(prev at time zone 'America/Chicago', 'HH12:MI AM') || ' (Central). Only 1 check-in per job every 3 hours.';
  end if;
  return new;
end;
$$;

drop trigger if exists field_checkins_3h_rule on public.field_checkins;
create trigger field_checkins_3h_rule
  before insert on public.field_checkins
  for each row execute function public.field_checkins_3h_rule();
