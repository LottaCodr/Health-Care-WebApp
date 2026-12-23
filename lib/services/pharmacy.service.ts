"use server";

import { createClient } from "@/utils/supabase/server";
import { Prescription, DrugInventoryItem } from "@/types/models";
import { toHospitalISODate } from "@/lib/utils/appointment.utils";
import { UserRole } from "@/types/models";
import { requireStaff } from "./auth-guard";
import { logAction } from "./audit.service";
import { createNotification } from "./notification.service";
import { assertRecordAmendable } from "./record-lock";
import { isExternalMedication, isPharmacyWork, medicationOrderErrors, medicationRequestedFulfillment, normalizeMedicationOrder, type DoctorMedicationFulfillment, type MedicationOrderInput, type SaveMedicationOrdersInput } from "@/lib/utils/medication-fulfillment";
import { unwrapResult, type ServiceResult } from "@/lib/utils/service-result";
import { v5 as uuidv5 } from "uuid";


// ─── Prescriptions ────────────────────────────────────────────────────────────

export interface CreatePrescriptionInput extends Omit<MedicationOrderInput, "fulfillment"> {
    patientId: string;
    consultationId?: string;
    /** Legacy callers: true = hospital; explicit false = pharmacist queue; omitted = external. */
    dispensed?: boolean;
    fulfillment?: DoctorMedicationFulfillment;
    /** Deprecated: a catalog price is used for hospital stock. External prices are ignored. */
    price?: number;
    /** Legacy explicit assignment; new callers can use fulfillment: "pharmacy" instead. */
    pharmacistId?: string;
}

function medicationFailure(error: unknown): ServiceResult<never> {
    const raw = error as { code?: string; message?: string; details?: string; hint?: string } | null;
    const code = raw?.code ?? null;
    const message = raw?.message ?? (error instanceof Error ? error.message : "Could not save medication.");
    if (code === "PGRST202" || /function .*save_medication_orders.*does not exist|could not find.*save_medication_orders/i.test(message)) {
        return { ok: false, code, message: "Medication fulfillment is not configured. Ask an administrator to apply migration 20261223090000_doctor_medication_fulfillment.sql, then retry." };
    }
    return { ok: false, code, message: message || "Could not save medication. Please try again." };
}

/** One database transaction for a mixed hospital/external/pharmacist order. */
export async function saveMedicationOrders(input: SaveMedicationOrdersInput): Promise<ServiceResult<Prescription[]>> {
    try {
        await requireStaff([UserRole.Doctor]);
        if (!input || typeof input !== "object") return { ok: false, message: "A patient and medication are required." };
        if (!input.patientId?.trim()) return { ok: false, message: "A patient is required." };
        if (!Array.isArray(input.items) || input.items.length === 0) return { ok: false, message: "Add at least one medication." };
        if (input.items.length > 50) return { ok: false, message: "Save at most 50 medications at once." };

        if (input.items.some((item) => !item || typeof item !== "object")) return { ok: false, message: "Invalid medication order." };
        const items = input.items.map((item) => {
            const normalized = normalizeMedicationOrder(item);
            if (normalized.fulfillment === "hospital" && normalized.quantity === undefined) normalized.quantity = 1;
            return normalized;
        });
        const errors = items.flatMap((item) => medicationOrderErrors(item));
        if (errors.length) return { ok: false, message: errors[0] };

        const supabase = await createClient();
        const { data, error } = await supabase.rpc("save_medication_orders", {
            p_patient_id: input.patientId,
            p_consultation_id: input.consultationId ?? null,
            p_operation_id: input.operationId ?? crypto.randomUUID(),
            p_items: items,
        });
        if (error) return medicationFailure(error);
        const saved = (data ?? []) as unknown as Prescription[];
        for (const row of saved) {
            const mode = medicationRequestedFulfillment(row);
            await logAction(mode === "external" ? "MEDICATION_PRESCRIBED_EXTERNALLY" : mode === "pharmacy" ? "MEDICATION_SENT_TO_PHARMACY" : "MEDICATION_DISPENSED_BY_DOCTOR", "prescriptions", row.id, {
                patient_id: input.patientId,
                fulfillment: row.fulfillment,
                inventory_item_id: row.inventory_item_id ?? null,
                quantity: row.quantity ?? null,
                request_key: row.request_key ?? null,
            });
            if (mode === "pharmacy" && !row.dispensed) {
                const link = `/pharmacist/queue/patient/${input.patientId}?tab=prescriptions&order=${row.id}`;
                // Doctors cannot SELECT Pharmacist notifications under RLS. A stable
                // UUID plus conflict-ignore makes retries idempotent without exposing them.
                await createNotification({
                    id: uuidv5(`medication-pharmacy:${row.id}`, "6ba7b810-9dad-11d1-80b4-00c04fd430c8"),
                    role: "Pharmacist", title: "New Prescription", type: "info", link,
                    message: `Prescription for ${row.drug_name ?? "a patient"}${row.dosage ? ` (${row.dosage})` : ""} is ready for dispensing.`,
                });
            }
        }
        return { ok: true, data: saved };
    } catch (error) {
        return medicationFailure(error);
    }
}

/** Compatibility wrapper for older callers. New UI uses saveMedicationOrders directly. */
export async function createPrescription(input: CreatePrescriptionInput): Promise<Prescription> {
    const { patientId, consultationId, pharmacistId, price: _price, dispensed, fulfillment, ...item } = input;
    const result = await saveMedicationOrders({
        patientId,
        consultationId,
        operationId: item.requestKey,
        items: [{ ...item, fulfillment: fulfillment ?? (dispensed === true ? "hospital" : dispensed === false || pharmacistId ? "pharmacy" : "external") }],
    });
    const rows = unwrapResult(result);
    if (!rows[0]) throw new Error("The medication could not be saved. Please retry.");
    return rows[0];
}

export async function getPrescriptionById(id: string): Promise<Prescription | null> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("prescriptions")
        .select("*")
        .eq("id", id)
        .single();

    if (error) { console.error("[pharmacy] getPrescriptionById:", error); return null; }
    return data as unknown as Prescription;
}

export async function listPrescriptionsByPatient(patientId: string): Promise<Prescription[]> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("prescriptions")
        .select("*")
        .eq("patient_id", patientId)
        .order("created_at", { ascending: false });

    if (error) { console.error("[pharmacy] listByPatient:", error); return []; }
    return data as unknown as Prescription[];
}

export async function listPendingPrescriptions(): Promise<Prescription[]> {
    await requireStaff();
    const supabase = await createClient();
    const query = () => supabase
        .from("prescriptions")
        .select("*, patients(name, phone, gender, hospital_number)")
        .eq("status", "Active")
        .eq("dispensed", false)
        .order("created_at", { ascending: false });
    const filtered = await query().or("fulfillment.eq.pharmacy,fulfillment.is.null");
    const result = filtered.error && (filtered.error.code === "42703" || /fulfillment/i.test(filtered.error.message)) ? await query() : filtered;
    if (result.error) { console.error("[pharmacy] listPending:", result.error); return []; }
    return (result.data ?? []).filter((row) => isPharmacyWork(row) && String(row.status ?? "").toLowerCase() === "active") as unknown as Prescription[];
}

export async function listCompletedPrescriptionsToday(): Promise<Prescription[]> {
    await requireStaff();
    const supabase = await createClient();
    const startOfToday = new Date(`${toHospitalISODate()}T00:00:00+01:00`);

    const { data, error } = await supabase
        .from("prescriptions")
        .select("*, patients(name, phone, gender, hospital_number)")
        .eq("dispensed", true)
        .gte("dispensed_at", startOfToday.toISOString())
        .order("dispensed_at", { ascending: false });

    if (error) { console.error("[pharmacy] listCompletedToday:", error); return []; }
    return (data ?? []).filter((row) => !isExternalMedication(row)) as unknown as Prescription[];
}

export async function updatePrescription(
    id: string,
    updates: Partial<Prescription>
): Promise<Prescription> {
    const actor = await requireStaff([UserRole.Doctor, UserRole.Pharmacist]);
    if (updates.dispensed === true || String(updates.status ?? "").toLowerCase() === "dispensed") {
        const result = await dispenseMedicationOrder({ id, inventoryItemId: updates.inventory_item_id ?? undefined, quantity: updates.quantity ?? undefined });
        return unwrapResult(result);
    }

    const ctx = await assertRecordAmendable("prescription", id, updates as Record<string, any>, { roles: false, actor });
    const { fulfillment: _fulfillment, requested_fulfillment: _requested, inventory_item_id: _inventory, quantity: _quantity, dispensed_by: _dispenser, dispensed_at: _date, price: _price, ...clinical } = updates;
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("prescriptions")
        .update({ ...clinical, ...(ctx?.patch ?? {}) })
        .eq("id", id)
        .select()
        .single();
    if (error) {
        if (/amendment window/i.test(error.message)) throw new Error("LOCKED:window_expired This prescription is past its 24-hour amendment window. Attach a correction note instead.");
        console.error("[pharmacy] updatePrescription:", error);
        throw new Error(error.message ?? "Could not update the prescription.");
    }
    return data as unknown as Prescription;
}

export interface DispenseMedicationInput { id: string; inventoryItemId?: string; quantity?: number; }

/** Dispense an existing legacy/internal order; the database owns stock and billing. */
export async function dispenseMedicationOrder(input: DispenseMedicationInput): Promise<ServiceResult<Prescription>> {
    try {
        const actor = await requireStaff([UserRole.Doctor, UserRole.Pharmacist]);
        if (!input || typeof input !== "object" || !input.id?.trim()) return { ok: false, message: "A prescription is required." };
        if (input.quantity !== undefined && (!Number.isInteger(input.quantity) || input.quantity < 1)) return { ok: false, message: "Quantity must be a whole number of at least 1." };
        const supabase = await createClient();
        const { data: current, error: readError } = await supabase.from("prescriptions").select("*").eq("id", input.id).maybeSingle();
        if (readError) return medicationFailure(readError);
        if (!current) return { ok: false, message: "Prescription not found." };
        if (isExternalMedication(current)) return { ok: false, message: "This is an external prescription. It must not be dispensed or billed by the hospital." };
        if (current.dispensed === true || String(current.status ?? "").toLowerCase() === "dispensed") return { ok: true, data: current as unknown as Prescription };

        const { data, error } = await supabase.from("prescriptions")
            .update({
                dispensed: true,
                status: "Dispensed",
                dispensed_at: new Date().toISOString(),
                dispensed_by: actor.userId,
                ...(input.inventoryItemId ? { inventory_item_id: input.inventoryItemId } : {}),
                ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
            })
            .eq("id", input.id)
            .or("dispensed.eq.false,dispensed.is.null")
            .select()
            .maybeSingle();
        if (error) return medicationFailure(error);
        if (!data) {
            const retry = await supabase.from("prescriptions").select("*").eq("id", input.id).maybeSingle();
            if (retry.data?.dispensed === true) return { ok: true, data: retry.data as unknown as Prescription };
            return { ok: false, message: "The prescription changed while dispensing. Refresh and try again." };
        }
        await logAction("MEDICATION_DISPENSED", "prescriptions", data.id, { patient_id: data.patient_id, quantity: data.quantity, inventory_item_id: data.inventory_item_id, actor: actor.userId });
        // Keep explicitly routed patients in Pharmacy until all their queued drugs
        // are dispensed. Never move an inpatient, discharged patient or another service.
        if (data.patient_id) {
            const { data: patient } = await supabase.from("patients").select("status").eq("id", data.patient_id).maybeSingle();
            if (patient && String(patient.status ?? "").toLowerCase() === "sent-to-pharmacy") {
                const pending = await supabase.from("prescriptions").select("id, status, dispensed, fulfillment").eq("patient_id", data.patient_id);
                const remaining = pending.error && (pending.error.code === "42703" || /fulfillment/i.test(pending.error.message))
                    ? await supabase.from("prescriptions").select("id, status, dispensed").eq("patient_id", data.patient_id)
                    : pending;
                if (!remaining.error && !(remaining.data ?? []).some((row) => isPharmacyWork(row))) {
                    await supabase.from("patients").update({ status: "awaiting-front-desk" }).eq("id", data.patient_id).eq("status", patient.status);
                }
            }
        }
        return { ok: true, data: data as unknown as Prescription };
    } catch (error) {
        return medicationFailure(error);
    }
}

// ─── Drug Dispensing ──────────────────────────────────────────────────────────

export async function createDispensingRecord(dispensingData: any) {
    await requireStaff([UserRole.Doctor, UserRole.Pharmacist]);
    if (!dispensingData?.prescription_id) throw new Error("A prescription is required to record dispensing.");
    const result = await dispenseMedicationOrder({ id: dispensingData.prescription_id, inventoryItemId: dispensingData.inventory_item_id, quantity: dispensingData.quantity });
    const prescription = unwrapResult(result);
    const supabase = await createClient();
    const { data, error } = await supabase.from("drug_dispensing").select("*").eq("prescription_id", prescription.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) { console.error("[pharmacy] createDispensingRecord:", error); throw new Error(error.message); }
    return data;
}

export async function listDispensingByPatient(patientId: string) {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("drug_dispensing")
        .select("*")
        .eq("patient_id", patientId)
        .order("created_at", { ascending: false });

    if (error) { console.error("[pharmacy] listDispensingByPatient:", error); return []; }
    return data;
}

// ─── Drug Inventory ───────────────────────────────────────────────────────────

export async function listDrugInventory(): Promise<DrugInventoryItem[]> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("drug_inventory")
        .select("*")
        .eq("is_active", true)
        .order("drug_name");

    if (error) { console.error("[pharmacy] listInventory:", error); return []; }
    return data as DrugInventoryItem[];
}

export async function listAllDrugs(): Promise<DrugInventoryItem[]> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("drug_inventory")
        .select("*")
        .order("drug_name");

    if (error) { console.error("[pharmacy] listAllDrugs:", error); return []; }
    return data as DrugInventoryItem[];
}

export async function upsertDrug(
    drug: Partial<DrugInventoryItem>,
    id?: string
): Promise<DrugInventoryItem> {
    await requireStaff([UserRole.Pharmacist]);
    const supabase = await createClient();
    const { data, error } = id
        ? await supabase.from("drug_inventory").update(drug).eq("id", id).select().single()
        : await supabase.from("drug_inventory").insert([drug]).select().single();

    if (error) { console.error("[pharmacy] upsertDrug:", error); throw error; }
    return data as DrugInventoryItem;
}

export async function deleteDrug(id: string): Promise<void> {
    await requireStaff([UserRole.Pharmacist]);
    const supabase = await createClient();
    const { error } = await supabase.from("drug_inventory").delete().eq("id", id);
    if (error) { console.error("[pharmacy] deleteDrug:", error); throw error; }
}

export async function restockDrug(id: string, addQty: number): Promise<DrugInventoryItem> {
    await requireStaff([UserRole.Pharmacist]);
    const supabase = await createClient();
    // Fetch then update (RPC not always available)
    const { data: current } = await supabase
        .from("drug_inventory").select("quantity").eq("id", id).single();

    const { data, error } = await supabase
        .from("drug_inventory")
        .update({ quantity: (current?.quantity ?? 0) + addQty })
        .eq("id", id)
        .select()
        .single();

    if (error) { console.error("[pharmacy] restock:", error); throw error; }
    return data as DrugInventoryItem;
}

export async function toggleDrugActive(id: string, current: boolean): Promise<void> {
    await requireStaff([UserRole.Pharmacist]);
    const supabase = await createClient();
    const { error } = await supabase
        .from("drug_inventory")
        .update({ is_active: !current })
        .eq("id", id);

    if (error) { console.error("[pharmacy] toggleActive:", error); throw error; }
}