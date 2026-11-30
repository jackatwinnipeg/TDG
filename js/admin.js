/* /js/admin.js
 * Account calls and rules for the website's Users page (js/app/web_admin.js loads it on demand;
 * ROLES_PROPOSAL.md decisions 6, 8, 18-21). The old admin.html page was retired on 2026-11-29.
 * - Users: public.tdg_profiles, the five roles
 * - Create / update / deactivate through the Edge Functions tdg-admin-create-user / tdg-admin-update-user
 *
 * IMPORTANT:
 * - username === driver_number
 */
(() => {
  "use strict";

  const safe = (v) => String(v ?? "").trim();
  const lower = (v) => safe(v).toLowerCase();

  const SIGNED_OUT = "Your sign-in has expired. Please sign in again.";
  const ROLES = [
    ["admin", "Admin"],
    ["supervisor", "Supervisor"],
    ["manager", "Manager"],
    ["driver", "Driver"],
    // CALLIN_PROPOSAL.md decision 1: Viewer is now CSR (stored value stays "viewer" until the Call-in build);
    // the third item is the full name, shown only in the Add User role list.
    ["viewer", "CSR", "CSR (Customer Service Representative)"],
  ];

  function getSb() {
    const sb = window.supabaseClient;
    if (!sb?.from || !sb?.auth) throw new Error("Supabase client not initialized");
    return sb;
  }

  // Edge Function call with the admin's session; a 401 refreshes the session and retries once.
  async function callFn(name, payload) {
    const sb = getSb();
    const base = String(window.SUPABASE_URL || "").replace(/\/+$/, "");
    const anonKey = String(window.SUPABASE_ANON_KEY || "").trim();
    if (!base) throw new Error("SUPABASE_URL missing");
    if (!anonKey) throw new Error("SUPABASE_ANON_KEY missing");

    async function readSession(refresh = false) {
      const { data, error } = refresh ? await sb.auth.refreshSession() : await sb.auth.getSession();
      if (error) throw new Error(`${SIGNED_OUT} (${error.message || "Unknown auth error"})`);
      return data?.session || null;
    }

    async function send(session) {
      const token = session?.access_token;
      if (!token) throw new Error(SIGNED_OUT);
      let response;
      try {
        response = await fetch(`${base}/functions/v1/${name}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json", apikey: anonKey, Authorization: `Bearer ${token}` },
          body: JSON.stringify(payload ?? {}),
        });
      } catch {
        throw new Error("No connection to the server. Check the internet connection and try again.");
      }
      const text = await response.text();
      let body = null;
      if (text) { try { body = JSON.parse(text); } catch { body = { message: text }; } }
      return { response, body };
    }

    let result = await send(await readSession());
    if (result.response.status === 401) result = await send(await readSession(true));

    const { response, body } = result;
    if (!response.ok) {
      const msg = body?.detail || body?.error_description || body?.error || body?.message || `${name} failed (${response.status})`;
      if (response.status === 401) throw new Error(`${SIGNED_OUT} (${msg})`);
      if (response.status === 403) throw new Error(msg || "Your account cannot do this.");
      if (response.status === 404) throw new Error(`The server function ${name} is not deployed.`);
      if (response.status === 409) throw new Error(msg || "This user already exists.");
      if (response.status >= 500) throw new Error(`Server error: ${msg}`);
      throw new Error(msg);
    }
    return body;
  }

  const FN = {
    createUser: "tdg-admin-create-user",
    updateUser: "tdg-admin-update-user",
  };

  const Rules = {
    driverNumber: (v) => /^[A-Za-z0-9._-]{2,32}$/.test(v),
    displayName: (v) => safe(v).length > 0 && safe(v).length <= 60,
    role: (v) => ROLES.some(([k]) => k === v),
    phone: (v) => safe(v).length <= 40,
    email: (v) => /^\S+@\S+\.\S+$/.test(safe(v)) && safe(v).length <= 120,
    vehicleNo: (v) => safe(v).length <= 40,
  };
  function assertOrThrow(cond, msg) { if (!cond) throw new Error(msg); }

  function normalizeUserPayload(payload, { mode = "update" } = {}) {
    const driverNumber = safe(payload.driverNumber).toLowerCase();
    const u = {
      driverNumber,
      username: driverNumber,
      displayName: safe(payload.displayName),
      role: safe(payload.role || "driver"),
      isActive: payload.isActive !== false,
      mustChangePassword: !!payload.mustChangePassword,
      vehicleNo: safe(payload.vehicleNo),
      phone: safe(payload.phone),
      email: lower(payload.email),
      password: String(payload.password ?? ""),
    };
    assertOrThrow(driverNumber, "Enter the Driver Number.");
    assertOrThrow(Rules.driverNumber(driverNumber), "Driver Number: 2–32 letters, digits, dots, dashes or underscores.");
    assertOrThrow(Rules.displayName(u.displayName), "Enter the display name (up to 60 characters).");
    assertOrThrow(Rules.role(u.role), "Choose a role.");
    assertOrThrow(Rules.phone(u.phone), "Phone is too long.");
    assertOrThrow(Rules.email(u.email), "Enter the user's work email.");
    assertOrThrow(Rules.vehicleNo(u.vehicleNo), "Vehicle No is too long.");
    if (mode === "create" || u.password) assertOrThrow(u.password.length >= 12, "The password needs at least 12 characters.");
    return u;
  }

  function sanitizeUsers(list) {
    return (Array.isArray(list) ? list : []).map((u) => {
      const loginName = lower(u.driver_number ?? u.username);
      return {
        id: safe(u.id),
        username: loginName,
        driverNumber: loginName,
        displayName: safe(u.display_name ?? u.displayName),
        role: safe(u.role || "viewer"),
        isActive: !!(u.is_active ?? u.isActive),
        mustChangePassword: !!(u.must_change_password ?? u.mustChangePassword),
        vehicleNo: safe(u.vehicle_no ?? u.vehicleNo),
        phone: safe(u.phone),
        email: safe(u.email),
        createdAt: safe(u.created_at ?? u.createdAt),
        updatedAt: safe(u.updated_at ?? u.updatedAt),
      };
    });
  }

  const Api = {
    async list() {
      const { data, error } = await TDG_CORE.paged(getSb()
        .from("tdg_profiles")
        .select("id, username, driver_number, display_name, role, is_active, must_change_password, vehicle_no, phone, email, created_at, updated_at")
        .order("driver_number", { ascending: true }));
      if (error) throw error;
      return sanitizeUsers(data || []);
    },
    async create(payload) {
      const u = normalizeUserPayload(payload, { mode: "create" });
      const result = await callFn(FN.createUser, {
        username: u.driverNumber, driverNumber: u.driverNumber, email: u.email, password: u.password,
        displayName: u.displayName, role: u.role, vehicleNo: u.vehicleNo, phone: u.phone,
        isActive: u.isActive, mustChangePassword: u.mustChangePassword,
      });
      return sanitizeUsers([result?.user || result])[0];
    },
    async update(id, patch) {
      const u = normalizeUserPayload(patch, { mode: "update" });
      const result = await callFn(FN.updateUser, {
        id, expectedUpdatedAt: patch.expectedUpdatedAt,
        driverNumber: u.driverNumber, displayName: u.displayName, role: u.role, isActive: u.isActive,
        mustChangePassword: u.mustChangePassword, vehicleNo: u.vehicleNo, phone: u.phone, email: u.email,
        password: u.password || undefined,
      });
      return sanitizeUsers([result?.user || result])[0];
    },
    // Deactivating keeps the account and its history; the last active Admin cannot be deactivated.
    async deactivate(u) {
      return Api.update(u.id, { ...u, isActive: false, password: "", expectedUpdatedAt: u.updatedAt });
    },
  };

  // The website's Users page (js/app/web_admin.js) uses the same calls and rules.
  window.TDG_ADMIN = { Api, ROLES, Rules };
})();
