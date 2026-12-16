// @ts-nocheck
// Zielauswertung (Nutzervorgabe 16.12.2026)
// - action "ai"  (Nutzer-Session): KI-Analyse eines Zielplans über Mistral.
//   Es gehen NUR Kennzahlen raus - kein Händler-, Orts- oder Mitarbeitername.
// - action "run" (x-cron-secret, pg_cron täglich): fällige Versand-Abos
//   (fh_ziel_subscriptions) bauen ein PDF (pdf-lib) und verschicken es über
//   dashboard-mailer an den Betreuer und die angekreuzten Empfänger.
//   Test: { action:"run", force:true, subscriptionId:"...", skipRealSend:true }
// Der Rechenkern (zw*) ist identisch mit index.html - Änderungen an BEIDEN
// Stellen vornehmen.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { PDFDocument, StandardFonts, rgb } from "npm:pdf-lib@1.17.1";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS } });
}
// ===== Zielauswertung: Rechenkern (identisch in index.html und Edge Function
// supabase/functions/zielauswertung - bei Änderungen BEIDE Stellen anpassen) =====
// Gewichtung je Tag: geöffnet = 1, halber Tag (Sa) = 0,5, geschlossen/
// Feiertag (AT)/Betriebsurlaub = 0. Saison "saison" = WG-Gewichtung:
// 71 % des Jahresziels auf die Öffnungstage 1.1.–30.9., 29 % auf Q4.
const ZW_Q4 = 0.29;
const ZW_DAY_NAMES = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const ZW_MONTHS = ["Jän", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
const zwHolCache = {};
function zwIso(d) { return d.toISOString().slice(0, 10); }
function zwParse(s) { return new Date(s + "T00:00:00Z"); }
function zwAdd(d, n) { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }
function zwEaster(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25),
    g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
    l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451),
    mo = Math.floor((h + l - 7 * m + 114) / 31), da = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, mo - 1, da));
}
function zwHolidays(y) {
  if (zwHolCache[y]) return zwHolCache[y];
  const s = new Set();
  [[0, 1], [0, 6], [4, 1], [7, 15], [9, 26], [10, 1], [11, 8], [11, 25], [11, 26]].forEach(([m, d]) => s.add(zwIso(new Date(Date.UTC(y, m, d)))));
  const e = zwEaster(y);
  [1, 39, 50, 60].forEach((off) => s.add(zwIso(zwAdd(e, off))));
  zwHolCache[y] = s; return s;
}
// ISO-Kalenderwoche (Montag-Sonntag)
function zwIsoWeek(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return { year: t.getUTCFullYear(), week: Math.ceil(((t - y0) / 86400000 + 1) / 7) };
}
function zwMonday(d) { const wd = d.getUTCDay() || 7; return zwAdd(d, 1 - wd); }
function zwDayWeight(d, plan) {
  const ds = zwIso(d);
  if (zwHolidays(d.getUTCFullYear()).has(ds)) return { w: 0, why: "feiertag" };
  for (const u of plan.urlaub || []) if (u && u.von && u.bis && ds >= u.von && ds <= u.bis) return { w: 0, why: "urlaub", label: u.label || "Betriebsurlaub" };
  const od = (plan.open_days || {})[String(d.getUTCDay())] || "closed";
  if (od === "full") return { w: 1, why: "" };
  if (od === "half") return { w: 0.5, why: "halb" };
  return { w: 0, why: "geschlossen" };
}
// Tagesziele eines Plans: [{d, w, t, why, label}]
function zwTargets(plan) {
  const y = +plan.jahr, Z = +plan.ziel || 0;
  const days = [];
  for (let d = new Date(Date.UTC(y, 0, 1)); d.getUTCFullYear() === y; d = zwAdd(d, 1)) {
    const dw = zwDayWeight(d, plan);
    days.push({ d: zwIso(d), w: dw.w, why: dw.why, label: dw.label || null, t: 0 });
  }
  const sep30 = y + "-09-30";
  let W1 = 0, W2 = 0;
  for (const x of days) { if (x.d <= sep30) W1 += x.w; else W2 += x.w; }
  const saison = plan.gewichtung !== "gleich" && W1 > 0 && W2 > 0;
  const W = W1 + W2;
  for (const x of days) {
    if (!x.w) continue;
    x.t = saison ? Z * (x.d <= sep30 ? (1 - ZW_Q4) * x.w / W1 : ZW_Q4 * x.w / W2) : (W > 0 ? Z * x.w / W : 0);
  }
  return { days, W1, W2, W, saison };
}
// Gesamtmodell: plan + Ist-Daten {stichtag, lj, vjSame, monthly:{ym:n}, daily:{iso:n}, dailyFrom}
function zwModel(plan, data) {
  const y = +plan.jahr, Z = +plan.ziel || 0;
  const tg = zwTargets(plan);
  const days = tg.days;
  const monthly = data.monthly || {}, daily = data.daily || {};
  const st = data.stichtag || null;
  const yStart = y + "-01-01", yEnd = y + "-12-31";
  const cut = !st ? null : (st < yStart ? null : (st > yEnd ? yEnd : st)); // letzter gezählter Tag
  const ym = (m) => y + "-" + String(m + 1).padStart(2, "0");
  const ymPrev = (m, k) => (y - k) + "-" + String(m + 1).padStart(2, "0");
  const months = [];
  for (let m = 0; m < 12; m++) {
    const md = days.filter((x) => +x.d.slice(5, 7) === m + 1);
    const ziel = md.reduce((s, x) => s + x.t, 0);
    const offen = md.reduce((s, x) => s + x.w, 0);
    const future = !cut || ym(m) > cut.slice(0, 7);
    const ist = future ? null : (+monthly[ym(m)] || 0);
    const sollBis = cut ? md.filter((x) => x.d <= cut).reduce((s, x) => s + x.t, 0) : 0;
    months.push({ m, label: ZW_MONTHS[m], ziel, offen, ist, sollBis, vj: monthly[ymPrev(m, 1)] != null ? +monthly[ymPrev(m, 1)] : 0, vvj: monthly[ymPrev(m, 2)] != null ? +monthly[ymPrev(m, 2)] : 0,
      urlaub: md.filter((x) => x.why === "urlaub").length, feiertage: md.filter((x) => x.why === "feiertag").length });
  }
  const sumMonthsIst = months.reduce((s, x) => s + (x.ist || 0), 0);
  const ist = cut ? (data.lj != null && st && st.slice(0, 4) === String(y) ? +data.lj : sumMonthsIst) : 0;
  const sollBis = cut ? days.filter((x) => x.d <= cut).reduce((s, x) => s + x.t, 0) : 0;
  const anteil = Z > 0 ? sollBis / Z : 0;
  const hochrechnung = anteil > 0.02 ? ist / anteil : null;
  const restW = days.filter((x) => !cut || x.d > cut).reduce((s, x) => s + x.w, 0);
  const rest = Math.max(0, Z - ist);
  const proTag = restW > 0 ? rest / restW : null;
  const openDays = days.reduce((s, x) => s + (x.w > 0 ? 1 : 0), 0);
  const vjTotal = months.reduce((s, x) => s + (x.vj || 0), 0);
  const vvjTotal = months.reduce((s, x) => s + (x.vvj || 0), 0);
  // laufender Monat / Woche / nächster Öffnungstag
  const refISO = cut || yStart;
  const ref = zwParse(refISO);
  const curM = cut ? +cut.slice(5, 7) - 1 : 0;
  const mon = zwMonday(cut ? ref : zwParse(yStart));
  const weekDays = [];
  for (let i = 0; i < 7; i++) { const ds = zwIso(zwAdd(mon, i)); const x = days.find((q) => q.d === ds); if (x) weekDays.push(x); }
  const wk = zwIsoWeek(mon);
  const sumDaily = (a, b) => { let s = 0; for (const [k, v] of Object.entries(daily)) if (k >= a && k <= b) s += +v || 0; return s; };
  const week = {
    kw: wk.week, von: zwIso(mon), bis: zwIso(zwAdd(mon, 6)),
    ziel: weekDays.reduce((s, x) => s + x.t, 0),
    sollBis: weekDays.filter((x) => cut && x.d <= cut).reduce((s, x) => s + x.t, 0),
    ist: cut && data.dailyFrom && zwIso(mon) >= data.dailyFrom ? sumDaily(zwIso(mon), cut) : null,
  };
  const nextOpen = days.find((x) => x.w > 0 && (!cut || x.d > cut)) || null;
  const next = nextOpen ? { d: nextOpen.d, w: nextOpen.w, ziel: nextOpen.t, aufholen: proTag != null ? proTag * nextOpen.w : null } : null;
  // Wochen-Reihe (für Diagramm): alle KW des Jahres mit Ziel, Ist (sofern Tagesdaten vorhanden)
  const weeks = [];
  let wm = zwMonday(zwParse(yStart));
  while (zwIso(wm) <= yEnd) {
    const a = zwIso(wm), b = zwIso(zwAdd(wm, 6));
    const z = days.filter((x) => x.d >= a && x.d <= b).reduce((s, x) => s + x.t, 0);
    const hasIst = cut && data.dailyFrom && a >= data.dailyFrom && a <= cut;
    weeks.push({ kw: zwIsoWeek(wm).week, von: a, bis: b, ziel: z, ist: hasIst ? sumDaily(a, b < cut ? b : cut) : null, past: !!(cut && b <= cut), current: !!(cut && a <= cut && b > cut) });
    wm = zwAdd(wm, 7);
  }
  // kumuliert
  let cz = 0, ci = 0, cv = 0;
  const cum = months.map((x) => { cz += x.ziel; cv += x.vj || 0; if (x.ist != null) ci += x.ist; return { label: x.label, ziel: cz, ist: x.ist != null ? ci : null, vj: cv }; });
  const quote = Z > 0 ? ist / Z : 0;
  const vsSoll = ist - sollBis;
  const ampel = !cut ? "neutral" : (ist >= sollBis ? "gruen" : ist >= sollBis * 0.9 ? "gelb" : "rot");
  const vjSame = data.vjSame != null ? +data.vjSame : null;
  return {
    jahr: y, ziel: Z, stichtag: cut, ist, sollBis, anteil, hochrechnung, vsSoll, quote, ampel, rest, restW, proTag,
    openDays, weightedDays: tg.W, saison: tg.saison, vjSame, vjTotal, vvjTotal,
    vjDelta: vjSame != null && vjSame > 0 ? (ist - vjSame) / vjSame : null,
    zielVsVj: vjTotal > 0 ? (Z - vjTotal) / vjTotal : null,
    months, cum, weeks, week, next, days,
    month: { ...months[curM], monatName: ZW_MONTHS[curM] },
    urlaubTage: days.filter((x) => x.why === "urlaub").length,
    feiertage: days.filter((x) => x.why === "feiertag" && (plan.open_days || {})[String(zwParse(x.d).getUTCDay())] !== "closed").length,
  };
}
// ===== Ende Rechenkern =====

// ---------- KI (Mistral) ----------
const AI_TOOL = {
  name: "zielanalyse",
  description: "Motivierende, sachliche Analyse der Zielerreichung eines Wertgarantie-Fachhändlers.",
  parameters: {
    type: "object",
    properties: {
      headline: { type: "string", description: "Kurze, motivierende Überschrift (max. 8 Wörter), passend zum Status." },
      kurzfazit: { type: "string", description: "2-3 Sätze Gesamtbild mit konkreten Zahlen." },
      abschnitte: {
        type: "array",
        description: "Genau diese Abschnitte: Zielerreichung & Tempo, Monatsverlauf & Saison, Vorjahresvergleich, Nächste Schritte (Woche/Monat).",
        items: { type: "object", properties: { titel: { type: "string" }, text: { type: "string", description: "2-4 Sätze mit Zahlen." } }, required: ["titel", "text"] },
      },
      staerken: { type: "array", items: { type: "string" }, description: "2-3 Stärken." },
      risiken: { type: "array", items: { type: "string" }, description: "1-3 Risiken/Auffälligkeiten." },
      massnahmen: { type: "array", items: { type: "string" }, description: "3-4 konkrete, umsetzbare Maßnahmen für die nächsten Wochen." },
      motivation: { type: "string", description: "Ein motivierender Schlusssatz (keine Floskel, mit Bezug auf die Zahlen)." },
    },
    required: ["headline", "kurzfazit", "abschnitte", "staerken", "risiken", "massnahmen", "motivation"],
  },
};
const AI_SYSTEM = `Du bist Vertriebscoach bei Wertgarantie Österreich (Geräteversicherungen, verkauft über Fachhändler). Du bewertest die Zielerreichung EINES Fachhändlers.
Regeln:
- Deutsch (österreichisch), positiv-motivierend aber ehrlich, konkret, keine Floskeln, Sie-/Du-Form vermeiden (neutral formulieren).
- Nur die gelieferten Zahlen verwenden, nichts erfinden. Zahlen im österreichischen Format (Tausenderpunkt, Dezimalkomma), Prozent mit einer Nachkommastelle, Verträge als ganze Zahl oder eine Nachkommastelle.
- Begriffe: Ziel = Jahresziel Verträge; Soll = anteiliges Ziel bis Stichtag laut Öffnungstagen, Betriebsurlaub, Feiertagen und Saison-Gewichtung (71 % bis 30.9., 29 % im Q4); Ist = Verträge laufendes Jahr bis Stichtag; Hochrechnung = Ist ÷ Soll-Anteil; VJ = Vorjahr.
- Nötig pro Öffnungstag = restliches Ziel ÷ verbleibende gewichtete Öffnungstage (halber Samstag zählt 0,5).
- Ist der Status grün: anerkennen und zum Halten/Ausbauen motivieren. Gelb: knapp, konkrete Aufholschritte. Rot: klar benennen, realistischen Aufholplan geben.`;
async function runAi(apiKey, stats) {
  let last = "Unbekannter Fehler";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await fetch("https://api.mistral.ai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
        body: JSON.stringify({
          model: "mistral-large-latest", max_tokens: 6000, temperature: 0.3,
          messages: [{ role: "system", content: AI_SYSTEM }, { role: "user", content: "Kennzahlen (JSON):\n" + JSON.stringify(stats) + "\n\nErstelle die Analyse über das Werkzeug zielanalyse." }],
          tools: [{ type: "function", function: AI_TOOL }], tool_choice: "any", parallel_tool_calls: false,
        }),
      });
      if (!r.ok) { last = `Mistral-API-Fehler (${r.status})`; continue; }
      const j = await r.json();
      const tc = j.choices?.[0]?.message?.tool_calls?.[0];
      if (!tc) { last = "KI-Antwort ohne Auswertung"; continue; }
      return { report: JSON.parse(tc.function.arguments) };
    } catch (e) { last = String(e); }
  }
  return { error: last };
}
// Kennzahlen für die KI - ohne Namen/Orte.
function aiStats(m, plan) {
  const r1 = (x) => x == null ? null : Math.round(x * 10) / 10;
  const od = plan.open_days || {};
  return {
    jahr: m.jahr, stichtag: m.stichtag, ziel: m.ziel, ist: m.ist, sollBisStichtag: r1(m.sollBis), abweichungZumSoll: r1(m.vsSoll),
    zielerreichungProzent: r1(m.quote * 100), sollAnteilProzent: r1(m.anteil * 100), hochrechnungJahresende: r1(m.hochrechnung),
    status: m.ampel, restZiel: r1(m.rest), verbleibendeGewichteteOeffnungstage: r1(m.restW), noetigProOeffnungstag: r1(m.proTag),
    vorjahrGleicherZeitraum: m.vjSame, veraenderungZumVjProzent: m.vjDelta == null ? null : r1(m.vjDelta * 100), vorjahrGesamt: m.vjTotal, vorvorjahrGesamt: m.vvjTotal,
    zielVsVorjahrProzent: m.zielVsVj == null ? null : r1(m.zielVsVj * 100),
    oeffnungstage: Object.fromEntries(["1", "2", "3", "4", "5", "6", "0"].map((k) => [ZW_DAY_NAMES[+k], od[k] || "closed"])),
    betriebsurlaubTage: m.urlaubTage, saisonGewichtung: m.saison,
    monate: m.months.map((x) => ({ monat: x.label, ziel: r1(x.ziel), ist: x.ist, vj: x.vj })),
    laufendeWoche: { kw: m.week.kw, ziel: r1(m.week.ziel), sollBisher: r1(m.week.sollBis), ist: m.week.ist },
    naechsterOeffnungstag: m.next ? { datum: m.next.d, ziel: r1(m.next.ziel), mitAufholen: r1(m.next.aufholen) } : null,
  };
}

// ---------- Daten ----------
function mergedMonthly(daily, bulk) {
  const out = {};
  for (const [d, v] of Object.entries(daily || {})) { const ym = d.slice(0, 7); out[ym] = (out[ym] || 0) + (+v || 0); }
  return { ...out, ...(bulk || {}) };
}
let STATE = null;
async function loadState(admin) {
  if (STATE) return STATE;
  const { data } = await admin.from("dashboard_kv").select("value").eq("key", "wg-state").maybeSingle();
  const s = data?.value ? JSON.parse(data.value) : {};
  let dailyFrom = null;
  for (const m of Object.values(s.dailyFH || {})) for (const k of Object.keys(m || {})) if (!dailyFrom || k < dailyFrom) dailyFrom = k;
  STATE = { latest: s.latest || {}, dailyFH: s.dailyFH || {}, dailyFrom };
  return STATE;
}
async function planContext(admin, plan) {
  const st = await loadState(admin);
  const { data: c } = await admin.from("fh_contacts").select("fh_nr,name,akq_name,miete_name,ort,akq_gl,email,ansprechpartner,ansprechpartner_email,prod_monthly").eq("fh_nr", plan.fh_nr).maybeSingle();
  const f = (st.latest.fh || {})[plan.fh_nr] || null;
  const name = (f && f.name) || c?.name || c?.akq_name || c?.miete_name || ("FH " + plan.fh_nr);
  const ort = (f && f.ort) || c?.ort || "";
  const betreuer = (f && f.emp) || c?.akq_gl || null;
  const data = {
    stichtag: st.latest.vortag || null, lj: f ? f.lj : null, vjSame: f ? f.vj : null,
    monthly: mergedMonthly(st.dailyFH[plan.fh_nr], c?.prod_monthly), daily: st.dailyFH[plan.fh_nr] || {}, dailyFrom: st.dailyFrom,
  };
  return { name, ort, betreuer, contact: c, model: zwModel(plan, data) };
}

// ---------- PDF ----------
const W = 841.89, H = 595.28, M = 34;
const C = {
  navy: rgb(6 / 255, 42 / 255, 63 / 255), blue: rgb(0, 159 / 255, 227 / 255), ink: rgb(16 / 255, 32 / 255, 44 / 255),
  muted: rgb(93 / 255, 114 / 255, 132 / 255), line: rgb(228 / 255, 237 / 255, 243 / 255), light: rgb(234 / 255, 246 / 255, 252 / 255),
  green: rgb(30 / 255, 158 / 255, 90 / 255), amber: rgb(232 / 255, 163 / 255, 23 / 255), red: rgb(214 / 255, 69 / 255, 69 / 255),
  grey: rgb(190 / 255, 201 / 255, 210 / 255), white: rgb(1, 1, 1), zebra: rgb(245 / 255, 249 / 255, 252 / 255),
};
const AMPEL = { gruen: [C.green, "Auf Kurs"], gelb: [C.amber, "Knapp dran"], rot: [C.red, "Aufholen angesagt"], neutral: [C.blue, "Startklar"] };
function safe(s) {
  return String(s ?? "").replace(/[→⇒➜]/g, "->").replace(/[≈~]/g, "ca. ").replace(/[≥]/g, ">=").replace(/[≤]/g, "<=").replace(/[×]/g, "x")
    .replace(/[^\x20-\x7E\xA0-\xFF–—‘’‚“”„•…€]/g, "");
}
function fN(n, d = 0) {
  if (n == null || !isFinite(n)) return "–";
  return Number(n).toLocaleString("de-AT", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fP(x, d = 1) { return x == null || !isFinite(x) ? "–" : fN(x * 100, d) + " %"; }
function fD(iso) { if (!iso) return "–"; const [y, m, d] = iso.split("-"); return `${d}.${m}.${y}`; }
async function buildPdf(ctx, plan, ai) {
  const m = ctx.model;
  const doc = await PDFDocument.create();
  const F = await doc.embedFont(StandardFonts.Helvetica), B = await doc.embedFont(StandardFonts.HelveticaBold);
  let p = doc.addPage([W, H]);
  const T = (t, x, y, o = {}) => {
    const f = o.bold ? B : F, s = o.size || 10, txt = safe(t);
    let xx = x; if (o.align === "right") xx = x - f.widthOfTextAtSize(txt, s); else if (o.align === "center") xx = x - f.widthOfTextAtSize(txt, s) / 2;
    p.drawText(txt, { x: xx, y, size: s, font: f, color: o.color || C.ink });
  };
  const R = (x, y, w, h, color, o = {}) => p.drawRectangle({ x, y, width: w, height: h, color, borderColor: o.border, borderWidth: o.border ? (o.bw || 0.8) : 0, opacity: o.op ?? 1 });
  const wrap = (txt, f, s, maxW) => {
    const words = safe(txt).split(/\s+/); const lines = []; let cur = "";
    for (const w of words) { const t = cur ? cur + " " + w : w; if (f.widthOfTextAtSize(t, s) > maxW && cur) { lines.push(cur); cur = w; } else cur = t; }
    if (cur) lines.push(cur); return lines;
  };
  const header = (sub) => {
    R(0, H - 64, W, 64, C.navy); R(0, H - 67, W, 3, C.blue);
    T("ZIELAUSWERTUNG " + m.jahr, M, H - 24, { bold: true, size: 9, color: C.blue });
    T(ctx.name, M, H - 46, { bold: true, size: 19, color: C.white });
    T(sub, W - M, H - 24, { size: 9, color: C.white, align: "right" });
    T("Stand " + fD(m.stichtag) + (ctx.betreuer ? "  ·  Betreuer: " + ctx.betreuer : ""), W - M, H - 44, { size: 10, color: C.white, align: "right" });
  };
  const footer = (n) => { T("Wertgarantie Performance Dashboard · Zielauswertung", M, 16, { size: 7.5, color: C.muted }); T("Seite " + n, W - M, 16, { size: 7.5, color: C.muted, align: "right" }); };
  header((ctx.ort ? ctx.ort + "  ·  " : "") + "FH " + plan.fh_nr);
  // Status-Banner
  const [ac, at] = AMPEL[m.ampel] || AMPEL.neutral;
  let y = H - 112;
  R(M, y, W - 2 * M, 34, ac);
  const headline = ai?.headline || at;
  T(headline, M + 14, y + 12, { bold: true, size: 15, color: C.white });
  const statusTxt = m.stichtag ? (m.vsSoll >= 0 ? `${fN(m.vsSoll, 1)} Verträge VOR dem Soll` : `${fN(-m.vsSoll, 1)} Verträge HINTER dem Soll`) : "Ziel für " + m.jahr;
  T(statusTxt, W - M - 14, y + 12, { bold: true, size: 12, color: C.white, align: "right" });
  // KPI-Kacheln
  y -= 66;
  const kpis = [
    ["Jahresziel", fN(m.ziel), "Verträge " + m.jahr],
    ["Ist " + m.jahr, fN(m.ist), "bis " + fD(m.stichtag)],
    ["Soll bis Stichtag", fN(m.sollBis, 1), fP(m.anteil) + " des Ziels"],
    ["Zielerreichung", fP(m.quote), "vom Jahresziel"],
    ["Hochrechnung", fN(m.hochrechnung), m.hochrechnung != null ? (m.hochrechnung >= m.ziel ? "Ziel wird erreicht" : "fehlen " + fN(m.ziel - m.hochrechnung)) : "noch zu früh"],
    ["Vorjahr gl. Zeitraum", fN(m.vjSame), m.vjDelta != null ? (m.vjDelta >= 0 ? "+" : "") + fP(m.vjDelta) + " zum VJ" : "VJ gesamt " + fN(m.vjTotal)],
  ];
  const kw = (W - 2 * M - 5 * 8) / 6;
  kpis.forEach((k, i) => {
    const x = M + i * (kw + 8);
    R(x, y, kw, 54, C.light); R(x, y + 51, kw, 3, i === 4 ? ac : C.blue);
    T(k[0].toUpperCase(), x + 9, y + 38, { bold: true, size: 7.5, color: C.muted });
    T(k[1], x + 9, y + 17, { bold: true, size: 18, color: C.navy });
    T(k[2], x + 9, y + 6, { size: 7.5, color: C.muted });
  });
  // Fortschrittsbalken
  y -= 30;
  const bw = W - 2 * M, mx = Math.max(m.ziel, m.ist, 1);
  R(M, y, bw, 12, C.line);
  R(M, y, Math.min(bw, bw * m.ist / mx), 12, ac);
  const sx = M + bw * Math.min(1, m.sollBis / mx);
  R(sx - 1, y - 4, 2, 20, C.navy);
  T("Soll bis Stichtag " + fN(m.sollBis, 1), sx, y - 13, { size: 7.5, color: C.navy, align: sx > W - M - 80 ? "right" : "center", bold: true });
  T("Ist " + fN(m.ist), M + 4, y + 2.5, { size: 7.5, color: C.white, bold: true });
  T("Ziel " + fN(m.ziel), M + bw * m.ziel / mx, y + 16, { size: 7.5, color: C.muted, align: "right", bold: true });
  // Monatsbalken (links) + Ziele-Karten (rechts)
  const chartTop = y - 30, chartH = 215, chartW = 520, cx0 = M + 26, cy0 = chartTop - chartH;
  T("Monatsverlauf – Ziel, Ist " + m.jahr + " und Vorjahr", M, chartTop + 4, { bold: true, size: 11, color: C.navy });
  const maxV = Math.max(1, ...m.months.map((x) => Math.max(x.ziel, x.ist || 0, x.vj || 0))) * 1.12;
  const gw = (chartW - 26) / 12, b3 = (gw - 10) / 3;
  for (let i = 0; i <= 4; i++) { const yy = cy0 + 18 + (chartH - 40) * i / 4; R(cx0, yy, chartW - 26, 0.5, C.line); T(fN(maxV * i / 4), cx0 - 4, yy - 3, { size: 6.5, color: C.muted, align: "right" }); }
  const sc = (v) => (chartH - 40) * v / maxV;
  m.months.forEach((x, i) => {
    const gx = cx0 + i * gw + 5, by = cy0 + 18;
    R(gx, by, b3, sc(x.ziel), C.grey);
    if (x.ist != null) R(gx + b3, by, b3, sc(x.ist), x.ist >= x.ziel ? C.green : C.blue);
    R(gx + 2 * b3, by, b3, sc(x.vj || 0), C.navy, { op: 0.35 });
    T(x.label, gx + gw / 2 - 5, by - 11, { size: 7.5, color: C.muted, align: "center" });
    if (x.ist != null) T(fN(x.ist), gx + b3 * 1.5, by + sc(x.ist) + 3, { size: 6.5, color: C.ink, align: "center", bold: true });
  });
  const lg = [[C.grey, "Ziel"], [C.blue, "Ist " + m.jahr], [C.green, "Ist >= Ziel"], [C.navy, "Vorjahr"]];
  lg.forEach(([c, t], i) => { R(cx0 + i * 82, cy0 - 12, 8, 8, c, { op: c === C.navy ? 0.35 : 1 }); T(t, cx0 + i * 82 + 11, cy0 - 11, { size: 7.5, color: C.muted }); });
  // Karten rechts
  const kx = M + chartW + 18, kwid = W - M - kx;
  const cards = [
    ["DIESER MONAT · " + m.month.monatName.toUpperCase(), `Ziel ${fN(m.month.ziel, 1)}  ·  Ist ${fN(m.month.ist)}`, m.month.ist != null ? (m.month.ist >= m.month.ziel ? "Monatsziel erreicht!" : `noch ${fN(m.month.ziel - (m.month.ist || 0), 1)} bis zum Monatsziel`) : ""],
    ["DIESE WOCHE · KW " + m.week.kw, `Ziel ${fN(m.week.ziel, 1)}  ·  Ist ${m.week.ist != null ? fN(m.week.ist) : "–"}`, `${fD(m.week.von)} – ${fD(m.week.bis)}`],
    ["NÄCHSTER ÖFFNUNGSTAG", m.next ? `${fD(m.next.d)}: Ziel ${fN(m.next.ziel, 1)}` : "–", m.next && m.next.aufholen != null ? `mit Aufholen: ${fN(m.next.aufholen, 1)} Verträge` : ""],
    ["BIS JAHRESENDE", `noch ${fN(m.rest, 1)} Verträge`, m.proTag != null ? `= ${fN(m.proTag, 2)} pro Öffnungstag (${fN(m.restW, 1)} Tage)` : ""],
  ];
  let ky = chartTop - 4;
  cards.forEach((c, i) => {
    const h = 46; ky -= h;
    R(kx, ky, kwid, h - 6, i === 3 ? C.navy : C.light);
    T(c[0], kx + 10, ky + h - 20, { bold: true, size: 7.5, color: i === 3 ? C.blue : C.muted });
    T(c[1], kx + 10, ky + h - 33, { bold: true, size: 11, color: i === 3 ? C.white : C.navy });
    T(c[2], kx + 10, ky + 3 + 0, { size: 7.5, color: i === 3 ? C.white : C.muted });
  });
  footer(1);
  // ---------- Seite 2 ----------
  p = doc.addPage([W, H]);
  header("Details & Monatstabelle");
  y = H - 96;
  T("Kumulierter Verlauf – Ziel vs. Ist vs. Vorjahr", M, y, { bold: true, size: 11, color: C.navy });
  const lx0 = M + 30, ly0 = y - 170, lw = 360, lh = 150;
  const lmax = Math.max(1, m.ziel, ...m.cum.map((x) => Math.max(x.ist || 0, x.vj || 0))) * 1.08;
  for (let i = 0; i <= 4; i++) { const yy = ly0 + lh * i / 4; R(lx0, yy, lw, 0.5, C.line); T(fN(lmax * i / 4), lx0 - 4, yy - 3, { size: 6.5, color: C.muted, align: "right" }); }
  const px = (i) => lx0 + lw * i / 11, py = (v) => ly0 + lh * v / lmax;
  const line = (pts, col, wd) => { for (let i = 1; i < pts.length; i++) p.drawLine({ start: pts[i - 1], end: pts[i], thickness: wd, color: col }); };
  line(m.cum.map((x, i) => ({ x: px(i), y: py(x.ziel) })), C.grey, 2);
  line(m.cum.map((x, i) => ({ x: px(i), y: py(x.vj) })), C.navy, 1);
  const ip = m.cum.map((x, i) => x.ist != null ? { x: px(i), y: py(x.ist) } : null).filter(Boolean);
  line(ip, C.blue, 2.5); ip.forEach((q) => p.drawCircle({ x: q.x, y: q.y, size: 2.5, color: C.blue }));
  m.cum.forEach((x, i) => T(x.label, px(i), ly0 - 11, { size: 6.5, color: C.muted, align: "center" }));
  [[C.grey, "Ziel kumuliert"], [C.blue, "Ist kumuliert"], [C.navy, "Vorjahr kumuliert"]].forEach(([c, t], i) => { R(lx0 + i * 105, ly0 - 26, 10, 3, c); T(t, lx0 + i * 105 + 13, ly0 - 28, { size: 7.5, color: C.muted }); });
  // Monatstabelle rechts
  const tx = M + 420, tw = W - M - tx;
  const cols = [["Monat", 0.16], ["Öffnungst.", 0.16], ["Ziel", 0.14], ["Ist", 0.12], ["Erreichung", 0.16], ["VJ", 0.12], ["zu VJ", 0.14]];
  let ty = y - 6;
  R(tx, ty - 14, tw, 16, C.navy);
  let cxp = tx; cols.forEach(([h, w]) => { T(h, cxp + (h === "Monat" ? 4 : w * tw - 4), ty - 9, { bold: true, size: 7.5, color: C.white, align: h === "Monat" ? undefined : "right" }); cxp += w * tw; });
  ty -= 14;
  const curYm = m.stichtag ? m.stichtag.slice(0, 7) : null;
  const rowsT = m.months.map((x) => { const lfd = curYm === m.jahr + "-" + String(x.m + 1).padStart(2, "0"); const basis = lfd ? x.sollBis : x.ziel; return [x.label + (lfd ? " (lfd.)" : ""), fN(x.offen, 1), fN(x.ziel, 1), x.ist != null ? fN(x.ist) : "–", x.ist != null && basis > 0 ? fP(x.ist / basis, 0) + (lfd ? "**" : "") : "–", fN(x.vj), x.ist != null && x.vj > 0 && !lfd ? ((x.ist - x.vj) >= 0 ? "+" : "") + fN(x.ist - x.vj) : "–"]; });
  rowsT.push(["Gesamt", fN(m.weightedDays, 1), fN(m.ziel), fN(m.ist), fP(m.quote, 0), fN(m.vjTotal), m.vjSame != null ? ((m.ist - m.vjSame) >= 0 ? "+" : "") + fN(m.ist - m.vjSame) + "*" : "–"]);
  rowsT.forEach((r, ri) => {
    ty -= 13.5; const last = ri === rowsT.length - 1;
    if (ri % 2 === 0 || last) R(tx, ty - 3.5, tw, 13.5, last ? C.light : C.zebra);
    let xx = tx; r.forEach((v, ci) => {
      const w = cols[ci][1] * tw;
      let col = C.ink;
      if (ci === 4 && v !== "–") col = parseFloat(v) >= 100 ? C.green : C.ink;
      T(v, ci === 0 ? xx + 4 : xx + w - 4, ty, { size: 8, bold: last || ci === 3, color: col, align: ci === 0 ? undefined : "right" });
      xx += w;
    });
  });
  wrap("* Vorjahr gleicher Zeitraum bis Stichtag. ** laufender Monat: Ist im Verhältnis zum Soll bis Stichtag. Monatsziele nach Öffnungstagen, Feiertagen, Betriebsurlaub" + (m.saison ? " und Saison (71 % bis 30.9., 29 % Q4)." : "."), F, 6.5, tw).forEach((l, i) => T(l, tx, ty - 16 - i * 8.5, { size: 6.5, color: C.muted }));
  // Einstellungen
  let sy = ly0 - 52;
  T("Grundlagen der Zielverteilung", M, sy, { bold: true, size: 11, color: C.navy }); sy -= 16;
  const od = plan.open_days || {};
  const odTxt = ["1", "2", "3", "4", "5", "6", "0"].map((k) => ZW_DAY_NAMES[+k] + " " + (od[k] === "full" ? "ganz" : od[k] === "half" ? "halb" : "zu")).join("  ·  ");
  const urlaubTxt = (plan.urlaub || []).filter((u) => u.von && u.bis).map((u) => `${u.label || "Betriebsurlaub"} ${fD(u.von)}–${fD(u.bis)}`).join("; ") || "kein Betriebsurlaub";
  [["Öffnungstage", odTxt], ["Betriebsurlaub", urlaubTxt], ["Gewichtung", m.saison ? "Wertgarantie-Saison: 71 % bis 30.09., 29 % im Q4, je nach Öffnungstagen" : "gleichmäßig auf alle Öffnungstage"],
   ["Öffnungstage gesamt", `${fN(m.openDays)} Tage (gewichtet ${fN(m.weightedDays, 1)}), ${fN(m.urlaubTage)} Urlaubstage, Feiertage AT berücksichtigt`]].forEach(([k, v]) => {
    T(k, M, sy, { bold: true, size: 8, color: C.muted });
    const ls = wrap(v, F, 8.5, 300); ls.forEach((l, i) => T(l, M + 105, sy - i * 11, { size: 8.5 })); sy -= 11 * ls.length + 4;
  });
  footer(2);
  // ---------- Seite 3: KI ----------
  if (ai && ai.kurzfazit) {
    p = doc.addPage([W, H]);
    header("KI-Analyse");
    let ay = H - 96;
    T(ai.headline || "KI-Analyse", M, ay, { bold: true, size: 15, color: C.navy }); ay -= 20;
    const para = (txt, size = 9.5, x = M, wmax = W - 2 * M, col = C.ink) => { for (const l of wrap(txt, F, size, wmax)) { T(l, x, ay, { size, color: col }); ay -= size + 3.5; } };
    para(ai.kurzfazit, 10.5); ay -= 6;
    const colW = (W - 2 * M - 20) / 2;
    const startY = ay; let leftY = ay, rightY = ay;
    (ai.abschnitte || []).forEach((a, i) => {
      const left = i % 2 === 0; ay = left ? leftY : rightY; const x = left ? M : M + colW + 20;
      T(a.titel, x, ay, { bold: true, size: 10, color: C.blue }); ay -= 13;
      for (const l of wrap(a.text, F, 8.8, colW)) { T(l, x, ay, { size: 8.8 }); ay -= 12; }
      ay -= 6; if (left) leftY = ay; else rightY = ay;
    });
    ay = Math.min(leftY, rightY) - 4;
    const lists = [["Stärken", ai.staerken, C.green], ["Risiken", ai.risiken, C.red], ["Maßnahmen", ai.massnahmen, C.navy]];
    const lw3 = (W - 2 * M - 24) / 3; const ly = ay; let minY = ay;
    lists.forEach(([t, arr, col], i) => {
      let yy = ly; const x = M + i * (lw3 + 12);
      R(x, yy - 2, lw3, 3, col); yy -= 14; T(t, x, yy, { bold: true, size: 10, color: col }); yy -= 13;
      for (const it of arr || []) { const ls = wrap(it, F, 8.5, lw3 - 10); T("•", x, yy, { size: 8.5, color: col, bold: true }); ls.forEach((l) => { T(l, x + 9, yy, { size: 8.5 }); yy -= 11; }); yy -= 3; }
      minY = Math.min(minY, yy);
    });
    if (ai.motivation) { const yy = Math.max(40, minY - 34); R(M, yy - 8, W - 2 * M, 26, C.light); T(ai.motivation, W / 2, yy + 1, { bold: true, size: 10, color: C.navy, align: "center" }); }
    T("KI-gestützte Analyse (Mistral) auf Basis der Kennzahlen – ohne Gewähr.", M, 28, { size: 6.5, color: C.muted });
    footer(3);
  }
  return await doc.save();
}

// ---------- Versand ----------
function viennaToday() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(new Date());
  const g = (t) => parts.find((x) => x.type === t)?.value || "";
  return { iso: `${g("year")}-${g("month")}-${g("day")}`, wd: { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[g("weekday")] };
}
function periodKey(interval, t) {
  const d = zwParse(t.iso);
  if (interval === "daily") return t.iso;
  if (interval === "weekly") { const w = zwIsoWeek(d); return `${w.year}-W${String(w.week).padStart(2, "0")}`; }
  if (interval === "monthly") return t.iso.slice(0, 7);
  return t.iso.slice(0, 4) + "-Q" + (Math.floor((+t.iso.slice(5, 7) - 1) / 3) + 1);
}
function isDue(interval, t) {
  if (interval === "daily") return t.wd >= 1 && t.wd <= 6;
  if (interval === "weekly") return t.wd === 1;
  if (interval === "monthly") return t.iso.slice(8) === "01";
  return t.iso.slice(8) === "01" && ["01", "04", "07", "10"].includes(t.iso.slice(5, 7));
}
function b64(bytes) { let s = ""; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s); }
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function mailHtml(ctx, ai, greeting, intro) {
  const m = ctx.model;
  const [, at] = AMPEL[m.ampel] || AMPEL.neutral;
  const col = { gruen: "#1E9E5A", gelb: "#E8A317", rot: "#D64545", neutral: "#009FE3" }[m.ampel] || "#009FE3";
  const tile = (l, v) => `<td style="padding:10px 12px;background:#EAF6FC;border-radius:8px"><div style="font-size:11px;color:#5D7284;font-weight:700;text-transform:uppercase">${l}</div><div style="font-size:20px;font-weight:800;color:#062A3F">${v}</div></td>`;
  return `<div style="font-family:'Segoe UI',Arial,sans-serif;color:#10202C;max-width:640px">
    <p>${esc(greeting)}</p><p>${esc(intro)}</p>
    <div style="background:${col};color:#fff;border-radius:10px;padding:12px 16px;font-weight:800;font-size:16px;margin:12px 0">${esc(ai?.headline || at)} · ${m.vsSoll >= 0 ? fN(m.vsSoll, 1) + " Verträge vor dem Soll" : fN(-m.vsSoll, 1) + " Verträge hinter dem Soll"}</div>
    <table style="border-collapse:separate;border-spacing:6px;width:100%"><tr>${tile("Ziel " + m.jahr, fN(m.ziel))}${tile("Ist", fN(m.ist))}${tile("Erreichung", fP(m.quote))}${tile("Hochrechnung", fN(m.hochrechnung))}</tr></table>
    <p style="margin-top:12px">Diesen Monat: Ziel <b>${fN(m.month.ziel, 1)}</b>, Ist <b>${fN(m.month.ist)}</b>. Bis Jahresende noch <b>${fN(m.rest, 1)}</b> Verträge – das sind <b>${fN(m.proTag, 2)}</b> pro Öffnungstag.</p>
    ${ai?.motivation ? `<p style="font-weight:700;color:#062A3F">${esc(ai.motivation)}</p>` : ""}
    <p>Die vollständige Auswertung mit Diagrammen finden Sie im angehängten PDF.</p>
    <p>Liebe Grüße<br>Ihr Wertgarantie-Team</p></div>`;
}
async function sendMail(url, secret, to, subject, html, pdfB64, filename) {
  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-cron-secret": secret },
      body: JSON.stringify({ type: "send", to, subject, html, attachmentBase64: pdfB64, attachmentFilename: filename, attachmentContentType: "application/pdf" }) });
    return r.ok;
  } catch { return false; }
}
function slug(s) { return String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "Zielauswertung"; }

async function runScheduled(admin, body, secret) {
  const { data: flag } = await admin.from("dashboard_kv").select("value").eq("key", "zielauswertung_enabled").maybeSingle();
  if (flag?.value !== "1" && !body.force) return { ok: true, skipped: "Zielauswertung deaktiviert" };
  let q = admin.from("fh_ziel_subscriptions").select("*, plan:fh_ziel_plans(*)").eq("active", true);
  if (body.subscriptionId) q = q.eq("id", body.subscriptionId);
  const { data: subs, error } = await q;
  if (error) return { error: error.message };
  const t = viennaToday();
  const mailer = Deno.env.get("SUPABASE_URL") + "/functions/v1/dashboard-mailer";
  const apiKey = Deno.env.get("MISTRAL_API_KEY") || "";
  const out = [];
  for (const sub of subs || []) {
    try {
      const plan = sub.plan; if (!plan) continue;
      const pk = periodKey(sub.interval, t);
      const { count } = await admin.from("fh_ziel_sends").select("id", { count: "exact", head: true }).eq("subscription_id", sub.id);
      if (!body.force && count && !isDue(sub.interval, t)) { out.push({ sub: sub.id, skipped: "nicht fällig" }); continue; }
      const { data: ex } = await admin.from("fh_ziel_sends").select("id").eq("subscription_id", sub.id).eq("period_key", pk).maybeSingle();
      if (ex && !body.force) { out.push({ sub: sub.id, skipped: "bereits versendet" }); continue; }
      const ctx = await planContext(admin, plan);
      let ai = plan.ai_report || null;
      if (sub.include_ai && apiKey) {
        const r = await runAi(apiKey, aiStats(ctx.model, plan));
        if (r.report) { ai = r.report; await admin.from("fh_ziel_plans").update({ ai_report: ai, ai_at: new Date().toISOString() }).eq("id", plan.id); }
      }
      if (!sub.include_ai) ai = null;
      const pdf = await buildPdf(ctx, plan, ai);
      const filename = `Zielauswertung_${slug(ctx.name)}_${ctx.model.stichtag || t.iso}.pdf`;
      const path = `ziel/${sub.id}/${pk}.pdf`;
      await admin.storage.from("auswertung-berichte").upload(path, pdf, { contentType: "application/pdf", upsert: true });
      const recipients = [];
      if (sub.send_to_employee) {
        const emp = sub.employee_name || ctx.betreuer;
        let email = null;
        if (emp) { const { data: pr } = await admin.from("profiles").select("email").ilike("name", emp).limit(1).maybeSingle(); email = pr?.email || null; }
        if (!email) email = sub.created_by_email || null;
        if (email) recipients.push({ to: email, internal: true, name: emp || sub.created_by_name || "" });
      }
      for (const e of sub.recipient_emails || []) if (e && !recipients.some((r) => r.to.toLowerCase() === e.toLowerCase())) recipients.push({ to: e, internal: false });
      const subject = `Zielauswertung ${ctx.model.jahr} – ${ctx.name} (Stand ${fD(ctx.model.stichtag)})`;
      const b = b64(pdf);
      let ok = true; const sentTo = [];
      if (!body.skipRealSend) {
        for (const r of recipients) {
          const html = r.internal ? mailHtml(ctx, ai, `Hallo ${r.name || ""},`, `hier die aktuelle Zielauswertung für ${ctx.name}${ctx.ort ? " (" + ctx.ort + ")" : ""}.`)
            : mailHtml(ctx, ai, `Liebes Team von ${ctx.name},`, `anbei erhalten Sie Ihre aktuelle Wertgarantie-Zielauswertung ${ctx.model.jahr}.`);
          const s = await sendMail(mailer, secret, r.to, subject, html, b, filename);
          ok = ok && s; if (s) sentTo.push(r.to);
        }
      }
      await admin.from("fh_ziel_sends").upsert({ subscription_id: sub.id, period_key: pk, storage_path: path, recipients: sentTo, ok, sent_at: new Date().toISOString() }, { onConflict: "subscription_id,period_key" });
      out.push({ sub: sub.id, fh: plan.fh_nr, pk, recipients: recipients.map((r) => r.to), ok, skipRealSend: !!body.skipRealSend });
    } catch (e) { out.push({ sub: sub.id, error: String(e) }); }
  }
  return { ok: true, subscriptions: (subs || []).length, results: out };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  let body = {};
  try { body = await req.json(); } catch { /* leer */ }
  const admin = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"));
  const secret = req.headers.get("x-cron-secret") || "";
  if (body.action === "run") {
    if (!secret || secret !== Deno.env.get("CRON_SECRET")) return json({ error: "Nicht autorisiert" }, 401);
    return json(await runScheduled(admin, body, secret));
  }
  // Nutzer-Aktionen
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: { user } = {} } = token ? await admin.auth.getUser(token) : { data: {} };
  if (!user) return json({ error: "Ungültige Session" }, 401);
  const [{ data: prof }, { data: kv }] = await Promise.all([
    admin.from("profiles").select("role").eq("id", user.id).maybeSingle(),
    admin.from("dashboard_kv").select("value").eq("key", "zielauswertung_enabled").maybeSingle(),
  ]);
  if (prof?.role !== "admin" && kv?.value !== "1") return json({ error: "Zielauswertung ist nicht aktiviert." }, 403);
  if (body.action === "ai") {
    const apiKey = Deno.env.get("MISTRAL_API_KEY") || "";
    if (!apiKey) return json({ error: "MISTRAL_API_KEY fehlt" }, 503);
    const stats = body.stats; if (!stats || JSON.stringify(stats).length > 40000) return json({ error: "stats fehlt/zu groß" }, 400);
    const r = await runAi(apiKey, stats);
    return r.error ? json({ error: r.error }, 502) : json({ report: r.report });
  }
  if (body.action === "serverPdf" && body.planId) {
    // Vorschau: genau das PDF, das der automatische Versand verschickt
    const { data: plan } = await admin.from("fh_ziel_plans").select("*").eq("id", body.planId).maybeSingle();
    if (!plan) return json({ error: "Plan nicht gefunden" }, 404);
    const ctx = await planContext(admin, plan);
    const pdf = await buildPdf(ctx, plan, body.withAi === false ? null : plan.ai_report);
    return json({ pdfBase64: b64(pdf), filename: `Zielauswertung_${slug(ctx.name)}_${ctx.model.stichtag || ""}.pdf` });
  }
  return json({ error: "Unbekannte Aktion" }, 400);
});
