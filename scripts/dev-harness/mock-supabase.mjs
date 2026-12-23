/**
 * Minimal stand-in for a Supabase project (GoTrue + PostgREST) so the app's
 * REAL server actions can be executed here, without a hospital database.
 *
 * It implements just enough of the wire protocol for @supabase/supabase-js:
 *   GET  /auth/v1/user                       → the signed-in user
 *   GET  /rest/v1/<table>?<postgrest query>  → rows / single object / counts
 *   HEAD /rest/v1/<table>?…                  → `count: exact, head: true` (no body)
 *
 * Every request is recorded in `requests` so a check can assert HOW MANY
 * round trips a code path costs — that is the whole point of the
 * patient-list performance check.
 */
import http from "node:http";
import crypto from "node:crypto";

/** Search terms carry literal `%`/`_` wildcards; never let a raw decode throw. */
const safeDecode = (s) => {
    try { return decodeURIComponent(s); } catch { return s; }
};

export function createMockSupabase({ staff, patients, tables = {}, rpc = {} }) {
    const requests = [];
    /** Tables whose reads/writes should be refused — simulates RLS drift / a bad grant. */
    const rejected = new Set();
    /** Tables refused for every API key except the supplied service-role key. */
    const rejectedUnlessApiKey = new Map();
    /** Rows for tables that are not `patients`/`staffs` (e.g. audit_logs). */
    const extra = tables;
    const authUsers = staff.map((s) => ({
        id: s.id,
        email: s.email,
        aud: "authenticated",
        email_confirmed_at: s.email_confirmed_at ?? new Date().toISOString(),
        invited_at: s.invited_at ?? null,
        last_sign_in_at: s.last_sign_in_at ?? new Date().toISOString(),
        user_metadata: s.user_metadata ?? { name: s.name, role: s.role },
    }));
    const sentAuthEmails = [];
    let activeStaffIndex = 0;

    function matchIs(value, target) {
        if (target === "null") return value === null || value === undefined;
        if (target === "true") return value === true;
        if (target === "false") return value === false;
        return String(value) === target;
    }

    function matchRow(row, filters) {
        for (const f of filters) {
            const value = row[f.column];
            switch (f.op) {
                case "eq": if (String(value) !== f.value) return false; break;
                case "neq": if (String(value) === f.value) return false; break;
                case "is": if (!matchIs(value, f.value)) return false; break;
                case "not.is": if (matchIs(value, f.value)) return false; break;
                case "not.eq": if (String(value) === f.value) return false; break;
                case "gte": if (!(value >= f.value)) return false; break;
                case "in": {
                    const list = f.value.replace(/^\(|\)$/g, "").split(",").map((s) => s.replace(/^"|"$/g, ""));
                    if (!list.includes(String(value))) return false;
                    break;
                }
                case "ilike": {
                    const pattern = f.value.replace(/%/g, "").toLowerCase();
                    if (!String(value ?? "").toLowerCase().includes(pattern)) return false;
                    break;
                }
                default: break;
            }
        }
        return true;
    }

    function rowsFor(table) {
        if (table === "patients") return patients;
        if (table === "staffs") return staff;
        if (!extra[table]) extra[table] = [];
        return extra[table];
    }

    /** Parse PostgREST filters from a URL's query string. */
    function parseFilters(url) {
        const filters = [];
        for (const [key, value] of url.searchParams) {
            if (["select", "order", "limit", "offset", "on_conflict"].includes(key)) continue;
            if (key === "or") {
                const parts = value.replace(/^\(|\)$/g, "").split(",");
                const subs = parts.map((p) => {
                    const m = /^([\w.]+)\.(not\.\w+|ilike|eq|neq|is)\.(.*)$/.exec(p);
                    return m ? { column: m[1], op: m[2], value: safeDecode(m[3]) } : null;
                }).filter(Boolean);
                filters.push({ or: subs });
                continue;
            }
            const m = /^(not\.\w+|\w+)\.(.*)$/.exec(value);
            if (m) filters.push({ column: key, op: m[1], value: safeDecode(m[2]) });
        }
        return filters;
    }

    function applyFilters(table, url) {
        const filters = parseFilters(url);
        return rowsFor(table).filter((row) =>
            filters.every((f) => (f.or ? f.or.some((s) => matchRow(row, [s])) : matchRow(row, [f])))
        );
    }

    const server = http.createServer((req, res) => {
        const url = new URL(req.url, "http://mock.supabase.local");
        const record = { method: req.method, path: url.pathname, search: url.search };
        requests.push(record);

        const send = (status, body, headers = {}) => {
            const payload = body === undefined ? "" : JSON.stringify(body);
            record.responseBytes = Buffer.byteLength(payload);
            res.writeHead(status, { "content-type": "application/json", ...headers });
            res.end(payload);
        };

        // ── GoTrue: who am I? ────────────────────────────────────────────────
        if (url.pathname === "/auth/v1/user") {
            const actor = staff[activeStaffIndex];
            if (!actor) return send(401, { msg: "invalid token" });
            return send(200, { id: actor.id, email: actor.email, aud: "authenticated" });
        }

        // ── GoTrue Admin / Confirmation endpoints ────────────────────────────
        if (url.pathname.startsWith("/auth/v1/")) {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                let parsed = null;
                try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }

                if (url.pathname === "/auth/v1/invite" && req.method === "POST") {
                    const email = String(parsed?.email ?? "").toLowerCase();
                    const existing = authUsers.find((u) => u.email.toLowerCase() === email);
                    if (existing) {
                        return send(422, { msg: "A user with this email address has already been registered" });
                    }
                    const user = {
                        id: crypto.randomUUID(),
                        email,
                        aud: "authenticated",
                        email_confirmed_at: null,
                        invited_at: new Date().toISOString(),
                        last_sign_in_at: null,
                        user_metadata: parsed?.data ?? {},
                    };
                    authUsers.push(user);
                    sentAuthEmails.push({
                        kind: "invite",
                        email,
                        redirectTo: url.searchParams.get("redirect_to") ?? null,
                    });
                    return send(200, { user });
                }

                if (url.pathname === "/auth/v1/admin/users" && req.method === "POST") {
                    const email = String(parsed?.email ?? "").toLowerCase();
                    const existing = authUsers.find((u) => u.email.toLowerCase() === email);
                    if (existing) {
                        return send(422, { msg: "A user with this email address has already been registered" });
                    }
                    const now = new Date().toISOString();
                    const user = {
                        id: crypto.randomUUID(),
                        email,
                        aud: "authenticated",
                        email_confirmed_at: parsed?.email_confirm ? now : null,
                        invited_at: null,
                        last_sign_in_at: null,
                        user_metadata: parsed?.user_metadata ?? {},
                    };
                    authUsers.push(user);
                    return send(200, { user });
                }

                if (url.pathname === "/auth/v1/admin/users" && req.method === "GET") {
                    return send(200, { users: authUsers, aud: "authenticated" });
                }

                const adminUserMatch = /^\/auth\/v1\/admin\/users\/([^/]+)$/.exec(url.pathname);
                if (adminUserMatch) {
                    const targetId = adminUserMatch[1];
                    const idx = authUsers.findIndex((u) => u.id === targetId);
                    if (idx === -1) return send(404, { msg: "User not found" });
                    if (req.method === "GET") return send(200, { user: authUsers[idx] });
                    if (req.method === "DELETE") {
                        const [removed] = authUsers.splice(idx, 1);
                        return send(200, { user: removed });
                    }
                }

                if (url.pathname === "/auth/v1/resend" && req.method === "POST") {
                    const email = String(parsed?.email ?? "").toLowerCase();
                    sentAuthEmails.push({
                        kind: `resend:${parsed?.type ?? "signup"}`,
                        email,
                        redirectTo: url.searchParams.get("redirect_to") ?? null,
                    });
                    return send(200, {});
                }

                if (url.pathname === "/auth/v1/otp" && req.method === "POST") {
                    const email = String(parsed?.email ?? "").toLowerCase();
                    sentAuthEmails.push({
                        kind: "otp",
                        email,
                        redirectTo: url.searchParams.get("redirect_to") ?? null,
                    });
                    return send(200, {});
                }

                return send(404, { msg: "auth route not mocked" });
            });
            return;
        }

        // ── PostgREST RPC (optional handler for service-level checks) ────────
        const rpcMatch = /^\/rest\/v1\/rpc\/([\w]+)$/.exec(url.pathname);
        if (rpcMatch) {
            let body = "";
            req.on("data", (chunk) => (body += chunk));
            req.on("end", async () => {
                let parsed = null;
                try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }
                const handler = rpc[rpcMatch[1]];
                if (!handler) return send(404, { code: "PGRST202", message: `Function public.${rpcMatch[1]} does not exist` });
                try {
                    const result = await handler(parsed, { staff: staff[activeStaffIndex], requests });
                    if (result && typeof result === "object" && "error" in result) return send(result.status ?? 400, result.error);
                    return send(200, result ?? []);
                } catch (error) {
                    return send(400, { code: error?.code ?? "P0001", message: error?.message ?? "RPC failed" });
                }
            });
            return;
        }

        // ── PostgREST ────────────────────────────────────────────────────────
        const rest = /^\/rest\/v1\/([\w]+)$/.exec(url.pathname);
        if (!rest) return send(404, { message: "not found" });
        const table = rest[1];

        if (rejected.has(table) || (
            rejectedUnlessApiKey.has(table) &&
            req.headers.apikey !== rejectedUnlessApiKey.get(table)
        )) {
            return send(500, { code: "42501", message: `permission denied for table ${table} (row-level security)` });
        }

        // Writes: mutate in-memory table rows and honor PostgREST representation preferences.
        if (req.method !== "GET" && req.method !== "HEAD") {
            let body = "";
            req.on("data", (c) => (body += c));
            req.on("end", () => {
                const accept = String(req.headers.accept ?? "");
                const prefer = String(req.headers.prefer ?? "");
                const wantsRep = prefer.includes("return=representation") || accept.includes("vnd.pgrst.object");
                const wantsSingle = accept.includes("vnd.pgrst.object+json");
                const wantsMaybeSingle = accept.includes("vnd.pgrst.object=0..1");

                let parsed = null;
                try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }

                const list = rowsFor(table);

                if (req.method === "PATCH") {
                    const matched = applyFilters(table, url);
                    const updated = matched.map((row) => Object.assign(row, parsed ?? {}));
                    if (!wantsRep) return send(204, undefined);
                    if (wantsSingle) {
                        if (updated.length !== 1) {
                            return send(406, { code: "PGRST116", message: "The result contains 0 rows", details: null, hint: null });
                        }
                        return send(200, updated[0]);
                    }
                    if (wantsMaybeSingle) return send(200, updated[0] ?? null);
                    return send(200, updated);
                }

                if (req.method === "DELETE") {
                    const filters = parseFilters(url);
                    const kept = [];
                    const removed = [];
                    for (const row of list) {
                        const isMatch = filters.every((f) => (f.or ? f.or.some((s) => matchRow(row, [s])) : matchRow(row, [f])));
                        if (isMatch) removed.push(row);
                        else kept.push(row);
                    }
                    list.length = 0;
                    list.push(...kept);
                    if (!wantsRep) return send(204, undefined);
                    return send(200, wantsSingle ? (removed[0] ?? null) : removed);
                }

                if (req.method === "POST") {
                    const items = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
                    const conflictColumn = url.searchParams.get("on_conflict");
                    const ignoreDuplicates = prefer.includes("resolution=ignore-duplicates");
                    const explicitDuplicate = items.some((item) => item.id != null && list.some((row) => row.id === item.id));
                    if (explicitDuplicate && !ignoreDuplicates) {
                        return send(409, { code: "23505", message: `duplicate key value violates unique constraint "${table}_pkey"`, details: "Key (id) already exists.", hint: null });
                    }
                    const inserted = items.filter((item) => !ignoreDuplicates || !conflictColumn || !list.some((row) => row[conflictColumn] != null && row[conflictColumn] === item[conflictColumn])).map((item, idx) => ({
                        id: item.id ?? `mock-${table}-${list.length + idx + 1}`,
                        ...item,
                    }));
                    list.push(...inserted);
                    if (!wantsRep) return send(201, []);
                    if (wantsSingle) return send(201, inserted[0]);
                    return send(201, inserted);
                }

                return send(201, []);
            });
            return;
        }

        const matches = applyFilters(table, url);

        // HEAD — `count: exact, head: true`: total in Content-Range, empty body.
        if (req.method === "HEAD") {
            return send(200, undefined, { "content-range": `0--1/${matches.length}` });
        }

        const accept = String(req.headers.accept ?? "");
        const wantsSingle = accept.includes("vnd.pgrst.object+json");
        const wantsMaybeSingle = accept.includes("vnd.pgrst.object=0..1");
        const wantsCount = String(req.headers.prefer ?? "").includes("count=exact");

        // Ordering
        let rows = matches;
        const order = url.searchParams.get("order");
        if (order) {
            const keys = order.split(",").map((o) => {
                const [col, dir] = o.split(".");
                return { col, desc: dir === "desc" };
            });
            rows = rows.slice().sort((a, b) => {
                for (const k of keys) {
                    const av = a[k.col] ?? "";
                    const bv = b[k.col] ?? "";
                    if (av === bv) continue;
                    return (av > bv ? 1 : -1) * (k.desc ? -1 : 1);
                }
                return 0;
            });
        }

        const total = rows.length;

        // Pagination — .range() sends a Range header, .limit() a `limit` param.
        let offset = Number(url.searchParams.get("offset") ?? 0);
        let limit = url.searchParams.get("limit") ? Number(url.searchParams.get("limit")) : null;
        const rangeHeader = req.headers.range;
        if (rangeHeader && /^\d+-\d+$/.test(rangeHeader)) {
            const [from, to] = rangeHeader.split("-").map(Number);
            offset = from;
            limit = to - from + 1;
        }
        let page = rows.slice(offset, limit === null ? undefined : offset + limit);

        const columns = url.searchParams.get("select");
        if (columns && columns !== "*" && !columns.includes("(")) {
            const cols = columns.split(",").map((c) => c.trim());
            page = page.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
        }

        const fromIdx = page.length ? offset : 0;
        const toIdx = offset + page.length - 1;
        const contentRange = `${fromIdx}-${toIdx}/${wantsCount ? total : "*"}`;

        if (wantsSingle) {
            if (page.length !== 1) {
                return send(406, { code: "PGRST116", message: "The result contains 0 rows", details: null, hint: null });
            }
            return send(206, page[0], { "content-range": contentRange });
        }
        if (wantsMaybeSingle) {
            return send(200, page[0] ?? null, { "content-range": contentRange });
        }
        return send(206, page, { "content-range": contentRange });
    });

    return {
        server,
        requests,
        authUsers,
        sentAuthEmails,
        confirmAuthUser: (id) => {
            const u = authUsers.find((x) => x.id === id);
            if (u) u.email_confirmed_at = new Date().toISOString();
        },
        setActiveStaff: (indexOrId) => {
            if (typeof indexOrId === "number") {
                activeStaffIndex = indexOrId;
            } else {
                const idx = staff.findIndex((s) => s.id === indexOrId);
                if (idx === -1) throw new Error(`Unknown staff id: ${indexOrId}`);
                activeStaffIndex = idx;
            }
        },
        rejectTable: (table) => rejected.add(table),
        rejectTableUnlessApiKey: (table, apiKey) => rejectedUnlessApiKey.set(table, apiKey),
        allowTable: (table) => {
            rejected.delete(table);
            rejectedUnlessApiKey.delete(table);
        },
        restCalls: () => requests.filter((r) => r.path.startsWith("/rest/v1/")).length,
        payloadBytes: () => requests.reduce((sum, r) => sum + (r.responseBytes ?? 0), 0),
        start(port = 0) {
            return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server.address().port)));
        },
        stop() {
            return new Promise((resolve) => server.close(resolve));
        },
    };
}

/** Build N synthetic patient rows in the shape of the production table. */
export function makePatients(count, { statusOf } = {}) {
    const rows = [];
    for (let i = 0; i < count; i++) {
        rows.push({
            id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
            name: `Patient ${i}`,
            email: `patient${i}@example.com`,
            phone: `080${String(i).padStart(8, "0")}`,
            gender: i % 2 ? "Female" : "Male",
            birth_date: "1990-01-01",
            address: "1 Hospital Road, Abuja",
            occupation: "Trader",
            religion: "Christianity",
            blood_group: "O+",
            geno_type: "AA",
            allergies: "None",
            emergency_contact_name: "Next of Kin",
            emergency_contact_number: "08012345678",
            emergency_contact_relationship: "Sibling",
            notes: "Registered at the front desk with a full set of demographics and insurance details.",
            hmo: true,
            hmo_name: "Hygeia",
            policy_number: `HMO-${i}`,
            company: false,
            private_client: true,
            status: statusOf ? statusOf(i) : "registered",
            hospital_number: `NVH-${String(i + 1).padStart(5, "0")}`,
            is_active: true,
            disabled_at: null,
            disabled_by: null,
            disabled_reason: null,
            duplicate_of_patient_id: null,
            created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
            updated_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
        });
    }
    return rows;
}
