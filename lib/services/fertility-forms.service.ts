"use server";

import { createClient } from "@/utils/supabase/server";
import { UserRole } from "@/types/models";
import { requireStaff } from "./auth-guard";
import { logAction } from "./audit.service";

export type FertilityFormType =
    | "infertility_history"
    | "protocol_calendar"
    | "ivf_lab"
    | "post_embryo_transfer";

export interface FertilityFormRecord {
    id: string;
    patient_id: string;
    cycle_id: string | null;
    form_type: FertilityFormType;
    status: "draft" | "completed" | "signed";
    payload: Record<string, any>;
    created_by: string | null;
    updated_by: string | null;
    created_at: string;
    updated_at: string;
}

const FORM_ALLOWED_ROLES: Record<FertilityFormType, UserRole[]> = {
    infertility_history: [UserRole.Admin, UserRole.Doctor, UserRole.LabTechnician, UserRole.Nurse, UserRole.FrontDesk],
    protocol_calendar: [UserRole.Admin, UserRole.Doctor, UserRole.Nurse],
    ivf_lab: [UserRole.Admin, UserRole.Doctor, UserRole.LabTechnician],
    post_embryo_transfer: [UserRole.Admin, UserRole.Doctor, UserRole.LabTechnician, UserRole.Nurse],
};

export async function listFertilityForms(patientId: string): Promise<FertilityFormRecord[]> {
    await requireStaff([
        UserRole.Admin,
        UserRole.Doctor,
        UserRole.Nurse,
        UserRole.LabTechnician,
        UserRole.FrontDesk,
    ]);
    if (!patientId) return [];
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("fertility_clinic_forms")
        .select("*")
        .eq("patient_id", patientId)
        .order("updated_at", { ascending: false });

    if (error) {
        console.error("[fertility-forms] listFertilityForms:", error);
        return [];
    }
    return (data ?? []) as FertilityFormRecord[];
}

export async function saveFertilityForm(input: {
    id?: string;
    patient_id: string;
    cycle_id?: string | null;
    form_type: FertilityFormType;
    status?: "draft" | "completed" | "signed";
    payload: Record<string, any>;
}): Promise<{ ok: true; record: FertilityFormRecord } | { ok: false; message: string }> {
    try {
        const actor = await requireStaff(FORM_ALLOWED_ROLES[input.form_type]);
        const supabase = await createClient();
        const now = new Date().toISOString();

        if (input.id) {
            const { data, error } = await supabase
                .from("fertility_clinic_forms")
                .update({
                    cycle_id: input.cycle_id ?? null,
                    status: input.status ?? "completed",
                    payload: input.payload,
                    updated_by: actor.userId,
                    updated_at: now,
                })
                .eq("id", input.id)
                .select("*")
                .single();

            if (error) {
                return { ok: false, message: error.message || "Failed to update fertility form." };
            }
            await logAction("FERTILITY_FORM_UPDATED", "fertility_clinic_forms", data.id, {
                patient_id: input.patient_id,
                form_type: input.form_type,
            });
            return { ok: true, record: data as FertilityFormRecord };
        }

        const { data, error } = await supabase
            .from("fertility_clinic_forms")
            .insert({
                patient_id: input.patient_id,
                cycle_id: input.cycle_id ?? null,
                form_type: input.form_type,
                status: input.status ?? "completed",
                payload: input.payload,
                created_by: actor.userId,
                updated_by: actor.userId,
                updated_at: now,
            })
            .select("*")
            .single();

        if (error) {
            return { ok: false, message: error.message || "Failed to save fertility form." };
        }
        await logAction("FERTILITY_FORM_CREATED", "fertility_clinic_forms", data.id, {
            patient_id: input.patient_id,
            form_type: input.form_type,
        });
        return { ok: true, record: data as FertilityFormRecord };
    } catch (err: any) {
        return { ok: false, message: err?.message ?? "Failed to save fertility form." };
    }
}
