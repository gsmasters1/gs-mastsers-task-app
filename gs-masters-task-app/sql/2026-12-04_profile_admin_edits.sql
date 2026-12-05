-- Field app admin profile edits were all failing (swallowed by the app):
-- authenticated only had UPDATE on email/phone/pin/preferred_lang, and the
-- edit form / toggles also send name, role, is_supervisor, active, archived,
-- is_1099 -> "permission denied for column" -> whole PATCH rejected. Seen
-- 12/4: Alberto's and Alex's new emails never saved.
--
-- This grant was added 9/29 and revoked the same night only as part of the
-- outage rollback (the outage was the RLS policy rewrite, not this grant).
-- The safety it relied on is live today:
--   * RLS profiles_update_admin / profiles_update_self (field_is_admin(),
--     field_my_active_id() -- trusted auth.users email, not user_metadata)
--   * aa_field_profiles_guard_privileged blocks non-admins from role/access/pay
-- Added here: name joins the guarded list, so crew cannot rename themselves.

grant update (name, role, is_supervisor, active, archived, is_1099) on public.field_profiles to authenticated;

create or replace function public.field_profiles_guard_privileged()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'auth'
as $$
begin
  if auth.uid() is null
     or coalesce(auth.role(), '') = 'service_role'
     or public.field_is_admin() then
    return new;
  end if;
  if new.id is distinct from old.id
     or new.name is distinct from old.name
     or new.role is distinct from old.role
     or new.is_supervisor is distinct from old.is_supervisor
     or new.active is distinct from old.active
     or new.archived is distinct from old.archived
     or new.is_1099 is distinct from old.is_1099
     or new.daily_rate is distinct from old.daily_rate
     or new.pay_type is distinct from old.pay_type
     or new.ytd_pay is distinct from old.ytd_pay
     or new.ytd_reimbursements is distinct from old.ytd_reimbursements
     or new.advance_balance is distinct from old.advance_balance then
    raise exception 'Only an admin can change name, role, access, or pay fields' using errcode = '42501';
  end if;
  return new;
end;
$$;
