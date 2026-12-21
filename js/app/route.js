/* Route (ROUTE_PROPOSAL.md): the driver's planned stops for the week, Today's Route, the Route
 * tab, stop actions, ticks from deliveries, Call-In Delivery, Delete Route, Re-plan and Off-Duty carry-over.
 * Route is optional (decision 29): without a route nothing here shows on the Today screen.
 * Plans and stops live in tdg_route_plans / tdg_route_stops; changes go through the upload
 * queue (route.save, route.tick) so the driver's own route also changes without a connection.
 * Uploading a list and planning are in route_upload.js; the Team view is in route_team.js. */
(() => {
  "use strict";
  const App = window.TDG_APP;
  const { $, esc, icon, store, uuid, localDate, addDays, parseLocalDate, weekday, device, nowHHMM } = App;
  const P = () => window.TDG_ROUTE_PLAN;
  const S = () => App.S;
  const sb = () => window.supabaseClient;

  const ROUTE_KEY = "tdg_app_route_v1";
  const COSTS_KEY = "tdg_app_route_costs_v2";
  const KEPT = "Your change is kept on this phone and will upload automatically when the connection is back.";
  const reason = (e) => (navigator.onLine === false ? "No internet connection." : e?.message || "Request failed");

  /* ---------------- dates ---------------- */
  // The route's "today" is the open work day (it can run past midnight).
  const today = () => (App.canRecord() && S().day?.date) || localDate();
  function mondayOf(date) {
    const d = parseLocalDate(date);
    return addDays(date, d.getDay() === 0 ? -6 : 1 - d.getDay());
  }
  const isFriday = (date) => weekday(date) === "Fri";
  // Next Monday to Friday after a date, within the same week (Friday has none).
  function nextWorkday(date) {
    let d = addDays(date, 1);
    while (["Sat", "Sun"].includes(weekday(d))) d = addDays(d, 1);
    return mondayOf(d) === mondayOf(date) ? d : null;
  }
  const dayLabel = (d) => `${weekday(d)} ${d.slice(5).replace("-", "/")}`;

  /* ---------------- plan data ---------------- */
  // The driver's plans by week (Monday's date): the one truth. plan (this week) and next (next week) are
  // views of it for the screens that only know those two (upload calendar, T05).
  const R = () => (S().route ||= routeState());
  function routeState() {
    const { plan, next, weeks = {}, ...kept } = store.get(ROUTE_KEY, {}) || {};
    for (const p of [plan, next]) if (p?.weekStart && !weeks[p.weekStart]) weeks[p.weekStart] = p; // a copy kept before weeks
    const r = { tab: "mine", day: null, mode: "map", editOrder: null, team: {}, ...kept, weeks };
    const view = (offset) => ({
      get: () => r.weeks[addDays(mondayOf(today()), offset)] || null,
      set: (p) => { if (p) r.weeks[p.weekStart] = p; else delete r.weeks[addDays(mondayOf(today()), offset)]; },
    });
    return Object.defineProperties(r, { plan: view(0), next: view(7) });
  }
  function persist() {
    const r = R();
    store.set(ROUTE_KEY, { weeks: r.weeks, lists: r.lists || [], defaults: r.defaults || null });
  }
  // Screens name a plan by owner: "me" (this week), "next", "w:<Monday>" (any other week of the driver's).
  const ownerOf = (week) => (week === mondayOf(today()) ? "me" : `w:${week}`);
  const isOwn = (owner) => owner === "me" || owner === "next" || String(owner).startsWith("w:");
  // Days with stops in any week loaded on this phone: the next one after a day, and how many on a day.
  const allPlans = () => Object.values(R().weeks || {});
  const nextPlannedDay = (day) => allPlans().flatMap((p) => p.dates.filter((d) => d > day && dayStops(p, d).length)).sort()[0] || null;
  const stopsOn = (date) => { const p = R().weeks?.[mondayOf(date)]; return p ? dayStops(p, date).length : 0; };
  // Undelivered stops whose day has passed: kept, waiting for the driver to choose a new day (R06).
  const unscheduled = () => allPlans().flatMap((p) => p.stops.filter((s) => s.status === "pending" && s.date < today()).map((s) => ({ s, owner: ownerOf(p.weekStart) })))
    .sort((a, b) => a.s.date.localeCompare(b.s.date) || a.s.seq - b.s.seq);

  const newPlan = (ownerId, weekStart, start, end) => ({ id: uuid(), ownerId, weekStart, dates: [], start, end, listId: null, version: 0, notice: null, stops: [] });
  const mkStop = (c, extra = {}) => ({
    id: uuid(), acc: c.accountNumber || c.acc || "", name: c.accountName || c.name || "Stop", addr: c.accountAddress ?? c.addr ?? "", city: c.city || "", prov: c.province || c.prov || "",
    lat: c.lat ?? null, lng: c.lng ?? null, date: null, seq: 0, status: "pending", src: "list", next: false, carried: false, waitReplan: false,
    doneAt: "", doneRecord: "", visits: [], product: c.product || "", rte: c.rte || "", ...extra,
  });

  const planRow = (p) => ({ id: p.id, owner_id: p.ownerId, week_start: p.weekStart, dates: p.dates, start_point: p.start, end_point: p.end, list_id: p.listId || null });
  const stopRow = (s) => ({
    id: s.id, account_number: s.acc, name: s.name, address: s.addr, city: s.city, lat: s.lat, lng: s.lng, plan_date: s.date, seq: s.seq,
    status: s.status, source: s.src, deliver_next: !!s.next, carried: !!s.carried, wait_replan: !!s.waitReplan, done_at: s.doneAt || "",
    done_record: s.doneRecord || "", visits: s.visits || [], product: s.product || "", co2_rte: s.rte || "",
  });
  const fromRows = (p, stops) => ({
    id: p.id, ownerId: p.owner_id, weekStart: p.week_start, dates: (p.dates || []).slice().sort(), start: p.start_point, end: p.end_point,
    listId: p.list_id, version: p.version, notice: p.notice, updatedByName: p.updated_by_name, updatedAt: p.updated_at,
    stops: stops.filter((s) => s.plan_id === p.id).map((s) => ({
      id: s.id, acc: s.account_number, name: s.name, addr: s.address, city: s.city, prov: findCustomer(s.account_number)?.province || "", lat: s.lat, lng: s.lng, date: s.plan_date, seq: s.seq,
      status: s.status, src: s.source, next: s.deliver_next, carried: s.carried, waitReplan: s.wait_replan, doneAt: s.done_at,
      doneRecord: s.done_record, visits: s.visits || [], product: s.product, rte: s.co2_rte,
    })),
  });

  // A day's stops in route order: delivered ones first (in the order delivered), then the rest.
  function dayStops(plan, date) {
    const list = (plan?.stops || []).filter((s) => s.date === date && s.status !== "removed");
    const done = list.filter((s) => s.status === "done").sort((a, b) => String(a.doneAt).localeCompare(String(b.doneAt)) || a.seq - b.seq);
    return done.concat(list.filter((s) => s.status !== "done").sort((a, b) => a.seq - b.seq));
  }
  const pendingOn = (plan, date) => dayStops(plan, date).filter((s) => s.status === "pending");
  const activeStops = (plan) => (plan?.stops || []).filter((s) => s.status !== "removed");
  const assign = (date, list, from = 1) => list.forEach((s, i) => { s.date = date; s.seq = from + i; });
  function renumber(plan, date) { assign(date, dayStops(plan, date)); }
  function ensureDate(plan, date) { if (!plan.dates.includes(date)) { plan.dates.push(date); plan.dates.sort(); } }
  const dayColor = (plan, date) => `var(--d${(Math.max(0, plan.dates.indexOf(date)) % 5) + 1})`;
  // Where the driver is now on a day: the last delivered stop, or the start point.
  function curPos(plan, date) {
    const done = dayStops(plan, date).filter((s) => s.status === "done" && s.lat != null);
    return done.length ? done[done.length - 1] : plan.start;
  }

  /* ---------------- driving times and positions ---------------- */
  let costs = null;
  function costTable() {
    if (!costs) costs = P().costTable(store.get(COSTS_KEY, {}) || {});
    return costs;
  }
  function saveCosts() {
    const k = costs.known, keys = Object.keys(k);
    if (keys.length > 20000) keys.slice(0, keys.length - 15000).forEach((x) => delete k[x]); // the oldest go first
    try { store.set(COSTS_KEY, k); } catch { /* storage full: they are asked again next time */ }
  }
  async function fnError(error) {
    try { return new Error((await error.context.json()).error || error.message); } catch { return error; }
  }
  // The map services (not the address, not the account) did not answer: busy, refused, timed out,
  // or no connection. Planning goes on with what is known; the driver is told (2026-11-24 outage).
  const serviceDown = (error) => navigator.onLine === false || !!error?.down ||
    /map service|busy|daily limit|unavailable|timed out|failed to send|failed to fetch|network/i.test(String(error?.message || ""));
  const downError = (message) => Object.assign(new Error(message), { down: true });
  async function routeFn(body) {
    const r = await sb().functions.invoke("tdg-route", { body });
    if (r.error) throw await fnError(r.error);
    return r.data;
  }
  // Real driving times between all these points (one Matrix call); without a connection or when
  // the service is busy, the planning uses estimates and this returns false.
  async function ensureCosts(points) {
    const missing = P().missingPoints(costTable(), points);
    if (!missing.length) return true;
    try {
      const m = await routeFn({ action: "matrix", points: missing.map((p) => ({ lat: p.lat, lng: p.lng })) });
      costTable().add(missing, m.durations, m.distances);
      saveCosts();
      return true;
    } catch (error) {
      console.warn("Driving times not loaded; using estimates:", error.message);
      return false;
    }
  }
  // Customers' positions: found once on the server and kept on the customer (3.8). A found (auto)
  // one is asked again: the server keeps it while the address is the same, else finds it again.
  // The curb (decision 50) comes with it, worked out once per position.
  const posKey = (c) => `${Number(c.lat).toFixed(5)},${Number(c.lng).toFixed(5)}`;
  // found[id]: a position, or null (not found). unavailable: ids the services did not answer for (no
  // position known now). failed: ids of a request that failed as a whole (an older server, or no
  // connection): their saved positions, if any, are still good to use.
  async function locateCustomers(custs) {
    const need = custs.filter((c) => c && c.id && (c.lat == null || c.geoSource === "auto" || c.curbFor !== posKey(c)));
    const found = {}, unavailable = new Set(), failed = new Set();
    for (let i = 0; i < need.length; i += 100) {
      const ids = need.slice(i, i + 100).map((c) => c.id);
      try {
        const data = await routeFn({ action: "geocodeCustomers", ids });
        Object.assign(found, data.results);
        (data.unavailable || []).forEach((id) => unavailable.add(id));
      } catch (error) {
        if (!serviceDown(error)) throw error;
        console.warn("Customer positions not looked up; using the saved ones:", error.message);
        ids.forEach((id) => failed.add(id));
      }
    }
    for (const c of need) {
      const p = found[c.id];
      if (p) App.data.putCustomer({ ...c, lat: p.lat, lng: p.lng, geoSource: p.source, curb: p.curb ?? null, curbFor: p.curbFor || "" }, S().loc?.prov || "");
    }
    return { found, unavailable, failed };
  }
  // A position for an address, or null when it is not on the map. Throws an error with .down when the
  // map services did not answer, so the caller can carry on without the position.
  async function geocodeText(text) {
    let data;
    try { data = await routeFn({ action: "geocode", items: [{ key: "a", text }] }); } catch (error) {
      throw serviceDown(error) ? Object.assign(error, { down: true }) : error;
    }
    if ((data.unavailable || []).includes("a")) throw downError("The map service is not answering right now.");
    return data.results.a || null;
  }
  const findCustomer = (acc) => {
    const k = P().normAcc(acc);
    return k ? App.data.cachedCustomers().find((c) => P().normAcc(c.accountNumber) === k) || null : null;
  };
  // A position set by hand counts for stops planned before it too, at the customer's own address
  // (decision 73); a stop at the list's address keeps its own (decision 68).
  const manualPos = (s) => { const c = findCustomer(s.acc); return c && c.lat != null && c.geoSource === "manual" && P().sameAddress(s.addr, c.accountAddress) ? { lat: c.lat, lng: c.lng } : null; };
  const takeManualPos = (stops) => stops.forEach((s) => { if (s.status === "pending") Object.assign(s, manualPos(s)); });
  // A stop's curb bearing, while it is the one for the customer's current position (decisions 49–50).
  const curbOf = (s) => { const c = findCustomer(s.acc); return c && c.lat != null && posKey(s) === posKey(c) && c.curbFor === posKey(c) ? c.curb : null; };

  /* ---------------- server ---------------- */
  const pendingRoute = () => App.outbox.items().some((it) => it.kind.startsWith("route."));

  // The driver's plans from PAST_WEEKS ago on (every later week), the lists received and the default start point.
  // shortcut: undelivered stops older than PAST_WEEKS weeks are not looked for; widen it if drivers leave stops that long.
  const PAST_WEEKS = 8;
  async function load() {
    if (!App.canRecord()) return;
    const r = R(), me = S().session.userId, mon = mondayOf(today());
    const [plans, lists, defs] = await Promise.all([
      App.data.call(sb().from("tdg_route_plans").select("*").eq("owner_id", me).gte("week_start", addDays(mon, -7 * PAST_WEEKS))),
      App.data.call(sb().from("tdg_route_lists").select("*").eq("driver_id", me).neq("status", "replaced").gte("week_start", mon).order("sent_at", { ascending: false })),
      App.data.call(sb().from("tdg_route_defaults").select("start_point, end_point").eq("owner_id", me).maybeSingle()),
    ]);
    const ids = (plans.data || []).map((p) => p.id), stops = [];
    for (let i = 0; i < ids.length; i += 50) stops.push(...((await App.data.call(sb().from("tdg_route_stops").select("*").in("plan_id", ids.slice(i, i + 50)))).data || []));
    // Changes made on this phone and not uploaded yet win until they are uploaded.
    if (!pendingRoute()) r.weeks = Object.fromEntries((plans.data || []).map((p) => [p.week_start, fromRows(p, stops)]));
    rollWeek();
    r.lists = lists.data || [];
    r.defaults = defs.data ? { start: defs.data.start_point, end: defs.data.end_point } : r.defaults || null;
    persist();
  }
  // The week moved on: a past week stays only while it has undelivered stops (shown to be given a new day).
  function rollWeek() {
    const r = R(), mon = mondayOf(today());
    for (const [w, p] of Object.entries(r.weeks)) if (w < mon && !p.stops.some((s) => s.status === "pending")) delete r.weeks[w];
  }
  async function refresh() {
    rollWeek();
    try { await load(); } catch (error) { console.warn("Route not read from the server; using this phone's copy:", error.message); }
    rollWeek();
    App.render();
    replanWaiting().catch((error) => console.warn("Waiting stops not placed yet:", error.message));
  }

  // Upload queue: whole plans (base version for the conflict check) and single ticks.
  Object.assign(App.data.writes, {
    async "route.save"({ saves }) {
      try {
        const { data } = await App.data.call(sb().rpc("tdg_route_save", { p_saves: saves }));
        return { saved: data };
      } catch (error) {
        if (error.code === "P0409") return { conflict: true, message: error.message };
        throw error;
      }
    },
    async "route.tick"({ stopId, patch }) {
      try {
        const { data } = await App.data.call(sb().rpc("tdg_route_tick", { p_stop_id: stopId, p_patch: patch }));
        return { stop: data };
      } catch (error) {
        if (error.code === "P0002") return { gone: true }; // the stop was moved to another driver
        throw error;
      }
    },
    async "route.listAnswer"({ id, status }) {
      try {
        await App.data.call(sb().rpc("tdg_route_list_answer", { p_id: id, p_status: status }));
        return {};
      } catch (error) {
        if (error.code === "P0002") return { gone: true };
        throw error;
      }
    },
  });

  // After each accepted upload: new versions. A refused change brings the server's route back and
  // is reported at once, also when the queue sent it in the background (connection back, start-up).
  let conflictShowing = null;
  function uploaded(item, result) {
    if (!item.kind.startsWith("route.") || !S()) return;
    const r = R();
    if (item.kind === "route.save") {
      // An uploaded list being saved on the screen reports its own conflict (route_upload.js saveRoute).
      const batch = item.payload.op && item.payload.op === r.savingOp;
      if (result?.conflict) {
        if (batch) { r.batchConflict = result.message || "Route was just changed."; return; }
        conflictShowing = conflictShown(result.message || "Route was just changed by someone else.");
        return;
      }
      for (const v of result?.saved || []) {
        for (const p of [...allPlans(), ...Object.values(r.team || {})]) if (p && p.id === v.id) p.version = v.version;
      }
      // The received list is Planned only once its route is saved (same transaction on the server).
      for (const sv of item.payload.saves || []) { const l = sv.list_planned && (r.lists || []).find((x) => x.id === sv.list_planned); if (l) l.status = "planned"; }
      persist();
    }
  }

  // Saves the driver's own plan(s): on this phone first, then uploaded.
  async function commit(plans, { title, detail = "", notice = null, onClose = null } = {}) {
    persist();
    App.outbox.add("route.save", { saves: plans.map((p) => ({ plan: planRow(p), stops: p.stops.map(stopRow), base_version: p.version || null, notice })) });
    App.render();
    const before = conflictShowing;
    const res = await App.outbox.flush();
    if (conflictShowing !== before) { await conflictShowing; return false; }
    App.render();
    if (!title) return res.ok;
    if (res.ok) App.showResult(true, title, "Saved to Supabase.", detail, onClose);
    else App.showResult(false, `${title} on this phone`, reason(res.error), KEPT, onClose);
    return res.ok;
  }
  // An uploaded list's plans, one batch over every week it touches (T05): the server saves all of them in
  // one transaction, or none. state: "saved", "waiting" (kept on this phone, uploads by itself), "conflict"
  // (the server's route is shown again) or "failed" (refused for good: the phone's route is put back).
  async function commitBatch(plans, { listId = null } = {}) {
    const r = R(), op = uuid(), before = JSON.stringify(r.weeks);
    for (const p of plans) r.weeks[p.weekStart] = p;
    persist();
    const saves = plans.map((p, i) => ({ plan: planRow(p), stops: p.stops.map(stopRow), base_version: p.version || null, notice: null, strict: true, op, ...(i === 0 && listId ? { list_planned: listId } : {}) }));
    const item = App.outbox.add("route.save", { op, saves });
    r.savingOp = op; r.batchConflict = null;
    App.render();
    let res;
    try { res = await App.outbox.flush(); } finally { r.savingOp = null; }
    const mine = App.outbox.items().find((it) => it.id === item.id);
    if (r.batchConflict) {
      const message = r.batchConflict;
      r.batchConflict = null;
      try { await load(); } catch {}
      return { state: "conflict", message };
    }
    if (!mine) return { state: "saved" };
    if (mine.tries > 0 && App.outbox.lastError()?.transient === false) {
      App.outbox.remove(item.id);
      r.weeks = JSON.parse(before);
      persist();
      return { state: "failed", error: res.error };
    }
    return { state: "waiting", error: res.error };
  }
  async function conflictShown(msg) {
    try { await load(); } catch {}
    App.render();
    App.showResult(false, "Route was just changed", msg, "The latest version is shown now. Your change was not saved. Please make it again.");
    return false;
  }
  // A tick (or a visit) uploads on its own and never conflicts with other changes.
  function queueTick(stop, patch) {
    persist();
    App.outbox.add("route.tick", { stopId: stop.id, patch });
  }
  // Its delivery was deleted or changed to nothing delivered: the stop is not delivered any more.
  function untick(rec) {
    const s = (R().plan?.stops || []).find((x) => x.status === "done" && x.doneRecord && x.doneRecord === rec.clientRecordId);
    if (!s) return;
    Object.assign(s, { status: "pending", doneAt: "", doneRecord: "" });
    queueTick(s, { status: "pending", done_at: "", done_record: "", undo_record: rec.clientRecordId });
    App.outbox.flush();
  }

  /* ---------------- ticks from deliveries (3.4, decision 30) ---------------- */
  // The stop a delivery is for: the one it was started from, or this week's pending stop for the
  // same customer (today's first).
  function stopFor(acc, stopId) {
    const plan = R().plan;
    if (!plan || !App.canRecord()) return null;
    let s = stopId ? plan.stops.find((x) => x.id === stopId && x.status === "pending") : null;
    if (!s && acc) {
      const k = P().normAcc(acc);
      const hits = plan.stops.filter((x) => x.status === "pending" && x.acc && P().normAcc(x.acc) === k);
      s = hits.find((x) => x.date === today()) || hits[0] || null;
    }
    return s;
  }
  // Called after a delivery is saved: ticks its stop. Returns a line for the result dialog.
  function afterDelivery(rec, stopId = null) {
    const plan = R().plan, s = stopFor(rec.accountNumber, stopId);
    if (!s) return "";
    const day = today();
    // Nothing delivered: the stop goes to the end of the day for a later visit.
    if (!(Number(rec.deliveredVolume) > 0)) {
      s.visits = [...(s.visits || []), { t: rec.arrivalTime, note: rec.notes || "" }];
      s.next = false;
      s.seq = Math.max(0, ...dayStops(plan, s.date).map((x) => x.seq)) + 1;
      queueTick(s, { visits: s.visits, seq: s.seq, deliver_next: false });
      return "Nothing delivered. The stop moved to the end of today's route so you can come back later.";
    }
    const from = s.date;
    if (from !== day) { ensureDate(plan, day); s.date = day; }
    Object.assign(s, { status: "done", doneAt: rec.arrivalTime || nowHHMM(), doneRecord: rec.clientRecordId || "", next: false });
    renumber(plan, day);
    if (from !== day) renumber(plan, from);
    queueTick(s, { status: "done", done_at: s.doneAt, done_record: s.doneRecord, plan_date: s.date, seq: s.seq, deliver_next: false });
    return from !== day ? `Route stop ticked. It was planned for ${dayLabel(from)} and is taken off that day.` : "Route stop ticked.";
  }
  // A pending Call-In Delivery stop turns the Call-In switch on (decisions 64, 69); Emergency Charge stays the driver's choice (decision 65).
  const isCallIn = (acc, stopId) => stopFor(acc, stopId)?.src === "emergency";

  /* ---------------- map: the stops on OpenStreetMap streets (Leaflet, owner's decision 2026-10-28) ---------------- */
  // Screens are HTML strings (App.render), so routeMap leaves an empty box and the map is made as
  // soon as the box is on the page. Without a connection there are no streets, the stops still show.
  const TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  let maps = [], mapCount = 0;
  const cssColor = (c) => (c.startsWith("var(") ? getComputedStyle(document.documentElement).getPropertyValue(c.slice(4, -1)).trim() : c);
  const pin = (html, className) => window.L.divIcon({ html, className, iconSize: [24, 24], iconAnchor: [12, 12] });
  // Each day's road (decision 47): the straight line first, the road from openrouteservice once it
  // comes; kept on the phone by the points it goes through (the last 20 days drawn). Screens are drawn
  // again often: one request per road at a time, and after a refusal none for 5 minutes.
  const ROADS_KEY = "tdg_app_route_roads_v1";
  const asking = new Map(), refused = new Map();
  function roadLine(points) {
    const planned = App.routePlanner?.cached(points);
    if (planned) return Promise.resolve(planned.line);
    const key = points.map(posKey).join(";"), roads = store.get(ROADS_KEY, {}) || {};
    if (roads[key]) return Promise.resolve(roads[key]);
    if (navigator.onLine === false || Date.now() - (refused.get(key) || 0) < 300000) return Promise.resolve(null);
    if (!asking.has(key)) asking.set(key, routeFn({ action: "directions", points: points.map((p) => ({ lat: p.lat, lng: p.lng })) }).then(({ line }) => {
      const kept = store.get(ROADS_KEY, {}) || {}, keys = Object.keys(kept);
      keys.slice(0, Math.max(0, keys.length - 19)).forEach((k) => delete kept[k]);
      try { store.set(ROADS_KEY, { ...kept, [key]: line }); } catch { /* storage full: asked again next time */ }
      return line;
    }, (error) => {
      console.warn("Road not loaded; straight lines shown:", error.message);
      refused.set(key, Date.now());
      return null;
    }).finally(() => asking.delete(key)));
    return asking.get(key);
  }
  function mountMap(id, { layers, start, end, owner }) {
    const L = window.L, el = document.getElementById(id);
    for (const m of maps) if (!m.getContainer().isConnected) m.remove(); // maps of screens no longer shown
    maps = maps.filter((m) => m.getContainer().isConnected);
    if (!L || !el) return;
    const map = L.map(el, { scrollWheelZoom: false });
    // The app's pages are https://localhost: sent without a referrer (OpenStreetMap's tile policy for apps).
    L.tileLayer(TILES, { maxZoom: 19, referrerPolicy: App.inApp ? "no-referrer" : false,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(map);
    const at = (p) => [p.lat, p.lng];
    const bounds = [start, end].filter((p) => p?.lat != null).map(at);
    for (const ly of layers) {
      const color = cssColor(ly.color);
      const points = [start, ...ly.stops.map((x) => x.s), end || start].filter((p) => p?.lat != null);
      const line = L.polyline(points.map(at), { color, weight: 3, opacity: 0.6 }).addTo(map);
      if (points.length > 1) roadLine(points).then((road) => { if (road?.length > 1 && map.getContainer().isConnected) line.setLatLngs(road); });
      for (const { s, n } of ly.stops) {
        const m = L.marker(at(s), { icon: pin(`<span style="background:${color}">${n}</span>`, `map-dot${s.status === "done" ? " done" : ""}`), interactive: !!owner, keyboard: false }).addTo(map);
        if (owner) m.on("click", () => App.ACTIONS.stopTap({ id: s.id, owner }));
        bounds.push(at(s));
      }
    }
    if (start?.lat != null) L.marker(at(start), { icon: pin("S", "map-start"), interactive: false, keyboard: false }).addTo(map);
    map.fitBounds(bounds, { padding: [28, 28], maxZoom: 16 });
    maps.push(map);
  }
  function routeMap(plan, dates, owner) {
    const layers = dates.map((d) => ({ color: dayColor(plan, d), stops: dayStops(plan, d).map((s, i) => ({ s, n: i + 1 })).filter((x) => x.s.lat != null) }));
    const hidden = dates.reduce((n, d) => n + dayStops(plan, d).filter((s) => s.lat == null).length, 0);
    const cap = `<p class="map-cap">Where the stops are, in route order (S = start). Tap a numbered stop to open it.${hidden ? ` ${hidden} stop${hidden > 1 ? "s have" : " has"} no position yet and ${hidden > 1 ? "are" : "is"} not drawn.` : ""} Road data © OpenStreetMap contributors. Routing: OSRM / openrouteservice by HeiGIT.</p>`;
    const located = [plan.start, plan.end, ...layers.flatMap((ly) => ly.stops.map((x) => x.s))].some((p) => p?.lat != null);
    if (!located) return `<div class="empty">No positions to show yet.</div>${cap}`;
    const id = `routeMap${++mapCount}`;
    queueMicrotask(() => mountMap(id, { layers, start: plan.start, end: plan.end, owner }));
    return `<div class="map-wrap" id="${id}" role="img" aria-label="Map of the stops"></div>${cap}`;
  }

  /* ---------------- legs ---------------- */
  const fmtKm = (m) => { if (!Number.isFinite(m)) return "?"; const k = m / 1000; return k < 10 ? k.toFixed(1) : String(Math.round(k)); };
  const fmtMin = (s) => Number.isFinite(s) ? Math.max(1, Math.round(s / 60)) : "?";
  const fmtDur = (s) => { if (!Number.isFinite(s)) return "unknown"; const m = fmtMin(s); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`; };
  const legs = (plan, date) => {
    const list = dayStops(plan, date), road = App.routePlanner?.cached([plan.start, ...list, plan.end].filter(Boolean));
    return road ? { ...road, rows: list.map((stop, i) => ({ stop, ...road.legs[i] })), back: road.legs[list.length] } : P().legs(costTable(), plan.start, list, plan.end);
  };
  const planningInfo = (plan, date) => `<p class="hint">${esc(App.routePlanner?.note(plan.start, dayStops(plan, date), plan.end) || "Road turns not checked.")}</p>`;

  /* ---------------- Today's Route card (decision 11) ---------------- */
  const srcChips = (s) => [
    s.src === "emergency" ? `<span class="chip callin">${icon("callin", 12)} Call-in</span>` : "",
    s.src === "added" ? `<span class="chip brand">Added</span>` : "",
    s.carried ? `<span class="chip warn">Carried over</span>` : "",
    s.next && s.status === "pending" ? `<span class="chip brand">Deliver next</span>` : "",
    s.waitReplan ? `<span class="chip warn">Re-plan when online</span>` : "",
    s.lat == null && s.status === "pending" ? `<span class="chip warn">No position</span>` : "",
    s.visits?.length && s.status === "pending" ? `<span class="chip warn">Visited ${esc(s.visits[s.visits.length - 1].t)} · not delivered</span>` : "",
  ].join("");

  function noticeHtml(plan) {
    const n = plan?.notice;
    if (!n || !n.at || device.get(`routeNotice:${S().session.userId}`) === n.at) return "";
    const at = n.at ? `${localDate(new Date(n.at))} ${nowHHMM(new Date(n.at))}` : "";
    return `<div class="notice">${icon("update", 20)}<div class="grow"><b>Route updated by ${esc(n.by || "someone")}</b><div class="small muted num">${esc(at)}</div>
      <ul>${(n.items || []).map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div><button class="btn btn-sm btn-outline" data-action="dismissNotice">OK</button></div>`;
  }

  function todayCard() {
    if (!App.canRecord()) return "";
    const plan = R().plan, day = today();
    const list = plan ? dayStops(plan, day) : [];
    if (!list.length) return "";
    const done = list.filter((s) => s.status === "done").length;
    const L = legs(plan, day);
    const nx = L.rows.find((r) => r.stop.status === "pending");
    const out = App.day.status() === "out";
    return `<section class="card" aria-label="Today's route" style="--dc:${dayColor(plan, day)}">
      <div class="card-h"><h2>Today's Route</h2><span class="chip ${done === list.length ? "ok" : "brand"}">${done} / ${list.length} done</span></div>
      ${noticeHtml(plan)}
      ${nx ? `<div class="row" style="align-items:flex-start;margin-bottom:12px"><span class="num-badge">${L.rows.indexOf(nx) + 1}</span>
          <div class="grow"><div class="small muted num">Next stop · ${fmtKm(nx.m)} km · ${fmtMin(nx.s)} min</div><div class="rec-name">${esc(nx.stop.name)}</div><div class="rec-sub">${esc(nx.stop.addr)}</div><div class="rec-chips">${srcChips(nx.stop)}</div></div></div>
        <div class="grid2"><button class="btn btn-outline" data-action="navigate" data-id="${esc(nx.stop.id)}">${icon("nav", 18)} Navigate</button>
          <button class="btn btn-primary" data-action="startStop" data-id="${esc(nx.stop.id)}" ${out ? "disabled" : ""}>Start Delivery</button></div>`
        : `<p class="muted" style="margin:0 0 4px">All of today's stops are delivered.</p>`}
      <div class="grid2" style="margin-top:10px"><button class="btn btn-sm btn-outline" data-action="openRouteToday">${icon("list", 16)} Today's list</button>
        <button class="btn btn-sm btn-danger-outline" data-action="openDelete" data-owner="me" data-date="${day}" ${nx ? "" : "disabled"}>${icon("trash", 16)} Delete Route</button></div>
    </section>`;
  }

  /* ---------------- Route tab ---------------- */
  function dayChips(plan, sel, owner) {
    return `<div class="seg-tabs day-tabs" role="tablist">${plan.dates.map((d) => `
      <button class="${d === sel ? "on" : ""}" style="--dc:${dayColor(plan, d)}" data-action="routeDay" data-date="${d}" data-owner="${esc(owner)}"><span class="day-dot"></span>${d === today() ? "Today" : dayLabel(d)} · ${dayStops(plan, d).length}</button>`).join("")}</div>`;
  }
  function routeSum(plan, d) {
    const list = dayStops(plan, d), L = legs(plan, d);
    const done = list.filter((s) => s.status === "done").length;
    return `<div class="route-sum"><div class="num"><b>${list.length} stop${list.length === 1 ? "" : "s"}</b> · ${done} done<div class="small muted">${L.estimated ? "Estimated · " : ""}${L.unreachable ? "Road connection unavailable" : `${fmtKm(L.m)} km · ${fmtDur(L.s)} driving`}</div></div>
      <span class="segmented" role="group" aria-label="List or map">
        <button class="${R().mode === "list" ? "on" : ""}" data-action="routeMode" data-mode="list">List</button>
        <button class="${R().mode === "map" ? "on" : ""}" data-action="routeMode" data-mode="map">Map</button></span></div>${planningInfo(plan, d)}`;
  }
  function stopList(plan, date, owner) {
    const L = legs(plan, date);
    if (!L.rows.length) return `<div class="empty">No stops on this day.</div>`;
    const editing = R().editOrder === owner, drag = dragOn(owner, date);
    const pend = L.rows.filter((r) => r.stop.status === "pending").map((r) => r.stop);
    const first = date === today() ? pend[0] : null;
    return `<div class="stops" style="--dc:${dayColor(plan, date)}" ${drag ? dropAttrs(owner, date) : ""}>${L.rows.map(({ stop: s, m, s: secs }, i) => {
      const pi = pend.indexOf(s);
      const status = s.status === "done" ? `<span class="chip ok">${icon("check", 12)} Delivered ${esc(s.doneAt || "")}</span>` : "";
      return `<div class="stop-item" ${drag && s.status === "pending" ? dragAttrs(owner, s) : ""}><div class="leg">${i === 0 ? `From ${esc(plan.start?.name || "start")} · ` : ""}${fmtKm(m)} km · ${fmtMin(secs)} min</div>
        <div class="stop-row">
          <button class="stop ${s.status} ${s === first ? "next" : ""}" data-action="stopTap" data-id="${esc(s.id)}" data-owner="${esc(owner)}">
            <span class="num-badge">${s.status === "done" ? icon("check", 16) : i + 1}</span>
            <span class="grow"><span class="rec-name">${esc(s.name)}</span><span class="rec-sub">${esc(s.addr)}</span>
              <span class="rec-chips">${status}${srcChips(s)}${s === first ? `<span class="chip brand">Next</span>` : ""}</span></span>
          </button>
          ${editing && s.status === "pending" ? `<div class="ordbtns">
            <button data-action="moveUp" data-id="${esc(s.id)}" data-owner="${esc(owner)}" aria-label="Move up" ${pi === 0 ? "disabled" : ""}>${icon("up", 16)}</button>
            <button data-action="moveDown" data-id="${esc(s.id)}" data-owner="${esc(owner)}" aria-label="Move down" ${pi === pend.length - 1 ? "disabled" : ""}>${icon("down", 16)}</button></div>` : ""}
        </div></div>`;
    }).join("")}<div class="leg">${fmtKm(L.back.m)} km · ${fmtMin(L.back.s)} min back to ${esc(plan.end?.name || "the finish")}</div></div>`;
  }

  function renderRoute() {
    if (!App.canRecord()) return `<div class="empty">Route is not used by your role.</div>`;
    const r = R();
    const seg = `<span class="segmented" role="group" aria-label="Route view">
        <button class="${r.tab === "mine" ? "on" : ""}" data-action="routeTab" data-tab="mine">My route</button>
        <button class="${r.tab === "team" ? "on" : ""}" data-action="routeTab" data-tab="team">Team</button></span>`;
    return `<div class="page-h"><h1>Route</h1>${seg}</div>${r.tab === "team" ? App.routeTeam.renderTeam() : renderMine()}`;
  }

  // The week the Route page shows (the picked day's), and the weeks with a route to step to (T05).
  function viewWeek() {
    const r = R(), mon = mondayOf(today());
    const weeks = [...new Set([mon, ...allPlans().filter((p) => p.weekStart >= mon && activeStops(p).length).map((p) => p.weekStart)])].sort();
    if (!r.day || !weeks.includes(mondayOf(r.day))) {
      const plan = r.plan, day = today();
      r.day = plan && activeStops(plan).length ? (plan.dates.includes(day) ? day : plan.dates.find((d) => d >= day) || plan.dates[plan.dates.length - 1]) : day;
      if (!plan || !activeStops(plan).length) { const later = allPlans().filter((p) => p.weekStart > mon && activeStops(p).length).sort((a, b) => a.weekStart.localeCompare(b.weekStart))[0]; if (later) r.day = later.dates[0]; }
    }
    const week = mondayOf(r.day), i = weeks.indexOf(week);
    return { week, owner: ownerOf(week), plan: r.weeks[week] || null, prev: weeks[i - 1] || null, next: weeks[i + 1] || null };
  }
  const weekName = (w) => (w === mondayOf(today()) ? "This week" : w === addDays(mondayOf(today()), 7) ? "Next week" : `Week of ${dayLabel(w)}`);
  function weekNav(v, cls = "week-nav") {
    const btn = (w, dir) => `<button class="btn btn-sm btn-outline" data-action="routeWeek" data-week="${w || ""}" ${w ? "" : "disabled"} aria-label="${dir === "prev" ? "Earlier week" : "Later week"}${w ? `: ${esc(weekName(w))}` : ""}">${icon(dir === "prev" ? "back" : "chev", 16)}</button>`;
    return v.prev || v.next ? `<div class="${cls}" role="group" aria-label="Week">${btn(v.prev, "prev")}<b>${esc(weekName(v.week))}</b><span class="small muted num">${v.week} – ${addDays(v.week, 6)}</span>${btn(v.next, "next")}</div>` : "";
  }
  // Undelivered stops of days gone by: the app never deletes them (R06); the driver ticks them and gives
  // them a new day, or deletes the ones not needed (decision 74). The ticks are kept in R().ndTick.
  const ndTicked = () => unscheduled().filter((x) => (R().ndTick || []).includes(x.s.id));
  const ndBtns = (t) => `<button class="btn btn-sm btn-outline" data-action="moveDay" data-ticked="1" ${t ? "" : "disabled"}>${icon("calendar", 16)} Choose day${t ? ` for ${t}` : ""}</button>
    <button class="btn btn-sm btn-danger-outline" data-action="ndDelete" ${t ? "" : "disabled"}>${icon("trash", 16)} Delete${t ? ` ${t}` : ""}</button>`;
  function unscheduledCard() {
    const list = unscheduled(), t = ndTicked().length;
    if (!list.length) return "";
    const all = `<label class="toggle-row grow" style="padding:0"><input type="checkbox" id="ndAll" ${t === list.length ? "checked" : ""}> All ${list.length}</label>`;
    return `<section class="card" aria-label="Not delivered">
      <div class="card-h"><h2>Not delivered · choose a day</h2><span class="chip warn">${list.length}</span></div>
      <p class="muted small" style="margin:0 0 8px">Their day has passed. Tick the ones to keep and choose a day, or tick the ones not needed any more and delete them.</p>
      ${App.web ? `<div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid var(--line-strong)">${all}<span class="nd-btns" style="display:flex;gap:8px">${ndBtns(t)}</span></div>`
        : `<div style="padding:4px 0 10px;border-bottom:1px solid var(--line-strong)">${all}<div class="grid2 nd-btns" style="margin-top:8px">${ndBtns(t)}</div></div>`}
      ${list.map(({ s, owner }) => `<div class="mini-row" style="align-items:center"><label class="grow" style="display:flex;align-items:center;gap:10px;min-width:0"><input type="checkbox" name="ndTick" value="${esc(s.id)}" style="flex:none;width:22px;height:22px;accent-color:var(--brand)" ${(R().ndTick || []).includes(s.id) ? "checked" : ""}>
        <span style="min-width:0"><b class="ellipsis" style="display:block">${esc(s.name)}</b><span class="small muted">${esc(s.addr)} · was ${esc(dayLabel(s.date))}</span></span></label>
        <button class="btn btn-sm btn-outline" data-action="moveDay" data-id="${esc(s.id)}" data-owner="${esc(owner)}">${icon("calendar", 16)} Choose day</button></div>`).join("")}
    </section>`;
  }
  document.addEventListener("change", (e) => {
    const t = e.target, card = t.closest?.('section[aria-label="Not delivered"]');
    if (!card || (t.name !== "ndTick" && t.id !== "ndAll")) return;
    const boxes = [...card.querySelectorAll('input[name="ndTick"]')];
    if (t.id === "ndAll") boxes.forEach((x) => { x.checked = t.checked; });
    R().ndTick = boxes.filter((x) => x.checked).map((x) => x.value);
    card.querySelector("#ndAll").checked = R().ndTick.length === boxes.length;
    card.querySelector(".nd-btns").innerHTML = ndBtns(R().ndTick.length);
  });
  function ndDelete() {
    const gone = ndTicked();
    if (!gone.length) return;
    const n = gone.length, names = gone.slice(0, 3).map((x) => x.s.name), more = n - names.length;
    const who = more ? `${names.join(", ")} and ${more} more` : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
    App.showConfirm({
      title: n > 1 ? `Delete ${n} stops?` : "Delete this stop?", okText: "Delete", danger: true,
      msg: `${who} ${n > 1 ? "are" : "is"} taken off your route. Deliveries and Customers are not changed.`,
      onOk: async () => {
        const plans = [...new Set(gone.map((x) => planFor(x.owner)))];
        gone.forEach(({ s }) => { s.status = "removed"; });
        for (const p of plans) { for (const x of new Set(gone.map((g) => g.s.date))) renumber(p, x); p.dates = p.dates.filter((x) => dayStops(p, x).length); }
        R().ndTick = [];
        await commit(plans, { title: n > 1 ? "Stops deleted" : "Stop deleted", detail: `${who} ${n > 1 ? "were" : "was"} taken off your route.` });
      },
    });
  }

  function renderMine() {
    const r = R(), day = today(), v = viewWeek(), plan = v.plan, owner = v.owner;
    const top = noticeHtml(r.plan) + App.routeUpload.listCards() + unscheduledCard();
    if (!plan || !activeStops(plan).length) {
      return `${top}${weekNav(v)}
        <section class="card" style="text-align:center">
          <div class="ph-ic" style="margin:4px auto 12px">${icon("route", 32)}</div>
          <h2 style="margin:0 0 6px;font-size:18px">No route this week</h2>
          <p class="muted" style="margin:0 0 16px">Upload a delivery list, then choose the delivery dates. The app plans the Z02 (local) and Z01 (long distance) customers into daily routes. Route is optional: without it, check in and use Add Delivery as before.</p>
          <button class="btn btn-primary block lg" data-action="startUpload">${icon("upload", 20)} Upload List</button>
          <button class="btn btn-outline block" style="margin-top:10px" data-action="emergency">${icon("callin", 18)} Call-In Delivery</button>
        </section>`;
    }
    if (!plan.dates.includes(r.day)) r.day = plan.dates.includes(day) ? day : plan.dates.find((d) => d >= day) || plan.dates[plan.dates.length - 1];
    const d = r.day, editing = r.editOrder === owner;
    return `${top}${weekNav(v)}${dayChips(plan, d, owner)}${routeSum(plan, d)}
      ${r.mode === "map" ? routeMap(plan, [d], owner) : stopList(plan, d, owner)}
      <div class="grid2" style="margin-top:14px">
        ${v.week === addDays(mondayOf(day), 7) ? addStopBtn("btn btn-primary", 18, "grid-column:1/-1") : ""}
        <button class="btn btn-outline" data-action="emergency">${icon("callin", 18)} Call-In Delivery</button>
        <button class="btn btn-outline" data-action="startUpload">${icon("upload", 18)} Upload List</button>
        <button class="btn btn-outline" data-action="replan" data-owner="${esc(owner)}">${icon("update", 18)} Re-plan</button>
        ${canChangeDay(plan, d) ? changeDayBtn(d, owner) : ""}
        ${d >= day && pendingOn(plan, d).length > 1 ? `<button class="btn ${editing ? "btn-primary" : "btn-outline"}" data-action="editOrder" data-owner="${esc(owner)}">${editing ? "Save order" : "Change order"}</button>` : ""}
        ${deleteBtn(plan, d, owner)}
      </div>
      <p class="hint" style="text-align:center;margin-top:12px">${r.mode === "list" && d >= day ? "Hold a stop and slide it up or down to change the order. " : ""}Driving times only. Time at each customer is not counted, so there are no arrival times.</p>`;
  }

  /* ---------------- stop actions ---------------- */
  // owner: "me", "next" (next week), "w:<Monday>" (another week), "draft" (a plan being reviewed) or a driver's id (Team).
  const planFor = (owner) => (owner === "me" ? R().plan : owner === "next" ? R().next : owner === "draft" ? R().draft
    : String(owner).startsWith("w:") ? R().weeks[owner.slice(2)] || null : R().team[owner] || null);
  const findStop = (owner, id) => planFor(owner)?.stops.find((x) => x.id === id) || null;
  const canEditOthers = () => ["supervisor", "admin"].includes(S().role);
  const mayEdit = (owner) => owner === "draft" || owner === "next" || (isOwn(owner) ? App.canRecord() : canEditOthers());
  // In a list being reviewed only its new stops move; the stops already planned keep their day and order (R04).
  const draftLocked = (owner, s) => owner === "draft" && !s.isNew;

  function openStop(d) {
    const owner = d.owner, plan = planFor(owner), s = findStop(owner, d.id);
    if (!s) return;
    const own = owner === "me", draft = owner === "draft" || (isOwn(owner) && owner !== "me");
    const editable = mayEdit(owner) && !draftLocked(owner, s);
    const pend = s.status === "pending";
    const c = s.acc ? findCustomer(s.acc) : null;
    const list = dayStops(plan, s.date), first = list.filter((x) => x.status === "done").length + 1;
    const b = [];
    if (own && pend && s.date === today()) b.push(`<button class="btn btn-primary block lg" data-action="startStop" data-id="${esc(s.id)}" ${App.day.status() === "out" ? "disabled" : ""}>Start Delivery</button>`);
    if (own && pend) b.push(`<button class="btn btn-outline block" data-action="navigate" data-id="${esc(s.id)}">${icon("nav", 18)} Navigate</button>`);
    if (editable && pend) {
      // Move to stop N (decision 82, website): N is the stop's number on the map and in the list.
      if (App.web && s.date >= today() && list.length > first) b.push(`<div class="row"><label for="mtN">Move to</label>
        <input class="input num" id="mtN" type="text" inputmode="numeric" data-num="int" autocomplete="off" maxlength="3" style="flex:0 0 72px" placeholder="${list.indexOf(s) + 1}" aria-describedby="mtHint">
        <span>stop</span><button class="btn btn-sm btn-primary" data-action="doMoveTo">Save</button></div>
        <p class="hint" id="mtHint" style="margin:0">Now stop ${list.indexOf(s) + 1}. Type ${first} to ${list.length}; the other stops keep their order.</p>`);
      b.push(own || draft
        ? `<button class="btn btn-outline block" data-action="moveDay" data-id="${esc(s.id)}" data-owner="${esc(owner)}">${icon("calendar", 18)} Move to another day</button>`
        : `<div class="grid2"><button class="btn btn-outline" data-action="moveDay" data-id="${esc(s.id)}" data-owner="${esc(owner)}">${icon("calendar", 18)} Another day</button>
            <button class="btn btn-outline" data-action="moveDriver" data-id="${esc(s.id)}" data-owner="${esc(owner)}">${icon("swap", 18)} Another driver</button></div>`);
      // A new stop of a list being reviewed is taken off in Check customers, so every customer is planned once.
      if (owner !== "draft") b.push(`<button class="btn btn-danger-outline block" data-action="removeStop" data-id="${esc(s.id)}" data-owner="${esc(owner)}">${icon("trash", 18)} Remove (order cancelled)</button>`);
    }
    if (c && App.canAddCustomer() && owner !== "draft") b.push(`<button class="btn btn-sm btn-outline block" data-action="fixPos" data-id="${esc(c.id)}" data-stop="${esc(s.id)}" data-owner="${esc(owner)}">${icon("pin", 16)} Wrong position? Fix it</button>`);
    const when = s.status === "done" ? `<span class="chip ok">${icon("check", 12)} Delivered ${esc(s.doneAt || "")}</span>` : `<span class="chip">${s.date === today() ? "Today" : dayLabel(s.date)}</span>`;
    const whose = own ? "" : owner === "draft" ? (s.isNew ? " · New from this list" : " · Already planned") : draft ? "" : ` · ${esc(App.routeTeam.nameOf(owner))}'s route`;
    const road = App.routePlanner?.cached([plan.start, ...list, plan.end].filter(Boolean));
    const approach = road?.approaches?.[list.indexOf(s)];
    const heading = Number.isFinite(approach?.bearing) ? ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"][Math.round(approach.bearing / 45) % 8] : null;
    App.openSheet({
      title: esc(s.name),
      body: `<div class="kmbox" style="margin-bottom:12px"><b>${esc([s.addr, s.city].filter(Boolean).join(", "))}</b><div class="small muted">${s.acc ? `Acc ${esc(s.acc)}` : "Not in Customers"}${whose}</div><div class="rec-chips">${when}${srcChips(s)}</div></div>
        ${s.visits?.length ? s.visits.map((v) => `<p class="hint">Visited ${esc(v.t)} · nothing delivered${v.note ? `: ${esc(v.note)}` : ""}</p>`).join("") : ""}
        ${heading ? `<p class="hint">Planned road approach: travel ${heading}. ${approach.confirmed ? "Entrance confirmed." : "Entrance not confirmed; check access on arrival."} Google Maps may choose a different road.</p>` : ""}
        <div class="stack">${b.join("") || `<p class="muted small" style="margin:0">View only.</p>`}</div>`,
      data: { id: s.id, owner },
    });
  }

  // Google Maps directions to the stop (its position when it was set by hand, else the address).
  function navigate(d) {
    const s = findStop("me", d.id);
    if (!s) return;
    const p = manualPos(s) || (s.lat != null && findCustomer(s.acc)?.geoSource === "manual" ? s : null);
    const dest = p ? `${p.lat},${p.lng}` : [s.addr, s.city].filter(Boolean).join(", ");
    App.native.openExternal(`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}&travelmode=driving`);
  }

  function startStop(d) {
    const s = findStop("me", d.id);
    if (!s) return;
    App.closeSheet(false);
    const c = findCustomer(s.acc);
    App.flows.openAdd({ acc: c?.accountNumber || s.acc, name: s.name, addr: s.addr, city: s.city, route: c?.route || P().routeOf(s.rte) || "Z02", stopId: s.id });
  }

  // Move to another day: where it adds the least driving on that day. The driver's own stops may go to any
  // day from today on, also in another week (that week's plan, the same stop); a list being reviewed only
  // to its chosen days; someone else's within the week.
  function openMoveDay(d) {
    const ticked = d.ticked ? ndTicked() : null; // the ticked Not delivered stops, all to one day (decision 74)
    const owner = ticked ? ticked[0]?.owner : d.owner, plan = planFor(owner), s = ticked ? ticked[0]?.s : findStop(owner, d.id);
    if (!s) return;
    const moving = ticked ? ticked.map((x) => x.s) : [s], away = (x) => !moving.some((y) => y.date === x);
    const from = owner === "draft" || owner === "next" ? plan.dates[0] : today();
    let opts = plan.dates.filter((x) => x >= from && away(x));
    const own = isOwn(owner);
    if (own) opts = [...new Set([...opts, ...allPlans().flatMap((p) => p.dates.filter((x) => x >= today() && away(x) && dayStops(p, x).length))])].sort();
    if (owner !== "draft") {
      const last = plan.dates[plan.dates.length - 1] || from;
      const extra = nextWorkday(last >= from ? last : from);
      if (extra && extra >= today() && !opts.includes(extra) && away(extra)) opts.push(extra);
    }
    const count = (x) => (own ? stopsOn(x) : plan.dates.includes(x) ? dayStops(plan, x).length : 0);
    App.openSheet({
      title: ticked ? `Move ${moving.length} stop${moving.length > 1 ? "s" : ""}` : `Move ${esc(s.name)}`,
      body: `<p class="muted" style="margin:0 0 12px">${ticked ? esc(moving.map((y) => y.name).join(", ")) : `${esc(s.addr)} · now on ${s.date === today() ? "today" : dayLabel(s.date)}`}</p>
        ${opts.length ? `<div class="radio-list">${opts.map((x) => `<button data-action="doMoveDay" data-date="${x}">
          <span class="day-dot" style="--dc:${plan.dates.includes(x) ? dayColor(plan, x) : "var(--line-strong)"}"></span>
          <span class="grow"><b>${x === today() ? "Today" : weekday(x)}</b> <span class="num">${x}</span><div class="small muted">${count(x) ? `${count(x)} stops` : "New day"}</div></span>${icon("chev", 18)}</button>`).join("")}</div>`
          : `<p class="muted">${owner === "draft" ? "No other chosen day." : "No other day left this week."}</p>`}
        ${own ? `<div class="field" style="margin:14px 0 0"><label class="label" for="mdDate">Another day</label>
          <div class="row"><input class="input grow" type="date" id="mdDate" min="${localDate()}"><button class="btn btn-sm btn-outline" data-action="doMoveDay" data-date="">Move</button></div></div>` : ""}
        <p class="hint">${moving.length > 1 ? "Each stop goes" : "The stop goes"} where it adds the least driving on that day.</p>`,
      data: ticked ? { ids: moving.map((y) => y.id) } : { id: s.id, owner },
    });
  }
  function insertCheapest(plan, s, pos) {
    const list = dayStops(plan, s.date).filter((x) => x !== s);
    const done = list.filter((x) => x.status === "done"), pend = list.filter((x) => x.status !== "done");
    const from = pos || (done.length ? done[done.length - 1] : plan.start);
    pend.splice(s.lat == null ? pend.length : P().cheapestIndex(costTable(), from, pend, plan.end, s), 0, s);
    assign(s.date, done.concat(pend));
  }
  // A new stop on its day without changing the other stops' order (decision 61): first of the
  // undelivered stops for "Deliver next", otherwise where it adds the least driving.
  function placeStop(plan, s, pos) {
    if (!s.next) return insertCheapest(plan, s, pos);
    const list = dayStops(plan, s.date).filter((x) => x !== s);
    assign(s.date, list.filter((x) => x.status === "done").concat([s], list.filter((x) => x.status !== "done")));
  }
  async function doMoveDay(d) {
    const { id, owner } = S().sheet.data;
    const to = d.date || document.getElementById("mdDate")?.value || "";
    if (!d.date && !(/^\d{4}-\d{2}-\d{2}$/.test(to) && to >= localDate())) return App.sheetErr("Choose a day from today on.");
    if (S().sheet.data.ids) return moveTicked(S().sheet.data.ids, to);
    const plan = planFor(owner), s = findStop(owner, id), from = s.date;
    if (owner === "draft" && !plan.dates.includes(to)) return App.sheetErr("Choose one of the delivery dates of this list.");
    App.closeSheet(false);
    // Another week: that week's plan takes the same stop, both saved in one upload (one transaction).
    const week = mondayOf(to), other = isOwn(owner) && week !== plan.weekStart;
    const target = other ? R().weeks[week] || newPlan(plan.ownerId, week, plan.start, plan.end) : plan;
    if (other) { plan.stops = plan.stops.filter((x) => x !== s); target.stops.push(s); R().weeks[week] = target; }
    ensureDate(target, to);
    s.date = to; s.next = false;
    await ensureCosts([target.start, target.end, ...dayStops(target, to)]);
    insertCheapest(target, s);
    renumber(plan, from);
    if (owner === "draft") { App.render(); return App.snackbar(`Moved to ${dayLabel(to)}.`); }
    if (other) { R().day = to; return commit([plan, target], { title: "Stop moved", detail: `${s.name} moved to ${dayLabel(to)}.` }); }
    await save(owner, plan, "Stop moved", `${s.name} moved to ${dayLabel(to)}.`, `${s.name} moved to ${dayLabel(to)}`);
  }
  // The ticked Not delivered stops to one day, each where it adds the least driving; one save over every week touched.
  async function moveTicked(ids, to) {
    App.closeSheet(false);
    const list = unscheduled().filter((x) => ids.includes(x.s.id));
    if (!list.length) return;
    const week = mondayOf(to), first = planFor(list[0].owner);
    const target = R().weeks[week] || newPlan(first.ownerId, week, first.start, first.end), plans = new Set([target]);
    R().weeks[week] = target;
    ensureDate(target, to);
    await ensureCosts([target.start, target.end, ...dayStops(target, to), ...list.map((x) => x.s)]);
    for (const { s, owner } of list) {
      const plan = planFor(owner), from = s.date;
      if (plan !== target) { plan.stops = plan.stops.filter((x) => x !== s); target.stops.push(s); }
      plans.add(plan);
      s.date = to; s.next = false;
      insertCheapest(target, s);
      renumber(plan, from);
    }
    R().ndTick = [];
    R().day = to;
    const n = list.length;
    await commit([...plans], { title: n > 1 ? "Stops moved" : "Stop moved", detail: `${n > 1 ? `${n} stops` : list[0].s.name} moved to ${dayLabel(to)}.` });
  }

  /* ---------------- Change day (ROUTE_SWAP_PROPOSAL.md) ---------------- */
  // A whole day's route to another day. Undelivered stops go; delivered ones and Call-In Delivery stops
  // (dispatch asked for that day) stay.
  const movable = (plan, date) => pendingOn(plan, date).filter((s) => s.src !== "emergency");
  const canChangeDay = (plan, date) => date >= today() && movable(plan, date).length > 0;
  function changeDayBtn(date, owner, cls = "btn btn-outline") {
    return `<button class="${cls}" data-action="changeDay" data-date="${date}" data-owner="${esc(owner)}">${icon("calendar", 18)} Change day</button>`;
  }
  function openChangeDay(d) {
    const { owner, date: from } = d, plan = planFor(owner);
    // Today or later in the plan's week, weekends too (the Delivery dates calendar offers them).
    const opts = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(plan.weekStart, i)).filter((x) => x >= today() && x !== from);
    const name = (x) => (x === today() ? "Today" : weekday(x));
    App.openSheet({
      title: `Change ${name(from)}'s route`,
      body: `<p class="muted" style="margin:0 0 12px">${movable(plan, from).length} undelivered stop${movable(plan, from).length === 1 ? "" : "s"}. Choose the day to deliver ${name(from)}'s route.</p>
        ${opts.length ? `<div class="radio-list">${opts.map((x) => {
          const n = movable(plan, x).length;
          return `<button data-action="doChangeDay" data-date="${x}">
            <span class="day-dot" style="--dc:${plan.dates.includes(x) ? dayColor(plan, x) : "var(--line-strong)"}"></span>
            <span class="grow"><b>${name(x)}</b> <span class="num">${x}</span><div class="small muted">${n ? `${n} stop${n === 1 ? " goes" : "s go"} to ${name(from)}` : "No stops to swap"}</div></span><span class="chip ${n ? "brand" : ""}">${n ? "Swap" : "Move"}</span></button>`;
        }).join("")}</div>` : `<p class="muted">No other day left this week.</p>`}`,
      data: { owner, from },
    });
  }
  async function doChangeDay(d) {
    const { owner, from } = S().sheet.data, to = d.date, plan = planFor(owner);
    App.closeSheet(false);
    const going = movable(plan, from), coming = movable(plan, to);
    // Both days are nothing but these stops: each route is the same drive on its new day.
    const whole = dayStops(plan, from).length === going.length && dayStops(plan, to).length === coming.length;
    const put = (date, list) => { list.forEach((s) => { s.next = false; }); assign(date, list, dayStops(plan, date).length - movable(plan, date).length + 1); };
    ensureDate(plan, to);
    put(to, going);
    put(from, coming);
    if (!whole) {
      await ensureCosts([plan.start, plan.end, ...dayStops(plan, from), ...dayStops(plan, to)]); // estimates without a connection
      for (const x of [from, to]) if (pendingOn(plan, x).length) await reorderToday(plan, x, curPos(plan, x));
    }
    if (!dayStops(plan, from).length) plan.dates = plan.dates.filter((x) => x !== from);
    const detail = `${weekday(from)}'s route is now on ${dayLabel(to)}.${coming.length ? ` ${weekday(to)}'s route is now on ${dayLabel(from)}.` : ""}`;
    if (owner === "me" || String(owner).startsWith("w:")) R().day = to;
    if (owner === "next") R().nextDay = to;
    if (owner === "draft") { App.render(); return App.snackbar(detail); }
    await save(owner, plan, "Route day changed", detail);
  }

  function removeStop(d) {
    const owner = d.owner, plan = planFor(owner), s = findStop(owner, d.id);
    App.showConfirm({
      title: "Remove this stop?", okText: "Remove", danger: true,
      msg: `${s.name}, ${s.addr}. Use this when the order is cancelled. It will not go to the undelivered list.`,
      onOk: async () => {
        App.closeSheet(false);
        s.status = "removed";
        renumber(plan, s.date);
        if (owner === "draft") { App.render(); return App.snackbar("Stop removed."); }
        await save(owner, plan, "Stop removed", `${s.name} was removed from ${owner === "me" ? "your" : `${App.routeTeam.nameOf(owner)}'s`} route.`, `${s.name} removed (order cancelled)`);
      },
    });
  }

  /* ---------------- Delete stops (decisions 54, 62-63) ---------------- */
  // Tick undelivered stops of one day, or delete the whole route's undelivered stops (then upload the
  // list again to plan from new). Delivered stops and deliveries stay; the others keep their order.
  const deletable = (plan, owner) => (plan?.stops || []).filter((s) => s.status === "pending" && (owner === "next" || s.date >= today()));
  function deleteBtn(plan, date, owner, cls = "btn btn-danger-outline") {
    return deletable(plan, owner).length ? `<button class="${cls}" data-action="openDelete" data-date="${date}" data-owner="${esc(owner)}">${icon("trash", 18)} Delete stops</button>` : "";
  }
  function openDelete(d) {
    const owner = d.owner || "me", plan = planFor(owner), date = d.date || today(), all = deletable(plan, owner);
    if (!all.length) return;
    const un = date >= today() || owner === "next" ? pendingOn(plan, date) : [], name = date === today() ? "today" : dayLabel(date);
    App.openSheet({
      title: "Delete stops",
      body: `${un.length ? `<p class="muted" style="margin:0 0 8px">Tick the stops to take off ${name}'s route. Delivered stops stay; the others keep their order.</p>
        <label class="toggle-row"><input type="checkbox" id="delAll"> All ${un.length} undelivered stop${un.length > 1 ? "s" : ""} of ${name}</label>
        <div class="divider"></div>
        ${un.map((s) => `<label class="toggle-row"><input type="checkbox" name="delStop" value="${esc(s.id)}"><span><b>${esc(s.name)}</b><span class="small muted" style="display:block;font-weight:400">${esc(s.addr)}</span></span></label>`).join("")}`
        : `<p class="muted" style="margin:0 0 8px">No undelivered stops on ${name}.</p>`}
        <div class="divider"></div>
        <button class="btn btn-danger-outline block" data-action="deleteStops" data-scope="route">${icon("trash", 18)} Delete the whole route (${all.length})</button>
        <p class="hint">Every undelivered stop of ${owner === "next" ? "next week" : owner === "me" ? "this week from today on" : `the week of ${dayLabel(plan.weekStart)}`}. Other weeks are not changed. Upload the list again to plan from new.</p>`,
      footer: `<button class="btn btn-outline" data-action="sheetCancel">Cancel</button>${un.length ? `<button class="btn btn-bad" data-action="deleteStops" data-scope="ticked">Delete ticked</button>` : ""}`,
      data: { owner, date },
    });
  }
  App.onChange.delAll = (t) => document.querySelectorAll('#sheet input[name="delStop"]').forEach((x) => { x.checked = t.checked; });
  function deleteStops(d) {
    const { owner, date } = S().sheet.data, plan = planFor(owner), whole = d.scope === "route";
    const ticked = new Set([...document.querySelectorAll('#sheet input[name="delStop"]:checked')].map((x) => x.value));
    const gone = whole ? deletable(plan, owner) : pendingOn(plan, date).filter((s) => ticked.has(s.id));
    if (!gone.length) return App.snackbar("Tick the stops to delete first.");
    const n = gone.length, word = `${n} stop${n > 1 ? "s" : ""}`, day = date === today() ? "today's" : `${dayLabel(date)}'s`;
    App.showConfirm({
      title: whole ? "Delete the whole route?" : n > 1 ? `Delete ${word}?` : "Delete this stop?", okText: "Delete", danger: true,
      msg: whole ? `All ${word} not yet delivered are taken off the route. Delivered stops and deliveries stay.`
        : `${n > 1 ? `${word} are` : `${gone[0].name}, ${gone[0].addr}, is`} taken off ${day} route. The other stops keep their order.`,
      onOk: async () => {
        App.closeSheet(false);
        gone.forEach((s) => { s.status = "removed"; });
        for (const x of new Set(gone.map((s) => s.date))) renumber(plan, x);
        plan.dates = plan.dates.filter((x) => dayStops(plan, x).length);
        const title = whole ? "Route deleted" : n > 1 ? "Stops deleted" : "Stop deleted";
        await save(owner, plan, title, whole ? `${word} were taken off the route.` : `${n > 1 ? `${word} were` : `${gone[0].name} was`} taken off ${day} route.`, whole ? "Route deleted" : `${word} deleted`);
      },
    });
  }

  // Saves a plan after a change: the driver's own through the upload queue, someone else's at once.
  function save(owner, plan, title, detail, noticeItem) {
    if (isOwn(owner)) return commit([plan], { title, detail });
    return App.routeTeam.saveOther([plan], title, detail, noticeItem);
  }

  // Re-plan: today's remaining stops from the last delivered one; later days split again, which
  // undoes the driver's order and day changes, so that is asked first (decision 61). Only the one
  // week shown is re-planned, and the question names its days (T03 §3.6).
  function replan(d) {
    const owner = d.owner || "me", plan = planFor(owner);
    if (!plan) return;
    if (navigator.onLine === false) return App.showResult(false, "Re-plan needs a connection", "No internet connection.", "The route on this phone is unchanged. Try again when the connection is back.");
    const days = plan.dates.filter((x) => x >= today() && pendingOn(plan, x).length);
    if (!days.length) return App.snackbar("No undelivered stops to re-plan in this week.");
    return confirmReplan(() => doReplan(owner, plan), `${days.map(dayLabel).join(", ")}${isOwn(owner) ? `. Other weeks are not changed` : ""}`);
  }
  const confirmReplan = (onOk, scope = "") => App.showConfirm({ title: "Re-plan the route?", okText: "Re-plan", msg: `The system plans the order and the days again${scope ? ` for ${scope}` : ""}. Order and day changes you made are replaced.`, onOk });
  async function doReplan(owner, plan) {
    const original = plan, snapshot = JSON.stringify(plan);
    plan = JSON.parse(snapshot);
    planning.begin();
    try {
    await App.syncRegion(); // customers' positions changed since the last download
    takeManualPos(plan.stops);
    const day = today(), later = plan.dates.filter((x) => x > day), hasToday = plan.dates.includes(day);
    const laterStops = plan.stops.filter((s) => s.status === "pending" && s.date > day);
    await ensureCosts([plan.start, plan.end, ...activeStops(plan)]);
    if (hasToday) await reorderToday(plan, day, curPos(plan, day), true);
    // shortcut: the day split takes 1-5 days; a week with more later days (weekends) has each day ordered on its own.
    if (later.length > 5) { for (const x of later) if (pendingOn(plan, x).length) await reorderToday(plan, x, plan.start, true); }
    else if (later.length && laterStops.length) await planDates(plan, later, laterStops);
    plan.stops.forEach((s) => { s.waitReplan = false; });
    const detail = `${hasToday ? "Today's remaining stops now start from the last delivered stop." : ""}${later.length ? " Later days were re-planned." : ""}${planning.estimated() ? ` ${ESTIMATED}` : ""}`.trim();
    if (JSON.stringify(original) !== snapshot || planFor(owner) !== original) throw new Error("The route changed while planning. Please try again.");
    Object.assign(original, plan);
    await save(owner, original, "Route re-planned", detail, "Route re-planned");
    } catch (error) { App.showResult(false, "Route not re-planned", reason(error), "Your saved route is unchanged."); }
  }
  // Undelivered stops ordered from a position; "Deliver next" stops go first (decision 18).
  async function reorderToday(plan, date, pos, full = false) {
    const list = dayStops(plan, date);
    const done = list.filter((s) => s.status === "done"), pend = list.filter((s) => s.status === "pending");
    const first = pend.filter((s) => s.next);
    const from = first.length ? first[first.length - 1] : pos, pending = pend.filter((s) => !s.next);
    let rest;
    if (full && pending.length) rest = (await plannedGroups(from, plan.end, pending, 1))[0];
    else rest = (await splitInBackground(from, plan.end, pending, 1))[0];
    assign(date, done.concat(first, rest));
  }
  // Stops split over days (3.3), after any stops already delivered on those days.
  async function planDates(plan, dates, stops) {
    const groups = await plannedGroups(plan.start, plan.end, stops, dates.length);
    dates.forEach((d) => ensureDate(plan, d));
    dates.forEach((d, i) => assign(d, groups[i], plan.stops.filter((s) => s.date === d && s.status === "done").length + 1));
  }
  // An uploaded list's new stops (already in plan.stops) split over the chosen days. A day's stops planned
  // before keep their order; each new one goes where it adds the least driving (R04). Every new stop gets
  // exactly one of the days; a day may get none when there are fewer stops than days.
  async function planNew(plan, dates, fresh) {
    const groups = await plannedGroups(plan.start, plan.end, fresh, dates.length);
    const placed = groups.flat();
    if (placed.length !== fresh.length || new Set(placed).size !== fresh.length || fresh.some((s) => !placed.includes(s))) throw new Error("The planner did not place every customer once. Please try again.");
    for (const [i, d] of dates.entries()) {
      const group = groups[i] || [], before = dayStops(plan, d); // the new stops have no day yet
      ensureDate(plan, d);
      if (!before.length) { assign(d, group); continue; }
      await ensureCosts([plan.start, plan.end, ...before, ...group]);
      for (const s of group) { s.date = d; insertCheapest(plan, s); }
    }
  }
  let estimatedRun = false;
  const planning = { begin: () => { estimatedRun = false; }, estimated: () => estimatedRun };
  const ESTIMATED = "Driving times are estimates because the map service is not answering. Re-plan when it is back for the shortest order.";
  async function plannedGroups(start, end, stops, days) {
    const urban = stops.every((s) => P().routeOf(s.rte) !== "Z01");
    let road = null;
    if (urban && stops.length && App.routePlanner) {
      const note = setTimeout(() => planningNote(true, true), 200);
      try { road = await App.routePlanner.plan(start, end, stops, days, curbOf); }
      finally { clearTimeout(note); planningNote(false); }
    }
    if (road) return road;
    // Without the map service the plan uses estimated driving times (straight-line distance), as the
    // first Route did; the screens mark them Estimated and the driver is told to Re-plan later.
    if (!await ensureCosts([start, end, ...stops])) estimatedRun = true;
    const groups = await splitInBackground(start, end, stops, days);
    if (groups.some((g) => P().legs(costTable(), start, g, end).unreachable)) throw new Error("Some stops cannot be connected by road. Check their positions before planning.");
    return groups;
  }

  /* ---------------- planning off the screen's thread (owner's choice 2026-10-28) ---------------- */
  // Splitting days runs in a Web Worker (js/route_worker.js) so the screen never freezes; it stops
  // itself after PLAN_LIMIT_MS with the best plan found so far. "Planning your route…" shows when it
  // takes longer than a moment. Where no worker can run, the same code runs here.
  const PLAN_LIMIT_MS = 3000;
  let worker = null, jobs = 0;
  function inWorker(msg) {
    return new Promise((resolve, reject) => {
      try { worker ||= new Worker("js/route_worker.js?v=4"); } catch (error) { return reject(error); }
      const id = ++jobs, w = worker;
      const stop = () => { clearTimeout(timer); w.removeEventListener("message", got); w.removeEventListener("error", failed); };
      const got = (e) => { if (e.data?.id !== id) return; stop(); if (e.data.error) reject(new Error(e.data.error)); else resolve(e.data.groups); };
      const failed = (e) => { stop(); worker = null; e.preventDefault?.(); reject(new Error(e.message || "Planning worker failed")); };
      const timer = setTimeout(() => { stop(); w.terminate(); worker = null; reject(new Error("Planning worker timed out")); }, PLAN_LIMIT_MS + 1500);
      w.addEventListener("message", got);
      w.addEventListener("error", failed);
      w.postMessage({ id, ...msg });
    });
  }
  async function splitInBackground(start, end, stops, days) {
    const note = setTimeout(() => planningNote(true), 200);
    try {
      const pts = [start, end, ...stops].filter((p) => p?.lat != null).map(P().pointKey), known = costTable().known, sub = {};
      for (const a of pts) for (const b of pts) if (`${a}>${b}` in known) sub[`${a}>${b}`] = known[`${a}>${b}`];
      const at = (p) => (p ? { lat: p.lat ?? null, lng: p.lng ?? null } : null);
      try {
        const groups = await inWorker({ start: at(start), end: at(end), stops: stops.map((s) => ({ addr: s.addr, city: s.city, prov: s.prov, ...at(s) })), days, regional: stops.every((s) => P().routeOf(s.rte) !== "Z01"), curbs: stops.map(curbOf), known: sub, limit: PLAN_LIMIT_MS });
        return groups.map((g) => g.map((i) => stops[i]));
      } catch (error) {
        console.warn("Planning on the screen's thread:", error.message);
        return (stops.every((s) => P().routeOf(s.rte) !== "Z01") ? P().splitRegions : P().splitDays)(costTable(), start, end, stops, days, { curbOf, until: Date.now() + 100 });
      }
    } finally {
      clearTimeout(note);
      planningNote(false);
    }
  }
  function planningNote(on, cancellable = false) {
    const el = document.getElementById("planBusy");
    if (!on) return el?.remove();
    if (!el) document.body.insertAdjacentHTML("beforeend", `<div class="plan-busy" id="planBusy" role="status" aria-live="polite"><div><span class="spin" aria-hidden="true"></span>Planning your route…${cancellable ? '<button class="btn btn-sm btn-outline" data-action="cancelPlanning">Cancel</button>' : ""}</div></div>`);
  }

  // Change order: up and down buttons, then Save order.
  function toggleEditOrder(d) {
    const r = R(), owner = d.owner, plan = planFor(owner);
    if (r.editOrder !== owner) {
      r.editOrder = owner;
      r.mode = "list"; // the up/down arrows are only on the list
      r.orderSnap = plan.stops.map((s) => [s.id, s.seq, s.next]);
      return App.render();
    }
    r.editOrder = null;
    plan.stops.forEach((s) => { if (s.status === "pending") s.next = false; });
    save(owner, plan, "Order saved", "The new stop order is saved.", "Stop order changed");
  }
  function moveOrder(d, dir) {
    const plan = planFor(d.owner), s = findStop(d.owner, d.id);
    const pend = pendingOn(plan, s.date), i = pend.indexOf(s), j = i + dir;
    if (j < 0 || j >= pend.length) return;
    [pend[i].seq, pend[j].seq] = [pend[j].seq, pend[i].seq];
    App.render();
  }

  /* ---------------- drag to reorder (ROUTE_ORDER_PROPOSAL.md, decisions 59-61) ---------------- */
  // Hold an undelivered stop, then slide it up or down, or into another day's card (Your route,
  // Next week). Saved on release, except while Change order is on: Save order saves then.
  const HOLD_MS = 450, SLOP = 8;
  let drag = null, swallow = false;
  const dragOn = (owner, date) => date >= today() && mayEdit(owner);
  const dropAttrs = (owner, date) => `data-drop="${date}" data-drop-owner="${esc(owner)}"`;
  const dragAttrs = (owner, s) => (draftLocked(owner, s) ? `data-lock="${esc(s.id)}"` : `data-drag="${esc(s.id)}" data-drag-owner="${esc(owner)}"`);
  const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
  function lift() {
    if (!drag.el.isConnected) return dragStop();
    drag.on = true;
    drag.el.classList.add("lifted");
    drag.lists = [...$("#content").querySelectorAll("[data-drop]")].filter((b) => b.dataset.dropOwner === drag.owner);
    drag.scroll = setInterval(autoScroll, 16);
  }
  function dragStop() {
    if (!drag) return;
    clearTimeout(drag.timer); clearInterval(drag.scroll);
    drag.el.classList.remove("lifted");
    drag = null;
  }
  // The stop goes before the first undelivered stop below the finger, in the day under the finger.
  function place() {
    const { el, y } = drag;
    const gap = (b) => { const r = b.getBoundingClientRect(); return y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0; };
    const box = drag.lists.reduce((a, b) => (gap(b) < gap(a) ? b : a), drag.lists[0]);
    if (!box) return;
    const items = [...box.children].filter((x) => x !== el && x.matches(".stop-item, .mini-stop"));
    const below = items.find((x) => (x.dataset.drag || x.dataset.lock) && mid(x) > y);
    if (below) { if (below.previousElementSibling !== el) below.before(el); }
    else if (items.length) { if (items[items.length - 1].nextElementSibling !== el) items[items.length - 1].after(el); }
    else box.prepend(el);
  }
  function autoScroll() {
    const box = $("#content"), sc = box.scrollHeight > box.clientHeight ? box : document.scrollingElement;
    const r = sc === box ? box.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    const dy = drag.y < r.top + 56 ? -12 : drag.y > r.bottom - 56 ? 12 : 0;
    if (dy) { sc.scrollTop += dy; place(); }
  }
  async function drop(d) {
    const box = d.el.closest("[data-drop]");
    const owner = d.owner, plan = planFor(owner), s = findStop(owner, d.id), date = box?.dataset.drop;
    if (!box || !s || s.status !== "pending") return App.render();
    // data-lock: a stop that stays in its place (already planned, in a list being reviewed) but counts for the order.
    const order = [...box.querySelectorAll("[data-drag], [data-lock]")].map((x) => findStop(owner, x.dataset.drag || x.dataset.lock)).filter(Boolean);
    return reorder(owner, plan, s, date, order);
  }
  // Move to stop N (decision 82): the number counts delivered stops too, as on the map.
  function doMoveTo() {
    const { id, owner } = S().sheet.data, plan = planFor(owner), s = findStop(owner, id);
    if (!s || s.status !== "pending") return App.closeSheet(false);
    const list = dayStops(plan, s.date), first = list.filter((x) => x.status === "done").length + 1;
    const n = Number(document.getElementById("mtN")?.value || NaN);
    if (!Number.isInteger(n) || n < first || n > list.length) return App.sheetErr(`Type a stop number from ${first} to ${list.length}.`);
    App.closeSheet(false);
    const order = pendingOn(plan, s.date).filter((x) => x !== s);
    order.splice(n - first, 0, s);
    return reorder(owner, plan, s, s.date, order);
  }
  // s goes to date, whose undelivered stops take this order; saved at once, except while Change order is on.
  async function reorder(owner, plan, s, date, order) {
    const from = s.date, was = pendingOn(plan, date);
    if (date === from && order.length === was.length && order.every((x, i) => x === was[i])) return App.render();
    ensureDate(plan, date);
    s.date = date;
    const pend = order.concat(pendingOn(plan, date).filter((x) => !order.includes(x)));
    pend.forEach((x) => { x.next = false; }); // the driver's order is the order now
    assign(date, dayStops(plan, date).filter((x) => x.status === "done").concat(pend));
    if (date !== from) renumber(plan, from);
    const same = date === from, msg = same ? "Order saved." : `Moved to ${dayLabel(date)}.`;
    App.render();
    if (owner === "draft") { App.snackbar(msg); ensureCosts([plan.start, plan.end, ...dayStops(plan, date)]).then(() => App.render()); return; }
    if (R().editOrder === owner) return;
    await ensureCosts([plan.start, plan.end, ...dayStops(plan, date)]); // kilometres of the new order; estimates offline
    if (owner === "me" || owner === "next") { App.snackbar(msg); return commit([plan]); }
    save(owner, plan, same ? "Order saved" : "Stop moved", same ? "The new stop order is saved." : `${s.name} moved to ${dayLabel(date)}.`, same ? "Stop order changed" : `${s.name} moved to ${dayLabel(date)}`);
  }
  document.addEventListener("pointerdown", (e) => {
    swallow = false;
    const el = e.button === 0 && !e.target.closest(".ordbtns") && e.target.closest("[data-drag]");
    if (!el || !App.S) return;
    dragStop();
    drag = { el, id: el.dataset.drag, owner: el.dataset.dragOwner, x: e.clientX, y: e.clientY, on: false, timer: setTimeout(lift, HOLD_MS) };
  });
  document.addEventListener("pointermove", (e) => {
    if (!drag) return;
    if (!drag.on) { if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > SLOP) dragStop(); return; } // a scroll, not a hold
    drag.y = e.clientY;
    place();
  });
  document.addEventListener("pointerup", () => {
    const d = drag;
    dragStop();
    if (!d?.on) return;
    swallow = true; // the click that follows letting go
    if (d.el.isConnected) drop(d); else App.render();
  });
  document.addEventListener("pointercancel", () => { const d = drag; dragStop(); if (d?.on) App.render(); });
  // While a stop is held the list must not scroll, and letting go must not open the stop.
  document.addEventListener("touchmove", (e) => { if (drag?.on) e.preventDefault(); }, { passive: false });
  document.addEventListener("contextmenu", (e) => { if (drag) e.preventDefault(); });
  document.addEventListener("click", (e) => { if (swallow) { swallow = false; e.stopPropagation(); e.preventDefault(); } }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.id === "mtN") doMoveTo(); });

  /* ---------------- Add stop to next week (decisions 75-81) ---------------- */
  // A customer from Customers on a day of next week (Mon-Fri), where it adds the least driving; the other
  // stops keep their order. Only while next week has a route; a customer still to be delivered on it is not added again.
  const plannedOn = (plan, c) => plan.stops.find((s) => s.status === "pending" && s.acc && P().normAcc(s.acc) === P().normAcc(c.accountNumber)) || null;
  const addStopBtn = (cls = "btn btn-primary", size = 16, style = "") => `<button class="${cls}" data-action="openAddStop" ${style ? `style="${style}"` : ""}>${icon("plus", size)} Add stop</button>`;
  function openAddStop() {
    const plan = R().next;
    if (!plan || !activeStops(plan).length) return;
    const days = [0, 1, 2, 3, 4].map((i) => addDays(plan.weekStart, i)), seen = App.web ? R().nextDay : R().day;
    App.customers.mark("asResults", (c) => { const s = plannedOn(R().next, c); return s ? `Already on ${dayLabel(s.date)}` : ""; });
    App.openSheet({
      title: "Add stop · Next week",
      tall: true,
      body: `<div class="note-box">Find the customer and choose the day. The stop goes where it adds the least driving. The other stops keep their order.</div>
        <label class="label" for="asSearch">Find customer</label>
        <div class="search-wrap">${icon("search", 18)}<input class="input" id="asSearch" placeholder="Account no., name, address, city or route" autocomplete="off"></div>
        <div class="cust-results" id="asResults"></div><div id="asPicked"></div>
        <div class="divider"></div>
        <span class="label" id="asDayL">Day</span>
        <div class="radio-list" role="radiogroup" aria-labelledby="asDayL" id="asDays"></div>`,
      footer: `<button class="btn btn-outline" data-action="sheetCancel">Cancel</button><button class="btn btn-primary" id="asGo" data-action="addStopGo" disabled>Add stop</button>`,
      data: { cust: null, days, date: days.includes(seen) ? seen : days.find((x) => plan.dates.includes(x)) || days[0] },
    });
    addStopDays();
  }
  function addStopDays() {
    const plan = R().next, d = S().sheet?.data, box = $("#asDays"), go = $("#asGo");
    if (!plan || !d?.days || !box) return;
    box.innerHTML = d.days.map((x) => {
      const n = dayStops(plan, x).length, on = x === d.date;
      return `<button role="radio" aria-checked="${on}" class="${on ? "on" : ""}" data-action="addStopDay" data-date="${x}">
        <span class="day-dot" style="--dc:${plan.dates.includes(x) ? dayColor(plan, x) : "var(--line-strong)"}"></span>
        <span class="grow"><b>${weekday(x)}</b> <span class="num">${x}</span><div class="small muted">${n ? `${n} stop${n === 1 ? "" : "s"} · ${fmtKm(legs(plan, x).m)} km` : "No stops yet"}</div></span>${on ? `<span class="chip brand">${icon("check", 12)}</span>` : ""}</button>`;
    }).join("");
    go.disabled = !d.cust;
    go.textContent = d.cust ? `Add to ${dayLabel(d.date)}` : "Add stop";
  }
  App.onInput.asSearch = (t) => {
    const d = S().sheet?.data;
    if (!d?.days) return;
    d.cust = null;
    $("#asPicked").innerHTML = "";
    $("#asResults").innerHTML = App.customers.resultsHtml(t.value, "asResults", "pickAddStop");
    addStopDays();
  };
  function pickAddStop(i) {
    const c = App.customers.hit("asResults", i), d = S().sheet?.data;
    if (!c || !d?.days || plannedOn(R().next, c)) return;
    d.cust = c;
    $("#asSearch").value = c.accountName;
    $("#asResults").innerHTML = "";
    $("#asPicked").innerHTML = `<p class="hint" style="margin:8px 0 12px">${icon("check", 14)} Selected: <b>${esc(c.accountName)}</b>, ${esc([c.accountAddress, c.city].filter(Boolean).join(", "))}</p>`;
    addStopDays();
  }
  async function addStopGo() {
    const d = S().sheet?.data, plan = R().next;
    if (!d?.days || !plan) return;
    if (!d.cust) return App.sheetErr("Find the customer first.");
    const had = plannedOn(plan, d.cust);
    if (had) return App.sheetErr(`${d.cust.accountName} is already on ${dayLabel(had.date)}.`);
    App.sheetBusy(true);
    let c = d.cust;
    // The customer's position, looked up now if it has none (the saved one when the map service does not answer).
    if (navigator.onLine !== false) { try { await locateCustomers([c]); } catch {} c = App.data.cachedCustomers().find((x) => x.id === c.id) || c; }
    App.sheetBusy(false);
    App.closeSheet(false);
    const s = mkStop(c, { src: "added", date: d.date, seq: 999 });
    ensureDate(plan, d.date);
    plan.stops.push(s);
    await ensureCosts([plan.start, plan.end, ...dayStops(plan, d.date)].filter((p) => p?.lat != null)); // estimates without a connection
    insertCheapest(plan, s); // no position: last of the day
    if (App.web) R().nextDay = d.date; else R().day = d.date;
    const n = dayStops(plan, d.date).indexOf(s) + 1;
    await commit([plan], { title: "Stop added", detail: `${s.name} is stop ${n} of ${weekday(d.date)}'s route. ${s.lat == null ? "It has no position on the map, so it is the last stop." : "The other stops keep their order."}` });
  }

  /* ---------------- Call-In Delivery, formerly Emergency Call (3.5, decisions 7, 17, 18, 26, 61, 64) ---------------- */
  function openEmergency(owner = "me") {
    const own = owner === "me";
    App.openSheet({
      title: own ? "Call-In Delivery" : `Call-In Delivery · ${esc(App.routeTeam.nameOf(owner))}`,
      tall: true,
      body: `<div class="note-box">Find the customer, or type the address from the dispatcher. It is added to ${own ? "today's route" : `${esc(App.routeTeam.nameOf(owner))}'s route for today`}.</div>
        <label class="label" for="emSearch">Find customer</label>
        <div class="search-wrap">${icon("search", 18)}<input class="input" id="emSearch" placeholder="Account no., name, address, city or route" autocomplete="off"></div>
        <div class="cust-results" id="emResults"></div>
        <div class="divider"></div>
        <div class="field"><label class="label" for="emAcc">Account Number (optional)</label><input class="input" id="emAcc" autocomplete="off" placeholder="e.g. 84100204"></div>
        <div id="emFound"></div>
        <div class="field"><label class="label" for="emAddr">Address *</label><input class="input" id="emAddr" placeholder="Street address" autocomplete="off"></div>
        <div class="field"><label class="label" for="emCity">City</label><input class="input" id="emCity" value="${esc(S().loc?.city || planFor(owner)?.start?.city || "")}" autocomplete="off"></div>
        <div class="field"><label class="label" for="emName">Name (optional)</label><input class="input" id="emName" autocomplete="off"></div>
        <label class="toggle-row"><input type="checkbox" id="emNext"> Deliver next</label>
        <p class="hint" style="margin:-2px 0 14px">If not ticked, it goes where it adds the least driving.</p>
        ${own ? `<div class="divider"></div><span class="label">Your current location</span>
          <div class="loc-box ok" id="emLocBox">${icon("locate", 18)}<span>The phone's location is used. Without it, type where you are now.</span></div>
          <div class="field"><label class="label" for="emHere">Current location (if the phone's location is off)</label><input class="input" id="emHere" placeholder="e.g. Pembina Hwy & Bishop Grandin" autocomplete="off"></div>` : ""}`,
      footer: `<button class="btn btn-outline" data-action="sheetCancel">Cancel</button><button class="btn btn-primary" data-action="emSubmit">Add to route</button>`,
      data: { owner },
    });
  }
  App.onInput.emSearch = (t) => { const box = $("#emResults"); if (box) box.innerHTML = App.customers.resultsHtml(t.value, "emResults", "pickEmCust", "Type the address below."); };
  App.onInput.emAcc = (t) => {
    const box = $("#emFound");
    if (!box) return;
    const c = t.value.trim() ? findCustomer(t.value) : null;
    if (c) {
      $("#emAddr").value = c.accountAddress; $("#emCity").value = c.city;
      if (!$("#emName").value) $("#emName").value = c.accountName;
      box.innerHTML = `<p class="hint" style="margin:-6px 0 12px">${icon("check", 14)} Found in Customers: <b>${esc(c.accountName)}</b>, ${esc(c.accountAddress)}</p>`;
    } else box.innerHTML = t.value.trim().length >= 6 ? `<p class="hint" style="margin:-6px 0 12px">Not in Customers. Type the address below.</p>` : "";
  };
  function pickEmCust(i) {
    const c = App.customers.hit("emResults", i);
    if (!c) return;
    $("#emAcc").value = c.accountNumber; $("#emAddr").value = c.accountAddress; $("#emCity").value = c.city; $("#emName").value = c.accountName;
    $("#emSearch").value = c.accountName;
    $("#emResults").innerHTML = "";
    $("#emFound").innerHTML = `<p class="hint" style="margin:-6px 0 12px">${icon("check", 14)} Selected: <b>${esc(c.accountName)}</b>, ${esc([c.accountAddress, c.city].filter(Boolean).join(", "))}</p>`;
  }
  // The phone's position, at most 10 seconds; null when location is off or unavailable.
  const phonePosition = () => new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    navigator.geolocation.getCurrentPosition((p) => resolve({ name: "Your location", lat: p.coords.latitude, lng: p.coords.longitude }), () => resolve(null), { timeout: 10000, maximumAge: 60000 });
  });

  async function emSubmit() {
    const { owner } = S().sheet.data;
    const own = owner === "me";
    const acc = $("#emAcc").value.trim(), addr = $("#emAddr").value.trim(), city = $("#emCity").value.trim(), name = $("#emName").value.trim();
    const next = $("#emNext").checked;
    const here = own ? ($("#emHere")?.value || "").trim() : "";
    if (!addr) return App.sheetErr("Enter the address.");
    App.sheetBusy(true);
    const c = acc ? findCustomer(acc) : null;
    const fail = (msg) => { App.sheetBusy(false); App.sheetErr(msg); };
    let pos = null, stopPos = null, online = navigator.onLine !== false, mapDown = false;
    if (own) {
      pos = here ? null : await phonePosition();
      if (!pos && here) {
        if (!online) return fail("Without a connection, use the phone's location.");
        try { pos = await geocodeText(here); } catch (error) { return fail(error.down ? "The map service is not answering, so a typed location cannot be looked up now. Turn on the phone's location." : reason(error)); }
        if (!pos) return fail(`“${here}” was not found. Check it, or turn on the phone's location.`);
        pos.name = here;
      }
      if (!pos) return fail("Turn on location, or enter your current location.");
    }
    // The stop's position: the customer's, or the address looked up.
    if (c && P().sameAddress(c.accountAddress, addr)) {
      if (c.lat == null && online) { try { await locateCustomers([c]); } catch {} }
      const fresh = findCustomer(acc);
      if (fresh?.lat != null) stopPos = { lat: fresh.lat, lng: fresh.lng };
    }
    if (!stopPos && online) {
      try { stopPos = await geocodeText([P().stripUnit(addr), city, "Canada"].filter(Boolean).join(", ")); } catch (error) {
        if (!error.down) return fail(reason(error));
        mapDown = true; // added without a position now, put in its place when the service answers
      }
      if (!stopPos && !mapDown) return fail(`“${addr}” was not found on the map. Check the address and city.`);
    }
    const data = { acc: c ? c.accountNumber : acc, name: name || (c ? c.accountName : "Emergency delivery"), addr, city: city || c?.city || "", lat: stopPos?.lat ?? null, lng: stopPos?.lng ?? null };
    App.sheetBusy(false);
    App.closeSheet(false);
    if (own) return emergencyOwn(data, next, pos, online, mapDown);
    return App.routeTeam.emergencyOther(owner, data, next);
  }

  async function emergencyOwn(data, next, pos, online, mapDown = false) {
    const r = R(), day = today();
    let created = false;
    if (!r.plan) {
      const start = r.defaults?.start || pos, end = r.defaults?.end || start;
      r.plan = newPlan(S().session.userId, mondayOf(day), start, end);
      created = true;
    }
    const plan = r.plan;
    if (!plan.dates.includes(day)) created = true;
    ensureDate(plan, day);
    const s = mkStop(data, { src: "emergency", next, date: day, seq: 999 });
    plan.stops.push(s);
    r.day = day;
    if (online && data.lat != null) {
      await ensureCosts([pos, plan.start, plan.end, ...dayStops(plan, day)]); // estimates when the service is busy
      placeStop(plan, s, pos);
      const n = dayStops(plan, day).indexOf(s) + 1;
      return commit([plan], { title: "Call-in stop added", detail: `${s.name} is stop ${n} of today's route${next ? " (deliver next)" : ""}. ${created ? "A route for today was created." : "The other stops keep their order."}` });
    }
    // The map service did not answer for the address: the stop is added now without a position (first
    // for Deliver next, else last) and put in its place once the service answers (replanWaiting).
    if (online && mapDown) {
      s.waitReplan = true;
      placeStop(plan, s, pos);
      const n = dayStops(plan, day).indexOf(s) + 1;
      return commit([plan], { title: "Call-in stop added", detail: `${s.name} is stop ${n} of today's route. The map service is not answering, so its address has no position yet; the stop is moved to where it adds the least driving when the service answers again.` });
    }
    // No connection: at the end of today's stops for now, ordered when the connection is back.
    s.waitReplan = true;
    renumber(plan, day);
    persist();
    App.outbox.add("route.save", { saves: [{ plan: planRow(plan), stops: plan.stops.map(stopRow), base_version: plan.version || null, notice: null }] });
    App.render();
    App.showResult(false, "Saved on this phone", "No internet connection.", "The stop was added at the end of today's route. It is moved to where it adds the least driving when the connection is back.");
  }
  // Back online: stops added without a connection get their place.
  // Also after a call-in stop was added while the map service was not answering (tried again at
  // start-up, when the connection comes back and when the Route tab is opened).
  let waiting = false;
  async function replanWaiting() {
    const plan = R().plan, day = today();
    if (waiting || !plan || R().editOrder || drag || !plan.stops.some((s) => s.waitReplan && s.status === "pending") || navigator.onLine === false) return;
    waiting = true;
    try {
      const snap = JSON.stringify(plan), found = new Map();
      for (const s of plan.stops.filter((x) => x.waitReplan && x.lat == null)) {
        try { const p = await geocodeText([P().stripUnit(s.addr), s.city, "Canada"].filter(Boolean).join(", ")); if (p) found.set(s, p); } catch { return; }
      }
      await ensureCosts([plan.start, plan.end, ...dayStops(plan, day), ...found.values()]);
      // A change the driver made meanwhile (an order being changed or saved, a stop moved) wins: tried again later.
      if (R().plan !== plan || JSON.stringify(plan) !== snap || R().editOrder || drag) return;
      for (const [s, p] of found) Object.assign(s, { lat: p.lat, lng: p.lng });
      for (const s of plan.stops.filter((x) => x.waitReplan && x.status === "pending" && x.date === day)) placeStop(plan, s, curPos(plan, day));
      plan.stops.forEach((s) => { s.waitReplan = false; });
      await commit([plan]);
      App.snackbar("The call-in stop was put in today's route.");
    } finally { waiting = false; }
  }
  window.addEventListener("online", () => { if (App.S && App.canRecord()) setTimeout(replanWaiting, 1500); });

  /* ---------------- Off-Duty (3.6, decisions 9, 19, 35; upload calendar R06) ---------------- */
  // Only today's undelivered stops: on to the next day that has stops planned, in this week or a later
  // one. Without one they stay undelivered on today's date and the Route tab asks for a new day; nothing
  // is deleted and no day is made up (the Friday clean-up is gone, weekends and later weeks are kept).
  function offDutyLine() {
    const plan = R().plan, day = today();
    const list = plan ? dayStops(plan, day) : [];
    if (!list.length) return "";
    const un = list.filter((s) => s.status === "pending");
    if (!un.length) return `<li><span class="ck ok">${icon("check", 14)}</span>All of today's route stops delivered</li>`;
    const target = nextPlannedDay(day);
    const where = target ? `Moved to ${dayLabel(target)}` : "Kept: choose a new day for them on the Route tab";
    return `<li><span class="ck warn">${icon("alert", 14)}</span><span>${un.length} route stop${un.length > 1 ? "s" : ""} not delivered<div class="small muted">${where}</div></span></li>`;
  }
  async function offDuty() {
    const plan = R().plan, day = today();
    const un = plan ? pendingOn(plan, day) : [];
    if (!un.length) return "";
    const target = nextPlannedDay(day), n = `${un.length} undelivered route stop${un.length > 1 ? "s were" : " was"}`;
    if (!target) return `${n} kept. Choose a new day for ${un.length > 1 ? "them" : "it"} on the Route tab.`;
    // Into another week: that week's plan takes the same stops; both are saved in one upload (one transaction).
    const tp = R().weeks[mondayOf(target)];
    if (tp !== plan) { plan.stops = plan.stops.filter((s) => !un.includes(s)); tp.stops.push(...un); }
    await ensureCosts([tp.start, tp.end, ...dayStops(tp, target), ...un]);
    un.forEach((s) => { Object.assign(s, { carried: true, next: false, date: target }); insertCheapest(tp, s); });
    await commit(tp === plan ? [plan] : [plan, tp]);
    return `${n} moved to ${dayLabel(target)}.`;
  }

  /* ---------------- customer positions (decision 15) ---------------- */
  // On the phone, at the customer: the phone's position becomes the customer's, for every driver. Or
  // coordinates typed by hand, e.g. copied from Google Maps (2026-11-29, decision 67).
  // Coordinates for a stop whose address is not the customer's (the list's address) are for that stop
  // only (decision 68); "Use my current location" stays the customer's (decision 15).
  const listStop = (d, c) => { const s = d.stop ? findStop(d.owner, d.stop) : null; return s && c && !P().sameAddress(s.addr, c.accountAddress) ? s : null; };
  function openFixPos(d) {
    const c = App.data.cachedCustomers().find((x) => x.id === d.id);
    if (!c) return;
    const keys = `data-id="${esc(c.id)}" data-stop="${esc(d.stop || "")}" data-owner="${esc(d.owner || "")}"`;
    App.openSheet({
      title: `Position · ${esc(c.accountName)}`,
      body: `<div class="kmbox" style="margin-bottom:12px"><b>${esc([c.accountAddress, c.city].filter(Boolean).join(", "))}</b><div class="small muted">${c.lat == null ? "No position yet." : c.geoSource === "manual" ? "Position set by hand." : "Position found from the address."}</div></div>
        <p class="muted" style="margin:0 0 12px">Stand at the customer's fill box, then save. The position is used by every driver; the change is logged and supervisors can change it back.</p>
        <button class="btn btn-primary block" data-action="savePosHere" ${keys}>${icon("locate", 18)} Use my current location</button>
        <div class="field" style="margin:16px 0 0"><label class="label" for="posCoords">Or coordinates</label>
          <div class="row"><input class="input grow" id="posCoords" placeholder="e.g. 51.14665, -100.04958" autocomplete="off"><button class="btn btn-sm btn-outline" data-action="posCoords" ${keys}>Show on map</button></div></div>
        <p class="hint">In Google Maps, press and hold the fill box (satellite view helps): the coordinates show at the top. Copy them here.${listStop(d, c) ? ` This stop's address (${esc(findStop(d.owner, d.stop).addr)}) is not the one in Customers, so coordinates are used for this stop only.` : ""}</p>`,
    });
  }
  async function savePosHere(d) {
    App.sheetBusy(true);
    const pos = await phonePosition();
    if (!pos) { App.sheetBusy(false); return App.sheetErr("The phone's location is off or not available."); }
    return savePos(d, pos, false);
  }
  function posCoords(d) {
    const c = App.data.cachedCustomers().find((x) => x.id === d.id);
    if (!c) return;
    const err = confirmCoords(document.getElementById("posCoords")?.value, { title: `Position · ${esc(c.accountName)}`,
      note: listStop(d, c) ? "It is used for this stop only." : "It is used by every driver; the change is logged.", save: (p) => savePos(d, p, true) });
    if (err) App.sheetErr(err);
  }
  async function savePos(d, pos, typed) {
    let synced = true, s = null;
    try {
      const c = App.data.cachedCustomers().find((x) => x.id === d.id);
      s = typed ? listStop(d, c) : null;
      if (s) {
        if (!mayEdit(d.owner)) throw new Error("Only the driver or a supervisor can change this stop.");
        Object.assign(s, { lat: pos.lat, lng: pos.lng });
        synced = await commit([planFor(d.owner)]);
      } else {
        const { data } = await App.data.call(sb().rpc("tdg_customer_set_position", { p_customer_id: d.id, p_lat: pos.lat, p_lng: pos.lng }));
        if (c) App.data.putCustomer({ ...c, lat: data.lat, lng: data.lng, geoSource: "manual", curb: null, curbFor: "" }, S().loc?.prov || "");
        const changed = [];
        for (const p of allPlans()) {
          const matches = (p?.stops || []).filter((x) => x.status === "pending" && c && P().normAcc(x.acc) === P().normAcc(c.accountNumber) && P().sameAddress(x.addr, c.accountAddress));
          matches.forEach((x) => Object.assign(x, { lat: data.lat, lng: data.lng }));
          if (matches.length) changed.push(p);
        }
        if (changed.length) synced = await commit(changed); else persist();
      }
    } catch (error) {
      App.sheetBusy(false);
      return App.sheetErr(`Not saved: ${reason(error)}`);
    }
    App.closeSheet(false);
    App.showResult(true, "Position saved", s ? "Saved for this stop only." : "Customer position saved to Supabase.", !synced ? "The route update was not confirmed. Check the route and upload status before re-planning."
      : s ? "Customers keeps its own position. Re-plan to update the roads." : "Your pending stops use this position. Re-plan to update the roads. Your name and the time are logged.");
    App.render();
  }
  // Coordinates typed by hand are shown on the street map first; saved only after "Save this position".
  // Returns the reason they cannot be used, or "" when the map is shown.
  let pendingPos = null;
  // back: called when the map is left without saving (the form it came from opens again).
  function confirmCoords(text, { title, note, save, back = null }) {
    text = String(text || "").trim();
    const p = P().coordsOf(text);
    if (!p) return text ? "Write the coordinates as two numbers with decimals, e.g. 51.14665, -100.04958." : "Paste or type the coordinates first.";
    if (!P().inCanada(p)) return "These coordinates are not in Canada. Check them: the second number starts with a minus sign.";
    pendingPos = { p, save };
    const id = `routeMap${++mapCount}`;
    App.openSheet({
      title,
      body: `<div class="map-wrap" id="${id}" role="img" aria-label="The coordinates on the map"></div>
        <p class="num" style="margin:10px 0 4px"><b>${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}</b></p>
        <p class="muted small" style="margin:0">Check that the dot is on the customer's fill box. ${esc(note)}</p>`,
      footer: `<button class="btn btn-outline" data-action="sheetCancel">${back ? "Back" : "Cancel"}</button><button class="btn btn-primary" data-action="savePosCoords">Save this position</button>`,
      onCancel: back,
    });
    queueMicrotask(() => mountMap(id, { layers: [{ color: "#005591", stops: [{ s: p, n: "" }] }] }));
    return "";
  }
  function savePosCoords() {
    if (!pendingPos) return;
    App.sheetBusy(true);
    return pendingPos.save(pendingPos.p);
  }

  // Opening the Route tab reads the server again (a supervisor may have changed the route), at most twice a minute.
  let lastRefresh = 0;
  const tab = App.ACTIONS.tab;
  App.ACTIONS.tab = (d) => {
    if (d.screen === "route" && App.canRecord() && Date.now() - lastRefresh > 30000) { lastRefresh = Date.now(); refresh(); }
    tab(d);
  };

  App.SCREENS.route = renderRoute;
  Object.assign(App.ACTIONS, {
    cancelPlanning: () => App.routePlanner?.cancel(),
    routeTab: (d) => { R().tab = d.tab; R().editOrder = null; if (d.tab === "team") App.routeTeam.load(); App.render(); },
    routeDay: (d) => { R()[isOwn(d.owner) && d.owner !== "next" ? "day" : d.owner === "next" ? "nextDay" : "teamDay"] = d.date; R().editOrder = null; App.render(); },
    routeWeek: (d) => { if (!d.week) return; const p = R().weeks[d.week]; R().day = p?.dates.find((x) => x >= today()) || p?.dates[0] || d.week; R().editOrder = null; App.render(); },
    routeMode: (d) => { R().mode = d.mode; App.render(); },
    openRouteToday: () => { R().tab = "mine"; R().day = today(); R().mode = "list"; App.go("route"); },
    stopTap: openStop,
    navigate: (d) => { App.closeSheet(false); navigate(d); },
    startStop,
    moveDay: (d) => { App.closeSheet(false); openMoveDay(d); },
    doMoveDay,
    changeDay: openChangeDay,
    doChangeDay,
    removeStop,
    ndDelete,
    openDelete,
    deleteStops,
    replan,
    editOrder: toggleEditOrder,
    doMoveTo,
    moveUp: (d) => moveOrder(d, -1),
    moveDown: (d) => moveOrder(d, 1),
    emergency: (d) => openEmergency(d.owner || "me"),
    pickEmCust: (d) => pickEmCust(Number(d.i)),
    openAddStop,
    pickAddStop: (d) => pickAddStop(Number(d.i)),
    addStopDay: (d) => { const x = S().sheet?.data; if (x?.days) { x.date = d.date; addStopDays(); } },
    addStopGo,
    emSubmit,
    dismissNotice: () => { const n = R().plan?.notice; if (n?.at) device.set(`routeNotice:${S().session.userId}`, n.at); App.render(); },
    fixPos: (d) => { App.closeSheet(false); openFixPos(d); },
    savePosHere,
    posCoords,
    savePosCoords,
  });

  App.route = {
    R, today, mondayOf, nextWorkday, isFriday, dayLabel, newPlan, mkStop, planRow, stopRow, fromRows, dayStops, pendingOn, activeStops,
    assign, renumber, ensureDate, dayColor, curPos, costTable, ensureCosts, locateCustomers, geocodeText, findCustomer, routeFn,
    load, refresh, persist, commit, uploaded, afterDelivery, untick, isCallIn, todayCard, offDutyLine, offDuty, planDates,
    reorderToday, insertCheapest, placeStop, planning, ESTIMATED, serviceDown, deleteBtn, dragOn, dropAttrs, dragAttrs, routeMap, stopList, dayChips, routeSum, planningInfo, legs, fmtKm, fmtDur, srcChips, planFor, canEditOthers, reason, replanWaiting,
    noticeHtml, canChangeDay, changeDayBtn, addStopBtn, confirmReplan, confirmCoords, takeManualPos,
    ownerOf, isOwn, allPlans, stopsOn, unscheduled, unscheduledCard, viewWeek, weekNav, weekName, nextPlannedDay, planNew, commitBatch,
  };
})();
