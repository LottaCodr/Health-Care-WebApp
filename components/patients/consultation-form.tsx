"use client";

import React, { useEffect, useState, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import { useConsultationStore, RequestPriority, PrescriptionItem, ConsultationStore } from "@/store/consultation-store";
import { useAuth } from "@/context/auth-provider";
import { PatientStatus } from "@/types/models";
import { Staff } from "@/actions/staff/types";
import { toast } from "sonner";
import { Textarea } from "@/components/ui/textarea";
import {
    useCreateConsultation, useUpdateConsultation, useUpdatePatientStatus,
    useCreateLabRequest, useCreateRadiologyRequest, useCreateNursingAction,
    useLabTestCatalog, useRadiologyScans, useSaveMedicationOrders, useDrugInventory,
} from "@/hooks/emr/use-emr";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";
import {
    AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
    AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { cn } from "@/lib/utils";
import { createAdmission } from "@/lib/services/admission.service";
import { findTemplate, isPyloriOrder } from "@/components/lab-tech/test-templates";
import { MedicationFulfillmentChoice, ExternalMedicationReason, MedicationInventoryHint } from "./medication-fulfillment-fields";
import { medicationDraftHasContent, medicationOrderErrors, type MedicationOrderInput } from "@/lib/utils/medication-fulfillment";
import {
    Stethoscope, ClipboardList, Pill, ArrowRight, Loader2, CheckCircle2, Check,
    ChevronRight, FlaskConical, UserCog, Baby, User, Heart, Brain,
    Activity, FileText, Zap, Radio, ChevronDown, AlertTriangle,
    Building2, Plus, Trash2, Search, X,
} from "lucide-react";

const AIClinicalAssistant = dynamic(
    () => import("@/components/ai/AIClinicalAssistant"),
    { loading: () => <div className="animate-pulse h-32 bg-gray-50 rounded-2xl" /> }
);

// ─── Types ────────────────────────────────────────────────────────────────────

interface Props {
    patientId: string;
    availableStaff: Staff[];
    onSuccess?: () => void;
    patientAge?: number;
    patientGender?: string;
    patientMedicalHistory?:string;
    patientAllergies?: string;
}

// ─── Constants ────────────────────────────────────────────────────────────────

// ─── Obstetric calculations (Naegele's rule) ─────────────────────────────────

function calcEDD(lmpDate: string): string {
    if (!lmpDate) return "";
    const lmp = new Date(lmpDate);
    if (isNaN(lmp.getTime())) return "";
    const edd = new Date(lmp.getTime() + 280 * 86_400_000); // LMP + 280 days
    return edd.toISOString().split("T")[0];
}

function calcEGA(lmpDate: string): string {
    if (!lmpDate) return "";
    const lmp = new Date(lmpDate);
    if (isNaN(lmp.getTime())) return "";
    const days = Math.floor((Date.now() - lmp.getTime()) / 86_400_000);
    if (days < 0) return "";
    const weeks = Math.floor(days / 7);
    const rem = days % 7;
    return rem === 0 ? `${weeks} weeks` : `${weeks} weeks + ${rem} day${rem > 1 ? "s" : ""}`;
}

const isPaed = (age?: number) => age !== undefined && age <= 12;
const isFemale = (gender?: string) => ["female", "f"].includes((gender ?? "").toLowerCase());

// Human-readable labels for the pregnancy status, used both in the UI and when
// serialising the obstetric history into the consultation's symptoms text.
const PREGNANCY_LABELS: Record<string, string> = {
    yes: "Pregnant",
    no: "Not pregnant",
    unknown: "Unknown",
};

const REFERRAL_OPTIONS = [
    {
        value: "nurse",
        label: "Nurse",
        desc: "Add a nursing task for Front Desk to coordinate",
        icon: UserCog,
        color: "text-teal-600", bg: "bg-teal-50", border: "border-teal-400",
    },
    {
        value: "lab-tech",
        label: "Lab Scientist",
        desc: "Request lab investigations",
        icon: FlaskConical,
        color: "text-indigo-600", bg: "bg-indigo-50", border: "border-indigo-400",
    },
    {
        value: "radiology",
        label: "Radiology",
        desc: "Request imaging",
        icon: Radio,
        color: "text-cyan-600", bg: "bg-cyan-50", border: "border-cyan-400",
    },
    {
        value: "medication",
        label: "Medications",
        desc: "Dispense here or prescribe for outside purchase",
        icon: Pill,
        color: "text-pink-600", bg: "bg-pink-50", border: "border-pink-400",
    },
    {
        value: "pharmacist",
        label: "Pharmacy",
        desc: "Send a prescription to the pharmacist",
        icon: Pill,
        color: "text-pink-600", bg: "bg-pink-50", border: "border-pink-400",
    },
    {
        value: "front-desk",
        label: "Front Desk",
        desc: "Create an admission / ward request",
        icon: Building2,
        color: "text-slate-700", bg: "bg-slate-100", border: "border-slate-400",
    },
] as const;

// Department requests are independent work items. For an outpatient visit,
// the patient-level handoff is always Front Desk; a true admission remains on
// the separate admitted/ward workflow.

const FREQUENCIES = ["OD", "BD", "TDS", "QDS", "PRN", "STAT", "nocte", "mane"];

function consultationMedicationOrder(item: PrescriptionItem): MedicationOrderInput {
    return {
        drugName: item.drugName,
        dosage: item.dosage,
        frequency: item.frequency,
        duration: item.duration || undefined,
        route: item.route || undefined,
        notes: item.notes || undefined,
        fulfillment: item.fulfillment,
        inventoryItemId: item.inventoryItemId || undefined,
        quantity: item.quantity.trim() ? Number(item.quantity) : item.fulfillment === "hospital" ? 1 : undefined,
        externalReason: item.externalReason || undefined,
    };
}

// ─── Shared UI ────────────────────────────────────────────────────────────────

const inputCls = "w-full h-10 px-3 rounded-xl border border-gray-200 bg-gray-50 text-sm text-gray-800 placeholder:text-gray-300 focus:outline-none focus:ring-2 focus:ring-red-400/20 focus:border-red-400 focus:bg-white transition-all";

// No field on this form is hard-required anymore — the doctor can skip
// anything that isn't applicable. Critical gaps are surfaced as a
// non-blocking confirmation prompt at submit time instead (see handleSubmit).
function FieldLabel({ children }: { children: React.ReactNode }) {
    return (
        <p className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">
            {children}
        </p>
    );
}

function Section({ id, icon: Icon, title, badge, color = "text-red-600", bg = "bg-red-50", defaultOpen = false, children }: {
    id: string; icon: React.ElementType; title: string; badge?: string;
    color?: string; bg?: string; defaultOpen?: boolean; children: React.ReactNode;
}) {
    const [open, setOpen] = useState(defaultOpen);
    return (
        <div id={id} className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
            <button type="button" onClick={() => setOpen(v => !v)}
                className="w-full flex items-center gap-3 px-5 py-4 hover:bg-gray-50/60 transition-colors text-left">
                <div className={`w-8 h-8 rounded-xl ${bg} flex items-center justify-center shrink-0`}>
                    <Icon size={15} className={color} />
                </div>
                <div className="flex-1">
                    <p className="text-sm font-bold text-gray-900">{title}</p>
                    {badge && <p className="text-[10px] text-gray-400 mt-0.5 font-bold uppercase tracking-widest">{badge}</p>}
                </div>
                {open ? <ChevronDown size={14} className="text-gray-400 shrink-0" /> : <ChevronRight size={14} className="text-gray-400 shrink-0" />}
            </button>
            {open && (
                <div className="px-5 pb-5 space-y-4 border-t border-gray-50 pt-4">{children}</div>
            )}
        </div>
    );
}

function MultiSelect({ options, selected, onChange, placeholder, searchPlaceholder }: {
    options: string[]; selected: string[]; onChange: (s: string[]) => void;
    placeholder?: string; searchPlaceholder?: string;
}) {
    const [open, setOpen] = useState(false);
    // The test catalog is long — without a search box doctors had to scroll
    // the whole list (and resorted to the Lab Results tab's searchable picker
    // to find tests). Filter it as they type instead.
    const [query, setQuery] = useState("");
    const toggle = (v: string) => onChange(selected.includes(v) ? selected.filter(i => i !== v) : [...selected, v]);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return options;
        return options.filter(opt => opt.toLowerCase().includes(q));
    }, [options, query]);

    const close = () => { setOpen(false); setQuery(""); };

    return (
        <div className="relative w-full">
            <button type="button" onClick={() => open ? close() : setOpen(true)}
                className="w-full h-10 px-3 flex justify-between items-center rounded-xl border border-gray-200 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-red-400/20 focus:border-red-400 transition-all">
                <span className={selected.length === 0 ? "text-gray-400" : "text-gray-900 truncate"}>
                    {selected.length === 0 ? placeholder : selected.join(", ")}
                </span>
                <span className="flex items-center gap-1.5 ml-2 shrink-0">
                    {selected.length > 0 && (
                        <span className="px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-600 text-[10px] font-bold">
                            {selected.length}
                        </span>
                    )}
                    <ChevronDown size={16} className="text-gray-400" />
                </span>
            </button>
            {open && (
                <div className="absolute z-30 mt-1 left-0 w-full bg-white border border-gray-200 rounded-xl shadow-xl overflow-hidden">
                    {/* Search box — pinned to the top of the dropdown */}
                    <div className="p-2 border-b border-gray-100 bg-white">
                        <div className="relative">
                            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                            <input
                                autoFocus
                                value={query}
                                onChange={e => setQuery(e.target.value)}
                                onKeyDown={e => {
                                    // The picker lives inside the consultation <form> — Enter
                                    // must filter/confirm, never submit the whole form.
                                    if (e.key === "Enter") e.preventDefault();
                                    if (e.key === "Escape") close();
                                }}
                                placeholder={searchPlaceholder ?? "Search…"}
                                className="w-full h-8 pl-8 pr-7 rounded-lg border border-gray-200 bg-gray-50 text-sm placeholder:text-gray-300 focus:outline-none focus:ring-1 focus:ring-indigo-300 focus:border-indigo-300"
                            />
                            {query && (
                                <button type="button" onClick={() => setQuery("")}
                                    className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                                    aria-label="Clear search">
                                    <X size={12} />
                                </button>
                            )}
                        </div>
                    </div>
                    <div className="max-h-60 overflow-y-auto">
                        <ul className="p-2 space-y-1">
                            {filtered.map(opt => (
                                <li key={opt} onClick={() => toggle(opt)}
                                    className={cn("flex items-center gap-2 px-2 py-1 rounded cursor-pointer hover:bg-gray-50", selected.includes(opt) ? "bg-gray-100 font-semibold" : "")}>
                                    <div className={cn(
                                        "w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors",
                                        selected.includes(opt)
                                            ? "bg-indigo-600 border-indigo-600"
                                            : "border-gray-300 bg-white"
                                    )}>
                                        {selected.includes(opt) && (
                                            <Check size={10} className="text-white" strokeWidth={3} />
                                        )}
                                    </div>
                                    <span className="text-sm">{opt}</span>
                                </li>
                            ))}
                            {filtered.length === 0 && (
                                <li className="px-2 py-3 text-center text-xs text-gray-400">
                                    No matching {options.length === 0 ? "options available" : "results"}
                                </li>
                            )}
                        </ul>
                    </div>
                </div>
            )}
        </div>
    );
}

// ─── Admission panel ──────────────────────────────────────────────────────────

function AdmissionPanel({ store }: { store: ConsultationStore }) {
    return (
        <div className="rounded-2xl border-2 border-slate-200 bg-slate-50/40 p-4 space-y-4">
            <div className="flex items-center gap-2">
                <Building2 size={13} className="text-slate-600" />
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-600">Admission Details</p>
            </div>

            {/* Admission type + urgency */}
            <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                    <FieldLabel>Admission Type</FieldLabel>
                    <Select value={store.admissionType} onValueChange={v => store.setField("admissionType", v as any)}>
                        <SelectTrigger className="h-10 text-sm bg-white border-gray-200 rounded-xl">
                            <SelectValue placeholder="Select type…" />
                        </SelectTrigger>
                        <SelectContent className="bg-white shadow-xl rounded-xl">
                            <SelectItem value="ward">🛏 Ward Admission</SelectItem>
                            <SelectItem value="surgical">🔪 Surgical Admission</SelectItem>
                            <SelectItem value="icu">🚨 ICU / High Dependency</SelectItem>
                            <SelectItem value="maternity">🤱 Maternity Ward</SelectItem>
                        </SelectContent>
                    </Select>
                </div>
                <div className="space-y-1.5">
                    <FieldLabel>Urgency</FieldLabel>
                    <Select value={store.admissionUrgency} onValueChange={v => store.setField("admissionUrgency", v as any)}>
                        <SelectTrigger className="h-10 text-sm bg-white border-gray-200 rounded-xl"><SelectValue /></SelectTrigger>
                        <SelectContent className="bg-white shadow-xl rounded-xl">
                            <SelectItem value="routine">Routine</SelectItem>
                            <SelectItem value="urgent">Urgent</SelectItem>
                            <SelectItem value="emergency">Emergency</SelectItem>
                        </SelectContent>
                    </Select>
                </div>
            </div>

            {/* Target ward */}
            <div className="space-y-1.5">
                <FieldLabel>Target Ward / Unit</FieldLabel>
                <input value={store.admissionWard} onChange={e => store.setField("admissionWard", e.target.value)}
                    placeholder="e.g. Maternity Ward B, Paediatric Ward, Surgical Ward…" className={inputCls} />
            </div>

            {/* Clinical indication */}
            <div className="space-y-1.5">
                <FieldLabel>Clinical Indication for Admission</FieldLabel>
                <Textarea rows={3} value={store.admissionIndication}
                    onChange={e => store.setField("admissionIndication", e.target.value)}
                    placeholder="Reason the patient requires admission — diagnosis, expected procedure, clinical status…"
                    className="text-sm border-gray-200 bg-white rounded-xl resize-none placeholder:text-gray-300 focus:border-slate-400" />
            </div>

            {/* Notes for ward staff */}
            <div className="space-y-1.5">
                <FieldLabel>Special Instructions for Ward / Front Desk</FieldLabel>
                <Textarea rows={2} value={store.admissionNotes}
                    onChange={e => store.setField("admissionNotes", e.target.value)}
                    placeholder="Allergies to note, isolation precautions, mobility restrictions, nil by mouth…"
                    className="text-sm border-gray-200 bg-white rounded-xl resize-none placeholder:text-gray-300 focus:border-slate-400" />
            </div>

            {/* Status preview */}
            <div className="flex items-center gap-2.5 px-4 py-3 rounded-xl bg-slate-100 border border-slate-200">
                <CheckCircle2 size={13} className="text-slate-600 shrink-0" />
                <p className="text-xs text-slate-700 font-medium">
                    Patient status will be set to <span className="font-bold">Admitted</span>.
                    Front desk will be notified to assign a bed.
                </p>
            </div>
        </div>
    );
}

// ─── Doctor prescription panel ────────────────────────────────────────────────

function DoctorPrescriptionPanel({ store, pharmacySelected }: { store: ConsultationStore; pharmacySelected: boolean }) {
    const { data: inventory = [] } = useDrugInventory();
    const [queries, setQueries] = useState<Record<string, string>>({});
    const [openId, setOpenId] = useState<string | null>(null);
    const addPrescription = () => store.addPrescriptionItem(pharmacySelected ? "pharmacy" : "external");

    function getFiltered(id: string) {
        const q = (queries[id] ?? "").toLowerCase();
        if (!q) return (inventory as any[]).slice(0, 6);
        return (inventory as any[]).filter((d: any) =>
            d.drug_name?.toLowerCase().includes(q) ||
            (d.generic_name ?? "").toLowerCase().includes(q)
        ).slice(0, 8);
    }

    return (
        <div className="rounded-2xl border-2 border-pink-200 bg-pink-50/30 p-4 space-y-3">
            <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                    <Pill size={13} className="text-pink-600" />
                    <p className="text-[10px] font-black uppercase tracking-widest text-pink-600">Prescriptions</p>
                </div>
                <button type="button" onClick={addPrescription}
                    className="flex items-center gap-1 text-xs text-pink-600 font-semibold hover:underline">
                    <Plus size={12} /> Add drug
                </button>
            </div>

            {store.prescriptionItems.length === 0 && (
                <button type="button" onClick={addPrescription}
                    className="w-full py-4 rounded-xl border-2 border-dashed border-pink-200 text-xs text-pink-400 font-semibold hover:border-pink-300 hover:bg-pink-50/50 transition-all flex items-center justify-center gap-2">
                    <Plus size={13} /> Add first prescription
                </button>
            )}

            {store.prescriptionItems.map((item, idx) => (
                <div key={item.id} className="bg-white rounded-xl border border-pink-100 p-3 space-y-2.5">
                    <div className="flex items-center justify-between">
                        <p className="text-[10px] font-black uppercase tracking-widest text-pink-500">
                            {item.drugName || `Drug ${idx + 1}`}
                        </p>
                        <button type="button" onClick={() => store.removePrescriptionItem(item.id)}
                            className="w-6 h-6 flex items-center justify-center rounded-lg hover:bg-red-50 text-gray-400 hover:text-red-500 transition-colors">
                            <Trash2 size={11} />
                        </button>
                    </div>

                    {/* Drug name with autocomplete */}
                    <div className="relative">
                        <div className="relative">
                            <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
                            <input
                                value={queries[item.id] ?? item.drugName}
                                onChange={e => {
                                    setQueries(q => ({ ...q, [item.id]: e.target.value }));
                                    store.updatePrescriptionItem(item.id, "drugName", e.target.value);
                                    store.updatePrescriptionItem(item.id, "inventoryItemId", "");
                                    setOpenId(item.id);
                                }}
                                onFocus={() => setOpenId(item.id)}
                                onKeyDown={e => {
                                    // Enter while searching must not submit the
                                    // consultation form — it's just typing aid.
                                    if (e.key === "Enter") e.preventDefault();
                                    if (e.key === "Escape") setOpenId(null);
                                }}
                                placeholder="Search drug name…"
                                className="w-full h-8 pl-8 pr-3 rounded-lg border border-gray-200 bg-gray-50 text-sm focus:outline-none focus:ring-1 focus:ring-pink-300 focus:border-pink-300"
                            />
                        </div>
                        {openId === item.id && getFiltered(item.id).length > 0 && (
                            <div className="absolute z-50 top-full left-0 right-0 mt-1 bg-white rounded-xl border border-gray-100 shadow-xl overflow-hidden max-h-48 overflow-y-auto">
                                {getFiltered(item.id).map((drug: any) => (
                                    <button key={drug.id} type="button"
                                        onClick={() => {
                                            store.updatePrescriptionItem(item.id, "drugName", drug.drug_name);
                                            store.updatePrescriptionItem(item.id, "inventoryItemId", drug.id);
                                            setQueries(q => ({ ...q, [item.id]: drug.drug_name }));
                                            setOpenId(null);
                                        }}
                                        className="w-full text-left flex items-center gap-2 px-3 py-2 hover:bg-pink-50 text-sm">
                                        <div className="w-6 h-6 rounded-lg bg-pink-50 flex items-center justify-center text-[10px] font-bold text-pink-600 shrink-0">
                                            {drug.drug_name[0]}
                                        </div>
                                        <div className="flex-1 min-w-0">
                                            <p className="font-medium text-gray-900 truncate">{drug.drug_name}</p>
                                            {(drug.generic_name || drug.strength || drug.dosage_form) && <p className="text-[10px] text-gray-400 truncate">{[drug.generic_name, drug.strength, drug.dosage_form].filter(Boolean).join(" · ")}</p>}
                                        </div>
                                        <span className="text-[10px] text-gray-400 shrink-0">{drug.quantity} left</span>
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>

                    <MedicationFulfillmentChoice value={item.fulfillment} onChange={(value) => {
                        store.updatePrescriptionItem(item.id, "fulfillment", value);
                        if (value === "hospital" && !item.quantity) store.updatePrescriptionItem(item.id, "quantity", "1");
                    }} />
                    {item.fulfillment === "external" && <ExternalMedicationReason value={item.externalReason} onChange={(value) => store.updatePrescriptionItem(item.id, "externalReason", value)} />}
                    {item.fulfillment === "hospital" && item.inventoryItemId && <MedicationInventoryHint item={inventory.find((drug) => drug.id === item.inventoryItemId)} quantity={Number(item.quantity) || 1} />}

                    {/* Dosage + Frequency + Duration */}
                    <div className="grid grid-cols-3 gap-2">
                        <div>
                            <p className="text-[9px] font-bold text-gray-400 uppercase tracking-wide mb-1">Dosage</p>
                            <input value={item.dosage}
                                onChange={e => store.updatePrescriptionItem(item.id, "dosage", e.target.value)}
                                placeholder="e.g. 500mg"
                                className="w-full h-8 px-2 rounded-lg border border-gray-200 bg-gray-50 text-xs focus:outline-none focus:ring-1 focus:ring-pink-300" />
                        </div>
                        <div>
                            <p className="text-[9px] font-bold text-gray-400 uppercase tracking-wide mb-1">Frequency</p>
                            <select value={item.frequency}
                                onChange={e => store.updatePrescriptionItem(item.id, "frequency", e.target.value)}
                                className="w-full h-8 px-2 rounded-lg border border-gray-200 bg-white text-xs focus:outline-none focus:ring-1 focus:ring-pink-300">
                                {FREQUENCIES.map(f => <option key={f}>{f}</option>)}
                            </select>
                        </div>
                        <div>
                            <p className="text-[9px] font-bold text-gray-400 uppercase tracking-wide mb-1">Duration</p>
                            <input value={item.duration}
                                onChange={e => store.updatePrescriptionItem(item.id, "duration", e.target.value)}
                                placeholder="e.g. 5 days"
                                className="w-full h-8 px-2 rounded-lg border border-gray-200 bg-gray-50 text-xs focus:outline-none focus:ring-1 focus:ring-pink-300" />
                        </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                        <div>
                            <p className="text-[9px] font-bold text-gray-400 uppercase tracking-wide mb-1">Route (optional)</p>
                            <input value={item.route} onChange={e => store.updatePrescriptionItem(item.id, "route", e.target.value)} placeholder="e.g. oral"
                                className="w-full h-8 px-2 rounded-lg border border-gray-200 bg-gray-50 text-xs focus:outline-none focus:ring-1 focus:ring-pink-300" />
                        </div>
                        <div>
                            <p className="text-[9px] font-bold text-gray-400 uppercase tracking-wide mb-1">Quantity {item.fulfillment === "external" ? "to buy (optional)" : item.fulfillment === "pharmacy" ? "for Pharmacy (optional)" : "to dispense"}</p>
                            <input type="number" min="1" step="1" value={item.quantity} onChange={e => store.updatePrescriptionItem(item.id, "quantity", e.target.value)} placeholder={item.fulfillment === "hospital" ? "1" : "Optional"}
                                className="w-full h-8 px-2 rounded-lg border border-gray-200 bg-gray-50 text-xs focus:outline-none focus:ring-1 focus:ring-pink-300" />
                        </div>
                    </div>

                    {/* Notes */}
                    <input value={item.notes}
                        onChange={e => store.updatePrescriptionItem(item.id, "notes", e.target.value)}
                        placeholder="Instructions (e.g. Take after meals, avoid alcohol)"
                        className="w-full h-8 px-3 rounded-lg border border-gray-200 bg-gray-50 text-xs focus:outline-none focus:ring-1 focus:ring-pink-300" />
                </div>
            ))}

            {store.prescriptionItems.length > 0 && (
                <p className="text-[10px] text-pink-600 bg-pink-50 rounded-xl px-3 py-2 border border-pink-100">
                    {store.prescriptionItems.filter((item) => item.fulfillment === "hospital").length} hospital dispense(s) · {store.prescriptionItems.filter((item) => item.fulfillment === "external").length} outside prescription(s) · {store.prescriptionItems.filter((item) => item.fulfillment === "pharmacy").length} sent to Pharmacy. Outside purchases never enter the pharmacy queue or hospital billing.
                </p>
            )}
            <p className="text-[10px] text-gray-500">Verify allergies, interactions, dose and route. Only dispense here when permitted by your facility’s policy; send to the hospital pharmacist for review or prescribe externally for a different supplier.</p>
        </div>
    );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

type SubmissionOutcome = {
    kind: "success" | "attention";
    title: string;
    message: string;
};

export default function ConsultationForm({
    patientId, availableStaff, onSuccess,
    patientAge, patientGender, patientMedicalHistory, patientAllergies,
}: Props) {
    const { user } = useAuth();

    const { mutateAsync: createConsultationAsync, isPending: cLoading } = useCreateConsultation();
    const { mutateAsync: updateConsultationAsync, isPending: consultationUpdateLoading } = useUpdateConsultation();
    const { mutateAsync: updateStatusAsync, isPending: statusLoading } = useUpdatePatientStatus();
    const { mutateAsync: createLabRequestAsync, isPending: lLoading } = useCreateLabRequest();
    const { mutateAsync: createRadRequestAsync, isPending: rLoading } = useCreateRadiologyRequest();
    const { mutateAsync: createNursingActionAsync } = useCreateNursingAction();
    const { mutateAsync: saveMedicationOrdersAsync } = useSaveMedicationOrders();
    const { data: medicationInventory = [] } = useDrugInventory();
    const { data: labCatalog = [] } = useLabTestCatalog();
    const { data: radiologyScans = [] } = useRadiologyScans();

    const [admissionSaving, setAdmissionSaving] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [submissionOutcome, setSubmissionOutcome] = useState<SubmissionOutcome | null>(null);
    const submissionLock = useRef(false);
    // Nothing on this form is hard-required anymore. Instead of blocking
    // submission, critical gaps (no assessment, no lab tests selected, …)
    // are collected and shown in a single non-blocking confirmation prompt.
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [pendingGaps, setPendingGaps] = useState<string[]>([]);
    const loading = cLoading || consultationUpdateLoading || statusLoading || lLoading || rLoading || admissionSaving || submitting;
    const isChild = isPaed(patientAge);
    const isFem = isFemale(patientGender);

    // Show the exact same lab test catalog that lab scientists see — every test
    // in `lab_test_catalog`, deduplicated and sorted alphabetically.
    const LAB_TESTS: string[] = useMemo(() => {
        if (!labCatalog.length) return [];
        return Array.from(
            new Set(
                labCatalog
                    .map(t => t.test_name)
                    .filter((name): name is string => Boolean(name))
            )
        ).sort((a, b) => a.localeCompare(b));
    }, [labCatalog]);
    const hasAmbiguousPyloriCatalogEntry = false;

    const RADIOLOGY_TESTS: string[] = useMemo(() => {
        const fromScans = (radiologyScans as Array<{ name?: string | null }>)
            .map(s => s.name)
            .filter((n): n is string => Boolean(n));
        const fromLabCatalog = labCatalog
            .filter(t => /\b(radiology|x-?ray|ct\s*scan|ct|mri|ultrasound|sonography|imaging)\b/i.test(
                `${t.category ?? ""} ${t.test_name ?? ""}`
            ))
            .map(t => t.test_name);
        return Array.from(new Set([...fromScans, ...fromLabCatalog])).sort((a, b) => a.localeCompare(b));
    }, [labCatalog, radiologyScans]);

    const store = useConsultationStore();
    const {
        presentingComplaint, symptomsAnalysis, aetiology, historyComplications, historyTreatment,
        antenatalHistory, nutritionalHistory, developmentalMilestones, immunisationHistory,
        pastMedicalHistory, drugHistory, familySocialHistory,
        imp, pregnancyStatus, lmp, ega, eod, gravidity, parity,
        generalExam, respiratory, cardiovascular, gastrointestinal,
        summary, assessment, investigations, prescriptions, recommendations,
        referrals,
        labTestType, labPriority, labFollowUpAfterDischargeTests, labNotes,
        radTestType, radPriority, radNotes,
        setField, resetForm,
    } = store;

    const isPregnant = pregnancyStatus === "yes";
    const notPregnant = pregnancyStatus === "no";

    useEffect(() => {
        if (patientMedicalHistory && !pastMedicalHistory) setField("pastMedicalHistory", patientMedicalHistory);
    }, [patientMedicalHistory, pastMedicalHistory, setField]);

    // ── Obstetric handlers ──────────────────────────────────────────────────
    // EDD/EGA only make sense for a pregnant patient, so the LMP → EDD/EGA
    // auto-calculation (Naegele's rule) is gated on the "Pregnant?" selector.
    // For a non-pregnant patient the LMP is recorded as a plain date and the
    // pregnancy-only fields are cleared / disabled.

    function handlePregnancyStatusChange(v: string) {
        setField("pregnancyStatus", v);
        if (v === "yes") {
            // LMP may already be filled in — derive EGA/EDD from it now.
            if (lmp) {
                setField("ega", calcEGA(lmp));
                setField("eod", calcEDD(lmp));
            }
        } else {
            // Moving away from "pregnant" — EGA/EDD no longer apply.
            setField("ega", "");
            setField("eod", "");
        }
    }

    function handleLmpChange(newLmp: string) {
        setField("lmp", newLmp);
        if (pregnancyStatus === "yes") {
            setField("ega", calcEGA(newLmp));
            setField("eod", calcEDD(newLmp));
        }
        // Not confirmed pregnant: LMP is just a plain date — leave EGA/EDD
        // untouched (empty unless entered manually by the doctor).
    }

    // ── Routing resolution ──────────────────────────────────────────────────
    // Multi-destination: the doctor can tick several referral cards at once
    // (e.g. lab + pharmacy) and each department receives its requests from a
    // single consultation.
    const hasReferral = (v: string) => referrals.includes(v);
    const hasMedicationReferral = hasReferral("medication") || hasReferral("pharmacist");
    const selectedReferrals = REFERRAL_OPTIONS.filter(r => referrals.includes(r.value));
    const medicationSummary = store.prescriptionItems.filter(medicationDraftHasContent).reduce((summary, item) => {
        summary[item.fulfillment]++;
        return summary;
    }, { hospital: 0, external: 0, pharmacy: 0 });
    const requestedServiceNames = selectedReferrals
        .filter(r => r.value !== "front-desk" && r.value !== "medication")
        .map(r => r.label);
    if (hasMedicationReferral && medicationSummary.pharmacy && !requestedServiceNames.includes("Pharmacy")) requestedServiceNames.push("Pharmacy");
    const admissionRequested = hasReferral("front-desk") && !!store.admissionType;
    const directPharmacy = hasMedicationReferral && medicationSummary.pharmacy > 0 && !hasReferral("lab-tech") && !hasReferral("radiology") && !hasReferral("nurse") && !hasReferral("front-desk");
    const routeChain = admissionRequested ? "Admission / Ward" : directPharmacy ? "Pharmacy" : "Front Desk";

    const buildSymptoms = () => [
        `Presenting Complaint:\n${presentingComplaint}`,
        symptomsAnalysis ? `Analysis of Symptoms:\n${symptomsAnalysis}` : "",
        aetiology ? `Aetiology/Cause:\n${aetiology}` : "",
        historyComplications ? `History of Complications:\n${historyComplications}` : "",
        historyTreatment ? `History of Treatment:\n${historyTreatment}` : "",
        isChild && antenatalHistory ? `Antenatal/Delivery History:\n${antenatalHistory}` : "",
        isChild && nutritionalHistory ? `Nutritional History:\n${nutritionalHistory}` : "",
        isChild && developmentalMilestones ? `Developmental Milestones:\n${developmentalMilestones}` : "",
        isChild && immunisationHistory ? `Immunisation History:\n${immunisationHistory}` : "",
        pastMedicalHistory ? `Past Medical & Surgical History:\n${pastMedicalHistory}` : "",
        drugHistory ? `Drug History:\n${drugHistory}` : "",
        familySocialHistory ? `Family & Social History:\n${familySocialHistory}` : "",
        isFem && pregnancyStatus ? `Pregnancy Status: ${PREGNANCY_LABELS[pregnancyStatus] ?? "Unknown"}` : "",
        isFem && imp ? `IMP: ${imp}` : "",
        isFem && lmp ? `LMP: ${lmp}` : "",
        isFem && ega ? `EGA: ${ega} weeks` : "",
        isFem && eod ? `EOD: ${eod}` : "",
        isFem && gravidity ? `Gravidity: G${gravidity}` : "",
        isFem && parity ? `Parity: P${parity}` : "",
    ].filter(Boolean).join("\n\n");

    const buildDiagnosis = () => [
        generalExam ? `General Examination:\n${generalExam}` : "",
        respiratory ? `Respiratory System:\n${respiratory}` : "",
        cardiovascular ? `Cardiovascular System:\n${cardiovascular}` : "",
        gastrointestinal? `GI System:\n${gastrointestinal}` : "",
        summary ? `Summary:\n${summary}` : "",
    ].filter(Boolean).join("\n\n");

    const buildRecommendations = () => [
        assessment ? `Assessment:\n${assessment}` : "",
        investigations ? `Investigations:\n${investigations}` : "",
        recommendations ? `Recommendations:\n${recommendations}` : "",
        hasReferral("front-desk") && store.admissionIndication
            ? `Admission Indication:\n${store.admissionIndication}` : "",
        hasReferral("front-desk") && store.admissionNotes
            ? `Admission Notes:\n${store.admissionNotes}` : "",
    ].filter(Boolean).join("\n\n");

    // Collects critical gaps for the confirmation prompt. Nothing here blocks
    // submission on its own — the doctor can always choose "Submit anyway".
    function collectSubmissionGaps(): string[] {
        const gaps: string[] = [];
        if (!presentingComplaint.trim()) gaps.push("No presenting complaint recorded");
        if (!assessment.trim()) gaps.push("No assessment / diagnosis recorded");
        if (hasReferral("lab-tech") && (!labTestType || labTestType.length === 0))
            gaps.push("No lab test selected — no lab request will be created for Front Desk to coordinate");
        if (hasReferral("radiology") && (!radTestType || radTestType.length === 0))
            gaps.push("No imaging selected — no Radiology request will be created for Front Desk to coordinate");
        if (hasReferral("front-desk") && !store.admissionType)
            gaps.push("No admission type selected — the patient will be marked Admitted without an admission record");
        if (hasReferral("front-desk") && !store.admissionIndication.trim())
            gaps.push("No clinical indication for admission recorded");
        if (hasMedicationReferral && !store.prescriptionItems.some(medicationDraftHasContent)) {
            gaps.push("No medication entered — no prescription will be saved");
        }
        if (isFem && lmp && !pregnancyStatus)
            gaps.push("Pregnancy status not indicated — EDD/EGA are not calculated from LMP");
        return gaps;
    }

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (hasMedicationReferral) {
            const errors = store.prescriptionItems.filter(medicationDraftHasContent).flatMap((item) => {
                const order = consultationMedicationOrder(item);
                const inventoryItem = medicationInventory.find((drug) => drug.id === item.inventoryItemId);
                return medicationOrderErrors(order, inventoryItem);
            });
            if (errors.length) { toast.error(errors[0], { duration: 7000 }); return; }
        }
        const gaps = collectSubmissionGaps();
        if (gaps.length > 0) {
            setPendingGaps(gaps);
            setConfirmOpen(true);
            return;
        }
        await doSubmit();
    };

    const doSubmit = async () => {
        if (submissionLock.current) return;

        const ambiguousPyloriOrder = hasReferral("lab-tech")
            ? labTestType.find(test => isPyloriOrder(test) && !findTemplate(test))
            : undefined;
        if (ambiguousPyloriOrder) {
            toast.error(
                "H. pylori must be ordered as a specific test: antibody (blood) or antigen (stool). Ask the lab to add these as separate catalog tests, then select the correct one.",
                { duration: 8000 }
            );
            return;
        }

        submissionLock.current = true;
        setSubmitting(true);
        const doctorId = user?.id ?? user?.$id ?? "";
        let admissionCreated = false;
        let consultationId: string | null = null;
        const fallbackStatus = () => admissionCreated ? PatientStatus.Admitted : PatientStatus.AwaitingConsultation;

        const showAttention = async (message: string) => {
            try {
                await updateStatusAsync({ id: patientId, status: fallbackStatus() });
            } catch (statusError: any) {
                console.error("Patient status recovery after consultation handoff failed:", statusError);
                message += " The patient status also needs staff review; do not submit the consultation again.";
            }
            resetForm();
            setSubmissionOutcome({
                kind: "attention",
                title: "Consultation saved — handoff needs attention",
                message,
            });
            toast.error(message, { duration: 9000 });
            onSuccess?.();
        };

        try {
            // A requested admission remains its own workflow. It is written
            // before the consultation so a rejected admission leaves no orphan
            // consultation record behind.
            if (admissionRequested) {
                setAdmissionSaving(true);
                try {
                    await createAdmission({
                        patient_id: patientId,
                        admission_type: store.admissionType as any,
                        urgency: store.admissionUrgency,
                        ward_name: store.admissionWard || undefined,
                        indication: store.admissionIndication || undefined,
                        notes: store.admissionNotes || undefined,
                        assigned_by: doctorId,
                    });
                    admissionCreated = true;
                } finally {
                    setAdmissionSaving(false);
                }
            }

            const consultation = await createConsultationAsync({
                patientId,
                doctorId,
                symptoms: buildSymptoms(),
                diagnosis: buildDiagnosis(),
                prescriptions: prescriptions || undefined,
                recommendations: buildRecommendations(),
                referredTo: [...referrals.filter((ref) => ref !== "medication" && ref !== "pharmacist"), ...(hasMedicationReferral && medicationSummary.pharmacy ? ["pharmacist"] : [])].join(", ") || undefined,
                status: "underConsultation",
            });
            consultationId = consultation.id;

            // Each department gets its own work item. Wait for every write so
            // we only hand the encounter to Front Desk after orders are really
            // present in their queues (rather than firing requests in the
            // background and immediately losing the doctor's feedback).
            const orderJobs: { label: string; run: () => Promise<unknown> }[] = [];

            if (hasReferral("lab-tech") && labTestType.length > 0) {
                orderJobs.push({
                    label: "Lab",
                    run: () => Promise.all(labTestType.map(test => createLabRequestAsync({
                        patientId,
                        requestedBy: doctorId,
                        testType: test,
                        priority: labPriority,
                        notes: labNotes || undefined,
                        status: "pending",
                        followUpAfterDischarge: labFollowUpAfterDischargeTests.includes(test),
                        deferPatientRouting: true,
                    }))),
                });
            }

            if (hasReferral("radiology") && radTestType.length > 0) {
                orderJobs.push({
                    label: "Radiology",
                    run: () => Promise.all(radTestType.map(test => createRadRequestAsync({
                        patientId,
                        requestedBy: doctorId,
                        testType: test,
                        priority: radPriority,
                        notes: radNotes || undefined,
                        deferPatientRouting: true,
                    }))),
                });
            }

            const prescriptionItemsToSend = store.prescriptionItems.filter(medicationDraftHasContent);
            if (hasMedicationReferral && prescriptionItemsToSend.length > 0) {
                orderJobs.push({
                    label: "Medications",
                    run: () => saveMedicationOrdersAsync({
                        patientId,
                        consultationId: consultation.id,
                        operationId: consultation.id,
                        items: prescriptionItemsToSend.map((item) => ({ ...consultationMedicationOrder(item), requestKey: `${consultation.id}:${item.id}` })),
                    }),
                });
            }

            if (hasReferral("nurse")) {
                orderJobs.push({
                    label: "Nursing",
                    run: () => createNursingActionAsync({
                        patientId,
                        actionType: "Post-consultation nursing care",
                        description: buildRecommendations() || "Post-consultation nursing review requested by the doctor.",
                        status: "Pending",
                    }),
                });
            }

            const orderResults = await Promise.all(orderJobs.map(async job => {
                try {
                    await job.run();
                    return { label: job.label, error: null as string | null };
                } catch (error: any) {
                    console.error(`${job.label} request creation failed:`, error);
                    return { label: job.label, error: error?.message ?? "Request could not be created." };
                }
            }));
            const failedOrders = orderResults.filter(result => result.error);

            // The doctor's clinical note is complete even if a service request
            // failed; keep that lifecycle separate from the patient handoff.
            try {
                await updateConsultationAsync({
                    id: consultation.id,
                    updates: { status: "completed" },
                });
            } catch (error: any) {
                console.error("Consultation completion status failed:", error);
                await showAttention(
                    "The note was saved, but the consultation could not be marked complete. Review the record before continuing."
                );
                return;
            }

            if (failedOrders.length > 0) {
                const labels = failedOrders.map(result => result.label).join(", ");
                const details = failedOrders.map(result => result.error).filter(Boolean).join(" ");
                await showAttention(
                    `${labels} request${failedOrders.length > 1 ? "s" : ""} could not be created.${details ? ` ${details}` : ""} The patient remains in the Doctor queue so the missing work can be corrected. Do not submit the consultation again; use the relevant patient-service tab to add the missing request.`
                );
                return;
            }

            const finalStatus = admissionCreated ? PatientStatus.Admitted : directPharmacy ? PatientStatus.SentToPharmacy : PatientStatus.AwaitingFrontDesk;
            try {
                await updateStatusAsync({ id: patientId, status: finalStatus });
            } catch (statusError: any) {
                console.error("Front Desk handoff status update failed:", statusError);
                await showAttention(
                    `The consultation and service requests were saved, but the patient could not be added to the ${directPharmacy ? "Pharmacy" : "Front Desk"} queue. Ask staff to correct the status; do not submit the consultation again.`
                );
                return;
            }

            const requestedWork = requestedServiceNames.length
                ? ` Requested work: ${requestedServiceNames.join(", ")}.`
                : " No additional service requests were entered.";
            const medicationWork = hasMedicationReferral && (medicationSummary.hospital || medicationSummary.external || medicationSummary.pharmacy)
                ? ` Medications: ${medicationSummary.hospital} dispensed here${medicationSummary.hospital ? " (billed if priced)" : ""}; ${medicationSummary.external} prescribed for outside purchase (not billed); ${medicationSummary.pharmacy} sent to Pharmacy.`
                : "";
            const successMessage = admissionCreated
                ? `The admission request is recorded. Front Desk will coordinate admission arrangements.${medicationWork}`
                : directPharmacy
                    ? `The consultation is complete and the patient is now with Pharmacy.${medicationWork} The pharmacist can dispense the queued drugs; Front Desk will coordinate checkout after dispensing.`
                    : `The consultation is complete and the patient is now with Front Desk.${requestedWork}${medicationWork} Front Desk will coordinate outstanding services, confirm whether payment is due, and discharge only when all work is complete.`;

            resetForm();
            setSubmissionOutcome({
                kind: "success",
                title: admissionCreated ? "Admission request submitted" : directPharmacy ? "Consultation complete — sent to Pharmacy" : "Consultation complete — sent to Front Desk",
                message: successMessage,
            });
            toast.success(admissionCreated ? "Consultation completed and admission recorded." : directPharmacy ? "Consultation completed and handed to Pharmacy." : "Consultation completed and handed to Front Desk.");
            onSuccess?.();
        } catch (error: any) {
            console.error("Consultation submit failed:", error);
            if (consultationId || admissionCreated) {
                await showAttention(
                    consultationId
                        ? "The consultation note was saved, but a later workflow step failed. Review the patient record and do not submit the consultation again."
                        : "The admission record was created, but the consultation note could not be saved. Staff review is needed before continuing."
                );
            } else {
                toast.error(error?.message ?? "Failed to submit consultation.");
            }
        } finally {
            setAdmissionSaving(false);
            setSubmitting(false);
            submissionLock.current = false;
        }
    };

    // ── Render ─────────────────────────────────────────────────────────────────
    if (submissionOutcome) {
        const isSuccess = submissionOutcome.kind === "success";
        return (
            <div className={`rounded-3xl border p-6 sm:p-8 ${isSuccess ? "bg-green-50 border-green-200" : "bg-amber-50 border-amber-200"}`} role="status">
                <div className="flex items-start gap-3">
                    {isSuccess
                        ? <CheckCircle2 size={21} className="text-green-600 shrink-0 mt-0.5" />
                        : <AlertTriangle size={21} className="text-amber-600 shrink-0 mt-0.5" />}
                    <div className="space-y-2">
                        <h3 className={`text-base font-bold ${isSuccess ? "text-green-900" : "text-amber-900"}`}>
                            {submissionOutcome.title}
                        </h3>
                        <p className={`text-sm leading-relaxed ${isSuccess ? "text-green-800" : "text-amber-800"}`}>
                            {submissionOutcome.message}
                        </p>
                        <p className="text-xs text-gray-500">
                            This form is locked after saving to prevent duplicate consultation notes. Continue reviewing the patient&apos;s chart as needed.
                        </p>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="space-y-4">
            <div className="flex items-center gap-2 flex-wrap">
                <div className={`flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs font-bold ${isChild ? "bg-blue-50 border-blue-200 text-blue-700" : "bg-gray-50 border-gray-200 text-gray-600"}`}>
                    {isChild ? <Baby size={13} /> : <User size={13} />}
                    {isChild ? "Paediatric" : "Adult"}
                </div>
                {isFem && (
                    <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl border bg-pink-50 border-pink-200 text-pink-700 text-xs font-bold">
                        <Heart size={13} /> Female — Obstetric fields enabled
                    </div>
                )}
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">

                {/* ── A. History ── */}
                <Section id="history" icon={ClipboardList} title="A. History" badge="Presenting complaints & background" defaultOpen>
                    <div className="space-y-1.5">
                        <FieldLabel>A1 · Presenting Complaint</FieldLabel>
                        <Textarea rows={3} value={presentingComplaint} onChange={e => setField("presentingComplaint", e.target.value)}
                            placeholder="Chief complaint — what brings the patient in today?"
                            className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-red-400" />
                    </div>
                    <div className="pl-3 border-l-2 border-red-100 space-y-4">
                        <p className="text-[10px] font-black uppercase tracking-widest text-red-400">A2 · History of Presenting Complaints</p>
                        {[
                            { label: "Analysis of Symptoms", val: symptomsAnalysis, key: "symptomsAnalysis", ph: "Onset, duration, character, radiation, aggravating/relieving factors..." },
                            { label: "Aetiology / Cause", val: aetiology, key: "aetiology", ph: "Possible cause or predisposing factors..." },
                            { label: "History of Complications", val: historyComplications, key: "historyComplications", ph: "Any complications arising from this condition..." },
                            { label: "History of Treatment", val: historyTreatment, key: "historyTreatment", ph: "Treatments tried before — medications, procedures, outcomes..." },
                        ].map(({ label, val, key, ph }) => (
                            <div key={label} className="space-y-1.5">
                                <FieldLabel>{label}</FieldLabel>
                                <Textarea rows={2} value={val} onChange={e => setField(key as any, e.target.value)} placeholder={ph}
                                    className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-red-400" />
                            </div>
                        ))}
                    </div>
                    {isChild && (
                        <div className="space-y-4">
                            <div className="flex items-center gap-2 px-3 py-2 bg-blue-50 border border-blue-100 rounded-xl">
                                <Baby size={13} className="text-blue-600" />
                                <p className="text-[10px] font-black uppercase tracking-widest text-blue-600">A3–A6 · Paediatric History</p>
                            </div>
                            <div className="pl-3 border-l-2 border-blue-100 space-y-4">
                                {[
                                    { label: "A3 · Antenatal / Delivery History", val: antenatalHistory, key: "antenatalHistory", ph: "Pregnancy complications, mode of delivery, birth weight, APGAR score..." },
                                    { label: "A4 · Nutritional History", val: nutritionalHistory, key: "nutritionalHistory", ph: "Breastfeeding, weaning, current diet..." },
                                    { label: "A5 · Developmental Milestones", val: developmentalMilestones, key: "developmentalMilestones", ph: "Motor, language, social milestones — achieved or delayed..." },
                                    { label: "A6 · Immunisation History", val: immunisationHistory, key: "immunisationHistory", ph: "BCG, OPV, DPT, Hepatitis B, Measles..." },
                                ].map(({ label, val, key, ph }) => (
                                    <div key={label} className="space-y-1.5">
                                        <FieldLabel>{label}</FieldLabel>
                                        <Textarea rows={2} value={val} onChange={e => setField(key as any, e.target.value)} placeholder={ph}
                                            className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-blue-400" />
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                    <div className="pl-3 border-l-2 border-red-100 space-y-4">
                        <p className="text-[10px] font-black uppercase tracking-widest text-red-400">A7–A9 · General History</p>
                        {[
                            { label: "A7 · Past Medical & Surgical History", val: pastMedicalHistory, key: "pastMedicalHistory", ph: "Previous illnesses, hospitalisations, operations..." },
                            { label: "A8 · Drug History", val: drugHistory, key: "drugHistory", ph: "Current medications, allergies to drugs..." },
                            { label: "A9 · Family & Social History", val: familySocialHistory, key: "familySocialHistory", ph: "Family illnesses, smoking, alcohol, occupation..." },
                        ].map(({ label, val, key, ph }) => (
                            <div key={label} className="space-y-1.5">
                                <FieldLabel>{label}</FieldLabel>
                                <Textarea rows={2} value={val} onChange={e => setField(key as any, e.target.value)} placeholder={ph}
                                    className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-red-400" />
                            </div>
                        ))}
                    </div>
                    {isFem && (
                        <div className="space-y-4">
                            <div className="flex items-center gap-2 px-3 py-2 bg-pink-50 border border-pink-100 rounded-xl">
                                <Heart size={13} className="text-pink-600" />
                                <p className="text-[10px] font-black uppercase tracking-widest text-pink-600">Obstetric History</p>
                            </div>
                            <div className="pl-3 border-l-2 border-pink-100 grid grid-cols-2 gap-3">
                                {/* Pregnant? — gates the LMP → EGA/EDD auto-calculation */}
                                <div className="space-y-1.5">
                                    <FieldLabel>Pregnant?</FieldLabel>
                                    <Select value={pregnancyStatus} onValueChange={handlePregnancyStatusChange}>
                                        <SelectTrigger className="h-10 text-sm bg-white border-gray-200 rounded-xl">
                                            <SelectValue placeholder="Select…" />
                                        </SelectTrigger>
                                        <SelectContent className="bg-white shadow-xl rounded-xl">
                                            <SelectItem value="yes">Yes — pregnant</SelectItem>
                                            <SelectItem value="no">No — not pregnant</SelectItem>
                                            <SelectItem value="unknown">Unknown</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>

                                {/* IMP — manual text */}
                                <div className="space-y-1.5">
                                    <FieldLabel>IMP (Impression)</FieldLabel>
                                    <input type="text" value={imp} onChange={e => setField("imp", e.target.value)}
                                        placeholder="e.g. G3P2 at 32 weeks" className={inputCls} />
                                </div>

                                {/* LMP — recorded as a plain date; only drives EGA/EDD when pregnant */}
                                <div className="space-y-1.5">
                                    <FieldLabel>
                                        LMP (Last Menstrual Period)
                                        {isPregnant && <span className="text-pink-400 font-normal normal-case"> · drives EGA/EDD</span>}
                                    </FieldLabel>
                                    <input type="date" value={lmp} onChange={e => handleLmpChange(e.target.value)}
                                        className={inputCls} />
                                </div>

                                {/* EGA — auto-calculated from LMP when pregnant, editable for ultrasound override */}
                                <div className="space-y-1.5">
                                    <FieldLabel>
                                        EGA (Gestational Age)
                                        <span className="text-pink-400 font-normal normal-case">
                                            {isPregnant ? " · auto-calculated" : notPregnant ? " · not applicable" : ""}
                                        </span>
                                    </FieldLabel>
                                    <input type="text" value={ega} onChange={e => setField("ega", e.target.value)} disabled={notPregnant}
                                        placeholder={notPregnant ? "N/A — not pregnant" : "Enter LMP to auto-calculate, or override here"}
                                        className={`${inputCls} ${notPregnant ? "bg-gray-100 text-gray-400 cursor-not-allowed" : "bg-pink-50/50"}`} />
                                </div>

                                {/* EDD — auto-calculated from LMP when pregnant, editable for ultrasound override */}
                                <div className="space-y-1.5">
                                    <FieldLabel>
                                        EDD (Expected Date of Delivery)
                                        <span className="text-pink-400 font-normal normal-case">
                                            {isPregnant ? " · auto-calculated" : notPregnant ? " · not applicable" : ""}
                                        </span>
                                    </FieldLabel>
                                    <input type="date" value={eod} onChange={e => setField("eod", e.target.value)} disabled={notPregnant}
                                        className={`${inputCls} ${notPregnant ? "bg-gray-100 text-gray-400 cursor-not-allowed" : "bg-pink-50/50"}`} />
                                </div>

                                {/* Gravidity — manual */}
                                <div className="space-y-1.5">
                                    <FieldLabel>Gravidity (G)</FieldLabel>
                                    <input type="number" value={gravidity} onChange={e => setField("gravidity", e.target.value)}
                                        placeholder="Total pregnancies" className={inputCls} />
                                </div>

                                {/* Parity — manual */}
                                <div className="space-y-1.5">
                                    <FieldLabel>Parity (P)</FieldLabel>
                                    <input type="text" value={parity} onChange={e => setField("parity", e.target.value)}
                                        placeholder="e.g. P2+0" className={inputCls} />
                                </div>
                            </div>
                            <p className="text-[10px] text-pink-400 pl-3">
                                EGA and EDD are auto-calculated from LMP using Naegele&apos;s rule (LMP + 280 days) — but only when the patient is marked <span className="font-bold">Pregnant</span>.
                                For non-pregnant patients the LMP is simply recorded as a date. Override manually if ultrasound dating differs.
                            </p>
                        </div>
                    )}
                </Section>

                {/* ── B. General Examination ── */}
                <Section id="exam" icon={Activity} title="B. General Examination" badge="Section B" color="text-blue-600" bg="bg-blue-50">
                    <Textarea rows={4} value={generalExam} onChange={e => setField("generalExam", e.target.value)}
                        placeholder="General appearance, consciousness, pallor, jaundice, cyanosis, clubbing, lymphadenopathy, oedema, vital signs review..."
                        className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-blue-400" />
                </Section>

                {/* ── C. Systemic Examination ── */}
                <Section id="systemic" icon={Stethoscope} title="C. Systemic Examination" badge="Section C" color="text-teal-600" bg="bg-teal-50">
                    <div className="space-y-4">
                        {[
                            { label: "I. Respiratory System", val: respiratory, key: "respiratory", ph: "Inspection, palpation, percussion, auscultation..." },
                            { label: "II. Cardiovascular System", val: cardiovascular, key: "cardiovascular", ph: "Heart sounds, murmurs, apex beat, JVP, peripheral pulses..." },
                            { label: "III. Gastrointestinal System",val: gastrointestinal, key: "gastrointestinal", ph: "Abdomen — inspection, bowel sounds, tenderness, organomegaly..." },
                        ].map(({ label, val, key, ph }) => (
                            <div key={label} className="pl-3 border-l-2 border-teal-100 space-y-1.5">
                                <p className="text-[10px] font-black uppercase tracking-widest text-teal-600">{label}</p>
                                <Textarea rows={3} value={val} onChange={e => setField(key as any, e.target.value)} placeholder={ph}
                                    className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-teal-400" />
                            </div>
                        ))}
                    </div>
                </Section>

                {/* ── D. Summary ── */}
                <Section id="summary" icon={FileText} title="D. Summary" badge="Section D" color="text-violet-600" bg="bg-violet-50">
                    <Textarea rows={4} value={summary} onChange={e => setField("summary", e.target.value)}
                        placeholder="Brief clinical summary of key findings and their significance..."
                        className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-violet-400" />
                </Section>

                {/* ── E. Assessment ── */}
                <Section id="assessment-sec" icon={Brain} title="E. Assessment / Diagnosis" badge="Section E" color="text-amber-600" bg="bg-amber-50" defaultOpen>
                    <Textarea rows={3} value={assessment} onChange={e => setField("assessment", e.target.value)}
                        placeholder="Diagnosis or differential diagnoses with clinical reasoning..."
                        className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-amber-400" />
                </Section>

                {/* ── F. Management ── */}
                <Section id="management" icon={Zap} title="F. Management" badge="Section F" color="text-green-600" bg="bg-green-50">
                    <div className="space-y-4">
                        {/* Investigations are now requested via the structured, multi-select
                            Lab / Radiology panels in the Routing section below — not here.
                            Having both a free-text box and a structured selector caused
                            confusion in practice (duplicate, inconsistent data entry). */}
                        <div className="flex items-start gap-2.5 px-3.5 py-2.5 bg-green-50/60 border border-green-100 rounded-xl">
                            <FlaskConical size={13} className="text-green-500 shrink-0 mt-0.5" />
                            <p className="text-xs text-green-700 leading-relaxed">
                                To request lab tests or imaging, select <span className="font-semibold">Lab Scientist</span> or{" "}
                                <span className="font-semibold">Radiology</span> in Patient Routing below — you can select multiple tests at once.
                            </p>
                        </div>

                        {[
                            { label: "I. Treatment Plan", val: prescriptions, key: "prescriptions", ph: "Medications, dosages, frequency, duration...", rows: 3 },
                            { label: "Recommendations", val: recommendations, key: "recommendations", ph: "Follow-up, lifestyle advice, return instructions...", rows: 2 },
                        ].map(({ label, val, key, ph, rows }) => (
                            <div key={label} className="space-y-1.5">
                                <p className="text-[10px] font-black uppercase tracking-widest text-green-600">{label}</p>
                                <Textarea rows={rows} value={val} onChange={e => setField(key as any, e.target.value)} placeholder={ph}
                                    className="text-sm border-gray-200 bg-gray-50 rounded-xl resize-none placeholder:text-gray-300 focus:border-green-400" />
                            </div>
                        ))}
                    </div>
                </Section>

                {/* ── AI Clinical Assistant ── */}
                <AIClinicalAssistant
                    symptoms={presentingComplaint} diagnosis={assessment}
                    patientAge={patientAge} patientGender={patientGender}
                    medicalHistory={pastMedicalHistory || patientMedicalHistory}
                    allergies={patientAllergies}
                />

                {/* ── Routing ── */}
                <Section id="routing" icon={ArrowRight} title="Services & Admission" badge="Select all work needed after consultation" defaultOpen color="text-indigo-600" bg="bg-indigo-50">

                    {/* Referral cards — 3 per row on mobile, all 6 on larger screens.
                        Multi-select: every ticked department receives its requests
                        from this one consultation (e.g. lab tests AND prescriptions). */}
                    <div className="grid grid-cols-3 lg:grid-cols-6 gap-2">
                        {REFERRAL_OPTIONS.map((opt) => {
                            const Icon = opt.icon;
                            const isSelected = referrals.includes(opt.value);
                            return (
                                <button key={opt.value} type="button"
                                    onClick={() => setField("referrals",
                                        isSelected ? referrals.filter(v => v !== opt.value) : [...referrals, opt.value]
                                    )}
                                    className={`flex flex-col items-start gap-2 p-3 rounded-xl border-2 text-left transition-all duration-150 ${
                                        isSelected ? `${opt.border} ${opt.bg}` : "border-gray-100 bg-gray-50 hover:border-gray-200 hover:bg-white"
                                    }`}>
                                    <div className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${isSelected ? opt.bg : "bg-white border border-gray-100"}`}>
                                        <Icon size={14} className={isSelected ? opt.color : "text-gray-400"} />
                                    </div>
                                    <div>
                                        <p className={`text-xs font-bold ${isSelected ? "text-gray-900" : "text-gray-600"}`}>{opt.label}</p>
                                        <p className="text-[9px] text-gray-400 mt-0.5 leading-snug">{opt.desc}</p>
                                    </div>
                                </button>
                            );
                        })}
                    </div>
                    <p className="text-[10px] text-gray-400">
                        Select services to order. Medications can be dispensed by you, prescribed for outside purchase, or explicitly sent to the hospital pharmacist. Outpatient encounters go to Front Desk unless Pharmacy is the only requested service.
                    </p>

                    {/* Lab request panel */}
                    {hasReferral("lab-tech") && (
                        <div className="rounded-2xl border-2 border-indigo-200 bg-indigo-50/40 p-4 space-y-3">
                            <div className="flex items-center gap-2">
                                <FlaskConical size={13} className="text-indigo-600" />
                                <p className="text-[10px] font-black uppercase tracking-widest text-indigo-600">Lab Request Details</p>
                            </div>
                            {hasAmbiguousPyloriCatalogEntry && (
                                <p className="text-xs leading-relaxed text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2">
                                    H. pylori orders must specify <strong>antibody (blood)</strong> or <strong>antigen (stool)</strong>. A generic catalog entry is hidden; ask the lab to configure each test separately with its own price.
                                </p>
                            )}
                            <div className="grid grid-cols-2 gap-3">
                                <div className="space-y-1.5">
                                    <FieldLabel>Test Type</FieldLabel>
                                    <MultiSelect
                                        options={LAB_TESTS}
                                        selected={labTestType}
                                        onChange={v => {
                                            setField("labTestType", v);
                                            setField("labFollowUpAfterDischargeTests", labFollowUpAfterDischargeTests.filter(test => v.includes(test)));
                                        }}
                                        placeholder="Select test(s)..."
                                        searchPlaceholder="Search tests (e.g. FBC, Malaria, Widal)…"
                                    />
                                </div>
                                <div className="space-y-1.5">
                                    <FieldLabel>Priority</FieldLabel>
                                    <Select value={labPriority} onValueChange={v => {
                                        setField("labPriority", v as RequestPriority);
                                        if (v !== "routine") setField("labFollowUpAfterDischargeTests", []);
                                    }}>
                                        <SelectTrigger className="h-10 text-sm bg-white border-gray-200 rounded-xl"><SelectValue /></SelectTrigger>
                                        <SelectContent className="bg-white shadow-xl rounded-xl">
                                            <SelectItem value="routine">Routine</SelectItem>
                                            <SelectItem value="urgent">Urgent</SelectItem>
                                            <SelectItem value="stat">STAT</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            </div>
                            {labTestType.length > 0 && (
                                <div className="rounded-xl border border-indigo-100 bg-white p-3 space-y-2">
                                    <p className="text-[10px] font-black uppercase tracking-widest text-indigo-700">Long-turnaround result follow-up</p>
                                    <div className="grid gap-2 sm:grid-cols-2">
                                        {labTestType.map(test => {
                                            const checked = labFollowUpAfterDischargeTests.includes(test);
                                            return (
                                                <label key={test} className={`flex items-start gap-2 rounded-lg border px-3 py-2 ${labPriority !== "routine" ? "cursor-not-allowed opacity-50" : "cursor-pointer"} ${checked ? "border-indigo-300 bg-indigo-50" : "border-gray-100 bg-gray-50"}`}>
                                                    <input
                                                        type="checkbox"
                                                        className="mt-0.5 accent-indigo-600"
                                                        checked={checked}
                                                        disabled={labPriority !== "routine"}
                                                        onChange={event => setField(
                                                            "labFollowUpAfterDischargeTests",
                                                            event.target.checked
                                                                ? [...labFollowUpAfterDischargeTests, test]
                                                                : labFollowUpAfterDischargeTests.filter(item => item !== test)
                                                        )}
                                                    />
                                                    <span className="text-xs font-semibold text-gray-800">
                                                        {test}
                                                        <span className="block text-[10px] font-normal text-gray-500">Result may follow after discharge</span>
                                                    </span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                    <p className="text-[10px] leading-relaxed text-gray-500">
                                        Select only when the result is clinically safe to follow later. The Lab must collect and link the specimen before Front Desk can discharge the patient; urgent/STAT tests cannot be deferred.
                                    </p>
                                </div>
                            )}
                            <div className="space-y-1.5">
                                <FieldLabel>Notes for Lab Scientist</FieldLabel>
                                <Textarea rows={2} value={labNotes} onChange={e => setField("labNotes", e.target.value)}
                                    placeholder="e.g. Patient is fasting. Collect before medication..."
                                    className="text-sm bg-white border-gray-200 rounded-xl resize-none placeholder:text-gray-300" />
                            </div>
                        </div>
                    )}

                    {/* Radiology request panel */}
                    {hasReferral("radiology") && (
                        <div className="rounded-2xl border-2 border-cyan-200 bg-cyan-50/40 p-4 space-y-3">
                            <div className="flex items-center gap-2">
                                <Radio size={13} className="text-cyan-600" />
                                <p className="text-[10px] font-black uppercase tracking-widest text-cyan-600">Radiology Request Details</p>
                            </div>
                            <div className="grid grid-cols-2 gap-3">
                                <div className="space-y-1.5">
                                    <FieldLabel>Investigation Type</FieldLabel>
                                    <MultiSelect options={RADIOLOGY_TESTS} selected={radTestType} onChange={v => setField("radTestType", v)} placeholder="Select investigation(s)..." searchPlaceholder="Search investigations (e.g. X-ray, Ultrasound)…" />
                                </div>
                                <div className="space-y-1.5">
                                    <FieldLabel>Priority</FieldLabel>
                                    <Select value={radPriority} onValueChange={v => setField("radPriority", v as RequestPriority)}>
                                        <SelectTrigger className="h-10 text-sm bg-white border-gray-200 rounded-xl"><SelectValue /></SelectTrigger>
                                        <SelectContent className="bg-white shadow-xl rounded-xl">
                                            <SelectItem value="routine">Routine</SelectItem>
                                            <SelectItem value="urgent">Urgent</SelectItem>
                                            <SelectItem value="stat">STAT</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            </div>
                            <div className="space-y-1.5">
                                <FieldLabel>Clinical Indication</FieldLabel>
                                <Textarea rows={2} value={radNotes} onChange={e => setField("radNotes", e.target.value)}
                                    placeholder="Relevant clinical history, specific area of concern..."
                                    className="text-sm bg-white border-gray-200 rounded-xl resize-none placeholder:text-gray-300" />
                            </div>
                        </div>
                    )}

                    {/* Medication panel — Pharmacy is only used when explicitly selected */}
                    {hasMedicationReferral && <DoctorPrescriptionPanel store={store} pharmacySelected={hasReferral("pharmacist") && !hasReferral("medication")} />}

                    {/* Front desk — admission panel */}
                    {hasReferral("front-desk") && <AdmissionPanel store={store} />}

                    {/* The patient-level handoff is fixed: service orders are tracked separately. */}
                    <div className="pt-2 border-t border-gray-100">
                        <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-blue-50 border border-blue-100">
                            <CheckCircle2 size={14} className="text-blue-500 shrink-0 mt-0.5" />
                            <div className="min-w-0">
                                <p className="text-xs text-blue-700 font-medium">
                                    After consultation → <span className="font-bold">{routeChain}</span>
                                </p>
                                {requestedServiceNames.length > 0 && !admissionRequested && (
                                    <p className="text-[10px] text-blue-600 mt-1">
                                        Work requests: {requestedServiceNames.join(", ")}. {directPharmacy ? "The pharmacist will dispense; Front Desk will coordinate checkout afterward." : "Front Desk coordinates them and discharges only when complete."}
                                    </p>
                                )}
                                {!admissionRequested && requestedServiceNames.length === 0 && (
                                    <p className="text-[10px] text-blue-600 mt-1">
                                        No department work selected. {hasMedicationReferral && (medicationSummary.hospital || medicationSummary.external)
                                            ? `${medicationSummary.hospital} hospital dispense(s); ${medicationSummary.external} outside prescription(s), not billed or queued.`
                                            : "Front Desk will confirm whether anything is payable; no bill will be created just to record no payment due."}
                                    </p>
                                )}
                                {admissionRequested && (
                                    <p className="text-[10px] text-blue-600 mt-1">
                                        Admission will follow the ward workflow instead of outpatient checkout.
                                    </p>
                                )}
                            </div>
                        </div>
                    </div>
                </Section>

                {/* Submit */}
                <button type="submit" disabled={loading}
                    className="w-full flex items-center justify-center gap-2.5 bg-red-700 hover:bg-red-800 text-white font-bold text-sm rounded-2xl shadow-lg shadow-red-200 transition-all disabled:opacity-50 disabled:cursor-not-allowed py-3.5">
                    {loading
                        ? <><Loader2 size={16} className="animate-spin" /> Saving...</>
                        : <><CheckCircle2 size={16} /> Complete Consultation &amp; Handoff <ArrowRight size={15} /></>
                    }
                </button>
            </form>

            {/* Skip-anything confirmation — replaces the old hard "required"
                validation. Lets the doctor double-check critical gaps before
                submitting, without ever blocking them. */}
            <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
                <AlertDialogContent className="rounded-2xl max-w-md">
                    <AlertDialogHeader>
                        <AlertDialogTitle className="text-base font-bold text-gray-900">
                            Submit consultation anyway?
                        </AlertDialogTitle>
                        <AlertDialogDescription asChild>
                            <div className="text-xs text-gray-600 space-y-2.5">
                                <p>
                                    {pendingGaps.length === 1
                                        ? "This item is"
                                        : "These items are"}
                                    {" "}still missing or incomplete:
                                </p>
                                <ul className="space-y-1.5">
                                    {pendingGaps.map(gap => (
                                        <li key={gap}
                                            className="flex items-start gap-2 rounded-xl bg-amber-50 border border-amber-100 px-3 py-2 text-amber-800">
                                            <AlertTriangle size={12} className="text-amber-500 shrink-0 mt-0.5" />
                                            <span className="leading-relaxed">{gap}</span>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter className="gap-2 sm:gap-0">
                        <AlertDialogCancel className="rounded-xl">Go back &amp; complete</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={() => { setConfirmOpen(false); doSubmit(); }}
                            disabled={loading}
                            className="bg-red-700 hover:bg-red-800 rounded-xl">
                            {loading ? <><Loader2 size={14} className="animate-spin" /> Saving…</> : "Submit anyway"}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}