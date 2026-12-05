-- Record WHO checked a field task done.
--
-- field_tasks had completed_at but no completed_by, so the Archive and the
-- GSM check-in history could not say who finished a task. A trigger fills it
-- from the signed-in crew profile, so every write path in the app (task list,
-- detail, recurring toggle, job view, admin) is covered without app changes.
--
-- * completed_at set/changed -> completed_by = signed-in profile, unless the
--   same write set completed_by explicitly (service-role functions may).
-- * completed_at cleared (task reopened) -> completed_by cleared.
--
-- Backfill: only from the crew's own "Completed: ..." / "✓ Recurring: ..."
-- field_logs entries (latest per task). No guessing from assigned_to.

alter table public.field_tasks add column if not exists completed_by text;

create or replace function public.field_tasks_set_completed_by()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'auth'
as $$
begin
  if new.completed_at is null then
    new.completed_by := null;
  elsif tg_op = 'INSERT' then
    new.completed_by := coalesce(new.completed_by, public.field_my_profile_id());
  elsif new.completed_at is distinct from old.completed_at
        and new.completed_by is not distinct from old.completed_by then
    new.completed_by := public.field_my_profile_id();
  end if;
  return new;
end;
$$;

drop trigger if exists field_tasks_completed_by on public.field_tasks;
create trigger field_tasks_completed_by
  before insert or update of completed_at, completed_by on public.field_tasks
  for each row execute function public.field_tasks_set_completed_by();

-- Backfill from crew completion logs (trigger: completed_at unchanged and
-- completed_by set explicitly -> kept as written).
with c as (
  select distinct on (task_id) task_id, crew_id
    from public.field_logs
   where task_id is not null and crew_id is not null
     and (text_en like 'Completed: %' or text_en like '✓ Recurring: %')
   order by task_id, created_at desc
)
update public.field_tasks t
   set completed_by = c.crew_id
  from c
 where c.task_id = t.id
   and t.completed_at is not null
   and t.completed_by is null;
