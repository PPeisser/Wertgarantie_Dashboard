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
// Ampel (Nutzervorgabe 16.12.2026): Ist im Verhältnis zum Soll -
// unter 99 % rot, 99-101 % gelb, über 101 % grün.
function zwAmpel(ist, soll) {
  if (ist == null) return "neutral";
  if (!(soll > 0)) return ist > 0 ? "gruen" : "neutral";
  const r = ist / soll;
  return r < 0.99 ? "rot" : r <= 1.01 ? "gelb" : "gruen";
}
const ZW_FOKUS_LBL = { tag: "Tag", woche: "Woche", monat: "Monat", quartal: "Quartal", jahr: "Jahr" };
const ZW_INTERVAL_FOKUS = { daily: "tag", weekly: "woche", monthly: "monat", quarterly: "quartal" };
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
  const ampel = !cut ? "neutral" : zwAmpel(ist, sollBis);
  // Zeiträume rund um den Stichtag (Tag/Woche/Monat/Quartal/Jahr)
  const sumT = (a, b) => days.filter((x) => x.d >= a && x.d <= b).reduce((s, x) => s + x.t, 0);
  const sumW = (a, b) => days.filter((x) => x.d >= a && x.d <= b).reduce((s, x) => s + x.w, 0);
  const hasDaily = (a) => !!(data.dailyFrom && a >= data.dailyFrom);
  const dayOf = (ds) => days.find((x) => x.d === ds) || { d: ds, w: 0, t: 0, why: "" };
  const after = cut ? zwIso(zwAdd(zwParse(cut), 1)) : yStart;
  const mkP = (kind, label, a, b, ist, vj, items) => {
    const ziel = sumT(a, b);
    const started = !!(cut && a <= cut);
    const sb = started ? sumT(a, cut < b ? cut : b) : 0;
    const restW = sumW(after > a ? after : a, b);
    const isv = started ? ist : null;
    const rest = Math.max(0, ziel - (isv || 0));
    return { kind, label, von: a, bis: b, ziel, sollBis: sb, ist: isv, rest, restW, proTag: restW > 0 ? rest / restW : null,
      quote: ziel > 0 && isv != null ? isv / ziel : null, quoteSoll: sb > 0 && isv != null ? isv / sb : null,
      ampel: started ? zwAmpel(isv, sb) : "neutral", vj: vj ?? null, items: items || [], complete: !!(cut && cut >= b) };
  };
  const periods = {};
  if (cut) {
    const dI = (ds) => { const x = dayOf(ds); const iv = ds <= cut ? (hasDaily(ds) ? (+daily[ds] || 0) : null) : null;
      return { label: ZW_DAY_NAMES[zwParse(ds).getUTCDay()] + " " + ds.slice(8, 10) + "." + ds.slice(5, 7) + ".", d: ds, w: x.w, why: x.why, ziel: x.t, sollBis: ds <= cut ? x.t : 0, ist: iv, ampel: ds <= cut && x.w > 0 && iv != null ? zwAmpel(iv, x.t) : "neutral" }; };
    // Tag: Stichtag, dazu die letzten 7 Tage
    const last7 = []; for (let i = 6; i >= 0; i--) last7.push(dI(zwIso(zwAdd(zwParse(cut), -i))));
    periods.tag = mkP("tag", "Tag " + cut.slice(8, 10) + "." + cut.slice(5, 7) + "." + cut.slice(0, 4), cut, cut, hasDaily(cut) ? (+daily[cut] || 0) : null, null, last7);
    // Woche
    const wa = zwIso(mon), wb = zwIso(zwAdd(mon, 6));
    const wItems = []; for (let i = 0; i < 7; i++) wItems.push(dI(zwIso(zwAdd(mon, i))));
    periods.woche = mkP("woche", "KW " + wk.week + " (" + wa.slice(8, 10) + "." + wa.slice(5, 7) + ".–" + wb.slice(8, 10) + "." + wb.slice(5, 7) + ".)", wa, wb, hasDaily(wa) ? sumDaily(wa, cut) : null, null, wItems);
    // Monat (Wochen-Anteile)
    const ma = cut.slice(0, 7) + "-01", mb = zwIso(new Date(Date.UTC(y, curM + 1, 0)));
    const mItems = [];
    let w0 = zwMonday(zwParse(ma));
    while (zwIso(w0) <= mb) {
      const a = zwIso(w0) < ma ? ma : zwIso(w0), b0 = zwIso(zwAdd(w0, 6)), b = b0 > mb ? mb : b0;
      const sbw = a <= cut ? sumT(a, cut < b ? cut : b) : 0;
      const iv = a <= cut && hasDaily(a) ? sumDaily(a, cut < b ? cut : b) : null;
      mItems.push({ label: "KW " + zwIsoWeek(w0).week, d: a, bis: b, ziel: sumT(a, b), sollBis: sbw, ist: iv, ampel: a <= cut && iv != null ? zwAmpel(iv, sbw) : "neutral" });
      w0 = zwAdd(w0, 7);
    }
    periods.monat = mkP("monat", ZW_MONTHS[curM] + " " + y, ma, mb, months[curM].ist, months[curM].vj, mItems);
    // Quartal (Monate)
    const q = Math.floor(curM / 3), qa = y + "-" + String(q * 3 + 1).padStart(2, "0") + "-01", qb = zwIso(new Date(Date.UTC(y, q * 3 + 3, 0)));
    const qItems = months.slice(q * 3, q * 3 + 3).map((x) => ({ label: x.label, d: null, ziel: x.ziel, sollBis: x.sollBis, ist: x.ist, ampel: x.ist != null ? zwAmpel(x.ist, x.sollBis) : "neutral" }));
    periods.quartal = mkP("quartal", "Q" + (q + 1) + " " + y, qa, qb, qItems.reduce((s, x) => s + (x.ist || 0), 0), months.slice(q * 3, q * 3 + 3).reduce((s, x) => s + (x.vj || 0), 0), qItems);
  }
  periods.jahr = mkP("jahr", "Jahr " + y, yStart, yEnd, ist, vjTotal, months.map((x) => ({ label: x.label, d: null, ziel: x.ziel, sollBis: x.sollBis, ist: x.ist, ampel: x.ist != null ? zwAmpel(x.ist, x.sollBis) : "neutral" })));
  const vjSame = data.vjSame != null ? +data.vjSame : null;
  return {
    jahr: y, ziel: Z, stichtag: cut, ist, sollBis, anteil, hochrechnung, vsSoll, quote, ampel, rest, restW, proTag,
    openDays, weightedDays: tg.W, saison: tg.saison, vjSame, vjTotal, vvjTotal,
    vjDelta: vjSame != null && vjSame > 0 ? (ist - vjSame) / vjSame : null,
    zielVsVj: vjTotal > 0 ? (Z - vjTotal) / vjTotal : null,
    months, cum, weeks, week, next, days, periods,
    month: { ...months[curM], monatName: ZW_MONTHS[curM] },
    urlaubTage: days.filter((x) => x.why === "urlaub").length,
    feiertage: days.filter((x) => x.why === "feiertag" && (plan.open_days || {})[String(zwParse(x.d).getUTCDay())] !== "closed").length,
  };
}
// AKP-Tabelle (Nutzervorgabe 17.12.2026): Verträge je AKP für die gewählten
// Zeiträume (tag/woche/monat/jahr) plus Vorjahr und Anteil. "versand" =
// gleich wie der Versandzeitraum bzw. der gewählte Fokus (Nutzervorgabe 17.12.2026).
// akps: [{nr, name, fh, daily:{iso:n}, monthly:{ym:n}, lj, vj}]
const ZW_AKP_KINDS = ["tag", "woche", "monat", "jahr"];
const ZW_AKP_ALL = ["tag", "woche", "monat", "quartal", "jahr"];
function zwAkpKinds(sel, fokus) {
  const s = new Set((sel || []).filter((k) => k !== "versand"));
  if ((sel || []).includes("versand")) s.add(ZW_AKP_ALL.includes(fokus) ? fokus : "jahr");
  return ZW_AKP_ALL.filter((k) => s.has(k));
}
function zwAkpTable(m, akps, kinds, dailyFrom, fokus) {
  kinds = zwAkpKinds(kinds, fokus);
  if (!kinds.length || !m.stichtag) return null;
  const cut = m.stichtag, y = m.jahr, P = m.periods || {};
  const dailyOk = !!(dailyFrom && cut >= dailyFrom);
  const sumD = (d, a, b) => { let s = 0; for (const [k, v] of Object.entries(d || {})) if (k >= a && k <= b) s += +v || 0; return s; };
  const ym = cut.slice(0, 7), ymVj = (y - 1) + cut.slice(4, 7);
  const rows = (akps || []).map((a) => {
    const mo = a.monthly || {}, vals = {};
    for (const k of kinds) {
      if (k === "tag") vals.tag = dailyOk ? (+(a.daily || {})[cut] || 0) : null;
      else if (k === "woche") vals.woche = dailyOk && P.woche && P.woche.von >= dailyFrom ? sumD(a.daily, P.woche.von, cut) : null;
      else if (k === "monat") vals.monat = +mo[ym] || 0;
      else if (k === "quartal") { const q0 = Math.floor((+cut.slice(5, 7) - 1) / 3) * 3; let s = 0; for (let i = q0; i < q0 + 3; i++) { const k2 = y + "-" + String(i + 1).padStart(2, "0"); if (k2 <= ym) s += +mo[k2] || 0; } vals.quartal = s; }
      else vals.jahr = a.lj != null ? +a.lj : Object.entries(mo).reduce((s, [k2, v]) => (k2.slice(0, 4) === String(y) && k2 <= ym ? s + (+v || 0) : s), 0);
    }
    let vjJahr = a.vj != null ? +a.vj : null;
    if (vjJahr == null) vjJahr = Object.entries(mo).reduce((s, [k2, v]) => (k2.slice(0, 4) === String(y - 1) && k2 <= ymVj ? s + (+v || 0) : s), 0);
    return { nr: a.nr, name: a.name || a.nr, fh: a.fh || null, vals, vjMonat: +mo[ymVj] || 0, vjJahr };
  }).filter((r) => kinds.some((k) => r.vals[k]) || r.vjJahr || r.vjMonat);
  const sortK = kinds.includes("jahr") ? "jahr" : kinds[kinds.length - 1];
  rows.sort((a, b) => (b.vals[sortK] || 0) - (a.vals[sortK] || 0) || String(a.name).localeCompare(String(b.name)));
  const tot = {};
  kinds.forEach((k) => { tot[k] = rows.reduce((s, r) => s + (r.vals[k] || 0), 0); });
  tot.vjMonat = rows.reduce((s, r) => s + r.vjMonat, 0);
  tot.vjJahr = rows.reduce((s, r) => s + (r.vjJahr || 0), 0);
  rows.forEach((r) => { r.anteil = tot[sortK] > 0 ? (r.vals[sortK] || 0) / tot[sortK] : null; });
  const lbl = { tag: P.tag ? P.tag.label : "Tag", woche: P.woche ? P.woche.label : "Woche", monat: P.monat ? P.monat.label : "Monat", quartal: P.quartal ? P.quartal.label : "Quartal", jahr: "Jahr " + y };
  return { kinds, sortK, rows, tot, lbl, dailyOk };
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
        description: "Genau diese Abschnitte: Fokus-Zeitraum (laut 'fokus' - Tag/Woche/Monat/Quartal/Jahr), Zielerreichung Jahr & Tempo, Monatsverlauf & Vorjahr, Nächste Schritte.",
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
- "fokus" ist der Berichtszeitraum (Tagesbericht, Wochenbericht, Monatsbericht, Quartalsbericht oder Jahr): Überschrift, Kurzfazit und Maßnahmen beziehen sich ZUERST auf diesen Zeitraum (Ziel, Soll bis Stichtag, Ist, offen, nötig pro Öffnungstag, Aufschlüsselung), danach ordne das Jahr ein.
- Status: rot = unter 99 % des Solls, gelb = 99-101 % (im Plan), grün = über 101 %.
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
function aiStats(m, plan, fokus) {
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
    fokus: zwFokusStats(m, fokus),
  };
}
function zwFokusStats(m, fokus) {
  const r1 = (x) => x == null ? null : Math.round(x * 10) / 10;
  const p = m.periods && m.periods[fokus || "jahr"];
  if (!p) return null;
  return { bericht: ZW_BERICHT[p.kind], zeitraum: p.label, von: p.von, bis: p.bis, ziel: r1(p.ziel), sollBisStichtag: r1(p.sollBis), ist: p.ist,
    erreichungZumSollProzent: p.quoteSoll == null ? null : r1(p.quoteSoll * 100), status: p.ampel, offen: r1(p.rest), noetigProOeffnungstag: r1(p.proTag), abgeschlossen: p.complete,
    vorjahr: p.vj, aufschluesselung: p.items.map((i) => ({ zeitraum: i.label, ziel: r1(i.ziel), soll: r1(i.sollBis), ist: i.ist, status: i.ampel })) };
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
  STATE = { latest: s.latest || {}, dailyFH: s.dailyFH || {}, dailyAKP: s.dailyAKP || {}, dailyFrom };
  return STATE;
}
// Händler eines Plans: einzelner FH oder alle Händler einer Filialgruppe /
// Weiteren Zuordnung (Nutzervorgabe 17.12.2026) - Zahlen werden summiert.
const ZW_SCOPE_LBL = { fh: "Fachhändler", filialgruppe: "Filialgruppe", zuordnung: "Weitere Zuordnung" };
async function planContext(admin, plan, fokus) {
  const st = await loadState(admin);
  const scope = plan.scope || "fh";
  let rows = [];
  if (scope === "fh") {
    const { data } = await admin.from("fh_contacts").select("fh_nr,name,akq_name,miete_name,ort,akq_gl,email,ansprechpartner,ansprechpartner_email,prod_monthly,miete_monthly").eq("fh_nr", plan.fh_nr || plan.scope_key);
    rows = data && data.length ? data : [{ fh_nr: plan.fh_nr || plan.scope_key }];
  } else {
    const col = scope === "filialgruppe" ? "filialbetriebe" : "weitere_zuordnung";
    const { data } = await admin.from("fh_contacts").select("fh_nr,name,akq_name,miete_name,ort,akq_gl,email,ansprechpartner,ansprechpartner_email,prod_monthly,miete_monthly").eq(col, plan.scope_key).is("gesperrt_am", null);
    rows = data || [];
  }
  const fhs = rows.map((c) => (st.latest.fh || {})[c.fh_nr] || null);
  const monthly = {}, daily = {};
  rows.forEach((c) => {
    for (const [k, v] of Object.entries(mergedMonthly(st.dailyFH[c.fh_nr], c.prod_monthly))) monthly[k] = (monthly[k] || 0) + (+v || 0);
    for (const [k, v] of Object.entries(st.dailyFH[c.fh_nr] || {})) daily[k] = (daily[k] || 0) + (+v || 0);
  });
  const allIn = fhs.length > 0 && fhs.every(Boolean);
  const data = {
    stichtag: st.latest.vortag || null,
    lj: allIn ? fhs.reduce((s, f) => s + (+f.lj || 0), 0) : null,
    vjSame: allIn ? fhs.reduce((s, f) => s + (+f.vj || 0), 0) : null,
    monthly, daily, dailyFrom: st.dailyFrom,
  };
  let name, ort, betreuer, idLabel;
  if (scope === "fh") {
    const c = rows[0] || {}, f = fhs[0];
    name = (f && f.name) || c.name || c.akq_name || c.miete_name || ("FH " + c.fh_nr);
    ort = (f && f.ort) || c.ort || "";
    betreuer = (f && f.emp) || c.akq_gl || null;
    idLabel = (ort ? ort + "  ·  " : "") + "FH " + c.fh_nr;
  } else {
    name = ZW_SCOPE_LBL[scope] + ": " + plan.scope_key;
    ort = rows.length + " Händler";
    const cnt = {}; rows.forEach((c, i) => { const e = (fhs[i] && fhs[i].emp) || c.akq_gl; if (e) cnt[e] = (cnt[e] || 0) + 1; });
    betreuer = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    idLabel = ZW_SCOPE_LBL[scope] + "  ·  " + rows.length + " Händler";
  }
  const model = zwModel(plan, data);
  // AKP der Händler (Nutzervorgabe 17.12.2026)
  let akp = null;
  const kinds = Array.isArray(plan.akp_periods) ? plan.akp_periods : ["monat", "jahr"];
  if (kinds.length && rows.length) {
    const nrs = rows.map((c) => c.fh_nr);
    const nameOf = {}; rows.forEach((c, i) => { nameOf[c.fh_nr] = (fhs[i] && fhs[i].name) || c.name || c.akq_name || c.fh_nr; });
    const akpRows = [];
    for (let i = 0; i < nrs.length; i += 200) {
      const { data: ar } = await admin.from("akp_contacts").select("nr,vorname,nachname,firma,fh_nr,prod_monthly,gesperrt_am").in("fh_nr", nrs.slice(i, i + 200)).is("gesperrt_am", null);
      akpRows.push(...(ar || []));
    }
    const latestAkp = {}; for (const a of st.latest.akp || []) if (a && a.nr && nrs.includes(a.fhNr)) latestAkp[a.nr] = a;
    const byNr = {};
    for (const a of akpRows) byNr[a.nr] = { nr: a.nr, name: [a.vorname, a.nachname].filter(Boolean).join(" ") || a.firma || a.nr, fhNr: a.fh_nr, monthly: a.prod_monthly || {} };
    for (const [nr, a] of Object.entries(latestAkp)) if (!byNr[nr]) byNr[nr] = { nr, name: a.name || nr, fhNr: a.fhNr, monthly: {} };
    const akps = Object.values(byNr).map((a) => {
      const la = latestAkp[a.nr];
      return { nr: a.nr, name: a.name, fh: scope === "fh" ? null : nameOf[a.fhNr] || a.fhNr, daily: st.dailyAKP[a.nr] || {}, monthly: mergedMonthly(st.dailyAKP[a.nr], a.monthly), lj: la && la.lj != null ? la.lj : null, vj: la && la.vj != null ? la.vj : null };
    });
    akp = zwAkpTable(model, akps, kinds, st.dailyFrom, fokus);
  }
  // Club.Weiss-Ziel (Nutzervorgabe 17.12.2026): Miete-Produktion, nur Monatswerte
  let cw = null;
  if (plan.cw_enabled && +plan.cw_ziel > 0) {
    const cm = {};
    rows.forEach((c) => { for (const [k, v] of Object.entries(c.miete_monthly || {})) cm[k] = (cm[k] || 0) + (+v || 0); });
    const stt = data.stichtag, y = +plan.jahr;
    let vjS = null;
    if (stt && stt.slice(0, 4) >= String(y)) { const lim = (y - 1) + "-" + (stt.slice(0, 4) === String(y) ? stt.slice(5, 7) : "12"); vjS = 0; for (const [k, v] of Object.entries(cm)) if (k.slice(0, 4) === String(y - 1) && k <= lim) vjS += +v || 0; }
    cw = { model: zwModel({ ...plan, ziel: +plan.cw_ziel }, { stichtag: stt, lj: null, vjSame: vjS, monthly: cm, daily: {}, dailyFrom: null }) };
  }
  // Manuelle Zielverteilung auf die Filialen (Nutzervorgabe 18.12.2026)
  let filialen = null;
  if (scope !== "fh" && plan.member_targets_enabled && plan.member_targets) {
    const mt = plan.member_targets;
    filialen = rows.map((c, i) => {
      const tz = +mt[c.fh_nr] || 0, f = fhs[i];
      const nm = (f && f.name) || c.name || c.akq_name || c.miete_name || c.fh_nr, ot = (f && f.ort) || c.ort || "";
      const md = tz > 0 ? zwModel({ ...plan, ziel: tz }, { stichtag: data.stichtag, lj: f ? +f.lj || 0 : null, vjSame: f ? +f.vj || 0 : null, monthly: mergedMonthly(st.dailyFH[c.fh_nr], c.prod_monthly), daily: st.dailyFH[c.fh_nr] || {}, dailyFrom: st.dailyFrom }) : null;
      return { nr: c.fh_nr, name: nm, ort: ot, ziel: tz, model: md };
    }).sort((a, b) => (b.ziel - a.ziel) || String(a.name).localeCompare(String(b.name)));
    if (!filialen.some((x) => x.ziel > 0)) filialen = null;
  }
  return { name, ort, betreuer, idLabel, contact: rows[0] || null, members: rows.length, model, akp, cw, filialen };
}

// ---------- PDF ----------
const W = 841.89, H = 595.28, M = 34;
const C = {
  navy: rgb(6 / 255, 42 / 255, 63 / 255), blue: rgb(0, 159 / 255, 227 / 255), ink: rgb(16 / 255, 32 / 255, 44 / 255),
  muted: rgb(93 / 255, 114 / 255, 132 / 255), line: rgb(228 / 255, 237 / 255, 243 / 255), light: rgb(234 / 255, 246 / 255, 252 / 255),
  green: rgb(30 / 255, 158 / 255, 90 / 255), amber: rgb(232 / 255, 163 / 255, 23 / 255), red: rgb(214 / 255, 69 / 255, 69 / 255),
  grey: rgb(190 / 255, 201 / 255, 210 / 255), white: rgb(1, 1, 1), zebra: rgb(245 / 255, 249 / 255, 252 / 255),
};
const AMPEL = { gruen: [C.green, "Vor dem Plan"], gelb: [C.amber, "Im Plan"], rot: [C.red, "Hinter dem Plan"], neutral: [C.blue, "Startklar"] };
const AMPEL_KURZ = { gruen: "vor Plan", gelb: "im Plan", rot: "hinter Plan", neutral: "–" };
const ZW_BERICHT = { tag: "Tagesbericht", woche: "Wochenbericht", monat: "Monatsbericht", quartal: "Quartalsbericht", jahr: "Jahresbericht" };
const ampC = (a) => (AMPEL[a] || AMPEL.neutral)[0];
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
// PDF im Look der Dashboard-Auswertung (Nutzervorgabe 16.12.2026): farbiger
// Status-Kopf mit Fortschrittsring, abgerundete Kennzahl-Kacheln, Etappen-
// Karten, Diagramme in Rahmen. Seite 1 = Fokus-Zeitraum (je Versand-
// Rhythmus), dann Jahresübersicht, Details, KI.
async function buildPdf(ctx, plan, ai, fokus) {
  const m = ctx.model;
  const doc = await PDFDocument.create();
  const F = await doc.embedFont(StandardFonts.Helvetica), B = await doc.embedFont(StandardFonts.HelveticaBold);
  let p = null, pageNo = ctx.pageOffset || 0;
  const isCw = ctx.art === "cw";
  const T = (t, x, y, o = {}) => {
    const f = o.bold ? B : F, s = o.size || 10, txt = safe(t);
    let xx = x; if (o.align === "right") xx = x - f.widthOfTextAtSize(txt, s); else if (o.align === "center") xx = x - f.widthOfTextAtSize(txt, s) / 2;
    p.drawText(txt, { x: xx, y, size: s, font: f, color: o.color || C.ink, opacity: o.op ?? 1 });
  };
  const tw = (t, s, bold) => (bold ? B : F).widthOfTextAtSize(safe(t), s);
  const R = (x, y, w, h, color, o = {}) => p.drawRectangle({ x, y, width: w, height: h, color, opacity: o.op ?? 1 });
  // abgerundetes Rechteck (x,y = links unten)
  const RR = (x, y, w, h, r, color, o = {}) => {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    const path = `M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`;
    p.drawSvgPath(path, { x, y: y + h, color, opacity: o.op ?? 1, borderColor: o.border, borderWidth: o.border ? (o.bw || 0.8) : undefined, borderOpacity: o.border ? 1 : undefined });
  };
  const mix = (a, b, t) => rgb(a.red + (b.red - a.red) * t, a.green + (b.green - a.green) * t, a.blue + (b.blue - a.blue) * t);
  // Verlauf von links (dunkel) nach rechts (hell) mit runden Ecken
  const GRAD = { gruen: [rgb(19 / 255, 128 / 255, 74 / 255), C.green], gelb: [rgb(201 / 255, 138 / 255, 12 / 255), C.amber], rot: [rgb(184 / 255, 52 / 255, 52 / 255), C.red], neutral: [C.navy, C.blue] };
  const gradBox = (x, y, w, h, r, amp) => {
    const [a, b] = GRAD[amp] || GRAD.neutral;
    RR(x, y, w, h, r, a); RR(x + w / 2, y, w / 2, h, r, b);
    const n = 60, sw = (w - 2 * r) / n;
    for (let i = 0; i < n; i++) R(x + r + i * sw, y, sw + 0.6, h, mix(a, b, i / (n - 1)));
  };
  const wrap = (txt, f, s, maxW) => {
    const words = safe(txt).split(/\s+/); const lines = []; let cur = "";
    for (const w of words) { const t = cur ? cur + " " + w : w; if (f.widthOfTextAtSize(t, s) > maxW && cur) { lines.push(cur); cur = w; } else cur = t; }
    if (cur) lines.push(cur); return lines;
  };
  // Fortschrittsring (Mittelpunkt cx,cy; q = Anteil, s = Soll-Anteil)
  const ring = (cx, cy, r, q, s, big) => {
    const sw = big ? 9 : 6;
    p.drawCircle({ x: cx, y: cy, size: r, borderColor: C.white, borderWidth: sw, borderOpacity: 0.28, opacity: 0 });
    const v = Math.max(0, Math.min(0.9999, q || 0));
    if (v > 0.001) {
      const a1 = -Math.PI / 2, a2 = a1 + v * 2 * Math.PI;
      const x1 = r * Math.cos(a1), y1 = r * Math.sin(a1), x2 = r * Math.cos(a2), y2 = r * Math.sin(a2);
      p.drawSvgPath(`M ${x1} ${y1} A ${r} ${r} 0 ${v > 0.5 ? 1 : 0} 1 ${x2} ${y2}`, { x: cx, y: cy, borderColor: C.white, borderWidth: sw, borderLineCap: 1, opacity: 0 });
    }
    if (s > 0) { const a = -Math.PI / 2 + Math.min(1, s) * 2 * Math.PI; p.drawCircle({ x: cx + r * Math.cos(a), y: cy - r * Math.sin(a), size: big ? 4.5 : 3.2, color: C.navy, borderColor: C.white, borderWidth: 1.2 }); }
    const pct = fN((q || 0) * 100, 0) + "%";
    T(pct, cx, cy + (big ? 1 : -4), { bold: true, size: big ? (pct.length > 4 ? 15 : 17) : 12, color: C.white, align: "center" });
    if (big) T("vom Ziel", cx, cy - 12, { size: 7.5, color: C.white, align: "center", op: 0.9 });
  };
  const topBar = (sub) => {
    // dunkelblauer Kopf wie im bisherigen PDF
    p = doc.addPage([W, H]);
    R(0, H - 64, W, 64, C.navy); R(0, H - 67, W, 3, C.blue);
    T((isCw ? "CLUB.WEISS-ZIEL " : "ZIELAUSWERTUNG ") + m.jahr + "  ·  " + sub.toUpperCase(), M, H - 24, { bold: true, size: 8.5, color: C.blue });
    T(ctx.name, M, H - 46, { bold: true, size: 19, color: C.white });
    T(ctx.idLabel || ("FH " + plan.fh_nr), W - M, H - 24, { size: 9, color: C.white, align: "right" });
    T("Stand " + fD(m.stichtag) + (ctx.betreuer ? "  ·  Betreuer: " + ctx.betreuer : ""), W - M, H - 44, { size: 10, color: C.white, align: "right" });
  };
  const footer = () => { pageNo++; T(isCw ? "Club.Weiss-Ziel · Ist = Miete-Produktion laut Club.Weiss-Report (nur Monatswerte) · Öffnungstage, Betriebsurlaub und Gewichtung wie beim Wertgarantie-Ziel" : "Wertgarantie Performance Dashboard · Zielauswertung", M, 14, { size: 7, color: C.muted }); T("Seite " + pageNo, W - M, 14, { size: 7, color: C.muted, align: "right" }); };
  // Kopf-Karte im Dashboard-Look
  const hero = (y, amp, q, s, kicker, title, sub, rightLbl, rightVal, rightSub) => {
    const h = 86;
    gradBox(M, y, W - 2 * M, h, 12, amp);
    ring(M + 50, y + h / 2, 30, q, s, true);
    T(kicker.toUpperCase(), M + 98, y + 60, { bold: true, size: 8, color: C.white, op: 0.9 });
    T(title, M + 98, y + 40, { bold: true, size: 17, color: C.white });
    T(sub, M + 98, y + 21, { size: 9.5, color: C.white, op: 0.95 });
    T(rightLbl.toUpperCase(), W - M - 16, y + 60, { bold: true, size: 7.5, color: C.white, align: "right", op: 0.9 });
    T(rightVal, W - M - 16, y + 30, { bold: true, size: 28, color: C.white, align: "right" });
    T(rightSub, W - M - 16, y + 15, { size: 8, color: C.white, align: "right", op: 0.9 });
    return y - 10;
  };
  const kpiRow = (y, tiles) => {
    const h = 52, gap = 8, w = (W - 2 * M - gap * (tiles.length - 1)) / tiles.length;
    tiles.forEach((k, i) => {
      const x = M + i * (w + gap), col = k[3] || C.blue;
      RR(x, y - h, w, h, 8, C.zebra); RR(x, y - 3, w, 3, 1.5, col);
      T(k[0].toUpperCase(), x + 10, y - 16, { bold: true, size: 7, color: C.muted });
      T(k[1], x + 10, y - 35, { bold: true, size: 18, color: k[4] || C.navy });
      T(k[2], x + 10, y - 46, { size: 7, color: C.muted, bold: !!k[5] });
    });
    return y - h - 8;
  };
  const steps = (y, cards) => {
    const h = 54, gap = 8, w = (W - 2 * M - gap * (cards.length - 1)) / cards.length;
    cards.forEach((c, i) => {
      const x = M + i * (w + gap), dark = c.dark;
      RR(x, y - h, w, h, 9, dark ? C.navy : C.white, dark ? {} : { border: C.line, bw: 1 });
      T(c.l.toUpperCase(), x + 10, y - 15, { bold: true, size: 7, color: dark ? rgb(127 / 255, 211 / 255, 245 / 255) : C.muted });
      T(c.v, x + 10, y - 31, { bold: true, size: 12.5, color: dark ? C.white : C.navy });
      T(c.s, x + 10, y - 42, { size: 7, color: dark ? rgb(207 / 255, 231 / 255, 243 / 255) : C.muted });
      if (c.bar != null) { RR(x + 10, y - h + 5, w - 20, 4, 2, dark ? rgb(1, 1, 1) : C.line, dark ? { op: 0.25 } : {}); if (c.bar > 0) RR(x + 10, y - h + 5, Math.max(4, (w - 20) * Math.min(1, c.bar)), 4, 2, c.barC || C.blue); }
    });
    return y - h - 8;
  };
  const box = (x, y, w, h, title) => { RR(x, y - h, w, h, 10, C.white, { border: C.line, bw: 1 }); T(title, x + 12, y - 17, { bold: true, size: 10, color: C.navy }); };
  // Balkendiagramm (gruppiert) in einem Rahmen
  const barChart = (x, y, w, h, items, series, legend) => {
    const L = 30, top = y - 30, bot = y - h + 30, ch = top - bot, cw = w - L - 14;
    const mx = Math.max(0.5, ...items.flatMap((it) => series.map((s) => +s.v(it) || 0))) * 1.15;
    for (let i = 0; i <= 4; i++) { const yy = bot + ch * i / 4; R(x + L, yy, cw, 0.5, C.line); T(fN(mx * i / 4, mx < 8 ? 1 : 0), x + L - 4, yy - 2.5, { size: 6.2, color: C.muted, align: "right" }); }
    const gw = cw / items.length, bw = Math.min(18, (gw - 8) / series.length);
    items.forEach((it, i) => {
      const gx = x + L + i * gw + (gw - bw * series.length) / 2;
      series.forEach((s, si) => {
        const v = s.v(it); if (v == null) return;
        const hh = ch * (+v || 0) / mx; const bx = gx + si * bw;
        if (hh > 0.4) RR(bx + 0.6, bot, bw - 1.2, hh, Math.min(2.5, hh / 2), s.c(it), { op: s.op || 1 });
        if (s.lbl && v != null) T(fN(v), bx + bw / 2, bot + hh + 3, { size: 6.5, bold: true, align: "center" });
      });
      T(it.label, x + L + i * gw + gw / 2, bot - 10, { size: 6.8, color: it.w === 0 ? C.grey : C.muted, align: "center" });
    });
    let lx = x + L;
    legend.forEach(([c, t, op]) => { RR(lx, y - h + 8, 8, 8, 2, c, { op: op || 1 }); T(t, lx + 11, y - h + 9, { size: 7, color: C.muted }); lx += tw(t, 7) + 26; });
  };
  const ampLbl = (a) => (AMPEL[a] || AMPEL.neutral)[1];

  // ---------- Seite 1: Fokus-Zeitraum ----------
  const fp = fokus && fokus !== "jahr" && m.periods ? m.periods[fokus] : null;
  if (fp) {
    topBar(ZW_BERICHT[fp.kind]);
    const lbl = ZW_FOKUS_LBL[fp.kind];
    const dv = fp.ist != null ? fp.ist - fp.sollBis : null;
    let y = hero(H - 168, fp.ampel, fp.quote, fp.ziel > 0 ? fp.sollBis / fp.ziel : 0, ampLbl(fp.ampel) + "  ·  " + ZW_BERICHT[fp.kind],
      fp.label, fp.ist == null ? "Für diesen Zeitraum liegen noch keine Tageswerte vor." : `Ist ${fN(fp.ist)} von ${fN(fp.ziel, 1)}  ·  ${Math.abs(dv) < 0.05 ? "genau auf Soll" : (dv >= 0 ? fN(dv, 1) + " vor" : fN(-dv, 1) + " hinter") + " dem Soll"} (${fN(fp.sollBis, 1)})`,
      "nötig pro Öffnungstag", fp.proTag != null ? fN(fp.proTag, 2) : (fp.complete ? "fertig" : "–"), `noch ${fN(fp.rest, 1)} Verträge · ${fN(fp.restW, 1)} Tage`);
    y = kpiRow(y, [
      ["Ziel " + lbl, fN(fp.ziel, 1), fD(fp.von) + (fp.von !== fp.bis ? " – " + fD(fp.bis) : "")],
      ["Soll bis Stichtag", fN(fp.sollBis, 1), "Stand " + fD(m.stichtag)],
      ["Ist " + lbl, fp.ist != null ? fN(fp.ist) : "–", fp.complete ? "Zeitraum abgeschlossen" : "bis " + fD(m.stichtag)],
      ["Erreichung zum Soll", fp.quoteSoll != null ? fP(fp.quoteSoll) : "–", AMPEL_KURZ[fp.ampel], ampC(fp.ampel), ampC(fp.ampel), true],
      ["Noch offen", fN(fp.rest, 1), "bis Ende " + lbl],
      ["Vorjahr " + lbl, fp.vj != null ? fN(fp.vj) : "–", fp.vj != null ? "ganzer Zeitraum " + (m.jahr - 1) : "keine Tageswerte im Vorjahr"],
    ]);
    // Club.Weiss: keine Wochenwerte -> Monate im Quartal statt Wochen im Monat
    const cwQ = isCw && fp.kind === "monat" && m.periods.quartal;
    const items = (cwQ ? m.periods.quartal.items : fp.items) || [];
    const bh = Math.max(200, y - 104), lw = 470;
    const aufLbl = cwQ ? "Monate im Quartal" : fp.kind === "tag" ? "Die letzten 7 Tage" : fp.kind === "woche" ? "Tage der Woche" : fp.kind === "monat" ? "Wochen im Monat" : "Monate im Quartal";
    box(M, y, lw, bh, aufLbl + " – Ziel und Ist");
    barChart(M, y, lw, bh, items, [{ v: (it) => it.ziel, c: () => C.grey }, { v: (it) => it.ist, c: (it) => ampC(it.ampel), lbl: true }],
      [[C.grey, "Ziel"], [C.green, "vor Plan"], [C.amber, "im Plan"], [C.red, "hinter Plan"]]);
    const tx = M + lw + 10, twd = W - M - tx;
    box(tx, y, twd, bh, "Aufschlüsselung");
    const cols = [["Zeitraum", 0.32], ["Ziel", 0.14], ["Soll", 0.14], ["Ist", 0.12], ["Status", 0.28]];
    let ty = y - 34; let cx = tx + 8; const iw = twd - 16;
    cols.forEach(([h, w], ci) => { T(h.toUpperCase(), ci === 0 ? cx : cx + w * iw - 4, ty, { bold: true, size: 6.8, color: C.muted, align: ci === 0 ? undefined : "right" }); cx += w * iw; });
    R(tx + 8, ty - 5, iw, 1, C.line);
    items.forEach((x, ri) => {
      ty -= 16.5;
      const closed = x.w === 0 && (fp.kind === "tag" || fp.kind === "woche");
      if (x.ist != null && !closed) RR(tx + 8 + iw * 0.72 + 4, ty - 4, iw * 0.28 - 8, 13, 6.5, ampC(x.ampel), { op: 0.14 });
      const vals = [x.label + (closed ? (x.why === "feiertag" ? " · Feiertag" : x.why === "urlaub" ? " · Urlaub" : " · zu") : ""), fN(x.ziel, 1), x.sollBis ? fN(x.sollBis, 1) : "–", x.ist != null ? fN(x.ist) : "–", x.ist != null && !closed ? AMPEL_KURZ[x.ampel] : "–"];
      let xx = tx + 8; vals.forEach((v, ci) => { const w = cols[ci][1] * iw; T(v, ci === 0 ? xx : ci === 4 ? xx + w / 2 + 2 : xx + w - 4, ty, { size: 8, bold: ci >= 3, color: ci === 4 && v !== "–" ? ampC(x.ampel) : closed ? C.muted : C.ink, align: ci === 0 ? undefined : ci === 4 ? "center" : "right" }); xx += w; });
      R(tx + 8, ty - 5.5, iw, 0.5, C.line);
    });
    y -= bh + 10;
    // Jahr im Blick
    const ja = m.sollBis > 0 ? m.ist / m.sollBis : null;
    kpiRow(y, [
      ["Jahr " + m.jahr + " – Ziel", fN(m.ziel), "Jahresziel"],
      ["Ist " + m.jahr, fN(m.ist), fP(m.quote) + " vom Jahresziel"],
      ["Soll bis Stichtag", fN(m.sollBis, 1), fP(m.anteil) + " des Ziels"],
      ["Jahr zum Soll", fP(ja), ampLbl(m.ampel), ampC(m.ampel), ampC(m.ampel), true],
      ["Hochrechnung", fN(m.hochrechnung), m.hochrechnung != null ? (m.hochrechnung >= m.ziel ? "Ziel wird erreicht" : "fehlen " + fN(m.ziel - m.hochrechnung)) : "noch zu früh"],
      ["Jahr: pro Öffnungstag", fN(m.proTag, 2), "noch " + fN(m.rest, 1) + " Verträge"],
    ]);
    footer();
  }

  // ---------- Jahresübersicht ----------
  topBar(fp ? "Jahresübersicht" : "Jahresbericht");
  const ac = ampC(m.ampel);
  const ja = m.sollBis > 0 ? m.ist / m.sollBis : null;
  const dvJ = m.vsSoll;
  let y = hero(H - 168, m.ampel, m.quote, m.anteil, ampLbl(m.ampel) + "  ·  Stand " + fD(m.stichtag), (!fp && ai?.headline) || ((isCw ? "Club.Weiss-Jahresziel " : "Jahresziel ") + m.jahr + ": " + fN(m.ziel) + " Verträge"),
    m.stichtag ? `${dvJ >= 0 ? fN(dvJ, 1) + " Verträge vor" : fN(-dvJ, 1) + " Verträge hinter"} dem Soll  ·  Hochrechnung ${fN(m.hochrechnung)} von ${fN(m.ziel)}` : "Das Jahr hat noch nicht begonnen.",
    "nötig pro Öffnungstag", fN(m.proTag, 2), `noch ${fN(m.rest, 1)} Verträge · ${fN(m.restW, 1)} Tage`);
  y = kpiRow(y, [
    ["Jahresziel", fN(m.ziel), m.zielVsVj != null ? (m.zielVsVj >= 0 ? "+" : "") + fP(m.zielVsVj) + " zum Vorjahr" : "Verträge " + m.jahr],
    ["Ist " + m.jahr, fN(m.ist), "bis " + fD(m.stichtag)],
    ["Soll bis Stichtag", fN(m.sollBis, 1), fP(m.anteil) + " des Jahresziels"],
    ["Erreichung zum Soll", fP(ja), fP(m.quote) + " vom Jahresziel", ac, ac, true],
    ["Hochrechnung", fN(m.hochrechnung), m.hochrechnung != null ? (m.hochrechnung >= m.ziel ? "Ziel wird erreicht" : "fehlen " + fN(m.ziel - m.hochrechnung)) : "noch zu früh", ac],
    ["Vorjahr gl. Zeitraum", fN(m.vjSame), m.vjDelta != null ? (m.vjDelta >= 0 ? "+" : "") + fP(m.vjDelta) + " · VJ gesamt " + fN(m.vjTotal) : "VJ gesamt " + fN(m.vjTotal)],
  ]);
  const mo = m.month, wk = m.week;
  y = steps(y, [
    { l: "Nächster Öffnungstag", v: m.next ? fD(m.next.d) + " · " + ZW_DAY_NAMES[zwParse(m.next.d).getUTCDay()] : "–", s: m.next ? `Tagesziel ${fN(m.next.ziel, 1)}${m.next.aufholen != null ? " · mit Aufholen " + fN(m.next.aufholen, 1) : ""}` : "" },
    isCw && m.periods.quartal ? (() => { const q = m.periods.quartal; return { l: "Dieses Quartal · " + q.label, v: fN(q.ist) + " / " + fN(q.ziel, 1), s: fD(q.von) + " – " + fD(q.bis), bar: q.ziel > 0 ? (q.ist || 0) / q.ziel : 0, barC: ampC(q.ampel) }; })() :
    { l: "Diese Woche · KW " + wk.kw, v: (wk.ist != null ? fN(wk.ist) : "–") + " / " + fN(wk.ziel, 1), s: fD(wk.von) + " – " + fD(wk.bis), bar: wk.ziel > 0 ? (wk.ist || 0) / wk.ziel : 0, barC: ampC(zwAmpel(wk.ist, wk.sollBis)) },
    { l: "Dieser Monat · " + mo.monatName, v: fN(mo.ist) + " / " + fN(mo.ziel, 1), s: mo.ist != null && mo.ist >= mo.ziel ? "Monatsziel erreicht!" : "noch " + fN(Math.max(0, mo.ziel - (mo.ist || 0)), 1) + " bis zum Monatsziel", bar: mo.ziel > 0 ? (mo.ist || 0) / mo.ziel : 0, barC: ampC(zwAmpel(mo.ist, mo.sollBis)) },
    { l: "Bis Jahresende", v: "noch " + fN(m.rest, 1) + " Verträge", s: fN(m.proTag, 2) + " pro Öffnungstag · " + fN(m.restW, 1) + " Öffnungstage", bar: m.ziel > 0 ? m.ist / m.ziel : 0, barC: rgb(127 / 255, 211 / 255, 245 / 255), dark: true },
  ]);
  const ch = y - 26, half = (W - 2 * M - 10) / 2;
  box(M, y, half, ch, "Monatsverlauf – Ziel, Ist und Vorjahr");
  barChart(M, y, half, ch, m.months, [
    { v: (it) => it.ziel, c: () => C.grey },
    { v: (it) => it.ist, c: (it) => ampC(zwAmpel(it.ist, it.sollBis)), lbl: true },
    { v: (it) => it.vj || 0, c: () => C.navy, op: 0.32 }],
    [[C.grey, "Ziel"], [C.green, "vor Plan"], [C.amber, "im Plan"], [C.red, "hinter Plan"], [C.navy, "Vorjahr", 0.32]]);
  // kumulierter Verlauf
  const bx = M + half + 10;
  box(bx, y, half, ch, "Kumulierter Verlauf");
  {
    const L = 34, top = y - 30, bot = y - ch + 30, hh = top - bot, cw = half - L - 16;
    const lmax = Math.max(1, m.ziel, ...m.cum.map((x) => Math.max(x.ist || 0, x.vj || 0))) * 1.08;
    for (let i = 0; i <= 4; i++) { const yy = bot + hh * i / 4; R(bx + L, yy, cw, 0.5, C.line); T(fN(lmax * i / 4), bx + L - 4, yy - 2.5, { size: 6.2, color: C.muted, align: "right" }); }
    const px = (i) => bx + L + cw * i / 11, py = (v) => bot + hh * v / lmax;
    const ip = m.cum.map((x, i) => x.ist != null ? [px(i), py(x.ist)] : null).filter(Boolean);
    if (ip.length > 1) {
      const ox = bx + L, oy = top; // SVG-Ursprung links oben
      const d = ip.map((q, i) => (i ? "L " : "M ") + (q[0] - ox) + " " + (oy - q[1])).join(" ") + ` L ${ip[ip.length - 1][0] - ox} ${oy - bot} L ${ip[0][0] - ox} ${oy - bot} Z`;
      p.drawSvgPath(d, { x: ox, y: oy, color: C.blue, opacity: 0.12 });
    }
    const line = (pts, col, wd, dash) => { for (let i = 1; i < pts.length; i++) p.drawLine({ start: { x: pts[i - 1][0], y: pts[i - 1][1] }, end: { x: pts[i][0], y: pts[i][1] }, thickness: wd, color: col, dashArray: dash, opacity: 1 }); };
    line(m.cum.map((x, i) => [px(i), py(x.ziel)]), C.grey, 2.2, [5, 3]);
    line(m.cum.map((x, i) => [px(i), py(x.vj)]), rgb(80 / 255, 100 / 255, 118 / 255), 1);
    line(ip, C.blue, 2.6); ip.forEach((q) => p.drawCircle({ x: q[0], y: q[1], size: 2.8, color: C.blue, borderColor: C.white, borderWidth: 1 }));
    m.cum.forEach((x, i) => T(x.label, px(i), bot - 10, { size: 6.8, color: C.muted, align: "center" }));
    let lx = bx + L;
    [[C.grey, "Ziel kumuliert"], [C.blue, "Ist kumuliert"], [C.navy, "Vorjahr kumuliert"]].forEach(([c, t]) => { RR(lx, y - ch + 10, 12, 3.5, 1.5, c); T(t, lx + 15, y - ch + 9, { size: 7, color: C.muted }); lx += tw(t, 7) + 30; });
  }
  footer();

  // ---------- Filialen (manuelle Zielverteilung) ----------
  const fl = isCw ? null : ctx.filialen;
  if (fl && fl.length) {
    const ftot = fl.reduce((s, r) => s + r.ziel, 0);
    const cols = [["Filiale", 0.3], ["Ziel", 0.08], ["Anteil", 0.08], ["Soll bis Stichtag", 0.12], ["Ist", 0.08], ["Erreichung", 0.11], ["Hochrechnung", 0.11], ["Status", 0.12]];
    const per = 24, pages = Math.ceil(fl.length / per);
    for (let pg = 0; pg < pages; pg++) {
      topBar("Filialen \u2013 Zielverteilung" + (pages > 1 ? " (" + (pg + 1) + "/" + pages + ")" : ""));
      const ay = H - 82;
      box(M, ay, W - 2 * M, ay - 30, "Filialen \u2013 manuelle Zielverteilung  \u00b7  " + fl.length + " Filialen  \u00b7  Summe " + fN(ftot));
      const iw = W - 2 * M - 24; let cx = M + 12; let ty = ay - 36;
      cols.forEach(([h, w], ci) => { T(h.toUpperCase(), ci === 0 ? cx : ci === 7 ? cx + w * iw / 2 : cx + w * iw - 4, ty, { bold: true, size: 6.8, color: C.muted, align: ci === 0 ? undefined : ci === 7 ? "center" : "right" }); cx += w * iw; });
      R(M + 12, ty - 5, iw, 1.2, C.line);
      fl.slice(pg * per, pg * per + per).forEach((r, ri) => {
        ty -= 16.5;
        if (ri % 2 === 0) R(M + 8, ty - 4.5, iw + 8, 16, C.zebra);
        const md = r.model, q = md && md.sollBis > 0 ? md.ist / md.sollBis : null;
        let nm = r.name + (r.ort ? "  \u00b7  " + r.ort : ""); while (tw(nm, 8) > cols[0][1] * iw - 6 && nm.length > 3) nm = nm.slice(0, -2) + "\u2026";
        const v = [nm, r.ziel ? fN(r.ziel) : "\u2013", ftot ? fP(r.ziel / ftot, 0) : "\u2013", md ? fN(md.sollBis, 1) : "\u2013", md ? fN(md.ist) : "\u2013", fP(q), md ? fN(md.hochrechnung) : "\u2013", md ? AMPEL_KURZ[md.ampel] : "kein Ziel"];
        if (md) RR(M + 12 + iw * 0.88 + 4, ty - 3.5, iw * 0.12 - 8, 12.5, 6, ampC(md.ampel), { op: 0.15 });
        let xx = M + 12;
        v.forEach((val, ci) => { const w = cols[ci][1] * iw; T(val, ci === 0 ? xx : ci === 7 ? xx + w / 2 : xx + w - 4, ty, { size: 8, bold: ci === 0 || ci === 4 || ci === 5 || ci === 7, color: (ci === 5 || ci === 7) && md ? ampC(md.ampel) : md ? C.ink : C.muted, align: ci === 0 ? undefined : ci === 7 ? "center" : "right" }); xx += w; });
      });
      T("Jede Filiale wird mit ihrem eigenen Ziel und denselben \u00d6ffnungstagen, Betriebsurlaub und Gewichtung wie die Gruppe ausgewertet.", M + 12, 40, { size: 6.8, color: C.muted });
      footer();
    }
  }

  // ---------- AKP (Aktivpartner) ----------
  const ak = ctx.akp;
  if (ak && ak.rows.length) {
    const hasFh = ak.rows.some((r) => r.fh);
    const cols = [["#", 0.04], ["AKP", hasFh ? 0.2 : 0.3]];
    if (hasFh) cols.push(["Händler", 0.16]);
    ak.kinds.forEach((k) => cols.push([ZW_FOKUS_LBL[k], 0.09]));
    if (ak.kinds.includes("monat")) cols.push(["VJ Monat", 0.08]);
    if (ak.kinds.includes("jahr")) cols.push(["VJ gl. Zeitr.", 0.09], ["zum VJ", 0.08]);
    cols.push(["Anteil " + ZW_FOKUS_LBL[ak.sortK], 0.14]);
    const sumW0 = cols.reduce((s, c) => s + c[1], 0); cols.forEach((c) => c[1] /= sumW0);
    const per = 24, pages = Math.ceil(ak.rows.length / per);
    for (let pg = 0; pg < pages; pg++) {
      topBar("AKP – Aktivpartner" + (pages > 1 ? " (" + (pg + 1) + "/" + pages + ")" : ""));
      let ay = H - 82;
      const bh2 = ay - 30;
      box(M, ay, W - 2 * M, bh2, "AKP – Verträge je Aktivpartner  ·  " + ak.kinds.map((k) => ak.lbl[k]).join("  ·  "));
      const iw = W - 2 * M - 24; let cx = M + 12; let ty = ay - 36;
      cols.forEach(([h, w], ci) => { T(h.toUpperCase(), ci <= (hasFh ? 2 : 1) ? cx : cx + w * iw - 4, ty, { bold: true, size: 6.8, color: C.muted, align: ci <= (hasFh ? 2 : 1) ? undefined : "right" }); cx += w * iw; });
      R(M + 12, ty - 5, iw, 1.2, C.line);
      const slice = ak.rows.slice(pg * per, pg * per + per);
      const mxA = Math.max(...ak.rows.map((r) => r.vals[ak.sortK] || 0), 1);
      const rowVals = (r, i, tot) => {
        const v = [tot ? "" : String(i + 1), tot ? "Gesamt (" + ak.rows.length + " AKP)" : r.name];
        if (hasFh) v.push(tot ? "" : (r.fh || ""));
        ak.kinds.forEach((k) => v.push(tot ? fN(ak.tot[k]) : (r.vals[k] == null ? "–" : fN(r.vals[k]))));
        if (ak.kinds.includes("monat")) v.push(fN(tot ? ak.tot.vjMonat : r.vjMonat));
        if (ak.kinds.includes("jahr")) { const cur = tot ? ak.tot.jahr : r.vals.jahr, vj = tot ? ak.tot.vjJahr : r.vjJahr; v.push(fN(vj)); v.push(vj > 0 && cur != null ? ((cur - vj) >= 0 ? "+" : "") + fP((cur - vj) / vj, 0) : "–"); }
        v.push(tot ? "100 %" : fP(r.anteil, 1));
        return v;
      };
      slice.forEach((r, ri) => {
        ty -= 16.5; const i = pg * per + ri;
        if (ri % 2 === 0) R(M + 8, ty - 4.5, iw + 8, 16, C.zebra);
        const v = rowVals(r, i, false);
        let xx = M + 12;
        v.forEach((val, ci) => {
          const w = cols[ci][1] * iw, left = ci <= (hasFh ? 2 : 1);
          if (ci === v.length - 1) { RR(xx + 4, ty - 2, Math.max(2, (w - 50) * (r.vals[ak.sortK] || 0) / mxA), 8, 2, C.blue, { op: 0.35 }); }
          const isDelta = cols[ci][0] === "zum VJ" && val !== "–";
          let txt = val; if (left) { const maxw = w - 6; while (tw(txt, 8) > maxw && txt.length > 3) txt = txt.slice(0, -2) + "…"; }
          T(txt, left ? xx : xx + w - 4, ty, { size: 8, bold: ci === 1 || ak.kinds.some((k) => cols[ci][0] === ZW_FOKUS_LBL[k]), color: isDelta ? (val.startsWith("+") ? C.green : C.red) : C.ink, align: left ? undefined : "right" });
          xx += w;
        });
      });
      if (pg === pages - 1) {
        ty -= 18; RR(M + 8, ty - 5, iw + 8, 16, 4, C.light);
        let xx = M + 12; rowVals(null, 0, true).forEach((val, ci) => { const w = cols[ci][1] * iw, left = ci <= (hasFh ? 2 : 1); T(val, left ? xx : xx + w - 4, ty, { size: 8.3, bold: true, align: left ? undefined : "right" }); xx += w; });
      }
      T("Tag/Woche nur mit Tagesdaten (ab " + (ak.dailyOk ? "Juli 2026" : "–") + ") · Vorjahr gleicher Zeitraum = bis Stichtag laut Tagesreport · Anteil = Anteil an der Summe aller AKP.", M + 12, 40, { size: 6.8, color: C.muted });
      footer();
    }
  }

  // ---------- Details: Monatstabelle + Grundlagen ----------
  topBar("Monatstabelle & Grundlagen");
  y = H - 82;
  const tH = 300;
  box(M, y, W - 2 * M, tH, "Monatstabelle " + m.jahr);
  const curYm = m.stichtag ? m.stichtag.slice(0, 7) : null;
  const cols = [["Monat", 0.12], ["Öffnungstage", 0.11], ["Urlaub", 0.08], ["Ziel", 0.1], ["Soll bis Stichtag", 0.13], ["Ist", 0.09], ["Erreichung", 0.13], ["Vorjahr", 0.1], ["zum VJ", 0.14]];
  const iw = W - 2 * M - 24; let ty = y - 36; let cx = M + 12;
  cols.forEach(([h, w], ci) => { T(h.toUpperCase(), ci === 0 ? cx : cx + w * iw - 4, ty, { bold: true, size: 6.8, color: C.muted, align: ci === 0 ? undefined : "right" }); cx += w * iw; });
  R(M + 12, ty - 5, iw, 1.2, C.line);
  const rows = m.months.map((x) => {
    const lfd = curYm === m.jahr + "-" + String(x.m + 1).padStart(2, "0");
    const q = x.ist != null && x.sollBis > 0 ? x.ist / x.sollBis : null;
    return { lfd, amp: x.ist != null ? zwAmpel(x.ist, x.sollBis) : "neutral", v: [x.label + (lfd ? " (lfd.)" : ""), fN(x.offen, 1), x.urlaub ? String(x.urlaub) : "–", fN(x.ziel, 1), x.ist != null ? fN(x.sollBis, 1) : "–", x.ist != null ? fN(x.ist) : "–", q != null ? fP(q) : "–", fN(x.vj), x.ist != null && !lfd ? ((x.ist - x.vj) >= 0 ? "+" : "") + fN(x.ist - x.vj) : "–"] };
  });
  rows.push({ tot: true, amp: m.ampel, v: ["Gesamt", fN(m.weightedDays, 1), m.urlaubTage ? String(m.urlaubTage) : "–", fN(m.ziel), fN(m.sollBis, 1), fN(m.ist), fP(ja), fN(m.vjTotal), m.vjSame != null ? ((m.ist - m.vjSame) >= 0 ? "+" : "") + fN(m.ist - m.vjSame) + "*" : "–"] });
  rows.forEach((r) => {
    ty -= 18;
    if (r.lfd || r.tot) RR(M + 8, ty - 5.5, iw + 8, 16, 4, r.tot ? C.zebra : C.light);
    if (r.v[6] !== "–") RR(M + 12 + iw * 0.63 + 6, ty - 3.5, iw * 0.13 - 6, 12.5, 6, ampC(r.amp), { op: 0.15 });
    let xx = M + 12;
    r.v.forEach((v, ci) => { const w = cols[ci][1] * iw; T(v, ci === 0 ? xx : xx + w - 4, ty, { size: 8.3, bold: r.tot || ci === 5 || ci === 6, color: ci === 6 && v !== "–" ? ampC(r.amp) : C.ink, align: ci === 0 ? undefined : "right" }); xx += w; });
    if (!r.tot) R(M + 12, ty - 6.5, iw, 0.5, C.line);
  });
  T("Erreichung = Ist im Verhältnis zum Soll bis Stichtag · rot unter 99 %, gelb 99–101 %, grün über 101 % · * Vorjahr gleicher Zeitraum · Öffnungstage gewichtet (halber Samstag = 0,5).", M + 12, y - tH + 10, { size: 6.8, color: C.muted });
  y -= tH + 10;
  const gH = y - 26;
  box(M, y, W - 2 * M, gH, "Grundlagen der Zielverteilung");
  const od = plan.open_days || {};
  const odTxt = ["1", "2", "3", "4", "5", "6", "0"].map((k) => ZW_DAY_NAMES[+k] + " " + (od[k] === "full" ? "ganz" : od[k] === "half" ? "halb" : "zu")).join("  ·  ");
  const urlaubTxt = (plan.urlaub || []).filter((u) => u.von && u.bis).map((u) => `${u.label || "Betriebsurlaub"} ${fD(u.von)}–${fD(u.bis)}`).join("; ") || "kein Betriebsurlaub";
  let sy = y - 36;
  [["Öffnungstage", odTxt], ["Betriebsurlaub", urlaubTxt], ["Gewichtung", m.saison ? "Wertgarantie-Saison: 71 % bis 30.09., 29 % im Q4, verteilt nach Öffnungstagen" : "gleichmäßig auf alle Öffnungstage"],
   ["Öffnungstage gesamt", `${fN(m.openDays)} Tage (gewichtet ${fN(m.weightedDays, 1)}), ${fN(m.urlaubTage)} Urlaubstage, Feiertage AT berücksichtigt`]].forEach(([k, v]) => {
    T(k, M + 12, sy, { bold: true, size: 8, color: C.muted });
    const ls = wrap(v, F, 8.5, W - 2 * M - 150); ls.forEach((l, i) => T(l, M + 130, sy - i * 11, { size: 8.5 })); sy -= 11 * ls.length + 5;
  });
  footer();

  // ---------- KI ----------
  if (ai && ai.kurzfazit) {
    topBar("KI-Analyse");
    let ay = H - 82;
    gradBox(M, ay - 58, W - 2 * M, 58, 12, fp ? fp.ampel : m.ampel);
    T("KI-ANALYSE" + (fp ? "  ·  " + ZW_BERICHT[fp.kind].toUpperCase() : ""), M + 16, ay - 18, { bold: true, size: 8, color: C.white, op: 0.9 });
    T(ai.headline || "KI-Analyse", M + 16, ay - 40, { bold: true, size: 16, color: C.white });
    ay -= 74;
    for (const l of wrap(ai.kurzfazit, F, 10, W - 2 * M)) { T(l, M, ay, { size: 10 }); ay -= 13.5; }
    ay -= 6;
    const colW = (W - 2 * M - 10) / 2;
    const secs = ai.abschnitte || [];
    for (let i = 0; i < secs.length; i += 2) {
      const pair = secs.slice(i, i + 2);
      const hts = pair.map((a) => 24 + wrap(a.text, F, 8.6, colW - 20).length * 11.5);
      const hh = Math.max(...hts);
      pair.forEach((a, k) => {
        const x = M + k * (colW + 10);
        RR(x, ay - hh, colW, hh, 9, C.zebra);
        T(a.titel, x + 10, ay - 15, { bold: true, size: 9.5, color: C.navy });
        wrap(a.text, F, 8.6, colW - 20).forEach((l, li) => T(l, x + 10, ay - 28 - li * 11.5, { size: 8.6 }));
      });
      ay -= hh + 8;
    }
    const lists = [["Stärken", ai.staerken, C.green], ["Risiken", ai.risiken, C.red], ["Maßnahmen", ai.massnahmen, C.navy]];
    const lw3 = (W - 2 * M - 20) / 3;
    const lh = Math.max(...lists.map(([, arr]) => 26 + (arr || []).reduce((s, it) => s + wrap(it, F, 8.4, lw3 - 30).length * 11 + 3, 0)));
    lists.forEach(([t, arr, col], i) => {
      const x = M + i * (lw3 + 10);
      RR(x, ay - lh, lw3, lh, 9, C.zebra); RR(x, ay - 3, lw3, 3, 1.5, col);
      T(t, x + 10, ay - 17, { bold: true, size: 9.5, color: col });
      let yy = ay - 31;
      for (const it of arr || []) { T("•", x + 10, yy, { size: 9, color: col, bold: true }); wrap(it, F, 8.4, lw3 - 30).forEach((l) => { T(l, x + 20, yy, { size: 8.4 }); yy -= 11; }); yy -= 3; }
    });
    ay -= lh + 10;
    if (ai.motivation && ay > 50) { RR(M, ay - 28, W - 2 * M, 28, 9, C.light); T(ai.motivation, W / 2, ay - 18, { bold: true, size: 9.5, color: C.navy, align: "center" }); }
    T("KI-gestützte Analyse (Mistral) auf Basis der Kennzahlen – ohne Gewähr.", M, 26, { size: 6.5, color: C.muted });
    footer();
  }
  return await doc.save();
}
// Club.Weiss hat nur Monatswerte - Tag/Woche werden zum Monat
const cwFokus = (f) => (f === "tag" || f === "woche" ? "monat" : f || "jahr");
async function buildCwPdf(ctx, plan, fokus, pageOffset) {
  return await buildPdf({ ...ctx, model: ctx.cw.model, akp: null, art: "cw", pageOffset: pageOffset || 0 }, { ...plan, ziel: +plan.cw_ziel }, null, cwFokus(fokus));
}
// Versand: Wertgarantie-Ziel, danach (falls angelegt) Club.Weiss-Ziel in einem PDF
async function buildFullPdf(ctx, plan, ai, fokus) {
  const main = await buildPdf(ctx, plan, ai, fokus);
  if (!ctx.cw) return main;
  const doc = await PDFDocument.load(main);
  const cwDoc = await PDFDocument.load(await buildCwPdf(ctx, plan, fokus, doc.getPageCount()));
  (await doc.copyPages(cwDoc, cwDoc.getPageIndices())).forEach((pg) => doc.addPage(pg));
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
function mailHtml(ctx, ai, greeting, intro, fokus) {
  const m = ctx.model;
  const fp = fokus && fokus !== "jahr" && m.periods ? m.periods[fokus] : null;
  const [, at] = AMPEL[m.ampel] || AMPEL.neutral;
  const col = { gruen: "#1E9E5A", gelb: "#E8A317", rot: "#D64545", neutral: "#009FE3" }[m.ampel] || "#009FE3";
  const tile = (l, v) => `<td style="padding:10px 12px;background:#EAF6FC;border-radius:8px"><div style="font-size:11px;color:#5D7284;font-weight:700;text-transform:uppercase">${l}</div><div style="font-size:20px;font-weight:800;color:#062A3F">${v}</div></td>`;
  return `<div style="font-family:'Segoe UI',Arial,sans-serif;color:#10202C;max-width:640px">
    <p>${esc(greeting)}</p><p>${esc(intro)}</p>
    ${fp ? (() => { const pc = { gruen: "#1E9E5A", gelb: "#E8A317", rot: "#D64545", neutral: "#009FE3" }[fp.ampel]; return `<div style="background:${pc};color:#fff;border-radius:10px;padding:12px 16px;margin:12px 0"><div style="font-size:12px;font-weight:700;opacity:.9;text-transform:uppercase">${ZW_BERICHT[fp.kind]} · ${esc(fp.label)}</div><div style="font-size:18px;font-weight:800">${esc((AMPEL[fp.ampel] || AMPEL.neutral)[1])}${fp.ist != null ? " · Ist " + fN(fp.ist) + " / Soll " + fN(fp.sollBis, 1) : ""}</div></div>
    <table style="border-collapse:separate;border-spacing:6px;width:100%"><tr>${tile("Ziel " + ZW_FOKUS_LBL[fp.kind], fN(fp.ziel, 1))}${tile("Ist", fp.ist != null ? fN(fp.ist) : "–")}${tile("Noch offen", fN(fp.rest, 1))}${tile("pro Öffnungstag", fp.proTag != null ? fN(fp.proTag, 2) : "–")}</tr></table>
    <p style="font-weight:700;color:#062A3F;margin:14px 0 0">Das Jahr ${m.jahr} im Blick:</p>`; })() : ""}
    <div style="background:${col};color:#fff;border-radius:10px;padding:12px 16px;font-weight:800;font-size:16px;margin:12px 0">${esc(fp ? at : (ai?.headline || at))} · ${m.vsSoll >= 0 ? fN(m.vsSoll, 1) + " Verträge vor dem Soll" : fN(-m.vsSoll, 1) + " Verträge hinter dem Soll"}</div>
    <table style="border-collapse:separate;border-spacing:6px;width:100%"><tr>${tile("Ziel " + m.jahr, fN(m.ziel))}${tile("Ist", fN(m.ist))}${tile("Erreichung", fP(m.quote))}${tile("Hochrechnung", fN(m.hochrechnung))}</tr></table>
    ${ctx.cw ? (() => { const c = ctx.cw.model, cc = { gruen: "#1E9E5A", gelb: "#E8A317", rot: "#D64545", neutral: "#009FE3" }[c.ampel]; return `<div style="border-left:5px solid ${cc};background:#FFF6CC;border-radius:8px;padding:10px 14px;margin:12px 0"><div style="font-size:12px;font-weight:800;color:#5D7284;text-transform:uppercase">Club.Weiss-Ziel ${c.jahr}</div><div style="font-size:15px;font-weight:800;color:#062A3F">Ist ${fN(c.ist)} von ${fN(c.ziel)} · Soll bis Stichtag ${fN(c.sollBis, 1)} · <span style="color:${cc}">${esc((AMPEL[c.ampel] || AMPEL.neutral)[1])}</span></div></div>`; })() : ""}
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
      // Jahreswechsel: Pläne eines abgeschlossenen Jahres nicht mehr
      // verschicken, sobald die Auswertung im neuen Jahr angekommen ist
      // (der Jahresabschluss-Bericht mit Stand 31.12. geht davor noch raus).
      const stNow = (await loadState(admin)).latest.vortag || "";
      if (!body.force && stNow && +plan.jahr < +stNow.slice(0, 4)) { out.push({ sub: sub.id, skipped: "Zieljahr " + plan.jahr + " abgeschlossen" }); continue; }
      const fokus = ZW_INTERVAL_FOKUS[sub.interval] || "jahr";
      const ctx = await planContext(admin, plan, fokus);
      let ai = plan.ai_report || null;
      if (sub.include_ai && apiKey) {
        const r = await runAi(apiKey, aiStats(ctx.model, plan, fokus));
        if (r.report) { ai = r.report; await admin.from("fh_ziel_plans").update({ ai_report: ai, ai_at: new Date().toISOString() }).eq("id", plan.id); }
      }
      if (!sub.include_ai) ai = null;
      const pdf = await buildFullPdf(ctx, plan, ai, fokus);
      const filename = `${ZW_BERICHT[fokus].replace("bericht", "")}_Zielauswertung_${slug(ctx.name)}_${ctx.model.stichtag || t.iso}.pdf`;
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
      const fpS = ctx.model.periods && ctx.model.periods[fokus];
      const subject = `${ZW_BERICHT[fokus]} Zielauswertung – ${ctx.name}${fpS && fokus !== "jahr" ? " – " + fpS.label : ""} (Stand ${fD(ctx.model.stichtag)})`;
      const b = b64(pdf);
      let ok = true; const sentTo = [];
      if (!body.skipRealSend) {
        for (const r of recipients) {
          const html = r.internal ? mailHtml(ctx, ai, `Hallo ${r.name || ""},`, `hier der aktuelle ${ZW_BERICHT[fokus]} der Zielauswertung für ${ctx.name}${ctx.ort ? " (" + ctx.ort + ")" : ""}.`, fokus)
            : mailHtml(ctx, ai, (plan.scope || "fh") === "fh" ? `Liebes Team von ${ctx.name},` : "Liebes Team,", `anbei erhalten Sie Ihren aktuellen ${ZW_BERICHT[fokus]} der Wertgarantie-Zielauswertung ${ctx.model.jahr}.`, fokus);
          const s = await sendMail(mailer, secret, r.to, subject, html, b, filename);
          ok = ok && s; if (s) sentTo.push(r.to);
        }
      }
      await admin.from("fh_ziel_sends").upsert({ subscription_id: sub.id, period_key: pk, storage_path: path, recipients: sentTo, ok, sent_at: new Date().toISOString() }, { onConflict: "subscription_id,period_key" });
      out.push({ sub: sub.id, scope: plan.scope || "fh", key: plan.scope_key || plan.fh_nr, members: ctx.members, akp: ctx.akp ? ctx.akp.rows.length : 0, cw: ctx.cw ? { ziel: ctx.cw.model.ziel, ist: ctx.cw.model.ist, ampel: ctx.cw.model.ampel } : null, pk, recipients: recipients.map((r) => r.to), ok, skipRealSend: !!body.skipRealSend });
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
    const fokus = ZW_FOKUS_LBL[body.fokus] ? body.fokus : "jahr";
    const ctx = await planContext(admin, plan, fokus);
    const asCw = body.art === "cw" && ctx.cw;
    const fk = asCw ? cwFokus(fokus) : fokus;
    const pdf = asCw ? await buildCwPdf(ctx, plan, fokus, 0) : await buildPdf(ctx, plan, body.withAi === false ? null : plan.ai_report, fokus);
    return json({ pdfBase64: b64(pdf), filename: `${fk !== "jahr" ? ZW_BERICHT[fk].replace("bericht", "") + "_" : ""}${asCw ? "ClubWeiss_" : ""}Zielauswertung_${slug(ctx.name)}_${ctx.model.stichtag || ""}.pdf` });
  }
  return json({ error: "Unbekannte Aktion" }, 400);
});
