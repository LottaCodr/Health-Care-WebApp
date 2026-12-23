"use client";

import React, { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useAuth } from "@/context/auth-provider";
import { useRoutePatient } from "@/hooks/emr/use-route-patient";
import { useLabTestCatalog, useDrugInventory, useConsultationsByPatient, useRadiologyScans } from "@/hooks/emr/use-emr";
import {
    FlaskConical, Radio, Pill, Building2, UserCog, Send,
    Loader2, ChevronDown, Check, Route,
} from "lucide-react";
import { Patient } from "@/types/models";
import type { RouteDestination, RouteLabTest } from "@/lib/services/patient-routing.service";
import { cn } from "@/lib/utils";
import { MedicationFulfillmentChoice, ExternalMedicationReason, MedicationInventoryHint } from "@/components/patients/medication-fulfillment-fields";
import { medicationOrderErrors, type DoctorMedicationFulfillment } from "@/lib/utils/medication-fulfillment";

// ─── Destination config ───────────────────────────────────────────────────────

const DESTINATIONS: { value: RouteDestination; label: string; desc: string; icon: React.ElementType; active: string }[] = [
    { value: "lab", label: "Lab", desc: "Order tests", icon: FlaskConical, active: "border-indigo-300 bg-indigo-50" },
    { value: "radiology", label: "Radiology", desc: "Imaging", icon: Radio, active: "border-cyan-300 bg-cyan-50" },
    { value: "medication", label: "Medications", desc: "Dispense / prescribe", icon: Pill, active: "border-pink-300 bg-pink-50" },
    { value: "pharmacist", label: "Pharmacist", desc: "Send to Pharmacy", icon: Pill, active: "border-pink-300 bg-pink-50" },
    { value: "front-desk", label: "Front Desk", desc: "Coordinate / close out", icon: Building2, active: "border-slate-300 bg-slate-100" },
    { value: "nurse", label: "Nurse", desc: "Nursing care", icon: UserCog, active: "border-teal-300 bg-teal-50" },
];

// Word-boundary match so "ct" only matches standalone CT / CT Scan — never
// lab tests like Liver Fun[ct]ion, Ele[ct]rolytes, Prola[ct]in, or C-Rea[ct]ive Protein.
const RADIOLOGY_PATTERN = /\b(radiology|x-?ray|ct\s*scan|ct|mri|ultrasound|sonography|scan|imaging)\b/i;

function isRadiologyEntry(t: { category?: string | null; test_name?: string | null }): boolean {
    return RADIOLOGY_PATTERN.test(`${t.category ?? ""} ${t.test_name ?? ""}`);
}

function MultiPicker({ options, selected, onChange, placeholder }: {
    options: string[];
    selected: string[];
    onChange: (s: string[]) => void;
    placeholder: string;
}) {
    const [open, setOpen] = useState(false);
    const [term, setTerm] = useState("");

    const filtered = term.trim()
        ? options.filter((o) => o.toLowerCase().includes(term.toLowerCase()))
        : options;

    const toggle = (v: string) =>
        onChange(selected.includes(v) ? selected.filter((i) => i !== v) : [...selected, v]);

    return (
        <div className="relative w-full">
            <button type="button" onClick={() => setOpen((v) => !v)}
                className="w-full h-10 px-3 flex justify-between items-center rounded-xl border border-gray-200 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400/20">
                <span className={selected.length === 0 ? "text-gray-400" : "text-gray-900 truncate"}>
                    {selected.length === 0 ? placeholder : `${selected.length} selected`}
                </span>
                <ChevronDown size={16} className="text-gray-400 ml-2 shrink-0" />
            </button>
            {open && (
                <div className="absolute z-40 mt-1 left-0 w-full bg-white border border-gray-200 rounded-xl shadow-xl max-h-60 overflow-hidden flex flex-col">
                    <div className="p-2 border-b border-gray-100">
                        <input autoFocus value={term} onChange={(e) => setTerm(e.target.value)}
                            placeholder="Search…"
                            className="w-full h-8 px-2.5 text-xs rounded-lg bg-gray-50 border border-gray-100 focus:outline-none focus:ring-1 focus:ring-indigo-300" />
                    </div>
                    <ul className="p-2 space-y-0.5 overflow-y-auto">
                        {filtered.length === 0 && (
                            <li className="text-xs text-gray-400 px-2 py-1.5 italic">No matching options</li>
                        )}
                        {filtered.map((opt) => (
                            <li key={opt} onClick={() => toggle(opt)}
                                className={cn("flex items-center gap-2 px-2 py-1 rounded cursor-pointer hover:bg-gray-50 text-sm",
                                    selected.includes(opt) && "bg-indigo-50 font-semibold")}>
                                <div className={cn(
                                    "w-4 h-4 rounded border flex items-center justify-center shrink-0",
                                    selected.includes(opt) ? "bg-indigo-600 border-indigo-600" : "border-gray-300 bg-white"
                                )}>
                                    {selected.includes(opt) && <Check size={10} className="text-white" strokeWidth={3} />}
                                </div>
                                <span className="truncate">{opt}</span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
        </div>
    );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
    return <p className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5">{children}</p>;
}

const inputCls = "w-full h-10 px-3 rounded-xl border border-gray-200 bg-white text-sm text-gray-800 placeholder:text-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-400/20";

// ─── Main panel ───────────────────────────────────────────────────────────────

export default function QuickRoutePanel({ patient, consultationId }: { patient: Patient; consultationId?: string }) {
    const { user } = useAuth();
    const { mutateAsync: routePatient, isPending } = useRoutePatient();
    const { data: catalog = [] } = useLabTestCatalog();
    const { data: inventory = [] } = useDrugInventory();
    const { data: consultations } = useConsultationsByPatient(patient.id ?? "");
    // The scans the unit actually performs. Routing to radiology used to offer
    // only whatever lab-catalog rows contained the word "scan" — usually none,
    // which is why there was nowhere to request a scan from.
    const { data: scans = [] } = useRadiologyScans();

    const [destination, setDestination] = useState<RouteDestination | "">("");
    const [labTests, setLabTests] = useState<string[]>([]);
    const [deferredLabTests, setDeferredLabTests] = useState<string[]>([]);
    const [radTests, setRadTests] = useState<string[]>([]);
    const [priority, setPriority] = useState<"routine" | "urgent" | "stat">("routine");
    const [notes, setNotes] = useState("");
    const [drugName, setDrugName] = useState("");
    const [dosage, setDosage] = useState("");
    const [duration, setDuration] = useState("");
    const [route, setRoute] = useState("");
    const [fulfillment, setFulfillment] = useState<DoctorMedicationFulfillment>("external");
    const [inventoryItemId, setInventoryItemId] = useState("");
    const [quantity, setQuantity] = useState("");
    const [externalReason, setExternalReason] = useState("");
    const medicationRequestKey = useRef<string | null>(null);
    const [frontDeskAction, setFrontDeskAction] = useState<"admission" | "billing">("billing");
    const [admissionType, setAdmissionType] = useState("ward");
    const [admissionUrgency, setAdmissionUrgency] = useState("routine");
    const [ward, setWard] = useState("");
    const [indication, setIndication] = useState("");

    const labOptions = useMemo(
        () => Array.from(
            new Set(
                (catalog as any[])
                    .map((t) => t.test_name)
                    .filter((name): name is string => Boolean(name))
            )
        ).sort((a, b) => a.localeCompare(b)),
        [catalog]
    );

    const radOptions = useMemo(() => {
        // Real catalog first (priced, so the order is billed correctly), then any
        // legacy lab-catalog rows that look like imaging.
        const fromCatalog = (catalog as any[])
            .filter((t) => t.is_active !== false && isRadiologyEntry(t))
            .map((t) => t.test_name);
        const names = (scans as any[]).map((s) => s.name);
        return [...names, ...fromCatalog.filter((n) => !names.includes(n))].filter(Boolean);
    }, [catalog, scans]);

    const selectedDrug = inventory.find((drug) => drug.id === inventoryItemId);
    const medicationMatches = inventory.filter((drug) => drug.drug_name.toLowerCase().includes(drugName.trim().toLowerCase()) || (drug.generic_name ?? "").toLowerCase().includes(drugName.trim().toLowerCase()));

    // When routing from an already existing consultation, link the latest one
    // so its referral record stays coherent.
    const linkedConsultationId = useMemo(() => {
        if (consultationId) return consultationId;
        const list = (consultations ?? []) as any[];
        if (!list.length) return undefined;
        const active = list.find((c) => String(c.status).toLowerCase() === "underconsultation");
        return (active ?? list[0]).id as string | undefined;
    }, [consultationId, consultations]);

    const isMedication = destination === "medication" || destination === "pharmacist";
    const effectiveFulfillment = destination === "pharmacist" ? "pharmacy" : fulfillment;
    const canSubmit =
        !!destination &&
        (destination !== "lab" || labTests.length > 0) &&
        (destination !== "radiology" || radTests.length > 0) &&
        (!isMedication || (drugName.trim().length > 0 && dosage.trim().length > 0)) &&
        (destination !== "front-desk" || frontDeskAction === "billing" || (admissionType && indication.trim()));

    function reset() {
        setDestination("");
        setLabTests([]);
        setDeferredLabTests([]);
        setRadTests([]);
        setNotes("");
        setDrugName("");
        setDosage("");
        setDuration("");
        setRoute("");
        setFulfillment("external");
        setInventoryItemId("");
        setQuantity("");
        setExternalReason("");
        medicationRequestKey.current = null;
        setFrontDeskAction("billing");
        setIndication("");
        setWard("");
    }

    async function handleSubmit(e: React.FormEvent) {
        e.preventDefault();
        if (!destination || !canSubmit || isPending) return;
        if (isMedication) {
            const errors = medicationOrderErrors({ drugName, dosage, fulfillment: effectiveFulfillment, inventoryItemId, quantity: quantity.trim() ? Number(quantity) : effectiveFulfillment === "hospital" ? 1 : undefined, externalReason }, selectedDrug);
            if (errors.length) { toast.error(errors[0], { duration: 7000 }); return; }
            if (!medicationRequestKey.current) medicationRequestKey.current = crypto.randomUUID();
        }

        const labPayload: RouteLabTest[] = labTests.map((t) => ({
            testType: t,
            priority,
            followUpAfterDischarge: deferredLabTests.includes(t),
        }));
        const radPayload: RouteLabTest[] = radTests.map((t) => ({ testType: t, priority }));

        try {
            const result = await routePatient({
                patientId: patient.id!,
                routedBy: user?.$id ?? user?.id ?? "",
                destination,
                consultationId: linkedConsultationId,
                labTests: destination === "lab" ? labPayload : undefined,
                labNotes: destination === "lab" ? notes.trim() || undefined : undefined,
                radiologyTests: destination === "radiology" ? radPayload : undefined,
                radiologyNotes: destination === "radiology" ? notes.trim() || undefined : undefined,
                prescription: isMedication
                    ? { drugName: drugName.trim(), dosage: dosage.trim(), duration: duration.trim() || undefined, route: route.trim() || undefined, notes: notes.trim() || undefined, fulfillment: effectiveFulfillment, inventoryItemId: inventoryItemId || undefined, quantity: quantity.trim() ? Number(quantity) : effectiveFulfillment === "hospital" ? 1 : undefined, externalReason: externalReason || undefined, requestKey: medicationRequestKey.current ?? undefined }
                    : undefined,
                frontDeskAction: destination === "front-desk" ? frontDeskAction : undefined,
                admission: destination === "front-desk" && frontDeskAction === "admission"
                    ? {
                          admissionType: admissionType as any,
                          urgency: admissionUrgency as any,
                          wardName: ward.trim() || undefined,
                          indication: indication.trim(),
                          notes: notes.trim() || undefined,
                      }
                    : undefined,
                note: notes.trim() || undefined,
            });

            const statusLabel = result.patientStatus.replace(/-/g, " ");
            if (isMedication) {
                toast.success(result.medicationFulfillment === "hospital"
                    ? `Medication dispensed here; a bill is created only if priced. Patient status: ${statusLabel}.`
                    : result.medicationFulfillment === "pharmacy"
                        ? `Patient routed to Pharmacy — the pharmacist can dispense this prescription. Patient status: ${statusLabel}.`
                        : `External prescription saved — no hospital bill or pharmacy queue. Patient status: ${statusLabel}.`);
            } else {
                toast.success(
                    `Patient routed to ${destination === "front-desk" ? "Front Desk" : destination === "radiology" ? "Radiology" : destination === "lab" ? "Lab" : "Nurse"} — status “${statusLabel}”.` +
                    (result.labRequestsCreated ? ` ${result.labRequestsCreated} lab request(s) created.` : "") +
                    (result.radiologyRequestsCreated ? ` ${result.radiologyRequestsCreated} imaging request(s) created.` : "") +
                    (result.admissionCreated ? " Admission record created." : "")
                );
            }
            reset();
        } catch (err: any) {
            toast.error(err?.message ?? "Failed to route the patient.");
        }
    }

    return (
        <div className="rounded-2xl border-2 border-dashed border-indigo-200 bg-indigo-50/30 p-4 space-y-3">
            <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded-lg bg-indigo-100 flex items-center justify-center shrink-0">
                    <Route size={14} className="text-indigo-600" />
                </div>
                <div>
                    <p className="text-xs font-black uppercase tracking-widest text-indigo-700">Quick Route — no consultation required</p>
                    <p className="text-[10px] text-gray-400">Send this patient straight to a department, with or without an existing consultation.</p>
                </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-3">
                {/* Destination chips */}
                <div className="grid grid-cols-3 lg:grid-cols-6 gap-2">
                    {DESTINATIONS.map((d) => {
                        const Icon = d.icon;
                        const active = destination === d.value;
                        return (
                            <button key={d.value} type="button"
                                onClick={() => setDestination(active ? "" : d.value)}
                                className={`flex flex-col items-start gap-1 p-2.5 rounded-xl border-2 text-left transition-all duration-150 ${
                                    active ? d.active : "border-gray-100 bg-white hover:border-gray-200"
                                }`}>
                                <Icon size={14} className={active ? "text-indigo-600" : "text-gray-400"} />
                                <span className={`text-[11px] font-bold ${active ? "text-gray-900" : "text-gray-600"}`}>{d.label}</span>
                                <span className="text-[9px] text-gray-400 leading-snug">{d.desc}</span>
                            </button>
                        );
                    })}
                </div>

                {/* Lab */}
                {destination === "lab" && (
                    <div className="rounded-xl border border-indigo-200 bg-white p-3 space-y-2.5">
                        <p className="text-[10px] font-black uppercase tracking-widest text-indigo-600">Lab tests</p>
                        <MultiPicker
                            options={labOptions}
                            selected={labTests}
                            onChange={(selected) => {
                                setLabTests(selected);
                                setDeferredLabTests((current) => current.filter((test) => selected.includes(test)));
                            }}
                            placeholder="Select test(s)…"
                        />
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <FieldLabel>Priority</FieldLabel>
                                <select value={priority} onChange={(e) => {
                                    const nextPriority = e.target.value as "routine" | "urgent" | "stat";
                                    setPriority(nextPriority);
                                    if (nextPriority !== "routine") setDeferredLabTests([]);
                                }} className={inputCls}>
                                    <option value="routine">Routine</option>
                                    <option value="urgent">Urgent</option>
                                    <option value="stat">STAT</option>
                                </select>
                            </div>
                        </div>
                        {labTests.length > 0 && (
                            <div className="rounded-xl border border-indigo-100 bg-indigo-50/40 p-3 space-y-2">
                                <p className="text-[10px] font-black uppercase tracking-widest text-indigo-700">Long-turnaround result follow-up</p>
                                {labTests.map((test) => (
                                    <label key={test} className={`flex items-start gap-2 text-xs ${priority !== "routine" ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}>
                                        <input
                                            type="checkbox"
                                            className="mt-0.5 accent-indigo-600"
                                            checked={deferredLabTests.includes(test)}
                                            disabled={priority !== "routine"}
                                            onChange={(event) => setDeferredLabTests((current) =>
                                                event.target.checked ? [...current, test] : current.filter((item) => item !== test)
                                            )}
                                        />
                                        <span className="font-semibold text-gray-800">
                                            {test}<span className="block text-[10px] font-normal text-gray-500">Result may follow after discharge</span>
                                        </span>
                                    </label>
                                ))}
                                <p className="text-[10px] leading-relaxed text-gray-500">Only mark routine tests that are clinically safe to follow later. Lab must collect and link the specimen before discharge.</p>
                            </div>
                        )}
                        <div>
                            <FieldLabel>Notes for lab</FieldLabel>
                            <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
                                placeholder="e.g. Fasting sample, clinical suspicion…"
                                className={`${inputCls} h-auto py-2 resize-none`} />
                        </div>
                    </div>
                )}

                {/* Radiology */}
                {destination === "radiology" && (
                    <div className="rounded-xl border border-cyan-200 bg-white p-3 space-y-2.5">
                        <p className="text-[10px] font-black uppercase tracking-widest text-cyan-600">Imaging investigations</p>
                        <MultiPicker options={radOptions} selected={radTests} onChange={setRadTests} placeholder="Select investigation(s)…" />
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <FieldLabel>Priority</FieldLabel>
                                <select value={priority} onChange={(e) => setPriority(e.target.value as any)} className={inputCls}>
                                    <option value="routine">Routine</option>
                                    <option value="urgent">Urgent</option>
                                    <option value="stat">STAT</option>
                                </select>
                            </div>
                        </div>
                        <div>
                            <FieldLabel>Clinical indication</FieldLabel>
                            <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
                                placeholder="e.g. Suspected fracture — left wrist X-ray…"
                                className={`${inputCls} h-auto py-2 resize-none`} />
                        </div>
                    </div>
                )}

                {/* Medication — explicit pharmacist handoff or doctor handling */}
                {isMedication && (
                    <div className="rounded-xl border border-pink-200 bg-white p-3 space-y-2.5">
                        <p className="text-[10px] font-black uppercase tracking-widest text-pink-600">{destination === "pharmacist" ? "Prescription — send to the pharmacist" : "Medication — doctor dispensing / outside prescription / pharmacist"}</p>
                        {destination === "medication" ? <MedicationFulfillmentChoice value={fulfillment} onChange={(value) => { setFulfillment(value); if (value === "hospital" && !quantity) setQuantity("1"); }} /> : <p className="text-xs text-pink-700 bg-pink-50 rounded-lg px-3 py-2">The patient will be routed to Pharmacy. The pharmacist will dispense and record the hospital charge if priced.</p>}
                        <div>
                            <FieldLabel>Drug name</FieldLabel>
                            <input list="quick-medication-inventory" value={drugName} onChange={(e) => {
                                const value = e.target.value; setDrugName(value);
                                const matches = inventory.filter((drug) => drug.drug_name.toLowerCase() === value.trim().toLowerCase());
                                setInventoryItemId(matches.length === 1 ? matches[0].id : "");
                            }} placeholder={effectiveFulfillment === "pharmacy" ? "Search inventory or type a drug for Pharmacy…" : "Search inventory or type an outside drug…"} className={inputCls} />
                            <datalist id="quick-medication-inventory">{inventory.map((drug) => <option key={drug.id} value={drug.drug_name}>{[drug.strength, drug.dosage_form, `${drug.quantity} ${drug.unit ?? "units"} in stock`].filter(Boolean).join(" · ")}</option>)}</datalist>
                        </div>
                        {effectiveFulfillment === "hospital" && (!selectedDrug || medicationMatches.length > 1) && (
                            <div>
                                <FieldLabel>Confirm inventory item / strength</FieldLabel>
                                <select value={inventoryItemId} onChange={(e) => { const drug = inventory.find((item) => item.id === e.target.value); setInventoryItemId(drug?.id ?? ""); if (drug) setDrugName(drug.drug_name); }} className={inputCls}>
                                    <option value="">Select a stocked inventory drug</option>
                                    {(medicationMatches.length ? medicationMatches : inventory).map((drug) => <option key={drug.id} value={drug.id}>{[drug.drug_name, drug.strength, drug.dosage_form, `${drug.quantity} ${drug.unit ?? "units"}`].filter(Boolean).join(" · ")}</option>)}
                                </select>
                            </div>
                        )}
                        {effectiveFulfillment === "hospital" && selectedDrug && <MedicationInventoryHint item={selectedDrug} quantity={Number(quantity) || 1} />}
                        {effectiveFulfillment === "external" && <ExternalMedicationReason value={externalReason} onChange={setExternalReason} />}
                        <div className="grid grid-cols-2 gap-3">
                            <div>
                                <FieldLabel>Dosage *</FieldLabel>
                                <input value={dosage} onChange={(e) => setDosage(e.target.value)} placeholder="e.g. 500mg BD" className={inputCls} />
                            </div>
                            <div>
                                <FieldLabel>Duration</FieldLabel>
                                <input value={duration} onChange={(e) => setDuration(e.target.value)} placeholder="e.g. 5 days" className={inputCls} />
                            </div>
                            <div>
                                <FieldLabel>Route (optional)</FieldLabel>
                                <input value={route} onChange={(e) => setRoute(e.target.value)} placeholder="e.g. oral" className={inputCls} />
                            </div>
                            <div>
                                <FieldLabel>Quantity {effectiveFulfillment === "external" ? "to buy (optional)" : effectiveFulfillment === "pharmacy" ? "for Pharmacy (optional)" : "to dispense"}</FieldLabel>
                                <input type="number" min="1" step="1" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder={effectiveFulfillment === "hospital" ? "1" : "Optional"} className={inputCls} />
                            </div>
                        </div>
                        <div>
                            <FieldLabel>Instructions</FieldLabel>
                            <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. Take after meals…" className={`${inputCls} h-auto py-2 resize-none`} />
                        </div>
                    </div>
                )}

                {/* Front desk */}
                {destination === "front-desk" && (
                    <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-2.5">
                        <div className="grid grid-cols-2 gap-2">
                            <button type="button" onClick={() => setFrontDeskAction("billing")}
                                className={`px-3 py-2 rounded-xl border text-xs font-bold transition-all ${frontDeskAction === "billing" ? "border-slate-300 bg-slate-100 text-slate-800" : "border-gray-100 bg-white text-gray-400 hover:border-gray-200"}`}>
                                🧾 Outpatient closeout
                            </button>
                            <button type="button" onClick={() => setFrontDeskAction("admission")}
                                className={`px-3 py-2 rounded-xl border text-xs font-bold transition-all ${frontDeskAction === "admission" ? "border-slate-300 bg-slate-100 text-slate-800" : "border-gray-100 bg-white text-gray-400 hover:border-gray-200"}`}>
                                🛏 Admission
                            </button>
                        </div>

                        {frontDeskAction === "admission" ? (
                            <>
                                <div className="grid grid-cols-2 gap-3">
                                    <div>
                                        <FieldLabel>Admission type</FieldLabel>
                                        <select value={admissionType} onChange={(e) => setAdmissionType(e.target.value)} className={inputCls}>
                                            <option value="ward">Ward</option>
                                            <option value="surgical">Surgical</option>
                                            <option value="icu">ICU / HDU</option>
                                            <option value="maternity">Maternity</option>
                                        </select>
                                    </div>
                                    <div>
                                        <FieldLabel>Urgency</FieldLabel>
                                        <select value={admissionUrgency} onChange={(e) => setAdmissionUrgency(e.target.value)} className={inputCls}>
                                            <option value="routine">Routine</option>
                                            <option value="urgent">Urgent</option>
                                            <option value="emergency">Emergency</option>
                                        </select>
                                    </div>
                                </div>
                                <div>
                                    <FieldLabel>Ward / unit (optional)</FieldLabel>
                                    <input value={ward} onChange={(e) => setWard(e.target.value)} placeholder="e.g. Maternity Ward B" className={inputCls} />
                                </div>
                                <div>
                                    <FieldLabel>Clinical indication *</FieldLabel>
                                    <textarea rows={2} value={indication} onChange={(e) => setIndication(e.target.value)}
                                        placeholder="Reason for admission…"
                                        className={`${inputCls} h-auto py-2 resize-none`} />
                                </div>
                            </>
                        ) : (
                            <p className="text-[11px] text-slate-500 bg-slate-50 rounded-xl px-3 py-2.5 border border-slate-100">
                                The patient will be handed to <strong>Front Desk</strong> to coordinate pending services, confirm whether payment is due, and discharge only when work is complete. No bill is created just to record no payment due.
                            </p>
                        )}

                        <div>
                            <FieldLabel>Notes for front desk</FieldLabel>
                            <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
                                placeholder="Special instructions…"
                                className={`${inputCls} h-auto py-2 resize-none`} />
                        </div>
                    </div>
                )}

                {/* Nurse */}
                {destination === "nurse" && (
                    <div className="rounded-xl border border-teal-200 bg-white p-3 space-y-2.5">
                        <p className="text-[10px] font-black uppercase tracking-widest text-teal-600">Nursing instructions</p>
                        <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)}
                            placeholder="e.g. IV fluids, wound dressing, observations…"
                            className={`${inputCls} h-auto py-2 resize-none`} />
                    </div>
                )}

                {destination && (
                    <button type="submit" disabled={!canSubmit || isPending}
                        className="w-full flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-bold text-xs rounded-xl py-3 transition-colors">
                        {isPending ? <><Loader2 size={14} className="animate-spin" /> {destination === "medication" ? "Saving medication…" : "Routing…"}</>
                            : <><Send size={13} /> {destination === "medication" ? (effectiveFulfillment === "pharmacy" ? "Send to Pharmacist" : "Save Medication") : "Route Patient Now"}</>}
                    </button>
                )}
            </form>
        </div>
    );
}
