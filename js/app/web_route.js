/* Website Route and Team (mockups/web-v1). Route and Next week: the week's days as cards, the picked day's
 * stops beside its map. Team (Supervisor and Admin, decisions 4 and 10): everyone's routes, opened as in the
 * app. The stop rows, the map, uploads, re-planning and every edit are the app's own (js/app/route*.js). */
(() => {
  "use strict";
  const App = window.TDG_APP;
  if (!App.web) return;
  const { esc, fmtN, icon, weekday } = App;
  const W = App.web$;
  const RT = () => App.route;

  function mine() {
    const r = RT().R(), day = RT().today(), v = RT().viewWeek(), plan = v.plan, owner = v.owner;
    const top = RT().noticeHtml(r.plan) + App.routeUpload.listCards() + RT().unscheduledCard();
    const upload = `<button class="btn btn-primary" data-action="startUpload">${icon("upload", 16)} Upload delivery list</button>`;
    if (!plan || !RT().activeStops(plan).length) {
      return `${W.title("Route", "No route this week", `<button class="btn btn-outline" data-action="emergency">${icon("callin", 16)} Call-In Delivery</button>${upload}`)}
        ${top}${RT().weekNav(v, "week-nav w-weeknav")}
        <div class="w-empty w-big">Upload a delivery list, then choose the delivery dates. The Z02 (local) and Z01 (long distance) customers are planned into daily routes.<br>Route is optional: without it, check in and use Add delivery as usual.</div>`;
    }
    if (!plan.dates.includes(r.day)) r.day = plan.dates.includes(day) ? day : plan.dates.find((x) => x >= day) || plan.dates.at(-1);
    const d = r.day, editing = r.editOrder === owner;
    const right = `<button class="btn btn-outline" data-action="emergency">${icon("callin", 16)} Call-In Delivery</button>
      <button class="btn btn-outline" data-action="replan" data-owner="${esc(owner)}">${icon("update", 16)} Re-plan</button>
      ${RT().canChangeDay(plan, d) ? RT().changeDayBtn(d, owner) : ""}
      ${d >= day && RT().pendingOn(plan, d).length > 1 ? `<button class="btn ${editing ? "btn-primary" : "btn-outline"}" data-action="editOrder" data-owner="${esc(owner)}">${editing ? "Save order" : "Change order"}</button>` : ""}
      ${RT().deleteBtn(plan, d, owner, "btn btn-outline")}
      ${upload}`;
    return `
      ${W.title("Route", weekSub(plan), right)}
      ${top}${RT().weekNav(v, "week-nav w-weeknav")}
      ${week(plan, d, owner)}`;
  }

  const weekSub = (plan) => {
    const stops = plan.dates.reduce((a, x) => a + RT().dayStops(plan, x).length, 0);
    const kmAll = plan.dates.reduce((a, x) => a + RT().legs(plan, x).m, 0);
    return `${esc(RT().weekName(plan.weekStart))} · ${fmtN(stops)} stops over ${plan.dates.length} day${plan.dates.length === 1 ? "" : "s"} · ${RT().fmtKm(kmAll)} km planned`;
  };

  // The week's days as cards, the picked day's stops beside its map: this week ("me") and next week ("next").
  function week(plan, d, owner) {
    const day = RT().today();
    const cards = plan.dates.map((x) => {
      const list = RT().dayStops(plan, x), L = RT().legs(plan, x), done = list.filter((s) => s.status === "done").length;
      const st = !list.length ? "No stops" : done === list.length ? "Done" : done ? `${done} of ${list.length} done` : "Planned";
      return `<button class="w-count w-day" type="button" data-action="routeDay" data-date="${x}" data-owner="${owner}" aria-pressed="${x === d}" style="--dc:${RT().dayColor(plan, x)}">
        <span>${weekday(x)} ${x.slice(5)}${x === day ? " · today" : ""}</span><b class="num">${list.length} stop${list.length === 1 ? "" : "s"}</b>
        <small class="num">${RT().fmtKm(L.m)} km · ${RT().fmtDur(L.s)}</small><small>${st}</small></button>`;
    }).join("");
    const L = RT().legs(plan, d), list = RT().dayStops(plan, d), done = list.filter((s) => s.status === "done").length;
    return `<div class="w-counts w-days">${cards}</div>
      <div class="w-grid">
        ${W.panel("wStH", `${weekday(d)} ${d}`, owner === "next" ? `${list.length} stop${list.length === 1 ? "" : "s"}` : `${done} of ${list.length} delivered`, `<div class="w-appbox">${RT().stopList(plan, d, owner)}</div><p class="w-note">Driving times only: the time at each customer is not counted.</p>`, { span: 5 })}
        ${W.panel("wMapH", "Map", `${RT().fmtKm(L.m)} km · ${RT().fmtDur(L.s)} driving`, `<div class="w-mapbox w-bigmap">${RT().routeMap(plan, [d], owner)}</div>`, { span: 7 })}
      </div>`;
  }

  // Next week's route in the same look as this week's, so the driver can set the order against the map.
  function nextWeek() {
    const r = RT().R(), np = r.next;
    const back = `<button class="btn btn-outline" data-action="tab" data-screen="route">${icon("back", 16)} This week</button>`;
    if (!np || !RT().activeStops(np).length) return `${W.title("Next week", "No route for next week", back)}`;
    if (!r.nextDay || !np.dates.includes(r.nextDay)) r.nextDay = np.dates[0];
    const d = r.nextDay, editing = r.editOrder === "next";
    const right = `${back}
      ${RT().canChangeDay(np, d) ? RT().changeDayBtn(d, "next") : ""}
      ${RT().pendingOn(np, d).length > 1 ? `<button class="btn ${editing ? "btn-primary" : "btn-outline"}" data-action="editOrder" data-owner="next">${editing ? "Save order" : "Change order"}</button>` : ""}
      ${RT().deleteBtn(np, d, "next", "btn btn-outline")}
      ${RT().addStopBtn()}`;
    return `
      ${W.title("Next week", `${weekSub(np)} · It becomes your route on ${RT().dayLabel(np.dates[0])}`, right)}
      ${week(np, d, "next")}`;
  }

  function team() {
    return `${W.title("Team", `${weekday(RT().today())} ${RT().today()} · everyone's routes this week`, "")}
      <div class="w-panel"><div class="w-appbox">${App.routeTeam.renderTeam()}</div></div>`;
  }

  /* ---------------- Upload delivery list: the app's steps, model and actions in the wide layout ---------------- */
  // Upload list → Check customers (table) → Delivery dates (calendar left, summary right) → Review allocation
  // (a card per date, the picked date's stops beside its map). Everything they count and save is route_upload.js's.
  const V = () => App.routeUpload.view;
  const up = () => RT().R().up;
  const crumbs = `<p class="w-meta"><button class="w-link" type="button" data-action="cancelUpload">Route</button> › Upload delivery list</p>`;
  function stepper(n) {
    return `<ol class="w-steps" aria-label="Step ${n} of 4">${V().STEPS.map((s, i) => `<li class="${i + 1 < n ? "done" : i + 1 === n ? "on" : ""}" ${i + 1 === n ? 'aria-current="step"' : ""}><span>${i + 1 < n ? icon("check", 14) : i + 1}</span>${s}</li>`).join("")}</ol>`;
  }
  const head = (n, h1, sub) => `${crumbs}${W.title(h1, sub, `<button class="btn btn-outline" data-action="cancelUpload">Cancel upload</button>`)}${stepper(n)}`;

  function webUpload() {
    const u = up();
    if (!u) { setTimeout(() => App.go("route")); return ""; }
    if (!u.rows) {
      return `${head(1, "Upload delivery list", "Choose the list first. You choose the delivery dates after checking the customers.")}
        <div class="w-grid top">
          ${W.panel("wUpH", "Delivery list", "", `<label class="upload-drop" for="routeFile" role="button">${icon("upload", 30)}<div style="font-weight:650;margin-top:6px">Choose file</div><div class="small muted">Excel (.xlsx), CSV or PDF</div></label>
            <input type="file" id="routeFile" accept="${App.routeUpload.FILE_TYPES}" hidden>`, { span: 7 })}
          ${W.panel("wUpF", "What happens next", "", `<ol class="up-next"><li>Check the customer names and the total.</li><li>Choose your delivery dates: any weeks, weekends too, up to ${V().MAX_DAYS} days.</li><li>Review the allocation, then save.</li></ol>
            <p class="w-note">Pictures and scanned PDFs are read in the Android app. On the website, use the Excel, CSV or text PDF list.</p><p class="w-note">Your route stays as it is while you prepare this list.</p>`, { span: 5 })}
        </div>`;
    }
    if (!u.an) return `${head(2, "Check customers", "Reading the list…")}<div class="w-empty" role="status">${u.error ? esc(u.error) : "Reading the list…"}</div>${u.error ? `<button class="btn btn-primary" data-action="retryAnalyze">Try again</button>` : ""}`;
    const n = V().counts(), L = V().listed(), PER = V().PAGE;
    const pages = Math.max(1, Math.ceil(L.rest.length / PER)), page = Math.min(u.page || 0, pages - 1), shown = L.rest.slice(page * PER, page * PER + PER);
    const row = (it) => {
      const r = u.res[it.key] || {}, c = V().custOf(it, r), st = V().statusOf(it), [kind, label] = V().STATUS[st], z = V().routeOfItem(it);
      return `<tr><td>${esc(V().itemName(it) || "Name needs checking")}<span class="w-sub2">${esc(it.row.pos || "No code")}${it.rows > 1 ? ` · ${it.rows} rows` : ""}</span></td>
        <td>${esc(it.addr || c?.accountAddress || it.row.addr)}<span class="w-sub2">${esc(c?.city || it.row.city || "")}</span></td>
        <td class="w-dt">${z ? esc(z) : W.pill("No route", "warn")}</td><td class="w-dt">${W.pill(label, kind)}</td>
        <td class="w-dt"><button class="btn btn-sm btn-outline" data-action="dropFromList" data-key="${esc(it.key)}">Exclude</button></td></tr>`;
    };
    return `${head(2, "Check customers", "Check the names and the total before choosing delivery dates.")}
      ${V().fileRow()}
      ${u.notice ? `<div class="note-box warn" role="alert">${icon("alert", 16)} ${esc(u.notice)}</div>` : ""}
      <div class="w-counts">
        <div class="w-count" aria-pressed="true"><span>Customers to schedule</span><b class="num">${n.ready}</b></div>
        <div class="w-count"><span>Unique customers read</span><b class="num">${n.unique}</b></div>
        <div class="w-count"><span>Need attention</span><b class="num">${n.attn}</b></div>
        <div class="w-count"><span>Already planned · excluded</span><b class="num">${n.kept} · ${n.out}</b></div>
      </div>
      ${V().geoLine()}
      ${L.attn.length ? W.panel("wAtH", "Needs attention", `${n.attn} to answer`, L.attn.map(V().attnCard).join("")) : ""}
      ${W.panel("wCuH", "Customer list", `${n.z02} Z02 · ${n.z01} Z01`, `
        <div class="w-toolbar"><label class="w-searchbox">${icon("search", 16)}<input class="input" id="upSearch" type="search" value="${esc(u.q)}" placeholder="Search customer name or account" aria-label="Search customer name or account" autocomplete="off"></label></div>
        ${shown.length ? `<div class="w-table"><table><thead><tr><th>Customer / Account</th><th>Address</th><th class="w-dt">Route</th><th class="w-dt">Status</th><th class="w-dt">Action</th></tr></thead><tbody>${shown.map(row).join("")}</tbody></table></div>
          <div class="w-pager"><span class="w-meta num">${page * PER + 1}–${page * PER + shown.length} of ${L.rest.length}</span>
            <span class="w-actions-row"><button class="btn btn-outline" data-action="upPage" data-step="-1" ${page ? "" : "disabled"}>Previous</button><button class="btn btn-outline" data-action="upPage" data-step="1" ${page < pages - 1 ? "" : "disabled"}>Next</button></span></div>`
          : `<div class="w-empty">${u.q ? "No customer matches the search." : "No other customers."}</div>`}
        ${L.out.length ? `<h3 class="w-h3">Excluded · ${L.out.length}</h3>${L.out.map((it) => `<div class="mini-row" style="align-items:center"><span class="grow">${esc(V().itemName(it) || it.row.pos)} <span class="small muted">${esc(it.row.pos)} · ${esc(it.row.addr)}</span></span><button class="btn btn-sm btn-outline" data-action="putBack" data-key="${esc(it.key)}">Put back</button></div>`).join("")}` : ""}
        <p class="w-note">Rows repeating a customer exactly are combined. Names are not used to tell customers apart.</p>`)}
      <div class="info-list">${V().infoLines().map((t) => `<div class="small muted">• ${esc(t)}</div>`).join("")}</div>`;
  }

  function webPlanSetup() {
    const u = up();
    if (!u?.an) { setTimeout(() => App.go("route")); return ""; }
    const n = V().counts();
    return `${head(3, "Delivery dates", `Choose when to deliver to the ${V().plural(n.ready, "customer")} in this list.`)}
      ${u.notice ? `<div class="note-box warn" role="alert">${icon("alert", 16)} ${esc(u.notice)}</div>` : ""}
      <div class="w-grid top up-wcal">
        ${W.panel("wCalH", "Select delivery dates", `${u.dates.size} / ${V().MAX_DAYS} days selected`, V().calendar(), { span: 8 })}
        <div class="w-stack" style="grid-column: span 4">
          ${W.panel("wSumH", "Customers to schedule", "", `<div class="up-big"><b class="num">${n.ready}</b> customers</div><p class="w-note">${n.z02} Z02 · Local · ${n.z01} Z01 · Long distance</p>
            <h3 class="w-h3">Selected dates</h3>${V().chosenHtml()}`)}
          ${W.panel("wSfH", "Start and finish", "", V().startHtml())}
          ${W.panel("wLiH", "List ready", "", `<p class="w-note">${esc(u.file || "List")}</p><button class="w-link" type="button" data-action="backToCheck">Review customers ›</button>`)}
        </div>
      </div>`;
  }

  function webPlanReview() {
    const u = up(), p = RT().R().draft;
    if (!p || !u) { setTimeout(() => App.go(u ? "planSetup" : "route")); return ""; }
    const all = V().allocation(), total = all.reduce((t, x) => t + x.added, 0), r = RT().R();
    const d = all.some((x) => x.d === r.reviewDay) ? r.reviewDay : all[0].d, cur = all.find((x) => x.d === d), L = RT().legs(p, d);
    const cards = all.map((x) => `<button class="w-count w-day" type="button" data-action="reviewDay" data-date="${x.d}" aria-pressed="${x.d === d}" style="--dc:${RT().dayColor(p, x.d)}">
      <span>${esc(V().shortDate(x.d))} · ${x.d}</span><b class="num">${x.added} new</b><small class="num">${x.before} planned before · ${x.list.length} total</small></button>`).join("");
    return `${head(4, "Review allocation", `Review the new stops across your ${V().plural(all.length, "delivery day")}.`)}
      <p>${W.pill(`${total} / ${V().counts().ready} new customers allocated`, "ok")} <span class="w-meta">${V().plural(all.length, "delivery day")} · stops planned before keep their dates and order</span></p>
      ${V().reviewNotes()}
      <div class="w-counts w-days">${cards}</div>
      <div class="w-grid">
        ${W.panel("wRvH", esc(V().longDate(d)), `${cur.added} new · ${cur.before} planned before`, `<div class="w-appbox">${V().draftStops(d, cur.list)}</div>
          <p class="w-note">Hold a new stop and slide it to change the order, or into another chosen day. Driving times only.</p>
          <div class="w-actions-row"><button class="btn btn-outline" data-action="backToSetup">${icon("calendar", 16)} Change dates</button><button class="btn btn-outline" data-action="replanDraft">${icon("update", 16)} Plan the new customers again</button></div>`, { span: 5 })}
        ${W.panel("wRvM", "Map", `${RT().fmtKm(L.m)} km · ${RT().fmtDur(L.s)} driving`, `<div class="w-mapbox w-bigmap">${RT().routeMap(p, [d], "draft")}</div>`, { span: 7 })}
      </div>`;
  }
  App.ACTIONS.upPage = (d) => { const u = up(); u.page = Math.max(0, (u.page || 0) + Number(d.step)); App.render(); };
  Object.assign(App.WEB_SCREENS, { upload: webUpload, planSetup: webPlanSetup, planReview: webPlanReview });

  App.WEB_SCREENS.route = () => (RT().R().tab === "team" ? team() : mine());
  App.WEB_SCREENS.nextWeek = nextWeek;
})();
