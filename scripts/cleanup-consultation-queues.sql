-- Explicit, one-time operational cleanup requested by the hospital.
-- Never deletes patients, consultations, completed nursing care, completed
-- pharmacy history, radiology, or financial records. Run only when requested.
-- Scope: non-radiology lab requests/results, active Nurse/Pharmacy work and
-- stale department notifications/status flags. Patient IDs are verified in
-- this transaction before it commits.

begin;
lock table public.patients, public.lab_requests, public.lab_results,
           public.lab_request_items, public.lab_specimens, public.lab_result_followups,
           public.nursing_actions, public.prescriptions, public.drug_dispensing,
           public.dispensations, public.payments, public.notifications
    in share row exclusive mode;

create temp table consultation_cleanup_patient_ids on commit drop as
select id from public.patients;

-- The lab and radiology queues share lab_requests; preserve every radiology row.
create temp table consultation_cleanup_lab_ids on commit drop as
select id from public.lab_requests
where lower(coalesce(test_type, '')) not like '[radiology]%';

-- Preserve clinical and financial evidence for any queued pharmacy row that
-- already has dispensing or a payment. The live preflight found none.
create temp table consultation_cleanup_pharmacy_ids on commit drop as
select p.id from public.prescriptions p
where coalesce(p.fulfillment, 'pharmacy') = 'pharmacy'
  and coalesce(p.dispensed, false) = false
  and lower(coalesce(p.status, '')) in ('active', 'pending', 'queued', '')
  and not exists (select 1 from public.drug_dispensing d where d.prescription_id = p.id)
  and not exists (select 1 from public.dispensations d where d.prescription_id = p.id)
  and not exists (select 1 from public.payments b
                  where b.prescription_id::text = p.id::text
                     or b.medication_charge_key::text = p.id::text);

delete from public.lab_results
where lab_request_id in (select id from consultation_cleanup_lab_ids)
   or lab_request_id is null;
delete from public.lab_request_items
where lab_request_id in (select id from consultation_cleanup_lab_ids)
   or lab_request_id is null;
delete from public.lab_specimens
where lab_request_id in (select id from consultation_cleanup_lab_ids);
delete from public.lab_result_followups
where lab_request_id in (select id from consultation_cleanup_lab_ids);

-- A completed nursing task is clinical history, not a queue entry.
delete from public.nursing_actions
where lower(coalesce(status, '')) in ('pending', 'inprogress', 'in progress', 'assigned', 'open');

-- Only active queued prescriptions; completed/dispensed history stays intact.
delete from public.prescriptions
where id in (select id from consultation_cleanup_pharmacy_ids);

delete from public.notifications
where not exists (select 1 from public.lab_requests r where r.id = notifications.id
                  and lower(coalesce(r.test_type, '')) like '[radiology]%')
  and lower(coalesce(link, '')) not like '/radiology/%'
  and (id in (select id from consultation_cleanup_lab_ids)
   or (lower(coalesce(title, '')) in ('new lab request', 'patient referred to lab', 'lab result ready', 'deferred lab result needs patient contact'))
   or (lower(coalesce(title, '')) in ('new nursing task', 'patient ready for nursing'))
   or (lower(coalesce(title, '')) in ('patient referred to pharmacy', 'new prescription', 'new pharmacy request'))
   or (regexp_replace(lower(coalesce(role, '')), '[[:space:]_-]+', '', 'g') in ('lab', 'labtech', 'labtechnician', 'labscientist', 'laboratory')
       and lower(coalesce(title, '')) like '%lab%')
   or (regexp_replace(lower(coalesce(role, '')), '[[:space:]_-]+', '', 'g') in ('nurse', 'nursing')
       and lower(coalesce(title, '')) like '%nurs%')
   or (regexp_replace(lower(coalesce(role, '')), '[[:space:]_-]+', '', 'g') in ('pharmacist', 'pharmacy')
       and (lower(coalesce(title, '')) like '%pharm%' or lower(coalesce(title, '')) like '%prescription%')));

-- Delete the parent last so cascades cannot affect patients or radiology.
delete from public.lab_requests
where id in (select id from consultation_cleanup_lab_ids);

-- Neutral registration state removes stale department flags without falsely
-- marking anyone discharged or sending them to another department.
update public.patients
set status = 'registered'
where status::text in ('sent-to-lab', 'sent-to-nurse', 'sent-to-pharmacy');

do $$
begin
    if exists (select 1 from consultation_cleanup_patient_ids b
               where not exists (select 1 from public.patients p where p.id = b.id))
       or (select count(*) from public.patients) <> (select count(*) from consultation_cleanup_patient_ids) then
        raise exception 'Patient preservation check failed; cleanup rolled back.';
    end if;
end $$;

commit;

select (select count(*) from public.patients) as patients_preserved,
       (select count(*) from public.consultations) as consultations_preserved,
       (select count(*) from public.lab_requests where lower(coalesce(test_type, '')) not like '[radiology]%') as lab_requests_remaining,
       (select count(*) from public.lab_requests where lower(coalesce(test_type, '')) like '[radiology]%') as radiology_preserved,
       (select count(*) from public.nursing_actions) as nursing_history_preserved,
       (select count(*) from public.prescriptions) as prescriptions_preserved,
       (select count(*) from public.payments) as payments_preserved,
       (select count(*) from public.patients where status::text in ('sent-to-lab', 'sent-to-nurse', 'sent-to-pharmacy')) as stale_department_flags;
