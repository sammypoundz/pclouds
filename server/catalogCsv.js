export function parseCatalogCsv(input) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        cell += character;
      }
    } else if (character === '"' && cell.length === 0) {
      quoted = true;
    } else if (character === ",") {
      row.push(cell);
      cell = "";
    } else if (character === "\n") {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += character;
    }
  }
  if (quoted) return { error: "CSV contains an unclosed quoted field" };
  if (cell.length || row.length) {
    row.push(cell.replace(/\r$/, ""));
    rows.push(row);
  }
  if (rows.length < 2) return { error: "CSV must include a header and at least one product" };
  if (rows.length > 1001) return { error: "CSV import is limited to 1000 products at a time" };
  const headers = rows[0].map((header) => header.trim().toLowerCase().replace(/[^a-z0-9]/g, ""));
  if (new Set(headers).size !== headers.length) return { error: "CSV headers must be unique" };
  return { headers, rows: rows.slice(1).filter((values) => values.some((value) => value.trim())) };
}

export function csvCell(value) {
  const text = value === undefined || value === null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function catalogCsvValue(headers, values, aliases) {
  const index = headers.findIndex((header) => aliases.includes(header));
  return index < 0 ? "" : (values[index] || "").trim();
}

export function normalizeCatalogSlug(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

export function normalizeCatalogPricingModel(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (["fixed", "subscription", "usage-based", "per-unit", "per-server", "quote-based"].includes(raw)) return raw;
  if (/\bquote\b|\bcontact\b|\bcustom pricing\b/.test(raw)) return "quote-based";
  if (/\bper[-\s]?server\b/.test(raw)) return "per-server";
  if (/\bper[-\s]?unit\b/.test(raw)) return "per-unit";
  if (/\busage\b|\btransaction\b|\binterchange\b|\bprocessing fee\b|\bhourly\b/.test(raw)) return "usage-based";
  if (/\bsubscription\b|\blicen[cs]e\b|\bannual\b|\bcertificate\b|\btier\b|\btrial\b/.test(raw)) return "subscription";
  if (raw === "free") return "fixed";
  return "quote-based";
}
