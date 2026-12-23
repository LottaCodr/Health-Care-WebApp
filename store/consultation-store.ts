import { create } from "zustand";
import { devtools } from "zustand/middleware";

export type RequestPriority = "routine" | "urgent" | "stat";
export type AdmissionType   = "ward" | "surgical" | "icu" | "maternity" | "";

export interface PrescriptionItem {
    id:        string;   // client-only key and stable medication request key
    drugName:  string;
    dosage:    string;
    frequency: string;
    duration:  string;
    notes:     string;
    route:     string;
    fulfillment: import("@/lib/utils/medication-fulfillment").DoctorMedicationFulfillment;
    inventoryItemId: string;
    quantity: string;
    externalReason: string;
}

interface ConsultationState {
    // ── Section A — History ──────────────────────────────────────────────────
    presentingComplaint:     string;
    symptomsAnalysis:        string;
    aetiology:               string;
    historyComplications:    string;
    historyTreatment:        string;
    // Paediatric
    antenatalHistory:        string;
    nutritionalHistory:      string;
    developmentalMilestones: string;
    immunisationHistory:     string;
    // General
    pastMedicalHistory:      string;
    drugHistory:             string;
    familySocialHistory:     string;
    // Obstetric
    imp:      string;
    // Pregnancy status gates the LMP → EGA/EDD auto-calculation:
    // "" (not answered) | "yes" | "no" | "unknown"
    pregnancyStatus: string;
    lmp:      string;
    ega:      string;
    eod:      string;
    gravidity:string;
    parity:   string;
    // ── Section B — General Exam ─────────────────────────────────────────────
    generalExam: string;
    // ── Section C — Systemic Exam ────────────────────────────────────────────
    respiratory:     string;
    cardiovascular:  string;
    gastrointestinal:string;
    // ── Section D — Summary ──────────────────────────────────────────────────
    summary: string;
    // ── Section E — Assessment ───────────────────────────────────────────────
    assessment: string;
    // ── Section F — Management ───────────────────────────────────────────────
    investigations:  string;
    prescriptions:   string;    // free-text treatment plan
    recommendations: string;
    // ── Routing ──────────────────────────────────────────────────────────────
    // Multiple destinations can be selected at once — e.g. send the patient to
    // the lab AND prescribe drugs in the same consultation. Each selected
    // department receives its requests; the patient's single status field
    // reflects the first stop (see REFERRAL_PRIORITY in consultation-form).
    referrals: string[];
    statusOverride: string;
    // Lab request
    labTestType: string[];
    labPriority: RequestPriority;
    /** Per-test clinician approval for a delayed result to follow after discharge. */
    labFollowUpAfterDischargeTests: string[];
    labNotes:    string;
    // Radiology request
    radTestType: string[];
    radPriority: RequestPriority;
    radNotes:    string;
    // ── Admission (front-desk routing) ───────────────────────────────────────
    admissionType:       AdmissionType;
    admissionUrgency:    "routine" | "urgent" | "emergency";
    admissionWard:       string;
    admissionIndication: string;
    admissionNotes:      string;
    // ── Structured prescriptions (doctor dispensing / outside / pharmacist) ───
    prescriptionItems: PrescriptionItem[];
    // ── UI ───────────────────────────────────────────────────────────────────
    loading: boolean;
}

interface ConsultationActions {
    setField:               <K extends keyof ConsultationState>(k: K, v: ConsultationState[K]) => void;
    resetForm:              () => void;
    addPrescriptionItem:    (fulfillment?: import("@/lib/utils/medication-fulfillment").MedicationFulfillment) => void;
    updatePrescriptionItem: (id: string, field: keyof PrescriptionItem, value: string) => void;
    removePrescriptionItem: (id: string) => void;
}

const initial: ConsultationState = {
    presentingComplaint: "", symptomsAnalysis: "", aetiology: "",
    historyComplications: "", historyTreatment: "",
    antenatalHistory: "", nutritionalHistory: "",
    developmentalMilestones: "", immunisationHistory: "",
    pastMedicalHistory: "", drugHistory: "", familySocialHistory: "",
    imp: "", pregnancyStatus: "", lmp: "", ega: "", eod: "", gravidity: "", parity: "",
    generalExam: "",
    respiratory: "", cardiovascular: "", gastrointestinal: "",
    summary: "",
    assessment: "",
    investigations: "", prescriptions: "", recommendations: "",
    referrals: [], statusOverride: "",
    labTestType: [], labPriority: "routine", labFollowUpAfterDischargeTests: [], labNotes: "",
    radTestType: [], radPriority: "routine", radNotes: "",
    admissionType:       "",
    admissionUrgency:    "routine",
    admissionWard:       "",
    admissionIndication: "",
    admissionNotes:      "",
    prescriptionItems:   [],
    loading:             false,
};

function newRxItem(fulfillment: import("@/lib/utils/medication-fulfillment").MedicationFulfillment = "external"): PrescriptionItem {
    return { id: crypto.randomUUID(), drugName: "", dosage: "", frequency: "BD", duration: "", notes: "", route: "", fulfillment, inventoryItemId: "", quantity: "", externalReason: "" };
}

export type ConsultationStore = ConsultationState & ConsultationActions;
export const useConsultationStore = create<ConsultationStore>()(
    devtools(
        (set) => ({
            ...initial,

            setField: (k, v) => set({ [k]: v } as any),

            resetForm: () => set({ ...initial }),

            addPrescriptionItem: (fulfillment = "external") =>
                set(s => ({ prescriptionItems: [...s.prescriptionItems, newRxItem(fulfillment)] })),

            updatePrescriptionItem: (id, field, value) =>
                set(s => ({
                    prescriptionItems: s.prescriptionItems.map(item =>
                        item.id === id ? { ...item, [field]: value } : item
                    ),
                })),

            removePrescriptionItem: (id) =>
                set(s => ({
                    prescriptionItems: s.prescriptionItems.filter(item => item.id !== id),
                })),
        }),
        { name: "consultation-store" }
    )
);