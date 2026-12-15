// Betreuungsliste (Nutzervorgabe 14.12.2026): Karten-Proxy für die
// Kartenseite im PDF/Excel der Betreuungsliste.
//
// Der Google-Server-Schlüssel (Secret GOOGLE_MAPS_SERVER_KEY, derselbe wie im
// Akquisetool) verlässt den Server nie - der Browser bekommt nur das fertige
// Kartenbild (PNG, Base64) bzw. Koordinaten unserer eigenen Händleradressen.
//
// Aktionen ("action" im Request-Body):
// - "staticmap": Kartenausschnitt (Maps Static API) für center/zoom/size.
//                Ist die API im Google-Projekt nicht aktiviert, kommt
//                {error, code:"static_api_disabled"} zurück - der Client
//                zeichnet die Karte dann selbst (ohne Hintergrundkarte).
// - "geocode":   fehlende Standorte für die übergebenen FH-Nummern aus
//                fh_contacts (Straße/PLZ/Ort) geocodieren und in akquise_geo
//                ablegen (max. 60 je Aufruf). Wie im Akquisetool werden nur
//                Koordinaten unserer EIGENEN Händleradressen gespeichert.
// - "geocode_address": eine Adresse (Heimatort im Mitarbeiter-Profil,
//                15.12.2026) -> Koordinaten; nichts wird hier gespeichert.
//
// Auth: normale Nutzer-Session. Zusätzlich muss die Betreuungsliste im
// Admin-Panel aktiviert sein (dashboard_kv "betreuungsliste_enabled" = "1") -
// Admins dürfen auch bei ausgeschaltetem Schalter (zum Testen).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function normAddr(s: string) {
  return String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
}

async function geocodeRaw(key: string, params: Record<string, string>) {
  const qs = new URLSearchParams({ ...params, language: "de", region: "at", key });
  const res = await fetch("https://maps.googleapis.com/maps/api/geocode/json?" + qs.toString());
  const data = await res.json().catch(() => ({}));
  if (data.status === "OVER_QUERY_LIMIT" || data.status === "REQUEST_DENIED") {
    throw new Error("Google Geocoding: " + data.status);
  }
  return data;
}

// Base64 aus Binärdaten, blockweise (große Bilder ohne Stack-Überlauf).
function toB64(bytes: Uint8Array) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(bin);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Fehlender Authorization-Header" }, 401);

  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: { user }, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !user) return json({ error: "Ungültige Session" }, 401);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "Ungültiger Body" }, 400); }
  const action = String(body.action || "");

  const [{ data: prof }, { data: kvs }] = await Promise.all([
    admin.from("profiles").select("role").eq("id", user.id).maybeSingle(),
    admin.from("dashboard_kv").select("key,value").in("key", ["betreuungsliste_enabled", "mitarbeiter_profil_enabled"]),
  ]);
  const kv = Object.fromEntries((kvs || []).map((r: { key: string; value: string }) => [r.key, r.value]));
  const allowed = prof?.role === "admin" || kv["betreuungsliste_enabled"] === "1" ||
    (action === "geocode_address" && kv["mitarbeiter_profil_enabled"] === "1");
  if (!allowed) return json({ error: "Funktion ist nicht aktiviert." }, 403);

  const key = Deno.env.get("GOOGLE_MAPS_SERVER_KEY") || "";
  if (!key) return json({ error: "Google-Server-Schlüssel ist nicht hinterlegt.", code: "no_key" }, 503);

  try {
    if (action === "staticmap") {
      const lat = Number(body.lat), lng = Number(body.lng);
      const zoom = Math.max(1, Math.min(18, Math.round(Number(body.zoom) || 7)));
      const w = Math.max(100, Math.min(640, Math.round(Number(body.width) || 640)));
      const h = Math.max(100, Math.min(640, Math.round(Number(body.height) || 640)));
      if (!isFinite(lat) || !isFinite(lng)) return json({ error: "lat/lng fehlen" }, 400);
      const qs = new URLSearchParams({
        center: lat.toFixed(6) + "," + lng.toFixed(6),
        zoom: String(zoom), size: w + "x" + h, scale: "2",
        maptype: "roadmap", language: "de", region: "at", key,
      });
      // Dezente, helle Karte (Überarbeitung 14.12.2026): POIs/Transit aus,
      // Farben zurückgenommen, Bundesländergrenzen sichtbar - damit die
      // nummerierten Händler-Markierungen (zeichnet der Client) klar
      // hervortreten.
      for (const st of [
        "feature:poi|visibility:off",
        "feature:transit|visibility:off",
        "feature:road|element:labels.icon|visibility:off",
        "element:geometry|saturation:-45",
        "feature:landscape|element:geometry|color:0xf2f5f7",
        "feature:water|element:geometry|color:0xc6dceb",
        "feature:road.local|visibility:simplified",
        "feature:administrative.province|element:geometry.stroke|color:0x8a9cab|weight:1.4",
        "feature:administrative.country|element:geometry.stroke|color:0x5d7284|weight:2",
      ]) {
        qs.append("style", st);
      }
      const r = await fetch("https://maps.googleapis.com/maps/api/staticmap?" + qs.toString());
      const ct = r.headers.get("content-type") || "";
      const buf = new Uint8Array(await r.arrayBuffer());
      if (!r.ok || !ct.startsWith("image/")) {
        const msg = new TextDecoder().decode(buf).slice(0, 200);
        const disabled = /not activated|not authorized|API project/i.test(msg);
        return json({ error: "Google Maps Static: " + (disabled ? "API im Google-Projekt nicht aktiviert" : ("HTTP " + r.status)), code: disabled ? "static_api_disabled" : "google_error" }, 502);
      }
      return json({ png: toB64(buf), contentType: ct, zoom, width: w, height: h });
    }

    if (action === "geocode") {
      const nrs = (Array.isArray(body.fh_nrs) ? body.fh_nrs : []).map(String).filter(Boolean).slice(0, 60);
      if (!nrs.length) return json({ rows: [] });
      const { data: contacts, error } = await admin.from("fh_contacts").select("fh_nr,strasse,plz,ort").in("fh_nr", nrs);
      if (error) throw new Error(error.message);
      const now = new Date().toISOString();
      const rows: Record<string, unknown>[] = [];
      for (const c of contacts || []) {
        const plz = String(c.plz || "").trim(), ort = String(c.ort || "").trim(), strasse = String(c.strasse || "").trim();
        if (!plz && !ort) continue;
        let lat: number | null = null, lng: number | null = null, gen = "fehler";
        if (strasse) {
          const d = await geocodeRaw(key, { address: `${strasse}, ${plz} ${ort}`, components: "country:AT" + (plz ? "|postal_code:" + plz : "") });
          const r = d.results?.[0];
          if (r) {
            lat = r.geometry.location.lat; lng = r.geometry.location.lng;
            const lt = r.geometry.location_type;
            gen = (lt === "ROOFTOP" || lt === "RANGE_INTERPOLATED") ? "adresse" : "ort";
          }
        }
        if (lat == null) {
          const d = await geocodeRaw(key, { address: `${plz} ${ort}`.trim(), components: "country:AT" });
          const r = d.results?.[0];
          if (r) { lat = r.geometry.location.lat; lng = r.geometry.location.lng; gen = "ort"; }
        }
        rows.push({ fh_nr: c.fh_nr, lat, lng, genauigkeit: gen, address_key: normAddr([strasse, plz, ort].join("|")), geocoded_at: now, updated_at: now });
      }
      if (rows.length) {
        const { error: upErr } = await admin.from("akquise_geo").upsert(rows, { onConflict: "fh_nr" });
        if (upErr) throw new Error(upErr.message);
      }
      return json({ rows: rows.map((r) => ({ fh_nr: r.fh_nr, lat: r.lat, lng: r.lng, genauigkeit: r.genauigkeit })) });
    }

    if (action === "geocode_address") {
      const q = String(body.address || "").trim().slice(0, 200);
      if (!q) return json({ error: "Adresse fehlt" }, 400);
      const d = await geocodeRaw(key, { address: q, components: "country:AT" });
      const r = d.results?.[0];
      if (!r) return json({ error: "Adresse nicht gefunden" }, 404);
      return json({ lat: r.geometry.location.lat, lng: r.geometry.location.lng, adresse: r.formatted_address });
    }

    return json({ error: "Unbekannte Aktion" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
