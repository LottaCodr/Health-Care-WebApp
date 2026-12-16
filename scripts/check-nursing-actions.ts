import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createMockSupabase } from "./dev-harness/mock-supabase.mjs";

const DOCTOR_ID = "11111111-1111-4111-8111-111111111111";
const PATIENT_ID = "22222222-2222-4222-8222-222222222222";
const SERVICE_ROLE_KEY = "mock-service-role-key";
const tables: Record<string, any[]> = {
    nursing_actions: [],
    notifications: [],
};

const mock = createMockSupabase({
    staff: [{
        id: DOCTOR_ID,
        email: "doctor@hospital.test",
        name: "Test Doctor",
        role: "Doctor",
        is_active: true,
    }],
    patients: [{ id: PATIENT_ID, name: "Test Patient", status: "awaiting-consultation" }],
    tables,
});

const port = await mock.start();
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "mock-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_ROLE_KEY;
process.env.MOCK_STAFF_ID = DOCTOR_ID;

try {
    // Simulate the stale production policy: the doctor-scoped client is denied,
    // but the server-only service-role write can succeed while the migration is
    // being deployed.
    mock.rejectTableUnlessApiKey("nursing_actions", SERVICE_ROLE_KEY);
    const { createNursingAction } = await import("../lib/services/nursing.service.ts");

    const action = await createNursingAction({
        patientId: PATIENT_ID,
        actionType: "Post-consultation nursing care",
        description: "Review patient after consultation.",
        status: "Pending",
        completedBy: DOCTOR_ID,
        completionTime: new Date().toISOString(),
    });

    assert.equal(action.status, "Pending");
    assert.equal(action.patient_id, PATIENT_ID);
    assert.equal(action.completed_by, null, "Doctors cannot stamp a pending task as completed");
    assert.equal(action.completion_time, null, "Doctors cannot stamp a pending task as completed");
    assert.equal(tables.nursing_actions.length, 1, "the retry must create exactly one nursing action");
    assert.equal(
        mock.requests.filter((request) => request.path === "/rest/v1/nursing_actions" && request.method === "POST").length,
        2,
        "first attempt should be RLS-denied, then retried once with the service-role client"
    );

    const writesBeforeRejectedCompletion = tables.nursing_actions.length;
    await assert.rejects(
        () => createNursingAction({
            patientId: PATIENT_ID,
            actionType: "Unauthorized completion",
            status: "Completed",
        }),
        /Doctors may create pending nursing requests but cannot complete nursing tasks/
    );
    assert.equal(tables.nursing_actions.length, writesBeforeRejectedCompletion);

    const migration = await readFile(
        new URL("../supabase/migrations/20261216133932_doctor_can_create_pending_nursing_actions.sql", import.meta.url),
        "utf8"
    );
    assert.match(migration, /drop policy if exists "nursing_actions write nurse"/i);
    assert.match(
        migration,
        /create policy "nursing_actions write nurse" on public\.nursing_actions\s+for insert to authenticated\s+with check/i
    );
    assert.match(
        migration,
        /public\.staff_can\('Nurse'\)\s+or\s+\(\s*public\.staff_can\('Doctor'\)\s+and\s+status\s*=\s*'Pending'\s*\)/i
    );
    assert.doesNotMatch(migration, /create or replace function\s+public\.(?:is_staff|staff_has_role|staff_can)/i);

    console.log("✓ Doctor pending nursing request is saved after an RLS-only fallback.");
    console.log("✓ Doctor cannot create a completed task; privileged writes are limited to pending inserts.");
    console.log("✓ Migration replaces only the nursing INSERT policy and limits Doctor rows to Pending.");
} finally {
    await mock.stop();
}
