"use client";

import { usePrescriptionsByPatient, useDrugInventory, useDispenseMedicationOrder } from "@/hooks/emr/use-emr";
import { useAuth } from "@/context/auth-provider";
import { toast } from "sonner";
import { AmendmentChip, RecordAmendmentControls } from "@/components/records";
import { useState } from "react";
import {
  Pill, Eye, DownloadCloud, ClipboardList,
  Clock, CheckCircle2, XCircle, Loader2,
} from "lucide-react";
import { downloadMedicationPrescription, previewMedicationPrescription } from "@/lib/utils/prescription-document";
import { isExternalMedication, isPharmacyWork, medicationFulfillmentLabel, medicationOrderErrors, externalMedicationReasonLabel } from "@/lib/utils/medication-fulfillment";

// ─── Status config ────────────────────────────────────────────────────────────

const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string; dot: string; icon: React.ElementType }> = {
  Active: { label: "Active", color: "text-green-700", bg: "bg-green-50", dot: "bg-green-500", icon: CheckCircle2 },
  Dispensed: { label: "Dispensed here", color: "text-violet-700", bg: "bg-violet-50", dot: "bg-violet-500", icon: CheckCircle2 },
  External: { label: "Outside purchase", color: "text-emerald-700", bg: "bg-emerald-50", dot: "bg-emerald-500", icon: CheckCircle2 },
  Completed: { label: "Completed", color: "text-blue-700", bg: "bg-blue-50", dot: "bg-blue-500", icon: Clock },
  Expired: { label: "Expired", color: "text-red-600", bg: "bg-red-50", dot: "bg-red-500", icon: XCircle },
};

function StatusBadge({ status }: { status: string }) {
  const cfg = STATUS_CONFIG[status] ?? { label: status, color: "text-gray-600", bg: "bg-gray-50", dot: "bg-gray-400", icon: Clock };
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold ${cfg.bg} ${cfg.color}`}>
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${cfg.dot}`} />
      {cfg.label}
    </span>
  );
}

// ─── Props ────────────────────────────────────────────────────────────────────

interface Props {
  patientId: string;
  patient?: { name?: string; hospital_number?: string; birth_date?: string };
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function PrescriptionHistory({ patientId, patient }: Props) {
  const { data: prescriptions, isLoading: loading, error } = usePrescriptionsByPatient(patientId);
  const { data: inventory = [] } = useDrugInventory();
  const { user } = useAuth();
  const role = user?.role?.toLowerCase();
  const canDispense = role === "doctor" || role === "pharmacist" || role === "admin";
  const [dispensingId, setDispensingId] = useState<string | null>(null);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const { mutateAsync: dispense } = useDispenseMedicationOrder();

  const handleDispense = async (rx: any) => {
      const id = rx.id ?? rx.$id;
      if (isExternalMedication(rx)) { toast.error("This is an outside prescription; it cannot be dispensed or billed by the hospital."); return; }
      const exact = inventory.filter((item) => item.drug_name.trim().toLowerCase() === String(rx.drug_name ?? rx.medication ?? "").trim().toLowerCase() && item.is_active !== false);
      const inventoryId = selections[id] ?? rx.inventory_item_id ?? (exact.length === 1 ? exact[0].id : undefined);
      const quantity = Number(quantities[id] ?? rx.quantity ?? 1);
      const issues = medicationOrderErrors({ drugName: String(rx.drug_name ?? rx.medication ?? ""), dosage: String(rx.dosage ?? "Legacy prescription"), fulfillment: "hospital", inventoryItemId: inventoryId, quantity }, inventory.find((item) => item.id === inventoryId));
      if (issues.length) { toast.error(issues[0]); return; }
      setDispensingId(id);
      try {
          const saved = await dispense({ id, inventoryItemId: inventoryId, quantity });
          toast.success(saved.price && saved.price > 0 ? "Drug dispensed. A pending hospital bill was recorded." : "Drug dispensed; no charge for a zero-priced catalog item.");
      } catch (err) {
          toast.error(err instanceof Error ? err.message : "Failed to dispense.");
      } finally {
          setDispensingId(null);
      }
  };

  // ── Loading ──
  if (loading) {
    return (
      <div className="bg-white rounded-3xl border border-gray-100 shadow-sm">
        <div className="flex items-center gap-3 px-6 py-5 border-b border-gray-50">
          <div className="w-8 h-8 rounded-xl bg-blue-50 flex items-center justify-center">
            <Pill size={15} className="text-blue-600" />
          </div>
          <div>
            <p className="text-sm font-bold text-gray-800">Prescription History</p>
            <p className="text-xs text-gray-400 mt-0.5">Records of all medications prescribed</p>
          </div>
        </div>
        <div className="flex items-center justify-center py-16 gap-3">
          <Loader2 size={18} className="text-blue-500 animate-spin" />
          <p className="text-sm text-gray-400 font-medium">Loading prescriptions...</p>
        </div>
      </div>
    );
  }

  // ── Error ──
  if (error) {
    return (
      <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-8 flex flex-col items-center gap-3">
        <div className="w-12 h-12 rounded-2xl bg-red-50 flex items-center justify-center">
          <XCircle size={22} className="text-red-500" />
        </div>
        <p className="text-sm font-semibold text-gray-600">Failed to load prescriptions</p>
      </div>
    );
  }

  // ── Empty ──
  if (!prescriptions?.length) {
    return (
      <div className="bg-white rounded-3xl border border-gray-100 shadow-sm">
        <div className="flex items-center gap-3 px-6 py-5 border-b border-gray-50">
          <div className="w-8 h-8 rounded-xl bg-blue-50 flex items-center justify-center">
            <Pill size={15} className="text-blue-600" />
          </div>
          <div>
            <p className="text-sm font-bold text-gray-800">Prescription History</p>
            <p className="text-xs text-gray-400 mt-0.5">Records of all medications prescribed</p>
          </div>
        </div>
        <div className="flex flex-col items-center justify-center py-16 gap-3">
          <div className="w-12 h-12 rounded-2xl bg-gray-50 border border-gray-100 flex items-center justify-center">
            <ClipboardList size={20} className="text-gray-300" />
          </div>
          <div className="text-center">
            <p className="text-sm font-semibold text-gray-500">No prescriptions yet</p>
            <p className="text-xs text-gray-400 mt-1">Prescribed medications will appear here</p>
          </div>
        </div>
      </div>
    );
  }

  // ── Data ──
  return (
    <div className="bg-white rounded-3xl border border-gray-100 shadow-sm overflow-hidden">

      {/* Header */}
      <div className="flex items-center justify-between px-6 py-5 border-b border-gray-50">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-xl bg-blue-50 flex items-center justify-center shrink-0">
            <Pill size={15} className="text-blue-600" />
          </div>
          <div>
            <p className="text-sm font-bold text-gray-800">Prescription History</p>
            <p className="text-xs text-gray-400 mt-0.5">Records of all medications prescribed</p>
          </div>
        </div>
        <span className="text-xs font-bold px-2.5 py-1 rounded-full bg-blue-50 text-blue-700 border border-blue-100">
          {prescriptions.length} record{prescriptions.length !== 1 ? "s" : ""}
        </span>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-50">
              {["Date", "Medication", "Dosage", "Route", "Duration", "Notes", "Hospital charge", "Status", ""].map((h) => (
                <th
                  key={h}
                  className="px-5 py-3 text-left text-[10px] font-black uppercase tracking-widest text-gray-400 whitespace-nowrap"
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {prescriptions.map((rx: any) => (
              <tr key={rx.id ?? rx.$id} className="group hover:bg-gray-50/60 transition-colors">
                <td className="px-5 py-3.5 text-xs text-gray-500 font-medium whitespace-nowrap">
                  {rx.date
                    ? new Date(rx.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })
                    : rx.created_at
                      ? new Date(rx.created_at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })
                      : "—"}
                </td>
                <td className="px-5 py-3.5">
                  <span className="text-sm font-semibold text-gray-800">
                    {rx.medication ?? rx.drug_name ?? rx.drugName ?? "—"}
                  </span>
                  <p className={`text-[10px] font-semibold mt-1 ${isExternalMedication(rx) ? "text-emerald-700" : "text-violet-700"}`}>{medicationFulfillmentLabel(rx)}</p>
                  {isExternalMedication(rx) && externalMedicationReasonLabel(rx.external_reason) && <p className="text-[10px] text-gray-500 mt-0.5">{externalMedicationReasonLabel(rx.external_reason)}</p>}
                  {rx.prescriber_name && <p className="text-[10px] text-gray-500 mt-0.5">Prescriber: {rx.prescriber_name}</p>}
                  {rx.quantity && <p className="text-[10px] text-gray-500 mt-0.5">Quantity: {rx.quantity}</p>}
                  {/* Clinical amendments stay window-controlled; legacy dispensing remains actionable. */}
                  <div className="mt-1">
                    <AmendmentChip
                      type="prescription"
                      row={rx}
                      actorId={user?.id ?? user?.$id}
                      authorName={rx.prescriber_name ?? rx.staffs?.name ?? rx.doctor_name ?? null}
                      compact
                    />
                  </div>
                </td>
                <td className="px-5 py-3.5 text-xs text-gray-600 font-medium whitespace-nowrap">
                  {rx.dosage ?? "—"}
                </td>
                <td className="px-5 py-3.5 text-xs text-gray-500 whitespace-nowrap">
                  {rx.route ?? "—"}
                </td>
                <td className="px-5 py-3.5 text-xs text-gray-500 whitespace-nowrap">
                  {rx.duration ?? "—"}
                </td>
                <td className="px-5 py-3.5 text-xs text-gray-400 max-w-[140px] truncate" title={rx.notes ?? rx.note ?? ""}>
                  {rx.notes ?? rx.note ?? "—"}
                </td>
                <td className="px-5 py-3.5 whitespace-nowrap">
                  {isExternalMedication(rx) ? (
                    <span className="text-xs font-semibold text-emerald-700">Not billed by hospital</span>
                  ) : rx.dispensed || String(rx.status ?? "").toLowerCase() === "dispensed" ? (
                    <span className="text-xs font-semibold text-gray-600">{new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", minimumFractionDigits: 0 }).format(rx.price ?? 0)}</span>
                  ) : (
                    <span className="text-xs text-gray-500">Catalog price at dispensing</span>
                  )}
                </td>
                <td className="px-5 py-3.5 whitespace-nowrap">
                  <StatusBadge status={isExternalMedication(rx) ? "External" : rx.dispensed ? "Dispensed" : rx.status ?? "Active"} />
                </td>
                <td className="px-5 py-3.5">
                  <div className="flex items-center gap-1 justify-end">
                    {canDispense && !rx.dispensed && !isExternalMedication(rx) && (isPharmacyWork(rx) || rx.fulfillment === "hospital") && (
                      <div className="flex flex-col gap-1 mr-1">
                        {!rx.inventory_item_id && inventory.filter((item) => item.drug_name.trim().toLowerCase() === String(rx.drug_name ?? rx.medication ?? "").trim().toLowerCase() && item.is_active !== false).length !== 1 && (
                          <select aria-label="Inventory drug" value={selections[rx.id ?? rx.$id] ?? ""} onChange={(e) => setSelections({ ...selections, [rx.id ?? rx.$id]: e.target.value })} className="w-36 rounded-lg border border-gray-200 px-1 py-1 text-[10px] text-gray-700">
                            <option value="">Select inventory drug</option>
                            {inventory.filter((item) => item.is_active !== false).map((item) => <option key={item.id} value={item.id}>{item.drug_name}{item.strength ? ` · ${item.strength}` : ""}{item.dosage_form ? ` · ${item.dosage_form}` : ""} ({item.quantity} {item.unit})</option>)}
                          </select>
                        )}
                        <input type="number" min="1" step="1" aria-label="Quantity to dispense" value={quantities[rx.id ?? rx.$id] ?? rx.quantity ?? 1} onChange={(e) => setQuantities({ ...quantities, [rx.id ?? rx.$id]: e.target.value })} className="w-20 rounded-lg border border-gray-200 px-2 py-1 text-xs" />
                        <button type="button" onClick={() => handleDispense(rx)} disabled={dispensingId === (rx.id ?? rx.$id)} className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-[10px] font-bold transition-colors disabled:opacity-50">
                          {dispensingId === (rx.id ?? rx.$id) ? <Loader2 size={11} className="animate-spin" /> : <CheckCircle2 size={11} />} Dispense
                        </button>
                      </div>
                    )}
                    <button
                      type="button" aria-label="View prescription" title="View printable prescription" onClick={() => previewMedicationPrescription(rx, patient)}
                      className="w-7 h-7 rounded-lg border border-gray-200 bg-white flex items-center justify-center text-gray-400 hover:text-blue-600 hover:border-blue-200 transition-colors"
                    >
                      <Eye size={13} />
                    </button>
                    <button
                      type="button" aria-label="Download prescription" title="Download prescription" onClick={() => downloadMedicationPrescription(rx, patient)}
                      className="w-7 h-7 rounded-lg border border-gray-200 bg-white flex items-center justify-center text-gray-400 hover:text-blue-600 hover:border-blue-200 transition-colors"
                    >
                      <DownloadCloud size={13} />
                    </button>
                    <RecordAmendmentControls
                      type="prescription"
                      id={rx.id ?? rx.$id}
                      row={rx}
                      patientId={patientId}
                      actorId={user?.id ?? user?.$id}
                      invalidateKeys={[["pharmacy"], ["prescriptions"]]}
                      hideChip
                      contextLine={`${rx.drug_name ?? "Prescription"}${rx.dosage ? ` · ${rx.dosage}` : ""}`}
                      compact
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}