-- A non-recipient (for example the Doctor creating a Lab request) may INSERT
-- department notifications but may not SELECT them. PostgreSQL can require
-- SELECT on an ON CONFLICT target under RLS even when the conflict is harmless.
-- Use plain INSERT and ignore only unique violations, so the Lab trigger can
-- create its notification and the application can safely retry the same ID.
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
            'alert', '/lab-tech/test/' || new.id::text);
    exception
        when unique_violation then null;
        when others then
            raise warning 'Lab request notification could not be written (%).', SQLSTATE;
    end;
    return new;
end;
$$;
