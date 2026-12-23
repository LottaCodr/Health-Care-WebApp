import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import {
    isExternalMedication, isPharmacyWork, medicationDraftHasContent, medicationInventoryIssue,
    medicationLineTotal, medicationOrderErrors, medicationRequestedFulfillment, normalizeMedicationOrder, getMedicationRouteStatus,
    type MedicationOrderInput,
} from "../lib/utils/medication-fulfillment.ts";

const DOCTOR = "11111111-1111-4111-8111-111111111111";
const PHARMACIST = "22222222-2222-4222-8222-222222222222";
const PATIENT = "33333333-3333-4333-8333-333333333333";
const CONSULTATION = "44444444-4444-4444-8444-444444444444";
const DRUG = "55555555-5555-4555-8555-555555555555";
const ZERO = "66666666-6666-4666-8666-666666666666";
const EXPIRED = "77777777-7777-4777-8777-777777777777";
const INACTIVE = "88888888-8888-4888-8888-888888888888";
const HISTORICAL = "99999999-9999-4999-8999-999999999999";
const EXTERNAL_HISTORY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DISPENSED_HISTORY = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PHARMACY_DRUG = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const migration = await readFile(new URL("../supabase/migrations/20261223090000_doctor_medication_fulfillment.sql", import.meta.url), "utf8");

function fixture(textIds = false, withBatches = true): string {
    const id = textIds ? "text" : "uuid";
    const defaultId = textIds ? "gen_random_uuid()::text" : "gen_random_uuid()";
    return `
        create schema auth;
        create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.staff_id', true), '')::uuid $$;
        create role authenticated;
        create role anon;
        grant usage on schema public, auth to authenticated;
        create table public.staffs (id ${id} primary key, name text, role text, is_active boolean default true);
        create table public.patients (id ${id} primary key, name text, status text);
        create table public.consultations (id ${id} primary key, patient_id ${id});
        create table public.prescriptions (
            id ${id} primary key default ${defaultId}, patient_id ${id} not null, pharmacist_id ${id},
            drug_name text, dosage text, duration text, notes text, status text default 'Active',
            dispensed boolean default false, dispensed_at timestamptz, dispensed_by ${id}, created_by text, doctor_id ${id},
            price numeric(12,2) default 0, created_at timestamptz default now(), updated_at timestamptz default now()
        );
        create table public.drug_inventory (
            id ${id} primary key default ${defaultId}, drug_name text not null, generic_name text,
            quantity integer not null default 0, price numeric(12,2), unit text default 'tablet', reorder_level integer default 5
        );
        create table public.drug_dispensing (
            id ${id} primary key default ${defaultId}, prescription_id ${id}, patient_id ${id} not null,
            dispensed_by ${id}, dispensed_at timestamptz default now(), created_at timestamptz default now()
        );
        create table public.payments (
            id ${id} primary key default ${defaultId}, patient_id ${id} not null, amount numeric(12,2),
            description text, status text default 'pending', processed_by ${id}, created_at timestamptz default now()
        );
        ${withBatches ? `create table public.drug_batches (
            id ${id} primary key default ${defaultId}, drug_id ${id} not null, batch_number text not null,
            expiry_date date not null, quantity integer not null default 0
        );` : ""}
        create function public.staff_can(role_group text) returns boolean language sql stable security definer set search_path = public as $$
            select exists(select 1 from public.staffs s where s.id::text = auth.uid()::text and (s.role = 'Admin' or s.role = role_group));
        $$;
        grant execute on function public.staff_can(text) to authenticated;
        grant select on public.staffs, public.patients, public.consultations, public.drug_inventory to authenticated;
        grant select, insert, update on public.prescriptions, public.drug_dispensing, public.payments to authenticated;
        ${withBatches ? "grant select on public.drug_batches to authenticated;" : ""}
        alter table public.prescriptions enable row level security;
        alter table public.drug_dispensing enable row level security;
        alter table public.payments enable row level security;
        alter table public.drug_inventory enable row level security;
        create policy rx_read on public.prescriptions for select to authenticated using (true);
        create policy rx_insert on public.prescriptions for insert to authenticated with check (public.staff_can('Doctor'));
        create policy rx_update on public.prescriptions for update to authenticated using (public.staff_can('Doctor') or public.staff_can('Pharmacist')) with check (public.staff_can('Doctor') or public.staff_can('Pharmacist'));
        create policy dispense_read on public.drug_dispensing for select to authenticated using (true);
        create policy payment_read on public.payments for select to authenticated using (true);
        create policy payment_insert on public.payments for insert to authenticated with check (public.staff_can('Doctor') or public.staff_can('Pharmacist'));
        create policy inventory_read on public.drug_inventory for select to authenticated using (true);
        create policy inventory_update on public.drug_inventory for update to authenticated using (public.staff_can('Pharmacist')) with check (public.staff_can('Pharmacist'));
        insert into public.staffs (id, name, role) values ('${DOCTOR}', 'Dr Test', 'Doctor'), ('${PHARMACIST}', 'Pharm Test', 'Pharmacist');
        insert into public.patients (id, name, status) values ('${PATIENT}', 'Patient', 'under-consultation');
        insert into public.consultations (id, patient_id) values ('${CONSULTATION}', '${PATIENT}');
        insert into public.drug_inventory (id, drug_name, generic_name, quantity, price) values
            ('${DRUG}', 'Amoxicillin 500mg', 'Amoxicillin', 10, 125.50),
            ('${ZERO}', 'Free sample', 'Free sample', 3, 0),
            ('${EXPIRED}', 'Expired drug', 'Expired drug', 5, 50),
            ('${INACTIVE}', 'Inactive drug', 'Inactive drug', 5, 50),
            ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Legacy queued', 'Legacy queued', 3, 40),
            ('${PHARMACY_DRUG}', 'Pharmacy queued', 'Pharmacy queued', 2, 75);
        ${withBatches ? `insert into public.drug_batches (drug_id, batch_number, expiry_date, quantity) values
            ('${DRUG}', 'EXPIRED', current_date - 2, 2), ('${DRUG}', 'EARLY', current_date + 10, 3), ('${DRUG}', 'LATE', current_date + 30, 7);` : ""}
        insert into public.prescriptions (id, patient_id, drug_name, dosage, status, dispensed, updated_at) values
            ('${HISTORICAL}', '${PATIENT}', 'Legacy queued', '1 tablet', 'Active', false, '2020-01-02T03:04:05Z'),
            ('${EXTERNAL_HISTORY}', '${PATIENT}', 'Legacy outside', '1 tablet', 'External', false, '2020-01-02T03:04:05Z'),
            ('${DISPENSED_HISTORY}', '${PATIENT}', 'Legacy dispensed', '1 tablet', 'Dispensed', true, '2020-01-02T03:04:05Z');
        create function public.set_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end; $$;
        create trigger prescriptions_updated_at before update on public.prescriptions for each row execute function public.set_updated_at();
        create function public.create_payment_for_prescription() returns trigger language plpgsql as $$ begin return new; end; $$;
        create trigger old_payment_trigger before update on public.prescriptions for each row execute function public.create_payment_for_prescription();
        create function public.deduct_drug_inventory() returns trigger language plpgsql as $$ begin return new; end; $$;
        create trigger old_stock_trigger before update on public.prescriptions for each row execute function public.deduct_drug_inventory();
        create function public.enforce_amendment_window() returns trigger language plpgsql as $$ begin return new; end; $$;
    `;
}

async function database(textIds = false, withBatches = true) {
    const db = new PGlite();
    await db.exec(fixture(textIds, withBatches));
    await db.exec(migration);
    await db.exec(`update public.drug_inventory set expiry_date = current_date - 1 where id::text = '${EXPIRED}'; update public.drug_inventory set is_active = false where id::text = '${INACTIVE}';`);
    await db.exec("set role authenticated;");
    return db;
}

async function actor(db: PGlite, id: string) { await db.query("select set_config('test.staff_id', $1, false)", [id]); }
async function rows(db: PGlite, sql: string, params: unknown[] = []) { return (await db.query<Record<string, any>>(sql, params)).rows; }
async function save(db: PGlite, operation: string, items: unknown[], patient = PATIENT, consultation: string | null = CONSULTATION) {
    return rows(db, "select * from public.save_medication_orders($1, $2, $3, $4::jsonb)", [patient, consultation, operation, JSON.stringify(items)]);
}
const external = (drugName = "Outside drug", overrides: Partial<MedicationOrderInput> = {}): MedicationOrderInput => ({ drugName, dosage: "1 tablet daily", fulfillment: "external", ...overrides });
const hospital = (drugName = "Amoxicillin 500mg", inventoryItemId = DRUG, overrides: Partial<MedicationOrderInput> = {}): MedicationOrderInput => ({ drugName, dosage: "1 tablet daily", fulfillment: "hospital", inventoryItemId, quantity: 1, ...overrides });

assert.equal(isExternalMedication({ fulfillment: "external", status: "Active" }), true);
assert.equal(isExternalMedication({ status: "Prescribed Externally" }), true);
assert.equal(isPharmacyWork({ fulfillment: "external", status: "Active" }), false);
assert.equal(isPharmacyWork({ fulfillment: "pharmacy", status: "Active", dispensed: false }), true);
assert.equal(isPharmacyWork({ fulfillment: "hospital", dispensed: true }), false);
assert.equal(isPharmacyWork({ fulfillment: "hospital", dispensed: false, status: "Active" }), false);
assert.equal(isPharmacyWork({ fulfillment: "pharmacy", dispensed: true, status: "Dispensed" }), false);
assert.equal(medicationRequestedFulfillment({ fulfillment: "hospital", requested_fulfillment: "pharmacy" }), "pharmacy");
assert.equal(getMedicationRouteStatus("sent-to-pharmacy"), "awaiting-front-desk");
assert.equal(getMedicationRouteStatus("admitted"), "admitted");
assert.equal(medicationDraftHasContent({ frequency: "BD" }), false);
assert.equal(medicationDraftHasContent({ drugName: "Test" }), true);
assert.equal(medicationLineTotal({ id: DRUG, drug_name: "Test", price: 125.5 }, 4), 502);
assert.match(medicationInventoryIssue({ id: DRUG, drug_name: "Test", quantity: 2, price: 10 }, 3) ?? "", /Only 2/);
assert.match(medicationInventoryIssue({ id: DRUG, drug_name: "Test", quantity: 2, price: null }) ?? "", /valid catalog price/);
assert.equal(normalizeMedicationOrder({ ...external(), inventoryItemId: DRUG, quantity: undefined }).inventoryItemId, undefined);
assert.match(medicationOrderErrors({ ...hospital(), quantity: 0 })[0], /whole quantity/);
assert.match(medicationOrderErrors({ ...external(), quantity: 1.5 })[0], /whole number/);
assert.deepEqual(medicationOrderErrors({ drugName: "Queued", dosage: "1 tablet", fulfillment: "pharmacy" }), []);
assert.match(medicationOrderErrors({ drugName: "Queued", dosage: "1 tablet", fulfillment: "pharmacy", quantity: 0 })[0], /pharmacy quantity/i);

const db = await database();
try {
    await actor(db, DOCTOR);
    const history = await rows(db, "select id, fulfillment from public.prescriptions order by drug_name");
    assert.deepEqual(Object.fromEntries(history.map((row) => [row.id, row.fulfillment])), { [HISTORICAL]: "pharmacy", [EXTERNAL_HISTORY]: "external", [DISPENSED_HISTORY]: "hospital" });
    assert.equal((await rows(db, "select count(*)::int as n from public.prescriptions where id in ($1,$2,$3) and updated_at = '2020-01-02T03:04:05Z'::timestamptz", [HISTORICAL, EXTERNAL_HISTORY, DISPENSED_HISTORY]))[0].n, 3, "history classification must preserve updated_at");
    assert.equal((await rows(db, "select tgenabled from pg_trigger where tgname = 'prescriptions_updated_at' and tgrelid = 'public.prescriptions'::regclass"))[0].tgenabled, "O");
    assert.equal((await rows(db, "select count(*)::int as n from public.drug_dispensing"))[0].n, 0);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments"))[0].n, 0);
    const triggers = await rows(db, "select tgname, tgenabled from pg_trigger where tgname in ('old_payment_trigger', 'old_stock_trigger') order by tgname");
    assert.deepEqual(triggers.map((row) => row.tgenabled), ["D", "D"]);
    const amendment = await rows(db, "select tgargs from pg_trigger where tgname = 'trg_amendment_window' and tgrelid = 'public.prescriptions'::regclass");
    assert.equal(amendment.length, 1);

    const outside = await save(db, "outside", [external("Outside drug", { requestKey: "outside-line", inventoryItemId: DRUG, quantity: 7, externalReason: "not_dispensed_here", route: "oral", frequency: "OD" })]);
    assert.equal(outside[0].fulfillment, "external");
    assert.equal(outside[0].inventory_item_id, null);
    assert.equal(Number(outside[0].price), 0);
    assert.equal(outside[0].dispensed, false);
    assert.equal(outside[0].dispensed_at, null);
    assert.equal(outside[0].created_by, DOCTOR);
    assert.equal(outside[0].doctor_id, DOCTOR);
    assert.equal(outside[0].prescriber_name, "Dr Test");
    assert.equal(outside[0].consultation_id, CONSULTATION);
    assert.equal(outside[0].pharmacist_id, null);
    assert.equal(outside[0].external_reason, "not_dispensed_here");
    assert.equal(outside[0].quantity, 7);
    assert.equal((await rows(db, "select quantity from public.drug_inventory where id = $1", [DRUG]))[0].quantity, 10);
    assert.equal((await rows(db, "select count(*)::int as n from public.drug_dispensing"))[0].n, 0);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments"))[0].n, 0);

    const mixed = [hospital("Amoxicillin 500mg", DRUG, { quantity: 4, requestKey: "mixed-hospital" }), external("Outside second", { requestKey: "mixed-external" })];
    const saved = await save(db, "mixed", mixed);
    assert.deepEqual(saved.map((row) => row.fulfillment), ["hospital", "external"]);
    assert.equal(Number(saved[0].price), 502);
    assert.equal(saved[0].dispensed_by, DOCTOR);
    assert.equal(saved[0].dispensed_at !== null, true);
    assert.equal((await rows(db, "select quantity from public.drug_inventory where id = $1", [DRUG]))[0].quantity, 6);
    const batches = await rows(db, "select batch_number, quantity from public.drug_batches where drug_id = $1 order by expiry_date", [DRUG]);
    assert.deepEqual(batches.map((row) => [row.batch_number, row.quantity]), [["EXPIRED", 2], ["EARLY", 0], ["LATE", 6]]);
    const dispensing = await rows(db, "select * from public.drug_dispensing where prescription_id = $1", [saved[0].id]);
    assert.equal(dispensing.length, 1);
    assert.equal(dispensing[0].quantity, 4);
    assert.equal(dispensing[0].batch_number, "EARLY");
    assert.deepEqual(dispensing[0].batch_allocations.map((batch: any) => [batch.batch_number, batch.quantity]), [["EARLY", 3], ["LATE", 1]]);
    assert.equal(dispensing[0].dispensed_by, DOCTOR);
    const bill = (await rows(db, "select * from public.payments where prescription_id = $1", [saved[0].id]))[0];
    assert.equal(Number(bill.amount), 502);
    assert.equal(Number(bill.amount_kobo), 50200);
    assert.equal(Number(bill.amount_paid_kobo), 0);
    assert.equal(bill.status, "pending");
    assert.equal(bill.category, "pharmacy");
    assert.equal(bill.processed_by, DOCTOR);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments where prescription_id = $1", [saved[1].id]))[0].n, 0);

    const retry = await save(db, "mixed", mixed);
    assert.deepEqual(retry.map((row) => row.id), saved.map((row) => row.id));
    assert.equal((await rows(db, "select quantity from public.drug_inventory where id = $1", [DRUG]))[0].quantity, 6);
    assert.equal((await rows(db, "select count(*)::int as n from public.drug_dispensing"))[0].n, 1);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments"))[0].n, 1);
    await assert.rejects(save(db, "mixed", [hospital("Amoxicillin 500mg", DRUG, { quantity: 2, requestKey: "mixed-hospital" })]), /different medication/i);

    await assert.rejects(save(db, "failure", [external("Must rollback", { requestKey: "rollback-external" }), hospital("Amoxicillin 500mg", DRUG, { quantity: 99, requestKey: "rollback-hospital" })]), /Insufficient hospital stock/);
    assert.equal((await rows(db, "select count(*)::int as n from public.prescriptions where request_key = 'rollback-external'"))[0].n, 0);
    assert.equal((await rows(db, "select quantity from public.drug_inventory where id = $1", [DRUG]))[0].quantity, 6);
    await assert.rejects(save(db, "mismatch", [hospital("Wrong drug", DRUG)]), /does not match/i);
    await assert.rejects(save(db, "inactive", [hospital("Inactive drug", INACTIVE)]), /inactive/i);
    await assert.rejects(save(db, "expired", [hospital("Expired drug", EXPIRED)]), /expired/i);
    await assert.rejects(save(db, "invalid-quantity", [external("Invalid", { quantity: 1.5 })]), /whole number/);
    await assert.rejects(save(db, "invalid-reason", [external("Invalid", { externalReason: "invalid" })]), /valid external/);
    await assert.rejects(save(db, "bad-patient", [external()], "ffffffff-ffff-4fff-8fff-ffffffffffff"), /Patient not found/);
    await assert.rejects(save(db, "bad-consultation", [external()], PATIENT, "ffffffff-ffff-4fff-8fff-ffffffffffff"), /does not belong/);

    await assert.rejects(rows(db, "update public.prescriptions set dispensed = true, status = 'Dispensed' where id = $1", [outside[0].id]), /external prescription cannot be dispensed/i);
    await assert.rejects(rows(db, "insert into public.payments (patient_id, amount, description, prescription_id) values ($1, 10, 'Bad', $2)", [PATIENT, outside[0].id]), /external prescription cannot be billed/i);
    await assert.rejects(rows(db, "insert into public.drug_dispensing (patient_id, prescription_id) values ($1, $2)", [PATIENT, outside[0].id]), /external prescription cannot be dispensed/i);
    await assert.rejects(rows(db, "update public.prescriptions set dispensed = false where id = $1", [saved[0].id]), /cannot be reopened/i);
    await assert.rejects(rows(db, "update public.prescriptions set drug_name = 'Renamed' where id = $1", [saved[0].id]), /cannot be renamed/i);
    await assert.rejects(rows(db, "update public.prescriptions set quantity = 9 where id = $1", [saved[0].id]), /inventory and quantity cannot be changed/i);

    const free = await save(db, "free", [hospital("Free sample", ZERO)]);
    assert.equal(Number(free[0].price), 0);
    assert.equal((await rows(db, "select quantity from public.drug_inventory where id = $1", [ZERO]))[0].quantity, 2);
    assert.equal((await rows(db, "select count(*)::int as n from public.drug_dispensing where prescription_id = $1", [free[0].id]))[0].n, 1);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments where prescription_id = $1", [free[0].id]))[0].n, 0);

    const queuedInput = { drugName: "Pharmacy queued", dosage: "1 tablet", fulfillment: "pharmacy", inventoryItemId: PHARMACY_DRUG, quantity: 2, requestKey: "explicit-queue" } as const;
    const queued = await save(db, "explicit-queue", [queuedInput, { drugName: "Free text queued", dosage: "As prescribed", fulfillment: "pharmacy", requestKey: "free-queue" }]);
    assert.deepEqual(queued.map((row) => row.fulfillment), ["pharmacy", "pharmacy"]);
    assert.equal(queued[0].requested_fulfillment, "pharmacy");
    assert.equal(queued[0].dispensed, false);
    assert.equal(queued[0].dispensed_by, null);
    assert.equal(Number(queued[0].price), 0);
    assert.equal(queued[1].inventory_item_id, null);
    assert.equal((await rows(db, "select quantity from public.drug_inventory where id = $1", [PHARMACY_DRUG]))[0].quantity, 2);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments where prescription_id = $1", [queued[0].id]))[0].n, 0);
    assert.equal((await rows(db, "select count(*)::int as n from public.drug_dispensing where prescription_id = $1", [queued[0].id]))[0].n, 0);
    await assert.rejects(save(db, "queue-mismatch", [{ drugName: "Wrong queued drug", dosage: "1", fulfillment: "pharmacy", inventoryItemId: PHARMACY_DRUG }]), /does not match/i);

    await actor(db, PHARMACIST);
    await assert.rejects(save(db, "pharmacist-new", [external("Denied")]), /Only a doctor/);
    await rows(db, "update public.prescriptions set dispensed = true, status = 'Dispensed' where id = $1", [queued[0].id]);
    const explicitDone = (await rows(db, "select * from public.prescriptions where id = $1", [queued[0].id]))[0];
    assert.equal(explicitDone.fulfillment, "hospital");
    assert.equal(explicitDone.requested_fulfillment, "pharmacy");
    assert.equal(explicitDone.dispensed_by, PHARMACIST);
    assert.equal(Number(explicitDone.price), 150);
    assert.equal((await rows(db, "select quantity from public.drug_inventory where id = $1", [PHARMACY_DRUG]))[0].quantity, 0);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments where prescription_id = $1", [queued[0].id]))[0].n, 1);
    await actor(db, DOCTOR);
    const queuedRetry = await save(db, "explicit-queue", [queuedInput]);
    assert.equal(queuedRetry[0].id, queued[0].id);
    assert.equal(queuedRetry[0].dispensed, true);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments where prescription_id = $1", [queued[0].id]))[0].n, 1);
    await actor(db, PHARMACIST);
    await rows(db, "update public.prescriptions set dispensed = true, status = 'Dispensed' where id = $1", [HISTORICAL]);
    const legacy = (await rows(db, "select * from public.prescriptions where id = $1", [HISTORICAL]))[0];
    assert.equal(legacy.fulfillment, "hospital");
    assert.equal(legacy.dispensed_by, PHARMACIST);
    assert.equal(Number(legacy.price), 40);
    assert.equal((await rows(db, "select quantity from public.drug_inventory where drug_name = 'Legacy queued'"))[0].quantity, 2);
    assert.equal((await rows(db, "select count(*)::int as n from public.payments where prescription_id = $1", [HISTORICAL]))[0].n, 1);
} finally {
    await db.exec("reset role;");
    await db.close();
}

const textDb = await database(true, false);
try {
    await actor(textDb, DOCTOR);
    const saved = await save(textDb, "text", [hospital("Amoxicillin 500mg", DRUG, { quantity: 2 }), external("Text outside")]);
    assert.deepEqual(saved.map((row) => row.fulfillment), ["hospital", "external"]);
    assert.equal((await rows(textDb, "select quantity from public.drug_inventory where id = $1", [DRUG]))[0].quantity, 8);
    assert.equal((await rows(textDb, "select count(*)::int as n from public.payments"))[0].n, 1);
    assert.equal((await rows(textDb, "select count(*)::int as n from public.drug_dispensing"))[0].n, 1);
    await textDb.exec("reset role;");
    await textDb.exec(migration);
    await textDb.exec("set role authenticated;");
    await actor(textDb, DOCTOR);
    const retry = await save(textDb, "text", [hospital("Amoxicillin 500mg", DRUG, { quantity: 2 }), external("Text outside")]);
    assert.deepEqual(retry.map((row) => row.id), saved.map((row) => row.id));
} finally {
    await textDb.exec("reset role;");
    await textDb.close();
}

console.log("✓ External prescriptions are chart-only; no hospital stock, dispensing, payment or pharmacy work.");
console.log("✓ Mixed orders are atomic; catalog price × quantity, FEFO, dispensing identity and billing are recorded once.");
console.log("✓ Retries, wrong-patient/consultation, stock/expiry/inactive/mismatch guards and explicit plus legacy pharmacist dispensing pass.");
console.log("✓ Migration is rerunnable and supports UUID/text legacy schemas, with and without batch tables.");
