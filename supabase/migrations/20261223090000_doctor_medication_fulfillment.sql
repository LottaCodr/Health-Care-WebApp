-- Doctor-led medication fulfillment. Run after 20260814_emr_modules_schema.sql
-- and 20260908_record_amendment_window.sql. Safe to run again.
--
-- Prescribing is not dispensing. New doctor orders can explicitly choose hospital,
-- external, or pharmacist handoff. Only actual hospital dispensing changes stock,
-- writes a dispensing record and raises a positive pharmacy bill; an external
-- order never does any of these. Historical queued orders retain their semantics.

alter table public.prescriptions add column if not exists fulfillment text;
alter table public.prescriptions add column if not exists requested_fulfillment text;
alter table public.prescriptions add column if not exists consultation_id text;
alter table public.prescriptions add column if not exists inventory_item_id text;
alter table public.prescriptions add column if not exists quantity integer;
alter table public.prescriptions add column if not exists external_reason text;
alter table public.prescriptions add column if not exists request_key text;
alter table public.prescriptions add column if not exists dispensed_by text;
alter table public.prescriptions add column if not exists dispensed_at timestamptz;
alter table public.prescriptions add column if not exists prescriber_name text;
alter table public.prescriptions add column if not exists created_by text;
alter table public.prescriptions add column if not exists doctor_id text;
alter table public.prescriptions add column if not exists route text;
alter table public.prescriptions add column if not exists frequency text;

-- The legacy deployment may have triggers calling these named functions. The
-- new trigger below owns stock + billing together; leaving the old ones enabled
-- would double-deduct or double-charge, including while classifying history.
do $$
declare t record;
begin
    for t in
        select c.oid::regclass as table_name, tr.tgname
        from pg_trigger tr
        join pg_class c on c.oid = tr.tgrelid
        join pg_proc p on p.oid = tr.tgfoid
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public'
          and p.proname in ('create_payment_for_prescription', 'deduct_drug_inventory')
          and c.oid in (to_regclass('public.prescriptions'), to_regclass('public.drug_dispensing'), to_regclass('public.drug_inventory'))
          and not tr.tgisinternal and tr.tgenabled <> 'D'
    loop
        execute format('alter table %s disable trigger %I', t.table_name, t.tgname);
    end loop;
end $$;

-- Classify history once. Do not backfill stock, dispensing logs or charges for
-- old rows: there is no reliable way to know whether those effects already ran.
-- Preserve historical updated_at values if the deployment has the timestamp trigger.
do $$
declare v_timestamp_state char;
begin
    select t.tgenabled into v_timestamp_state from pg_trigger t
    where t.tgrelid = 'public.prescriptions'::regclass and t.tgname = 'prescriptions_updated_at' and not t.tgisinternal;
    if v_timestamp_state is not null and v_timestamp_state <> 'D' then
        execute 'alter table public.prescriptions disable trigger prescriptions_updated_at';
    end if;
    update public.prescriptions
    set fulfillment = case
        when coalesce(dispensed, false) = true or lower(coalesce(status, '')) = 'dispensed' then 'hospital'
        when lower(coalesce(status, '')) in ('external', 'external prescription', 'prescribed externally') then 'external'
        else 'pharmacy'
    end
    where fulfillment is null;
    if v_timestamp_state = 'O' then execute 'alter table public.prescriptions enable trigger prescriptions_updated_at'; end if;
    if v_timestamp_state = 'R' then execute 'alter table public.prescriptions enable replica trigger prescriptions_updated_at'; end if;
    if v_timestamp_state = 'A' then execute 'alter table public.prescriptions enable always trigger prescriptions_updated_at'; end if;
end $$;

alter table public.prescriptions alter column fulfillment set default 'external';
-- Existing legacy rows are classified above; a new unclassified client write
-- is external by default, never an implicit pharmacy handoff or hospital sale.
do $$ begin
    if not exists (select 1 from pg_constraint where conrelid = 'public.prescriptions'::regclass and conname = 'prescriptions_fulfillment_valid') then
        alter table public.prescriptions add constraint prescriptions_fulfillment_valid
            check (fulfillment in ('hospital', 'external', 'pharmacy'));
    end if;
end $$;
create unique index if not exists prescriptions_medication_request_key_idx
    on public.prescriptions (request_key) where request_key is not null;
create index if not exists prescriptions_medication_fulfillment_idx
    on public.prescriptions (patient_id, fulfillment, dispensed);

alter table public.drug_inventory add column if not exists expiry_date date;
alter table public.drug_inventory add column if not exists batch_number text;
alter table public.drug_inventory add column if not exists is_active boolean default true;

alter table public.drug_dispensing add column if not exists drug_name text;
alter table public.drug_dispensing add column if not exists quantity integer default 1;
alter table public.drug_dispensing add column if not exists batch_number text;
alter table public.drug_dispensing add column if not exists dispensed_by text;
alter table public.drug_dispensing add column if not exists allocation_key text;
alter table public.drug_dispensing add column if not exists batch_allocations jsonb;
create unique index if not exists drug_dispensing_medication_allocation_idx
    on public.drug_dispensing (allocation_key) where allocation_key is not null;

alter table public.payments add column if not exists category text;
alter table public.payments add column if not exists amount_kobo bigint;
alter table public.payments add column if not exists amount_paid_kobo bigint;
alter table public.payments add column if not exists processed_by text;
alter table public.payments add column if not exists invoice_no text;
alter table public.payments add column if not exists notes text;
alter table public.payments add column if not exists prescription_id text;
alter table public.payments add column if not exists medication_charge_key text;
create index if not exists payments_medication_prescription_idx
    on public.payments (prescription_id) where prescription_id is not null;
create unique index if not exists payments_medication_charge_key_idx
    on public.payments (medication_charge_key) where medication_charge_key is not null;

create or replace function public.medication_expiry_date(value text)
returns date
language plpgsql immutable set search_path = public
as $$
declare parsed date;
begin
    begin
        parsed := nullif(left(trim(coalesce(value, '')), 10), '')::date;
    exception when others then
        parsed := null;
    end;
    return parsed;
end;
$$;

-- Validate and normalize before the row is written. Catalog price is trusted;
-- a caller cannot invent a price or turn an external prescription into a sale.
create or replace function public.guard_medication_fulfillment()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
    v_actor text := auth.uid()::text;
    v_transition boolean := coalesce(new.dispensed, false) = true and
        (tg_op = 'INSERT' or coalesce(old.dispensed, false) = false);
    v_inventory public.drug_inventory%rowtype;
    v_matches integer;
    v_has_batches boolean := false;
    v_expiry date;
    v_price numeric;
    v_today date := (now() at time zone 'Africa/Lagos')::date;
begin
    if new.fulfillment is null then
        new.fulfillment := case when tg_op = 'UPDATE' and old.fulfillment is not null then old.fulfillment else 'external' end;
    end if;
    if new.fulfillment not in ('hospital', 'external', 'pharmacy') then
        raise exception 'Choose hospital dispensing, outside purchase, or the pharmacist.';
    end if;
    if new.requested_fulfillment is not null and (new.requested_fulfillment not in ('hospital', 'external', 'pharmacy')
        or (new.fulfillment in ('external', 'pharmacy') and new.requested_fulfillment <> new.fulfillment)) then
        raise exception 'The requested medication fulfillment does not match the order.';
    end if;

    if tg_op = 'INSERT' and v_actor is not null then
        new.created_by := (jsonb_populate_record(null::public.prescriptions, jsonb_build_object('created_by', v_actor))).created_by;
        if to_regclass('public.staffs') is not null then
            select coalesce(s.name, new.prescriber_name) into new.prescriber_name from public.staffs s where s.id::text = v_actor limit 1;
        end if;
    end if;

    if tg_op = 'UPDATE' and coalesce(old.dispensed, false) = true and (coalesce(new.dispensed, false) = false or lower(coalesce(new.status, '')) in ('active', 'pending', 'queued')) then
        raise exception 'A dispensed prescription cannot be reopened. Use a correction note or a separate order.';
    end if;
    if lower(coalesce(new.status, '')) = 'dispensed' then
        new.dispensed := true;
        v_transition := tg_op = 'INSERT' or coalesce(old.dispensed, false) = false;
    end if;
    if tg_op = 'UPDATE' and coalesce(old.dispensed, false) = true then
        if old.drug_name is distinct from new.drug_name then
            raise exception 'A dispensed drug cannot be renamed: stock and billing already refer to it. Attach a correction note or create a separate order.';
        end if;
        if old.fulfillment is distinct from new.fulfillment or old.inventory_item_id is distinct from new.inventory_item_id or old.quantity is distinct from new.quantity
            or (old.requested_fulfillment is not null and old.requested_fulfillment is distinct from new.requested_fulfillment) then
            raise exception 'Dispensed fulfillment, inventory and quantity cannot be changed: stock and billing already refer to them. Attach a correction note or create a separate order.';
        end if;
        if (old.dispensed_by is not null and old.dispensed_by is distinct from new.dispensed_by) or (old.dispensed_at is not null and old.dispensed_at is distinct from new.dispensed_at) then
            raise exception 'The recorded dispenser and dispensing time cannot be changed.';
        end if;
    end if;

    if new.fulfillment = 'external' then
        if coalesce(new.dispensed, false) = true or lower(coalesce(new.status, '')) = 'dispensed' then
            raise exception 'An external prescription cannot be dispensed or billed by the hospital.';
        end if;
        new.dispensed := false;
        new.dispensed_at := null;
        new.dispensed_by := null;
        new.inventory_item_id := null;
        new.price := 0;
        if new.external_reason is not null and new.external_reason not in ('out_of_stock', 'not_dispensed_here', 'patient_preference', 'other') then
            raise exception 'Choose a valid external prescription reason.';
        end if;
        if new.quantity is not null and new.quantity < 1 then
            raise exception 'The external quantity must be a whole number of at least 1, or left blank.';
        end if;
        return new;
    end if;

    if tg_op = 'UPDATE' and old.fulfillment = 'external' and new.fulfillment <> 'external' then
        raise exception 'An external prescription cannot be changed into a hospital sale. Create a new order if circumstances change.';
    end if;

    if not v_transition then
        if tg_op = 'UPDATE' and coalesce(old.dispensed, false) = true then
            new.price := old.price; -- A financial correction belongs in Billing, not a repeat dispense.
        end if;
        if new.fulfillment = 'pharmacy' then
            if new.quantity is not null and new.quantity < 1 then raise exception 'The pharmacy quantity must be a whole number of at least 1, or left blank.'; end if;
            if tg_op = 'INSERT' then
                new.price := 0; -- A queued order is priced only when the pharmacist dispenses it.
                new.dispensed_at := null;
                new.dispensed_by := null;
            end if;
        end if;
        return new;
    end if;

    if new.quantity is null then new.quantity := 1; end if;
    if new.quantity < 1 then raise exception 'Enter a whole quantity of at least 1 for hospital dispensing.'; end if;

    if new.inventory_item_id is not null and new.inventory_item_id::text <> '' then
        select i.* into v_inventory from public.drug_inventory i
        where i.id::text = new.inventory_item_id::text for update;
        if not found then raise exception 'The selected inventory drug no longer exists. Prescribe externally or choose another drug.'; end if;
    else
        -- Legacy queued scripts did not store an inventory ID. Resolve only an
        -- unambiguous exact drug name; never guess between strengths/brands.
        select count(*) into v_matches from public.drug_inventory i
        where lower(trim(i.drug_name)) = lower(trim(new.drug_name)) and coalesce(i.is_active, true) = true;
        if v_matches <> 1 then
            raise exception 'Select a stocked inventory drug to dispense here; no unambiguous matching inventory item was found.';
        end if;
        select i.* into v_inventory from public.drug_inventory i
        where lower(trim(i.drug_name)) = lower(trim(new.drug_name)) and coalesce(i.is_active, true) = true
        limit 1 for update;
        new.inventory_item_id := (jsonb_populate_record(null::public.prescriptions, jsonb_build_object('inventory_item_id', v_inventory.id::text))).inventory_item_id;
    end if;

    if coalesce(v_inventory.is_active, true) = false then
        raise exception 'This inventory drug is inactive. Prescribe it externally or choose another drug.';
    end if;
    if lower(trim(coalesce(new.drug_name, ''))) <> lower(trim(v_inventory.drug_name))
       and lower(trim(coalesce(new.drug_name, ''))) is distinct from nullif(lower(trim(coalesce(to_jsonb(v_inventory)->>'generic_name', ''))), '') then
        raise exception 'The selected inventory drug does not match the prescribed drug. Choose the matching strength or prescribe externally.';
    end if;
    if coalesce(v_inventory.quantity, 0) < new.quantity then
        raise exception 'Insufficient hospital stock for %. Available: %. Reduce the quantity or prescribe externally.',
            v_inventory.drug_name, coalesce(v_inventory.quantity, 0);
    end if;
    begin
        v_price := (to_jsonb(v_inventory)->>'price')::numeric;
    exception when others then
        v_price := null;
    end;
    if v_price is null or v_price < 0 then
        raise exception 'This inventory drug has no valid price. Ask staff to price it or prescribe externally.';
    end if;
    new.price := round(v_price * new.quantity, 2);

    if to_regclass('public.drug_batches') is not null then
        select exists(select 1 from public.drug_batches b where b.drug_id::text = v_inventory.id::text) into v_has_batches;
    end if;
    if not v_has_batches then
        v_expiry := public.medication_expiry_date(to_jsonb(v_inventory)->>'expiry_date');
        if v_expiry is not null and v_expiry < v_today then
            raise exception 'This inventory drug has expired. Prescribe it externally; do not dispense it here.';
        end if;
    end if;

    new.fulfillment := 'hospital';
    new.status := 'Dispensed';
    new.dispensed := true;
    new.dispensed_at := coalesce(new.dispensed_at, now());
    new.dispensed_by := (jsonb_populate_record(null::public.prescriptions, jsonb_build_object('dispensed_by', coalesce(nullif(v_actor, ''), new.dispensed_by::text)))).dispensed_by;
    if v_actor is null and new.dispensed_by is null then
        raise exception 'A staff member must be recorded for hospital dispensing.';
    end if;
    return new;
end;
$$;

-- This AFTER trigger is the single owner of stock, batch allocation, dispensing
-- evidence and billing. A failure in any step rolls back the prescription too.
create or replace function public.apply_medication_dispensing()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
    v_inventory public.drug_inventory%rowtype;
    v_batch record;
    v_allocations jsonb := '[]'::jsonb;
    v_has_batches boolean := false;
    v_remaining integer := coalesce(new.quantity, 1);
    v_take integer;
    v_today date := (now() at time zone 'Africa/Lagos')::date;
    v_actor text := coalesce(nullif(auth.uid()::text, ''), new.dispensed_by::text);
    v_payment public.payments%rowtype;
    v_dispensing public.drug_dispensing%rowtype;
    v_bill_exists boolean;
    v_primary_batch text;
    v_amount numeric := coalesce(new.price, 0);
begin
    if coalesce(new.dispensed, false) <> true or new.fulfillment not in ('hospital', 'pharmacy') then return new; end if;
    if tg_op = 'UPDATE' and coalesce(old.dispensed, false) = true then return new; end if;

    select i.* into v_inventory from public.drug_inventory i
    where i.id::text = new.inventory_item_id::text for update;
    if not found then raise exception 'The selected inventory drug no longer exists.'; end if;
    if coalesce(v_inventory.quantity, 0) < v_remaining then
        raise exception 'Insufficient hospital stock for %. Available: %.', v_inventory.drug_name, coalesce(v_inventory.quantity, 0);
    end if;

    if to_regclass('public.drug_batches') is not null then
        select exists(select 1 from public.drug_batches b where b.drug_id::text = v_inventory.id::text) into v_has_batches;
        if v_has_batches then
            for v_batch in
                select b.* from public.drug_batches b
                where b.drug_id::text = v_inventory.id::text
                  and coalesce(b.quantity, 0) > 0
                  and public.medication_expiry_date(to_jsonb(b)->>'expiry_date') >= v_today
                order by public.medication_expiry_date(to_jsonb(b)->>'expiry_date'), b.id::text
                for update of b
            loop
                exit when v_remaining = 0;
                v_take := least(v_remaining, v_batch.quantity);
                update public.drug_batches set quantity = quantity - v_take where id = v_batch.id;
                v_allocations := v_allocations || jsonb_build_array(jsonb_build_object(
                    'batch_id', v_batch.id::text, 'batch_number', v_batch.batch_number,
                    'expiry_date', to_jsonb(v_batch)->>'expiry_date', 'quantity', v_take
                ));
                if v_primary_batch is null then v_primary_batch := v_batch.batch_number; end if;
                v_remaining := v_remaining - v_take;
            end loop;
            if v_remaining > 0 then
                raise exception 'Not enough unexpired batch stock for %. Available tracked stock is insufficient; prescribe externally.', v_inventory.drug_name;
            end if;
        end if;
    end if;

    if not v_has_batches then
        v_primary_batch := to_jsonb(v_inventory)->>'batch_number';
        v_allocations := jsonb_build_array(jsonb_build_object(
            'batch_number', v_primary_batch, 'expiry_date', to_jsonb(v_inventory)->>'expiry_date', 'quantity', new.quantity
        ));
    end if;

    update public.drug_inventory set quantity = quantity - new.quantity where id = v_inventory.id;

    v_dispensing := jsonb_populate_record(null::public.drug_dispensing, jsonb_build_object(
        'dispensed_by', v_actor, 'prescription_id', new.id::text, 'patient_id', new.patient_id::text));
    insert into public.drug_dispensing (prescription_id, patient_id, dispensed_by, dispensed_at, drug_name, quantity, batch_number, allocation_key, batch_allocations)
    values (v_dispensing.prescription_id, v_dispensing.patient_id, v_dispensing.dispensed_by, new.dispensed_at, new.drug_name, new.quantity, v_primary_batch, new.id::text, v_allocations)
    on conflict (allocation_key) where allocation_key is not null do nothing;

    if v_amount > 0 then
        select exists(select 1 from public.payments p
            where p.prescription_id::text = new.id::text
              and (p.category is null or lower(p.category) = 'pharmacy')) into v_bill_exists;
        if not v_bill_exists then
            v_payment := jsonb_populate_record(null::public.payments, jsonb_build_object('processed_by', v_actor, 'prescription_id', new.id::text, 'patient_id', new.patient_id::text));
            insert into public.payments (patient_id, amount, amount_kobo, amount_paid_kobo, description, category, status, processed_by, invoice_no, notes, prescription_id, medication_charge_key)
            values (v_payment.patient_id, v_amount, round(v_amount * 100)::bigint, 0, 'Pharmacy: ' || new.drug_name, 'pharmacy', 'pending', v_payment.processed_by,
                'RX-' || replace(new.id::text, '-', ''), new.notes, v_payment.prescription_id, new.id::text)
            on conflict (medication_charge_key) where medication_charge_key is not null do nothing;
        end if;
    end if;
    return new;
end;
$$;

drop trigger if exists trg_guard_medication_fulfillment on public.prescriptions;
create trigger trg_guard_medication_fulfillment before insert or update on public.prescriptions
for each row execute function public.guard_medication_fulfillment();

drop trigger if exists trg_apply_medication_dispensing on public.prescriptions;
create trigger trg_apply_medication_dispensing after insert or update on public.prescriptions
for each row execute function public.apply_medication_dispensing();

-- Route and frequency are clinical content too; preserve the existing 24h
-- amendment policy for these newly persisted fields when that migration exists.
do $$ begin
    if to_regprocedure('public.enforce_amendment_window()') is not null then
        execute 'drop trigger if exists trg_amendment_window on public.prescriptions';
        execute 'create trigger trg_amendment_window before update on public.prescriptions for each row execute function public.enforce_amendment_window(''created_by'', ''created_at'', ''drug_name,dosage,duration,notes,route,frequency'')';
    end if;
end $$;

-- The dispensing/payment records can also be written by older clients. Keep
-- external orders chart-only even when those clients bypass the new service.
create or replace function public.guard_medication_dispensing_record()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare v_rx public.prescriptions%rowtype;
begin
    if new.prescription_id is null then return new; end if;
    select p.* into v_rx from public.prescriptions p where p.id::text = new.prescription_id::text;
    if found then
        if v_rx.fulfillment = 'external' then
            raise exception 'An external prescription cannot be dispensed by the hospital.';
        end if;
        if coalesce(v_rx.dispensed, false) <> true then
            raise exception 'Mark the prescription dispensed before recording hospital dispensing evidence.';
        end if;
    end if;
    if tg_op = 'INSERT' and exists (
        select 1 from public.drug_dispensing d where d.prescription_id::text = new.prescription_id::text
    ) then
        if new.allocation_key = new.prescription_id::text then return null; end if;
        raise exception 'A dispensing record already exists for this prescription.';
    end if;
    return new;
end;
$$;

drop trigger if exists trg_guard_medication_dispensing_record on public.drug_dispensing;
create trigger trg_guard_medication_dispensing_record before insert or update on public.drug_dispensing
for each row execute function public.guard_medication_dispensing_record();

create or replace function public.guard_medication_payment()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
    if new.prescription_id is not null and exists (
        select 1 from public.prescriptions p where p.id::text = new.prescription_id::text and p.fulfillment = 'external'
    ) then
        raise exception 'An external prescription cannot be billed by the hospital.';
    end if;
    return new;
end;
$$;

drop trigger if exists trg_guard_medication_payment on public.payments;
create trigger trg_guard_medication_payment before insert or update on public.payments
for each row execute function public.guard_medication_payment();

-- The doctor is permitted to record dispensing evidence, not to edit inventory
-- or batches directly. The trigger above performs those writes atomically.
drop policy if exists "drug_dispensing insert pharmacist" on public.drug_dispensing;
create policy "drug_dispensing insert pharmacist" on public.drug_dispensing
for insert to authenticated with check (public.staff_can('Pharmacist') or public.staff_can('Doctor'));

-- Batch RPC: mixed doctor-handled, external and explicit pharmacist orders are
-- all-or-nothing. Idempotency is per line so retries never duplicate work.
create or replace function public.save_medication_orders(p_patient_id text, p_consultation_id text, p_operation_id text, p_items jsonb)
returns setof public.prescriptions
language plpgsql security invoker set search_path = public
as $$
declare
    v_actor text := auth.uid()::text;
    v_item jsonb;
    v_existing public.prescriptions%rowtype;
    v_new public.prescriptions%rowtype;
    v_saved public.prescriptions%rowtype;
    v_payload jsonb;
    v_key text;
    v_seen text[] := '{}'::text[];
    v_index integer := 0;
    v_mode text;
    v_quantity integer;
    v_operation text := coalesce(nullif(trim(p_operation_id), ''), gen_random_uuid()::text);
    v_drug text;
    v_dosage text;
    v_inventory text;
    v_reason text;
begin
    if v_actor is null or not public.staff_can('Doctor') then
        raise exception 'Only a doctor may prescribe or dispense medication.';
    end if;
    if nullif(trim(p_patient_id), '') is null then raise exception 'A patient is required.'; end if;
    if not exists (select 1 from public.patients p where p.id::text = p_patient_id) then raise exception 'Patient not found.'; end if;
    if nullif(trim(p_consultation_id), '') is not null and not exists (
        select 1 from public.consultations c where c.id::text = p_consultation_id and c.patient_id::text = p_patient_id
    ) then raise exception 'The consultation does not belong to this patient.'; end if;
    if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
        raise exception 'Add at least one medication.';
    end if;
    if jsonb_array_length(p_items) > 50 then raise exception 'Save at most 50 medications at once.'; end if;

    for v_item in select value from jsonb_array_elements(p_items) loop
        v_index := v_index + 1;
        if jsonb_typeof(v_item) <> 'object' then raise exception 'Invalid medication order.'; end if;
        v_drug := nullif(trim(coalesce(v_item->>'drugName', '')), '');
        v_dosage := nullif(trim(coalesce(v_item->>'dosage', '')), '');
        v_mode := lower(trim(coalesce(v_item->>'fulfillment', '')));
        v_inventory := nullif(trim(coalesce(v_item->>'inventoryItemId', '')), '');
        v_reason := nullif(trim(coalesce(v_item->>'externalReason', '')), '');
        v_key := coalesce(nullif(trim(coalesce(v_item->>'requestKey', '')), ''), v_operation || ':' || v_index::text);
        if v_drug is null then raise exception 'Enter a drug name for medication %.', v_index; end if;
        if v_dosage is null then raise exception 'Enter the dosage for %.', v_drug; end if;
        if v_mode not in ('hospital', 'external', 'pharmacy') then raise exception 'Choose hospital dispensing, outside purchase, or the pharmacist for %.', v_drug; end if;
        if v_key = any(v_seen) then raise exception 'Each medication needs a distinct request key.'; end if;
        v_seen := array_append(v_seen, v_key);
        if v_item ? 'quantity' and v_item->>'quantity' is not null then
            if (v_item->>'quantity') !~ '^[0-9]+$' then raise exception 'Quantity must be a whole number for %.', v_drug; end if;
            v_quantity := (v_item->>'quantity')::integer;
            if v_quantity < 1 then raise exception 'Quantity must be at least 1 for %.', v_drug; end if;
        else v_quantity := case when v_mode = 'hospital' then 1 else null end;
        end if;
        if v_mode = 'hospital' and v_inventory is null then
            raise exception 'Select a stocked inventory drug to dispense % here, or prescribe it externally.', v_drug;
        end if;
        if v_mode = 'external' then v_inventory := null; v_reason := coalesce(v_reason, null); else v_reason := null; end if;
        if v_mode = 'pharmacy' and v_inventory is not null then
            if not exists (select 1 from public.drug_inventory i where i.id::text = v_inventory
                and (lower(trim(i.drug_name)) = lower(v_drug) or lower(trim(coalesce(to_jsonb(i)->>'generic_name', ''))) = lower(v_drug))) then
                raise exception 'The selected inventory drug does not match the prescribed drug. Choose the matching strength or leave it for the pharmacist.';
            end if;
        end if;

        -- Serialize retries for the same line, including when no row exists yet.
        perform pg_advisory_xact_lock(hashtext(v_key));
        select p.* into v_existing from public.prescriptions p where p.request_key = v_key for update;
        if found then
            if v_existing.patient_id::text <> p_patient_id or coalesce(v_existing.created_by::text, v_actor) <> v_actor
                or v_existing.drug_name is distinct from v_drug or v_existing.dosage is distinct from v_dosage
                or coalesce(v_existing.requested_fulfillment, v_existing.fulfillment) is distinct from v_mode
                or (not (v_mode = 'pharmacy' and coalesce(v_existing.dispensed, false) = true) and
                    (v_existing.inventory_item_id::text is distinct from v_inventory or v_existing.quantity is distinct from v_quantity))
                or coalesce(v_existing.consultation_id::text, '') is distinct from coalesce(p_consultation_id, '')
                or coalesce(v_existing.duration, '') is distinct from trim(coalesce(v_item->>'duration', ''))
                or coalesce(v_existing.notes, '') is distinct from trim(coalesce(v_item->>'notes', ''))
                or coalesce(v_existing.route, '') is distinct from trim(coalesce(v_item->>'route', ''))
                or coalesce(v_existing.frequency, '') is distinct from trim(coalesce(v_item->>'frequency', ''))
                or coalesce(v_existing.external_reason, '') is distinct from coalesce(v_reason, '') then
                raise exception 'A different medication was already saved for this request. Refresh before retrying.';
            end if;
            return next v_existing;
            continue;
        end if;

        v_payload := jsonb_build_object(
            'patient_id', p_patient_id, 'consultation_id', nullif(trim(p_consultation_id), ''), 'created_by', v_actor, 'doctor_id', v_actor,
            'pharmacist_id', null, 'drug_name', v_drug, 'dosage', v_dosage,
            'duration', nullif(trim(coalesce(v_item->>'duration', '')), ''), 'notes', nullif(trim(coalesce(v_item->>'notes', '')), ''),
            'route', nullif(trim(coalesce(v_item->>'route', '')), ''), 'frequency', nullif(trim(coalesce(v_item->>'frequency', '')), ''),
            'fulfillment', v_mode, 'requested_fulfillment', v_mode, 'external_reason', v_reason, 'inventory_item_id', v_inventory, 'quantity', v_quantity,
            'request_key', v_key, 'price', 0, 'status', case when v_mode = 'hospital' then 'Dispensed' else 'Active' end,
            'dispensed', v_mode = 'hospital', 'dispensed_at', case when v_mode = 'hospital' then now() else null end,
            'dispensed_by', case when v_mode = 'hospital' then v_actor else null end
        );
        v_new := jsonb_populate_record(null::public.prescriptions, v_payload);
        insert into public.prescriptions (patient_id, consultation_id, created_by, doctor_id, pharmacist_id, drug_name, dosage, duration, notes, route, frequency,
            fulfillment, requested_fulfillment, external_reason, inventory_item_id, quantity, request_key, price, status, dispensed, dispensed_at, dispensed_by)
        values (v_new.patient_id, v_new.consultation_id, v_new.created_by, v_new.doctor_id, v_new.pharmacist_id, v_new.drug_name, v_new.dosage, v_new.duration,
            v_new.notes, v_new.route, v_new.frequency, v_new.fulfillment, v_new.requested_fulfillment, v_new.external_reason, v_new.inventory_item_id, v_new.quantity,
            v_new.request_key, v_new.price, v_new.status, v_new.dispensed, v_new.dispensed_at, v_new.dispensed_by)
        returning * into v_saved;
        return next v_saved;
    end loop;
end;
$$;

revoke all on function public.save_medication_orders(text, text, text, jsonb) from public, anon;
grant execute on function public.save_medication_orders(text, text, text, jsonb) to authenticated;
