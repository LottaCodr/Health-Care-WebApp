"use server";

import { createClient } from "@/utils/supabase/server";
import { Consultation, UserRole } from "@/types/models";
import { requireStaff } from "./auth-guard";
import { logAction } from "./audit.service";
import { assertRecordAmendable, assertRecordDeletable } from "./record-lock";
import type { ServiceResult } from "@/lib/utils/service-result";

export interface CreateConsultationInput {
    patientId: string;
    doctorId: string;
    // Clinical content is intentionally optional end-to-end: nothing on the
    // consultation form is hard-required anymore (the doctor gets a
    // confirmation prompt for critical gaps instead). The matching migration
    // 20260903_consultation_tables_no_required_fields.sql drops the NOT NULL
    // constraints these columns used to have.
    symptoms?: string;
    diagnosis?: string;
    prescriptions?: string;
    recommendations?: string;
    referredTo?: string;
    assignedStaffId?: string;
    status?: string;
    /** ICD-10 codes assigned to the diagnosis. */
    icd10Codes?: string[];
}

export async function createConsultation(
    input: CreateConsultationInput
): Promise<Consultation> {
    const actor = await requireStaff([UserRole.Doctor]);
    const supabase = await createClient();
    const doctorId = actor.role === UserRole.Admin && input.doctorId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.doctorId)
        ? input.doctorId : actor.userId;
    const { data, error } = await supabase
        .from("consultations")
        .insert([{
            patient_id: input.patientId,
            doctor_id: doctorId,
            symptoms: input.symptoms ?? null,
            diagnosis: input.diagnosis ?? null,
            prescriptions: input.prescriptions ?? null,
            recommendations: input.recommendations ?? null,
            referred_to: input.referredTo ?? null,
            assigned_staff_id: input.assignedStaffId ?? null,
            status: input.status ?? "underConsultation",
            icd10_codes: input.icd10Codes ?? [],
        }])
        .select()
        .single();

    if (error) { console.error("[consultation] create:", error); throw error; }

    await logAction("CONSULTATION_CREATED", "consultations", data.id, {
        patient_id: input.patientId,
        doctor_id: doctorId,
        created_by: actor.userId,
    });

    return data as unknown as Consultation;
}

/** Keep actionable failures intact across the production Server Action boundary. */
export type ConsultationMutationResult = ServiceResult<Consultation>;

function consultationFailure(error: unknown, action: "saved" | "updated"): ServiceResult<never> {
    const raw = error as { message?: string; code?: string } | null;
    const message = raw?.message ?? "";
    if (/^(UNAUTHORIZED:|FORBIDDEN:|STAFF_LOOKUP_FAILED:|LOCKED:)/.test(message)) {
        return { ok: false, code: raw?.code, message };
    }
    console.error(`[consultation] could not be ${action}:`, error);
    if (raw?.code === "42501" || /row-level security|permission denied/i.test(message)) {
        return { ok: false, code: raw?.code, message: "The hospital database denied this consultation. Ask an administrator to check Doctor consultation permissions, then retry." };
    }
    if (raw?.code === "23503" || /foreign key/i.test(message)) {
        return { ok: false, code: raw?.code, message: "The patient or doctor record could not be verified. Refresh the patient chart and retry." };
    }
    if (raw?.code === "22P02" || /invalid input syntax/i.test(message)) {
        return { ok: false, code: raw?.code, message: "The patient or doctor ID is invalid. Refresh the patient chart and retry." };
    }
    if (raw?.code === "23514" || /check constraint/i.test(message)) {
        return { ok: false, code: raw?.code, message: "The consultation contains an invalid option. Refresh the form and retry." };
    }
    if (raw?.code === "23502" || /not-null constraint/i.test(message)) {
        return { ok: false, code: raw?.code, message: "A required consultation field is missing. Refresh the patient chart and retry." };
    }
    if (raw?.code === "PGRST204" || /schema cache/i.test(message)) {
        return { ok: false, code: raw?.code, message: "The consultation database is missing a field. Ask an administrator to apply the consultation migrations, then retry." };
    }
    if (/fetch failed|network|timeout|econn/i.test(message)) {
        return { ok: false, code: raw?.code, message: "The hospital database could not be reached. Please retry in a moment." };
    }
    return { ok: false, code: raw?.code, message: `The consultation could not be ${action}. Please retry; if it continues, ask an administrator to check the database.` };
}

export async function createConsultationWithResult(input: CreateConsultationInput): Promise<ConsultationMutationResult> {
    try { return { ok: true, data: await createConsultation(input) }; }
    catch (error) { return consultationFailure(error, "saved"); }
}

export async function getConsultationById(id: string): Promise<Consultation | null> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("consultations")
        .select("*")
        .eq("id", id)
        .single();

    if (error) { console.error("[consultation] getById:", error); return null; }
    return data as unknown as Consultation;
}

export async function listConsultationsByPatient(
    patientId: string
): Promise<Consultation[]> {
    await requireStaff();
    const supabase = await createClient();
    // Join the staff record so cards can show real doctor names instead of ids.
    const withDoctor = await supabase
        .from("consultations")
        .select("*, staffs:doctor_id(name)")
        .eq("patient_id", patientId)
        .order("created_at", { ascending: false });

    let data = withDoctor.data;

    if (withDoctor.error) {
        // Relationship may be missing in some schemas — fall back to plain rows.
        // Without this fallback the whole list fails and the consultation
        // history appears empty even though records exist (PostgREST rejects
        // the entire query when it can't resolve the doctor_id -> staffs FK).
        console.warn("[consultation] listByPatient doctor join failed, using plain rows:", withDoctor.error.message);
        const plain = await supabase
            .from("consultations")
            .select("*")
            .eq("patient_id", patientId)
            .order("created_at", { ascending: false });
        if (plain.error) { console.error("[consultation] listByPatient:", plain.error); return []; }
        data = plain.data;
    }

    return data as unknown as Consultation[];
}

export async function listConsultationsByDoctor(
    doctorId: string
): Promise<Consultation[]> {
    await requireStaff();
    const supabase = await createClient();
    // Join the patient record so dashboards can show real names instead of ids.
    const withPatient = await supabase
        .from("consultations")
        .select("*, patients(name, gender, birth_date, phone, hospital_number)")
        .eq("doctor_id", doctorId)
        .order("created_at", { ascending: false });

    let data = withPatient.data;

    if (withPatient.error) {
        // Relationship may be missing in some schemas — fall back to plain rows.
        console.warn("[consultation] listByDoctor patient join failed, using plain rows:", withPatient.error.message);
        const plain = await supabase
            .from("consultations")
            .select("*")
            .eq("doctor_id", doctorId)
            .order("created_at", { ascending: false });
        if (plain.error) { console.error("[consultation] listByDoctor:", plain.error); return []; }
        data = plain.data;
    }

    return (data ?? []).map((row: any) => ({
        ...row,
        patient_name: row?.patient_name ?? row?.patients?.name ?? null,
        patient_gender: row?.patient_gender ?? row?.patients?.gender ?? null,
        patient_birth_date: row?.patient_birth_date ?? row?.patients?.birth_date ?? null,
        patient_phone: row?.patient_phone ?? row?.patients?.phone ?? null,
    })) as unknown as Consultation[];
}

export async function updateConsultation(
    id: string,
    updates: Partial<Consultation>
): Promise<Consultation> {
    const actor = await requireStaff([UserRole.Doctor]);
    // ── 24-hour amendment window ─────────────────────────────────────────────
    // Clinical content (symptoms/diagnosis/prescriptions/recommendations/ICD-10)
    // may only be changed by its author, inside the window; workflow columns
    // (status, routing) are not content and stay freely editable. The guard
    // reads the row, decides, throws `LOCKED:…` and logs the accepted edit.
    const ctx = await assertRecordAmendable("consultation", id, updates as Record<string, any>, { roles: false, actor });
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("consultations")
        .update({ ...(updates as Record<string, any>), ...(ctx?.patch ?? {}) })
        .eq("id", id)
        .select()
        .single();

    if (error) {
        if (/amendment window/i.test(error.message)) {
            throw new Error("LOCKED:window_expired This consultation is past its 24-hour amendment window. Attach a correction note instead.");
        }
        console.error("[consultation] update:", error);
        throw error;
    }
    return data as unknown as Consultation;
}

export async function updateConsultationWithResult(id: string, updates: Partial<Consultation>): Promise<ConsultationMutationResult> {
    try { return { ok: true, data: await updateConsultation(id, updates) }; }
    catch (error) { return consultationFailure(error, "updated"); }
}

export async function deleteConsultation(id: string): Promise<void> {
    // Deleting is the most destructive edit there is: allowed for the author
    // inside the window (a wrong-patient entry must be removable), blocked
    // afterwards — history is annotated, not erased. Admin may still delete.
    await assertRecordDeletable("consultation", id, { allowAdmin: true });
    const supabase = await createClient();
    const { error } = await supabase
        .from("consultations")
        .delete()
        .eq("id", id);

    if (error) { console.error("[consultation] delete:", error); throw error; }

    await logAction("CONSULTATION_DELETED", "consultations", id);
}