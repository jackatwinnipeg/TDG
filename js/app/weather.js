/* Weather (WEATHER_PROPOSAL.md), Android app only (decisions 7 and 18).
 * Section 6: from sign-in on, the TDG Balance card shows the weather now and the next 2 hours on a
 * moving picture (decision 13). Sections 1-5, on duty only: the 8-hour window once a work day
 * after Check-in, and unsafe-weather alerts, each kind once per city and work day (decision 12),
 * kept on Today while they last (decision 6).
 * The app asks the tdg-weather Edge Function at every open, every return to the screen and every
 * 30 minutes while it is open (decision 4). The position is rounded to 0.1 degree (about 10 km)
 * before it leaves the phone and is never saved. The server decides what is unsafe and which
 * picture fits, so both can change without a new app version. */
(() => {
  "use strict";
  const App = window.TDG_APP;
  const { esc, icon, nowHHMM, store } = App;
  const S = () => App.S;
  const EVERY_MS = 30 * 60000;
  const KEEP_MS = 90 * 60000; // decision 17: the last weather read is shown at most this long
  const CREDIT = "Contains information licenced under the Data Server End-use Licence of Environment and Climate Change Canada";
  // Decision 11: the owner's wording. What counts as each kind is decided on the server.
  const KIND = { snow: "heavy snow", wind: "strong wind", ice: "freezing rain", rain: "heavy rain", other: "severe weather" };
  const ADVICE = "Drive according to the weather conditions. If necessary, find a safe place to stop right away.";

  const signedIn = () => App.inApp && !!S() && App.canRecord();
  const onDuty = () => signedIn() && App.day.status() === "on";
  const round = (x) => Math.round(x * 10) / 10;
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const kinds = (w) => { const n = w.hazards.map((k) => KIND[k] || KIND.other); return n.length > 1 ? `${n.slice(0, -1).join(", ")} and ${n.at(-1)}` : n[0]; };
  const headline = (w) => `Unsafe weather: ${kinds(w)}`;
  const message = (w) => `${cap(kinds(w))} ${w.hazards.length > 1 ? "are" : "is"} forecast for ${w.city} in the next 8 hours.`;
  const spoken = (w) => `${cap(kinds(w))} alert. Watch for changing weather. Slow down and drive safely.`;

  // The last answer, also kept on the phone so the card has weather right after the app opens.
  function weather() {
    if (S().weather === undefined) S().weather = store.get("weather_last");
    const w = S().weather;
    return w && Date.now() - w.got < KEEP_MS ? w : null;
  }

  // What this work day has already shown, kept on the phone so closing the app does not repeat it.
  const memo = () => { const m = store.get("weather"); return m && m.date === S().day.date ? m : { date: S().day.date, shown: false, seen: [] }; };

  function speak() {
    const w = weather();
    if (w?.hazards.length) App.native.speak(spoken(w)).catch((error) => console.warn("Alert not spoken:", error.message));
  }
  const speakBtn = (cls) => `<button class="${cls}" data-action="weatherSpeak" aria-label="Hear the alert again">${icon("speaker", 20)}</button>`;

  const hourRow = (h) => `<div class="wx-row"><b class="num">${esc(nowHHMM(new Date(h.at)))}</b><span>${esc(h.condition)}</span><span class="num">${h.temp === null ? "" : `${h.temp}°C`}</span><span class="num muted">${h.wind === null ? "" : `${esc(h.dir)} ${h.wind}${h.gust ? ` gust ${h.gust}` : ""}`}</span><span class="num muted">${h.pop === null ? "" : `${h.pop}%`}</span></div>`;

  function openWindow() {
    const w = weather();
    if (!w) return;
    App.openSheet({
      title: `Weather · ${esc(w.city)}`,
      tall: true,
      body: `
        ${w.km > 30 ? `<p class="hint" style="margin:0 0 12px">Nearest forecast city, about ${w.km} km away.</p>` : ""}
        ${w.hazards.length ? `<div class="wx-unsafe"><div class="grow"><b>${esc(headline(w))}</b><div>${esc(message(w))} ${ADVICE}</div></div>${speakBtn("icon-btn wx-speak")}</div>` : ""}
        ${w.today ? `<div class="note-box">${esc(w.today)}</div>` : ""}
        ${w.hours.length
          ? `<div class="wx-row wx-head"><span>Time</span><span>Next 8 hours</span><span>Temp</span><span>Wind km/h</span><span>Rain</span></div>${w.hours.map(hourRow).join("")}`
          : `<p class="muted small">No hourly forecast for this city.</p>`}
        <p class="hint" style="margin-top:12px">Updated ${esc(w.at)}. ${CREDIT}.</p>`,
      footer: `<button class="btn btn-primary block lg" data-action="sheetCancel">OK</button>`,
    });
  }

  // On duty: the window once a work day; an alert when a kind of unsafe weather is new for this city
  // today. A sheet or dialog already on screen is never replaced: what was not shown waits for the next check.
  function show(w) {
    const m = memo();
    if (!m.shown && !S().sheet) { openWindow(); m.shown = true; }
    const fresh = w.hazards.map((k) => `${w.city}|${k}`).filter((k) => !m.seen.includes(k));
    if (fresh.length && !S().dialog) {
      m.seen.push(...fresh);
      App.showResult(false, headline(w), message(w), ADVICE, null, speakBtn("btn btn-outline wx-speak"));
      speak();
    }
    try { store.set("weather", m); } catch {}
  }

  let busy = false;
  // told: after Check-in the driver is told when the weather cannot be read; routine checks stay silent.
  async function check({ told = false } = {}) {
    if (busy || !signedIn()) return;
    busy = true;
    const before = shownKey();
    try {
      const pos = await App.location.position(false);
      const r = await window.supabaseClient.functions.invoke("tdg-weather", { body: { lat: round(pos.coords.latitude), lng: round(pos.coords.longitude) } });
      if (r.error || !r.data?.ok) throw new Error(r.error?.message || "No answer");
      S().weather = { ...r.data, at: nowHHMM(), got: Date.now() };
      try { store.set("weather_last", S().weather); } catch {}
      if (onDuty()) show(S().weather);
    } catch (error) {
      console.warn("Weather not read:", error.message);
      if (told && onDuty()) App.snackbar("Weather not available");
    }
    busy = false;
    if (S().screen === "today" && shownKey() !== before) App.render();
  }

  function todayCard() {
    const w = onDuty() && weather();
    if (!w || !w.hazards.length) return "";
    return `<button class="wx-unsafe" data-action="weatherOpen">${icon("alert", 20)}<span class="grow"><b>${esc(headline(w))}</b> · ${esc(w.city)}</span>${icon("chev", 18)}</button>`;
  }

  /* ----- Section 6: the TDG Balance card's moving picture and weather line ----- */

  // Line icons in the app's style, one per picture the server names (tdg-weather SKY).
  const CLOUD_HI = '<path d="M7 14h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 7.1 3.5 3.5 0 0 0 7 14z"/>';
  const SMALL_CLOUD = '<path d="M9 20h8a3.5 3.5 0 0 0 .5-6.96A5 5 0 0 0 8 13.6 3.2 3.2 0 0 0 9 20z"/>';
  const WX_ICONS = {
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    night: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
    part: `<path d="M8 2v1.5M3.1 4.1l1 1M1.5 9H3M12.9 4.1l-1 1"/><path d="M5.3 10.6A3 3 0 0 1 10.6 7"/>${SMALL_CLOUD}`,
    partnight: `<path d="M11 6.2A4.5 4.5 0 0 1 5.3 11 4.5 4.5 0 1 0 11 6.2z"/>${SMALL_CLOUD}`,
    cloud: '<path d="M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 11.1 3.5 3.5 0 0 0 7 18z"/>',
    rain: `${CLOUD_HI}<path d="M8 17l-1 3M12 17l-1 3M16 17l-1 3"/>`,
    mix: `${CLOUD_HI}<path d="M8 17l-1 3M16 17l-1 3"/><path d="M12 18h.01M11 21.5h.01"/>`,
    snow: `${CLOUD_HI}<path d="M8 18h.01M12 20h.01M16 18h.01M10 21.5h.01M14 21.5h.01"/>`,
    ice: `${CLOUD_HI}<path d="M8 17l-1 3M15 17v4M13.3 18l3.4 2M13.3 20l3.4-2"/>`,
    storm: `${CLOUD_HI}<path d="M12.5 14l-2 4h3l-2 4"/>`,
    wind: '<path d="M3 8h10a3 3 0 1 0-3-3"/><path d="M3 12h15a3 3 0 1 1-3 3"/><path d="M3 16h7"/>',
    fog: '<path d="M4 8h16M3 12h18M5 16h14M8 20h8"/>',
  };
  const wxIcon = (sky, size) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${WX_ICONS[sky] || WX_ICONS.cloud}</svg>`;

  // Each picture: background colour (data-sky) and what moves on it. A picture the app does not know shows clouds.
  const SCENES = {
    sun: { bg: "sun", sun: 1 },
    part: { bg: "sun", sun: 1, clouds: 2 },
    wind: { bg: "sun", sun: 1, clouds: 3 },
    night: { bg: "night", moon: 1, stars: 16 },
    partnight: { bg: "night", moon: 1, stars: 12, clouds: 2 },
    cloud: { bg: "cloud", clouds: 4 },
    rain: { bg: "rain", clouds: 3, rain: 46 },
    mix: { bg: "snow", clouds: 2, rain: 22, snow: 22 },
    snow: { bg: "snow", clouds: 2, snow: 38 },
    ice: { bg: "ice", clouds: 3, rain: 40, sparks: 10 },
    storm: { bg: "storm", clouds: 4, rain: 60, flash: 1 },
    fog: { bg: "fog", fog: 3 },
  };

  const rnd = (a, b) => a + Math.random() * (b - a);
  // One moving piece: its class, fixed style, and its cycle t (seconds) and starting point d.
  const piece = (cls, style, t, d = rnd(0, t)) => ({ cls, style, t, d });

  // Made once per change of picture. Today is drawn again often (every upload, every tick), so each
  // piece carries its own cycle and the delay is worked out at drawing time: the picture carries on
  // where it was instead of jumping back.
  function build(sky, windy) {
    const s = SCENES[sky] || SCENES.cloud, out = [];
    const slant = windy ? 28 : 12; // degrees; wind slants rain and snow more
    const many = (n, f) => { for (let i = 0; i < n; i++) out.push(f(i)); };
    if (s.sun) out.push(piece("wx-rays", "", 40), piece("wx-sun", "", 5));
    if (s.moon) out.push(piece("wx-moon", "", 1));
    many(s.stars || 0, () => piece("wx-star", `left:${rnd(30, 98).toFixed(1)}%;top:${rnd(6, 80).toFixed(1)}%;opacity:${rnd(0.5, 1).toFixed(2)}`, 3.2));
    many(s.clouds || 0, (i) => piece("wx-cloud", `top:${(12 + i * 22 + rnd(-6, 6)).toFixed(1)}%;--a:${rnd(0.12, 0.24).toFixed(2)};scale:${rnd(0.7, 1.3).toFixed(2)}`, Math.round(rnd(38, 60))));
    many(s.fog || 0, (i) => piece("wx-fogband", `top:${20 + i * 26}%`, 14 + i * 5));
    many(s.rain || 0, () => piece("wx-drop", `left:${rnd(-5, 115).toFixed(1)}%;top:${rnd(-20, 90).toFixed(1)}%;--r:${slant}deg;--x:${(-Math.tan(slant * Math.PI / 180) * 340).toFixed(0)}px`, +rnd(0.55, 0.9).toFixed(2)));
    many(Math.round((s.snow || 0) * (windy ? 1.5 : 1)), () => piece("wx-flake", `left:${rnd(-10, 110).toFixed(1)}%;top:${rnd(-10, 90).toFixed(1)}%;--s:${rnd(3, 6.5).toFixed(1)}px;--a:${rnd(0.55, 0.95).toFixed(2)};--x:${(windy ? rnd(-220, -140) : rnd(-30, 30)).toFixed(0)}px`, +(windy ? rnd(2.6, 4) : rnd(6, 10)).toFixed(1)));
    many(s.sparks || 0, () => piece("wx-spark", `left:${rnd(5, 95).toFixed(1)}%;top:${rnd(10, 90).toFixed(1)}%`, 2.4));
    if (windy) many(6, (i) => piece("wx-gust", `top:${(10 + i * 15 + rnd(-4, 4)).toFixed(1)}%;width:${rnd(60, 130).toFixed(0)}px`, +rnd(1.8, 3).toFixed(1)));
    if (s.flash) out.push(piece("wx-flash", "", 7, 0));
    return { bg: s.bg, pieces: out };
  }

  let scene = null; // { key, t0, bg, pieces }
  function picture(now) {
    const key = `${now.sky}|${!!now.windy}`;
    if (scene?.key !== key) scene = { key, t0: Date.now(), ...build(now.sky, now.windy) };
    const age = (Date.now() - scene.t0) / 1000;
    return scene.pieces.map((p) => `<i class="${p.cls}" style="${p.style};animation-duration:${p.t}s;animation-delay:-${((age + p.d) % p.t).toFixed(2)}s"></i>`).join("");
  }

  const nextHours = (w) => w.hours.filter((h) => Date.parse(h.at) > Date.now()).slice(0, 2);
  const deg = (t) => (t === null || t === undefined ? "" : `${t}°`);
  const windText = (n) => (n.wind === null ? "" : n.wind === 0 ? "calm" : `${n.dir} ${n.wind} km/h${n.gust ? ` · gust ${n.gust}` : ""}`);
  // What the card and the Today alert show, to draw Today again only when it changed.
  const shownKey = () => { const w = signedIn() && weather(); return w ? JSON.stringify([w.now, nextHours(w), onDuty() && w.hazards, w.city]) : ""; };

  // The TDG Balance card's extra parts: attr on the <section>, the picture behind, the weather line.
  function card() {
    const w = signedIn() && weather(), n = w?.now;
    if (!n) return { attr: "", bg: "", strip: "" };
    const next = nextHours(w), wind = windText(n);
    const said = `Weather now ${n.temp ?? ""} degrees, ${n.condition}.${next.length ? ` Next hours: ${next.map((h) => `${nowHHMM(new Date(h.at))} ${h.temp ?? ""} degrees, ${h.condition}`).join("; ")}.` : ""} Open the 8-hour forecast.`;
    const pic = picture(n);
    return {
      attr: ` data-sky="${scene.bg}"`,
      bg: `<div class="wx-bg" aria-hidden="true">${pic}</div>`,
      strip: `
        <button class="wx-strip" data-action="weatherOpen" aria-label="${esc(said)}">
          <span class="wx-now">${wxIcon(n.sky, 34)}
            <span class="c"><span class="t num">${deg(n.temp)}</span><b>${esc(n.condition)}</b>${wind ? `<span class="w num">${wxIcon("wind", 13)}${esc(wind)}</span>` : ""}</span></span>
          ${next.length ? `<span class="wx-next">${next.map((h) => `<span class="wx-h"><small class="num">${esc(nowHHMM(new Date(h.at)))}</small>${wxIcon(h.sky, 20)}<b class="num">${deg(h.temp)}</b></span>`).join("")}</span>` : ""}
        </button>`,
    };
  }

  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
  setInterval(() => { if (document.visibilityState === "visible") check(); }, EVERY_MS);

  Object.assign(App.ACTIONS, { weatherOpen: openWindow, weatherSpeak: speak });
  App.weather = { check, todayCard, card };
})();
