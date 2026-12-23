"use server";

import { createClient } from "@/utils/supabase/server";
import { createAdminClient } from "@/utils/supabase/admin";
import { createNotification } from "./notification.service";
import { toHospitalISODate } from "@/lib/utils/appointment.utils";
import { UserRole } from "@/types/models";
import { requireStaff } from "./auth-guard";
import { logAction } from "./audit.service";
import { assertRecordAmendable } from "./record-lock";


// PostgREST join — requires nursing_actions_patient_id_fkey to exist (see migration)
const SELECT_WITH_PATIENT = `
    *,
    patients!nursing_actions_patient_id_fkey(
        id, name, phone, gender, birth_date, blood_group, allergies, hospital_number
    )
`.trim();

export interface CreateNursingActionInput {
    patientId: string;
    actionType: string;
    description?: string;
    status: string;
    assignedNurse?: string;
    completedBy?: string;
    completionTime?: string;
}

export interface UpdateNursingActionInput {
    status?: string;
    description?: string;
    completedBy?: string;
    completionTime?: string;
}

function isRlsPermissionError(error: unknown): boolean {
    const dbError = error as { code?: string; message?: string } | null;
    return dbError?.code === "42501" || /row-level security|permission denied/i.test(dbError?.message ?? "");
}

export async function createNursingAction(input: CreateNursingActionInput){
    const actor = await requireStaff([UserRole.Nurse, UserRole.Doctor]);
    // Doctors may request post-consultation care, but cannot mark their own
    // nursing work complete; completion remains a nursing responsibility.
    if (actor.role === UserRole.Doctor && input.status !== "Pending") {
        throw new Error("Doctors may create pending nursing requests but cannot complete nursing tasks.");
    }

    const row = {
        patient_id: input.patientId,
        action_type: input.actionType,
        description: input.description ?? null,
        status: input.status,
        assigned_nurse: input.assignedNurse ?? null,
        completed_by: actor.role === UserRole.Doctor ? null : input.completedBy ?? null,
        completion_time: actor.role === UserRole.Doctor ? null : input.completionTime ?? null,
    };
    const supabase = await createClient();
    let result = await supabase
        .from("nursing_actions")
        .insert([row])
        .select()
        .single();

    // The migration is the canonical fix. If a deployment is still behind,
    // let an already-authorized Doctor create this one safe class of row using
    // the server-only service-role client. Never use this fallback for Nurse
    // writes, completed actions, or any update/amendment path.
    if (
        result.error &&
        actor.role === UserRole.Doctor &&
        input.status === "Pending" &&
        isRlsPermissionError(result.error)
    ) {
        const admin = createAdminClient();
        if (admin) {
            console.warn("[nursing] doctor pending insert was blocked by RLS; retrying with the server-only admin client.");
            result = await admin
                .from("nursing_actions")
                .insert([row])
                .select()
                .single();
        }
    }

    const { data, error } = result;
    if (error) { console.error("[nursing] create:", error); throw error; }

    // Notify the assigned nurse, or the nursing team when unassigned.
    await createNotification({
        recipient_id: input.assignedNurse ?? undefined,
        role: input.assignedNurse ? undefined : "Nurse",
        title: "New Nursing Task",
        message: `Nursing task (${input.actionType ?? "care"}) assigned${input.description ? ` — ${input.description}` : ""}.`,
        type: "info",
        link: "/nurse/queue",
    });

    return data;
}

/** Keep genuine failures readable across the Next.js Server Action boundary. */
export type CreateNursingActionResult =
    | { ok: true; action: Awaited<ReturnType<typeof createNursingAction>> }
    | { ok: false; message: string; code?: string | null };

export async function createNursingActionWithResult(input: CreateNursingActionInput): Promise<CreateNursingActionResult> {
    try {
        return { ok: true, action: await createNursingAction(input) };
    } catch (error) {
        const raw = error as { message?: string; code?: string } | null;
        const message = raw?.message ?? "";
        if (message.startsWith("Doctors may create pending nursing requests") || /^(UNAUTHORIZED:|FORBIDDEN:|STAFF_LOOKUP_FAILED:)/.test(message)) {
            return { ok: false, code: raw?.code, message };
        }
        console.error("[nursing] create request failed:", error);
        if (isRlsPermissionError(error)) {
            return { ok: false, code: raw?.code, message: "The hospital database denied this nursing request. Ask an administrator to check Nursing request permissions, then retry." };
        }
        if (raw?.code === "23503" || /foreign key/i.test(message)) {
            return { ok: false, code: raw?.code, message: "The patient or assigned nurse could not be verified. Refresh the patient chart and retry." };
        }
        if (raw?.code === "22P02" || /invalid input syntax/i.test(message)) {
            return { ok: false, code: raw?.code, message: "The patient or assigned nurse ID is invalid. Refresh the patient chart and retry." };
        }
        if (raw?.code === "23514" || /check constraint/i.test(message)) {
            return { ok: false, code: raw?.code, message: "The nursing request contains an invalid status or option. Refresh the form and retry." };
        }
        return { ok: false, code: raw?.code, message: "The nursing request could not be saved. Please retry; if it continues, ask an administrator to check the database." };
    }
}

/** Attach staff display names so UIs never have to expose staff IDs. */
async function enrichNursingStaff(rows: any[]): Promise<any[]> {
    if (!rows.length) return rows;
    const supabase = await createClient();
    const staffIds = [...new Set(
        rows.map((r) => r.completed_by ?? r.assigned_nurse).filter(Boolean)
    )];
    if (staffIds.length) {
        const { data: staff } = await supabase
            .from("staffs")
            .select("id, name, role")
            .in("id", staffIds);
        const staffMap = Object.fromEntries((staff ?? []).map((s: any) => [s.id, s]));
        rows.forEach((r) => {
            r.completed_by_name = staffMap[r.completed_by]?.name ?? null;
            r.assigned_nurse_name = staffMap[r.assigned_nurse]?.name ?? null;
        });
    }
    return rows;
}

export async function getNursingActionById(id: string){
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("nursing_actions")
        .select(SELECT_WITH_PATIENT)
        .eq("id", id)
        .single();

    if (error) { console.error("[nursing] getById:", error); return null; }
    const [row] = await enrichNursingStaff(data ? [data] : []);
    return row ?? null;
}

export async function listNursingActionsByPatient(patientId: string){
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("nursing_actions")
        .select("*")
        .eq("patient_id", patientId)
        .order("created_at", { ascending: false });

    if (error) { console.error("[nursing] listByPatient:", error); return []; }
    return enrichNursingStaff(data ?? []);
}

export async function listPendingNursingActions(){
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("nursing_actions")
        .select(SELECT_WITH_PATIENT)          // ← includes patient name/phone
        .in("status", ["Pending", "InProgress"])
        .order("created_at", { ascending: true });   // oldest first → FIFO

    if (error) { console.error("[nursing] listPending:", error); return []; }
    return enrichNursingStaff(data ?? []);
}

export async function listCompletedNursingActions(){
    await requireStaff();
    const supabase = await createClient();
    const startOfToday = new Date(`${toHospitalISODate()}T00:00:00+01:00`);
    const { data, error } = await supabase
        .from("nursing_actions")
        .select(SELECT_WITH_PATIENT)
        .eq("status", "Completed")
        .gte("completion_time", startOfToday.toISOString())
        .order("completion_time", { ascending: false });

    if (error) { console.error("[nursing] listCompleted:", error); return []; }
    return enrichNursingStaff(data ?? []);
}

export async function updateNursingAction(id: string, input: UpdateNursingActionInput){
    const actor = await requireStaff([UserRole.Nurse]);
    const supabase = await createClient();
    const mapped: Record<string, any> = {};
    if (input.status !== undefined) mapped.status = input.status;
    if (input.description !== undefined) mapped.description = input.description;
    if (input.completedBy !== undefined) mapped.completed_by = input.completedBy;
    if (input.completionTime !== undefined) mapped.completion_time = input.completionTime;

    // The care note (description) is clinical content: editable by the nurse
    // who wrote it for 24 hours. Moving a task through the status machine stays
    // allowed at any time, which is why the guard checks the columns, not the
    // verb.
    const ctx = await assertRecordAmendable("nursing_action", id, mapped, { roles: false, actor });

    const { data, error } = await supabase
        .from("nursing_actions")
        .update({ ...mapped, ...(ctx?.patch ?? {}) })
        .eq("id", id)
        .select()
        .single();

    if (error) {
        if (/amendment window/i.test(error.message)) {
            throw new Error("LOCKED:window_expired This nursing note is past its 24-hour amendment window. Attach a correction note instead.");
        }
        console.error("[nursing] update:", error);
        throw error;
    }
    return data;
}