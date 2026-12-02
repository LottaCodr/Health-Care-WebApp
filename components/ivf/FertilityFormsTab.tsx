"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
    CalendarDays, CheckCircle2, ClipboardList, FileText, FlaskConical,
    HeartPulse, Loader2, Save, Search, UserRound,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { UserRole } from "@/types/models";
import type { IVFCycle } from "@/types/ivf";
import { displayHospitalNumber } from "@/lib/hospital-number";
import {
    listFertilityForms,
    saveFertilityForm,
    type FertilityFormRecord,
    type FertilityFormType,
} from "@/lib/services/fertility-forms.service";

// ─── Role → Visible Forms ─────────────────────────────────────────────────────

interface FormDefinition {
    type: FertilityFormType;
    title: string;
    shortTitle: string;
    subtitle: string;
    ownerBadge: string;
    icon: React.ElementType;
    allowedRoles: UserRole[];
}

const ALL_FORMS: FormDefinition[] = [
    {
        type: "infertility_history",
        title: "Infertility History Form",
        shortTitle: "Infertility History",
        subtitle: "Personal & partner details, female reproductive/medical history, prior evaluations, and male partner history.",
        ownerBadge: "Doctor · Lab · Intake",
        icon: ClipboardList,
        allowedRoles: [UserRole.Admin, UserRole.Doctor, UserRole.LabTechnician, UserRole.FrontDesk],
    },
    {
        type: "protocol_calendar",
        title: "Long & Short Protocol Calendar",
        shortTitle: "Long & Short Protocol",
        subtitle: "Ovarian stimulation cycle calendar (OCP, Zoladex, Day 1–13 Menotrophin IU, USS Right/Left Ovary & ET, Trigger, OPU, ET).",
        ownerBadge: "Nurse · Doctor",
        icon: CalendarDays,
        allowedRoles: [UserRole.Admin, UserRole.Doctor, UserRole.Nurse],
    },
    {
        type: "ivf_lab",
        title: "IVF Laboratory Form",
        shortTitle: "IVF Laboratory",
        subtitle: "Serology, Andrology pre/post-prep, sperm cryo, oocyte retrieval, ICSI/IVF, Day 1 PN check, Day 5 Gardner grading, ET, cryo & PGT.",
        ownerBadge: "Lab Scientist · Doctor",
        icon: FlaskConical,
        allowedRoles: [UserRole.Admin, UserRole.Doctor, UserRole.LabTechnician],
    },
    {
        type: "post_embryo_transfer",
        title: "Post-Embryo Transfer Form",
        shortTitle: "Post-Embryo Transfer",
        subtitle: "Luteal medication prescription, 14-day compliance log, symptom monitoring, Beta-hCG pregnancy test result & doctor's review.",
        ownerBadge: "Lab · Nurse · Doctor",
        icon: HeartPulse,
        allowedRoles: [UserRole.Admin, UserRole.Doctor, UserRole.LabTechnician, UserRole.Nurse],
    },
];

const PROTOCOL_DAYS = [
    { key: "ocp_start", label: "OCP Start", instruction: "" },
    { key: "ocp_stop", label: "OCP Stop", instruction: "" },
    { key: "zoladex", label: "Zoladex 3.6mg (Long)", instruction: "Subcut given on Day 21 of previous menses" },
    { key: "day_1", label: "Day 1", instruction: "Notify team nurse on cycle day one of menses" },
    { key: "day_2", label: "Day 2", instruction: "USS (Right Ovary, Left Ovary, ET)" },
    { key: "day_3", label: "Day 3", instruction: "" },
    { key: "day_4", label: "Day 4", instruction: "" },
    { key: "day_5", label: "Day 5", instruction: "USS periodically & adjust Menotrophin/FSH dosage" },
    { key: "day_6", label: "Day 6", instruction: "" },
    { key: "day_7", label: "Day 7", instruction: "USS + Antagonist (Cetrotide) if lead follicle >= 14mm" },
    { key: "day_8", label: "Day 8", instruction: "" },
    { key: "day_9", label: "Day 9", instruction: "" },
    { key: "day_10", label: "Day 10", instruction: "USS (Right Ovary, Left Ovary, ET)" },
    { key: "day_11", label: "Day 11", instruction: "" },
    { key: "day_12", label: "Day 12", instruction: "" },
    { key: "day_13", label: "Day 13", instruction: "" },
    { key: "trigger", label: "HCG Trigger", instruction: "Follicles ready — HCG 5,000 IU / 10,000 IU" },
    { key: "opu", label: "Egg Retrieval", instruction: "36 hours after trigger; begin progesterone & estrogen" },
    { key: "et", label: "Embryo Transfer", instruction: "Day 3 or Day 5 after egg retrieval" },
    { key: "preg_test", label: "Pregnancy Test", instruction: "2 weeks after egg retrieval" },
];

const POST_ET_MEDS = [
    "Cyclogest",
    "Duphaston",
    "Gestone",
    "Prognova",
    "Folic Acid",
    "Antibiotics",
    "Aspirin",
    "Clexane",
];

const POST_ET_SYMPTOMS = [
    "Abdominal pain",
    "Vaginal bleeding",
    "Spotting",
    "Breast tenderness",
    "Nausea",
    "Vomiting",
    "Fever",
    "Injection site reaction",
];

// ─── Small Field Helpers ──────────────────────────────────────────────────────

function SectionHeading({ title, subtitle }: { title: string; subtitle?: string }) {
    return (
        <div className="border-b border-gray-100 pb-2 pt-3">
            <h4 className="text-xs font-black uppercase tracking-wider text-teal-800">{title}</h4>
            {subtitle && <p className="text-[11px] text-gray-400 mt-0.5">{subtitle}</p>}
        </div>
    );
}

function Field({
    label,
    value,
    onChange,
    type = "text",
    placeholder,
}: {
    label: string;
    value: string;
    onChange: (v: string) => void;
    type?: string;
    placeholder?: string;
}) {
    return (
        <label className="block space-y-1">
            <span className="text-[11px] font-semibold text-gray-600">{label}</span>
            <Input
                type={type}
                value={value ?? ""}
                onChange={(e) => onChange(e.target.value)}
                placeholder={placeholder}
                className="h-9 rounded-xl text-xs"
            />
        </label>
    );
}

function SelectField({
    label,
    value,
    onChange,
    options,
}: {
    label: string;
    value: string;
    onChange: (v: string) => void;
    options: string[];
}) {
    return (
        <label className="block space-y-1">
            <span className="text-[11px] font-semibold text-gray-600">{label}</span>
            <select
                value={value ?? ""}
                onChange={(e) => onChange(e.target.value)}
                className="w-full h-9 rounded-xl border border-input bg-background px-3 text-xs focus:outline-none focus:ring-2 focus:ring-teal-500/20"
            >
                <option value="">Select…</option>
                {options.map((opt) => (
                    <option key={opt} value={opt}>
                        {opt}
                    </option>
                ))}
            </select>
        </label>
    );
}

// ─── Main Component ───────────────────────────────────────────────────────────

export default function FertilityFormsTab({
    cycles,
    currentRole,
}: {
    cycles: IVFCycle[];
    currentRole: UserRole | "" | null;
}) {
    const visibleForms = useMemo(
        () => ALL_FORMS.filter((f) => Boolean(currentRole) && f.allowedRoles.includes(currentRole as UserRole)),
        [currentRole]
    );

    const [selectedCycleId, setSelectedCycleId] = useState<string>(cycles[0]?.id ?? "");
    const [cycleFilter, setCycleFilter] = useState("");
    const [activeFormType, setActiveFormType] = useState<FertilityFormType>(
        visibleForms[0]?.type ?? "infertility_history"
    );
    const [records, setRecords] = useState<FertilityFormRecord[]>([]);
    const [loadingRecords, setLoadingRecords] = useState(false);
    const [saving, setSaving] = useState(false);
    const [formData, setFormData] = useState<Record<string, any>>({});

    const selectedCycle = useMemo(
        () => cycles.find((c) => c.id === selectedCycleId) ?? cycles[0] ?? null,
        [cycles, selectedCycleId]
    );

    const filteredCycles = useMemo(() => {
        const q = cycleFilter.trim().toLowerCase();
        if (!q) return cycles;
        return cycles.filter((c) =>
            [c.patient?.name, c.patient?.hospital_number, c.partner?.name]
                .filter(Boolean)
                .join(" ")
                .toLowerCase()
                .includes(q)
        );
    }, [cycles, cycleFilter]);

    useEffect(() => {
        if (!visibleForms.some((f) => f.type === activeFormType) && visibleForms[0]) {
            setActiveFormType(visibleForms[0].type);
        }
    }, [visibleForms, activeFormType]);

    useEffect(() => {
        if (!selectedCycle?.patient_id) {
            setRecords([]);
            return;
        }
        let cancelled = false;
        setLoadingRecords(true);
        listFertilityForms(selectedCycle.patient_id)
            .then((rows) => {
                if (!cancelled) setRecords(rows);
            })
            .finally(() => {
                if (!cancelled) setLoadingRecords(false);
            });
        return () => {
            cancelled = true;
        };
    }, [selectedCycle?.patient_id]);

    const currentRecord = useMemo(
        () => records.find((r) => r.form_type === activeFormType) ?? null,
        [records, activeFormType]
    );

    useEffect(() => {
        if (currentRecord?.payload) {
            setFormData(currentRecord.payload);
        } else {
            setFormData({
                patient_name: selectedCycle?.patient?.name ?? "",
                hospital_number: selectedCycle?.patient?.hospital_number ?? "",
                dob: selectedCycle?.patient?.birth_date ?? "",
                partner_name: selectedCycle?.partner?.name ?? "",
                cycle_number: selectedCycle?.cycle_number ? String(selectedCycle.cycle_number) : "",
            });
        }
    }, [currentRecord, activeFormType, selectedCycle]);

    const setVal = (key: string, value: any) =>
        setFormData((prev) => ({ ...prev, [key]: value }));

    const toggleInArray = (key: string, item: string) => {
        setFormData((prev) => {
            const arr: string[] = Array.isArray(prev[key]) ? prev[key] : [];
            return {
                ...prev,
                [key]: arr.includes(item) ? arr.filter((x) => x !== item) : [...arr, item],
            };
        });
    };

    async function handleSave(status: "draft" | "completed" = "completed") {
        if (!selectedCycle?.patient_id) {
            toast.error("Please select a patient cycle first.");
            return;
        }
        setSaving(true);
        try {
            const res = await saveFertilityForm({
                id: currentRecord?.id,
                patient_id: selectedCycle.patient_id,
                cycle_id: selectedCycle.id,
                form_type: activeFormType,
                status,
                payload: formData,
            });
            if (!res.ok) {
                toast.error(res.message);
                return;
            }
            setRecords((prev) => {
                const rest = prev.filter((r) => r.id !== res.record.id);
                return [res.record, ...rest];
            });
            toast.success(status === "draft" ? "Draft saved." : "Fertility clinic form saved.");
        } finally {
            setSaving(false);
        }
    }

    const activeFormMeta = visibleForms.find((f) => f.type === activeFormType) ?? visibleForms[0];

    if (!visibleForms.length) {
        return (
            <div className="rounded-3xl border border-gray-100 bg-white p-10 text-center text-xs text-gray-500">
                No Fertility Clinic forms are assigned to your current role.
            </div>
        );
    }

    return (
        <div className="space-y-4">
            {/* Patient / Cycle Selector */}
            <section className="rounded-3xl border border-gray-100 bg-white p-4 sm:p-5 shadow-sm">
                <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                    <div>
                        <p className="text-[10px] font-black uppercase tracking-[0.16em] text-teal-700">
                            Patient & Cycle Context
                        </p>
                        <h2 className="text-sm font-black text-gray-900 mt-0.5">
                            Select a Fertility Clinic patient to fill or review clinical forms
                        </h2>
                    </div>
                    <div className="flex flex-col sm:flex-row gap-2 w-full md:w-auto">
                        <div className="relative sm:w-52">
                            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                            <Input
                                value={cycleFilter}
                                onChange={(e) => setCycleFilter(e.target.value)}
                                placeholder="Filter patient…"
                                className="h-9 pl-8 rounded-xl text-xs"
                            />
                        </div>
                        <select
                            value={selectedCycle?.id ?? ""}
                            onChange={(e) => setSelectedCycleId(e.target.value)}
                            className="h-9 rounded-xl border border-input bg-background px-3 text-xs font-semibold text-gray-800 sm:w-72"
                        >
                            {filteredCycles.length === 0 ? (
                                <option value="">No registered fertility cycles</option>
                            ) : (
                                filteredCycles.map((c) => (
                                    <option key={c.id} value={c.id}>
                                        {c.patient?.name ?? "Patient"} ({displayHospitalNumber(c.patient?.hospital_number)}) — Cycle #{c.cycle_number}
                                    </option>
                                ))
                            )}
                        </select>
                    </div>
                </div>
            </section>

            {/* Role-filtered Form Switcher */}
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                {visibleForms.map((form) => {
                    const Icon = form.icon;
                    const isActive = activeFormType === form.type;
                    const saved = records.find((r) => r.form_type === form.type);
                    return (
                        <button
                            key={form.type}
                            type="button"
                            onClick={() => setActiveFormType(form.type)}
                            className={`text-left rounded-2xl border p-4 transition-all ${
                                isActive
                                    ? "border-teal-500 bg-teal-50/40 ring-2 ring-teal-500/20 shadow-sm"
                                    : "border-gray-200/80 bg-white hover:border-teal-300"
                            }`}
                        >
                            <div className="flex items-start justify-between gap-2">
                                <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                                    isActive ? "bg-teal-600 text-white" : "bg-teal-50 text-teal-700"
                                }`}>
                                    <Icon size={16} />
                                </div>
                                {saved ? (
                                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[10px] font-bold text-emerald-700">
                                        <CheckCircle2 size={10} /> Saved
                                    </span>
                                ) : (
                                    <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold text-gray-500">
                                        {form.ownerBadge}
                                    </span>
                                )}
                            </div>
                            <p className="mt-3 text-xs font-black text-gray-900">{form.shortTitle}</p>
                            <p className="mt-1 text-[11px] text-gray-500 line-clamp-2">{form.subtitle}</p>
                        </button>
                    );
                })}
            </div>

            {/* Active Form Editor */}
            {!selectedCycle ? (
                <div className="rounded-3xl border border-dashed border-gray-200 bg-white p-10 text-center text-xs text-gray-500">
                    Register a Fertility Clinic cycle first to attach and save clinical forms.
                </div>
            ) : (
                <section className="rounded-3xl border border-gray-100 bg-white shadow-sm overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 bg-slate-50/60">
                        <div className="flex items-center gap-3">
                            <div className="w-9 h-9 rounded-xl bg-teal-600 text-white flex items-center justify-center">
                                <FileText size={16} />
                            </div>
                            <div>
                                <h3 className="text-sm font-black text-gray-900">{activeFormMeta?.title}</h3>
                                <p className="text-[11px] text-gray-500 flex items-center gap-1.5">
                                    <UserRound size={11} />
                                    {selectedCycle.patient?.name} · {displayHospitalNumber(selectedCycle.patient?.hospital_number)} · Cycle #{selectedCycle.cycle_number}
                                </p>
                            </div>
                        </div>
                        <div className="flex items-center gap-2">
                            <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={saving}
                                onClick={() => handleSave("draft")}
                                className="rounded-xl text-xs"
                            >
                                Save Draft
                            </Button>
                            <Button
                                type="button"
                                size="sm"
                                disabled={saving}
                                onClick={() => handleSave("completed")}
                                className="gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs"
                            >
                                {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
                                Save Form
                            </Button>
                        </div>
                    </div>

                    {loadingRecords ? (
                        <div className="p-10 text-center text-xs text-gray-400">Loading saved form data…</div>
                    ) : (
                        <div className="p-5 space-y-5">
                            {/* ═══ FORM 1: INFERTILITY HISTORY FORM ═══ */}
                            {activeFormType === "infertility_history" && (
                                <div className="space-y-5">
                                    <SectionHeading title="Part I: Personal & Partner Information" />
                                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                                        <Field label="Female Partner Name" value={formData.patient_name ?? ""} onChange={(v) => setVal("patient_name", v)} />
                                        <Field label="DOB" type="date" value={formData.dob ?? ""} onChange={(v) => setVal("dob", v)} />
                                        <Field label="Occupation" value={formData.occupation ?? ""} onChange={(v) => setVal("occupation", v)} />
                                        <SelectField label="Marital Status" value={formData.marital_status ?? ""} onChange={(v) => setVal("marital_status", v)} options={["Married", "Single", "Divorced", "Other"]} />
                                        <Field label="Spouse / Male Partner Name" value={formData.partner_name ?? ""} onChange={(v) => setVal("partner_name", v)} />
                                        <Field label="Partner Occupation" value={formData.partner_occupation ?? ""} onChange={(v) => setVal("partner_occupation", v)} />
                                        <Field label="Referring OB/GYN / Source" value={formData.referral_source ?? ""} onChange={(v) => setVal("referral_source", v)} />
                                        <SelectField label="Reason for Visit" value={formData.reason_for_visit ?? ""} onChange={(v) => setVal("reason_for_visit", v)} options={["Infertility Evaluation / Counseling", "Intrauterine Insemination (IUI)", "In-vitro Fertilization (IVF)", "Other"]} />
                                        <Field label="Duration of Unprotected Intercourse (months)" value={formData.unprotected_months ?? ""} onChange={(v) => setVal("unprotected_months", v)} />
                                    </div>

                                    <SectionHeading title="Part II: Female Reproductive, Menstrual & Medical History" />
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        <Field label="Total Pregnancies" value={formData.total_pregnancies ?? ""} onChange={(v) => setVal("total_pregnancies", v)} />
                                        <Field label="Miscarriages (<20 wks)" value={formData.miscarriages ?? ""} onChange={(v) => setVal("miscarriages", v)} />
                                        <Field label="Ectopic Pregnancies" value={formData.ectopic_pregnancies ?? ""} onChange={(v) => setVal("ectopic_pregnancies", v)} />
                                        <Field label="Caesarean Sections" value={formData.c_sections ?? ""} onChange={(v) => setVal("c_sections", v)} />
                                        <SelectField label="Cycle Pattern" value={formData.cycle_pattern ?? ""} onChange={(v) => setVal("cycle_pattern", v)} options={["Regular", "Irregular", "Heavy", "Light", "Spotting", "Amenorrhea"]} />
                                        <Field label="Cycle Length (days)" value={formData.cycle_length ?? ""} onChange={(v) => setVal("cycle_length", v)} />
                                        <Field label="Duration of Flow (days)" value={formData.flow_duration ?? ""} onChange={(v) => setVal("flow_duration", v)} />
                                        <Field label="Stress Level (1–10)" value={formData.stress_level ?? ""} onChange={(v) => setVal("stress_level", v)} />
                                    </div>

                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                        <label className="block space-y-1">
                                            <span className="text-[11px] font-semibold text-gray-600">Prior Investigations (AMH, FSH, Prolactin, HSG, Laparoscopy, Hysteroscopy)</span>
                                            <Textarea rows={3} value={formData.prior_investigations ?? ""} onChange={(e) => setVal("prior_investigations", e.target.value)} className="rounded-xl text-xs" placeholder="Dates & Normal/Abnormal results…" />
                                        </label>
                                        <label className="block space-y-1">
                                            <span className="text-[11px] font-semibold text-gray-600">Prior Fertility Treatments (IUI, Clomiphene, IVF/FET Cycles & Outcomes)</span>
                                            <Textarea rows={3} value={formData.prior_treatments ?? ""} onChange={(e) => setVal("prior_treatments", e.target.value)} className="rounded-xl text-xs" placeholder="Cycles, eggs retrieved, transferred, frozen, outcome…" />
                                        </label>
                                    </div>

                                    <SectionHeading title="Part III: Male Partner Medical History" />
                                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                                        <SelectField label="Urologist Review?" value={formData.male_urologist ?? ""} onChange={(v) => setVal("male_urologist", v)} options={["Yes", "No"]} />
                                        <SelectField label="Prior Semen Analysis?" value={formData.male_semen_analysis ?? ""} onChange={(v) => setVal("male_semen_analysis", v)} options={["Yes", "No"]} />
                                        <SelectField label="Erectile / Ejaculation Issues?" value={formData.male_erectile_issues ?? ""} onChange={(v) => setVal("male_erectile_issues", v)} options={["Yes", "No"]} />
                                        <SelectField label="Vasectomy / Varicocele / Hernia Surgery?" value={formData.male_surgery ?? ""} onChange={(v) => setVal("male_surgery", v)} options={["Yes", "No"]} />
                                        <Field label="Male Lifestyle (Smoking / Alcohol / Drugs)" value={formData.male_lifestyle ?? ""} onChange={(v) => setVal("male_lifestyle", v)} />
                                        <Field label="Reviewing Physician & Date" value={formData.physician_signature ?? ""} onChange={(v) => setVal("physician_signature", v)} />
                                    </div>
                                </div>
                            )}

                            {/* ═══ FORM 2: LONG & SHORT PROTOCOL CALENDAR ═══ */}
                            {activeFormType === "protocol_calendar" && (
                                <div className="space-y-4">
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                        <div className="flex items-center gap-2">
                                            {(["Short Protocol", "Long Protocol"] as const).map((proto) => (
                                                <button
                                                    key={proto}
                                                    type="button"
                                                    onClick={() => setVal("protocol_type", proto)}
                                                    className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-all ${
                                                        (formData.protocol_type ?? "Short Protocol") === proto
                                                            ? "bg-teal-600 text-white border-teal-600 shadow-xs"
                                                            : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50"
                                                    }`}
                                                >
                                                    {proto}
                                                </button>
                                            ))}
                                        </div>
                                        <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 px-3 py-1.5 rounded-xl">
                                            If period (Day 1 full flow) starts after 5pm, call nurse the next day.
                                        </p>
                                    </div>

                                    <div className="overflow-x-auto rounded-2xl border border-gray-200">
                                        <table className="w-full min-w-[780px] text-left text-xs">
                                            <thead className="bg-gray-50 text-[10px] font-black uppercase tracking-wider text-gray-500">
                                                <tr>
                                                    <th className="px-3 py-2.5 w-36">Cycle Day</th>
                                                    <th className="px-3 py-2.5 w-36">Date</th>
                                                    <th className="px-3 py-2.5">Instruction / Notes</th>
                                                    <th className="px-3 py-2.5 w-56">USS (Right / Left Ovary / ET)</th>
                                                    <th className="px-3 py-2.5 w-48">Medications (Menotrophin IU / HCG)</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-gray-100">
                                                {PROTOCOL_DAYS.filter(
                                                    (d) => d.key !== "zoladex" || (formData.protocol_type ?? "Short Protocol") === "Long Protocol"
                                                ).map((row) => {
                                                    const rowData = formData.calendar?.[row.key] ?? {};
                                                    const updateRow = (field: string, val: string) =>
                                                        setVal("calendar", {
                                                            ...(formData.calendar ?? {}),
                                                            [row.key]: { ...rowData, [field]: val },
                                                        });
                                                    return (
                                                        <tr key={row.key} className="hover:bg-gray-50/50">
                                                            <td className="px-3 py-2 font-bold text-gray-800">{row.label}</td>
                                                            <td className="px-3 py-2">
                                                                <Input
                                                                    type="date"
                                                                    value={rowData.date ?? ""}
                                                                    onChange={(e) => updateRow("date", e.target.value)}
                                                                    className="h-8 text-xs rounded-lg"
                                                                />
                                                            </td>
                                                            <td className="px-3 py-2 text-[11px] text-gray-500">
                                                                {row.instruction || (
                                                                    <Input
                                                                        value={rowData.note ?? ""}
                                                                        onChange={(e) => updateRow("note", e.target.value)}
                                                                        placeholder="Nurse note…"
                                                                        className="h-8 text-xs rounded-lg"
                                                                    />
                                                                )}
                                                            </td>
                                                            <td className="px-3 py-2">
                                                                <Input
                                                                    value={rowData.uss ?? ""}
                                                                    onChange={(e) => updateRow("uss", e.target.value)}
                                                                    placeholder="R: __ / L: __ / ET: __"
                                                                    className="h-8 text-xs rounded-lg"
                                                                />
                                                            </td>
                                                            <td className="px-3 py-2">
                                                                <Input
                                                                    value={rowData.meds ?? ""}
                                                                    onChange={(e) => updateRow("meds", e.target.value)}
                                                                    placeholder="e.g. 225 IU Menotrophin"
                                                                    className="h-8 text-xs rounded-lg"
                                                                />
                                                            </td>
                                                        </tr>
                                                    );
                                                })}
                                            </tbody>
                                        </table>
                                    </div>
                                </div>
                            )}

                            {/* ═══ FORM 3: IVF LABORATORY FORM ═══ */}
                            {activeFormType === "ivf_lab" && (
                                <div className="space-y-5">
                                    <SectionHeading title="Cycle & Serology Screening" />
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        <SelectField label="Cycle Type" value={formData.cycle_type ?? ""} onChange={(v) => setVal("cycle_type", v)} options={["Fresh", "Frozen", "Donor"]} />
                                        <Field label="Type of Procedure" value={formData.procedure_type ?? ""} onChange={(v) => setVal("procedure_type", v)} placeholder="IVF / ICSI" />
                                        <Field label="Blood Group" value={formData.blood_group ?? ""} onChange={(v) => setVal("blood_group", v)} />
                                        <Field label="Genotype" value={formData.genotype ?? ""} onChange={(v) => setVal("genotype", v)} />
                                        <SelectField label="HIV" value={formData.hiv ?? ""} onChange={(v) => setVal("hiv", v)} options={["Negative", "Positive"]} />
                                        <SelectField label="HCV" value={formData.hcv ?? ""} onChange={(v) => setVal("hcv", v)} options={["Negative", "Positive"]} />
                                        <SelectField label="HBsAg" value={formData.hbsag ?? ""} onChange={(v) => setVal("hbsag", v)} options={["Negative", "Positive"]} />
                                        <SelectField label="VDRL" value={formData.vdrl ?? ""} onChange={(v) => setVal("vdrl", v)} options={["Negative", "Positive"]} />
                                    </div>

                                    <SectionHeading title="Andrology — Semen Analysis & Sperm Preparation" />
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        <SelectField label="Semen Source" value={formData.semen_source ?? ""} onChange={(v) => setVal("semen_source", v)} options={["Husband", "Donor", "Surgically Retrieved (PESA/TESA/TESE)"]} />
                                        <Field label="Volume (ml) / pH" value={formData.semen_volume_ph ?? ""} onChange={(v) => setVal("semen_volume_ph", v)} />
                                        <Field label="Pre-Prep Conc. (M/ml)" value={formData.pre_conc ?? ""} onChange={(v) => setVal("pre_conc", v)} />
                                        <Field label="Pre-Prep Prog. Motility (%)" value={formData.pre_motility ?? ""} onChange={(v) => setVal("pre_motility", v)} />
                                        <SelectField label="Prep Method" value={formData.prep_method ?? ""} onChange={(v) => setVal("prep_method", v)} options={["Density Gradient", "Swim-up", "Simple Wash", "Other"]} />
                                        <Field label="Post-Prep Conc. / Motility" value={formData.post_prep ?? ""} onChange={(v) => setVal("post_prep", v)} />
                                        <SelectField label="Suitability" value={formData.suitability ?? ""} onChange={(v) => setVal("suitability", v)} options={["Suitable for IVF", "Suitable for ICSI", "Not Suitable"]} />
                                        <SelectField label="Sperm Frozen?" value={formData.sperm_frozen ?? ""} onChange={(v) => setVal("sperm_frozen", v)} options={["No", "Yes - Vitrification", "Yes - Slow Freezing"]} />
                                    </div>

                                    <SectionHeading title="Oocyte Retrieval, Insemination & Day 1–5 Embryology (Gardner System)" />
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        <SelectField label="Trigger Used" value={formData.trigger_used ?? ""} onChange={(v) => setVal("trigger_used", v)} options={["hCG", "GnRH Agonist", "Dual Trigger"]} />
                                        <Field label="Oocytes Retrieved" value={formData.oocytes_retrieved ?? ""} onChange={(v) => setVal("oocytes_retrieved", v)} />
                                        <Field label="MII / MI / GV" value={formData.oocyte_maturity ?? ""} onChange={(v) => setVal("oocyte_maturity", v)} placeholder="e.g. 8 MII / 2 MI / 1 GV" />
                                        <SelectField label="Insemination Type" value={formData.insemination_type ?? ""} onChange={(v) => setVal("insemination_type", v)} options={["ICSI", "Conventional"]} />
                                        <Field label="Day 1 Fertilized (2PN)" value={formData.day1_fertilized ?? ""} onChange={(v) => setVal("day1_fertilized", v)} />
                                        <Field label="Day 3 Embryos" value={formData.day3_embryos ?? ""} onChange={(v) => setVal("day3_embryos", v)} />
                                        <Field label="Day 5 Blastocysts (Gardner)" value={formData.day5_blastocysts ?? ""} onChange={(v) => setVal("day5_blastocysts", v)} />
                                        <SelectField label="PGT Performed?" value={formData.pgt_performed ?? ""} onChange={(v) => setVal("pgt_performed", v)} options={["No", "PGT-A", "PGT-M", "PGT-SR"]} />
                                    </div>

                                    <SectionHeading title="Embryo Transfer, Cryopreservation & Final Outcome Summary" />
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        <Field label="Date of Transfer" type="date" value={formData.transfer_date ?? ""} onChange={(v) => setVal("transfer_date", v)} />
                                        <SelectField label="Day of Transfer" value={formData.transfer_day ?? ""} onChange={(v) => setVal("transfer_day", v)} options={["Day 3", "Day 5"]} />
                                        <Field label="Embryos Transferred" value={formData.embryos_transferred ?? ""} onChange={(v) => setVal("embryos_transferred", v)} />
                                        <Field label="Embryos Frozen" value={formData.embryos_frozen ?? ""} onChange={(v) => setVal("embryos_frozen", v)} />
                                        <Field label="Embryos Discarded" value={formData.embryos_discarded ?? ""} onChange={(v) => setVal("embryos_discarded", v)} />
                                        <Field label="Catheter Used / Blood?" value={formData.catheter ?? ""} onChange={(v) => setVal("catheter", v)} />
                                        <Field label="Embryologist" value={formData.embryologist ?? ""} onChange={(v) => setVal("embryologist", v)} />
                                        <Field label="IVF Consultant" value={formData.consultant ?? ""} onChange={(v) => setVal("consultant", v)} />
                                    </div>
                                </div>
                            )}

                            {/* ═══ FORM 4: POST-EMBRYO TRANSFER FORM ═══ */}
                            {activeFormType === "post_embryo_transfer" && (
                                <div className="space-y-5">
                                    <SectionHeading title="Section A: Patient & Transfer Details" />
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        <SelectField label="Patient Category" value={formData.patient_category ?? ""} onChange={(v) => setVal("patient_category", v)} options={["Client", "Surrogate"]} />
                                        <Field label="Embryo Transfer Date" type="date" value={formData.et_date ?? ""} onChange={(v) => setVal("et_date", v)} />
                                        <SelectField label="Day of Transfer" value={formData.et_day ?? ""} onChange={(v) => setVal("et_day", v)} options={["Day 3", "Day 5"]} />
                                        <Field label="Embryos Transferred & Quality" value={formData.et_quality ?? ""} onChange={(v) => setVal("et_quality", v)} placeholder="e.g. 2 (4AA, 4AB)" />
                                    </div>

                                    <SectionHeading title="Section B: Post-Transfer Medication Prescription" />
                                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                                        {POST_ET_MEDS.map((med) => (
                                            <Field
                                                key={med}
                                                label={med}
                                                value={formData.meds?.[med] ?? ""}
                                                onChange={(v) => setVal("meds", { ...(formData.meds ?? {}), [med]: v })}
                                                placeholder="Dose / Route / Freq"
                                            />
                                        ))}
                                    </div>

                                    <SectionHeading title="Section D: Symptom Monitoring" />
                                    <div className="flex flex-wrap gap-2">
                                        {POST_ET_SYMPTOMS.map((sym) => {
                                            const checked = (formData.symptoms ?? []).includes(sym);
                                            return (
                                                <button
                                                    key={sym}
                                                    type="button"
                                                    onClick={() => toggleInArray("symptoms", sym)}
                                                    className={`px-3 py-1.5 rounded-xl text-xs font-semibold border transition-all ${
                                                        checked
                                                            ? "bg-red-50 text-red-700 border-red-300"
                                                            : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50"
                                                    }`}
                                                >
                                                    {checked ? "✓ " : ""}{sym}
                                                </button>
                                            );
                                        })}
                                    </div>

                                    <SectionHeading title="Section E & F: Pregnancy Test Result & Doctor's Review" />
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                        <Field label="Date of Test" type="date" value={formData.preg_test_date ?? ""} onChange={(v) => setVal("preg_test_date", v)} />
                                        <SelectField label="Test Type" value={formData.preg_test_type ?? ""} onChange={(v) => setVal("preg_test_type", v)} options={["Serum Beta hCG", "Urine Test"]} />
                                        <SelectField label="Result" value={formData.preg_test_result ?? ""} onChange={(v) => setVal("preg_test_result", v)} options={["Positive", "Negative"]} />
                                        <Field label="Beta hCG Value (IU/L)" value={formData.preg_test_value ?? ""} onChange={(v) => setVal("preg_test_value", v)} />
                                        <SelectField label="Doctor's Plan" value={formData.doctor_plan ?? ""} onChange={(v) => setVal("doctor_plan", v)} options={["Continue Medications", "Repeat Test", "Stop Medications"]} />
                                        <Field label="Consultant" value={formData.consultant_name ?? ""} onChange={(v) => setVal("consultant_name", v)} />
                                        <Field label="Embryologist" value={formData.embryologist_name ?? ""} onChange={(v) => setVal("embryologist_name", v)} />
                                        <Field label="Doctor Review Date" type="date" value={formData.review_date ?? ""} onChange={(v) => setVal("review_date", v)} />
                                    </div>
                                    <label className="block space-y-1">
                                        <span className="text-[11px] font-semibold text-gray-600">Doctor's Remarks</span>
                                        <Textarea rows={2} value={formData.remarks ?? ""} onChange={(e) => setVal("remarks", e.target.value)} className="rounded-xl text-xs" />
                                    </label>
                                </div>
                            )}
                        </div>
                    )}
                </section>
            )}
        </div>
    );
}
