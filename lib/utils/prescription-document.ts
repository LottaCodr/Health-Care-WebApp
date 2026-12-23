import { jsPDF } from "jspdf";
import { siteConfig } from "@/lib/config";
import { externalMedicationReasonLabel, isExternalMedication } from "./medication-fulfillment";

interface PrintablePrescription {
    id?: string;
    drug_name?: string;
    medication?: string;
    drugName?: string;
    dosage?: string;
    frequency?: string;
    route?: string;
    duration?: string;
    quantity?: number | null;
    notes?: string;
    note?: string;
    fulfillment?: unknown;
    dispensed?: boolean;
    status?: string;
    external_reason?: string;
    prescriber_name?: string;
    created_at?: string;
    date?: string;
}

interface PrescriptionPatient { name?: string; hospital_number?: string; birth_date?: string; }

function text(value: unknown): string { return String(value ?? "").trim(); }

export function createMedicationPrescriptionPdf(rx: PrintablePrescription, patient?: PrescriptionPatient) {
    const doc = new jsPDF();
    let y = 20;
    const line = (value: string, size = 11, bold = false) => {
        doc.setFont("helvetica", bold ? "bold" : "normal");
        doc.setFontSize(size);
        const lines = doc.splitTextToSize(value, 170) as string[];
        for (const part of lines) {
            if (y > 270) { doc.addPage(); y = 20; }
            doc.text(part, 20, y);
            y += size * 0.48 + 2;
        }
    };
    line(siteConfig.name, 18, true);
    line("Medication prescription", 13, true);
    y += 4;
    const date = text(rx.date || rx.created_at);
    line(`Date: ${date ? new Date(date).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }) : "Not recorded"}`);
    line(`Patient: ${text(patient?.name) || "Not recorded"}`);
    if (patient?.hospital_number) line(`Hospital number: ${patient.hospital_number}`);
    if (patient?.birth_date) line(`Date of birth: ${new Date(patient.birth_date).toLocaleDateString("en-GB")}`);
    line(`Prescriber: ${text(rx.prescriber_name) || "Doctor (name not recorded)"}`);
    y += 5;
    line(text(rx.medication || rx.drug_name || rx.drugName) || "Medication not recorded", 14, true);
    const dosage = text(rx.dosage);
    const frequency = text(rx.frequency);
    line(`Dosage / frequency: ${dosage || "Not recorded"}${frequency && !dosage.toLowerCase().includes(frequency.toLowerCase()) ? ` - ${frequency}` : ""}`);
    if (rx.route) line(`Route: ${rx.route}`);
    if (rx.duration) line(`Duration: ${rx.duration}`);
    if (rx.quantity) line(`Quantity: ${rx.quantity}`);
    if (rx.notes || rx.note) line(`Instructions: ${text(rx.notes || rx.note)}`);
    y += 4;
    if (isExternalMedication(rx)) {
        line("FOR OUTSIDE PURCHASE", 12, true);
        line("Not dispensed or billed by the hospital. The patient may buy this medicine from an appropriate external pharmacy.");
        const reason = externalMedicationReasonLabel(rx.external_reason);
        if (reason) line(`Reason: ${reason}`);
    } else if (rx.dispensed) {
        line("Dispensed by the hospital.", 11, true);
    } else if (rx.fulfillment === "pharmacy") {
        line("Sent to hospital Pharmacy for dispensing; not yet dispensed.", 11, true);
    }
    y += 10;
    line("Prescriber signature (if required): ______________________________");
    line("This document records the prescription; it does not confirm an outside purchase.", 9);
    return doc;
}

export function downloadMedicationPrescription(rx: PrintablePrescription, patient?: PrescriptionPatient) {
    const doc = createMedicationPrescriptionPdf(rx, patient);
    doc.save(`prescription-${String(rx.id ?? "record").slice(0, 8)}.pdf`);
}

export function previewMedicationPrescription(rx: PrintablePrescription, patient?: PrescriptionPatient) {
    const doc = createMedicationPrescriptionPdf(rx, patient);
    const url = URL.createObjectURL(doc.output("blob"));
    window.open(url, "_blank", "noopener,noreferrer");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
