-- "Working on" becomes a real stored task status (Scott, 2026-12-17), so
-- status reports show work in progress, not just pending/done. Until now
-- the check-out "Worked on" tap only wrote a field_logs row and the task
-- stayed pending.
--
-- New lifecycle: pending -> working_on -> done -> verified (sign-off).
-- Send-back returns done -> working_on. Overdue stays derived in the app.
-- Recurring tasks never enter working_on (they reset daily).
--
-- RUN THIS IN THE SUPABASE SQL EDITOR BEFORE MERGING THE APP PR.
-- The new app writes status='working_on'; if a CHECK constraint still
-- limits status to pending/done those writes would fail.

alter table public.field_tasks add column if not exists started_at timestamptz;
alter table public.field_tasks add column if not exists started_by text;

-- Widen any CHECK constraint on status, whatever it is named, then set the
-- known-good one. (No status constraint exists in the repo's sql/ files;
-- this covers one created directly in Supabase.)
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'public.field_tasks'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%status%'
  loop
    execute format('alter table public.field_tasks drop constraint %I', c.conname);
  end loop;
end $$;

alter table public.field_tasks
  add constraint field_tasks_status_check
  check (status in ('pending', 'working_on', 'done'));

-- Trigger, same pattern as field_tasks_completed_by: fill started_at /
-- started_by when a task enters working_on (first crew member to start it;
-- later taps do not overwrite), clear them if it returns to pending, keep
-- them through working_on -> done so reports can show the span.
create or replace function public.field_tasks_set_started_by()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'auth'
as $$
begin
  if new.status = 'pending' then
    new.started_at := null;
    new.started_by := null;
  elsif new.status = 'working_on'
        and (tg_op = 'INSERT' or old.status is distinct from 'working_on') then
    new.started_at := coalesce(new.started_at, now());
    new.started_by := coalesce(new.started_by, public.field_my_profile_id());
  end if;
  return new;
end;
$$;

drop trigger if exists field_tasks_started_by on public.field_tasks;
create trigger field_tasks_started_by
  before insert or update of status, started_at, started_by
  on public.field_tasks
  for each row execute function public.field_tasks_set_started_by();

-- Backfill: pending tasks the crew already logged "Worked on: ..." against
-- are being worked on -- say so, so reports are truthful on day one.
-- Latest such log per task sets started_at/started_by. Prefix verified in
-- App.js (T.en.workedOnTask = "Worked on"). No guessing from assigned_to.
with w as (
  select distinct on (task_id) task_id, crew_id, created_at
    from public.field_logs
   where task_id is not null and crew_id is not null
     and text_en like 'Worked on: %'
   order by task_id, created_at desc
)
update public.field_tasks t
   set status = 'working_on', started_at = w.created_at, started_by = w.crew_id
  from w
 where w.task_id = t.id
   and t.status = 'pending'
   and coalesce(t.recurring, false) = false;
