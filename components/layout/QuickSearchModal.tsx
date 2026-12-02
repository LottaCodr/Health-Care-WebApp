"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Loader2, Search, UserRound, X } from "lucide-react";
import { NAV_CONFIG, type NavItem } from "./config";
import { searchPatients } from "@/lib/services/patient.service";
import { displayHospitalNumber } from "@/lib/hospital-number";
import { UserRole, type Patient } from "@/types/models";

function getPatientHref(role: string, patientId: string): string {
    switch (role) {
        case UserRole.Doctor:
            return `/doctor/patients/${patientId}`;
        case UserRole.FrontDesk:
            return `/front-desk/patient/${patientId}`;
        case UserRole.Admin:
            return `/admin/patient/${patientId}`;
        case UserRole.Nurse:
            return `/nurse/queue`;
        default:
            return `/front-desk/patient/${patientId}`;
    }
}

export function QuickSearchModal({
    open,
    onClose,
    userRole,
    onNavigate,
}: {
    open: boolean;
    onClose: () => void;
    userRole: string;
    onNavigate?: () => void;
}) {
    const router = useRouter();
    const inputRef = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState("");
    const [patients, setPatients] = useState<Patient[]>([]);
    const [searching, setSearching] = useState(false);
    const [activeIndex, setActiveIndex] = useState(0);

    const navItems: NavItem[] = useMemo(() => {
        const cfg = NAV_CONFIG[userRole];
        if (!cfg) return [];
        return [...cfg.main, ...cfg.secondary];
    }, [userRole]);

    const filteredPages = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return navItems;
        return navItems.filter(
            (item) =>
                item.title.toLowerCase().includes(q) ||
                item.url.toLowerCase().includes(q)
        );
    }, [navItems, query]);

    // Focus input when opened, reset when closed
    useEffect(() => {
        if (open) {
            setActiveIndex(0);
            const t = setTimeout(() => inputRef.current?.focus(), 30);
            return () => clearTimeout(t);
        } else {
            setQuery("");
            setPatients([]);
            setSearching(false);
        }
    }, [open]);

    // Debounced patient search
    useEffect(() => {
        const q = query.trim();
        if (!open || q.length < 2) {
            setPatients([]);
            setSearching(false);
            return;
        }
        let cancelled = false;
        setSearching(true);
        const timer = setTimeout(async () => {
            try {
                const res = await searchPatients(q);
                if (!cancelled) {
                    setPatients(res.ok ? (res.data ?? []).slice(0, 6) : []);
                }
            } catch {
                if (!cancelled) setPatients([]);
            } finally {
                if (!cancelled) setSearching(false);
            }
        }, 220);

        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [query, open]);

    const flatResults = useMemo(() => {
        const items: Array<
            | { kind: "page"; id: string; title: string; subtitle: string; href: string; icon: NavItem["icon"] }
            | { kind: "patient"; id: string; title: string; subtitle: string; href: string }
        > = [];

        for (const p of patients) {
            items.push({
                kind: "patient",
                id: `patient-${p.id}`,
                title: p.name ?? "Unnamed Patient",
                subtitle: [displayHospitalNumber(p.hospital_number), p.phone].filter(Boolean).join(" · ") || "Patient record",
                href: getPatientHref(userRole, p.id),
            });
        }
        for (const page of filteredPages) {
            items.push({
                kind: "page",
                id: `page-${page.url}`,
                title: page.title,
                subtitle: page.url,
                href: page.url,
                icon: page.icon,
            });
        }
        return items;
    }, [patients, filteredPages, userRole]);

    useEffect(() => {
        setActiveIndex(0);
    }, [flatResults.length]);

    const goTo = (href: string) => {
        onClose();
        onNavigate?.();
        router.push(href);
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.key === "Escape") {
            e.preventDefault();
            onClose();
        } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIndex((prev) => (flatResults.length ? (prev + 1) % flatResults.length : 0));
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIndex((prev) =>
                flatResults.length ? (prev - 1 + flatResults.length) % flatResults.length : 0
            );
        } else if (e.key === "Enter" && flatResults[activeIndex]) {
            e.preventDefault();
            goTo(flatResults[activeIndex].href);
        }
    };

    if (!open) return null;

    return (
        <div
            className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/60 backdrop-blur-sm px-4 pt-[12vh]"
            onClick={onClose}
            role="dialog"
            aria-modal="true"
            aria-label="Quick search"
        >
            <div
                className="w-full max-w-lg overflow-hidden rounded-2xl border border-gray-200 bg-white shadow-2xl"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={handleKeyDown}
            >
                {/* Search input */}
                <div className="flex items-center gap-3 border-b border-gray-100 px-4 py-3">
                    {searching ? (
                        <Loader2 size={16} className="shrink-0 animate-spin text-teal-600" />
                    ) : (
                        <Search size={16} className="shrink-0 text-gray-400" />
                    )}
                    <input
                        ref={inputRef}
                        type="text"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Search patients (name / hospital no.) or jump to a page…"
                        className="w-full bg-transparent text-sm text-gray-900 placeholder:text-gray-400 focus:outline-none"
                    />
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-lg p-1 text-gray-400 hover:bg-gray-100 hover:text-gray-600 transition-colors"
                        aria-label="Close quick search"
                    >
                        <X size={15} />
                    </button>
                </div>

                {/* Results */}
                <div className="max-h-[55vh] overflow-y-auto p-2 space-y-2">
                    {patients.length > 0 && (
                        <div>
                            <p className="px-2.5 py-1 text-[10px] font-black uppercase tracking-widest text-gray-400">
                                Patients
                            </p>
                            <ul className="space-y-0.5">
                                {patients.map((p, idx) => {
                                    const active = activeIndex === idx;
                                    return (
                                        <li key={p.id}>
                                            <button
                                                type="button"
                                                onMouseEnter={() => setActiveIndex(idx)}
                                                onClick={() => goTo(getPatientHref(userRole, p.id))}
                                                className={`w-full flex items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors ${
                                                    active ? "bg-teal-50 text-teal-950" : "text-gray-700 hover:bg-gray-50"
                                                }`}
                                            >
                                                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-teal-100 text-teal-700">
                                                    <UserRound size={14} />
                                                </div>
                                                <div className="min-w-0 flex-1">
                                                    <p className="truncate text-xs font-bold">{p.name}</p>
                                                    <p className="truncate text-[11px] text-gray-500">
                                                        {[displayHospitalNumber(p.hospital_number), p.phone]
                                                            .filter(Boolean)
                                                            .join(" · ") || "Patient record"}
                                                    </p>
                                                </div>
                                                <ArrowRight size={13} className="shrink-0 text-gray-400" />
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        </div>
                    )}

                    {filteredPages.length > 0 && (
                        <div>
                            <p className="px-2.5 py-1 text-[10px] font-black uppercase tracking-widest text-gray-400">
                                Pages & Modules
                            </p>
                            <ul className="space-y-0.5">
                                {filteredPages.map((page, i) => {
                                    const idx = patients.length + i;
                                    const active = activeIndex === idx;
                                    const Icon = page.icon;
                                    return (
                                        <li key={page.url}>
                                            <button
                                                type="button"
                                                onMouseEnter={() => setActiveIndex(idx)}
                                                onClick={() => goTo(page.url)}
                                                className={`w-full flex items-center gap-3 rounded-xl px-3 py-2 text-left transition-colors ${
                                                    active ? "bg-slate-100 text-slate-950" : "text-gray-700 hover:bg-gray-50"
                                                }`}
                                            >
                                                <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-600">
                                                    <Icon size={14} />
                                                </div>
                                                <div className="min-w-0 flex-1">
                                                    <p className="truncate text-xs font-bold">{page.title}</p>
                                                    <p className="truncate text-[10px] text-gray-400">{page.url}</p>
                                                </div>
                                                <ArrowRight size={13} className="shrink-0 text-gray-400" />
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        </div>
                    )}

                    {!searching && flatResults.length === 0 && (
                        <p className="py-8 text-center text-xs text-gray-400">
                            No matching patients or pages for &ldquo;{query}&rdquo;
                        </p>
                    )}
                </div>

                {/* Footer hints */}
                <div className="flex items-center justify-between border-t border-gray-100 bg-gray-50/70 px-4 py-2 text-[10px] text-gray-400">
                    <span>Type 2+ characters to search patients</span>
                    <span className="flex items-center gap-2">
                        <kbd className="rounded border border-gray-200 bg-white px-1.5 py-0.5 font-mono text-[9px] text-gray-500">↑↓</kbd>
                        <kbd className="rounded border border-gray-200 bg-white px-1.5 py-0.5 font-mono text-[9px] text-gray-500">↵</kbd>
                        <kbd className="rounded border border-gray-200 bg-white px-1.5 py-0.5 font-mono text-[9px] text-gray-500">Esc</kbd>
                    </span>
                </div>
            </div>
        </div>
    );
}
