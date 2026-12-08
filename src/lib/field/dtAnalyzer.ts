import * as XLSX from "xlsx";
import JSZip from "jszip";

/**
 * DT Feeder Analyzer — pure, testable core ported faithfully from Immanuel's
 * standalone underground_DT_Feeder_Analyzer.html, plus the v16 additions:
 * per-DT source-file tracking and cross-file duplicate detection.
 *
 * Behaviour kept exactly as the standalone file:
 * - column detection (normalised header, exact match first, then "contains")
 * - feeder = feeder-column value, else the file name without extension
 * - far-out = farther than N km from the feeder's median lat/lon (haversine, R=6371)
 * - duplicate rules: same SLRN, same spot (<= N m), same name (sim == 1, <= 1 km),
 *   similar name (sim >= 0.8, <= 0.3 km), sorted nearest-first
 * - KML palette, placemark format, CSV/txt builders, Google Maps links
 *
 * The standalone file saved through claude.use('downloads'), which does not
 * exist in this app — downloads here are normal blob/anchor downloads.
 */

/** KML colours (aabbggrr), feeder index % 8 — shared with the in-app map. */
export const ANALYZER_COLORS = ["ff2a2aff", "ff1f9bff", "ff3fb23f", "ffe0802a", "ffc23ab5", "ffd6c200", "ff2a8fd6", "ff7a7a7a"];

/** Convert a KML aabbggrr colour to a Leaflet/CSS #rrggbb colour. */
export function kmlColorToHex(aabbggrr: string): string {
  return `#${aabbggrr.slice(6, 8)}${aabbggrr.slice(4, 6)}${aabbggrr.slice(2, 4)}`;
}

export type AnalyzerRow = Record<string, unknown>;

export type AnalyzerDt = {
  name: string;
  slrn: string;
  rating: string;
  kva: number;
  metered: boolean;
  lat: number | null;
  lon: number | null;
  /** The original spreadsheet row, for the KML ExtendedData. */
  row: AnalyzerRow;
  /** v16: the file (inside the zip, or the picked file) this DT came from. */
  sourceFile: string;
};

export type AnalyzerFeeder = {
  name: string;
  files: string[];
  dts: AnalyzerDt[];
  /** Names of DTs farther than the far threshold from the feeder median. */
  far: string[];
  missing: number;
  kva: number;
  metered: number;
};

export type DupSide = { dt: AnalyzerDt; feeder: AnalyzerFeeder; feederIndex: number };

export type AcrossKind = "feeders" | "files" | "feeders + files";

export type AnalyzerDup = {
  a: DupSide;
  b: DupSide;
  /** Distance apart in km. */
  dk: number;
  why: string;
  across: AcrossKind;
};

export const shortFeeder = (n: string) => n.replace(/^.*FDR_/, "FDR_");
export const safeName = (s: string) => s.replace(/[^\w.-]+/g, "_");

const esc = (s: string) =>
  String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** Header normalisation: lowercase, strip non-alphanumerics. */
export const normHeader = (s: string) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");

type HeaderKey = { raw: string; n: string };

/** Exact match first, then "contains", trying the candidate names in order. */
export function findColumn(keys: HeaderKey[], ...opts: string[]): string | null {
  for (const o of opts) {
    const k = keys.find((k) => k.n === o);
    if (k) return k.raw;
  }
  for (const o of opts) {
    const k = keys.find((k) => k.n.includes(o));
    if (k) return k.raw;
  }
  return null;
}

export function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371, r = Math.PI / 180;
  const x = (bLat - aLat) * r, y = (bLon - aLon) * r;
  const h = Math.sin(x / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(y / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Name normalisation for similarity: s/s → substation, cresent → crescent, sub station → ss. */
export const normalizeName = (s: string) =>
  String(s)
    .toLowerCase()
    .replace(/s\/s/g, " substation ")
    .replace(/cresent/g, "crescent")
    .replace(/sub ?station/g, " ss ")
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let p = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const c = [i];
    for (let j = 1; j <= n; j++) c[j] = Math.min(p[j]! + 1, c[j - 1]! + 1, p[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    p = c;
  }
  return p[n]!;
}

export const nameSimilarity = (a: string, b: string) => 1 - levenshtein(a, b) / Math.max(a.length, b.length, 1);

/* ---------- file collection (zip unpacking) ---------- */

export type AnalyzerItem = { name: string; buf: ArrayBuffer };

/** Unzip picked files: skip directories, __MACOSX and ~$ temp files; accept .csv/.xlsx/.xls inside. */
export async function collectAnalyzerFiles(files: File[]): Promise<{ items: AnalyzerItem[]; skipped: string[] }> {
  const items: AnalyzerItem[] = [], skipped: string[] = [];
  for (const f of files) {
    const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
    if (ext === "zip") {
      const z = await JSZip.loadAsync(await f.arrayBuffer());
      for (const [p, e] of Object.entries(z.files)) {
        if (e.dir || p.includes("__MACOSX") || p.split("/").pop()?.startsWith("~$")) continue;
        const x = p.split(".").pop()?.toLowerCase() ?? "";
        if (["csv", "xlsx", "xls"].includes(x)) items.push({ name: p.split("/").pop()!, buf: await e.async("arraybuffer") });
        else skipped.push(p);
      }
    } else if (["csv", "xlsx", "xls"].includes(ext)) {
      items.push({ name: f.name, buf: await f.arrayBuffer() });
    } else {
      skipped.push(f.name);
    }
  }
  return { items, skipped };
}

/**
 * Parse one spreadsheet buffer in the app's parse worker (off the main thread),
 * falling back to main-thread XLSX.read when the worker can't handle it.
 * The worker is given a copy so the original buffer stays usable for the fallback.
 */
export async function parseSpreadsheetBuffer(buffer: ArrayBuffer): Promise<AnalyzerRow[]> {
  try {
    const rows = await new Promise<AnalyzerRow[]>((resolve, reject) => {
      const worker = new Worker(new URL("../parse.worker.ts", import.meta.url), { type: "module" });
      const id = `dt-analyzer-${Math.random().toString(36).slice(2)}`;
      const done = (fn: () => void) => { worker.terminate(); fn(); };
      worker.onmessage = (e: MessageEvent<{ id: string; rows?: AnalyzerRow[]; error?: string }>) => {
        if (e.data.id !== id) return;
        if (e.data.error) done(() => reject(new Error(e.data.error)));
        else done(() => resolve(e.data.rows ?? []));
      };
      worker.onerror = () => done(() => reject(new Error("spreadsheet worker failed")));
      worker.postMessage({ id, buffer: buffer.slice(0) }, [buffer.slice(0)]);
    });
    return rows;
  } catch {
    const wb = XLSX.read(buffer, { type: "array" });
    return XLSX.utils.sheet_to_json<AnalyzerRow>(wb.Sheets[wb.SheetNames[0]!]!, { defval: "" });
  }
}

/* ---------- parsing rows into feeders ---------- */

/**
 * Turn parsed rows from one file into feeder groups. Files that lack the DT
 * Name, Latitude and Longitude columns are rejected with a message naming them.
 */
export function parseAnalyzerItems(items: { name: string; rows: AnalyzerRow[] }[]): { feeders: AnalyzerFeeder[]; bad: string[] } {
  const map = new Map<string, AnalyzerFeeder>();
  const bad: string[] = [];
  for (const it of items) {
    const rows = it.rows;
    if (!rows.length) continue;
    const keys: HeaderKey[] = Object.keys(rows[0]!).map((raw) => ({ raw, n: normHeader(raw) }));
    const cF = findColumn(keys, "11kvfeedername", "feedername");
    const cLat = findColumn(keys, "latitude", "lat");
    const cLon = findColumn(keys, "longitude", "lon", "lng");
    const cN = findColumn(keys, "dtname", "name");
    const cS = findColumn(keys, "dtslrn", "slrn");
    const cR = findColumn(keys, "dtratingkva", "rating");
    const cM = findColumn(keys, "dtmeteringstatus", "metering");
    if (!cLat || !cLon || !cN) {
      bad.push(`${it.name} (needs DT Name, Latitude and Longitude columns)`);
      continue;
    }
    for (const r of rows) {
      const name = String(r[cN] ?? "").trim();
      if (!name && !String(r[cLat] ?? "").trim()) continue;
      const fname = (cF && String(r[cF] ?? "").trim()) || it.name.replace(/\.[^.]+$/, "");
      if (!map.has(fname)) map.set(fname, { name: fname, files: [], dts: [], far: [], missing: 0, kva: 0, metered: 0 });
      const F = map.get(fname)!;
      if (!F.files.includes(it.name)) F.files.push(it.name);
      const lat = parseFloat(String(r[cLat] ?? ""));
      const lon = parseFloat(String(r[cLon] ?? ""));
      const ok = isFinite(lat) && isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
      F.dts.push({
        name: name || "(unnamed)",
        slrn: cS ? String(r[cS] ?? "").trim() : "",
        rating: cR ? String(r[cR] ?? "").trim() : "",
        kva: cR ? parseFloat(String(r[cR] ?? "").replace(/[^0-9.]/g, "")) || 0 : 0,
        metered: cM ? /^metered$/i.test(String(r[cM] ?? "").trim()) : false,
        lat: ok ? lat : null,
        lon: ok ? lon : null,
        row: r,
        sourceFile: it.name,
      });
    }
  }
  const feeders = [...map.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { feeders, bad };
}

/* ---------- analysis: far-out + duplicates ---------- */

const median = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)]! : 0;
};

export function analyzeFeeders(feeders: AnalyzerFeeder[], farKm: number, sameSpotM: number): { feeders: AnalyzerFeeder[]; dups: AnalyzerDup[] } {
  const dm = sameSpotM / 1000;
  const out = feeders.map((F) => {
    const pts = F.dts.filter((d) => d.lat !== null);
    const mla = median(pts.map((d) => d.lat!));
    const mlo = median(pts.map((d) => d.lon!));
    return {
      ...F,
      far: pts.filter((d) => haversineKm(mla, mlo, d.lat!, d.lon!) > farKm).map((d) => d.name),
      missing: F.dts.length - pts.length,
      kva: F.dts.reduce((a, d) => a + d.kva, 0),
      metered: F.dts.filter((d) => d.metered).length,
    };
  });

  const all: { d: AnalyzerDt; F: AnalyzerFeeder; fi: number; n: string }[] = [];
  out.forEach((F, fi) => F.dts.forEach((d) => { if (d.lat !== null) all.push({ d, F, fi, n: normalizeName(d.name) }); }));
  const hasSlrn = (x: AnalyzerDt) => x.slrn && x.slrn !== "/";
  const dups: AnalyzerDup[] = [];
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const a = all[i]!, b = all[j]!;
      const crossFeeder = a.fi !== b.fi;
      const crossFile = a.d.sourceFile !== b.d.sourceFile;
      // Original rule: same-feeder pairs skipped. v16: a pair counts when the
      // DTs are in different feeders OR come from different files.
      if (!crossFeeder && !crossFile) continue;
      const same = hasSlrn(a.d) && a.d.slrn === b.d.slrn;
      if (!same && Math.abs(a.d.lat! - b.d.lat!) > 0.01) continue;
      const dk = haversineKm(a.d.lat!, a.d.lon!, b.d.lat!, b.d.lon!);
      const s = nameSimilarity(a.n, b.n);
      const why: string[] = [];
      if (same) why.push("Same SLRN");
      if (dk <= dm) why.push("Same spot");
      if (s === 1 && dk <= 1) why.push("Same name");
      else if (s >= 0.8 && dk <= 0.3) why.push("Similar name");
      if (why.length) {
        dups.push({
          a: { dt: a.d, feeder: a.F, feederIndex: a.fi },
          b: { dt: b.d, feeder: b.F, feederIndex: b.fi },
          dk,
          why: why.join(", "),
          across: crossFeeder && crossFile ? "feeders + files" : crossFeeder ? "feeders" : "files",
        });
      }
    }
  }
  dups.sort((x, y) => x.dk - y.dk);
  return { feeders: out, dups };
}

/* ---------- KML ---------- */

const kmlStyle = (id: string, c: string) =>
  `<Style id="${id}"><IconStyle><color>${c}</color><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle></Style>`;

const KML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>';

export function kmlPlacemark(d: AnalyzerDt, styleId: string, feederName: string): string {
  const ext = Object.entries(d.row)
    .filter(([, v]) => v !== "" && v !== null && v !== undefined)
    .map(([k, v]) => `<Data name="${esc(k)}"><value>${esc(String(v).trim())}</value></Data>`)
    .join("");
  return `<Placemark><name>${esc(d.name)}</name><styleUrl>#${styleId}</styleUrl><description>${esc([d.slrn, d.rating, feederName].filter(Boolean).join(" | "))}</description><ExtendedData>${ext}</ExtendedData><Point><coordinates>${d.lon},${d.lat},0</coordinates></Point></Placemark>`;
}

/** One KML per feeder (plus the combined file) — the Export all KML (.zip) set. */
export function kmlAllFiles(feeders: AnalyzerFeeder[]): Record<string, string> {
  const styles = feeders.map((f, i) => kmlStyle(`s${i}`, ANALYZER_COLORS[i % ANALYZER_COLORS.length]!)).join("");
  const files: Record<string, string> = {};
  const folders = feeders
    .map((f, i) => {
      const pm = f.dts.filter((d) => d.lat !== null).map((d) => kmlPlacemark(d, `s${i}`, f.name)).join("");
      files[`${safeName(shortFeeder(f.name))}.kml`] = `${KML_HEAD}<name>${esc(f.name)}</name>${kmlStyle(`s${i}`, ANALYZER_COLORS[i % ANALYZER_COLORS.length]!)}${pm}</Document></kml>`;
      return `<Folder><name>${esc(f.name)} (${f.dts.length})</name>${pm}</Folder>`;
    })
    .join("");
  files["ALL_FEEDERS.kml"] = `${KML_HEAD}<name>All feeders</name>${styles}${folders}</Document></kml>`;
  return files;
}

/** Single-feeder KML (the per-feeder KML buttons). */
export function kmlOneFeeder(feeders: AnalyzerFeeder[], i: number): string {
  const f = feeders[i]!;
  return `${KML_HEAD}<name>${esc(f.name)}</name>${kmlStyle(`s${i}`, ANALYZER_COLORS[i % ANALYZER_COLORS.length]!)}${f.dts
    .filter((d) => d.lat !== null)
    .map((d) => kmlPlacemark(d, `s${i}`, f.name))
    .join("")}</Document></kml>`;
}

/** v16: a single-placemark KML for just one DT. */
export function kmlOneDt(dt: AnalyzerDt, feeder: AnalyzerFeeder, feederIndex: number): string {
  const c = ANALYZER_COLORS[feederIndex % ANALYZER_COLORS.length]!;
  return `${KML_HEAD}<name>${esc(dt.name)}</name>${kmlStyle(`s${feederIndex}`, c)}${kmlPlacemark(dt, `s${feederIndex}`, feeder.name)}</Document></kml>`;
}

/** Pair KML: both feeders' full DT lists in folders + a highlighted Matched pair folder. */
export function kmlPair(dup: AnalyzerDup): string {
  const fs = [dup.a, dup.b];
  const st = fs.map((x) => kmlStyle(`s${x.feederIndex}`, ANALYZER_COLORS[x.feederIndex % ANALYZER_COLORS.length]!)).join("");
  const hl = '<Style id="sd"><IconStyle><scale>1.8</scale><color>ffffffff</color><Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon></IconStyle></Style>';
  const fo = fs
    .map(
      (x) =>
        `<Folder><name>${esc(x.feeder.name)} (${x.feeder.dts.length})</name>${x.feeder.dts
          .filter((d) => d.lat !== null)
          .map((d) => kmlPlacemark(d, `s${x.feederIndex}`, x.feeder.name))
          .join("")}</Folder>`,
    )
    .join("");
  const m = fs
    .map((x, i) => kmlPlacemark({ ...x.dt, name: `MATCH ${"AB"[i]}: ${x.dt.name}` }, "sd", x.feeder.name))
    .join("");
  return `${KML_HEAD}<name>Possible duplicate, ${Math.round(dup.dk * 1000)} m apart</name>${st}${hl}${fo}<Folder><name>Matched pair</name>${m}</Folder></Document></kml>`;
}

/* ---------- CSV / txt exports ---------- */

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

export function summaryCsv(feeders: AnalyzerFeeder[]): string {
  const rows: unknown[][] = [["Feeder", "DTs", "Total kVA", "Metered", "No GPS", "Far out", "Source files"]];
  feeders.forEach((f) => rows.push([f.name, f.dts.length, f.kva, f.metered, f.missing, f.far.length, f.files.join("; ")]));
  rows.push(["TOTAL", feeders.reduce((a, f) => a + f.dts.length, 0)]);
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

export function listTxt(feeders: AnalyzerFeeder[]): string {
  return (
    "Total DTs: " +
    feeders.reduce((a, f) => a + f.dts.length, 0) +
    "\n\n" +
    feeders.map((f) => `${f.name} - ${f.dts.length} DTs\n${f.dts.map((d, i) => `${i + 1}. ${d.name}`).join("\n")}`).join("\n\n")
  );
}

/** v16: File A / File B columns and an Across column (feeders / files / feeders + files). */
export function duplicatesCsv(dups: AnalyzerDup[]): string {
  const rows: unknown[][] = [["DT A", "Feeder A", "File A", "DT B", "Feeder B", "File B", "Metres apart", "Why", "Across"]];
  dups.forEach(({ a, b, dk, why, across }) =>
    rows.push([a.dt.name, a.feeder.name, a.dt.sourceFile, b.dt.name, b.feeder.name, b.dt.sourceFile, Math.round(dk * 1000), why, across]),
  );
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

/* ---------- Google Maps links ---------- */

/** A Google Maps URL can only show coordinates, not DT names — names live in the KML. */
export const googleMapsPin = (d: AnalyzerDt) => `https://www.google.com/maps/search/?api=1&query=${d.lat},${d.lon}`;
export const googleMapsDirections = (p: AnalyzerDt, q: AnalyzerDt) =>
  `https://www.google.com/maps/dir/?api=1&origin=${p.lat},${p.lon}&destination=${q.lat},${q.lon}&travelmode=walking`;

/* ---------- downloads (normal blob/anchor, like the rest of the app) ---------- */

export function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadText(filename: string, text: string, type = "text/plain") {
  downloadBlob(filename, new Blob([text], { type }));
}

export async function downloadKmlZip(filename: string, files: Record<string, string>) {
  const z = new JSZip();
  for (const [n, c] of Object.entries(files)) z.file(n, c);
  downloadBlob(filename, await z.generateAsync({ type: "blob" }));
}
