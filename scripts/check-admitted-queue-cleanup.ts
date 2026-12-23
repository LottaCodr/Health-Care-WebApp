import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const P3 = "33333333-3333-4333-8333-333333333333";
const ACTIVE = "44444444-4444-4444-8444-444444444444";
const DISCHARGED = "55555555-5555-4555-8555-555555555555";
const READMISSION = "66666666-6666-4666-8666-666666666666";
const cleanup = await readFile(new URL("./cleanup-admitted-queue.sql", import.meta.url), "utf8");

const db = new PGlite();
try {
    await db.exec(`
        create type patient_status as enum ('registered','admitted','discharged');
        create table patients (id uuid primary key, status patient_status);
        create table patient_admissions (id uuid primary key, patient_id uuid references patients(id), status text, ward_name text, indication text, notes text, discharged_at timestamptz);
        create table patient_readmissions (id uuid primary key, patient_id uuid references patients(id));
        insert into patients (id,status) values ('${P1}','admitted'),('${P2}','registered'),('${P3}','discharged');
        insert into patient_admissions (id,patient_id,status,ward_name,indication,notes) values
            ('${ACTIVE}','${P1}','active','Maternity','Clinical indication','Preserve these notes'),
            ('${DISCHARGED}','${P3}','discharged','Ward A','Previous admission','History');
        insert into patient_readmissions (id,patient_id) values ('${READMISSION}','${P2}');
    `);

    const before = (await db.query("select id from patients order by id")).rows;
    await db.exec(cleanup);
    await db.exec(cleanup);
    assert.deepEqual((await db.query("select id from patients order by id")).rows, before);
    assert.deepEqual((await db.query("select status from patients where id=$1", [P1])).rows, [{ status: "registered" }]);
    assert.deepEqual((await db.query("select status from patients where id=$1", [P3])).rows, [{ status: "discharged" }]);
    assert.deepEqual((await db.query("select status,ward_name,indication,notes,discharged_at from patient_admissions where id=$1", [ACTIVE])).rows, [{ status: "cancelled", ward_name: "Maternity", indication: "Clinical indication", notes: "Preserve these notes", discharged_at: null }]);
    assert.deepEqual((await db.query("select status from patient_admissions where id=$1", [DISCHARGED])).rows, [{ status: "discharged" }]);
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from patient_admissions where status='active'")).rows[0].n, 0);
    assert.equal((await db.query<{ n: number }>("select count(*)::int as n from patient_readmissions")).rows[0].n, 1);
    console.log("✓ Admitted cleanup is rerunnable, preserves every patient and admission record, and never fabricates a discharge.");
} finally {
    await db.close();
}
