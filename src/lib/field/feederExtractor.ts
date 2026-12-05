/**
 * Feeder Extractor — port of Immanuel's standalone feeder_extractor.html into the app.
 *
 * Takes a source file (.zip/.xlsx/.xls/.csv) with dss_id + feeder_id columns and pulls out
 * feeder/DT rows in the app's lookup shape (FEEDER NAME, FEEDER_ID, AREA, FEEDER_TYPE,
 * DT_NAME, DT_ID, DT_TYPE, STATUS, LONGITUDE, LATITUDE). Rows whose DT_ID is already in
 * the lookup are kept out of the new rows; the preview shows only the new rows.
 *
 * Two deliberate differences from the standalone app:
 * - Cell values are read RAW (numbers stay exact) and turned into clean strings, the way
 *   the app's own lookup upload does — the standalone app's display-text reading could
 *   turn a 12-digit DT ID into scientific notation ("5.09201E+11").
 * - A feeder written once with its DTs listed under it (blank feeder cells) is filled
 *   down, the way the app's lookup upload already does — the standalone app left those
 *   rows with a blank FEEDER_ID.
 *
 * The pure functions here (extract / planDbAdd) are unit-tested; the component in
 * src/components/field/FeederExtractor.tsx stays thin.
 */
import * as XLSX from "xlsx";
import JSZip from "jszip";
import { upsertMany } from "./db";
import type { Model } from "./data";

export const EXTRACTOR_COLUMNS = [
  "FEEDER NAME",
  "FEEDER_ID",
  "AREA",
  "FEEDER_TYPE",
  "DT_NAME",
  "DT_ID",
  "DT_TYPE",
  "STATUS",
  "LONGITUDE",
  "LATITUDE",
] as const;

export type ExtractorRow = Record<string, string>;
/** One source row, keyed by normalised header name (e.g. feederid, dssid). */
export type SourceRow = Record<string, string>;

/** Result column -> source columns to read (normalised names, first non-empty wins). */
const SRC: Record<string, string[]> = {
  FEEDER_ID: ["feederid"],
  AREA: ["areaid"],
  FEEDER_TYPE: ["feedertype"],
  DT_NAME: ["dssname"],
  DT_ID: ["dssid"],
  DT_TYPE: ["dsstype"],
  LONGITUDE: ["longx", "x"],
  LATITUDE: ["laty", "y"],
};
const SRCKEYS = new Set(Object.values(SRC).flat());
const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const OUTN: Record<string, string> = {};
for (const c of EXTRACTOR_COLUMNS) OUTN[norm(c)] = c;

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Turns a raw cell value into a clean string. Numbers stay exact (12-digit DT IDs
 * are integers, never "5.01E+11"), and Excel's text-forcing wrappers are stripped.
 * Same convention as the lookup upload's cellText in UploadsTab.tsx.
 */
export function extractorCellText(v: unknown): string | null {
  if (v == null) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === "number") return Number.isInteger(v) ? v.toFixed(0) : String(v);
  let s = String(v).trim();
  const wrapped = s.match(/^=\s*"(.*)"$/s);
  if (wrapped) s = wrapped[1]!.trim();
  else
    s = s
      .replace(/^'+/, "")
      .replace(/^"+|"+$/g, "")
      .trim();
  return s === "" ? null : s;
}

/** Reads the first sheet of a workbook buffer into rows of strings (header row included). */
export function parseAoa(buf: ArrayBuffer): string[][] {
  const wb = XLSX.read(buf, { type: "array", cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]!];
  if (!ws) return [];
  const raw = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: "" });
  return raw.map((r) => r.map((v) => extractorCellText(v) ?? ""));
}

export type ParsedTable = { name: string; aoa: string[][] };

/**
 * Reads a source file: a zip is unpacked and every spreadsheet inside is combined,
 * a plain spreadsheet/CSV is read as-is. Same skip rules as the standalone app.
 */
export async function readExtractorFile(
  file: File,
  onProgress?: (label: string) => void,
): Promise<ParsedTable[]> {
  const buf = await file.arrayBuffer();
  if (/\.zip$/i.test(file.name)) {
    const z = await JSZip.loadAsync(buf);
    const out: ParsedTable[] = [];
    for (const n of Object.keys(z.files)) {
      const e = z.files[n]!;
      if (e.dir || /__MACOSX|(^|\/)(\.|~\$)/.test(n) || !/\.(xlsx|xls|csv)$/i.test(n)) continue;
      onProgress?.(`Reading ${n}…`);
      out.push({ name: n, aoa: parseAoa(await e.async("arraybuffer")) });
    }
    if (!out.length) throw new Error("No .xlsx, .xls or .csv file found inside the zip.");
    return out;
  }
  return [{ name: file.name, aoa: parseAoa(buf) }];
}

/**
 * Finds the header row (first row within the top 10 with at least `minHits` matching
 * columns); rows come back keyed by normalised header name. Same as the standalone app.
 */
export function toTable(
  aoa: string[][],
  keyFn: (k: string) => boolean,
  minHits: number,
): { heads: string[]; rows: Record<string, string>[] } | null {
  let h = -1;
  for (let i = 0; i < Math.min(aoa.length, 10); i++) {
    if (aoa[i]!.filter((c) => keyFn(norm(c))).length >= minHits) {
      h = i;
      break;
    }
  }
  if (h < 0) return null;
  const heads = aoa[h]!.map((c) => norm(c));
  const rows = aoa
    .slice(h + 1)
    .filter((r) => r.some((c) => String(c).trim() !== ""))
    .map((r) => {
      const o: Record<string, string> = {};
      heads.forEach((k, i) => {
        if (k) o[k] = String(r[i] ?? "").trim();
      });
      return o;
    });
  return { heads, rows };
}

/**
 * Turns parsed tables into source rows. A table needs the feeder_id and dss_id columns
 * to count; anything else is reported in `skipped`. A feeder written once with its DTs
 * listed under it has its feeder cells (feeder_id, area_id, feeder_type) filled down.
 * Row normalisation yields to the UI every 4,000 rows so a large file never freezes the page.
 */
export async function tablesToSourceRows(
  tables: ParsedTable[],
  onProgress?: (label: string) => void,
): Promise<{ rows: SourceRow[]; used: number; skipped: string[] }> {
  const rows: SourceRow[] = [];
  const skipped: string[] = [];
  let used = 0;
  for (const fl of tables) {
    const t = toTable(fl.aoa, (k) => SRCKEYS.has(k), 3);
    if (!t || !t.heads.includes("feederid") || !t.heads.includes("dssid")) {
      skipped.push(fl.name);
      continue;
    }
    used++;
    let cur = { feederid: "", areaid: "", feedertype: "" };
    for (let i = 0; i < t.rows.length; i++) {
      const r = { ...t.rows[i]! };
      for (const k of ["feederid", "areaid", "feedertype"] as const) {
        if (r[k]) cur[k] = r[k]!;
        else r[k] = cur[k];
      }
      rows.push(r);
      if (i % 4000 === 3999) {
        onProgress?.("Preparing the rows…");
        await tick();
      }
    }
  }
  return { rows, used, skipped };
}

/**
 * Reads a lookup file (result columns) into lookup rows. Same as the standalone app:
 * needs the DT_ID column; only result columns are kept.
 */
export function lookupRowsFromTables(tables: ParsedTable[]): ExtractorRow[] {
  const rows: ExtractorRow[] = [];
  for (const fl of tables) {
    const t = toTable(fl.aoa, (k) => k in OUTN, 3);
    if (!t || !t.heads.includes("dtid")) continue;
    for (const r of t.rows) {
      const o: ExtractorRow = {};
      for (const k in r) if (OUTN[k]) o[OUTN[k]] = r[k]!;
      rows.push(o);
    }
  }
  return rows;
}

/** Reads a feeder-name helper file (feeder ID column + feeder name column) into a name map. */
export function helperNamesFromTables(tables: ParsedTable[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const fl of tables) {
    const t = toTable(fl.aoa, (k) => k === "feederid" || k === "feedername", 2);
    if (!t) continue;
    for (const r of t.rows)
      if (r.feederid && r.feedername && !map[r.feederid]) map[r.feederid] = r.feedername;
  }
  return map;
}

/** The saved database as lookup rows (same shape as "Download current data" in the app). */
export function dbLookupRows(m: Pick<Model, "feeders" | "dts" | "feederById">): ExtractorRow[] {
  const rows: ExtractorRow[] = [];
  const byFeeder = new Map<string, typeof m.dts>();
  for (const d of m.dts) byFeeder.set(d.feeder_id, [...(byFeeder.get(d.feeder_id) ?? []), d]);
  for (const f of m.feeders) {
    const list = byFeeder.get(f.feeder_id) ?? [];
    const base = {
      "FEEDER NAME": f.feeder_name,
      FEEDER_ID: f.feeder_id,
      AREA: f.area ?? "",
      FEEDER_TYPE: f.feeder_type ?? "",
    };
    if (!list.length)
      rows.push({ ...base, DT_NAME: "", DT_ID: "", DT_TYPE: "", STATUS: "", LONGITUDE: "", LATITUDE: "" });
    for (const d of list)
      rows.push({
        ...base,
        DT_NAME: d.dt_name ?? "",
        DT_ID: d.dt_id,
        DT_TYPE: (d.dt_type ?? "").toUpperCase(),
        STATUS: d.status,
        LONGITUDE: d.lng != null ? String(d.lng) : "",
        LATITUDE: d.lat != null ? String(d.lat) : "",
      });
  }
  for (const d of m.dts)
    if (!m.feederById.has(d.feeder_id))
      rows.push({
        "FEEDER NAME": "",
        FEEDER_ID: d.feeder_id,
        AREA: "",
        FEEDER_TYPE: "",
        DT_NAME: d.dt_name ?? "",
        DT_ID: d.dt_id,
        DT_TYPE: (d.dt_type ?? "").toUpperCase(),
        STATUS: d.status,
        LONGITUDE: d.lng != null ? String(d.lng) : "",
        LATITUDE: d.lat != null ? String(d.lat) : "",
      });
  return rows;
}

export type ExtractInput = {
  sourceRows: SourceRow[];
  /** Feeder IDs to extract; blank = every feeder in the file. */
  wantedIds?: string[];
  /** Lookup rows from an uploaded file (null = no file). Their rows are kept in the result. */
  lookupRows?: ExtractorRow[] | null;
  /** Feeder names from the helper file, keyed by feeder ID. */
  helperNames?: Record<string, string>;
  /** Saved feeders from the database, used for FEEDER NAME when no file/helper name exists. */
  dbFeeders?: { feeder_id: string; feeder_name: string }[];
  /** DT IDs already in the saved database — only used in "use my saved database" mode. */
  dbDtIds?: Iterable<string>;
};

export type ExtractResult = {
  /** Every mapped source row (duplicate DT IDs merged). */
  generated: ExtractorRow[];
  /** Generated rows whose DT_ID is not already in the lookup — the ones being added. */
  fresh: ExtractorRow[];
  /** Full result for download: lookup rows + fresh rows. */
  all: ExtractorRow[];
  /** The lookup rows that were kept (file rows, or the database rows). */
  lookupRows: ExtractorRow[];
  stats: {
    extracted: number;
    /** Rows already in the lookup; null when there is no lookup at all (same "–" as the standalone app). */
    alreadyInLookup: number | null;
    newRows: number;
    finalRows: number;
    duplicates: number;
  };
  /** Wanted feeder IDs that were not found in the source file. */
  missingIds: string[];
};

export function extractExtractorRows(input: ExtractInput): ExtractResult {
  const want = new Set((input.wantedIds ?? []).map((s) => s.trim()).filter(Boolean));
  const picked = input.sourceRows.filter((r) => !want.size || want.has(r.feederid ?? ""));
  const found = new Set(picked.map((r) => r.feederid ?? ""));
  const missingIds = [...want].filter((x) => !found.has(x));

  // Feeder names: lookup file first, then the saved database, then the helper file —
  // the same order as the standalone app (lookup, then helper), with the database
  // filling in where the file has no name.
  const names: Record<string, string> = {};
  for (const r of input.lookupRows ?? [])
    if (r.FEEDER_ID && r["FEEDER NAME"] && !names[r.FEEDER_ID]) names[r.FEEDER_ID] = r["FEEDER NAME"];
  for (const f of input.dbFeeders ?? [])
    if (f.feeder_id && f.feeder_name && !names[f.feeder_id]) names[f.feeder_id] = f.feeder_name;
  for (const k in input.helperNames ?? {}) if (!names[k]) names[k] = input.helperNames[k]!;

  const seen = new Set<string>();
  const gen: ExtractorRow[] = [];
  let dup = 0;
  for (const r of picked) {
    const o: ExtractorRow = {};
    for (const c in SRC) o[c] = SRC[c].map((k) => r[k]).find((v) => v) || "";
    o["FEEDER NAME"] = names[o.FEEDER_ID] || "";
    o.STATUS = "";
    o.DT_TYPE = (o.DT_TYPE || "").toUpperCase();
    if (o.DT_ID && seen.has(o.DT_ID)) {
      dup++;
      continue;
    }
    if (o.DT_ID) seen.add(o.DT_ID);
    gen.push(o);
  }

  const have = new Set<string>([...(input.dbDtIds ?? [])]);
  if (input.lookupRows) for (const r of input.lookupRows) if (r.DT_ID) have.add(r.DT_ID);
  const fresh = gen.filter((o) => !o.DT_ID || !have.has(o.DT_ID));
  const lookupRows = (input.lookupRows ?? []).map((r) => ({
    ...r,
    DT_TYPE: String(r.DT_TYPE || "").toUpperCase(),
  }));
  const all = lookupRows.concat(fresh);
  const hasLookup = !!input.lookupRows || input.dbDtIds !== undefined;
  return {
    generated: gen,
    fresh,
    all,
    lookupRows,
    stats: {
      extracted: gen.length,
      alreadyInLookup: hasLookup ? gen.length - fresh.length : null,
      newRows: fresh.length,
      finalRows: all.length,
      duplicates: dup,
    },
    missingIds,
  };
}

export type DbAddPlan = {
  /** Feeders that do not exist in the database yet and will be created. */
  feeders: { feeder_id: string; feeder_name: string; area: string | null; feeder_type: string | null }[];
  /** New DTs, always created unassigned — the extractor never completes or assigns a DT. */
  dts: {
    dt_id: string;
    feeder_id: string;
    dt_name: string | null;
    dt_type: string | null;
    status: "unassigned";
    lat?: number;
    lng?: number;
  }[];
  /** Fresh rows whose DT is already in the database — never touched, never overwritten. */
  skippedExisting: number;
  /** Fresh rows with no DT_ID — nothing can be created from them. */
  skippedNoDt: number;
  /** Fresh rows with a DT_ID but no feeder — a DT cannot be saved without a feeder. */
  skippedNoFeeder: number;
};

/**
 * Plans the database write for the new rows. Only genuinely new feeders and DTs are
 * in the plan: a DT already in the database is never overwritten and its saved status
 * (assigned / completed / problematic) is never touched, and existing allocations are
 * kept because nothing about them is written at all.
 */
export function planDbAdd(fresh: ExtractorRow[], m: Pick<Model, "feederById" | "dtById">): DbAddPlan {
  const feeders = new Map<string, DbAddPlan["feeders"][number]>();
  const dts: DbAddPlan["dts"] = [];
  let skippedExisting = 0;
  let skippedNoDt = 0;
  let skippedNoFeeder = 0;
  for (const r of fresh) {
    if (!r.DT_ID) {
      skippedNoDt++;
      continue;
    }
    if (m.dtById.has(r.DT_ID)) {
      skippedExisting++;
      continue;
    }
    if (!r.FEEDER_ID) {
      skippedNoFeeder++;
      continue;
    }
    if (!m.feederById.has(r.FEEDER_ID) && !feeders.has(r.FEEDER_ID))
      feeders.set(r.FEEDER_ID, {
        feeder_id: r.FEEDER_ID,
        feeder_name: r["FEEDER NAME"] || r.FEEDER_ID,
        area: r.AREA || null,
        feeder_type: r.FEEDER_TYPE || null,
      });
    const dt: DbAddPlan["dts"][number] = {
      dt_id: r.DT_ID,
      feeder_id: r.FEEDER_ID,
      dt_name: r.DT_NAME || null,
      dt_type: r.DT_TYPE || null,
      status: "unassigned",
    };
    const lng = Number(r.LONGITUDE);
    const lat = Number(r.LATITUDE);
    if (
      r.LONGITUDE !== "" &&
      r.LATITUDE !== "" &&
      isFinite(lng) &&
      isFinite(lat) &&
      Math.abs(lat) <= 90 &&
      Math.abs(lng) <= 180 &&
      !(lat === 0 && lng === 0)
    ) {
      dt.lat = lat;
      dt.lng = lng;
    }
    dts.push(dt);
  }
  return { feeders: [...feeders.values()], dts, skippedExisting, skippedNoDt, skippedNoFeeder };
}

/**
 * Writes the plan through the app's normal data layer (upsertMany, the same batched
 * merge-upsert the lookup upload uses), so the rows land in Firestore, not only in memory.
 */
export async function addExtractorRowsToDb(
  plan: DbAddPlan,
  onProgress?: (label: string, done: number, total: number) => void,
): Promise<{ feedersCreated: number; dtsAdded: number }> {
  if (plan.feeders.length)
    await upsertMany("feeders", plan.feeders, (r) => r.feeder_id, (d, t) =>
      onProgress?.("Saving feeders", d, t),
    );
  if (plan.dts.length)
    await upsertMany("dts", plan.dts, (r) => r.dt_id, (d, t) => onProgress?.("Saving DTs", d, t));
  return { feedersCreated: plan.feeders.length, dtsAdded: plan.dts.length };
}

/** Same download name as the standalone app: feeders_<ids|all|N_feeders>_<YYYY-MM-DD>. */
export function extractorFileName(wantedIds: string[]): string {
  const ids = wantedIds.map((s) => s.trim()).filter(Boolean);
  return (
    "feeders_" +
    (ids.length && ids.length <= 3 ? ids.join("_") : ids.length ? ids.length + "_feeders" : "all") +
    "_" +
    new Date().toISOString().slice(0, 10)
  );
}

export function rowsToAoa(rows: ExtractorRow[]): string[][] {
  return [
    [...EXTRACTOR_COLUMNS],
    ...rows.map((r) => EXTRACTOR_COLUMNS.map((c) => r[c] ?? "")),
  ];
}

export function rowsToCsv(rows: ExtractorRow[]): string {
  return XLSX.utils.sheet_to_csv(XLSX.utils.aoa_to_sheet(rowsToAoa(rows)));
}
