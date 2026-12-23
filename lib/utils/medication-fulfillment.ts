export type MedicationFulfillment = "hospital" | "external" | "pharmacy";
/** A doctor can explicitly hand a line to Pharmacy as well as handle it themselves. */
export type DoctorMedicationFulfillment = MedicationFulfillment;

export const EXTERNAL_MEDICATION_REASONS = [
    { value: "out_of_stock", label: "Not in stock / insufficient stock" },
    { value: "not_dispensed_here", label: "Not dispensed by this hospital / requires pharmacy" },
    { value: "patient_preference", label: "Patient preference" },
    { value: "other", label: "Other" },
] as const;

export type ExternalMedicationReason = typeof EXTERNAL_MEDICATION_REASONS[number]["value"];

export interface MedicationOrderInput {
    drugName: string;
    dosage: string;
    fulfillment: DoctorMedicationFulfillment;
    duration?: string;
    frequency?: string;
    route?: string;
    notes?: string;
    inventoryItemId?: string;
    quantity?: number;
    externalReason?: ExternalMedicationReason | string;
    requestKey?: string;
}

export interface SaveMedicationOrdersInput {
    patientId: string;
    consultationId?: string;
    operationId?: string;
    items: MedicationOrderInput[];
}

export interface MedicationInventoryItem {
    id: string;
    drug_name: string;
    generic_name?: string | null;
    quantity?: number | null;
    price?: number | null;
    unit?: string | null;
    strength?: string | null;
    dosage_form?: string | null;
    expiry_date?: string | null;
    is_active?: boolean | null;
}

const trim = (value: unknown): string => typeof value === "string" ? value.trim() : "";

export function isMedicationFulfillment(value: unknown): value is MedicationFulfillment {
    return value === "hospital" || value === "external" || value === "pharmacy";
}

export function isExternalMedication(row: { fulfillment?: unknown; status?: unknown }): boolean {
    if (row.fulfillment === "external") return true;
    if (isMedicationFulfillment(row.fulfillment)) return false;
    const status = String(row.status ?? "").trim().toLowerCase();
    return status === "external" || status === "prescribed externally" || status === "external prescription";
}

export function isPharmacyWork(row: { fulfillment?: unknown; dispensed?: unknown; status?: unknown }): boolean {
    if (row.dispensed === true || isExternalMedication(row) || row.fulfillment === "hospital") return false;
    const status = String(row.status ?? "").trim().toLowerCase();
    return !["completed", "complete", "dispensed", "cancelled", "canceled", "void", "closed", "rejected", "stopped", "discontinued"].includes(status);
}

export function medicationInventoryIssue(item?: MedicationInventoryItem | null, quantity = 1): string | null {
    if (!item) return "Select a stocked inventory drug to dispense here, or prescribe it externally.";
    if (item.is_active === false) return "This inventory drug is inactive. Prescribe it externally or select another drug.";
    if (item.expiry_date && isExpiredInventoryDate(item.expiry_date)) return "This inventory drug has expired. Prescribe it externally; do not dispense it here.";
    if (!Number.isFinite(Number(item.quantity)) || Number(item.quantity) <= 0) return "This drug is out of stock. Prescribe it externally.";
    if (Number(item.quantity) < quantity) return `Only ${Number(item.quantity)} ${item.unit ?? "units"} are in stock. Reduce the quantity or prescribe externally.`;
    if (item.price === null || item.price === undefined || !Number.isFinite(Number(item.price)) || Number(item.price) < 0) return "This inventory drug has no valid catalog price. Ask staff to price it or prescribe externally.";
    return null;
}

export function isExpiredInventoryDate(value: string, today = new Date()): boolean {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (!match) return false;
    const date = new Date(`${match[1]}-${match[2]}-${match[3]}T23:59:59.999+01:00`);
    return Number.isFinite(date.getTime()) && date.getTime() < today.getTime();
}

export function medicationLineTotal(item?: MedicationInventoryItem | null, quantity = 1): number {
    if (!item || item.price === null || item.price === undefined || !Number.isFinite(Number(item.price))) return 0;
    return Math.max(0, Math.round(Number(item.price) * quantity * 100) / 100);
}

export function medicationDraftHasContent(item: { drugName?: string; dosage?: string; duration?: string; notes?: string; frequency?: string; route?: string; inventoryItemId?: string; quantity?: number | string; externalReason?: string }): boolean {
    return !!(trim(item.drugName) || trim(item.dosage) || trim(item.duration) || trim(item.notes) || trim(item.route) || trim(item.inventoryItemId) || trim(item.externalReason));
}

export function medicationOrderErrors(item: MedicationOrderInput, inventory?: MedicationInventoryItem | null): string[] {
    const errors: string[] = [];
    if (!item || typeof item !== "object") return ["Invalid medication order."];
    if (!trim(item.drugName)) errors.push("Enter a drug name.");
    if (!trim(item.dosage)) errors.push(`Enter the dosage${trim(item.drugName) ? ` for ${trim(item.drugName)}` : ""}.`);
    if (!isMedicationFulfillment(item.fulfillment)) errors.push("Choose hospital dispensing, outside purchase, or the pharmacist.");
    if (item.fulfillment === "hospital") {
        if (!Number.isInteger(item.quantity) || (item.quantity ?? 0) < 1) errors.push("Enter a whole quantity of at least 1 for hospital dispensing.");
        if (!trim(item.inventoryItemId)) errors.push("Select a stocked inventory drug to dispense here, or prescribe it externally.");
        if (inventory && Number.isInteger(item.quantity) && (item.quantity ?? 0) > 0) {
            const issue = medicationInventoryIssue(inventory, item.quantity);
            if (issue) errors.push(issue);
        }
    } else if (item.quantity !== undefined && (!Number.isInteger(item.quantity) || item.quantity < 1)) {
        errors.push(item.fulfillment === "external" ? "The quantity to buy must be a whole number of at least 1, or left blank." : "The pharmacy quantity must be a whole number of at least 1, or left blank.");
    }
    if (item.externalReason && !EXTERNAL_MEDICATION_REASONS.some((reason) => reason.value === item.externalReason)) errors.push("Select a valid external prescription reason.");
    return errors;
}

export function normalizeMedicationOrder(item: MedicationOrderInput): MedicationOrderInput {
    return {
        drugName: trim(item.drugName),
        dosage: trim(item.dosage),
        fulfillment: item.fulfillment,
        duration: trim(item.duration) || undefined,
        frequency: trim(item.frequency) || undefined,
        route: trim(item.route) || undefined,
        notes: trim(item.notes) || undefined,
        inventoryItemId: item.fulfillment !== "external" ? trim(item.inventoryItemId) || undefined : undefined,
        quantity: item.quantity,
        externalReason: item.fulfillment === "external" ? trim(item.externalReason) || undefined : undefined,
        requestKey: trim(item.requestKey) || undefined,
    };
}

export function getMedicationRouteStatus(current?: string | null): string {
    const status = String(current ?? "").trim().toLowerCase();
    if (!status || ["registered", "awaiting-consultation", "under-consultation", "underconsultation", "sent-to-pharmacy"].includes(status)) return "awaiting-front-desk";
    return status;
}

export function medicationRequestedFulfillment(row: { fulfillment?: unknown; requested_fulfillment?: unknown }): MedicationFulfillment | undefined {
    if (isMedicationFulfillment(row.requested_fulfillment)) return row.requested_fulfillment;
    return isMedicationFulfillment(row.fulfillment) ? row.fulfillment : undefined;
}

export function medicationFulfillmentLabel(row: { fulfillment?: unknown; dispensed?: unknown; status?: unknown }): string {
    if (isExternalMedication(row)) return "Prescribed externally";
    if (row.dispensed === true || String(row.status ?? "").toLowerCase() === "dispensed") return "Dispensed here";
    if (row.fulfillment === "hospital") return "Hospital dispensing";
    return "Pharmacy queue";
}

export function externalMedicationReasonLabel(value?: string | null): string | undefined {
    return EXTERNAL_MEDICATION_REASONS.find((reason) => reason.value === value)?.label;
}
