"use client";

import { Building2, ShoppingBag, Pill, AlertTriangle, CheckCircle2 } from "lucide-react";
import { EXTERNAL_MEDICATION_REASONS, medicationInventoryIssue, medicationLineTotal, type DoctorMedicationFulfillment, type MedicationInventoryItem } from "@/lib/utils/medication-fulfillment";

export function MedicationFulfillmentChoice({ value, onChange, disabled = false }: {
    value: DoctorMedicationFulfillment;
    onChange: (value: DoctorMedicationFulfillment) => void;
    disabled?: boolean;
}) {
    return (
        <div className="space-y-1.5">
            <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Where will the patient get this drug?</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" role="group" aria-label="Medication fulfillment">
                <button type="button" aria-pressed={value === "hospital"} disabled={disabled} onClick={() => onChange("hospital")}
                    className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-left transition-colors disabled:opacity-50 ${value === "hospital" ? "border-violet-400 bg-violet-50 text-violet-800" : "border-gray-200 bg-white text-gray-600 hover:border-violet-200"}`}>
                    <Building2 size={14} className="mt-0.5 shrink-0" />
                    <span><span className="block text-xs font-bold">Dispense here</span><span className="block text-[10px]">Hospital stock; bill only this drug if priced</span></span>
                </button>
                <button type="button" aria-pressed={value === "external"} disabled={disabled} onClick={() => onChange("external")}
                    className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-left transition-colors disabled:opacity-50 ${value === "external" ? "border-emerald-400 bg-emerald-50 text-emerald-800" : "border-gray-200 bg-white text-gray-600 hover:border-emerald-200"}`}>
                    <ShoppingBag size={14} className="mt-0.5 shrink-0" />
                    <span><span className="block text-xs font-bold">Prescribe for outside purchase</span><span className="block text-[10px]">No hospital bill or pharmacy queue</span></span>
                </button>
                <button type="button" aria-pressed={value === "pharmacy"} disabled={disabled} onClick={() => onChange("pharmacy")}
                    className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-left transition-colors disabled:opacity-50 ${value === "pharmacy" ? "border-pink-400 bg-pink-50 text-pink-800" : "border-gray-200 bg-white text-gray-600 hover:border-pink-200"}`}>
                    <Pill size={14} className="mt-0.5 shrink-0" />
                    <span><span className="block text-xs font-bold">Send to Pharmacist</span><span className="block text-[10px]">Hospital Pharmacy queues and dispenses it</span></span>
                </button>
            </div>
        </div>
    );
}

export function ExternalMedicationReason({ value, onChange, disabled = false }: { value?: string; onChange: (value: string) => void; disabled?: boolean }) {
    return (
        <label className="block space-y-1.5">
            <span className="text-[10px] font-black uppercase tracking-widest text-gray-400">Reason for outside purchase (optional)</span>
            <select value={value ?? ""} onChange={(e) => onChange(e.target.value)} disabled={disabled}
                className="w-full h-9 px-3 rounded-xl border border-gray-200 bg-white text-xs text-gray-700 focus:outline-none focus:ring-1 focus:ring-violet-300 disabled:opacity-50">
                <option value="">Select a reason…</option>
                {EXTERNAL_MEDICATION_REASONS.map((reason) => <option key={reason.value} value={reason.value}>{reason.label}</option>)}
            </select>
        </label>
    );
}

export function MedicationInventoryHint({ item, quantity = 1 }: { item?: MedicationInventoryItem | null; quantity?: number }) {
    if (!item) return null;
    const issue = medicationInventoryIssue(item, quantity);
    return (
        <div className={`flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[10px] ${issue ? "bg-amber-50 text-amber-800" : "bg-violet-50 text-violet-700"}`}>
            {issue ? <AlertTriangle size={12} className="mt-0.5 shrink-0" /> : <CheckCircle2 size={12} className="mt-0.5 shrink-0" />}
            <span>{issue ?? `${item.quantity} ${item.unit ?? "units"} in stock · ₦${Number(item.price ?? 0).toLocaleString("en-NG")} per ${item.unit ?? "unit"} · line total ₦${medicationLineTotal(item, quantity).toLocaleString("en-NG", { minimumFractionDigits: 2 })}`}</span>
        </div>
    );
}
