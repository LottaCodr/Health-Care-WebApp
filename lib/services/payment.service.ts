"use server";

import { createClient } from "@/utils/supabase/server";
import { Payment, UserRole } from "@/types/models";
import { requireStaff } from "./auth-guard";
import { logAction } from "./audit.service";
import { isPharmacyWork } from "@/lib/utils/medication-fulfillment";
import {
    computeDiscountKobo,
    resolvePayerFromPatient,
    splitDiscountProportionally,
    PAYER_CONFIG,
    type PaymentType,
    type PayerType,
} from "@/lib/utils/billing";

export type PaymentStatus = "pending" | "partial" | "paid" | "waived" | "refunded" | "failed";
export type PaymentMethod = "cash" | "card" | "transfer" | "cheque" | "hmo" | "company";
export type PaymentCategory =
    | "consultation"
    | "lab"
    | "radiology"
    | "pharmacy"
    | "procedure"
    | "admission"
    | "deposit"
    | "other";

export interface CreatePaymentInput {
    patient_id: string;
    amount: number;
    description: string;
    category?: PaymentCategory;
    status?: PaymentStatus;
    method?: PaymentMethod | string;
    processed_by?: string;
    invoice_no?: string;
    notes?: string;
    payment_type?: PaymentType;
    payer?: PayerType | string;
    payer_reference?: string;
    payer_code?: string;
    /**
     * Links a lab bill to the exact `lab_requests` row that raised it, so a
     * lab price sync can find ITS bill even after settlement (no fuzzy
     * description matching for new rows). Nullable text column added by
     * migration `20260923_payments_lab_request_id.sql` — the insert falls
     * back gracefully on schemas that don't have it yet.
     */
    lab_request_id?: string;
}

export interface ConfirmPaymentInput {
    id: string;
    method?: PaymentMethod | string;
    cashierId?: string;
    /** Naira collected now. Ignored for "full" (computed); required for "partial"/"deposit". */
    amountPaid?: number;
    /**
     * full | partial | deposit.
     * Defaults to "partial" when amountPaid does not cover the balance, else "full".
     */
    paymentType?: PaymentType;
    /** Percentage discount (0–100) applied to the bill total. */
    discountPercent?: number;
    /** Flat discount in Naira. Can be combined with discountPercent. */
    discountAmount?: number;
    /** Explicit price correction — new bill total (clamped to never drop below what's paid). */
    correctedAmount?: number;
    /** private | hmo | company — when omitted it is auto-identified from registration. */
    payer?: PayerType | string;
    payerReference?: string;
    /** HMO authorization / company reference code. */
    payerCode?: string;
    /** Apply the patient's existing deposit credit toward this bill before collecting. */
    useDepositCredit?: boolean;
    notes?: string;
}

const OPEN_BILL_STATUSES = new Set(["pending", "partial", "failed"]);
const FINAL_STATUSES = new Set(["paid", "waived", "refunded"]);

type Sb = Awaited<ReturnType<typeof createClient>>;

// ─── Normalizers ──────────────────────────────────────────────────────────────

function normalizeStatus(status?: string | null): PaymentStatus {
    const value = String(status ?? "").toLowerCase();
    if (value === "completed") return "paid";
    if (value === "failed") return "failed";
    if (value === "refunded") return "refunded";
    if (value === "waived") return "waived";
    if (value === "partial") return "partial";
    if (value === "paid") return "paid";
    return "pending";
}

function normalizeMethod(method?: string | null): PaymentMethod | undefined {
    const value = String(method ?? "").toLowerCase();
    if (value.includes("hmo")) return "hmo";
    if (value.includes("company") || value.includes("corporate")) return "company";
    if (value.includes("card")) return "card";
    if (value.includes("transfer")) return "transfer";
    if (value.includes("cheque") || value.includes("check")) return "cheque";
    if (value.includes("cash")) return "cash";
    return undefined;
}

function methodLabel(method?: string | null): string | undefined {
    const normalized = normalizeMethod(method);
    if (!normalized) return undefined;
    if (normalized === "hmo") return "HMO";
    if (normalized === "company") return "Company";
    return normalized[0].toUpperCase() + normalized.slice(1);
}

function normalizePayer(payer?: string | null): PayerType | undefined {
    const value = String(payer ?? "").toLowerCase();
    if (value.includes("hmo")) return "hmo";
    if (value.includes("company") || value.includes("corporate")) return "company";
    if (value.includes("private") || value.includes("self") || value.includes("cash")) return "private";
    return undefined;
}

function normalizePaymentType(type?: string | null): PaymentType | undefined {
    const value = String(type ?? "").toLowerCase();
    if (value === "partial" || value === "part") return "partial";
    if (value === "deposit" || value === "advance") return "deposit";
    if (value === "full" || value === "paid") return "full";
    return undefined;
}

function amountToKobo(row: any): number {
    const kobo = Number(row?.amount_kobo);
    if (row?.amount_kobo != null && Number.isFinite(kobo)) return Math.max(0, Math.round(kobo));
    const naira = Number(row?.amount);
    if (row?.amount != null && Number.isFinite(naira)) return Math.max(0, Math.round(naira * 100));
    return 0;
}

function paidToKobo(row: any): number {
    const paid = Number(row?.amount_paid_kobo);
    if (row?.amount_paid_kobo != null && Number.isFinite(paid)) return Math.max(0, Math.round(paid));
    return FINAL_STATUSES.has(normalizeStatus(row?.status)) ? amountToKobo(row) : 0;
}

function appliedToKobo(row: any): number {
    return typeof row?.applied_kobo === "number" ? row.applied_kobo : 0;
}

function normalizePayment(row: any): Payment {
    const status = normalizeStatus(row?.status);
    const method = normalizeMethod(row?.method ?? row?.payment_method ?? row?.paymentMethod);
    const amountKobo = amountToKobo(row);
    const paidKobo = paidToKobo(row);
    const payer = normalizePayer(row?.payer);

    return {
        ...row,
        raw_status: row?.status,
        patientId: row?.patientId ?? row?.patient_id,
        patient_id: row?.patient_id ?? row?.patientId,
        amount: typeof row?.amount === "number" ? row.amount : amountKobo / 100,
        amount_kobo: amountKobo,
        amount_paid_kobo: paidKobo,
        paymentMethod: row?.paymentMethod ?? methodLabel(method),
        payment_method: row?.payment_method ?? methodLabel(method),
        method: method ?? row?.method,
        status,
        payment_type: normalizePaymentType(row?.payment_type ?? row?.paymentType),
        paymentType: normalizePaymentType(row?.payment_type ?? row?.paymentType),
        discount_kobo: typeof row?.discount_kobo === "number" ? row.discount_kobo : 0,
        discount_percent: typeof row?.discount_percent === "number" ? row.discount_percent : null,
        discount_amount_kobo:
            typeof row?.discount_amount_kobo === "number" ? row.discount_amount_kobo : null,
        payer: payer ?? row?.payer ?? null,
        payer_reference: row?.payer_reference ?? null,
        payer_code: row?.payer_code ?? null,
        applied_kobo: appliedToKobo(row),
        processedBy: row?.processedBy ?? row?.processed_by,
        processed_by: row?.processed_by ?? row?.processedBy,
        processedDate: row?.processedDate ?? row?.processed_date ?? row?.paid_at,
        processed_date: row?.processed_date ?? row?.processedDate ?? row?.paid_at,
    } as Payment;
}

function isDepositRow(row: any): boolean {
    const category = String(row?.category ?? "").toLowerCase();
    const type = String(row?.payment_type ?? "").toLowerCase();
    return category === "deposit" || type === "deposit" || type === "advance";
}

/**
 * Open bills include pending, partial, and failed rows regardless of balance.
 * Zero-amount rows still need Front Desk review (for example, an unpriced scan);
 * they are not treated as "no payment due" until the row is resolved.
 */
function isOpenBill(row: any): boolean {
    if (isDepositRow(row)) return false;
    return OPEN_BILL_STATUSES.has(normalizeStatus(row?.status));
}

function outstandingKobo(row: any): number {
    return Math.max(0, amountToKobo(row) - paidToKobo(row));
}

/** Positive balance on an open bill (used for deposit allocation and totals). */
function isOutstanding(row: any): boolean {
    if (isDepositRow(row) || !OPEN_BILL_STATUSES.has(normalizeStatus(row?.status))) return false;
    return outstandingKobo(row) > 0;
}

const TERMINAL_TASK_STATUSES = new Set([
    "completed", "complete", "dispensed", "cancelled", "canceled", "void", "closed",
    "rejected", "stopped", "discontinued",
]);

function isTerminalTaskStatus(status: unknown): boolean {
    return TERMINAL_TASK_STATUSES.has(String(status ?? "").trim().toLowerCase());
}

// A referral marked sent has been handed to the receiving facility; an accepted
// referral remains open until its outcome is documented.
const COMPLETED_REFERRAL_STATUSES = new Set(["sent", "completed", "cancelled", "canceled", "void", "closed"]);

export interface FrontDeskWorkCounts {
    /** Lab requests still requiring work before the patient may leave. */
    lab: number;
    /** Long-turnaround results explicitly deferred by a clinician and linked to a collected specimen. */
    deferredLabResults: number;
    radiology: number;
    pharmacy: number;
    nursing: number;
    other: number;
    /** Blocking work only; deferred results are tracked separately. */
    total: number;
}

export interface FrontDeskQueuePatient {
    id: string;
    name: string;
    phone: string | null;
    hospital_number: string | null;
    status: string;
    updated_at: string | null;
    work: FrontDeskWorkCounts;
    billing: {
        openBillCount: number;
        outstandingKobo: number;
        hasBills: boolean;
    };
}

const EMPTY_WORK_COUNTS = (): FrontDeskWorkCounts => ({
    lab: 0,
    deferredLabResults: 0,
    radiology: 0,
    pharmacy: 0,
    nursing: 0,
    other: 0,
    total: 0,
});

/**
 * Read outstanding clinical tasks for a batch of patients. Unknown/non-terminal
 * task statuses are treated as pending, so a schema or status mismatch fails
 * safe instead of allowing Front Desk to discharge prematurely.
 */
async function pendingClinicalWorkByPatient(
    supabase: Sb,
    patientIds: string[]
): Promise<Map<string, FrontDeskWorkCounts>> {
    const counts = new Map<string, FrontDeskWorkCounts>(
        patientIds.map((id) => [id, EMPTY_WORK_COUNTS()] as const)
    );
    if (patientIds.length === 0) return counts;

    const [labResult, specimenResult, initialPrescriptionResult, nursingResult, referralResult, surgeryResult] = await Promise.all([
        supabase
            .from("lab_requests")
            .select("id, visit_id, test_type, status, priority, follow_up_after_discharge")
            .in("visit_id", patientIds),
        supabase
            .from("lab_specimens")
            .select("id, lab_request_id, patient_id, status")
            .in("patient_id", patientIds),
        supabase
            .from("prescriptions")
            .select("id, patient_id, status, dispensed, fulfillment")
            .in("patient_id", patientIds),
        supabase
            .from("nursing_actions")
            .select("id, patient_id, status")
            .in("patient_id", patientIds),
        supabase
            .from("referrals")
            .select("id, patient_id, status")
            .in("patient_id", patientIds),
        supabase
            .from("surgeries")
            .select("id, patient_id, status")
            .in("patient_id", patientIds),
    ]);

    const prescriptionResult = initialPrescriptionResult.error && (initialPrescriptionResult.error.code === "42703" || /fulfillment/i.test(initialPrescriptionResult.error.message))
        ? await supabase.from("prescriptions").select("id, patient_id, status, dispensed").in("patient_id", patientIds)
        : initialPrescriptionResult;

    if ([labResult, specimenResult, prescriptionResult, nursingResult, referralResult, surgeryResult].some((result) => result.error)) {
        console.error("[payment] clinical-work safety check:", {
            lab: labResult.error,
            specimens: specimenResult.error,
            pharmacy: prescriptionResult.error,
            nursing: nursingResult.error,
            referrals: referralResult.error,
            surgeries: surgeryResult.error,
        });
        throw new Error("Could not verify all pending clinical work. Refresh the Front Desk queue and try again.");
    }

    const specimenStatusesByRequest = new Map<string, string[]>();
    for (const specimen of specimenResult.data ?? []) {
        if (!specimen.lab_request_id) continue;
        const statuses = specimenStatusesByRequest.get(specimen.lab_request_id) ?? [];
        statuses.push(String(specimen.status ?? "").trim().toLowerCase());
        specimenStatusesByRequest.set(specimen.lab_request_id, statuses);
    }

    const acceptedSpecimenStatuses = new Set(["collected", "received", "processing", "completed"]);
    for (const row of labResult.data ?? []) {
        if (isTerminalTaskStatus(row.status)) continue;
        const patientId = row.visit_id ?? (row as any).patient_id;
        const patientCounts = patientId ? counts.get(patientId) : undefined;
        if (!patientCounts) continue;
        if (String(row.test_type ?? "").trim().toUpperCase().startsWith("[RADIOLOGY]")) {
            patientCounts.radiology++;
            continue;
        }

        const specimenStatuses = specimenStatusesByRequest.get(row.id) ?? [];
        const canFollowUpAfterDischarge =
            String(row.status ?? "").trim().toLowerCase() === "pending" &&
            row.follow_up_after_discharge === true &&
            !["urgent", "stat"].includes(String(row.priority ?? "").trim().toLowerCase()) &&
            specimenStatuses.length > 0 &&
            specimenStatuses.every((status) => acceptedSpecimenStatuses.has(status));

        if (canFollowUpAfterDischarge) {
            patientCounts.deferredLabResults++;
        } else {
            patientCounts.lab++;
        }
    }

    for (const row of prescriptionResult.data ?? []) {
        if (!isPharmacyWork({ ...row, fulfillment: "fulfillment" in row ? row.fulfillment : undefined })) continue;
        const patientCounts = counts.get(row.patient_id);
        if (patientCounts) patientCounts.pharmacy++;
    }

    for (const row of nursingResult.data ?? []) {
        if (isTerminalTaskStatus(row.status)) continue;
        const patientCounts = counts.get(row.patient_id);
        if (patientCounts) patientCounts.nursing++;
    }

    for (const row of referralResult.data ?? []) {
        const status = String(row.status ?? "").trim().toLowerCase();
        if (COMPLETED_REFERRAL_STATUSES.has(status)) continue;
        const patientCounts = counts.get(row.patient_id);
        if (patientCounts) patientCounts.other++;
    }

    for (const row of surgeryResult.data ?? []) {
        if (isTerminalTaskStatus(row.status)) continue;
        const patientCounts = counts.get(row.patient_id);
        if (patientCounts) patientCounts.other++;
    }

    for (const patientCounts of counts.values()) {
        patientCounts.total = patientCounts.lab + patientCounts.radiology + patientCounts.pharmacy + patientCounts.nursing + patientCounts.other;
    }

    return counts;
}

async function pendingClinicalWorkForPatient(supabase: Sb, patientId: string): Promise<FrontDeskWorkCounts> {
    const counts = await pendingClinicalWorkByPatient(supabase, [patientId]);
    return counts.get(patientId) ?? EMPTY_WORK_COUNTS();
}

/**
 * Front Desk worklist combines encounter handoffs with task and billing state.
 * It deliberately includes legacy `awaiting-payment` rows during rollout.
 */
export async function listFrontDeskQueuePatients(): Promise<FrontDeskQueuePatient[]> {
    await requireStaff([UserRole.FrontDesk, UserRole.Admin]);
    const supabase = await createClient();
    const { data: patients, error: patientError } = await supabase
        .from("patients")
        .select("id, name, phone, hospital_number, status, updated_at")
        .in("status", ["awaiting-front-desk", "awaiting-payment"])
        .order("updated_at", { ascending: true });

    if (patientError) {
        console.error("[payment] front-desk queue patients:", patientError);
        throw asActionError(patientError, "Failed to load the Front Desk queue.");
    }
    if (!patients?.length) return [];

    const patientIds = patients.map((patient: any) => patient.id as string);
    const [paymentResult, workByPatient] = await Promise.all([
        supabase
            .from("payments")
            .select("*")
            .in("patient_id", patientIds),
        pendingClinicalWorkByPatient(supabase, patientIds),
    ]);

    if (paymentResult.error) {
        console.error("[payment] front-desk queue billing:", paymentResult.error);
        throw new Error("Could not verify patient bills. Refresh the Front Desk queue and try again.");
    }

    const paymentsByPatient = new Map<string, any[]>();
    for (const payment of paymentResult.data ?? []) {
        const rows = paymentsByPatient.get(payment.patient_id) ?? [];
        rows.push(payment);
        paymentsByPatient.set(payment.patient_id, rows);
    }

    return patients.map((patient: any) => {
        const bills = (paymentsByPatient.get(patient.id) ?? []).filter((row) => !isDepositRow(row));
        const openBills = bills.filter(isOpenBill);
        return {
            id: patient.id,
            name: patient.name ?? "Unknown patient",
            phone: patient.phone ?? null,
            hospital_number: patient.hospital_number ?? null,
            status: patient.status,
            updated_at: patient.updated_at ?? null,
            work: workByPatient.get(patient.id) ?? EMPTY_WORK_COUNTS(),
            billing: {
                openBillCount: openBills.length,
                outstandingKobo: openBills.reduce((sum, bill) => sum + outstandingKobo(bill), 0),
                hasBills: bills.length > 0,
            },
        };
    });
}

/**
 * Close an encounter from Front Desk after every clinical task is complete and
 * no open bill remains. A no-bill visit is recorded in the audit trail as
 * `no_payment_due`; it does not create a zero-value payment row or invoice.
 */
export async function dischargeFromFrontDesk(patientId: string) {
    const actor = await requireStaff([UserRole.FrontDesk, UserRole.Admin]);
    if (!patientId?.trim()) throw new Error("A patient must be selected before discharge.");

    const supabase = await createClient();
    const { data: patient, error: patientError } = await supabase
        .from("patients")
        .select("id, name, status")
        .eq("id", patientId)
        .maybeSingle();
    if (patientError) throw asActionError(patientError, "Could not verify the patient before discharge.");
    if (!patient) throw new Error("Patient not found.");
    if (!["awaiting-front-desk", "awaiting-payment"].includes(String(patient.status ?? ""))) {
        throw new Error("This patient is no longer waiting for Front Desk closeout. Refresh the queue.");
    }

    const [{ data: bills, error: billingError }, work] = await Promise.all([
        supabase
            .from("payments")
            .select("*")
            .eq("patient_id", patientId),
        pendingClinicalWorkForPatient(supabase, patientId),
    ]);
    if (billingError) throw new Error("Could not verify the patient's bills. No discharge was recorded.");

    const patientBills = (bills ?? []).filter((row: any) => !isDepositRow(row));
    const openBillCount = patientBills.filter(isOpenBill).length;
    if (openBillCount > 0) {
        throw new Error("An open bill remains. Settle or confirm the payer before discharging this patient.");
    }
    if (work.total > 0) {
        const pending = [
            work.radiology ? `${work.radiology} Radiology` : "",
            work.lab ? `${work.lab} Lab` : "",
            work.pharmacy ? `${work.pharmacy} Pharmacy` : "",
            work.nursing ? `${work.nursing} Nursing` : "",
            work.other ? `${work.other} Other` : "",
        ].filter(Boolean).join(", ");
        throw new Error(`Discharge is on hold. Complete pending work first: ${pending}.`);
    }

    const { data: updated, error: updateError } = await supabase
        .from("patients")
        .update({ status: "discharged", updated_at: new Date().toISOString() })
        .eq("id", patientId)
        .eq("status", patient.status)
        .select("id, name, status")
        .maybeSingle();
    if (updateError) throw asActionError(updateError, "Failed to discharge the patient.");
    if (!updated) throw new Error("The patient status changed while closeout was in progress. Refresh the queue.");

    await logAction("FRONT_DESK_ENCOUNTER_CLOSED", "patients", patientId, {
        from: patient.status,
        to: "discharged",
        payment_disposition: patientBills.length === 0 ? "no_payment_due" : "settled_or_confirmed",
        pending_clinical_work: work,
        changed_by: actor.userId,
    });

    return { patient_id: patientId, name: patient.name ?? "Patient", noPaymentDue: patientBills.length === 0 };
}

// ─── Defensive insert / update (schema differences tolerated) ────────────────

/** Turn any thrown value into a plain Error so Next.js can serialize it to the client. */
function asActionError(error: unknown, fallback = "Payment operation failed."): Error {
    if (error instanceof Error && error.message) return error;
    if (typeof error === "string" && error.trim()) return new Error(error);
    const msg =
        (error as any)?.message ||
        (error as any)?.error_description ||
        (error as any)?.details ||
        (error as any)?.hint ||
        null;
    if (typeof msg === "string" && msg.trim()) return new Error(msg);
    try {
        return new Error(JSON.stringify(error) || fallback);
    } catch {
        return new Error(fallback);
    }
}

const RLS_WRITE_BLOCKED_MSG =
    "The bill could not be saved — the database rejected the write " +
    "(row-level security). Ask an admin to apply the staff-role RLS fix " +
    "migration (20260829_fix_staff_role_matching_casing.sql), then retry.";

async function tryInsertPayment(supabase: Sb, candidates: any[]) {
    let lastError: any = null;

    for (const candidate of candidates) {
        const { data, error } = await supabase
            .from("payments")
            .insert([candidate])
            .select()
            .single();

        if (!error) return data;
        lastError = error;
    }

    throw asActionError(lastError, "Failed to create payment record.");
}

async function tryUpdatePayment(
    supabase: Sb,
    id: string,
    currentStatus: string,
    candidates: any[]
) {
    let lastError: any = null;

    for (const candidate of candidates) {
        const { data, error } = await supabase
            .from("payments")
            .update(candidate)
            .eq("id", id)
            .eq("status", currentStatus)
            .select()
            .single();

        if (!error) return data;
        lastError = error;

        // PGRST116 = no rows changed. Two very different causes:
        //
        // 1. Concurrent modification — another cashier settled the bill a
        //    moment ago, so the status guard no longer matches. The live
        //    record reflects the newer state and is safe to return.
        // 2. The write did not APPLY at all (e.g. an RLS policy quietly
        //    filtered the update — PostgREST reports 0 changed rows, no
        //    error). If the row is still in exactly the state we targeted,
        //    returning it would fake success: the UI toasts "updated" and
        //    then shows the same stale data forever. That must fail loudly.
        if (error.code === "PGRST116") {
            const existing = await getPaymentById(id);
            if (existing) {
                const liveStatus = String((existing as any).raw_status ?? existing.status);
                if (normalizeStatus(liveStatus) === normalizeStatus(currentStatus)) {
                    console.error(
                        `[payment] tryUpdatePayment: write did not apply for id=${id} ` +
                        `(status filter="${currentStatus}"). The row is unchanged — ` +
                        `a database policy (RLS) or schema is blocking updates to \`payments\`. ` +
                        `Apply supabase/migrations/20260829_fix_staff_role_matching_casing.sql.`
                    );
                    throw new Error(
                        "The bill could not be saved — the database rejected the write " +
                        "(row-level security). Ask an admin to apply the staff-role RLS fix " +
                        "migration (20260829_fix_staff_role_matching_casing.sql), then retry."
                    );
                }
                console.warn(
                    `[payment] tryUpdatePayment: no row updated for id=${id} ` +
                    `(status filter="${currentStatus}" — row was modified concurrently ` +
                    `(now "${liveStatus}")). Returning live record.`
                );
                return existing;
            }
        }
    }

    throw asActionError(lastError, RLS_WRITE_BLOCKED_MSG);
}

// ─── Payer auto-identification ────────────────────────────────────────────────

/**
 * Resolve how a patient pays (HMO / Company / Private) from the flags captured
 * at registration. This is the single source of truth used by the billing UI
 * and every settlement path, so the payer is never guessed by hand.
 */
export async function getPatientPayer(patientId: string) {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("patients")
        .select("hmo, hmo_name, policy_number, company, company_name, private_client")
        .eq("id", patientId)
        .maybeSingle();

    if (error || !data) {
        console.warn("[payment] getPatientPayer: patient not found or fetch failed:", error?.message);
        return resolvePayerFromPatient(null);
    }

    return resolvePayerFromPatient(data);
}

// ─── Create / read / edit ─────────────────────────────────────────────────────

export async function createPayment(input: CreatePaymentInput): Promise<Payment> {
    // Bills may be auto-created by doctors (pharmacy dispense / lab orders) in
    // addition to front desk. Only Front Desk may set a payment to "paid" —
    // auto-generated bills are always "pending" until the desk confirms them.
    // Radiologist is here because a scan ordered at the imaging unit raises its
    // own bill (unless a care package covers it, in which case no bill exists).
    const actor = await requireStaff([
        UserRole.FrontDesk,
        UserRole.Doctor,
        UserRole.Pharmacist,
        UserRole.LabTechnician,
        UserRole.Radiologist,
    ]);

    if (!input.patient_id) throw new Error("patient_id is required to create a payment.");
    if (!input.description?.trim()) throw new Error("description is required to create a payment.");
    if (!Number.isFinite(input.amount) || input.amount < 0) {
        throw new Error("amount must be a valid non-negative number.");
    }

    const supabase = await createClient();
    // The person who recorded the bill is the signed-in staff member — never
    // a value supplied by the caller.
    const processedBy = actor.userId;
    // Only Front Desk can book money as received at creation time.
    const status =
        actor.role === UserRole.FrontDesk
            ? (input.status ?? "pending")
            : "pending";
    const method = normalizeMethod(input.method);
    const amountKobo = Math.round(input.amount * 100);
    const now = new Date().toISOString();
    const invoiceNo =
        input.invoice_no ??
        (String(input.category ?? "").toLowerCase() === "deposit"
            ? `DEP-${Date.now().toString(36).toUpperCase()}`
            : `INV-${Date.now().toString(36).toUpperCase()}`);

    const fullPayload: Record<string, any> = {
        patient_id: input.patient_id,
        amount: input.amount,
        amount_kobo: amountKobo,
        amount_paid_kobo: status === "paid" ? amountKobo : 0,
        description: input.description,
        category: input.category ?? "other",
        status,
        method,
        payment_method: methodLabel(method),
        payment_type: input.payment_type ?? null,
        payer: input.payer ?? null,
        payer_reference: input.payer_reference ?? null,
        payer_code: input.payer_code ?? null,
        processed_by: processedBy,
        processed_date: status === "paid" ? now : null,
        paid_at: status === "paid" ? now : null,
        invoice_no: invoiceNo,
        notes: input.notes ?? null,
    };
    // Lab-bill → lab-request link (newer schemas only; stripped on retry).
    if (input.lab_request_id) fullPayload.lab_request_id = input.lab_request_id;

    const compatiblePayload = {
        patient_id: input.patient_id,
        amount: input.amount,
        description: input.description,
        status,
        method,
        processed_by: processedBy,
    };

    const minimalPayload = {
        patient_id: input.patient_id,
        amount: input.amount,
        description: input.description,
        status,
    };

    try {
        const data = await tryInsertPayment(supabase, [fullPayload, compatiblePayload, minimalPayload]);
        const created = normalizePayment(data);
        await logAction("PAYMENT_CREATED", "payments", created.id, {
            patient_id: created.patient_id,
            amount: created.amount,
            status,
            category: input.category ?? "other",
            created_by: processedBy,
        });
        return created;
    } catch (error) {
        console.error("[payment] create:", error);
        throw asActionError(error, "Failed to create payment.");
    }
}

export async function getPaymentById(id: string): Promise<Payment | null> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("payments")
        .select("*")
        .eq("id", id)
        .maybeSingle();

    if (error) {
        console.error("[payment] getById:", error);
        return null;
    }

    return data ? normalizePayment(data) : null;
}

export interface UpdatePendingBillInput {
    id: string;
    description?: string;
    amount?: number;
    category?: PaymentCategory;
    notes?: string;
}

/**
 * Edit an outstanding (pending / partially paid) bill *before* it is settled.
 */
export async function updatePendingBill(input: UpdatePendingBillInput): Promise<Payment> {
    await requireStaff([UserRole.FrontDesk]);

    if (!input.id) throw new Error("id is required to update a bill.");

    const supabase = await createClient();
    const existing = await getPaymentById(input.id);
    if (!existing) throw new Error("Bill was not found.");

    // Open bills are editable regardless of their balance — a ₦0 lab bill
    // waiting for the lab tech's price is exactly the bill the front desk
    // needs to correct. Only final bills and deposits are locked.
    const existingStatus = normalizeStatus((existing as any).raw_status ?? existing.status);
    if (isDepositRow(existing) || !OPEN_BILL_STATUSES.has(existingStatus)) {
        throw new Error("Only open bills can be edited. Deposits and already-settled bills are locked.");
    }

    const now = new Date().toISOString();
    const nextDescription =
        typeof input.description === "string" && input.description.trim()
            ? input.description.trim()
            : existing.description;
    const nextCategory = input.category ?? (existing.category as PaymentCategory | undefined) ?? "other";

    let nextAmount = existing.amount;
    if (typeof input.amount === "number" && Number.isFinite(input.amount) && input.amount >= 0) {
        nextAmount = input.amount;
    }

    const paidKobo = paidToKobo(existing);
    const nextAmountKobo = Math.max(0, Math.round(nextAmount * 100));
    // Guard: never drop the bill below what has already been paid toward it.
    const effectiveKobo = Math.max(nextAmountKobo, paidKobo);
    nextAmount = effectiveKobo / 100;

    const fullPayload: Record<string, any> = {
        description: nextDescription,
        category: nextCategory,
        amount: nextAmount,
        amount_kobo: effectiveKobo,
        updated_at: now,
        notes: input.notes !== undefined ? input.notes : existing.notes ?? null,
    };

    const compatiblePayload: Record<string, any> = {
        description: nextDescription,
        category: nextCategory,
        amount: nextAmount,
        updated_at: now,
    };

    const minimalPayload: Record<string, any> = {
        description: nextDescription,
        amount: nextAmount,
    };

    try {
        return normalizePayment(
            await tryUpdatePayment(supabase, input.id, String((existing as any).raw_status ?? existing.status), [
                fullPayload,
                compatiblePayload,
                minimalPayload,
            ])
        );
    } catch (error) {
        console.error("[payment] updatePendingBill:", error);
        throw asActionError(error, "Failed to update bill.");
    }
}

// ─── Deposit credit engine ────────────────────────────────────────────────────

async function listDepositRows(supabase: Sb, patientId: string): Promise<any[]> {
    // payment_type column may not exist on older schemas — fall back to category.
    try {
        const { data, error } = await supabase
            .from("payments")
            .select("*")
            .eq("patient_id", patientId)
            .or(`category.eq.deposit,payment_type.eq.deposit`);

        if (!error) return data ?? [];
    } catch (err) {
        console.warn("[payment] deposit query with payment_type failed, falling back to category:", err);
    }

    const { data } = await supabase
        .from("payments")
        .select("*")
        .eq("patient_id", patientId)
        .eq("category", "deposit");
    return data ?? [];
}

/**
 * Available deposit credit for a patient (in kobo):
 * deposits collected minus the part already applied to bills.
 */
export async function getPatientDepositCredit(patientId: string) {
    await requireStaff();
    const supabase = await createClient();
    const deposits = await listDepositRows(supabase, patientId);

    let totalKobo = 0;
    let appliedKobo = 0;
    for (const row of deposits) {
        if (normalizeStatus(row?.status) !== "paid" && normalizeStatus(row?.status) !== "partial") continue;
        totalKobo += paidToKobo(row);
        appliedKobo += appliedToKobo(row);
    }

    return {
        totalKobo,
        appliedKobo,
        availableKobo: Math.max(0, totalKobo - appliedKobo),
    };
}

async function updateRowPaidKobo(supabase: Sb, id: string, statusNow: string, payload: Record<string, any>) {
    // Shared by Settle All / deposit-credit paths. Uses tryUpdatePayment so we:
    //   1. confirm the write landed (RLS silent no-ops throw),
    //   2. tolerate older schemas by stripping newer columns on retry,
    //   3. tolerate concurrent status changes without a hard crash.
    //
    // Candidates go from richest → leanest, but we NEVER invent fields that
    // weren't in the original payload (e.g. must not write status: undefined).
    const OPTIONAL_NEW_COLS = [
        "applied_kobo",
        "payment_type",
        "discount_kobo",
        "discount_percent",
        "discount_amount_kobo",
        "payer",
        "payer_reference",
        "payer_code",
        "payment_method",
        "amount_kobo",
        "amount_paid_kobo",
        "updated_at",
        "processed_date",
        "processed_by",
    ] as const;

    const candidates: Record<string, any>[] = [];
    const pushUnique = (c: Record<string, any>) => {
        // Drop keys whose value is strictly undefined — PostgREST would otherwise
        // try to null-out columns we never meant to touch.
        const clean: Record<string, any> = {};
        for (const [k, v] of Object.entries(c)) {
            if (v !== undefined) clean[k] = v;
        }
        if (Object.keys(clean).length === 0) return;
        const key = JSON.stringify(clean);
        if (candidates.some((x) => JSON.stringify(x) === key)) return;
        candidates.push(clean);
    };

    pushUnique(payload);

    // Progressively strip optional/newer columns (older schemas).
    let stripped: Record<string, any> = { ...payload };
    for (const col of OPTIONAL_NEW_COLS) {
        if (!(col in stripped)) continue;
        const next = { ...stripped };
        delete next[col];
        stripped = next;
        pushUnique(stripped);
    }

    // Absolute minimum for a settlement write: status + whatever paid marker exists.
    const minimal: Record<string, any> = {};
    if ("status" in payload) minimal.status = payload.status;
    if ("paid_at" in payload) minimal.paid_at = payload.paid_at;
    if ("method" in payload) minimal.method = payload.method;
    if ("amount" in payload) minimal.amount = payload.amount;
    if ("amount_paid_kobo" in payload) minimal.amount_paid_kobo = payload.amount_paid_kobo;
    // Deposit-credit bookkeeping must keep applied_kobo if that was the whole point.
    if ("applied_kobo" in payload && !("status" in payload)) {
        minimal.applied_kobo = payload.applied_kobo;
    }
    pushUnique(minimal);

    if (candidates.length === 0) {
        throw new Error("Internal error: empty payment update payload.");
    }

    await tryUpdatePayment(supabase, id, statusNow, candidates);
}

/**
 * Apply a patient's deposit credit to their outstanding bills (oldest first,
 * optionally a specific bill first). Updates both the bills and the deposit
 * rows' applied_kobo. Returns how much credit was used.
 */
async function applyDepositCreditInternal(
    supabase: Sb,
    patientId: string,
    targetBillId?: string
) {
    const deposits = await listDepositRows(supabase, patientId);
    const creditByDeposit = new Map<string, number>();

    let creditPool = 0;
    for (const row of deposits) {
        const status = normalizeStatus(row?.status);
        if (status !== "paid" && status !== "partial") continue;
        const available = Math.max(0, paidToKobo(row) - appliedToKobo(row));
        creditByDeposit.set(row.id, available);
        creditPool += available;
    }
    if (creditPool <= 0) return { usedKobo: 0, appliedToTargetKobo: 0, settledBillIds: [] as string[] };

    const { data: billRows } = await supabase
        .from("payments")
        .select("*")
        .eq("patient_id", patientId);
    const bills = (billRows ?? []).filter(isOutstanding).sort((a: any, b: any) => {
        // Target bill first, then oldest first.
        if (a.id === targetBillId) return -1;
        if (b.id === targetBillId) return 1;
        return new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime();
    });

    let usedKobo = 0;
    let appliedToTargetKobo = 0;
    const settledBillIds: string[] = [];

    for (const bill of bills) {
        if (creditPool <= 0) break;
        const outstanding = outstandingKobo(bill);
        const pay = Math.min(outstanding, creditPool);
        if (pay <= 0) continue;

        const newPaid = Math.min(amountToKobo(bill), paidToKobo(bill) + pay);
        const nextStatus = newPaid >= amountToKobo(bill) ? "paid" : "partial";
        await updateRowPaidKobo(supabase, bill.id, String((bill as any).raw_status ?? bill.status), {
            amount_paid_kobo: newPaid,
            status: nextStatus,
            paid_at: nextStatus === "paid" ? new Date().toISOString() : bill.paid_at ?? null,
            processed_date: new Date().toISOString(),
            updated_at: new Date().toISOString(),
        });

        // Consume from deposit rows FIFO.
        // Track cumulative applied_kobo per deposit in-memory: the `deposits`
        // snapshot is stale after the first write, and recomputing
        // appliedToKobo(row)+take would clobber earlier consumes on the same
        // deposit (e.g. one ₦5,000 deposit covering three bills).
        let remaining = pay;
        for (const [depositId, available] of creditByDeposit.entries()) {
            if (remaining <= 0) break;
            if (available <= 0) continue;
            const take = Math.min(remaining, available);
            creditByDeposit.set(depositId, available - take);
            remaining -= take;
            const row = deposits.find((d: any) => d.id === depositId);
            if (!row) continue;
            // Starting applied (at function entry) + everything consumed so far.
            const startingApplied = appliedToKobo(row);
            const startingAvailable = Math.max(0, paidToKobo(row) - startingApplied);
            const consumedSoFar = startingAvailable - creditByDeposit.get(depositId)!;
            const newApplied = startingApplied + consumedSoFar;
            // Keep the in-memory row in sync so a later read of the same
            // snapshot (if any) still makes sense.
            (row as any).applied_kobo = newApplied;
            await updateRowPaidKobo(supabase, depositId, String((row as any).raw_status ?? row.status), {
                applied_kobo: newApplied,
                payment_type: "deposit",
                updated_at: new Date().toISOString(),
            });
        }

        usedKobo += pay;
        if (bill.id === targetBillId) appliedToTargetKobo = pay;
        if (nextStatus === "paid") settledBillIds.push(bill.id);
        creditPool -= pay;
    }

    return { usedKobo, appliedToTargetKobo, settledBillIds };
}

// ─── Confirm / settle a single bill ───────────────────────────────────────────

export async function confirmPayment(inputOrId: ConfirmPaymentInput | string, methodArg?: string): Promise<Payment> {
    const input: ConfirmPaymentInput =
        typeof inputOrId === "string" ? { id: inputOrId, method: methodArg } : inputOrId;

    // Settling bills = booking money. Front Desk (or Admin) only — and the
    // cashier recorded in the ledger is the signed-in user, never the caller.
    const actor = await requireStaff([UserRole.FrontDesk]);
    input.cashierId = actor.userId;

    const supabase = await createClient();
    const existing = await getPaymentById(input.id);

    if (!existing) throw new Error("Payment record was not found.");

    // Any open bill can be settled — including failed attempts and zero-amount
    // bills. Lab tests that are not in the catalogue are auto-billed
    // at ₦0 when the doctor orders them; if the lab tech's price never lands on
    // that row, the front desk must still be able to close the bill instead of
    // hitting a dead end. Only already-final bills are rejected.
    const existingStatus = normalizeStatus((existing as any).raw_status ?? existing.status);
    if (isDepositRow(existing) || !OPEN_BILL_STATUSES.has(existingStatus)) {
        throw new Error(
            `This payment cannot be settled — its current status is "${existing.status ?? "unknown"}". ` +
            `It may already be paid, waived, or fully refunded.`
        );
    }

    const now = new Date().toISOString();
    let totalKobo = amountToKobo(existing);
    const paidKobo = paidToKobo(existing);

    // ── 1. Payer auto-identification (HMO / Company / Private from registration) ──
    let payer = normalizePayer(input.payer);
    let payerReference = input.payerReference ?? (existing as any).payer_reference ?? null;
    let payerCode = input.payerCode ?? (existing as any).payer_code ?? null;
    if (!payer) {
        const resolved = await getPatientPayer(existing.patient_id!);
        payer = resolved.type;
        payerReference = payerReference ?? (resolved.reference || null);
    }
    const method = payer === "hmo" || payer === "company"
        ? payer
        : normalizeMethod(input.method ?? existing.method ?? existing.payment_method) ?? "cash";

    // ── 2. Optional price correction (front-desk edit before settling) ──
    if (
        typeof input.correctedAmount === "number" &&
        Number.isFinite(input.correctedAmount) &&
        input.correctedAmount >= 0
    ) {
        totalKobo = Math.max(paidKobo, Math.round(input.correctedAmount * 100));
    }

    // ── 3. Discount (percentage and/or flat amount) ──
    const discount = computeDiscountKobo({
        totalKobo,
        paidKobo,
        discountPercent: input.discountPercent,
        discountAmount: input.discountAmount,
    });
    const effectiveTotalKobo = Math.max(paidKobo, totalKobo - discount.discountKobo);
    const outstandingAfterDiscount = Math.max(0, effectiveTotalKobo - paidKobo);

    // ── 4. Payment type resolution ──
    let paymentType = normalizePaymentType(input.paymentType);
    if (!paymentType) {
        const offered = Math.max(0, Math.round((input.amountPaid ?? NaN) * 100));
        paymentType =
            Number.isFinite(offered) && offered + paidKobo < effectiveTotalKobo ? "partial" : "full";
    }

    // ── 5. Deposit: record the advance, then apply credit to outstanding bills ──
    if (paymentType === "deposit") {
        const depositKobo = Math.max(0, Math.round((input.amountPaid ?? 0) * 100));
        if (depositKobo <= 0) throw new Error("Deposit amount must be greater than zero.");

        const depositRow = await tryInsertPayment(supabase, [
            {
                patient_id: existing.patient_id,
                amount: depositKobo / 100,
                amount_kobo: depositKobo,
                amount_paid_kobo: depositKobo,
                description: "Advance deposit (credit on account)",
                category: "deposit",
                payment_type: "deposit",
                status: "paid",
                method,
                payment_method: methodLabel(method),
                payer,
                payer_reference: payerReference,
                payer_code: payerCode,
                processed_by: input.cashierId ?? existing.processed_by ?? null,
                processed_date: now,
                paid_at: now,
                invoice_no: `DEP-${Date.now().toString(36).toUpperCase()}`,
                notes: input.notes ?? "Deposit collected in advance against future bills.",
            },
            {
                patient_id: existing.patient_id,
                amount: depositKobo / 100,
                amount_kobo: depositKobo,
                amount_paid_kobo: depositKobo,
                description: "Advance deposit (credit on account)",
                category: "deposit",
                status: "paid",
                method,
                processed_by: input.cashierId ?? existing.processed_by ?? null,
                processed_date: now,
                paid_at: now,
            },
        ]);

        await applyDepositCreditInternal(supabase, existing.patient_id!, existing.id);
        await dischargeIfBillingCleared(supabase, normalizePayment(depositRow));
        await logAction("PAYMENT_CONFIRMED", "payments", input.id, {
            type: "deposit_applied",
            confirmed_by: actor.userId,
        });
        return normalizePayment(depositRow);
    }

    // ── 5. Optional existing deposit credit applied toward this bill first ──
    let creditAppliedToTarget = 0;
    if (input.useDepositCredit) {
        const applied = await applyDepositCreditInternal(supabase, existing.patient_id!, existing.id);
        creditAppliedToTarget = applied.appliedToTargetKobo;
    }

    // ── 6. Incoming cash / card / transfer ──
    let incomingKobo = 0;
    if (paymentType === "full") {
        incomingKobo = Math.max(0, effectiveTotalKobo - paidKobo - creditAppliedToTarget);
    } else {
        incomingKobo = Math.min(
            Math.max(0, effectiveTotalKobo - paidKobo - creditAppliedToTarget),
            Math.max(0, Math.round((input.amountPaid ?? 0) * 100))
        );
    }

    const newPaidKobo = Math.min(effectiveTotalKobo, paidKobo + creditAppliedToTarget + incomingKobo);
    const nextStatus: PaymentStatus = newPaidKobo >= effectiveTotalKobo ? "paid" : "partial";
    const editedAmount = effectiveTotalKobo / 100;

    const fullPayload: Record<string, any> = {
        status: nextStatus,
        paid_at: nextStatus === "paid" ? now : existing.paid_at ?? null,
        processed_date: now,
        processed_by: input.cashierId ?? existing.processed_by ?? null,
        method,
        payment_method: methodLabel(method),
        amount_paid_kobo: newPaidKobo,
        amount: editedAmount,
        amount_kobo: effectiveTotalKobo,
        payment_type: nextStatus === "paid" ? "full" : "partial",
        payer,
        payer_reference: payerReference,
        payer_code: payerCode,
        discount_kobo: discount.discountKobo,
        discount_percent: discount.percent || null,
        discount_amount_kobo: discount.flatKobo || null,
        updated_at: now,
    };

    const compatiblePayload: Record<string, any> = {
        status: nextStatus,
        paid_at: nextStatus === "paid" ? now : existing.paid_at ?? null,
        processed_date: now,
        processed_by: input.cashierId ?? existing.processed_by ?? null,
        method,
        amount_paid_kobo: newPaidKobo,
        amount: editedAmount,
    };

    const minimalPayload: Record<string, any> = {
        status: nextStatus,
        paid_at: nextStatus === "paid" ? now : existing.paid_at ?? null,
        method,
    };

    try {
        const updated = normalizePayment(
            await tryUpdatePayment(supabase, input.id, String((existing as any).raw_status ?? existing.status), [
                fullPayload,
                compatiblePayload,
                minimalPayload,
            ])
        );

        await dischargeIfBillingCleared(supabase, updated);
        await logAction("PAYMENT_CONFIRMED", "payments", input.id, {
            amount_paid_kobo: updated.amount_paid_kobo,
            method: updated.method ?? updated.payment_method,
            confirmed_by: actor.userId,
        });
        return updated;
    } catch (error) {
        console.error("[payment] confirm:", error);
        throw asActionError(error, "Failed to settle payment.");
    }
}

// ─── Record a standalone deposit (advance payment) ────────────────────────────

export interface RecordDepositInput {
    patient_id: string;
    amount: number;
    method?: PaymentMethod | string;
    cashierId?: string;
    payer?: PayerType | string;
    payerReference?: string;
    payerCode?: string;
    notes?: string;
    /** Apply the new credit to the patient's outstanding bills immediately (default true). */
    applyToOutstanding?: boolean;
}

export async function recordDeposit(input: RecordDepositInput): Promise<Payment> {
    const actor = await requireStaff([UserRole.FrontDesk]);
    input.cashierId = actor.userId;

    if (!input.patient_id) throw new Error("patient_id is required to record a deposit.");
    const amountKobo = Math.round((input.amount ?? 0) * 100);
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
        throw new Error("Deposit amount must be greater than zero.");
    }

    const supabase = await createClient();

    let payer = normalizePayer(input.payer);
    let payerReference = input.payerReference ?? null;
    if (!payer) {
        const resolved = await getPatientPayer(input.patient_id);
        payer = resolved.type;
        payerReference = payerReference ?? (resolved.reference || null);
    }
    const method = payer === "hmo" || payer === "company"
        ? payer
        : normalizeMethod(input.method) ?? "cash";

    const now = new Date().toISOString();
    const row = await tryInsertPayment(supabase, [
        {
            patient_id: input.patient_id,
            amount: amountKobo / 100,
            amount_kobo: amountKobo,
            amount_paid_kobo: amountKobo,
            description: "Advance deposit (credit on account)",
            category: "deposit",
            payment_type: "deposit",
            status: "paid",
            method,
            payment_method: methodLabel(method),
            payer,
            payer_reference: payerReference,
            payer_code: input.payerCode ?? null,
            processed_by: input.cashierId ?? null,
            processed_date: now,
            paid_at: now,
            invoice_no: `DEP-${Date.now().toString(36).toUpperCase()}`,
            notes: input.notes ?? null,
        },
        {
            patient_id: input.patient_id,
            amount: amountKobo / 100,
            amount_kobo: amountKobo,
            amount_paid_kobo: amountKobo,
            description: "Advance deposit (credit on account)",
            category: "deposit",
            status: "paid",
            method,
            processed_by: input.cashierId ?? null,
            processed_date: now,
            paid_at: now,
        },
    ]);

    if (input.applyToOutstanding !== false) {
        await applyDepositCreditInternal(supabase, input.patient_id);
    }

    await dischargeIfBillingCleared(supabase, normalizePayment(row));
    return normalizePayment(row);
}

// ─── Settle ALL accumulated bills for one patient ─────────────────────────────

export interface SettleAllPatientBillsInput {
    patientId: string;
    method?: PaymentMethod | string;
    cashierId?: string;
    /** full (default) or partial (requires amountPaid). */
    paymentType?: "full" | "partial";
    amountPaid?: number;
    discountPercent?: number;
    discountAmount?: number;
    payer?: PayerType | string;
    payerReference?: string;
    payerCode?: string;
    useDepositCredit?: boolean;
}

export interface SettleAllResult {
    patientId: string;
    billsSettled: number;
    billsPartiallyPaid: number;
    totalOutstandingKobo: number;
    discountKobo: number;
    creditUsedKobo: number;
    collectedKobo: number;
    remainingKobo: number;
}

export async function settleAllPatientBills(input: SettleAllPatientBillsInput): Promise<SettleAllResult> {
    const actor = await requireStaff([UserRole.FrontDesk]);
    if (typeof (input as any).cashierId === "string") (input as any).cashierId = actor.userId;

    if (!input.patientId) throw new Error("patientId is required.");

    try {
    const supabase = await createClient();
    const { data: rows, error } = await supabase
        .from("payments")
        .select("*")
        .eq("patient_id", input.patientId)
        .order("created_at", { ascending: true });

    if (error) throw asActionError(error, "Failed to load patient bills.");

    const bills = (rows ?? []).filter(isOpenBill);
    if (bills.length === 0) {
        return {
            patientId: input.patientId,
            billsSettled: 0,
            billsPartiallyPaid: 0,
            totalOutstandingKobo: 0,
            discountKobo: 0,
            creditUsedKobo: 0,
            collectedKobo: 0,
            remainingKobo: 0,
        };
    }

    const now = new Date().toISOString();
    const totalOutstandingKobo = bills.reduce((s, b) => s + outstandingKobo(b), 0);

    // ── Payer auto-identification ──
    let payer = normalizePayer(input.payer);
    let payerReference = input.payerReference ?? null;
    if (!payer) {
        const resolved = await getPatientPayer(input.patientId);
        payer = resolved.type;
        payerReference = payerReference ?? (resolved.reference || null);
    }
    const method = payer === "hmo" || payer === "company"
        ? payer
        : normalizeMethod(input.method) ?? "cash";

    // ── Discount across the accumulated bills ──
    // The discount is computed ONCE from the group's total outstanding bill —
    // never per bill — then split across the bills proportionally to each
    // bill's outstanding share (largest-remainder, exact to the kobo). The
    // front-desk preview mirrors this exact split (same helper), so what the
    // cashier sees is what the ledger records.
    const discount = computeDiscountKobo({
        totalKobo: totalOutstandingKobo,
        paidKobo: 0,
        discountPercent: input.discountPercent,
        discountAmount: input.discountAmount,
    });

    const perBillDiscount = splitDiscountProportionally(
        discount.discountKobo,
        bills.map((b) => outstandingKobo(b))
    );

    // ── Deposit credit first ──
    // Applying deposit credit mutates bill rows (and may fully settle some).
    // Re-read open bills afterwards so the status-guarded writes below target
    // the LIVE status — otherwise we try to update status="pending" on a row
    // that is already "paid"/"partial" and throw a hard server-action error
    // that Next.js surfaces as the generic "Server Components render" banner.
    let creditUsedKobo = 0;
    let liveBills = bills;
    let liveDiscounts = perBillDiscount;
    if (input.useDepositCredit) {
        const applied = await applyDepositCreditInternal(supabase, input.patientId);
        creditUsedKobo = applied.usedKobo;

        if (creditUsedKobo > 0) {
            const { data: refreshed, error: refreshError } = await supabase
                .from("payments")
                .select("*")
                .eq("patient_id", input.patientId)
                .order("created_at", { ascending: true });
            if (refreshError) throw asActionError(refreshError);

            // Keep only bills we originally intended to settle, in the same order,
            // carrying forward each bill's discount share by original id.
            const discountById = new Map(bills.map((b: any, i: number) => [b.id, perBillDiscount[i]]));
            const originalIds = new Set(bills.map((b: any) => b.id));
            liveBills = (refreshed ?? []).filter((b: any) => originalIds.has(b.id) && isOpenBill(b));
            // Also include any of the original bills that are no longer "open"
            // (fully settled by credit) so we can count them as settled without
            // attempting another write.
            const openIds = new Set(liveBills.map((b: any) => b.id));
            const settledByCredit = bills.filter((b: any) => !openIds.has(b.id));
            liveBills = [...liveBills, ...settledByCredit.map((b: any) => {
                // Mark as already paid so the loop below just counts them.
                const live = (refreshed ?? []).find((r: any) => r.id === b.id) ?? b;
                return live;
            })];
            liveDiscounts = liveBills.map((b: any) => discountById.get(b.id) ?? 0);
        }
    }

    // Recompute each bill's outstanding after credit + discount.
    const billPlans = liveBills.map((b, i) => {
        const totalKobo = Math.max(paidToKobo(b), amountToKobo(b) - liveDiscounts[i]);
        return { bill: b, discountKobo: liveDiscounts[i], totalKobo, outstanding: Math.max(0, totalKobo - paidToKobo(b)) };
    });

    const afterCreditOutstanding = billPlans.reduce((s, p) => s + p.outstanding, 0);

    // ── Cash / card / transfer to collect ──
    const paymentType = input.paymentType ?? "full";
    let collectKobo = afterCreditOutstanding;
    if (paymentType === "partial") {
        collectKobo = Math.min(afterCreditOutstanding, Math.max(0, Math.round((input.amountPaid ?? 0) * 100)));
    }
    let incomingPool = collectKobo;
    let collectedKobo = 0;
    let settled = 0;
    let partiallyPaid = 0;

    for (const plan of billPlans) {
        // Bills already fully covered by deposit credit, earlier payments — or
        // with nothing left to collect (₦0 bills waiting to be closed).
        if (paidToKobo(plan.bill) >= plan.totalKobo) {
            // Zero-amount open bills still need their status closed in the DB,
            // otherwise they linger as "pending" forever.
            if (isOpenBill(plan.bill)) {
                await updateRowPaidKobo(supabase, plan.bill.id, String((plan.bill as any).raw_status ?? plan.bill.status), {
                    status: "paid" as PaymentStatus,
                    amount_paid_kobo: paidToKobo(plan.bill),
                    paid_at: now,
                    processed_date: now,
                    processed_by: input.cashierId ?? null,
                    method,
                    payment_method: methodLabel(method),
                    payment_type: "full",
                    payer,
                    payer_reference: payerReference,
                    payer_code: input.payerCode ?? null,
                    updated_at: now,
                });
            }
            settled++;
            continue;
        }
        if (incomingPool <= 0) {
            // Collection ran out — this bill stays outstanding, untouched.
            partiallyPaid++;
            continue;
        }
        const payNow = Math.min(plan.outstanding, incomingPool);
        incomingPool -= payNow;

        const newPaid = Math.min(plan.totalKobo, paidToKobo(plan.bill) + payNow);
        const nextStatus: PaymentStatus = newPaid >= plan.totalKobo ? "paid" : "partial";
        if (nextStatus === "paid") settled++; else partiallyPaid++;

        const isThisBillFullyCoveredNow = payNow >= plan.outstanding;
        // Each bill's ledger row records ITS OWN share of the group discount —
        // never the group totals — so per-bill history stays truthful: the
        // shares across the group sum to exactly the group discount.
        const billOutstandingBeforeDiscount =
            plan.outstanding + plan.discountKobo;
        const billEffectivePercent =
            plan.discountKobo > 0 && billOutstandingBeforeDiscount > 0
                ? Math.round((plan.discountKobo / billOutstandingBeforeDiscount) * 10000) / 100
                : null;

        await updateRowPaidKobo(supabase, plan.bill.id, String((plan.bill as any).raw_status ?? plan.bill.status), {
            status: nextStatus,
            amount_paid_kobo: newPaid,
            paid_at: nextStatus === "paid" ? now : plan.bill.paid_at ?? null,
            processed_date: now,
            processed_by: input.cashierId ?? null,
            method,
            payment_method: methodLabel(method),
            amount: plan.totalKobo / 100,
            amount_kobo: plan.totalKobo,
            payment_type: isThisBillFullyCoveredNow ? "full" : "partial",
            payer,
            payer_reference: payerReference,
            payer_code: input.payerCode ?? null,
            discount_kobo: plan.discountKobo,
            discount_percent: billEffectivePercent,
            discount_amount_kobo: plan.discountKobo || null,
            updated_at: now,
        });

        collectedKobo += payNow;
    }

    const remainingKobo = Math.max(0, afterCreditOutstanding - collectKobo);
    const summary: SettleAllResult = {
        patientId: input.patientId,
        billsSettled: settled,
        billsPartiallyPaid: partiallyPaid,
        totalOutstandingKobo,
        discountKobo: discount.discountKobo,
        creditUsedKobo,
        collectedKobo,
        remainingKobo,
    };

    try {
        await dischargeIfBillingCleared(supabase, { patient_id: input.patientId } as any);
    } catch (dischargeErr) {
        // Settlement already succeeded — don't fail the cashier for a discharge side-effect.
        console.warn("[payment] settleAllPatientBills: discharge side-effect failed:", dischargeErr);
    }
    return summary;
    } catch (error) {
        console.error("[payment] settleAllPatientBills:", error);
        throw asActionError(error, "Failed to settle bills.");
    }
}

// ─── Settle ALL pending bills in the checkout queue ───────────────────────────

export interface SettleQueueBillsInput {
    /** Default method used for private-payer bills (HMO/Company resolve automatically). */
    method?: PaymentMethod | string;
    cashierId?: string;
}

export interface SettleQueueResult {
    settled: number;
    patientsCleared: number;
    byPayer: { hmo: number; company: number; private: number };
}

export async function settleAllPendingBills(input: SettleQueueBillsInput): Promise<SettleQueueResult> {
    const actor = await requireStaff([UserRole.FrontDesk]);
    if (typeof (input as any).cashierId === "string") (input as any).cashierId = actor.userId;

    try {
    const supabase = await createClient();
    const { data: rows, error } = await supabase
        .from("payments")
        .select("*")
        .order("created_at", { ascending: true });

    if (error) throw asActionError(error, "Failed to load pending bills.");

    const bills = (rows ?? []).filter(isOpenBill);
    if (bills.length === 0) {
        return { settled: 0, patientsCleared: 0, byPayer: { hmo: 0, company: 0, private: 0 } };
    }

    const patientIds = [...new Set(bills.map((b: any) => b.patient_id).filter(Boolean))];
    const { data: patients } = await supabase
        .from("patients")
        .select("id, hmo, hmo_name, policy_number, company, company_name, private_client")
        .in("id", patientIds);
    const patientMap = new Map((patients ?? []).map((p: any) => [p.id, p]));

    const defaultMethod = normalizeMethod(input.method) ?? "cash";
    const now = new Date().toISOString();
    const byPayer = { hmo: 0, company: 0, private: 0 };

    for (const bill of bills) {
        const resolved = resolvePayerFromPatient(patientMap.get(bill.patient_id));
        const method = resolved.type === "private" ? defaultMethod : resolved.type;
        byPayer[resolved.type as keyof typeof byPayer] = (byPayer[resolved.type as keyof typeof byPayer] ?? 0) + 1;

        const totalKobo = amountToKobo(bill);
        await updateRowPaidKobo(supabase, bill.id, String((bill as any).raw_status ?? bill.status), {
            status: "paid",
            amount_paid_kobo: totalKobo,
            paid_at: now,
            processed_date: now,
            processed_by: input.cashierId ?? null,
            method,
            payment_method: methodLabel(method),
            payment_type: "full",
            payer: resolved.type,
            payer_reference: resolved.reference || null,
            updated_at: now,
        });
    }

    let patientsCleared = 0;
    for (const patientId of patientIds) {
        const { data: remaining, error: remainingError } = await supabase
            .from("payments")
            .select("*")
            .eq("patient_id", patientId);
        if (remainingError || (remaining ?? []).some(isOpenBill)) continue;

        // Only auto-close an encounter that is already in the Front Desk
        // closeout queue, and never while lab, scan, pharmacy, nursing, referral,
        // surgical, or other tracked work remains open.
        const { data: patient } = await supabase
            .from("patients")
            .select("status")
            .eq("id", patientId)
            .maybeSingle();
        if (!patient || !["awaiting-front-desk", "awaiting-payment"].includes(String(patient.status ?? ""))) continue;

        let verifiedWork: FrontDeskWorkCounts;
        try {
            verifiedWork = await pendingClinicalWorkForPatient(supabase, patientId);
            if (verifiedWork.total > 0) continue;
        } catch (workError) {
            console.error("[payment] settlement discharge guard:", workError);
            continue;
        }

        const { data: discharged } = await supabase
            .from("patients")
            .update({ status: "discharged", updated_at: now })
            .eq("id", patientId)
            .eq("status", patient.status)
            .select("id")
            .maybeSingle();
        if (discharged) {
            patientsCleared++;
            await logAction("FRONT_DESK_ENCOUNTER_CLOSED", "patients", patientId, {
                from: patient.status,
                to: "discharged",
                payment_disposition: "settled_or_confirmed",
                pending_clinical_work: verifiedWork,
            });
        }
    }

    return { settled: bills.length, patientsCleared, byPayer };
    } catch (error) {
        console.error("[payment] settleAllPendingBills:", error);
        throw asActionError(error, "Failed to settle the checkout queue.");
    }
}

// ─── Discharge when billing is fully cleared ──────────────────────────────────

async function dischargeIfBillingCleared(
    supabase: Sb,
    payment: Payment | { patient_id?: string }
) {
    if (!payment.patient_id || isDepositRow(payment)) return;

    const { data: patient, error: patientError } = await supabase
        .from("patients")
        .select("status")
        .eq("id", payment.patient_id)
        .maybeSingle();
    if (patientError || !patient) return;

    if (!["awaiting-front-desk", "awaiting-payment"].includes(String(patient.status ?? ""))) return;

    const { data: rows, error } = await supabase
        .from("payments")
        .select("*")
        .eq("patient_id", payment.patient_id);

    if (error) {
        console.error("[payment] open-bill check:", error);
        return;
    }
    if ((rows ?? []).some(isOpenBill)) return;

    let verifiedWork: FrontDeskWorkCounts;
    try {
        verifiedWork = await pendingClinicalWorkForPatient(supabase, payment.patient_id);
        if (verifiedWork.total > 0) return;
    } catch (workError) {
        console.error("[payment] clinical-work discharge guard:", workError);
        return;
    }

    const { data: discharged, error: dischargeError } = await supabase
        .from("patients")
        .update({ status: "discharged", updated_at: new Date().toISOString() })
        .eq("id", payment.patient_id)
        .eq("status", patient.status)
        .select("id")
        .maybeSingle();
    if (dischargeError) {
        console.error("[payment] encounter auto-close:", dischargeError);
        return;
    }
    if (discharged) {
        await logAction("FRONT_DESK_ENCOUNTER_CLOSED", "patients", payment.patient_id, {
            from: patient.status,
            to: "discharged",
            payment_disposition: "settled_or_confirmed",
            pending_clinical_work: verifiedWork,
        });
    }
}

// ─── Listing ──────────────────────────────────────────────────────────────────

export async function listPaymentsByPatient(patientId: string): Promise<Payment[]> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("payments")
        .select("*")
        .eq("patient_id", patientId)
        .order("created_at", { ascending: false });

    if (error) {
        console.error("[payment] listByPatient:", error);
        return [];
    }

    const rows = (data ?? []).map(normalizePayment);

    // Attach staff display names so the timeline can show who processed
    // payments without exposing staff IDs.
    const staffIds = [...new Set(
        rows.map((p: any) => p.processed_by ?? p.processedBy).filter(Boolean)
    )];
    if (staffIds.length) {
        const { data: staff } = await supabase
            .from("staffs")
            .select("id, name, role")
            .in("id", staffIds);
        const staffMap = Object.fromEntries((staff ?? []).map((s: any) => [s.id, s]));
        rows.forEach((p: any) => {
            const member = staffMap[(p.processed_by ?? p.processedBy) ?? ""];
            p.processed_by_name = member?.name ?? null;
            p.processor_role = member?.role ?? null;
        });
    }

    return rows;
}

/**
 * The most recently touched payments (new bills, settlements, corrections),
 * newest first, with the patient's identity attached for display.
 *
 * Primary ordering is `updated_at` (the 2026-08-29 billing migration). On
 * databases that predate it the column may not exist — the query then falls
 * back to `created_at` so the "Recent Activity" tab degrades gracefully
 * instead of erroring (same convention as the rest of this service).
 */
export async function listRecentPayments(limit = 25): Promise<Payment[]> {
    await requireStaff();
    const supabase = await createClient();
    const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 100));

    const SELECT = `
        *,
        patients ( id, name, phone, hospital_number )
    `.trim();

    let { data, error } = await supabase
        .from("payments")
        .select(SELECT)
        .order("updated_at", { ascending: false, nullsFirst: false })
        .limit(safeLimit);

    if (error) {
        console.error("[payment] listRecent (updated_at):", error.message);
        const { data: fallbackData, error: fallbackError } = await supabase
            .from("payments")
            .select(SELECT)
            .order("created_at", { ascending: false })
            .limit(safeLimit);

        if (fallbackError) {
            console.error("[payment] listRecent (created_at):", fallbackError);
            return [];
        }
        data = fallbackData;
    }

    return (data ?? []).map((row: any) =>
        normalizePayment({ ...row, patients: row?.patients ?? null })
    );
}

export async function listPendingPayments(): Promise<Payment[]> {
    await requireStaff();
    const supabase = await createClient();
    const { data, error } = await supabase
        .from("payments")
        .select("*")
        .order("created_at", { ascending: false });

    if (error) {
        console.error("[payment] listPending:", error);
        return [];
    }

    const openBills = (data ?? []).filter(isOpenBill);
    if (!openBills.length) return [];

    const ids = [...new Set(openBills.map((payment: any) => payment.patient_id).filter(Boolean))];
    const { data: patients } = await supabase
        .from("patients")
        .select("id, name, phone, hospital_number, hmo, hmo_name, policy_number, company, company_name, private_client")
        .in("id", ids);

    const patientMap = Object.fromEntries((patients ?? []).map((patient: any) => [patient.id, patient]));

    return openBills.map((payment: any) =>
        normalizePayment({ ...payment, patients: patientMap[payment.patient_id] ?? null })
    );
}
