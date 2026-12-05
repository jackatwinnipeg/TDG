/* Route: uploading a delivery list (ROUTE_PROPOSAL.md 3.1-3.3; upload calendar, design/upload-list-calendar-2026-12-05).
 * Upload List → Check customers (names and the count at once, then the map check) → Delivery dates (a month
 * calendar: 1-5 days, any weeks, weekends too) → Review allocation → Save route. Only this list's customers
 * are planned; stops planned before keep their day and order. The chosen days are saved as one batch over
 * every week they touch. A list sent by a Supervisor, Manager or Admin goes through the same steps
 * (decisions 31-34); its week is only a label now. The website draws the same steps (web_route.js). */
(() => {
  "use strict";
  const App = window.TDG_APP;
  const { $, esc, icon, addDays, weekday, localDate, parseLocalDate } = App;
  const P = () => window.TDG_ROUTE_PLAN;
  const RT = () => App.route;
  const S = () => App.S;
  const sb = () => window.supabaseClient;
  const R = () => RT().R();
  const up = () => R().up;
  const addressKey = (r) => [P().normAddr(r.addr), String(r.city || "").trim().toLowerCase(), String(r.prov || "").trim().toUpperCase()].join("|");
  const samePlace = (r, c) => (!r.city || r.city.trim().toLowerCase() === String(c.city || "").trim().toLowerCase()) &&
    (!r.prov || r.prov.trim().toUpperCase() === String(c.province || "").trim().toUpperCase());
  const FILE_TYPES = ".xlsx,.csv,.pdf,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,text/comma-separated-values,application/pdf";
  const MAX_DAYS = 5; // the day split takes 1-5 days (js/route_plan.js splitRegions, tdg-route-plan)
  const PAGE = 25;
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const ISO = /^\d{4}-\d{2}-\d{2}$/;
  const longDate = (d) => parseLocalDate(d).toLocaleDateString("en-CA", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const shortDate = (d) => parseLocalDate(d).toLocaleDateString("en-CA", { weekday: "short", month: "short", day: "numeric" });

  /* ---------------- reading the file ---------------- */
  // Excel, CSV or PDF (3.2.1): { rows, kind } or { error }. A scanned PDF (no text) comes back as
  // { scanned: doc }; the app reads its pages as pictures, the website cannot.
  async function readFile(file) {
    if (/\.pdf$/i.test(file.name) || file.type === "application/pdf") {
      const r = await window.TDG_LIST_READ.readPdf(await file.arrayBuffer());
      if (r.scanned) {
        if (App.native.available()) return { scanned: r.doc };
        return { error: "This PDF is a scan: a picture of the list, without text. Open it in the Android app, which reads pictures, or use the Excel list." };
      }
      return r.error ? r : { ...r, kind: "pdf" };
    }
    if (/\.csv$/i.test(file.name) || file.type === "text/csv") {
      const objs = window.TDG_CSV.parse(await file.text());
      if (!objs.length) return { error: "The file has no rows." };
      const head = Object.keys(objs[0]);
      return P().readList([head, ...objs.map((o) => head.map((h) => o[h]))]);
    }
    if (/^image\//.test(file.type)) return { error: "Pictures are read in the Android app. On the website, choose the PDF, Excel or CSV list." };
    if (!/\.xlsx$/i.test(file.name)) return { error: "Choose an Excel (.xlsx), CSV or PDF file." };
    return P().readList(await window.TDG_XLSX.readXlsx(await file.arrayBuffer()));
  }

  // Customers for the list's codes: this phone's first, then the server for the rest, in every
  // province (codes are looked up everywhere, REGION_PROPOSAL.md 3.3). Code → customers.
  async function lookupCustomers(rows) {
    const byKey = new Map();
    const add = (c) => { const k = P().normAcc(c.accountNumber); if (!k) return; const list = byKey.get(k) || []; if (!list.some((x) => x.id === c.id)) list.push(c); byKey.set(k, list); };
    App.data.cachedCustomers().forEach(add);
    const missing = [...new Set(rows.map((r) => P().normAcc(r.pos)).filter((k) => k && !byKey.has(k)))];
    for (let i = 0; i < missing.length; i += 40) {
      const part = missing.slice(i, i + 40);
      const codes = [...new Set(part.flatMap((k) => [k, `${k}-INST`]).concat(rows.filter((r) => part.includes(P().normAcc(r.pos))).map((r) => r.pos.trim())))];
      const { data } = await App.data.call(sb().from("tdg_customers").select(App.data.CUST_COLS).in("account_number", codes));
      (data || []).map(App.data.toCustomer).forEach(add);
    }
    // A code written both with and without -INST: the driver picks one (3.2).
    for (const [k, list] of byKey) if (list.length > 1) byKey.set(k, list.sort((a, b) => a.accountNumber.localeCompare(b.accountNumber)));
    return byKey;
  }

  async function addressChoices() {
    const { data } = await App.data.call(sb().from("tdg_route_address_choices").select("account_key, list_address, choice").eq("owner_id", S().session.userId));
    return Object.fromEntries((data || []).map((r) => [r.account_key, r]));
  }

  /* ---------------- the list's customers: one model for the screens and the planning (R01) ---------------- */
  // One item per customer. The customer is its code (never its name): rows of one code with the same
  // address, city and route are one (collapsed); the same code with another address or route is asked
  // about. A row without a code is a customer of its own, and only the very same row twice is one.
  const sameRow = (a, b) => P().sameAddress(a.addr, b.addr) && String(a.city || "").trim().toLowerCase() === String(b.city || "").trim().toLowerCase() && P().routeOf(a.rte) === P().routeOf(b.rte);
  const rowSig = (r) => [r.pos, r.name, P().normAddr(r.addr), r.city, r.prov, r.rte].map((x) => String(x || "").trim().toLowerCase()).join("|");
  function groupRows(rows) {
    const an = { rows: rows.length, collapsed: 0, items: [] }, byKey = new Map();
    for (const row of rows) {
      const k = P().normAcc(row.pos), key = k ? `acc:${k}` : `row:${rowSig(row)}`;
      const it = byKey.get(key);
      if (it) {
        it.rows++;
        if (it.variants.some((v) => sameRow(v, row))) an.collapsed++;
        else it.variants.push(row);
        continue;
      }
      const item = { key, k, row, rows: 1, variants: [row] };
      byKey.set(key, item);
      an.items.push(item);
    }
    return an;
  }
  // The item's question, from the row it uses: missing, twin, noroute, addr, or conflict (two rows of one code).
  function classify(it, an) {
    const { byKey, choices } = an.ctx, row = it.row, k = it.k, r = up().res[it.key] || {};
    Object.assign(it, { type: null, c: null, matches: null, route: "", addr: "", useList: false, suggest: "", fmt: false, inst: false, remembered: false });
    if (it.variants.length > 1 && r.variant == null) { it.type = "conflict"; return; }
    const matches = k ? byKey.get(k) || [] : [];
    const listRoute = P().routeOf(row.rte);
    if (!matches.length) { it.type = "missing"; it.suggest = listRoute; return; }
    if (matches.length > 1) { it.type = "twin"; it.matches = matches; return; }
    const c = it.c = matches[0];
    it.inst = row.pos.trim().toUpperCase() !== c.accountNumber.toUpperCase();
    it.route = listRoute || P().routeOf(c.route) || "";
    if (!it.route) { it.type = "noroute"; return; }
    it.addr = c.accountAddress;
    if (!P().sameAddress(row.addr, c.accountAddress) || !samePlace(row, c)) {
      const saved = choices[k];
      // A choice remembered by the first Route or the website (the address only) still counts while the
      // city and province are the customer's.
      const remembered = saved && (saved.list_address === addressKey(row) || (samePlace(row, c) && saved.list_address === P().legacyNormAddr(row.addr)));
      if (!remembered) { it.type = "addr"; return; }
      it.remembered = true;
      if (saved.choice === "list") { it.addr = row.addr; it.useList = true; }
    } else if (row.addr.trim() !== c.accountAddress.trim()) it.fmt = true;
  }
  const answered = (it, r) => ({ conflict: r.variant != null, addr: !!r.addr, twin: !!r.pick, missing: !!r.route, noroute: !!r.route }[it.type]);
  // The customer the stop is for, once known, and whether the stop goes to the customer's own address.
  const custOf = (it, r) => (it.type === "twin" ? it.matches.find((c) => c.id === r.pick) : it.type === "missing" ? r.customer : it.c) || null;
  const atListAddress = (it, r) => it.useList || (it.type === "addr" && r.addr !== "customer") || (it.type === "missing" && !r.customer);
  // A position is asked for once the map check is done and the customer at its own address has none (3.8).
  const needsPos = (it, r) => { const c = custOf(it, r); return !!c && up().an.located?.has(c.id) && c.lat == null && !atListAddress(it, r); };
  // What is still to answer: the item's own question, its position, then a stop already planned for it.
  function question(it) {
    const r = up().res[it.key] || {};
    if (it.type && !answered(it, r)) return it.type;
    if (needsPos(it, r) && !(r.pos || r.skip)) return "geo";
    if (it.sched?.length && !r.sched) return "sched";
    return null;
  }
  // ready (to plan now), attn (a question open), kept (already planned, the driver keeps that stop), out (taken off).
  function statusOf(it) {
    const u = up();
    if (u.out.has(it.key)) return "out";
    if (question(it)) return "attn";
    return u.res[it.key]?.sched === "keep" ? "kept" : "ready";
  }
  const routeOfItem = (it) => { const r = up().res[it.key] || {}; return it.route || r.route || P().routeOf(custOf(it, r)?.route) || P().routeOf(it.row.rte) || ""; };
  function counts() {
    const u = up(), an = u.an, n = { rows: an.rows, collapsed: an.collapsed, unique: an.items.length, ready: 0, attn: 0, kept: 0, out: 0, z02: 0, z01: 0 };
    for (const it of an.items) {
      const st = statusOf(it);
      n[st]++;
      if (st === "ready") n[routeOfItem(it) === "Z01" ? "z01" : "z02"]++;
    }
    return n;
  }
  const readyItems = () => up().an.items.filter((it) => statusOf(it) === "ready");
  // Something answered, a date or the start changed: a preview made before is not saved (R02).
  function touch(u = up()) { u.rev++; R().draft = null; }

  // Stops already planned for a list customer (undelivered, any loaded week): the driver keeps that stop or
  // adds another delivery; the address must match too, a code alone is not the same delivery (R01).
  function markScheduled() {
    const u = up(), pending = RT().allPlans().flatMap((p) => p.stops.filter((s) => s.status === "pending" && s.acc));
    let added = 0;
    for (const it of u.an.items) {
      const c = custOf(it, u.res[it.key] || {});
      const sched = it.k ? pending.filter((s) => P().normAcc(s.acc) === it.k && (P().sameAddress(s.addr, it.row.addr) || (c && P().sameAddress(s.addr, c.accountAddress)))) : [];
      if (sched.length && !it.sched?.length && !u.res[it.key]?.sched) added++;
      it.sched = sched.map((s) => ({ id: s.id, date: s.date, addr: s.addr }));
    }
    return added;
  }

  /* ---------------- start, read, check (T01) ---------------- */
  let sessions = 0;
  // Each file (or received list) is a session; answers, dates and the start point are revisions. A late
  // answer from an older session, revision or signed-in person changes nothing (R02).
  const live = (u, sid) => up() === u && u.sid === sid && S()?.session?.userId === u.ownerId;
  function startUpload({ list = null } = {}) {
    if (navigator.onLine === false) return App.showResult(false, "Upload needs a connection", "No internet connection.", "Reading the list and planning need the internet. Your route on this phone is unchanged.");
    R().up = { sid: ++sessions, rev: 0, ownerId: S().session.userId, list, file: list ? list.file_name : null, rows: list ? list.rows : null, kind: list ? "list" : "", pdf: null, pics: null,
      an: null, geo: "", res: {}, out: new Set(), dates: new Set(), month: localDate().slice(0, 7), q: "", shown: PAGE,
      same: true, startText: "", endText: "", editStart: !R().defaults, busy: false, error: "", planning: false, saving: false, notice: "" };
    R().draft = null;
    R().editOrder = null;
    App.go("upload");
    if (list) runAnalyze();
  }

  async function runAnalyze() {
    const u = up(), sid = ++sessions;
    Object.assign(u, { sid, busy: true, error: "", an: null, geo: "", res: {}, out: new Set(), q: "", shown: PAGE, notice: "" });
    touch(u);
    App.render();
    try {
      try { await RT().load(); } catch (error) { console.warn("Routes not read again; using this phone's copy:", error.message); }
      if (!live(u, sid)) return;
      const an = groupRows(u.rows);
      const [byKey, choices] = await Promise.all([lookupCustomers(u.rows), addressChoices()]);
      if (!live(u, sid)) return;
      an.ctx = { byKey, choices };
      an.items.forEach((it) => classify(it, an));
      u.an = an;
      markScheduled();
      u.busy = false;
      u.geo = "busy";
      App.render(); // the names and the count show now; the map check goes on below them
      await checkPositions(u, sid);
    } catch (error) {
      if (!live(u, sid)) return;
      u.error = RT().reason(error);
      if (u.an) u.geo = "failed";
    }
    if (!live(u, sid)) return;
    u.busy = false;
    App.render();
  }
  // Positions of the list's customers: found once and kept on the customer (3.8). One customer the map
  // services cannot answer for does not stop the list (2026-11-25): it is asked about, the saved position
  // is used when there is one.
  async function checkPositions(u, sid) {
    const an = u.an, custs = [...new Map(an.items.flatMap((it) => (it.k && an.ctx.byKey.get(it.k)) || []).map((c) => [c.id, c])).values()];
    const { found, unavailable, failed } = custs.length ? await RT().locateCustomers(custs) : { found: {}, unavailable: new Set(), failed: new Set() };
    if (!live(u, sid)) return;
    an.down = new Set();
    for (const c of custs) {
      const p = found[c.id];
      if (p) Object.assign(c, { lat: p.lat, lng: p.lng, geoSource: p.source, curb: p.curb ?? null, curbFor: p.curbFor || "" });
      else if (unavailable.has(c.id)) { Object.assign(c, { lat: null, lng: null }); an.down.add(c.id); } // no position known now
      else if (failed.has(c.id)) { if (c.lat == null) an.down.add(c.id); } // the saved position, if any, is used
      else if (p === null) Object.assign(c, { lat: null, lng: null }); // not found at its address now
    }
    an.located = new Set(custs.map((c) => c.id));
    an.mapDown = an.down.size > 0 || failed.size > 0;
    u.geo = "done";
  }

  App.onChange.routeFile = async (t) => {
    const file = t.files?.[0];
    t.value = "";
    if (!file) return; // the file picker was closed: nothing changes
    const u = up(), sid = u?.sid;
    let read;
    if (/\.pdf$/i.test(file.name)) App.snackbar(`Reading ${file.name}…`);
    try { read = await readFile(file); } catch (error) { read = { error: error.message }; }
    if (!u || !live(u, sid)) return;
    if (read.scanned) return App.listPictures.fromPdf(read.scanned, file.name);
    if (read.error) return App.showResult(false, "List not read", read.error, "Check that it is the delivery list (Excel .xlsx, CSV or PDF with the customer codes and addresses).");
    useRows(read.rows, { file: file.name, kind: read.kind || "sheet", pdf: read.kind === "pdf" ? { pages: read.pages, rte: read.rte } : null });
  };

  // Rows read from a file or from pictures (js/app/list_pictures.js) → Check customers.
  function useRows(rows, { file, kind, pdf = null, pics = null }) {
    const u = up();
    Object.assign(u, { file, rows, kind, pdf, pics, list: null, dates: new Set() });
    if (App.S.screen !== "upload") App.go("upload");
    runAnalyze();
  }

  /* ---------------- shared pieces of the screens (app and website) ---------------- */
  const STEPS = ["Upload list", "Check customers", "Delivery dates", "Review allocation"];
  const stepBar = (n) => `<div class="up-steps" aria-label="Step ${n} of 4: ${STEPS[n - 1]}">${STEPS.map((_, i) => `<span class="${i < n ? "on" : ""}"></span>`).join("")}</div><div class="up-step">Step ${n} of 4</div>`;
  // Italic rows of a PDF list: carryovers needing fills (decision 38).
  const carryChip = (row) => (row?.carry ? `<span class="chip brand" title="Carryover needing a fill (italic in the PDF)">Carryover</span>` : "");
  const itemName = (it) => { const r = up().res[it.key] || {}; return custOf(it, r)?.accountName || it.row.name || ""; };
  const STATUS = { ready: ["ok", "Ready"], attn: ["warn", "Needs answer"], kept: ["", "Already planned"], out: ["", "Excluded"] };

  function attnCard(it) {
    const u = up(), r = u.res[it.key] || {}, row = it.row, q = question(it), ok = !q;
    const drop = `<button class="btn btn-sm btn-outline" data-action="dropFromList" data-key="${esc(it.key)}">${icon("trash", 14)} Exclude</button>`;
    const opt = (field, val, label) => `<button class="btn btn-sm btn-outline" data-action="resolve" data-key="${esc(it.key)}" data-field="${field}" data-val="${esc(val)}">${label}</button>`;
    const kind = q || (it.sched?.length ? "sched" : needsPos(it, r) ? "geo" : it.type);
    const head = { missing: "Not in Customers", noroute: "Route is missing", addr: "Address is different", geo: "Location not found", twin: "Two customers", conflict: "Listed twice, differently", sched: "Already planned" }[kind];
    let body = "", opts = "";
    if (q === "missing") {
      body = `<div class="small muted">${esc(row.pos || "No code")} · ${esc(row.addr)}${it.suggest ? ` · List says ${it.suggest}` : ""}</div>`;
      opts = `${App.canAddCustomer() && row.pos ? `<button class="btn btn-sm btn-primary" data-action="addFromList" data-key="${esc(it.key)}">${icon("plus", 14)} Add to customers</button>` : ""}${opt("route", "Z02", "Plan as Z02")}${opt("route", "Z01", "Plan as Z01")}`;
    } else if (q === "noroute") {
      body = `<div class="small muted">${esc(row.pos)} · ${esc(row.addr)} · No Route in the list or in Customers</div>`;
      opts = `${opt("route", "Z02", "Z02 · plan it")}${opt("route", "Z01", "Z01 · plan it")}`;
    } else if (q === "twin") {
      body = `<div class="small muted">${esc(row.pos)} matches two customers. Choose the one to use.</div>`;
      opts = it.matches.map((c) => opt("pick", c.id, `${esc(c.accountNumber)} · ${esc(c.accountAddress)}`)).join("");
    } else if (q === "conflict") {
      body = `<div class="small muted">${esc(row.pos)} is in the list ${it.variants.length} times with a different address or route. It is one customer: choose the row to use.</div>`;
      opts = it.variants.map((v, i) => opt("variant", String(i), `${esc(v.addr)}${v.city ? `, ${esc(v.city)}` : ""} · ${esc(P().routeOf(v.rte) || "no route")}`)).join("");
    } else if (q === "addr") {
      body = `<div class="cmp"><span>List</span><b>${esc(row.addr)}</b><span>Customers</span><b>${esc(it.c.accountAddress)}</b></div>`;
      opts = `${opt("addr", "list", "Use list address")}${opt("addr", "customer", "Use customer address")}${RT().canEditOthers() ? opt("addr", "update", "Update customer") : ""}`;
    } else if (q === "geo") {
      const c = custOf(it, r), down = u.an.down?.has(c.id);
      body = `<div class="small muted">${esc(row.pos)} · “${esc(c.accountAddress)}” ${down ? "could not be looked up: the map service is not answering right now. Plan it without a position, or try again later." : "could not be found on the map."}</div>
        <div class="field" style="margin:8px 0 0"><label class="label" for="geo-${esc(it.key)}">Try the address written another way, or coordinates from Google Maps</label>
          <div class="row"><input class="input grow" id="geo-${esc(it.key)}" placeholder="e.g. 107 Burning Glass Road, Winnipeg or 51.14665, -100.04958" autocomplete="off"><button class="btn btn-sm btn-primary" data-action="geoTry" data-key="${esc(it.key)}">Find</button></div></div>`;
      opts = opt("skip", "1", "Plan without a position");
    } else if (q === "sched") {
      body = `<div class="small muted">Already on your route: ${it.sched.map((s) => `${esc(s.date < RT().today() ? `not delivered, was ${RT().dayLabel(s.date)}` : RT().dayLabel(s.date))} · ${esc(s.addr)}`).join("; ")}.</div>`;
      opts = `${opt("sched", "keep", "Keep that stop")}${opt("sched", "add", "Add another delivery")}`;
    }
    const done = [
      it.type === "missing" ? (r.added ? `Added to Customers as ${r.route}` : `Planned as ${r.route}`) : "",
      it.type === "noroute" ? `Planned as ${r.route}` : "",
      it.type === "twin" ? `Using ${custOf(it, r)?.accountNumber || ""}` : "",
      it.variants.length > 1 && r.variant != null ? `Using ${it.row.addr}` : "",
      it.type === "addr" ? { list: "Using the list address", customer: "Using the customer address", update: "Customer address will be updated" }[r.addr] : "",
      r.pos ? (r.stopOnly ? "Position set for this stop only" : "Position found and saved to Customers") : r.skip ? "Planned without a position (last stop of a day)" : "",
      r.sched === "keep" ? "Keeps the stop already planned: not planned again" : r.sched === "add" ? "Another delivery is planned" : "",
    ].filter(Boolean).join(" · ");
    return `<div class="attn ${ok ? "done" : ""}">
      <div class="attn-h"><span><b>${esc(itemName(it) || row.pos)}</b> ${carryChip(row)}</span><span class="chip ${ok ? "ok" : "warn"}">${ok ? `${icon("check", 12)} Done` : head}</span></div>
      ${ok ? `<div class="row" style="margin-top:8px"><span class="grow small"><b>${esc(done)}</b>${it.type === "addr" && r.addr !== "update" ? `<div class="muted">Remembered for this customer.</div>` : ""}</span><button class="btn btn-sm btn-outline" data-action="unresolve" data-key="${esc(it.key)}">Change</button>${drop}</div>`
        : `${body}<div class="opt-row">${opts}${drop}</div>${q === "addr" ? `<p class="hint">Your choice is remembered for this customer.</p>` : ""}`}
    </div>`;
  }
  // Questions first (open ones on top), then the others, found by name or code; the count never changes with the search.
  function listed() {
    const u = up(), q = u.q.trim().toLowerCase();
    const asked = u.an.items.filter((it) => it.type || it.variants.length > 1 || it.sched?.length || needsPos(it, u.res[it.key] || {}));
    const askedOpen = asked.filter((it) => statusOf(it) === "attn"), askedDone = asked.filter((it) => statusOf(it) !== "attn" && statusOf(it) !== "out");
    const rest = u.an.items.filter((it) => !asked.includes(it) && statusOf(it) !== "out");
    const hit = (it) => !q || [itemName(it), it.row.pos, it.row.addr].some((x) => String(x || "").toLowerCase().includes(q));
    return { attn: askedOpen.concat(askedDone), rest: rest.filter(hit), out: u.an.items.filter((it) => statusOf(it) === "out") };
  }
  function infoLines() {
    const u = up(), a = u.an, n = (f) => a.items.filter(f).length;
    return [
      n((it) => it.fmt) ? `${n((it) => it.fmt)} address${n((it) => it.fmt) > 1 ? "es are" : " is"} only written differently (for example “1124 St Marys Road” and “1124 St Mary's Rd”). Matched automatically.` : "",
      n((it) => it.inst) ? `${n((it) => it.inst)} code${n((it) => it.inst) > 1 ? "s" : ""} written with or without “-INST” matched to the customer.` : "",
      n((it) => it.remembered) ? `${n((it) => it.remembered)} address difference${n((it) => it.remembered) > 1 ? "s" : ""} used your saved choice.` : "",
      a.collapsed ? `${plural(a.collapsed, "row")} repeated a customer exactly and ${a.collapsed > 1 ? "were" : "was"} combined: each customer is counted once.` : "",
      n((it) => it.row.carry) ? `${n((it) => it.row.carry)} carryover${n((it) => it.row.carry) > 1 ? "s" : ""} needing fills (italic in the PDF), marked Carryover. Planned like the others.` : "",
      u.pdf ? `Read from the PDF: ${a.rows} rows on ${u.pdf.pages} page${u.pdf.pages > 1 ? "s" : ""}.${u.pdf.rte ? ` Route in the title: ${u.pdf.rte} (${P().routeOf(u.pdf.rte) || "none"}).` : ""}` : "",
      u.pics ? `${u.pics.count ? `Customer codes read from ${u.pics.count} picture${u.pics.count > 1 ? "s" : ""} on this phone and checked by you` : "Customer codes typed in by you"}; name, address, city and route from Customers.` : "",
      u.list ? `List from ${u.list.sent_by_name}, sent for the week of ${u.list.week_start}. You choose the delivery dates.` : "",
      u.kind === "sheet" ? "Columns not used: Product, CO2-CC 1, CO2-CC 2." : "",
    ].filter(Boolean);
  }
  const geoLine = () => {
    const u = up();
    if (u.geo === "busy") return `<div class="note-box" role="status"><span class="spin" aria-hidden="true"></span> Checking the customers' positions on the map… The names and the count above are final.</div>`;
    if (u.geo === "failed") return `<div class="note-box warn" role="status">${icon("alert", 16)} The map check did not finish: ${esc(u.error)} <button class="btn btn-sm btn-outline" data-action="retryAnalyze">Try again</button></div>`;
    if (u.an?.mapDown) return `<div class="note-box warn" role="status">${icon("alert", 16)} The map service did not answer for some customers. Saved positions are used; the others are asked about below.</div>`;
    return "";
  };
  const fileRow = () => {
    const u = up(), a = u.an;
    return `<div class="file-row">${icon("file", 18)}<span class="grow"><b>${esc(u.file || "List")}</b> · ${plural(a.rows, "row")}${a.collapsed ? ` · ${plural(a.collapsed, "duplicate row")} combined` : ""}</span>${u.list ? "" : u.pics ? `<button class="btn btn-sm btn-outline" data-action="picsBack">Pictures</button>` : `<label class="btn btn-sm btn-outline" for="routeFile">Change file</label><input type="file" id="routeFile" accept="${FILE_TYPES}" hidden>`}</div>`;
  };
  const nextNote = () => {
    const u = up(), n = counts();
    if (u.geo === "busy") return "Checking positions…";
    if (n.attn) return `${plural(n.attn, "customer")} to answer`;
    if (!n.ready) return "No customer to plan";
    return `${plural(n.ready, "customer")} ready · ${n.out} excluded${n.kept ? ` · ${n.kept} already planned` : ""}`;
  };
  const canChooseDates = () => { const u = up(), n = counts(); return u.geo === "done" && !n.attn && n.ready > 0; };

  /* ---------------- step 1 and 2 (app) ---------------- */
  function renderUpload() {
    const u = up();
    if (!u) { setTimeout(() => App.go("route")); return ""; }
    const back = `<button class="back" data-action="cancelUpload">${icon("back", 20)} Route</button>`;
    if (!u.rows) {
      return `${back}${stepBar(1)}<div class="page-h"><h1>Upload List</h1></div>
        <p class="muted" style="margin:-6px 0 14px">Upload your delivery list. You choose the delivery dates after checking the customers.</p>
        <section class="card">
          <label class="upload-drop" for="routeFile" role="button">${icon("upload", 30)}<div style="font-weight:750;margin-top:6px">Choose file</div><div class="small muted">Excel (.xlsx), CSV or PDF</div></label>
          <input type="file" id="routeFile" accept="${FILE_TYPES}" hidden>
          ${App.native.available() ? `<button class="upload-drop" data-action="picsPick" style="margin-top:10px">${icon("image", 30)}<div style="font-weight:750;margin-top:6px">Read pictures</div><div class="small muted">Screenshots or photos of the list, one or more. You check what was read.</div></button>` : ""}
        </section>
        <section class="card"><div class="card-h"><h2>What happens next</h2></div><ol class="up-next"><li>Check the customer names and the total.</li><li>Choose your delivery dates.</li><li>Review the allocation, then save.</li></ol></section>
        <div class="note-box">Your route stays as it is while you prepare this list.</div>`;
    }
    if (!u.an) {
      return `${back}${stepBar(2)}<div class="page-h"><h1>Check customers</h1></div>
        <div class="empty" role="status">${u.error ? esc(u.error) : "Reading the list…"}</div>
        ${u.error ? `<button class="btn btn-primary block" data-action="retryAnalyze">Try again</button>` : ""}`;
    }
    const n = counts(), L = listed();
    return `${back}${stepBar(2)}<div class="page-h"><h1>Check customers</h1></div>
      ${fileRow()}
      ${u.notice ? `<div class="note-box warn" role="alert">${icon("alert", 16)} ${esc(u.notice)}</div>` : ""}
      <section class="card up-total">
        <div class="up-big"><b class="num">${n.ready}</b> customer${n.ready === 1 ? "" : "s"} to schedule</div>
        <div class="small muted">${plural(n.unique, "unique customer")}${n.attn ? ` · ${n.attn} to answer` : ""}${n.kept ? ` · ${n.kept} already planned` : ""}${n.out ? ` · ${n.out} excluded` : ""}</div>
        <div class="grid3" style="margin-top:12px">
          <div class="kmbox"><div class="k">Z02 · Local</div><div class="v">${n.z02}</div></div>
          <div class="kmbox"><div class="k">Z01 · Long distance</div><div class="v">${n.z01}</div></div>
          <div class="kmbox"><div class="k">To check</div><div class="v">${n.attn}</div></div>
        </div>
      </section>
      ${geoLine()}
      ${L.attn.length ? `<h2 class="sec-h">Needs attention</h2>${L.attn.map(attnCard).join("")}` : ""}
      ${customerList(L)}
      <div class="info-list">${infoLines().map((t) => `<div class="small muted">• ${esc(t)}</div>`).join("")}</div>`;
  }
  // One customer: name, code and address, the route, and Exclude (decision 55).
  function custRow(it) {
    const r = up().res[it.key] || {}, c = custOf(it, r), st = statusOf(it), z = routeOfItem(it);
    const name = itemName(it) || "Name needs checking";
    const place = [it.addr || c?.accountAddress || it.row.addr, c?.city || it.row.city].filter(Boolean).join(", ");
    return `<div class="mini-row" style="align-items:center"><span class="grow" style="min-width:0"><b class="ellipsis" style="display:block">${esc(name)}</b><span class="small muted">${esc(it.row.pos || "No code")} · ${esc(place)}</span></span>${carryChip(it.row)}${z ? `<span class="chip ${z === "Z02" ? "brand" : ""}">${z}</span>` : ""}${st === "kept" ? `<span class="chip">Already planned</span>` : ""}
      <button class="btn btn-sm btn-outline" data-action="dropFromList" data-key="${esc(it.key)}" aria-label="Exclude ${esc(name)}">${icon("trash", 16)}</button></div>`;
  }
  function customerList(L) {
    const u = up(), shown = L.rest.slice(0, u.shown);
    return `<section class="card"><div class="card-h"><h2>Customers</h2><span class="chip">${L.rest.length}</span></div>
      <input class="input" id="upSearch" type="search" placeholder="Search name or account" value="${esc(u.q)}" autocomplete="off" aria-label="Search name or account" style="margin-bottom:6px">
      ${shown.map(custRow).join("") || `<p class="muted small">${u.q ? "No customer matches the search." : "None."}</p>`}
      ${L.rest.length > shown.length ? `<button class="btn btn-sm btn-outline block" style="margin-top:8px" data-action="upMore">Show more (${L.rest.length - shown.length})</button>` : ""}
      </section>
      ${L.out.length ? `<details class="fold" open><summary>Excluded · ${L.out.length} not planned</summary><div class="fold-b">${L.out.map((it) => `<div class="mini-row" style="align-items:center"><span class="grow" style="min-width:0"><b class="ellipsis" style="display:block">${esc(itemName(it) || it.row.pos)}</b><span class="small muted">${esc(it.row.pos)} · ${esc(it.row.addr)}</span></span><button class="btn btn-sm btn-outline" data-action="putBack" data-key="${esc(it.key)}">Put back</button></div>`).join("")}</div></details>` : ""}`;
  }
  App.onInput.upSearch = (t) => { const u = up(); u.q = t.value; u.shown = PAGE; u.page = 0; App.render(); };

  /* ---------------- step 3: the calendar (T03) ---------------- */
  // New stops go on days from the phone's own today on: not the open work day, which can be yesterday after midnight (R03).
  const firstDay = () => localDate();
  const monthName = (m) => parseLocalDate(`${m}-01`).toLocaleDateString("en-CA", { month: "long", year: "numeric" });
  const otherMonth = (m, dir) => (dir < 0 ? addDays(`${m}-01`, -1) : addDays(`${m}-28`, 4)).slice(0, 7);
  function calendar() {
    const u = up(), m = u.month, first = `${m}-01`, lead = (parseLocalDate(first).getDay() + 6) % 7, min = firstDay();
    const days = [];
    for (let d = first; d.slice(0, 7) === m; d = addDays(d, 1)) days.push(d);
    const cell = (d) => {
      const on = u.dates.has(d), past = d < min, had = RT().stopsOn(d), wk = ["Sat", "Sun"].includes(weekday(d));
      const label = `${longDate(d)}${d === min ? ", today" : ""}${on ? ", selected" : ""}${had ? `, ${plural(had, "stop")} already planned` : ""}${past ? ", past" : ""}`;
      return `<button type="button" id="cal-${d}" class="${on ? "on" : ""} ${d === min ? "today" : ""} ${wk ? "wkend" : ""}" data-action="toggleDate" data-date="${d}" aria-pressed="${on}" aria-label="${esc(label)}" ${past ? "disabled" : ""}>
        <b>${Number(d.slice(8))}</b>${had ? `<small>${had} stop${had === 1 ? "" : "s"}</small>` : d === min ? "<small>Today</small>" : ""}${on ? `<i aria-hidden="true">${icon("check", 10)}</i>` : ""}</button>`;
    };
    return `<div class="mcal-h"><button type="button" class="btn btn-sm btn-outline" data-action="calMonth" data-dir="-1" aria-label="Earlier month" ${m <= min.slice(0, 7) ? "disabled" : ""}>${icon("back", 16)}</button>
        <b>${esc(monthName(m))}</b><button type="button" class="btn btn-sm btn-outline" data-action="calMonth" data-dir="1" aria-label="Later month">${icon("chev", 16)}</button></div>
      <div class="mcal" role="group" aria-label="Delivery dates, ${esc(monthName(m))}">
        ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((x) => `<span class="mcal-wd" aria-hidden="true">${x.slice(0, App.web ? 3 : 1)}</span>`).join("")}
        ${'<span aria-hidden="true"></span>'.repeat(lead)}${days.map(cell).join("")}
      </div>
      <p class="hint">Tap to choose or clear a date. Dates do not have to be next to each other; other weeks and weekends are fine. Past dates cannot be chosen. “N stops”: stops already planned that day, which stay.</p>`;
  }
  const chosen = () => [...up().dates].sort();
  function chosenHtml() {
    const sel = chosen(), n = counts().ready;
    return `<div class="up-tags">${sel.map((d) => `<button type="button" class="chip brand" data-action="toggleDate" data-date="${d}" aria-label="Remove ${esc(longDate(d))}">${esc(shortDate(d))} ${icon("x", 12)}</button>`).join("") || `<span class="muted small">No dates chosen yet.</span>`}</div>
      <p class="small muted" style="margin:8px 0 0">${plural(n, "customer")} · ${plural(sel.length, "day")}${sel.length ? ` · about ${Math.ceil(n / sel.length)} per day (a count only; the allocation comes next)` : ""}</p>
      <p class="sr-only" role="status" aria-live="polite">${plural(sel.length, "day")} chosen, ${plural(n, "customer")} to plan</p>`;
  }
  function startHtml() {
    const u = up(), def = R().defaults, useDef = def && !u.editStart;
    return (useDef
      ? `<div class="kmbox row"><span class="grow"><b>${esc(def.start.name)}</b><div class="small muted">${def.end.name === def.start.name ? "Start and finish here" : `Finish: ${esc(def.end.name)}`}</div></span><span class="chip ok">Default</span></div>
         <button class="btn btn-sm btn-outline" style="margin-top:10px" data-action="editStart">Change</button>`
      : `<div class="field"><label class="label" for="spStart">Start point *</label><input class="input" id="spStart" value="${esc(u.startText)}" placeholder="e.g. 635 McPhillips St, Winnipeg" autocomplete="off"></div>
         <label class="toggle-row"><input type="checkbox" id="spSame" ${u.same ? "checked" : ""}> Finish at the same place</label>
         ${u.same ? "" : `<div class="field"><label class="label" for="spEnd">Finish point *</label><input class="input" id="spEnd" value="${esc(u.endText)}" autocomplete="off"></div>`}`)
      + `<p class="hint">Weeks that already have a route keep their own start and finish.</p>`;
  }
  function renderPlanSetup() {
    const u = up();
    if (!u?.an) { setTimeout(() => App.go("route")); return ""; }
    const n = counts().ready;
    return `<button class="back" data-action="backToCheck">${icon("back", 20)} Check customers</button>${stepBar(3)}
      <div class="page-h"><h1>Delivery dates</h1></div>
      <p class="muted" style="margin:-6px 0 14px">Pick the dates for these <b>${plural(n, "customer")}</b>.</p>
      ${u.notice ? `<div class="note-box warn" role="alert">${icon("alert", 16)} ${esc(u.notice)}</div>` : ""}
      <section class="card">
        <div class="card-h"><h2>Select delivery dates</h2><span class="chip ${u.dates.size ? "brand" : ""}">${u.dates.size} / ${MAX_DAYS} days</span></div>
        ${calendar()}
      </section>
      <section class="card"><div class="card-h"><h2>Selected dates</h2></div>${chosenHtml()}</section>
      <section class="card"><div class="card-h"><h2>Start and finish</h2></div>${startHtml()}</section>`;
  }
  App.onInput.spStart = (t) => { up().startText = t.value; touch(); };
  App.onInput.spEnd = (t) => { up().endText = t.value; touch(); };
  App.onChange.spSame = (t) => { up().same = t.checked; touch(); App.render(); };
  function toggleDate(d) {
    const u = up(), x = d.date;
    if (!ISO.test(x || "")) return;
    if (u.dates.has(x)) u.dates.delete(x);
    else {
      if (x < firstDay()) return App.snackbar("Past dates cannot be chosen.");
      if (u.dates.size >= MAX_DAYS) return App.snackbar(`Up to ${MAX_DAYS} delivery days at a time. Clear one first.`);
      u.dates.add(x);
    }
    u.notice = "";
    touch(u);
    App.render();
  }
  // Dates that became the past while the screen was open (after midnight): the driver chooses again, nothing moves by itself.
  function expired() {
    const u = up(), past = chosen().filter((d) => d < firstDay());
    if (!past.length) return false;
    past.forEach((d) => u.dates.delete(d));
    u.notice = `${past.map(shortDate).join(", ")} ${past.length > 1 ? "are" : "is"} now in the past and ${past.length > 1 ? "were" : "was"} taken off. Choose the dates again.`;
    touch(u);
    if (App.S.screen !== "planSetup") App.go("planSetup"); else App.render();
    return true;
  }

  /* ---------------- step 4: allocation (T04) ---------------- */
  // A stop for each ready customer, at the address the driver chose.
  function stopOf(it) {
    const r = up().res[it.key] || {}, c = custOf(it, r), list = atListAddress(it, r), extra = { product: it.row.product || "", rte: it.row.rte || r.route || "", itemKey: it.key, isNew: true };
    const at = list ? { addr: it.row.addr, city: it.row.city || c?.city || "", prov: it.row.prov || c?.province || "" } : { addr: c.accountAddress };
    const s = RT().mkStop(c || { acc: it.row.pos, name: it.row.name, addr: it.row.addr, city: it.row.city }, { ...at, ...extra, needGeo: list || (c?.lat == null && !r.skip && !r.pos) });
    if (r.pos) Object.assign(s, { lat: r.pos.lat, lng: r.pos.lng, needGeo: false });
    if (r.skip && !list) Object.assign(s, { lat: c?.lat ?? null, lng: c?.lng ?? null, needGeo: false });
    return s;
  }
  async function planRoute() {
    const u = up(), rev = u.rev, sid = u.sid, dates = chosen(), owner = S().session.userId;
    if (!dates.length || u.planning) return;
    if (dates.length > MAX_DAYS || dates.some((d) => !ISO.test(d))) return App.showResult(false, "Dates not valid", `Choose 1 to ${MAX_DAYS} delivery dates.`);
    if (expired()) return;
    if (!readyItems().length) return App.showResult(false, "No customer to plan", "Every customer is excluded or already planned.");
    if (navigator.onLine === false) return App.showResult(false, "Planning needs a connection", "No internet connection.", "Your list and answers are kept. Try again when the connection is back.");
    const ok = () => live(u, sid) && u.rev === rev && S().session.userId === owner;
    let start, end, typed = false;
    u.planning = true;
    RT().planning.begin();
    App.render();
    try {
      // Earlier changes go up first, so the routes read now are the ones the batch is checked against.
      await App.outbox.flush();
      if (App.outbox.items().some((it) => it.kind.startsWith("route."))) throw new Error("Earlier route changes are still uploading. Try again in a moment.");
      if (R().defaults && !u.editStart) ({ start, end } = R().defaults);
      else {
        const st = (u.startText || "").trim(), en = (u.endText || "").trim();
        if (!st) return App.showResult(false, "Start point missing", "Enter where the route starts.");
        if (!u.same && !en) return App.showResult(false, "Finish point missing", "Enter where the route finishes, or tick “Finish at the same place”.");
        const find = async (text) => { const p = await RT().geocodeText(text); if (!p) throw new Error(`“${text}” was not found on the map. Write it as a street address with the city.`); return { name: text, address: text, lat: p.lat, lng: p.lng }; };
        start = await find(st);
        end = u.same ? start : await find(en);
        typed = true;
      }
      await RT().load(); // the chosen weeks as they are on the server now (versions for the batch)
      if (!ok()) return;
      if (markScheduled()) {
        u.notice = "Some customers were planned meanwhile (on another phone or by a supervisor). Answer them, then choose the dates again.";
        touch(u);
        return App.go("upload");
      }
      const fresh = readyItems().map(stopOf);
      // A stop at the list's address (not the customer's) is looked up at that address, never at the
      // customer's old position. Not on the map, or the map service not answering: planned without a
      // position (the last stop of a day, No position), like "Plan without a position".
      const unplaced = [];
      for (const s of fresh.filter((x) => x.needGeo)) {
        s.lat = null; s.lng = null;
        let p = null;
        try { p = await RT().geocodeText([P().stripUnit(s.addr), s.city, s.prov, "Canada"].filter(Boolean).join(", ")); } catch (error) {
          if (!error.down) throw error;
        }
        if (p) Object.assign(s, { lat: p.lat, lng: p.lng });
        else unplaced.push(s.name);
      }
      fresh.forEach((s) => { delete s.needGeo; });
      if (!ok()) return;
      // One plan to review over the chosen days: copies of the stops already on them, then the new ones.
      const draft = { ...RT().newPlan(owner, RT().mondayOf(dates[0]), start, end), id: "draft", rev, upload: true, stops: [] };
      for (const d of dates) {
        const base = R().weeks[RT().mondayOf(d)];
        if (base) draft.stops.push(...JSON.parse(JSON.stringify(base.stops.filter((s) => s.date === d && s.status !== "removed"))));
      }
      draft.stops.push(...fresh);
      await RT().planNew(draft, dates, fresh);
      if (!ok()) return;
      u.unplaced = unplaced;
      u.estimated = RT().planning.estimated();
      R().draft = draft;
      R().reviewDay = null;
      R().mode = "map";
      App.go("planReview");
    } catch (error) {
      if (ok()) return App.showResult(false, "Route not planned", RT().reason(error), "Your list and answers are kept. Try again.");
    } finally {
      u.planning = false;
      App.render();
    }
    if (typed && R().draft) {
      App.showConfirm({
        title: "Save as default?", msg: `Use “${start.name}”${end !== start ? ` and “${end.name}”` : ""} as your start and finish next time?`,
        okText: "Save as default", cancelText: "Not now",
        onOk: async () => {
          try {
            await App.data.call(sb().from("tdg_route_defaults").upsert({ owner_id: S().session.userId, start_point: start, end_point: end, updated_at: new Date().toISOString() }));
            R().defaults = { start, end };
            if (up()) up().editStart = false;
            RT().persist();
            App.snackbar("Saved as your default start point.");
          } catch (error) { App.snackbar(`Default not saved: ${RT().reason(error)}`); }
        },
      });
    }
  }

  // Per chosen day: the new stops from this list, the stops planned before, and the total.
  function allocation() {
    const p = R().draft;
    return chosen().map((d) => { const list = RT().dayStops(p, d), added = list.filter((s) => s.isNew).length; return { d, list, added, before: list.length - added }; });
  }
  const reviewNotes = () => {
    const u = up();
    return [u?.estimated ? RT().ESTIMATED : "", u?.unplaced?.length ? `No position for ${u.unplaced.join(", ")}: the address could not be looked up, so ${u.unplaced.length > 1 ? "they are the last stops" : "it is the last stop"} of a day.` : ""].filter(Boolean)
      .map((n) => `<div class="note-box warn" role="status">${icon("alert", 16)} ${esc(n)}</div>`).join("");
  };
  // A day's stops in route order; only the new ones can be held and slid (into another chosen day too).
  const draftStops = (d, list) => `<div class="day-stops" ${RT().dropAttrs("draft", d)}>${list.length ? list.map((s, i) => `<button class="mini-stop ${s.status}" data-action="stopTap" data-id="${esc(s.id)}" data-owner="draft" ${s.status === "pending" ? RT().dragAttrs("draft", s) : ""}><span class="num-badge sm">${s.status === "done" ? icon("check", 12) : i + 1}</span><span class="grow ellipsis"><b>${esc(s.name)}</b> <span class="muted">${esc(s.addr)}</span></span>${s.isNew ? `<span class="chip ok">New</span>` : `<span class="chip">Planned before</span>`}${RT().srcChips(s)}</button>`).join("") : `<p class="muted small" style="margin:0">No new stops on this day: fewer customers than days.</p>`}</div>`;
  function renderPlanReview() {
    const p = R().draft, u = up();
    if (!p || !u) { setTimeout(() => App.go(u ? "planSetup" : "route")); return ""; }
    const all = allocation(), total = all.reduce((t, x) => t + x.added, 0);
    const sel = p.dates.includes(R().reviewDay) ? R().reviewDay : null;
    return `<button class="back" data-action="backToSetup">${icon("back", 20)} Delivery dates</button>${stepBar(4)}
      <div class="page-h"><h1>Review allocation</h1></div>
      <p class="muted" style="margin:-6px 0 10px">${plural(total, "customer")} · ${plural(all.length, "delivery day")}. <span class="chip ok">${total} / ${counts().ready} allocated</span></p>
      ${all.some((x) => x.before) ? `<div class="note-box">Stops planned before stay on their dates in their order. New stops are added to the chosen days.</div>` : ""}
      ${reviewNotes()}
      ${RT().routeMap(p, sel ? [sel] : p.dates, "draft")}
      <div class="legend" role="group" aria-label="Show on map">
        <button class="chip ${sel ? "" : "on"}" data-action="reviewDay" data-date="">All days</button>
        ${all.map(({ d, list }) => `<button class="chip ${sel === d ? "on" : ""}" style="--dc:${RT().dayColor(p, d)}" data-action="reviewDay" data-date="${d}"><span class="day-dot"></span>${RT().dayLabel(d)} · ${list.length}</button>`).join("")}</div>
      ${all.map(({ d, list, added, before }) => { const L = RT().legs(p, d); return `<section class="card plan-day" style="--dc:${RT().dayColor(p, d)}">
        <div class="card-h"><h2><span class="day-dot"></span>${esc(shortDate(d))} <span class="num muted small">${d}</span></h2><span class="chip ${added ? "ok" : ""}">${added} new</span></div>
        <div class="grid3 up-dayn"><div><b class="num">${added}</b><small>From this list</small></div><div><b class="num">${before}</b><small>Planned before</small></div><div><b class="num">${list.length}</b><small>Total stops</small></div></div>
        <p class="hint num">${RT().fmtKm(L.m)} km · ${RT().fmtDur(L.s)} driving (estimate for review)</p>
        ${draftStops(d, list)}
      </section>`; }).join("")}
      <button class="btn btn-outline block" data-action="replanDraft">${icon("update", 18)} Plan the new customers again</button>
      <p class="hint" style="text-align:center">Hold a new stop and slide it to change the order, or into another chosen day. Driving times only.</p>`;
  }
  const replanDraft = () => App.showConfirm({ title: "Plan again?", okText: "Plan again", msg: "The new customers are split over the chosen days again. Your changes in this preview are replaced. Stops planned before do not change.", onOk: planRoute });

  /* ---------------- save (T05) ---------------- */
  // The chosen days back into their weeks: each week that gets a new stop is saved; the stops planned
  // before keep their day and only their place in it changes. All weeks go up as one batch.
  function weekPlans(draft) {
    const owner = S().session.userId, u = up(), out = [];
    for (const w of [...new Set(draft.dates.map(RT().mondayOf))].sort()) {
      const days = draft.dates.filter((d) => RT().mondayOf(d) === w), mine = draft.stops.filter((s) => days.includes(s.date));
      const fresh = mine.filter((s) => s.isNew);
      if (!fresh.length) continue; // a chosen day without a new stop makes no plan and changes none
      const base = R().weeks[w];
      const p = base ? JSON.parse(JSON.stringify(base)) : RT().newPlan(owner, w, draft.start, draft.end);
      const placed = new Map(mine.map((s) => [s.id, s]));
      p.stops.forEach((s) => { const x = placed.get(s.id); if (x && x.date === s.date) s.seq = x.seq; });
      p.stops.push(...fresh.map(({ isNew, itemKey, ...s }) => s));
      p.dates = [...new Set([...p.dates, ...fresh.map((s) => s.date)])].sort();
      if (u.list) p.listId = u.list.id;
      out.push(p);
    }
    return out;
  }
  // Every ready customer exactly once, on a chosen day, in the week of its date (R01, R03).
  function checkDraft(draft) {
    const u = up(), want = readyItems().map((it) => it.key).sort(), fresh = draft.stops.filter((s) => s.isNew);
    if (JSON.stringify(fresh.map((s) => s.itemKey).sort()) !== JSON.stringify(want)) return "The plan does not have every customer of the list exactly once.";
    if (fresh.some((s) => s.status !== "pending" || !u.dates.has(s.date))) return "A new stop is not on one of the chosen dates.";
    return "";
  }
  async function saveRoute() {
    const u = up(), draft = R().draft;
    if (!u || !draft || u.saving) return;
    if (draft.rev !== u.rev) { R().draft = null; App.go("planSetup"); return App.snackbar("The list or the dates changed. Preview the allocation again."); }
    if (expired()) return;
    const bad = checkDraft(draft);
    if (bad) return App.showResult(false, "Route not saved", bad, "Go back to Delivery dates and preview again.");
    u.saving = true;
    App.render();
    // Address answers: remembered per driver and customer; "Update customer" changes the customer.
    try {
      for (const it of readyItems()) {
        const r = u.res[it.key];
        if (it.type !== "addr" || !r) continue;
        if (r.addr === "update") {
          const { data } = await App.data.call(sb().from("tdg_customers").update({ account_address: it.row.addr, city: it.row.city || it.c.city, province: it.row.prov || it.c.province,
            lat: null, lng: null, geo_source: "", geo_address: "", curb_bearing: null, curb_for: "" }).eq("id", it.c.id).select(App.data.CUST_COLS).single());
          App.data.putCustomer(App.data.toCustomer(data), S().loc?.prov || "");
        } else {
          await App.data.call(sb().from("tdg_route_address_choices").upsert({ owner_id: S().session.userId, account_key: P().normAcc(it.c.accountNumber), list_address: addressKey(it.row), choice: r.addr, updated_at: new Date().toISOString() }));
        }
      }
    } catch (error) {
      u.saving = false;
      App.render();
      return App.showResult(false, "Route not saved", RT().reason(error), "Your plan is kept. Tap Save route again.");
    }
    const plans = weekPlans(draft), dates = chosen(), added = draft.stops.filter((s) => s.isNew).length;
    const res = await RT().commitBatch(plans, { listId: u.list?.id || null });
    u.saving = false;
    if (res.state === "conflict") {
      touch(u);
      u.notice = "Your route was changed meanwhile, on another phone or by a supervisor. Nothing was saved. Preview again to plan with the latest route.";
      App.go("planSetup");
      return App.showResult(false, "Route not saved", res.message, u.notice);
    }
    if (res.state === "failed") { App.render(); return App.showResult(false, "Route not saved", RT().reason(res.error), "Nothing was saved. Your preview is kept: tap Save route again, or go back and preview again."); }
    const used = dates.filter((d) => draft.stops.some((s) => s.isNew && s.date === d));
    R().draft = null; R().up = null; R().tab = "mine";
    R().day = used.find((d) => d >= RT().today()) || used[0];
    App.go("route");
    const detail = `${plural(added, "new stop")} over ${plural(used.length, "day")}: ${used.map(RT().dayLabel).join(", ")}. Stops planned before keep their days and order.${used.includes(RT().today()) ? " Today's Route is on the Today screen." : ""}`;
    if (res.state === "saved") App.showResult(true, "Route saved", "Saved to Supabase.", detail);
    else App.showResult(false, "Route saved on this phone", RT().reason(res.error), `${detail} It uploads automatically when the connection is back.`);
  }

  /* ---------------- customers the driver takes off the list (decision 55) ---------------- */
  // Excluded: not planned, not asked about and their answers not saved; put back, they are checked again.
  function dropFromList(d) { up().out.add(d.key); touch(); App.render(); }
  function putBack(d) { up().out.delete(d.key); touch(); App.render(); }

  /* ---------------- answers ---------------- */
  function resolve(d) {
    const u = up(), it = u.an.items.find((x) => x.key === d.key);
    if (!it) return;
    u.res[d.key] = { ...(u.res[d.key] || {}), [d.field]: d.field === "skip" ? true : d.val };
    if (d.field === "variant") { it.row = it.variants[Number(d.val)] || it.row; classify(it, u.an); markScheduled(); }
    touch(u);
    App.render();
  }
  function unresolve(d) {
    const u = up(), it = u.an.items.find((x) => x.key === d.key);
    delete u.res[d.key];
    if (it && it.variants.length > 1) { it.row = it.variants[0]; classify(it, u.an); markScheduled(); }
    touch(u);
    App.render();
  }
  async function geoTry(d) {
    const u = up(), sid = u.sid, it = u.an.items.find((x) => x.key === d.key), c = custOf(it, u.res[it.key] || {});
    const text = ($(`#geo-${CSS.escape(d.key)}`)?.value || "").trim();
    if (!text) return App.snackbar("Type the address first.");
    // Saved on the customer for every driver, logged like a position fixed by hand (decision 15).
    const toCustomer = async (p) => {
      const { data } = await App.data.call(sb().rpc("tdg_customer_set_position", { p_customer_id: c.id, p_lat: p.lat, p_lng: p.lng }));
      App.data.putCustomer({ ...c, lat: data.lat, lng: data.lng, geoSource: "manual" }, S().loc?.prov || "");
      return { lat: data.lat, lng: data.lng };
    };
    const answer = (res) => { if (!live(u, sid)) return; u.res[d.key] = { ...(u.res[d.key] || {}), ...res }; touch(u); App.render(); };
    // Coordinates (decision 67) are shown on the map first; for the list's address they are this stop's only (decision 68).
    if (P().looksLikeCoords(text)) {
      const stopOnly = atListAddress(it, u.res[it.key] || {}) || (!!it.addr && !P().sameAddress(it.addr, c.accountAddress));
      const err = RT().confirmCoords(text, { title: `Position · ${esc(itemName(it))}`, note: stopOnly ? "It is used for this stop only." : "It is saved to Customers for every driver.",
        save: async (p) => {
          try { const pos = stopOnly ? p : await toCustomer(p); App.closeSheet(false); answer({ pos, stopOnly }); } catch (error) { App.sheetBusy(false); return App.sheetErr(`Not saved: ${RT().reason(error)}`); }
        } });
      return err && App.snackbar(err);
    }
    try {
      const p = await RT().geocodeText(/\d/.test(text) && !/,/.test(text) ? `${text}, ${c.city || "Winnipeg"}` : text);
      if (!p) return App.snackbar(`“${text}” was not found either.`);
      answer({ pos: await toCustomer(p) });
    } catch (error) { App.snackbar(`Not found: ${RT().reason(error)}`); }
  }
  function addFromList(d) {
    const u = up(), sid = u.sid, it = u.an.items.find((x) => x.key === d.key);
    // "WINNIPEG" in a PDF list → "Winnipeg", as in Customers.
    const city = it.row.city === it.row.city.toUpperCase() ? it.row.city.toLowerCase().replace(/\b[a-z]/g, (ch) => ch.toUpperCase()) : it.row.city;
    App.customers.openNew({ accountNumber: it.row.pos, accountName: it.row.name, accountAddress: P().stripUnit(it.row.addr), city, province: it.row.prov, route: it.suggest || "Z02" }, (c) => {
      if (!live(u, sid)) return;
      u.res[d.key] = { added: true, route: P().routeOf(c.route) || "Z02", customer: c };
      touch(u);
      App.render();
    });
  }

  /* ---------------- lists from a Supervisor, Manager or Admin (decisions 31-34) ---------------- */
  // Route tab: every list for this week and later, and the later weeks' routes. Today: only new lists.
  function listCards({ onlyNew = false } = {}) {
    if (!App.canRecord()) return "";
    const lists = (R().lists || []).filter((l) => (onlyNew ? l.status === "new" : l.status !== "replaced"));
    return lists.map((l) => {
      if (l.status === "new") {
        // A route of this week or later planned from a list that is no longer current: replaced by a newer one.
        const mon = RT().mondayOf(RT().today()), replaces = RT().allPlans().some((p) => p.weekStart >= mon && p.listId && p.listId !== l.id && !R().lists.some((x) => x.id === p.listId));
        return `<section class="card inbox-card" aria-label="New delivery list">
          <div class="card-h"><h2>New delivery list</h2><span class="chip brand">Week of ${esc(l.week_start)}</span></div>
          <p style="margin:0 0 4px"><b>${esc(l.sent_by_name)}</b> sent you a list with ${l.rows.length} customers.</p>
          <p class="muted small" style="margin:0 0 12px">${replaces ? "It replaces the earlier list, which you already planned. Customers already on your route show as Already planned. " : ""}Check the customers, choose the delivery dates and let the system plan your route?</p>
          <div class="grid2"><button class="btn btn-outline" data-action="listNo" data-id="${esc(l.id)}">No, keep the list</button><button class="btn btn-primary" data-action="listYes" data-id="${esc(l.id)}">Yes, plan my route</button></div>
          <button class="btn btn-sm btn-outline block" style="margin-top:8px" data-action="listView" data-id="${esc(l.id)}">${icon("list", 16)} View the list</button>
        </section>`;
      }
      return `<section class="card" aria-label="Delivery list">
        <div class="card-h"><h2>Delivery list</h2><span class="chip ${l.status === "planned" ? "ok" : ""}">${l.status === "planned" ? "Route planned" : "Kept"}</span></div>
        <p class="muted small" style="margin:0 0 10px">From ${esc(l.sent_by_name)} · week of ${esc(l.week_start)} · ${l.rows.length} customers</p>
        <div class="grid2"><button class="btn btn-outline" data-action="listView" data-id="${esc(l.id)}">View list</button><button class="btn btn-primary" data-action="listYes" data-id="${esc(l.id)}">${l.status === "planned" ? "Plan again" : "Plan route"}</button></div>
      </section>`;
    }).join("") + (onlyNew ? "" : laterCards());
  }
  const todayCards = () => listCards({ onlyNew: true });

  // Routes of the weeks after this one: next week opens its own page, later weeks the Route page.
  function laterCards() {
    if (!App.canRecord()) return "";
    const mon = RT().mondayOf(RT().today());
    return RT().allPlans().filter((p) => p.weekStart > mon && RT().activeStops(p).length).sort((a, b) => a.weekStart.localeCompare(b.weekStart)).map((p) => {
      const n = RT().activeStops(p).length, next = p.weekStart === addDays(mon, 7);
      return `<section class="card" aria-label="${esc(RT().weekName(p.weekStart))}">
        <div class="card-h"><h2>${esc(RT().weekName(p.weekStart))}'s route</h2><span class="chip ok">${plural(p.dates.length, "day")} · ${n} stops</span></div>
        <p class="muted small" style="margin:0 0 10px">${p.dates.map(RT().dayLabel).join(", ")}.</p>
        ${next ? `<button class="btn btn-outline block" data-action="tab" data-screen="nextWeek">View next week</button>` : `<button class="btn btn-outline block" data-action="routeWeek" data-week="${p.weekStart}">View the week</button>`}
      </section>`;
    }).join("");
  }
  function listView(d) {
    const l = R().lists.find((x) => x.id === d.id);
    if (!l) return;
    App.openSheet({
      title: "Delivery list", tall: true,
      body: `<p class="muted small" style="margin:0 0 10px">From ${esc(l.sent_by_name)} · week of ${esc(l.week_start)} · ${esc(l.file_name)}</p>
        ${l.rows.map((r) => { const z = P().routeOf(r.rte); return `<div class="mini-row" style="align-items:center"><span class="grow" style="min-width:0"><b class="ellipsis" style="display:block">${esc(r.name)}</b><span class="small muted">${esc(r.pos)} · ${esc([r.addr, r.city].filter(Boolean).join(", "))}</span></span>${z ? `<span class="chip ${z === "Z02" ? "brand" : ""}">${z}</span>` : `<span class="chip warn">No route</span>`}</div>`; }).join("")}`,
      footer: `<button class="btn btn-primary" data-action="listYes" data-id="${esc(l.id)}">${l.status === "planned" ? "Plan again" : "Plan route with this list"}</button>`,
    });
  }
  function listNo(d) {
    const l = R().lists.find((x) => x.id === d.id);
    if (!l) return;
    l.status = "kept";
    RT().persist();
    App.outbox.add("route.listAnswer", { id: l.id, status: "kept" });
    App.outbox.flush();
    App.render();
    App.snackbar("The list is kept on the Route tab. You can plan with it any time.");
  }

  function renderNextWeek() {
    const np = R().next;
    const back = `<button class="back" data-action="tab" data-screen="route">${icon("back", 20)} Route</button>`;
    if (!np || !RT().activeStops(np).length) return `${back}<div class="empty">No route for next week.</div>`;
    const all = np.dates.map((d) => ({ d, L: RT().legs(np, d), list: RT().dayStops(np, d) }));
    return `${back}
      <div class="page-h"><h1>Next week</h1><span class="sub num">${np.dates.length} days · ${RT().activeStops(np).length} stops</span></div>
      ${RT().routeMap(np, np.dates, "next")}
      ${all.map(({ d, L, list }) => `<section class="card plan-day" style="--dc:${RT().dayColor(np, d)}">
        <div class="card-h"><h2><span class="day-dot"></span>${weekday(d)} <span class="num">${d}</span></h2><span class="muted small num">${list.length} stops · ${RT().fmtKm(L.m)} km · ${RT().fmtDur(L.s)}</span></div>
        <div class="day-stops" ${RT().dropAttrs("next", d)}>${list.map((s, i) => `<button class="mini-stop" data-action="stopTap" data-id="${esc(s.id)}" data-owner="next" ${s.status === "pending" ? RT().dragAttrs("next", s) : ""}><span class="num-badge sm">${i + 1}</span><span class="grow ellipsis"><b>${esc(s.name)}</b> <span class="muted">${esc(s.addr)}</span></span></button>`).join("") || `<p class="muted small" style="margin:0">No stops.</p>`}</div>
        ${RT().canChangeDay(np, d) ? RT().changeDayBtn(d, "next", "btn btn-sm btn-outline block") : ""}
        ${RT().deleteBtn(np, d, "next", "btn btn-sm btn-danger-outline block")}
      </section>`).join("")}
      <p class="hint" style="text-align:center">Hold a stop and slide it to change the order, or into another day. Tap a stop to move it or remove it.</p>`;
  }

  /* ---------------- wiring ---------------- */
  Object.assign(App.SCREENS, { upload: renderUpload, planSetup: renderPlanSetup, planReview: renderPlanReview, nextWeek: renderNextWeek });
  App.actionbars = App.actionbars || {};
  const bar = (note, btn, back = "") => `<span class="grow small">${note}</span>${back}${btn}`;
  App.actionbars.upload = () => {
    const u = up();
    if (!u?.an || u.busy) return "";
    return bar(esc(nextNote()), `<button class="btn btn-primary" data-action="toDates" ${canChooseDates() ? "" : "disabled"}>Choose delivery dates ${icon("chev", 16)}</button>`,
      App.web ? `<button class="btn btn-outline" data-action="cancelUpload">Cancel upload</button>` : "");
  };
  App.actionbars.planSetup = () => {
    const u = up();
    if (!u?.an) return "";
    const n = counts().ready, ok = u.dates.size && !u.planning && n;
    return bar(`${plural(n, "customer")} · ${plural(u.dates.size, "day")} chosen`, `<button class="btn btn-primary" data-action="planRoute" ${ok ? "" : "disabled"}>${u.planning ? "Planning…" : `Preview allocation ${icon("chev", 16)}`}</button>`,
      App.web ? `<button class="btn btn-outline" data-action="backToCheck">${icon("back", 16)} Back</button>` : "");
  };
  App.actionbars.planReview = () => {
    const u = up(), p = R().draft;
    if (!u || !p) return "";
    return bar(`${plural(p.stops.filter((s) => s.isNew).length, "new customer")} · stops planned before keep their dates`, `<button class="btn btn-primary" data-action="saveRoute" ${u.saving ? "disabled" : ""}>${u.saving ? "Saving…" : `Save route ${icon("check", 16)}`}</button>`,
      App.web ? `<button class="btn btn-outline" data-action="backToSetup">${icon("back", 16)} Back</button>` : "");
  };

  Object.assign(App.ACTIONS, {
    startUpload: () => startUpload(),
    retryAnalyze: runAnalyze,
    cancelUpload: () => { R().up = null; R().draft = null; App.go("route"); },
    resolve,
    unresolve,
    geoTry,
    addFromList,
    dropFromList,
    putBack,
    upMore: () => { up().shown += PAGE; App.render(); },
    toDates: () => { if (!canChooseDates()) return; const u = up(); u.notice = ""; if (u.list && !u.dates.size && u.list.week_start > localDate()) u.month = u.list.week_start.slice(0, 7); App.go("planSetup"); },
    backToCheck: () => App.go("upload"),
    backToSetup: () => App.go("planSetup"),
    toggleDate,
    calMonth: (d) => { const u = up(), m = otherMonth(u.month, Number(d.dir)); if (m >= firstDay().slice(0, 7)) u.month = m; App.render(); },
    editStart: () => { up().editStart = true; touch(); App.render(); },
    planRoute,
    reviewDay: (d) => { R().reviewDay = d.date || null; App.render(); },
    replanDraft,
    saveRoute,
    listYes: (d) => { App.closeSheet(false); const l = R().lists.find((x) => x.id === d.id); if (l) startUpload({ list: l }); },
    listNo,
    listView,
  });

  App.routeUpload = { listCards, todayCards, readFile, lookupCustomers, useRows, FILE_TYPES,
    // for the website's screens (web_route.js): the same model and pieces
    view: { counts, listed, attnCard, custOf, itemName, statusOf, routeOfItem, STATUS, infoLines, geoLine, fileRow, calendar, chosenHtml, startHtml, allocation, reviewNotes, draftStops, stepBar, longDate, shortDate, plural, MAX_DAYS, PAGE, STEPS },
    // for tests
    groupRows,
  };
})();
