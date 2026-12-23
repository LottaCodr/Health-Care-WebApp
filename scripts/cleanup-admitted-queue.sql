-- One-time operational cleanup requested for the Admitted tab.
-- Never deletes patients or admission history. Active admissions are cancelled
-- administratively (not recorded as clinical discharges); discharged_at stays
-- unchanged. Patient records remain available under Registered.

begin;
lock table public.patients, public.patient_admissions in share row exclusive mode;

create temp table admitted_cleanup_patient_ids on commit drop as
select id from public.patients;

create temp table admitted_cleanup_admissions on commit drop as
select id, lower(coalesce(status, '')) = 'active' as was_active
from public.patient_admissions;

update public.patient_admissions
set status = 'cancelled'
where id in (select id from admitted_cleanup_admissions where was_active);

update public.patients
set status = 'registered'
where status::text = 'admitted';

do $$
begin
    if exists (select 1 from admitted_cleanup_patient_ids b
               where not exists (select 1 from public.patients p where p.id = b.id))
       or (select count(*) from public.patients) <> (select count(*) from admitted_cleanup_patient_ids) then
        raise exception 'Patient preservation check failed; admitted cleanup rolled back.';
    end if;

    if exists (select 1 from admitted_cleanup_admissions b
               where not exists (select 1 from public.patient_admissions a where a.id = b.id))
       or (select count(*) from public.patient_admissions) <> (select count(*) from admitted_cleanup_admissions) then
        raise exception 'Admission history preservation check failed; admitted cleanup rolled back.';
    end if;
end $$;

commit;

select (select count(*) from public.patients) as patients_preserved,
       (select count(*) from public.patients where status::text = 'admitted') as admitted_patients_remaining,
       (select count(*) from public.patient_admissions) as admission_records_preserved,
       (select count(*) from public.patient_admissions where lower(coalesce(status, '')) = 'active') as active_admissions_remaining,
       (select count(*) from public.patient_admissions where lower(coalesce(status, '')) = 'cancelled') as cancelled_admissions;
