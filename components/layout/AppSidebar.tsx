"use client";

import React, { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import {
    Sidebar, SidebarContent, SidebarHeader,
    SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarFooter, useSidebar,
} from "@/components/ui/sidebar";
import Image from "next/image";
import { useAuth } from "@/context/auth-provider";
import { NAV_CONFIG } from "./config";
import { motion, AnimatePresence } from "framer-motion";
import { LogOut, ChevronRight, Loader2, Search } from "lucide-react";
import { useNotifications } from "@/hooks/use-notifications";
import Link from "next/link";
import { normalizeUserRole } from "@/lib/roles";
import { QuickSearchModal } from "./QuickSearchModal";

// ─── Role config ──────────────────────────────────────────────────────────────
// Keys must match the exact DB values from staffs.role (case-sensitive in Postgres).
// The normaliseRole() helper below handles case variations from the auth context.

const ROLE_CONFIG: Record<
    string,
    { accent: string; gradient: string; bar: string; tint: string; label: string }
> = {
    Doctor: {
        accent: "text-red-400",
        gradient: "from-red-500     to-red-700",
        bar: "bg-red-400",
        tint: "bg-red-500/[0.12] border-red-400/20",
        label: "Doctor",
    },
    Nurse: {
        accent: "text-teal-400",
        gradient: "from-teal-500    to-teal-700",
        bar: "bg-teal-400",
        tint: "bg-teal-500/[0.12] border-teal-400/20",
        label: "Nurse",
    },
    Pharmacist: {
        accent: "text-violet-400",
        gradient: "from-violet-500  to-violet-700",
        bar: "bg-violet-400",
        tint: "bg-violet-500/[0.12] border-violet-400/20",
        label: "Pharmacist",
    },
    LabTechnician: {
        accent: "text-indigo-400",
        gradient: "from-indigo-500  to-indigo-700",
        bar: "bg-indigo-400",
        tint: "bg-indigo-500/[0.12] border-indigo-400/20",
        label: "Lab Scientist",
    },
    FrontDesk: {
        accent: "text-blue-400",
        gradient: "from-blue-500    to-blue-700",
        bar: "bg-blue-400",
        tint: "bg-blue-500/[0.12] border-blue-400/20",
        label: "Front Desk",
    },
    Admin: {
        accent: "text-amber-400",
        gradient: "from-amber-500   to-amber-700",
        bar: "bg-amber-400",
        tint: "bg-amber-500/[0.12] border-amber-400/20",
        label: "Administrator",
    },
    Radiologist: {
        accent: "text-fuchsia-400",
        gradient: "from-fuchsia-500 to-fuchsia-700",
        bar: "bg-fuchsia-400",
        tint: "bg-fuchsia-500/[0.12] border-fuchsia-400/20",
        label: "Radiologist",
    },
};

// ─── Component ────────────────────────────────────────────────────────────────

export function AppSidebar(props: React.ComponentProps<typeof Sidebar>) {
    const pathname = usePathname();
    const { user, logout, isLoggingOut } = useAuth();
    const { unreadCount } = useNotifications();
    const { isMobile, setOpenMobile } = useSidebar();
    const [showLogout, setShowLogout] = useState(false);
    const [showQuickSearch, setShowQuickSearch] = useState(false);
    const [isOnline, setIsOnline] = useState(true);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
                e.preventDefault();
                setShowQuickSearch((prev) => !prev);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

    useEffect(() => {
        setIsOnline(typeof navigator !== "undefined" ? navigator.onLine : true);
        const onOnline = () => setIsOnline(true);
        const onOffline = () => setIsOnline(false);
        window.addEventListener("online", onOnline);
        window.addEventListener("offline", onOffline);
        return () => {
            window.removeEventListener("online", onOnline);
            window.removeEventListener("offline", onOffline);
        };
    }, []);

    const handleOpenNotifications = () => {
        if (isMobile) setOpenMobile(false);
        window.dispatchEvent(new CustomEvent("open-notifications"));
    };

    const userRole = normalizeUserRole(user?.role);
    const nav = userRole ? NAV_CONFIG[userRole] : null;
    const roleCfg = (userRole && ROLE_CONFIG[userRole]) || ROLE_CONFIG.Admin;
    const dashboardHref = nav?.main[0]?.url ?? "/";
    const handleNavigate = () => {
        if (isMobile) setOpenMobile(false);
    };

    if (!nav) return null;

    const allNavItems = [...nav.main, ...nav.secondary];

    const isItemActive = (itemUrl: string): boolean => {
        if (pathname === itemUrl) return true;
        // Check if there is another nav item that is a longer, more specific match
        const hasMoreSpecificMatch = allNavItems.some(
            (other) => other.url !== itemUrl && other.url.length > itemUrl.length && (pathname === other.url || pathname.startsWith(`${other.url}/`))
        );
        if (hasMoreSpecificMatch) return false;
        return pathname.startsWith(`${itemUrl}/`);
    };

    return (
        <Sidebar
            variant="inset"
            {...props}
            className="!bg-[#0a1628] border-r border-white/10 text-white flex flex-col"
        >
            {/* ── Logo ── */}
            <SidebarHeader className="px-4 pt-5 pb-2 shrink-0">
                <SidebarMenu>
                    <SidebarMenuItem>
                        <SidebarMenuButton
                            size="lg"
                            className="h-auto p-0 hover:bg-transparent"
                            asChild
                        >
                            <Link href={dashboardHref} onClick={handleNavigate} className="w-full flex items-center gap-3 px-3 py-3 rounded-2xl hover:bg-white/5 active:bg-white/10 transition-all duration-200 group cursor-pointer">

                                {/* Logo mark with online indicator */}
                                <div className="relative shrink-0">
                                    <div className="w-9 h-9 rounded-xl overflow-hidden ring-1 ring-white/10 group-hover:ring-white/25 transition-all duration-200 shadow-lg shadow-black/20">
                                        <Image
                                            src="/assets/icons/nilelogo.jpeg"
                                            alt="Nile Valley Hospital"
                                            width={36}
                                            height={36}
                                            className="w-full h-full object-cover"
                                        />
                                    </div>
                                    <span
                                        title={isOnline ? "Online" : "Offline — changes will sync when reconnected"}
                                        aria-label={isOnline ? "Online" : "Offline"}
                                        className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-[#0a1628] transition-colors ${
                                            isOnline ? "bg-green-400" : "bg-amber-400 animate-pulse"
                                        }`}
                                    />
                                </div>

                                {/* Text */}
                                <div className="flex-1 min-w-0 text-left">
                                    <p className="text-white font-bold text-[13px] leading-tight tracking-tight truncate">
                                        Nile Valley
                                    </p>
                                    <p className="text-white/45 text-[9px] font-black uppercase tracking-[0.2em] mt-0.5">
                                        Mother & Child · Hospital EMR
                                    </p>
                                </div>

                                {/* Hover arrow */}
                                <svg
                                    width="12" height="12" viewBox="0 0 12 12" fill="none"
                                    className="shrink-0 text-white/15 group-hover:text-white/55 transition-colors duration-200"
                                >
                                    <path
                                        d="M2 6h8M6 2l4 4-4 4"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </Link>
                        </SidebarMenuButton>
                    </SidebarMenuItem>
                </SidebarMenu>

                {/* Role badge + notification count */}
                <div className="flex items-center gap-2 px-3 py-2 mt-2 rounded-xl bg-white/[0.04] border border-white/10">
                    <div className={`w-1.5 h-1.5 rounded-full bg-gradient-to-br ${roleCfg.gradient} shrink-0`} />
                    <p className={`text-[10px] font-black uppercase tracking-widest flex-1 ${roleCfg.accent}`}>
                        {roleCfg.label}
                    </p>
                    {unreadCount > 0 && (
                        <button
                            type="button"
                            onClick={handleOpenNotifications}
                            title="Open notifications"
                            className="text-[9px] font-black px-1.5 py-0.5 rounded-full bg-red-500/20 hover:bg-red-500/35 text-red-400 border border-red-500/25 transition-colors cursor-pointer"
                        >
                            {unreadCount} new
                        </button>
                    )}
                </div>

                {/* Quick Search trigger (Cmd/Ctrl + K) */}
                <button
                    type="button"
                    onClick={() => setShowQuickSearch(true)}
                    className="w-full flex items-center gap-2 px-3 py-2 mt-2 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 text-white/50 hover:text-white/80 transition-all cursor-pointer group"
                >
                    <Search size={13} className="shrink-0 text-white/40 group-hover:text-white/70 transition-colors" />
                    <span className="flex-1 text-left text-[11px] font-medium truncate">Quick Search…</span>
                    <kbd className="text-[9px] font-mono font-bold px-1.5 py-0.5 rounded-md bg-white/[0.06] text-white/45 border border-white/10">
                        ⌘K
                    </kbd>
                </button>
            </SidebarHeader>

            {/* ── Divider ── */}
            <div className="px-4 py-2">
                <div className="h-px bg-white/5" />
            </div>

            {/* ── Nav ── */}
            <SidebarContent className="flex-1 px-3 overflow-y-auto space-y-5 pb-4">
                <NavSection label="Main Menu">
                    {nav.main.map((item) => (
                        <NavItem
                            key={item.url}
                            item={item}
                            isActive={isItemActive(item.url)}
                            roleCfg={roleCfg}
                            onNavigate={handleNavigate}
                        />
                    ))}
                </NavSection>

                <NavSection label="Preferences">
                    {nav.secondary.map((item) => (
                        <NavItem
                            key={item.url}
                            item={item}
                            isActive={isItemActive(item.url)}
                            roleCfg={roleCfg}
                            onNavigate={handleNavigate}
                        />
                    ))}
                </NavSection>
            </SidebarContent>

            {/* ── Footer ── */}
            <SidebarFooter className="px-3 py-4 shrink-0">
                <div className="h-px bg-white/5 mb-3" />

                {/* User card */}
                <div className="flex items-center gap-3 px-3 py-2.5 rounded-2xl bg-white/5 border border-white/5">
                    <div className={`w-8 h-8 rounded-xl bg-gradient-to-br ${roleCfg.gradient} flex items-center justify-center font-black text-white text-sm shrink-0`}>
                        {user?.name?.[0]?.toUpperCase()}
                    </div>
                    <div className="flex-1 min-w-0">
                        <p className="text-white text-xs font-bold truncate leading-tight">{user?.name ?? "Staff"}</p>
                        <p className="text-white/45 text-[9px] font-medium truncate mt-0.5">{user?.email}</p>
                    </div>
                    <button
                        onClick={() => setShowLogout(true)}
                        disabled={isLoggingOut}
                        className="w-7 h-7 rounded-lg flex items-center justify-center text-white/40 hover:text-red-400 hover:bg-red-500/10 transition-all shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                        aria-label="Log out"
                    >
                        {isLoggingOut ? <Loader2 size={13} className="animate-spin" /> : <LogOut size={13} />}
                    </button>
                </div>

                {/* Logout confirmation */}
                <AnimatePresence>
                    {showLogout && (
                        <motion.div
                            initial={{ opacity: 0, y: 6, scale: 0.97 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, y: 6, scale: 0.97 }}
                            transition={{ duration: 0.15 }}
                            className="mt-2 px-3 py-3 rounded-2xl bg-[#0f1c3a] border border-white/10 space-y-2.5"
                        >
                            <p className="text-xs text-white/50 font-medium text-center">Signing you out securely…</p>
                            <p className="text-[10px] text-white/25 font-medium text-center -mt-1">You&apos;ll be taken to the login page</p>
                            <div className="flex gap-2">
                                <button
                                    onClick={() => setShowLogout(false)}
                                    disabled={isLoggingOut}
                                    className="flex-1 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 text-white/40 hover:text-white/70 text-xs font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                                >
                                    Cancel
                                </button>
                                <button
                                    onClick={async () => { await logout?.(); }}
                                    disabled={isLoggingOut}
                                    className="flex-1 py-1.5 rounded-xl bg-red-500/15 hover:bg-red-500/25 text-red-400 text-xs font-bold transition-all border border-red-500/20 disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-1.5"
                                >
                                    {isLoggingOut ? <><Loader2 size={12} className="animate-spin" /> Signing out…</> : "Sign Out"}
                                </button>
                            </div>
                        </motion.div>
                    )}
                </AnimatePresence>
            </SidebarFooter>

            <QuickSearchModal
                open={showQuickSearch}
                onClose={() => setShowQuickSearch(false)}
                userRole={userRole ?? ""}
                onNavigate={handleNavigate}
            />
        </Sidebar>
    );
}

// ─── Nav section ──────────────────────────────────────────────────────────────

function NavSection({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div>
            <p className="text-[9px] font-black text-white/45 uppercase tracking-[0.22em] mb-1.5 px-3">
                {label}
            </p>
            <ul className="space-y-0.5">{children}</ul>
        </div>
    );
}

// ─── Nav item ─────────────────────────────────────────────────────────────────

function NavItem({
    item, isActive, roleCfg, onNavigate,
}: {
    item: { icon: React.ElementType; title: string; url: string; badge?: number };
    isActive: boolean;
    roleCfg: { accent: string; bar: string; tint: string };
    onNavigate: () => void;
}) {
    const Icon = item.icon;
    return (
        <li>
            <Link
                href={item.url}
                onClick={onNavigate}
                aria-current={isActive ? "page" : undefined}
                className={`relative w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-[13px] font-semibold transition-all duration-150
                    ${isActive ? "text-white" : "text-white/55 hover:text-white/65 hover:bg-white/5"}`}
            >
                {isActive && (
                    <motion.div
                        layoutId="sidebar-active-bg"
                        className={`absolute inset-0 rounded-xl border ${roleCfg.tint}`}
                        transition={{ type: "spring", stiffness: 500, damping: 35 }}
                    />
                )}
                {isActive && (
                    <motion.div
                        layoutId="sidebar-accent-bar"
                        className={`absolute left-0 top-1/2 -translate-y-1/2 w-0.5 h-4 rounded-full ${roleCfg.bar}`}
                        transition={{ type: "spring", stiffness: 500, damping: 35 }}
                    />
                )}

                <Icon size={16} className={`relative shrink-0 transition-colors ${isActive ? roleCfg.accent : "text-white/40"}`} />
                <span className="relative flex-1 text-left tracking-tight">{item.title}</span>

                {item.badge != null && item.badge > 0 && (
                    <span className="relative text-[9px] font-black px-1.5 py-0.5 rounded-full bg-red-500/20 text-red-400 border border-red-500/20 shrink-0">
                        {item.badge}
                    </span>
                )}

                {isActive && <ChevronRight size={12} className="relative text-white/40 shrink-0" />}
            </Link>
        </li>
    );
}