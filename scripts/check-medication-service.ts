import assert from "node:assert/strict";
import { createMockSupabase } from "./dev-harness/mock-supabase.mjs";

const DOCTOR = "11111111-1111-4111-8111-111111111111";
const FRONT_DESK = "22222222-2222-4222-8222-222222222222";
const PHARMACIST = "33333333-3333-4333-8333-333333333333";
const PATIENT = "44444444-4444-4444-8444-444444444444";
const CONSULTATION = "55555555-5555-4555-8555-555555555555";
const DRUG = "66666666-6666-4666-8666-666666666666";
const EXTERNAL_ID = "77777777-7777-4777-8777-777777777777";
const LEGACY_ID = "88888888-8888-4888-8888-888888888888";
const HOSPITAL_ID = "99999999-9999-4999-8999-999999999999";

const tables: Record<string, any[]> = {
    prescriptions: [
        { id: EXTERNAL_ID, patient_id: PATIENT, drug_name: "External chart", dosage: "1 tablet", status: "Active", dispensed: false, fulfillment: "external", price: 0, created_at: new Date().toISOString() },
        { id: LEGACY_ID, patient_id: PATIENT, drug_name: "Legacy queued", dosage: "1 tablet", status: "Active", dispensed: false, fulfillment: "pharmacy", price: 0, created_at: new Date().toISOString() },
        { id: HOSPITAL_ID, patient_id: PATIENT, drug_name: "Hospital done", dosage: "1 tablet", status: "Dispensed", dispensed: true, fulfillment: "hospital", price: 100, created_at: new Date().toISOString(), dispensed_at: new Date().toISOString() },
    ],
    consultations: [{ id: CONSULTATION, patient_id: PATIENT, doctor_id: DOCTOR, status: "underConsultation", created_at: new Date().toISOString() }],
    notifications: [], audit_logs: [], payments: [], drug_dispensing: [], drug_inventory: [], lab_requests: [], lab_specimens: [], nursing_actions: [], referrals: [], surgeries: [],
};
const calls: any[] = [];
const patients = [{ id: PATIENT, name: "Test Patient", status: "under-consultation", updated_at: new Date().toISOString() }];
const mock = createMockSupabase({
    staff: [
        { id: DOCTOR, email: "doctor@hospital.test", name: "Dr Test", role: "Doctor", is_active: true },
        { id: FRONT_DESK, email: "desk@hospital.test", name: "Desk", role: "FrontDesk", is_active: true },
        { id: PHARMACIST, email: "pharm@hospital.test", name: "Pharmacist", role: "Pharmacist", is_active: true },
    ],
    patients,
    tables,
    rpc: {
        save_medication_orders: (input: any) => {
            calls.push(input);
            if (input.p_items.some((item: any) => item.drugName === "Fail stock")) return { status: 400, error: { code: "P0001", message: "Insufficient hospital stock for Fail stock." } };
            return input.p_items.map((item: any, index: number) => {
                const existing = item.requestKey ? tables.prescriptions.find((row) => row.request_key === item.requestKey) : undefined;
                if (existing) return existing;
                const row = {
                    id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(tables.prescriptions.length + index).padStart(12, "0")}`,
                    patient_id: input.p_patient_id, consultation_id: input.p_consultation_id, created_by: DOCTOR,
                    drug_name: item.drugName, dosage: item.dosage, fulfillment: item.fulfillment, requested_fulfillment: item.fulfillment, inventory_item_id: item.inventoryItemId ?? null,
                    quantity: item.quantity ?? null, external_reason: item.externalReason ?? null, request_key: item.requestKey ?? null,
                    status: item.fulfillment === "hospital" ? "Dispensed" : "Active", dispensed: item.fulfillment === "hospital",
                    price: item.fulfillment === "hospital" ? 125.5 * (item.quantity ?? 1) : 0,
                    created_at: new Date().toISOString(),
                };
                tables.prescriptions.push(row);
                return row;
            });
        },
    },
});
const port = await mock.start();
process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${port}`;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "mock-anon-key";
process.env.MOCK_STAFF_ID = DOCTOR;

try {
    const pharmacy = await import("../lib/services/pharmacy.service.ts");
    const routing = await import("../lib/services/patient-routing.service.ts");
    const payment = await import("../lib/services/payment.service.ts");
    const { createMedicationPrescriptionPdf } = await import("../lib/utils/prescription-document.ts");
    const pdf = createMedicationPrescriptionPdf({ id: EXTERNAL_ID, drug_name: "Outside drug", dosage: "1 tablet", fulfillment: "external", prescriber_name: "Dr Test", external_reason: "not_dispensed_here" }, { name: "Test Patient", hospital_number: "NVH-00001" }).output();
    assert.match(pdf, /FOR OUTSIDE PURCHASE/);
    assert.match(pdf, /Not dispensed or billed by the hospital/);
    assert.match(pdf, /Dr Test/);
    assert.doesNotMatch(pdf, /Dispensed by the hospital\./);
    const queuedPdf = createMedicationPrescriptionPdf({ drug_name: "Queued", fulfillment: "pharmacy", dispensed: false }).output();
    assert.match(queuedPdf, /Sent to hospital Pharmacy for dispensing/);

    const validation = await pharmacy.saveMedicationOrders({ patientId: PATIENT, items: [{ drugName: "Invalid", dosage: "1", fulfillment: "hospital", inventoryItemId: DRUG, quantity: 0 }] });
    assert.equal(validation.ok, false);
    assert.match(validation.ok ? "" : validation.message, /whole quantity/i);
    assert.equal(calls.length, 0);

    const saved = await pharmacy.saveMedicationOrders({ patientId: PATIENT, consultationId: CONSULTATION, operationId: "service-mixed", items: [
        { drugName: "Hospital drug", dosage: "1 tablet", fulfillment: "hospital", inventoryItemId: DRUG, quantity: 2, requestKey: "service-hospital" },
        { drugName: "Outside drug", dosage: "1 tablet", fulfillment: "external", inventoryItemId: DRUG, externalReason: "patient_preference", requestKey: "service-external" },
    ] });
    assert.equal(saved.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].p_consultation_id, CONSULTATION);
    assert.equal(calls[0].p_items[0].quantity, 2);
    assert.equal(calls[0].p_items[1].inventoryItemId, undefined, "external orders must not send an inventory ID");
    assert.equal(tables.notifications.filter((row) => row.role === "Pharmacist").length, 0);
    assert.equal(tables.payments.length, 0, "the service must not independently insert a payment; SQL owns billing");
    assert.equal(tables.audit_logs.filter((row) => row.action === "MEDICATION_PRESCRIBED_EXTERNALLY").length, 1);
    assert.equal(tables.audit_logs.filter((row) => row.action === "MEDICATION_DISPENSED_BY_DOCTOR").length, 1);

    const failure = await pharmacy.saveMedicationOrders({ patientId: PATIENT, items: [{ drugName: "Fail stock", dosage: "1", fulfillment: "hospital", inventoryItemId: DRUG }] });
    assert.equal(failure.ok, false);
    assert.match(failure.ok ? "" : failure.message, /Insufficient hospital stock/);

    const queued = await pharmacy.listPendingPrescriptions();
    assert.equal(queued.some((row) => row.id === EXTERNAL_ID), false);
    assert.equal(queued.some((row) => row.id === HOSPITAL_ID), false);
    assert.equal(queued.some((row) => row.id === LEGACY_ID), true);
    const completed = await pharmacy.listCompletedPrescriptionsToday();
    assert.equal(completed.some((row) => row.id === HOSPITAL_ID), true);
    assert.equal(completed.some((row) => row.id === EXTERNAL_ID), false);

    const routed = await routing.routePatientWithoutConsultation({ patientId: PATIENT, routedBy: DOCTOR, destination: "pharmacist", consultationId: CONSULTATION, prescription: { drugName: "Legacy alias outside", dosage: "1 tablet", fulfillment: "external", requestKey: "alias" } });
    assert.equal(routed.ok, true);
    if (routed.ok) { assert.equal(routed.data.destination, "medication"); assert.equal(routed.data.medicationFulfillment, "external"); assert.equal(routed.data.patientStatus, "awaiting-front-desk"); }
    assert.equal(tables.notifications.filter((row) => row.role === "Pharmacist").length, 0);
    assert.equal(tables.consultations[0].referred_to, undefined, "external medication is not a Pharmacy referral");

    const pharmacistRoute = { patientId: PATIENT, routedBy: DOCTOR, destination: "pharmacist" as const, consultationId: CONSULTATION, prescription: { drugName: "Queued by doctor", dosage: "1 tablet", requestKey: "explicit-route" } };
    const pharmacyRoute = await routing.routePatientWithoutConsultation(pharmacistRoute);
    assert.equal(pharmacyRoute.ok, true);
    if (pharmacyRoute.ok) { assert.equal(pharmacyRoute.data.destination, "pharmacist"); assert.equal(pharmacyRoute.data.medicationFulfillment, "pharmacy"); assert.equal(pharmacyRoute.data.patientStatus, "sent-to-pharmacy"); }
    assert.equal(tables.consultations[0].referred_to, "pharmacist");
    assert.equal(tables.notifications.filter((row) => row.role === "Pharmacist").length, 1);
    assert.match(tables.notifications[0].link, /\/pharmacist\/queue\/patient\/.+tab=prescriptions&order=/);
    const queuedRow = tables.prescriptions.find((row) => row.request_key === "explicit-route");
    assert.equal(queuedRow.dispensed, false);
    assert.equal(queuedRow.price, 0);
    assert.equal((await pharmacy.listPendingPrescriptions()).some((row) => row.id === queuedRow.id), true);
    assert.equal(tables.audit_logs.some((row) => row.action === "MEDICATION_SENT_TO_PHARMACY"), true);
    assert.equal((await routing.routePatientWithoutConsultation(pharmacistRoute)).ok, true);
    assert.equal(tables.notifications.filter((row) => row.role === "Pharmacist").length, 1, "retry must not duplicate a pharmacy notification");
    const outsideDuringPharmacy = await routing.routePatientWithoutConsultation({ patientId: PATIENT, routedBy: DOCTOR, destination: "medication", prescription: { drugName: "Outside during Pharmacy", dosage: "1 tablet", fulfillment: "external", requestKey: "outside-during-pharmacy" } });
    assert.equal(outsideDuringPharmacy.ok, true);
    if (outsideDuringPharmacy.ok) assert.equal(outsideDuringPharmacy.data.patientStatus, "sent-to-pharmacy", "an outside line must not move a patient away from existing Pharmacy work");
    assert.equal(tables.notifications.filter((row) => row.role === "Pharmacist").length, 1);

    const second = await pharmacy.createPrescription({ patientId: PATIENT, drugName: "Second queued", dosage: "1 tablet", dispensed: false, requestKey: "legacy-wrapper" });
    assert.equal(second.fulfillment, "pharmacy", "legacy explicit undispensed callers still queue Pharmacy");
    assert.equal(tables.notifications.filter((row) => row.role === "Pharmacist").length, 2);

    const cannotDispense = await pharmacy.dispenseMedicationOrder({ id: EXTERNAL_ID });
    assert.equal(cannotDispense.ok, false);
    assert.match(cannotDispense.ok ? "" : cannotDispense.message, /external prescription/i);
    assert.equal(tables.drug_dispensing.length, 0);

    mock.setActiveStaff(PHARMACIST);
    assert.equal((await pharmacy.dispenseMedicationOrder({ id: queuedRow.id, quantity: 1 })).ok, true);
    assert.equal((await pharmacy.listPendingPrescriptions()).some((row) => row.id === second.id), true);
    assert.equal(tables.prescriptions.find((row) => row.id === queuedRow.id).dispensed, true);
    assert.equal(tables.prescriptions.find((row) => row.id === second.id).dispensed, false);
    assert.equal(patients[0].status, "sent-to-pharmacy", "another queued line keeps the patient in Pharmacy");
    patients[0].status = "awaiting-front-desk";
    mock.setActiveStaff(FRONT_DESK);
    const checkout = await payment.listFrontDeskQueuePatients();
    assert.equal(checkout.length, 1);
    assert.equal(checkout[0].work.pharmacy, 2, "explicit and legacy queued orders both block checkout");
    assert.equal(checkout[0].billing.openBillCount, 0, "external and not-yet-dispensed chart entries cannot create bills");
    patients[0].status = "sent-to-pharmacy";
    mock.setActiveStaff(PHARMACIST);
    assert.equal((await pharmacy.dispenseMedicationOrder({ id: second.id, quantity: 1 })).ok, true);
    assert.equal(patients[0].status, "sent-to-pharmacy", "legacy work still keeps the patient in Pharmacy");
    assert.equal((await pharmacy.dispenseMedicationOrder({ id: LEGACY_ID, quantity: 1 })).ok, true);
    assert.equal(patients[0].status, "awaiting-front-desk", "the last pharmacy order hands the patient to Front Desk");

    mock.setActiveStaff(FRONT_DESK);
    const noPharmacyHold = await payment.listFrontDeskQueuePatients();
    assert.equal(noPharmacyHold[0].work.pharmacy, 0);
    const discharge = await payment.dischargeFromFrontDesk(PATIENT);
    assert.equal(discharge.noPaymentDue, true);

    console.log("✓ Doctor service validates and returns readable failures; only explicit pharmacist orders notify Pharmacy, and SQL owns billing.");
    console.log("✓ Quick Route restores pharmacist handoff; legacy callers still queue, retries do not duplicate notifications, and external orders stay out of pharmacy and checkout.");
    console.log("✓ Front Desk can discharge an external-only visit without a medication hold or zero-value bill.");
    console.log("✓ Printable outside prescriptions include the prescriber and explicitly state that no hospital dispensing or bill occurred.");
} finally {
    await mock.stop();
}
