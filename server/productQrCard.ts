import { z } from "zod";

export const cardLabels = {
  vial: "Vial",
  concentration: "Protokoll",
  cartridge: "Plug & Play Patrone",
  units: "Einheiten",
  application: "Anwendung",
  purpose: "Verwendung",
} as const;
type Key = keyof typeof cardLabels;
const keys = Object.keys(cardLabels) as Key[];
const field = z.string().max(20000).optional();
export const fieldsSchema = z.object({
  vial: field, concentration: field, cartridge: field,
  units: field, application: field, purpose: field,
}).strict();
type Fields = z.infer<typeof fieldsSchema>;

function permitted(name: string, category: string): Key[] {
  const common: Key[] = ["units", "application", "purpose"];
  if (/\bP\s*&\s*P\b/i.test(name)) return ["cartridge", ...common];
  if (/kapseln?|tablett|serum|wasser|zubehör|peptidpen|spray/i.test(name + " " + category)) return common;
  return ["vial", "concentration", ...common];
}

export function selectCard(name: string, category: string, stored: Fields | null, protocol: string, note: string) {
  const available = permitted(name, category);
  const lines = protocol.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const notes = note.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const vial = lines[0]?.match(/^\*\*Vial:\*\* (.+?) \/ (.+)$/);
  const pen = lines[1]?.match(/^\*\*Plug&Play Patrone:\*\* (.+)$/);
  const units = lines.at(-1);
  const known = Boolean(vial && (lines.length === 2 || (lines.length === 3 && pen))
    && units?.startsWith("Alle Einheiten") && notes.length >= 2 && /^nur zu forschungszwecken\.?$/i.test(notes[1]));
  let source: Fields = stored || {};
  if (!stored && known && vial) {
    source = { vial: vial[1], concentration: vial[2], cartridge: pen?.[1], units,
      application: [notes[0], ...notes.slice(2)].join("\n"), purpose: notes[1] };
  }
  const fields: Fields = {};
  for (const key of available) fields[key] = source[key] || "";
  return { fields, available, showOriginal: !known && Boolean(protocol || note) };
}

export function escapeHtml(text: unknown): string {
  return String(text ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const symbols: Record<string, string> = {
  flask: '<path d="M9 3h6m-5 0v7l-6 9a1.2 1.2 0 0 0 1 2h14a1.2 1.2 0 0 0 1-2l-6-9V3M7 16h10"/>',
  units: '<path d="m3 16 13-13 5 5L8 21zM8 12l2 2m1-5 2 2m1-5 2 2"/>',
  application: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18m-14 4h3m2 0h3"/>',
  purpose: '<path d="m7 4 5-2 5 3-1 6-5 2-5-3zM11 13l1 5 5 3 5-3-1-6-5-1"/>',
};
function icon(key: string) {
  return symbols[key] ? `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${symbols[key]}</svg>` : "";
}

export function labCard(name: string, strength: string, batch: string, fields: Fields, assetRoot: string, template = false, batchMeasurement = "") {
  const root = escapeHtml(assetRoot);
  const row = (key: Key) => {
    const value = fields[key] || "";
    if (!template && !value.trim()) return "";
    return `<div class="row" data-field="${key}"${value.trim() ? "" : " hidden"}><b>${icon(key)}${cardLabels[key]}</b><span>${escapeHtml(value)}</span></div>`;
  };
  const group = (start: number, end: number, title: string) => {
    const groupKeys = keys.slice(start, end);
    const any = groupKeys.some(key => fields[key]?.trim());
    if (!template && !any) return "";
    return `<section class="${title ? "panel" : "more"}" data-group${any ? "" : " hidden"}>${title ? `<h2>${icon("flask")}Protokoll</h2>` : ""}${groupKeys.map(row).join("")}</section>`;
  };
  const ruo = /^nur zu forschungszwecken\.?$/i.test(fields.purpose?.trim() || "");
  return `<article class="card"><header class="hero"><img class="helix" alt="" src="${root}/helix.svg"><img class="brand" alt="369 Research" src="${root}/brand.png">
    ${template || ruo ? `<p class="eyebrow" data-ruo${ruo ? "" : " hidden"}>RESEARCH COMPOUND &nbsp; | &nbsp; RUO</p>` : ""}
    <h1 class="product-name">${escapeHtml(name)}</h1>${strength ? `<p class="strength">${escapeHtml(strength)}</p>` : ""}
    <p class="batch" data-batch${batch ? "" : " hidden"}>Batch <strong>${escapeHtml(batch)}</strong></p>${batch && batchMeasurement ? `<p class="batch-measurement">Labor-Mittelwert <strong>${escapeHtml(batchMeasurement)}</strong></p>` : ""}</header>
    ${group(0, 3, "Protokoll")}${group(3, 6, "")}
    ${template || ruo ? `<footer data-ruo${ruo ? "" : " hidden"}><strong>RUO</strong> <span>Not for human use</span></footer>` : ""}</article>`;
}
