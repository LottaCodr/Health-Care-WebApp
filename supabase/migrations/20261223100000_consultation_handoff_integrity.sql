-- Consultation handoffs and department notifications.
-- The application has used awaiting-front-desk since the Front Desk workflow
-- was introduced. Some live databases still have the older patient_status enum.
-- Enum changes are additive and idempotent; never rename or remove existing values.
do $$
begin
    if exists (select 1 from pg_type t join pg_namespace n on n.oid = t.typnamespace
               where n.nspname = 'public' and t.typname = 'patient_status') then
        if not exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid
                       join pg_namespace n on n.oid = t.typnamespace
                       where n.nspname = 'public' and t.typname = 'patient_status'
                         and e.enumlabel = 'awaiting-front-desk') then
            alter type public.patient_status add value 'awaiting-front-desk';
        end if;
    end if;
end $$;

-- Staff records contain aliases such as Labtech; application notifications
-- use LabTechnician. Match the same roles as the application without exposing
-- another department's notifications or making an INSERT require SELECT.
create or replace function public.notification_role_matches(target text)
returns boolean
language sql stable security definer set search_path = public
as $$
    select case
        when compact in ('all', '*', 'everyone') then public.is_staff()
        when compact like 'lab%' or compact like '%laboratory%' then public.staff_has_role('LabTechnician')
        when compact like '%front%' or compact like '%reception%' then public.staff_has_role('FrontDesk')
        when compact like '%doctor%' or compact like '%physician%' or compact like '%consultant%' then public.staff_has_role('Doctor')
        when compact like '%nurse%' or compact like '%nursing%' then public.staff_has_role('Nurse')
        when compact like '%pharm%' then public.staff_has_role('Pharmacist')
        when compact like '%radio%' or compact like '%imaging%' then public.staff_has_role('Radiologist')
        when compact like '%admin%' then public.staff_has_role('Admin')
        else compact <> '' and lower(coalesce((select s.role from public.staffs s where s.id = (select auth.uid()) limit 1), '')) = lower(trim(target))
    end
    from (select regexp_replace(lower(trim(coalesce(target, ''))), '[[:space:]_-]+', '', 'g') as compact) normalized;
$$;
revoke all on function public.notification_role_matches(text) from public, anon;
grant execute on function public.notification_role_matches(text) to authenticated;

-- Keep personal and broadcast access unchanged; allow role aliases for staff.
drop policy if exists "notifications select own" on public.notifications;
create policy "notifications select own" on public.notifications
for select to authenticated using (
    recipient_id = (select auth.uid())::text
    or ((select public.is_staff()) and (
        (recipient_id is null and role is null)
        or lower(coalesce(role, '')) in ('all', '*', 'everyone')
        or public.notification_role_matches(role)
        or (select public.staff_has_role('Admin'))
    ))
);

drop policy if exists "notifications update own" on public.notifications;
create policy "notifications update own" on public.notifications
for update to authenticated using (
    recipient_id = (select auth.uid())::text
    or ((select public.is_staff()) and (
        (recipient_id is null and role is null)
        or lower(coalesce(role, '')) in ('all', '*', 'everyone')
        or public.notification_role_matches(role)
        or (select public.staff_has_role('Admin'))
    ))
) with check (
    recipient_id = (select auth.uid())::text
    or ((select public.is_staff()) and (
        (recipient_id is null and role is null)
        or lower(coalesce(role, '')) in ('all', '*', 'everyone')
        or public.notification_role_matches(role)
        or (select public.staff_has_role('Admin'))
    ))
);

-- Lab and Radiology share lab_requests. Radiology sends its own notification;
-- a radiology insert must not also appear as a laboratory order. The request ID
-- is also used by the application notification so retries do not duplicate it.
create or replace function public.notify_lab_request()
returns trigger
language plpgsql set search_path = public
as $$
begin
    if coalesce(new.test_type, '') like '[RADIOLOGY]%' then return new; end if;
    begin
        insert into public.notifications (id, recipient_id, role, title, message, type, link)
        values (new.id, null, 'LabTechnician', 'New Lab Request',
            'A new ' || coalesce(new.test_type, 'lab test') || ' request has been submitted.',
            'alert', '/lab-tech/test/' || new.id::text)
        on conflict (id) do nothing;
    exception when others then
        -- Notification delivery must never undo a successfully created order.
        raise warning 'Lab request notification could not be written (%).', SQLSTATE;
    end;
    return new;
end;
$$;

-- Keep legacy patient-status notifications working, with canonical roles and
-- valid links. A failed notification must never undo a patient status change.
create or replace function public.notify_patient_routed()
returns trigger
language plpgsql set search_path = public
as $$
begin
    if old.status is not distinct from new.status then return new; end if;
    begin
        if new.status = 'sent-to-nurse' then
            insert into public.notifications (recipient_id, role, title, message, type, link)
            values (null, 'Nurse', 'Patient Ready for Nursing', 'A patient has been referred for nursing care.', 'info', '/nurse/queue/patient/' || new.id::text);
        elsif new.status = 'sent-to-lab' then
            insert into public.notifications (recipient_id, role, title, message, type, link)
            values (null, 'LabTechnician', 'Patient Referred to Lab', 'A patient has been sent for lab investigations.', 'alert', '/lab-tech/requests');
        elsif new.status = 'sent-to-pharmacy' then
            insert into public.notifications (recipient_id, role, title, message, type, link)
            values (null, 'Pharmacist', 'Patient Referred to Pharmacy', 'A patient is ready for prescription dispensing.', 'info', '/pharmacist/queue');
        elsif new.status = 'awaiting-payment' then
            insert into public.notifications (recipient_id, role, title, message, type, link)
            values (null, 'FrontDesk', 'Payment Pending', 'A patient is awaiting payment confirmation.', 'warning', '/front-desk/dashboard');
        end if;
    exception when others then
        raise warning 'Patient routing notification could not be written (%).', SQLSTATE;
    end;
    return new;
end;
$$;
