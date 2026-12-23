import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { createMockSupabase } from "./dev-harness/mock-supabase.mjs";

const DOCTOR = "11111111-1111-4111-8111-111111111111";
const LAB = "22222222-2222-4222-8222-222222222222";
const NURSE = "33333333-3333-4333-8333-333333333333";
const PHARMACIST = "44444444-4444-4444-8444-444444444444";
const P1 = "55555555-5555-4555-8555-555555555555";
const P2 = "66666666-6666-4666-8666-666666666666";
const P3 = "77777777-7777-4777-8777-777777777777";
const P4 = "88888888-8888-4888-8888-888888888888";
const LAB_REQUEST = "99999999-9999-4999-8999-999999999999";
const RADIOLOGY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ACTIVE_RX = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const COMPLETED_RX = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const DISPENSED_RX = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const PROTECTED_RX = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const CONSULTATION = "ffffffff-ffff-4fff-8fff-ffffffffffff";

const migration = await readFile(new URL("../supabase/migrations/20261223100000_consultation_handoff_integrity.sql", import.meta.url), "utf8");
const conflictMigration = await readFile(new URL("../supabase/migrations/20261223101000_consultation_notification_conflict.sql", import.meta.url), "utf8");
const cleanup = await readFile(new URL("./cleanup-consultation-queues.sql", import.meta.url), "utf8");

const schema = `
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.staff_id', true), '')::uuid $$;
    create role authenticated;
    create role anon;
    grant usage on schema public, auth to authenticated;
    create type public.patient_status as enum ('registered','sent-to-nurse','sent-to-lab','sent-to-pharmacy','awaiting-payment');
    create table public.staffs (id uuid primary key, role text);
    create function public.is_staff() returns boolean language sql stable security definer set search_path=public as $$ select exists(select 1 from public.staffs where id=auth.uid()); $$;
    create function public.staff_has_role(target text) returns boolean language sql stable security definer set search_path=public as $$
        select exists(select 1 from public.staffs where id=auth.uid() and (lower(role)=lower(target) or (target='LabTechnician' and lower(role)='labtech')));
    $$;
    grant execute on function public.is_staff(), public.staff_has_role(text) to authenticated;
    create table public.patients (id uuid primary key, status public.patient_status default 'registered');
    create table public.consultations (id uuid primary key, patient_id uuid references public.patients(id));
    create table public.lab_requests (id uuid primary key default gen_random_uuid(), visit_id uuid references public.patients(id), test_type text, status text default 'pending', result text);
    create table public.lab_results (id uuid primary key default gen_random_uuid(), lab_request_id uuid references public.lab_requests(id) on delete cascade);
    create table public.lab_request_items (id uuid primary key default gen_random_uuid(), lab_request_id uuid references public.lab_requests(id) on delete cascade);
    create table public.lab_specimens (id uuid primary key default gen_random_uuid(), lab_request_id uuid references public.lab_requests(id) on delete set null);
    create table public.lab_result_followups (lab_request_id uuid primary key references public.lab_requests(id) on delete cascade);
    create table public.nursing_actions (id uuid primary key default gen_random_uuid(), patient_id uuid references public.patients(id), status text);
    create table public.prescriptions (id uuid primary key default gen_random_uuid(), patient_id uuid references public.patients(id), status text, dispensed boolean default false, fulfillment text);
    create table public.drug_dispensing (id uuid primary key default gen_random_uuid(), prescription_id uuid references public.prescriptions(id) on delete set null);
    create table public.dispensations (id uuid primary key default gen_random_uuid(), prescription_id uuid references public.prescriptions(id) on delete cascade);
    create table public.payments (id uuid primary key default gen_random_uuid(), prescription_id text, medication_charge_key text, status text);
    create table public.notifications (id uuid primary key default gen_random_uuid(), recipient_id text, role text, title text, message text, type text default 'info', link text, read boolean default false, created_at timestamptz default now());
    alter table public.notifications enable row level security;
    create policy "notifications insert staff" on public.notifications for insert to authenticated with check (public.is_staff());
    grant select,insert,update,delete on all tables in schema public to authenticated;
    insert into public.staffs (id,role) values ('${DOCTOR}','Doctor'),('${LAB}','Labtech'),('${NURSE}','Nurse'),('${PHARMACIST}','Pharmacist');
`;

async function database() {
    const db = new PGlite();
    await db.exec(schema);
    return db;
}
async function actor(db: PGlite, id: string) { await db.query("select set_config('test.staff_id',$1,false)", [id]); }
async function rows(db: PGlite, sql: string, params: unknown[] = []) { return (await db.query<Record<string, any>>(sql, params)).rows; }

const db = await database();
try {
    await db.exec(migration);
    await db.exec(migration);
    await db.exec(conflictMigration);
    await db.exec(conflictMigration);
    assert.equal((await rows(db, "select count(*)::int as n from pg_enum e join pg_type t on t.oid=e.enumtypid where t.typname='patient_status' and e.enumlabel='awaiting-front-desk'"))[0].n, 1);
    await db.exec(`insert into public.patients(id,status) values ('${P1}','registered');
        create trigger lab_request_notify after insert on public.lab_requests for each row execute function public.notify_lab_request();
        create trigger patient_routed_notify after update of status on public.patients for each row execute function public.notify_patient_routed();
        set role authenticated;`);
    await actor(db, DOCTOR);
    assert.deepEqual((await rows(db, "select auth.uid() as uid, public.is_staff() as staff"))[0], { uid: DOCTOR, staff: true });
    await db.exec(`insert into public.lab_requests(id,visit_id,test_type) values ('${LAB_REQUEST}','${P1}','CBC');`);
    await db.exec(`do $$ begin insert into public.notifications(id,role,title,message) values ('${LAB_REQUEST}','LabTechnician','New Lab Request','retry'); exception when unique_violation then null; end $$;`);
    assert.equal((await rows(db, "select count(*)::int as n from public.notifications where id=$1", [LAB_REQUEST]))[0].n, 0, "Doctor cannot SELECT a Lab-only notification");
    await actor(db, LAB);
    assert.deepEqual((await rows(db, "select public.notification_role_matches('LabTechnician') as canonical, public.notification_role_matches('Labtech') as legacy, public.notification_role_matches('Nurse') as other"))[0], { canonical: true, legacy: true, other: false });
    const labNotification = (await rows(db, "select * from public.notifications where id=$1", [LAB_REQUEST]))[0];
    assert.equal(labNotification.role, "LabTechnician");
    assert.equal(labNotification.link, `/lab-tech/test/${LAB_REQUEST}`);
    assert.equal((await rows(db, "select count(*)::int as n from public.notifications where id=$1", [LAB_REQUEST]))[0].n, 1, "SQL and application notifications share a stable ID");
    await actor(db, DOCTOR);
    await db.exec(`insert into public.lab_requests(id,visit_id,test_type) values ('${RADIOLOGY}','${P1}','[RADIOLOGY] Chest X-ray');`);
    assert.equal((await rows(db, "select count(*)::int as n from public.notifications where id=$1", [RADIOLOGY]))[0].n, 0, "radiology must not generate a Lab notification");
    await db.exec(`update public.patients set status='sent-to-nurse' where id='${P1}'; update public.patients set status='awaiting-front-desk' where id='${P1}';`);
    assert.equal((await rows(db, "select status from public.patients where id=$1", [P1]))[0].status, "awaiting-front-desk");
    await actor(db, NURSE);
    assert.equal((await rows(db, "select count(*)::int as n from public.notifications where title='Patient Ready for Nursing'"))[0].n, 1);
    console.log("✓ Front Desk enum is additive and rerunnable; consultations can hand off without an invalid enum value.");
    console.log("✓ Lab aliases, valid links, radiology exclusion and notification deduplication work under RLS.");
} finally { await db.close(); }

const cleanDb = await database();
try {
    await cleanDb.exec(migration);
    await cleanDb.exec(`
        insert into public.patients(id,status) values ('${P1}','sent-to-nurse'),('${P2}','sent-to-pharmacy'),('${P3}','registered'),('${P4}','sent-to-lab');
        insert into public.consultations(id,patient_id) values ('${CONSULTATION}','${P1}');
        insert into public.lab_requests(id,visit_id,test_type,status,result) values ('${LAB_REQUEST}','${P1}','CBC','completed','old lab result'),('${RADIOLOGY}','${P3}','[RADIOLOGY] Chest X-ray','pending',null);
        insert into public.lab_results(lab_request_id) values ('${LAB_REQUEST}'),('${RADIOLOGY}');
        insert into public.lab_request_items(lab_request_id) values ('${LAB_REQUEST}');
        insert into public.lab_specimens(lab_request_id) values ('${LAB_REQUEST}');
        insert into public.lab_result_followups(lab_request_id) values ('${LAB_REQUEST}'),('${RADIOLOGY}');
        insert into public.nursing_actions(patient_id,status) values ('${P1}','Completed'),('${P1}','Pending');
        insert into public.prescriptions(id,patient_id,status,dispensed,fulfillment) values ('${ACTIVE_RX}','${P2}','Active',false,'pharmacy'),('${COMPLETED_RX}','${P2}','Completed',false,'pharmacy'),('${DISPENSED_RX}','${P2}','Dispensed',true,'hospital'),('${PROTECTED_RX}','${P2}','Active',false,'pharmacy');
        insert into public.drug_dispensing(prescription_id) values ('${DISPENSED_RX}');
        insert into public.payments(prescription_id,status) values ('${PROTECTED_RX}','paid');
        insert into public.notifications(role,title,message) values ('Labtech','New Lab Request','old'),('Nurse','Patient Ready for Nursing','old'),('Pharmacist','Patient Referred to Pharmacy','old'),('FrontDesk','Payment Pending','keep');
        insert into public.notifications(id,role,title,message) values ('${RADIOLOGY}','Labtech','New Lab Request','radiology must survive');
    `);
    await cleanDb.exec(cleanup);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.patients"))[0].n, 4);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.patients where status='registered'"))[0].n, 4);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.consultations"))[0].n, 1);
    assert.deepEqual((await rows(cleanDb, "select id from public.lab_requests")), [{ id: RADIOLOGY }]);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.lab_results where lab_request_id=$1", [RADIOLOGY]))[0].n, 1);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.lab_request_items"))[0].n, 0);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.lab_specimens"))[0].n, 0);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.lab_result_followups where lab_request_id=$1", [RADIOLOGY]))[0].n, 1);
    assert.deepEqual((await rows(cleanDb, "select status from public.nursing_actions")), [{ status: "Completed" }]);
    assert.deepEqual((await rows(cleanDb, "select id from public.prescriptions order by id")), [{ id: COMPLETED_RX }, { id: DISPENSED_RX }, { id: PROTECTED_RX }]);
    assert.equal((await rows(cleanDb, "select count(*)::int as n from public.payments"))[0].n, 1);
    assert.deepEqual((await rows(cleanDb, "select title from public.notifications order by title")), [{ title: "New Lab Request" }, { title: "Payment Pending" }]);
    console.log("✓ Cleanup preserves every patient, consultation, radiology request, completed history and financial record.");
} finally { await cleanDb.close(); }

const tables: Record<string, any[]> = { consultations: [], nursing_actions: [], lab_requests: [], lab_test_catalog: [{ id: "catalog-cbc", test_name: "CBC", price: 125 }], payments: [], notifications: [], audit_logs: [] };
const patients = [{ id: P1, name: "Test Patient", status: "under-consultation", is_active: true }];
const mock = createMockSupabase({ staff: [{ id: DOCTOR, email: "doctor@hospital.test", name: "Doctor", role: "Doctor", is_active: true }], patients, tables });
const port = await mock.start();
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "mock-anon-key";
process.env.MOCK_STAFF_ID = DOCTOR;
try {
    const consultation = await import("../lib/services/consultation.service.ts");
    const lab = await import("../lib/services/lab.service.ts");
    const nursing = await import("../lib/services/nursing.service.ts");
    const radiology = await import("../lib/services/radiology.service.ts");
    const saved = await consultation.createConsultation({ patientId: P1, doctorId: "invalid-client-id", status: "underConsultation" });
    assert.equal(saved.doctor_id, DOCTOR, "the signed-in doctor owns the note, not a stale client ID");
    const completed = await consultation.updateConsultation(saved.id, { status: "completed" });
    assert.equal(completed.status, "completed");
    mock.rejectTable("consultations");
    const failedConsultation = await consultation.createConsultationWithResult({ patientId: P1, doctorId: DOCTOR });
    assert.equal(failedConsultation.ok, false);
    if (!failedConsultation.ok) assert.match(failedConsultation.message, /database denied this consultation/);
    const failedUpdate = await consultation.updateConsultationWithResult(saved.id, { status: "completed" });
    assert.equal(failedUpdate.ok, false);
    if (!failedUpdate.ok) assert.match(failedUpdate.message, /database denied this consultation/);
    mock.allowTable("consultations");

    const labResult = await lab.createLabRequestWithResult({ patientId: P1, requestedBy: "invalid-client-id", testType: "CBC", deferPatientRouting: true });
    assert.equal(labResult.ok, true);
    if (labResult.ok) {
        assert.equal(labResult.request.requested_by, DOCTOR);
        assert.equal(patients[0].status, "under-consultation", "a consultation owns the final handoff");
        assert.equal(tables.notifications.find((row) => row.id === labResult.request.id)?.link, `/lab-tech/test/${labResult.request.id}`);
    }
    assert.equal(tables.payments.length, 1);

    mock.rejectTable("notifications");
    const nursingResult = await nursing.createNursingActionWithResult({ patientId: P1, actionType: "Post-consultation nursing care", status: "Pending" });
    assert.equal(nursingResult.ok, true, "notification failure must not falsely fail a saved nursing task");
    assert.equal(tables.nursing_actions.length, 1);
    const labWithoutNotification = await lab.createLabRequestWithResult({ patientId: P1, testType: "CBC", deferPatientRouting: true });
    assert.equal(labWithoutNotification.ok, true, "notification failure must not falsely fail a saved lab request");
    assert.equal(tables.lab_requests.length, 2);
    assert.equal(mock.requests.some((request: any) => request.path === "/rest/v1/notifications" && request.search.includes("select=")), false, "notification writes must not request a representation hidden by RLS");
    mock.allowTable("notifications");
    const scan = await radiology.createRadiologyRequestWithResult({ patientId: P1, requestedBy: "invalid-client-id", testType: "TVS", deferPatientRouting: true });
    assert.equal(scan.ok, true);
    if (scan.ok) assert.equal(scan.request.requested_by, DOCTOR);
    assert.equal(patients[0].status, "under-consultation", "a consultation also owns radiology routing");
    const invalidNursing = await nursing.createNursingActionWithResult({ patientId: P1, actionType: "Invalid", status: "Completed" });
    assert.equal(invalidNursing.ok, false);
    if (!invalidNursing.ok) assert.match(invalidNursing.message, /Doctors may create pending/);
    const standalone = await lab.createLabRequestWithResult({ patientId: P1, testType: "CBC" });
    assert.equal(standalone.ok, true);
    assert.equal(patients[0].status, "sent-to-lab", "standalone lab orders still route normally");
    mock.rejectTable("lab_requests");
    const failedLab = await lab.createLabRequestWithResult({ patientId: P1, testType: "CBC" });
    assert.equal(failedLab.ok, false);
    if (!failedLab.ok) assert.match(failedLab.message, /database denied this lab order/);
    mock.allowTable("lab_requests");
    console.log("✓ Consultation, Lab, Nursing and Radiology preserve handoff ownership and return actionable failures without notification SELECT.");
} finally { await mock.stop(); }
