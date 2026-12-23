"use server";

import { createClient } from "@/utils/supabase/server";
import { UserRole } from "@/types/models";
import { createNotification } from "./notification.service";
import { requireStaff } from "./auth-guard";
import { createLabRequest } from "./lab.service";
import { createRadiologyRequest } from "./radiology.service";
import { saveMedicationOrders } from "./pharmacy.service";
import { getMedicationRouteStatus, isPharmacyWork, type DoctorMedicationFulfillment } from "@/lib/utils/medication-fulfillment";
import { unwrapResult, type ServiceResult } from "@/lib/utils/service-result";
import { createAdmission } from "./admission.service";
import { updateConsultation } from "./consultation.service";
import type { AdmissionType, AdmissionUrgency } from "@/types/admission.types";

export type RouteDestination = "lab" | "radiology" | "medication" | "pharmacist" | "front-desk" | "nurse";

export interface RouteLabTest {
    testType: string;
    priority?: "routine" | "urgent" | "stat";
    followUpAfterDischarge?: boolean;
}

export interface RoutePrescription {
    drugName: string;
    dosage?: string;
    duration?: string;
    notes?: string;
    route?: string;
    frequency?: string;
    fulfillment?: DoctorMedicationFulfillment;
    inventoryItemId?: string;
    quantity?: number;
    externalReason?: string;
    requestKey?: string;
    /** Deprecated; inventory price is authoritative for hospital dispensing. */
    price?: number;
}

export interface RouteAdmissionDetails {
    admissionType: AdmissionType;
    urgency?: AdmissionUrgency;
    wardName?: string;
    indication?: string;
    notes?: string;
}

export interface RoutePatientInput {
    patientId: string;
    /** Staff id of the doctor (or admin) performing the routing. */
    routedBy: string;
    destination: RouteDestination;
    /**
     * When routing from an already existing consultation, pass its id so its
     * referral fields stay coherent with the patient's new location.
     */
    consultationId?: string;
    labTests?: RouteLabTest[];
    labNotes?: string;
    radiologyTests?: RouteLabTest[];
    radiologyNotes?: string;
    prescription?: RoutePrescription;
    /** For front-desk destination: admission (creates an admission record) or outpatient closeout. */
    frontDeskAction?: "admission" | "billing";
    admission?: RouteAdmissionDetails;
    note?: string;
}

export interface RoutePatientResult {
    patientId: string;
    destination: RouteDestination;
    patientStatus: string;
    labRequestsCreated: number;
    radiologyRequestsCreated: number;
    prescriptionCreated: boolean;
    medicationFulfillment?: DoctorMedicationFulfillment;
    admissionCreated: boolean;
    consultationUpdated: boolean;
}

const DESTINATION_STATUS: Record<RouteDestination, string> = {
    lab: "sent-to-lab",
    radiology: "sent-to-radiology",
    medication: "awaiting-front-desk",
    pharmacist: "sent-to-pharmacy",
    "front-desk": "awaiting-front-desk", // overridden to "admitted" for admissions
    nurse: "sent-to-nurse",
};

const DESTINATION_NOTIFICATION_ROLE: Record<RouteDestination, string> = {
    lab: "LabTechnician",
    radiology: "Radiologist",
    medication: "FrontDesk",
    pharmacist: "Pharmacist",
    "front-desk": "FrontDesk",
    nurse: "Nurse",
};

const DESTINATION_LABEL: Record<RouteDestination, string> = {
    lab: "Laboratory",
    radiology: "Radiology",
    medication: "Medication",
    pharmacist: "Pharmacy",
    "front-desk": "Front Desk",
    nurse: "Nursing",
};

/**
 * Route a patient to another department WITHOUT creating a consultation.
 * Doctors can send a patient to the lab, radiology, pharmacy, nursing or Front
 * Desk (admission/closeout), or handle medication themselves, with or without
 * an existing consultation. Pharmacy handoff is explicit, never automatic.
 */
async function performRoutePatient(input: RoutePatientInput): Promise<RoutePatientResult> {
    await requireStaff([UserRole.Doctor, UserRole.FrontDesk]);
    const isMedication = input.destination === "medication" || input.destination === "pharmacist";
    const requestedFulfillment = input.prescription?.fulfillment ?? (input.destination === "pharmacist" ? "pharmacy" : "external");
    const isPharmacy = isMedication && requestedFulfillment === "pharmacy";

    if (!input.patientId) throw new Error("patientId is required.");
    if (!input.routedBy) throw new Error("routedBy (staff id) is required.");

    const supabase = await createClient();

    // ── Validation per destination ────────────────────────────────────────────
    if (input.destination === "lab" && (!input.labTests || input.labTests.length === 0)) {
        throw new Error("Select at least one lab test to route the patient to the lab.");
    }
    if (input.destination === "radiology" && (!input.radiologyTests || input.radiologyTests.length === 0)) {
        throw new Error("Select at least one radiology investigation to route the patient to radiology.");
    }
    if (isMedication && !input.prescription?.drugName?.trim()) {
        throw new Error("Enter the drug to prescribe or dispense.");
    }
    if (isMedication && !input.prescription?.dosage?.trim()) {
        throw new Error("Enter the dosage before prescribing or dispensing medication.");
    }
    if (input.destination === "front-desk" && input.frontDeskAction === "admission") {
        if (!input.admission?.admissionType) {
            throw new Error("Select an admission type to route the patient for admission.");
        }
        if (!input.admission?.indication?.trim()) {
            throw new Error("A clinical indication for admission is required.");
        }
    }

    // ── 1. Department-specific orders ─────────────────────────────────────────
    let labRequestsCreated = 0;
    let radiologyRequestsCreated = 0;
    let prescriptionCreated = false;
    let admissionCreated = false;

    if (input.destination === "lab" && input.labTests?.length) {
        for (const test of input.labTests) {
            if (!test.testType?.trim()) continue;
            await createLabRequest({
                patientId: input.patientId,
                requestedBy: input.routedBy,
                testType: test.testType.trim(),
                priority: test.priority ?? "routine",
                notes: input.labNotes?.trim() || input.note?.trim() || undefined,
                status: "pending",
                followUpAfterDischarge: test.followUpAfterDischarge === true,
            });
            labRequestsCreated++;
        }
    }

    if (input.destination === "radiology" && input.radiologyTests?.length) {
        for (const test of input.radiologyTests) {
            if (!test.testType?.trim()) continue;
            await createRadiologyRequest({
                patientId: input.patientId,
                requestedBy: input.routedBy,
                testType: test.testType.trim(),
                priority: test.priority ?? "routine",
                notes: input.radiologyNotes?.trim() || input.note?.trim() || undefined,
            });
            radiologyRequestsCreated++;
        }
    }

    if (isMedication && input.prescription?.drugName?.trim()) {
        const rows = unwrapResult(await saveMedicationOrders({
            patientId: input.patientId,
            consultationId: input.consultationId,
            operationId: input.prescription.requestKey,
            items: [{
                drugName: input.prescription.drugName.trim(),
                dosage: input.prescription.dosage?.trim() ?? "",
                duration: input.prescription.duration?.trim() || undefined,
                frequency: input.prescription.frequency,
                route: input.prescription.route,
                notes: input.prescription.notes?.trim() || input.note?.trim() || undefined,
                fulfillment: requestedFulfillment,
                inventoryItemId: input.prescription.inventoryItemId,
                quantity: input.prescription.quantity,
                externalReason: input.prescription.externalReason,
                requestKey: input.prescription.requestKey,
            }],
        }));
        prescriptionCreated = rows.length > 0;
    }

    let finalStatus = DESTINATION_STATUS[input.destination];
    let currentStatus: string | null = null;
    if (isMedication) {
        const { data: patient, error } = await supabase.from("patients").select("status").eq("id", input.patientId).maybeSingle();
        if (error) throw new Error("Could not verify the patient status after saving medication.");
        currentStatus = patient?.status ?? null;
        finalStatus = isPharmacy ? "sent-to-pharmacy" : getMedicationRouteStatus(currentStatus);
        if (!isPharmacy && String(currentStatus ?? "").toLowerCase() === "sent-to-pharmacy") {
            const pending = await supabase.from("prescriptions").select("id, status, dispensed, fulfillment").eq("patient_id", input.patientId);
            const remaining = pending.error && (pending.error.code === "42703" || /fulfillment/i.test(pending.error.message))
                ? await supabase.from("prescriptions").select("id, status, dispensed").eq("patient_id", input.patientId)
                : pending;
            if (remaining.error) throw new Error("Could not verify existing Pharmacy work after saving medication.");
            if ((remaining.data ?? []).some((row) => isPharmacyWork(row))) finalStatus = currentStatus!;
        }
    }

    if (input.destination === "front-desk" && input.frontDeskAction === "admission" && input.admission) {
        await createAdmission({
            patient_id: input.patientId,
            admission_type: input.admission.admissionType,
            urgency: input.admission.urgency ?? "routine",
            ward_name: input.admission.wardName || undefined,
            indication: input.admission.indication || undefined,
            notes: input.admission.notes?.trim() || input.note?.trim() || undefined,
            assigned_by: input.routedBy,
        });
        admissionCreated = true;
        finalStatus = "admitted";
    }

    // ── 2. Patient status — the single state machine value that queues use ───
    if (!isMedication || finalStatus !== String(currentStatus ?? "").toLowerCase()) {
        const { error: statusError } = await supabase
            .from("patients")
            .update({ status: finalStatus, updated_at: new Date().toISOString() })
            .eq("id", input.patientId);
        if (statusError) {
            console.error("[routing] patient status update error:", statusError);
            throw new Error("Orders were created, but the patient status could not be updated.");
        }
    }

    // ── 3. Keep an existing consultation's referral fields coherent ───────────
    let consultationUpdated = false;
    if (input.consultationId) {
        try {
            await updateConsultation(input.consultationId, {
                ...(isMedication && !isPharmacy ? {} : { referred_to: isPharmacy ? "pharmacist" : input.destination }),
                // Only an explicit pharmacist handoff is a Pharmacy referral.
                status: "completed",
            } as any);
            consultationUpdated = true;
        } catch (err) {
            console.warn("[routing] could not update linked consultation:", err);
        }
    }

    // ── 4. Notify the destination department ──────────────────────────────────
    if (!isMedication || (isPharmacy && !prescriptionCreated)) {
        await createNotification({
            role: isPharmacy ? "Pharmacist" : DESTINATION_NOTIFICATION_ROLE[input.destination],
            title: `Patient routed to ${isPharmacy ? "Pharmacy" : DESTINATION_LABEL[input.destination]}`,
            message:
                `A patient was routed to ${isPharmacy ? "Pharmacy" : DESTINATION_LABEL[input.destination]}` +
                (input.destination === "lab" && labRequestsCreated ? ` with ${labRequestsCreated} lab test request(s).` : "") +
                (input.destination === "radiology" && radiologyRequestsCreated ? ` with ${radiologyRequestsCreated} imaging request(s).` : "") +
                (isPharmacy ? " with a prescription to dispense." : "") +
                (input.destination === "front-desk" && admissionCreated ? " for admission (see admissions queue)." : "") +
                (input.destination === "front-desk" && !admissionCreated ? " for billing/checkout." : "") +
                (input.destination === "nurse" ? " for nursing care." : ""),
            type: "info",
        });
    }

    return {
        patientId: input.patientId,
        destination: isMedication ? (isPharmacy ? "pharmacist" : "medication") : input.destination,
        patientStatus: finalStatus,
        labRequestsCreated,
        radiologyRequestsCreated,
        prescriptionCreated,
        medicationFulfillment: isMedication ? requestedFulfillment : undefined,
        admissionCreated,
        consultationUpdated,
    };
}

/** Expected failures remain readable in production Server Actions. */
export async function routePatientWithoutConsultation(input: RoutePatientInput): Promise<ServiceResult<RoutePatientResult>> {
    try {
        return { ok: true, data: await performRoutePatient(input) };
    } catch (error) {
        const raw = error as { message?: string; code?: string } | null;
        return { ok: false, code: raw?.code ?? null, message: raw?.message ?? "Could not complete the routing request." };
    }
}
