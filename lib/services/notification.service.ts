"use server";

import { createClient } from "@/utils/supabase/server";
import { v4 as uuidv4 } from "uuid";
import { requireStaff } from "./auth-guard";

export interface CreateNotificationInput {
    /** Optional deterministic ID; retries with the same ID are ignored. */
    id?: string;
    /** Auth user id for a personal notification (staff or a linked patient-portal account). */
    recipient_id?: string;
    /** Canonical role (e.g. "Doctor", "LabTechnician") for a role notification. */
    role?: string;
    /** When true, the notification is broadcast to ALL staff (recipient + role ignored). */
    broadcast?: boolean;
    title: string;
    message: string;
    type?: "info" | "alert" | "success" | "warning";
    link?: string;
}

export async function createNotification(input: CreateNotificationInput) {
    try {
        await requireStaff();
        const supabase = await createClient();
        const isBroadcast = input.broadcast === true;
        const payload = {
            id: input.id ?? uuidv4(),
            // Broadcast → both null so every staff member sees it.
            recipient_id: isBroadcast ? null : input.recipient_id ?? null,
            role: isBroadcast ? null : input.role ?? null,
            title: input.title,
            message: input.message,
            type: input.type ?? "info",
            link: input.link ?? null,
            read: false,
            created_at: new Date().toISOString(),
        };
        // A sender can INSERT for another role or a patient without being allowed
        // to SELECT that recipient's notification. Returning a representation
        // can fail after a successful write (and falsely fail the clinical order).
        const { error } = await supabase.from("notifications").insert([payload]);
        if (error) {
            // ON CONFLICT DO NOTHING can itself require SELECT under RLS when the
            // existing row belongs to another role. A plain insert instead gives
            // a unique violation, which is an expected successful retry.
            if (input.id && (error.code === "23505" || /duplicate key|unique constraint/i.test(error.message ?? ""))) return payload;
            console.error("[notification] create error:", error);
            return null;
        }
        return payload;
    } catch (error) {
        // Notifications are best-effort; authorization or delivery failures must
        // not report a saved consultation, lab order or nursing task as failed.
        console.error("[notification] create exception:", error);
        return null;
    }
}

/** Notify every staff member (broadcast). */
export async function notifyAllStaff(input: Omit<CreateNotificationInput, "broadcast" | "recipient_id" | "role">) {
    return createNotification({ ...input, broadcast: true });
}

/** Notify an entire role/department. */
export async function notifyRole(role: string, input: Omit<CreateNotificationInput, "role" | "broadcast" | "recipient_id">) {
    return createNotification({ ...input, role });
}

/** Notify one staff member by id. */
export async function notifyUser(userId: string, input: Omit<CreateNotificationInput, "recipient_id" | "broadcast" | "role">) {
    return createNotification({ ...input, recipient_id: userId });
}
