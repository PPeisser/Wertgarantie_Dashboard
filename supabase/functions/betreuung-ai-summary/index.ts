// Betreuungsliste – KI-Zusammenfassung des Gebiets (Nutzervorgabe 15.12.2026).
//
// Der Client berechnet alle Kennzahlen selbst (Produktion, Vorjahr, Größe/
// Distanzen, AKP, Händler, 3-für-2-/PO-Quote, Club.Weiss, Segmentierung, ...)
// und schickt NUR diese Aggregate. Es werden keine Händler- oder
// Mitarbeiternamen übermittelt: einzelne Händler erscheinen nur als
// laufende Nummer der Liste ("Nr. 12") plus Ort - die KI soll sie genauso
// bezeichnen (siehe System-Prompt), damit man sie in der Liste wiederfindet.
// Orte/PLZ-Regionen sind keine personenbezogenen Daten.
//
// Auth: normale Nutzer-Session; Betreuungsliste muss freigeschaltet sein
// (dashboard_kv "betreuungsliste_enabled" = "1"), Admins immer.
// Secret: MISTRAL_API_KEY. Modell/Retry wie akp-peer-ai-comparison.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS_HEADERS } });
}

async function callMistralTool(apiKey: string, systemPrompt: string, userPrompt: string, tool: Record<string, unknown>, maxTokens: number) {
  let lastError = "Unbekannter Fehler.";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let aiRes: Response;
    try {
      aiRes = await fetch("https://api.mistral.ai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
        body: JSON.stringify({
          model: "mistral-large-latest",
          max_tokens: maxTokens,
          temperature: 0.2,
          messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
          tools: [{ type: "function", function: tool }],
          tool_choice: "any",
          parallel_tool_calls: false,
        }),
      });
    } catch (e) { lastError = "Mistral-API nicht erreichbar: " + String(e); continue; }
    if (!aiRes.ok) { lastError = `Mistral-API-Fehler (${aiRes.status}): ${(await aiRes.text()).slice(0, 300)}`; continue; }
    const aiJson = await aiRes.json();
    const toolCall = aiJson.choices?.[0]?.message?.tool_calls?.[0];
    if (!toolCall) { lastError = "KI-Antwort enthielt keine strukturierte Auswertung."; continue; }
    try { return { report: JSON.parse(toolCall.function.arguments) }; }
    catch (e) { lastError = "KI-Antwort enthielt kein gültiges JSON: " + String(e); }
  }
  return { error: lastError };
}

const TOOL = {
  name: "gebietszusammenfassung",
  description: "Strukturierte Zusammenfassung eines Betreuungsgebiets (Fachhändler eines Außendienst-Gebiets) für Wertgarantie Österreich.",
  parameters: {
    type: "object",
    properties: {
      kurzfazit: { type: "string", description: "2-3 Sätze Gesamtbild des Gebiets." },
      abschnitte: {
        type: "array",
        description: "Genau diese Abschnitte in dieser Reihenfolge: Produktion & Entwicklung, Größe & Distanzen, Händlerstruktur, AKP (Aktivpartner), Quoten (3 für 2 / PO), Club.Weiss (Miete), Sonstiges.",
        items: { type: "object", properties: { titel: { type: "string" }, text: { type: "string", description: "3-5 Sätze, mit konkreten Zahlen aus den Daten." } }, required: ["titel", "text"] },
      },
      staerken: { type: "array", items: { type: "string" }, description: "2-4 Stärken des Gebiets." },
      risiken: { type: "array", items: { type: "string" }, description: "2-4 Risiken/Auffälligkeiten." },
      empfehlungen: { type: "array", items: { type: "string" }, description: "3-5 konkrete, umsetzbare Empfehlungen für die Betreuung (z.B. Tourenplanung, Fokus-Händler mit Nr.)." },
    },
    required: ["kurzfazit", "abschnitte", "staerken", "risiken", "empfehlungen"],
  },
};

const SYSTEM = `Du bist Vertriebsanalyst für Wertgarantie Österreich (Geräteversicherungen, verkauft über Fachhändler, FH). Du fasst ein Betreuungsgebiet eines Außendienst-Mitarbeiters zusammen.
Regeln:
- Schreibe auf Deutsch (österreichisch, sachlich, Du-Form vermeiden), kompakt und konkret.
- Verwende ausschließlich die gelieferten Zahlen. Erfinde keine Werte, keine Trends über Zeiträume, die nicht in den Daten stehen.
- Einzelne Händler nur als "Nr. X" (laufende Nummer der Liste) mit Ort bezeichnen - niemals Namen erfinden.
- Zahlen im österreichischen Format (Tausenderpunkt, Dezimalkomma), Prozent mit einer Nachkommastelle.
- Distanzen sind Luftlinie in km (keine Fahrzeiten erfinden; höchstens als grobe Einschätzung kennzeichnen).
- Fehlt ein Bereich in den Daten (null/leer), schreibe kurz, dass dazu keine Daten vorliegen.
- LJ = laufendes Jahr bis Stichtag, VJ = Vorjahr gleicher Zeitraum. 3 für 2 = Anteil 3-für-2-Verträge, PO-Quote = Quote laut Tageseinspielung, Club.Weiss = Mietgeräte-Programm.
- "heimatort" (falls vorhanden) = Distanzen vom Wohnort des Betreuers zu den Händlern: im Abschnitt Größe & Distanzen einbeziehen (Anfahrtswege, nahe/entfernte Händler, Anteil im Umkreis) und bei Empfehlungen zur Tourenplanung nutzen.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Fehlender Authorization-Header" }, 401);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: { user }, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !user) return json({ error: "Ungültige Session" }, 401);
  const [{ data: prof }, { data: kv }] = await Promise.all([
    admin.from("profiles").select("role").eq("id", user.id).maybeSingle(),
    admin.from("dashboard_kv").select("value").eq("key", "betreuungsliste_enabled").maybeSingle(),
  ]);
  if (prof?.role !== "admin" && kv?.value !== "1") return json({ error: "Betreuungsliste ist nicht aktiviert." }, 403);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: "Ungültiger Body" }, 400); }
  const stats = body.stats;
  if (!stats || typeof stats !== "object") return json({ error: "stats fehlt" }, 400);
  const statsTxt = JSON.stringify(stats);
  if (statsTxt.length > 60000) return json({ error: "Datenmenge zu groß" }, 413);

  const apiKey = Deno.env.get("MISTRAL_API_KEY") || "";
  if (!apiKey) return json({ error: "MISTRAL_API_KEY ist nicht hinterlegt." }, 503);

  const userPrompt = "Kennzahlen des Gebiets (JSON):\n" + statsTxt + "\n\nErstelle die Zusammenfassung über das Werkzeug gebietszusammenfassung.";
  // 6000: mistral-large "denkt" vor der Antwort (Test 15.12.2026: ~2.400 Reasoning-
  // + ~1.300 Antwort-Tokens) - mit 2200 brach die Antwort ohne Tool-Call ab.
  const res = await callMistralTool(apiKey, SYSTEM, userPrompt, TOOL, 6000);
  if (res.error) return json({ error: res.error }, 502);
  return json({ report: res.report });
});
