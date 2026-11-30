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
    const r = RT().R(), plan = r.plan, day = RT().today();
    const top = RT().noticeHtml(plan) + App.routeUpload.listCards();
    const upload = `<button class="btn btn-primary" data-action="startUpload">${icon("upload", 16)} Upload delivery list</button>`;
    if (!plan || !RT().activeStops(plan).length) {
      return `${W.title("Route", "No route this week", `<button class="btn btn-outline" data-action="emergency">${icon("callin", 16)} Call-In Delivery</button>${upload}`)}
        ${top}
        <div class="w-empty w-big">Upload this week's delivery list. The Z02 (local) and Z01 (long distance) customers are planned into daily routes.<br>Route is optional: without it, check in and use Add delivery as usual.</div>`;
    }
    if (!r.day || !plan.dates.includes(r.day)) r.day = plan.dates.includes(day) ? day : plan.dates.find((x) => x >= day) || plan.dates.at(-1);
    const d = r.day, editing = r.editOrder === "me";
    const right = `<button class="btn btn-outline" data-action="emergency">${icon("callin", 16)} Call-In Delivery</button>
      <button class="btn btn-outline" data-action="replan" data-owner="me">${icon("update", 16)} Re-plan</button>
      ${RT().canChangeDay(plan, d) ? RT().changeDayBtn(d, "me") : ""}
      ${d >= day && RT().pendingOn(plan, d).length > 1 ? `<button class="btn ${editing ? "btn-primary" : "btn-outline"}" data-action="editOrder" data-owner="me">${editing ? "Save order" : "Change order"}</button>` : ""}
      ${RT().deleteBtn(plan, d, "me", "btn btn-outline")}
      ${upload}`;
    return `
      ${W.title("Route", weekSub(plan), right)}
      ${top}
      ${week(plan, d, "me")}`;
  }

  const weekSub = (plan) => {
    const stops = plan.dates.reduce((a, x) => a + RT().dayStops(plan, x).length, 0);
    const kmAll = plan.dates.reduce((a, x) => a + RT().legs(plan, x).m, 0);
    return `Week of ${plan.dates[0]} · ${fmtN(stops)} stops over ${plan.dates.length} day${plan.dates.length === 1 ? "" : "s"} · ${RT().fmtKm(kmAll)} km planned`;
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
      ${RT().deleteBtn(np, d, "next", "btn btn-outline")}`;
    return `
      ${W.title("Next week", `${weekSub(np)} · It becomes your route on ${RT().dayLabel(np.dates[0])}`, right)}
      ${week(np, d, "next")}`;
  }

  function team() {
    return `${W.title("Team", `${weekday(RT().today())} ${RT().today()} · everyone's routes this week`, "")}
      <div class="w-panel"><div class="w-appbox">${App.routeTeam.renderTeam()}</div></div>`;
  }

  App.WEB_SCREENS.route = () => (RT().R().tab === "team" ? team() : mine());
  App.WEB_SCREENS.nextWeek = nextWeek;
})();
