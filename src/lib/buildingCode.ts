import JSZip from "jszip";
import { findColumn, haversineKm, normHeader, type AnalyzerRow } from "@/lib/field/dtAnalyzer";

/**
 * Building Code Analyzer — pure, testable core.
 *
 * Cross-references field work rows (username, entered building_code,
 * coordinates) against a building-footprint shapefile: a point is correct
 * only when it falls inside the boundary of the building whose code was
 * typed. Everything runs locally in the browser on uploaded files — no
 * cloud reads or writes, so no Firebase rules are involved.
 *
 * The shapefile is parsed with a small hand-written SHP/DBF reader (no new
 * dependency). The real AEDC footprint file has 227,902 polygons /
 * 1.54M points, so coordinates live in one Float64Array, lookups go through
 * a spatial grid, and the map only ever draws polygons near the work points
 * or inside the viewport.
 */

export type ProgressFn = (fraction: number, label: string) => void;

const yieldUi = () => new Promise<void>((r) => setTimeout(r, 0));

/* ---------- code normalisation ---------- */

/**
 * Normalise a building code for matching: trim, uppercase, and ignore
 * whitespace entirely. Staff type codes like "HLDVCJHH07" or "HlDVCjHH07"
 * for the building the shapefile calls "HLDVC JHH07" — those are the same
 * building, just typed sloppily, so they match and get flagged as fixed.
 * A copy-paste error like "HLDVG JHGW3 region_id" still does not match.
 */
export const normalizeCode = (s: string) => String(s ?? "").trim().toUpperCase().replace(/\s+/g, "");

/* ---------- the parsed building set ---------- */

export type BuildingSet = {
  /** Number of polygon records. */
  count: number;
  /** Canonical building code per record, as written in the DBF (trimmed). */
  codes: string[];
  /** Record bounding boxes: count × [minLon, minLat, maxLon, maxLat]. */
  bbox: Float64Array;
  /** All ring points, lon/lat interleaved. */
  coords: Float64Array;
  /** Per ring: index of its first point in coords/2 units. */
  ringStart: Int32Array;
  /** Per ring: number of points. */
  ringLen: Int32Array;
  /** Per ring: signed area < 0 means an outer ring (ESRI winding). */
  ringOuter: Uint8Array;
  /** Per record: first ring index / ring count. */
  recRingStart: Int32Array;
  recRingCount: Int32Array;
  /** Normalised code → record indices (a code can sit on several polygons). */
  byCode: Map<string, number[]>;
  /** Exact trimmed code → record indices (strict matching). */
  byCodeExact: Map<string, number[]>;
  /** Spatial grid: "cx,cy" → record indices whose bbox touches the cell. */
  grid: Map<string, number[]>;
  cellDeg: number;
  /** [minLon, minLat, maxLon, maxLat] of the whole shapefile. */
  extent: [number, number, number, number];
  uniqueCodes: number;
  /** Wall-clock parse time, for the honest stats line. */
  parseMs: number;
  sourceName: string;
};

const cellKey = (cx: number, cy: number) => `${cx},${cy}`;

/* ---------- SHP parsing ---------- */

type ShpScan = {
  count: number;
  totalPoints: number;
  totalRings: number;
  /** Byte offset of each record's content. */
  offsets: Int32Array;
  extent: [number, number, number, number];
};

/** First pass: walk record headers only, counting points/rings. */
function scanShp(view: DataView): ShpScan {
  if (view.byteLength < 100 || view.getInt32(0, false) !== 9994) {
    throw new Error("That .shp file does not look like a shapefile (bad header).");
  }
  const shapeType = view.getInt32(32, true);
  if (shapeType !== 5) {
    throw new Error(`That shapefile holds shape type ${shapeType}, not polygons (type 5) — building footprints must be polygons.`);
  }
  const extent: [number, number, number, number] = [
    view.getFloat64(36, true), view.getFloat64(44, true),
    view.getFloat64(52, true), view.getFloat64(60, true),
  ];
  const offsets: number[] = [];
  let totalPoints = 0, totalRings = 0;
  let off = 100;
  while (off + 8 <= view.byteLength) {
    const contentWords = view.getInt32(off + 4, false);
    const contentStart = off + 8;
    const type = view.getInt32(contentStart, true);
    offsets.push(contentStart);
    if (type === 5) {
      totalRings += view.getInt32(contentStart + 36, true);
      totalPoints += view.getInt32(contentStart + 40, true);
    }
    off = contentStart + contentWords * 2;
  }
  return { count: offsets.length, totalPoints, totalRings, offsets: Int32Array.from(offsets), extent };
}

/* ---------- DBF parsing ---------- */

type DbfInfo = {
  numRecords: number;
  headerLen: number;
  recordLen: number;
  codeField: { name: string; offset: number; length: number };
};

/** Read the DBF header and locate the building-code column. */
function scanDbf(view: DataView): DbfInfo {
  if (view.byteLength < 32) throw new Error("That .dbf file is too small to be a shapefile attribute table.");
  const numRecords = view.getUint32(4, true);
  const headerLen = view.getUint16(8, true);
  const recordLen = view.getUint16(10, true);
  const fields: { name: string; type: string; offset: number; length: number }[] = [];
  let offset = 1; // deletion flag
  for (let p = 32; p + 32 <= view.byteLength && view.getUint8(p) !== 0x0d; p += 32) {
    let name = "";
    for (let i = 0; i < 11; i++) {
      const c = view.getUint8(p + i);
      if (!c) break;
      name += String.fromCharCode(c);
    }
    const type = String.fromCharCode(view.getUint8(p + 11));
    const length = view.getUint8(p + 16);
    fields.push({ name: name.trim(), type, offset, length });
    offset += length;
  }
  if (!fields.length) throw new Error("That .dbf file has no attribute columns.");
  const charFields = fields.filter((f) => f.type === "C");
  const pick =
    charFields.find((f) => f.name.toLowerCase() === "nac") ??
    charFields.find((f) => /building|code|nac/i.test(f.name)) ??
    charFields[0] ??
    fields[0]!;
  return { numRecords, headerLen, recordLen, codeField: pick };
}

/**
 * Parse a .shp + .dbf pair into a BuildingSet. Chunked with progress so a
 * 228k-polygon file never freezes the page.
 */
export async function parseBuildingShapefile(
  shpBuf: ArrayBuffer,
  dbfBuf: ArrayBuffer,
  sourceName: string,
  onProgress?: ProgressFn,
): Promise<BuildingSet> {
  const t0 = performance.now();
  const shp = new DataView(shpBuf);
  const dbf = new DataView(dbfBuf);
  const scan = scanShp(shp);
  const info = scanDbf(dbf);
  if (info.numRecords !== scan.count) {
    throw new Error(
      `The .shp has ${scan.count.toLocaleString()} polygons but the .dbf has ${info.numRecords.toLocaleString()} rows — they are not a matching pair.`,
    );
  }
  const { count } = scan;
  const bbox = new Float64Array(count * 4);
  const coords = new Float64Array(scan.totalPoints * 2);
  const ringStart = new Int32Array(scan.totalRings);
  const ringLen = new Int32Array(scan.totalRings);
  const ringOuter = new Uint8Array(scan.totalRings);
  const recRingStart = new Int32Array(count);
  const recRingCount = new Int32Array(count);

  let pointCursor = 0;
  let ringCursor = 0;
  const CHUNK = 20000;
  for (let i = 0; i < count; i++) {
    const cs = scan.offsets[i]!;
    const type = shp.getInt32(cs, true);
    recRingStart[i] = ringCursor;
    if (type === 5) {
      bbox[i * 4] = shp.getFloat64(cs + 4, true);
      bbox[i * 4 + 1] = shp.getFloat64(cs + 12, true);
      bbox[i * 4 + 2] = shp.getFloat64(cs + 20, true);
      bbox[i * 4 + 3] = shp.getFloat64(cs + 28, true);
      const numParts = shp.getInt32(cs + 36, true);
      const numPoints = shp.getInt32(cs + 40, true);
      const partsAt = cs + 44;
      const pointsAt = partsAt + numParts * 4;
      recRingCount[i] = numParts;
      for (let p = 0; p < numParts; p++) {
        const start = shp.getInt32(partsAt + p * 4, true);
        const end = p + 1 < numParts ? shp.getInt32(partsAt + (p + 1) * 4, true) : numPoints;
        ringStart[ringCursor] = pointCursor + start;
        ringLen[ringCursor] = end - start;
        // Signed area decides outer ring vs hole (ESRI: outer rings wind
        // clockwise, so their signed area in lon/lat is negative).
        let area = 0;
        for (let k = start; k < end - 1; k++) {
          const x1 = shp.getFloat64(pointsAt + k * 16, true);
          const y1 = shp.getFloat64(pointsAt + k * 16 + 8, true);
          const x2 = shp.getFloat64(pointsAt + (k + 1) * 16, true);
          const y2 = shp.getFloat64(pointsAt + (k + 1) * 16 + 8, true);
          area += x1 * y2 - x2 * y1;
        }
        ringOuter[ringCursor] = area < 0 ? 1 : 0;
        ringCursor++;
      }
      // Copy the points. DataView doubles are little-endian in the file;
      // read them one by one (1.54M points — still fast).
      for (let k = 0; k < numPoints; k++) {
        coords[(pointCursor + k) * 2] = shp.getFloat64(pointsAt + k * 16, true);
        coords[(pointCursor + k) * 2 + 1] = shp.getFloat64(pointsAt + k * 16 + 8, true);
      }
      pointCursor += numPoints;
    }
    if (onProgress && i % CHUNK === CHUNK - 1) {
      onProgress(0.05 + 0.55 * (i / count), `Reading building polygons… ${Math.round((i / count) * 100)}%`);
      await yieldUi();
    }
  }

  // Building codes from the DBF (only the code column is decoded).
  const decoder = new TextDecoder("utf-8");
  const codes = new Array<string>(count);
  const intern = new Map<string, string>();
  const { offset: codeOff, length: codeLen } = info.codeField;
  const dbfBytes = new Uint8Array(dbfBuf);
  for (let i = 0; i < count; i++) {
    const at = info.headerLen + i * info.recordLen + codeOff;
    let code = decoder.decode(dbfBytes.subarray(at, at + codeLen)).trim();
    const seen = intern.get(code);
    if (seen !== undefined) code = seen;
    else intern.set(code, code);
    codes[i] = code;
    if (onProgress && i % CHUNK === CHUNK - 1) {
      onProgress(0.6 + 0.2 * (i / count), `Reading building codes… ${Math.round((i / count) * 100)}%`);
      await yieldUi();
    }
  }

  // Code lookups + spatial grid.
  const byCode = new Map<string, number[]>();
  const byCodeExact = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const code = codes[i]!;
    if (!code) continue;
    const norm = normalizeCode(code);
    const a = byCode.get(norm);
    if (a) a.push(i); else byCode.set(norm, [i]);
    const b = byCodeExact.get(code);
    if (b) b.push(i); else byCodeExact.set(code, [i]);
  }
  const [minX, minY, maxX, maxY] = scan.extent;
  const areaDeg = Math.max((maxX - minX) * (maxY - minY), 1e-9);
  const cellDeg = Math.min(0.01, Math.max(0.0002, Math.sqrt(areaDeg / Math.max(count / 8, 1))));
  const grid = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    if (!recRingCount[i]) continue;
    const cx0 = Math.floor(bbox[i * 4]! / cellDeg), cx1 = Math.floor(bbox[i * 4 + 2]! / cellDeg);
    const cy0 = Math.floor(bbox[i * 4 + 1]! / cellDeg), cy1 = Math.floor(bbox[i * 4 + 3]! / cellDeg);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = cellKey(cx, cy);
        const cell = grid.get(key);
        if (cell) cell.push(i); else grid.set(key, [i]);
      }
    }
    if (onProgress && i % CHUNK === CHUNK - 1) {
      onProgress(0.8 + 0.2 * (i / count), "Indexing buildings…");
      await yieldUi();
    }
  }
  onProgress?.(1, "Buildings ready");
  return {
    count, codes, bbox, coords, ringStart, ringLen, ringOuter,
    recRingStart, recRingCount, byCode, byCodeExact, grid, cellDeg,
    extent: scan.extent, uniqueCodes: byCodeExact.size,
    parseMs: performance.now() - t0, sourceName,
  };
}

/**
 * Load a building shapefile from picked files: a .zip holding .shp + .dbf,
 * or the .shp and .dbf picked together. Nothing is stored anywhere.
 */
export async function loadBuildingShapefile(files: File[], onProgress?: ProgressFn): Promise<BuildingSet> {
  let shpBuf: ArrayBuffer | null = null;
  let dbfBuf: ArrayBuffer | null = null;
  let sourceName = "";
  const ext = (n: string) => n.split(".").pop()?.toLowerCase() ?? "";

  for (const f of files) {
    if (ext(f.name) === "shp") { shpBuf = await f.arrayBuffer(); sourceName = f.name; }
    if (ext(f.name) === "dbf") dbfBuf = await f.arrayBuffer();
  }
  if (!shpBuf || !dbfBuf) {
    const zipFile = files.find((f) => ext(f.name) === "zip");
    if (zipFile) {
      onProgress?.(0.02, "Unzipping the shapefile…");
      const zip = await JSZip.loadAsync(await zipFile.arrayBuffer());
      const entries = Object.values(zip.files).filter((e) => !e.dir && !e.name.includes("__MACOSX"));
      const shps = entries.filter((e) => ext(e.name) === "shp");
      if (!shps.length) throw new Error("That zip has no .shp file inside it.");
      // Largest .shp wins; its .dbf is the one with the same base name.
      const sizes = await Promise.all(shps.map(async (e) => (await e.async("arraybuffer")).byteLength));
      const best = shps[sizes.indexOf(Math.max(...sizes))]!;
      const base = best.name.replace(/\.shp$/i, "").toLowerCase();
      const dbfEntry =
        entries.find((e) => e.name.replace(/\.dbf$/i, "").toLowerCase() === base && ext(e.name) === "dbf") ??
        entries.find((e) => ext(e.name) === "dbf");
      if (!dbfEntry) throw new Error("That zip has a .shp but no matching .dbf — both are needed (the .dbf holds the building codes).");
      shpBuf = await best.async("arraybuffer");
      dbfBuf = await dbfEntry.async("arraybuffer");
      sourceName = zipFile.name;
    }
  }
  if (!shpBuf || !dbfBuf) {
    throw new Error("Pick the shapefile zip, or the .shp and .dbf files together.");
  }
  return parseBuildingShapefile(shpBuf, dbfBuf, sourceName, onProgress);
}

/* ---------- geometry ---------- */

/** Point-in-polygon for one record (even-odd across rings, so holes work).
 *  A point exactly on the boundary counts as NOT inside, matching the
 *  strict "falls inside the boundary" test. */
export function pointInRecord(set: BuildingSet, rec: number, x: number, y: number): boolean {
  const b = rec * 4;
  if (x < set.bbox[b]! || x > set.bbox[b + 2]! || y < set.bbox[b + 1]! || y > set.bbox[b + 3]!) return false;
  let inside = false;
  const r0 = set.recRingStart[rec]!, rN = set.recRingCount[rec]!;
  for (let r = r0; r < r0 + rN; r++) {
    const start = set.ringStart[r]!, len = set.ringLen[r]!;
    for (let k = 0; k < len; k++) {
      const k2 = k + 1 < len ? k + 1 : 0;
      const x1 = set.coords[(start + k) * 2]!, y1 = set.coords[(start + k) * 2 + 1]!;
      const x2 = set.coords[(start + k2) * 2]!, y2 = set.coords[(start + k2) * 2 + 1]!;
      // On the boundary → not inside.
      const cross = (x - x1) * (y2 - y1) - (y - y1) * (x2 - x1);
      if (
        Math.abs(cross) < 1e-14 &&
        x >= Math.min(x1, x2) - 1e-12 && x <= Math.max(x1, x2) + 1e-12 &&
        y >= Math.min(y1, y2) - 1e-12 && y <= Math.max(y1, y2) + 1e-12
      ) return false;
      if ((y1 > y) !== (y2 > y)) {
        const xInt = x1 + ((y - y1) * (x2 - x1)) / (y2 - y1);
        if (x < xInt) inside = !inside;
      }
    }
  }
  return inside;
}

/** Nearest point on a record's outer boundary, and its distance in metres.
 *  Nearest is found in degree space, then measured with the haversine —
 *  the same method as the reference analysis, so distances agree. */
export function distanceToRecord(
  set: BuildingSet, rec: number, x: number, y: number,
): { distM: number; nearLon: number; nearLat: number } {
  let bestD2 = Infinity, nearLon = x, nearLat = y;
  const r0 = set.recRingStart[rec]!, rN = set.recRingCount[rec]!;
  const anyOuter = (() => {
    for (let r = r0; r < r0 + rN; r++) if (set.ringOuter[r]) return true;
    return false;
  })();
  for (let r = r0; r < r0 + rN; r++) {
    if (anyOuter && !set.ringOuter[r]) continue;
    const start = set.ringStart[r]!, len = set.ringLen[r]!;
    for (let k = 0; k < len; k++) {
      const k2 = k + 1 < len ? k + 1 : 0;
      const x1 = set.coords[(start + k) * 2]!, y1 = set.coords[(start + k) * 2 + 1]!;
      const x2 = set.coords[(start + k2) * 2]!, y2 = set.coords[(start + k2) * 2 + 1]!;
      const dx = x2 - x1, dy = y2 - y1;
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((x - x1) * dx + (y - y1) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const px = x1 + t * dx, py = y1 + t * dy;
      const d2 = (x - px) ** 2 + (y - py) ** 2;
      if (d2 < bestD2) { bestD2 = d2; nearLon = px; nearLat = py; }
    }
  }
  return { distM: haversineKm(y, x, nearLat, nearLon) * 1000, nearLon, nearLat };
}

/** Records whose polygon actually contains the point (usually 0 or 1). */
export function recordsAtPoint(set: BuildingSet, x: number, y: number): number[] {
  const cell = set.grid.get(cellKey(Math.floor(x / set.cellDeg), Math.floor(y / set.cellDeg)));
  if (!cell) return [];
  return cell.filter((rec) => pointInRecord(set, rec, x, y));
}

/** Records whose bbox intersects the given box, capped for rendering. */
export function recordsInBbox(
  set: BuildingSet, minX: number, minY: number, maxX: number, maxY: number, cap: number,
): { indices: number[]; truncated: boolean } {
  const seen = new Set<number>();
  const cx0 = Math.floor(minX / set.cellDeg), cx1 = Math.floor(maxX / set.cellDeg);
  const cy0 = Math.floor(minY / set.cellDeg), cy1 = Math.floor(maxY / set.cellDeg);
  let truncated = false;
  outer: for (let cx = cx0; cx <= cx1; cx++) {
    for (let cy = cy0; cy <= cy1; cy++) {
      const cell = set.grid.get(cellKey(cx, cy));
      if (!cell) continue;
      for (const rec of cell) {
        if (seen.has(rec)) continue;
        const b = rec * 4;
        if (set.bbox[b + 2]! < minX || set.bbox[b]! > maxX || set.bbox[b + 3]! < minY || set.bbox[b + 1]! > maxY) continue;
        seen.add(rec);
        if (seen.size >= cap) { truncated = true; break outer; }
      }
    }
  }
  return { indices: [...seen], truncated };
}

/** Ring coordinates for one record as [lat, lon] pairs per ring (Leaflet order). */
export function recordLatLngs(set: BuildingSet, rec: number): [number, number][][] {
  const rings: [number, number][][] = [];
  const r0 = set.recRingStart[rec]!, rN = set.recRingCount[rec]!;
  for (let r = r0; r < r0 + rN; r++) {
    const start = set.ringStart[r]!, len = set.ringLen[r]!;
    const ring: [number, number][] = [];
    for (let k = 0; k < len; k++) {
      ring.push([set.coords[(start + k) * 2 + 1]!, set.coords[(start + k) * 2]!]);
    }
    rings.push(ring);
  }
  return rings;
}

/** Label anchor for a record: centre of its bounding box. */
export function recordCentre(set: BuildingSet, rec: number): [number, number] {
  const b = rec * 4;
  return [(set.bbox[b + 1]! + set.bbox[b + 3]!) / 2, (set.bbox[b]! + set.bbox[b + 2]!) / 2];
}

/* ---------- work rows ---------- */

export type WorkRow = {
  rowIndex: number;
  username: string;
  /** Building code exactly as typed (trimmed). */
  enteredCode: string;
  lon: number | null;
  lat: number | null;
  dtId: string;
  feeder: string;
  time: string;
  customer: string;
  /** Customer number (customer_no) — flows in a pattern across buildings. */
  customerNo: number | null;
  raw: AnalyzerRow;
};

export type DetectedColumns = {
  username: string | null;
  buildingCode: string | null;
  lon: string | null;
  lat: string | null;
  dtId: string | null;
  feeder: string | null;
  time: string | null;
  customer: string | null;
  customerNo: string | null;
};

/** Excel serial / Date / string → readable time text. */
export function formatWorkTime(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : v.toLocaleString();
  if (typeof v === "number" && v > 20000 && v < 90000) {
    // Excel serial date (days since 1899-12-30).
    const d = new Date(Math.round((v - 25569) * 86400 * 1000));
    return isNaN(d.getTime()) ? String(v) : d.toLocaleString();
  }
  return String(v).trim();
}

/** Detect the work columns and turn spreadsheet rows into WorkRows. */
export function parseWorkRows(rows: AnalyzerRow[]): { work: WorkRow[]; detected: DetectedColumns; error?: string } {
  const detected: DetectedColumns = {
    username: null, buildingCode: null, lon: null, lat: null,
    dtId: null, feeder: null, time: null, customer: null, customerNo: null,
  };
  if (!rows.length) return { work: [], detected, error: "That file has no rows." };
  const keys = Object.keys(rows[0]!).map((raw) => ({ raw, n: normHeader(raw) }));
  detected.username = findColumn(keys, "username", "user", "enumerator");
  detected.buildingCode = findColumn(keys, "buildingcode", "building", "nac", "code");
  detected.lon = findColumn(keys, "longx", "longitude", "lon", "lng", "x");
  detected.lat = findColumn(keys, "laty", "latitude", "lat", "y");
  detected.dtId = findColumn(keys, "dtid", "dt");
  detected.feeder = findColumn(keys, "feeder");
  detected.time = findColumn(keys, "time", "datetime", "date");
  // Customer number first, then the customer NAME from the remaining
  // columns — otherwise the "customer" fallback would swallow customer_no.
  detected.customerNo = findColumn(keys, "customerno", "customernumber", "custno");
  detected.customer = findColumn(
    keys.filter((k) => k.raw !== detected.customerNo),
    "customername", "customer",
  );
  if (!detected.buildingCode || !detected.lon || !detected.lat) {
    const missing = [
      !detected.buildingCode && "building_code",
      !detected.lon && "longitude (long_x)",
      !detected.lat && "latitude (lat_y)",
    ].filter(Boolean).join(", ");
    return { work: [], detected, error: `Could not find these columns: ${missing}. Columns in the file: ${Object.keys(rows[0]!).join(", ")}` };
  }
  const work: WorkRow[] = [];
  rows.forEach((r, i) => {
    const lon = parseFloat(String(r[detected.lon!] ?? ""));
    const lat = parseFloat(String(r[detected.lat!] ?? ""));
    const ok = isFinite(lon) && isFinite(lat) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
    const custNo = detected.customerNo ? parseFloat(String(r[detected.customerNo] ?? "")) : NaN;
    work.push({
      rowIndex: i,
      username: detected.username ? String(r[detected.username] ?? "").trim() || "(no username)" : "(no username)",
      enteredCode: String(r[detected.buildingCode!] ?? "").trim(),
      lon: ok ? lon : null,
      lat: ok ? lat : null,
      dtId: detected.dtId ? String(r[detected.dtId] ?? "").trim() : "",
      feeder: detected.feeder ? String(r[detected.feeder] ?? "").trim() : "",
      time: detected.time ? formatWorkTime(r[detected.time]) : "",
      customer: detected.customer ? String(r[detected.customer] ?? "").trim() : "",
      customerNo: isFinite(custNo) ? custNo : null,
      raw: r,
    });
  });
  return { work, detected };
}

/* ---------- verdicts ---------- */

export type Verdict = "correct" | "borderline" | "wrong" | "no-building" | "no-code" | "no-coords";

export const VERDICT_META: Record<Verdict, { label: string; color: string }> = {
  correct: { label: "✓ Correct", color: "#16a34a" },
  borderline: { label: "⚠ Borderline", color: "#d97706" },
  wrong: { label: "✗ Wrong building", color: "#dc2626" },
  "no-building": { label: "✗ In no building", color: "#ea580c" },
  "no-code": { label: "? Code not in shapefile", color: "#7c3aed" },
  "no-coords": { label: "No GPS", color: "#6b7280" },
};

export type Classified = WorkRow & {
  verdict: Verdict;
  /** Matched only after fixing case/spacing of the typed code. */
  codeFixed: boolean;
  /** The shapefile's own spelling of the entered building, when matched. */
  canonicalCode: string | null;
  /** Buildings the point actually sits in (canonical codes). */
  actualCodes: string[];
  /** Metres from the point to the entered building's boundary (null when correct / not found). */
  distanceM: number | null;
  /** Nearest boundary point of the entered building — the arrow starts here. */
  nearest: { lon: number; lat: number } | null;
  /** Record indices carrying the entered code. */
  enteredRecs: number[];
  /** Record containing the point when correct (for highlighting), else null. */
  insideRec: number | null;
  /** Records containing the point (for highlighting the actual building). */
  actualRecs: number[];
};

export type ClassifyOptions = {
  /** Metres outside the wall that still counts as borderline (GPS jitter). */
  toleranceM: number;
  /** Match codes after fixing case/spacing; off = strict exact match. */
  fixCodes: boolean;
};

/** Classify every work row against the building set. */
export function classifyWork(set: BuildingSet, work: WorkRow[], opts: ClassifyOptions): Classified[] {
  return work.map((w) => {
    const base: Classified = {
      ...w, verdict: "no-code", codeFixed: false, canonicalCode: null,
      actualCodes: [], distanceM: null, nearest: null, enteredRecs: [],
      insideRec: null, actualRecs: [],
    };
    if (w.lon === null || w.lat === null) return { ...base, verdict: "no-coords" };
    const actualRecs = recordsAtPoint(set, w.lon, w.lat);
    base.actualRecs = actualRecs;
    base.actualCodes = [...new Set(actualRecs.map((r) => set.codes[r]!).filter(Boolean))];
    if (!w.enteredCode) return base;
    const enteredRecs = opts.fixCodes
      ? set.byCode.get(normalizeCode(w.enteredCode)) ?? []
      : set.byCodeExact.get(w.enteredCode) ?? [];
    if (!enteredRecs.length) return base;
    base.enteredRecs = enteredRecs;
    base.canonicalCode = set.codes[enteredRecs[0]!]!;
    base.codeFixed = w.enteredCode !== base.canonicalCode;
    const insideRec = enteredRecs.find((r) => pointInRecord(set, r, w.lon!, w.lat!)) ?? null;
    if (insideRec !== null) return { ...base, verdict: "correct", insideRec };
    let best: { distM: number; nearLon: number; nearLat: number } | null = null;
    for (const r of enteredRecs) {
      const d = distanceToRecord(set, r, w.lon, w.lat);
      if (!best || d.distM < best.distM) best = d;
    }
    base.distanceM = best!.distM;
    base.nearest = { lon: best!.nearLon, lat: best!.nearLat };
    if (best!.distM <= opts.toleranceM) return { ...base, verdict: "borderline" };
    return { ...base, verdict: actualRecs.length ? "wrong" : "no-building" };
  });
}

export type VerdictCounts = Record<Verdict, number> & { total: number; codeFixed: number };

export function countVerdicts(rows: Classified[]): VerdictCounts {
  const c: VerdictCounts = {
    correct: 0, borderline: 0, wrong: 0, "no-building": 0, "no-code": 0, "no-coords": 0,
    total: rows.length, codeFixed: 0,
  };
  for (const r of rows) {
    c[r.verdict]++;
    if (r.codeFixed) c.codeFixed++;
  }
  return c;
}

/** Per-username summary, worst error rate first. */
export function summarizeByUsername(rows: Classified[]): { username: string; counts: VerdictCounts }[] {
  const byUser = new Map<string, Classified[]>();
  for (const r of rows) {
    const a = byUser.get(r.username);
    if (a) a.push(r); else byUser.set(r.username, [r]);
  }
  return [...byUser.entries()]
    .map(([username, mine]) => ({ username, counts: countVerdicts(mine) }))
    .sort((a, b) => {
      const err = (c: VerdictCounts) => c.wrong + c["no-building"] + c["no-code"];
      return err(b.counts) - err(a.counts) || a.username.localeCompare(b.username);
    });
}

/* ---------- arrows (v19.1) ---------- */

/**
 * Which way correction arrows point. "building-to-point" (v19 behaviour)
 * draws from the entered building to the misplaced point;
 * "point-to-building" draws from each misplaced point back to the
 * building code it was entered as — the way back for correction.
 */
export type ArrowDirection = "building-to-point" | "point-to-building";

/** Arrow tail/head for one error row, or null when it has no arrow. */
export function arrowEndpoints(
  row: Classified, direction: ArrowDirection,
): { from: [number, number]; to: [number, number] } | null {
  if (!row.nearest || row.lat === null || row.lon === null || row.verdict === "correct") return null;
  const building: [number, number] = [row.nearest.lat, row.nearest.lon];
  const point: [number, number] = [row.lat, row.lon];
  return direction === "building-to-point"
    ? { from: building, to: point }
    : { from: point, to: building };
}

/* ---------- click a building: errors that fell into it (v19.1) ---------- */

/**
 * Wrong-building errors whose point fell inside the given building code
 * (any of its polygons). This is the click-a-building isolation set:
 * "show me the error points that landed in THIS building, and point each
 * one to the building code it should go to."
 */
export function errorsFellInto(rows: Classified[], buildingCode: string): Classified[] {
  const key = normalizeCode(buildingCode);
  return rows.filter(
    (r) => r.verdict === "wrong" && r.actualCodes.some((c) => normalizeCode(c) === key),
  );
}

/** The codes a set of error points claimed, most-claimed first. */
export function claimedCodes(rows: Classified[]): { code: string; count: number }[] {
  const by = new Map<string, number>();
  for (const r of rows) {
    const code = r.canonicalCode ?? (r.enteredCode || "(blank)");
    by.set(code, (by.get(code) ?? 0) + 1);
  }
  return [...by.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
}

/* ---------- grouped errors (v19.1) ---------- */

export type ErrorGroup = {
  /** Stable key for isolation (normalised code, or a sentinel). */
  key: string;
  /** Display code (shapefile spelling when known). */
  code: string;
  rows: Classified[];
  usernames: string[];
  minDistanceM: number | null;
  maxDistanceM: number | null;
};

/**
 * Group error rows by building code so a whole copied-code cluster can be
 * isolated for correction in one click. "entered" groups by the code that
 * was typed (the correction unit); "actual" groups by the building the
 * points fell into. Biggest group first; rows farthest-first inside.
 */
export function groupErrors(rows: Classified[], by: "entered" | "actual"): ErrorGroup[] {
  const groups = new Map<string, ErrorGroup>();
  for (const r of rows) {
    let key: string, code: string;
    if (by === "entered") {
      code = r.canonicalCode ?? (r.enteredCode || "(blank)");
      key = r.canonicalCode ? normalizeCode(r.canonicalCode) : `typed:${normalizeCode(r.enteredCode) || "(blank)"}`;
    } else if (r.actualCodes.length) {
      code = r.actualCodes[0]!;
      key = normalizeCode(code);
    } else {
      code = "no building";
      key = "no-building";
    }
    let g = groups.get(key);
    if (!g) {
      g = { key, code, rows: [], usernames: [], minDistanceM: null, maxDistanceM: null };
      groups.set(key, g);
    }
    g.rows.push(r);
  }
  for (const g of groups.values()) {
    g.rows.sort((a, b) => (b.distanceM ?? -1) - (a.distanceM ?? -1));
    g.usernames = [...new Set(g.rows.map((r) => r.username))].sort();
    const dists = g.rows.map((r) => r.distanceM).filter((d): d is number => d !== null);
    g.minDistanceM = dists.length ? Math.min(...dists) : null;
    g.maxDistanceM = dists.length ? Math.max(...dists) : null;
  }
  return [...groups.values()].sort(
    (a, b) => b.rows.length - a.rows.length || a.code.localeCompare(b.code),
  );
}

/* ---------- customer-number pattern (v19.1) ---------- */

/**
 * Customer numbers flow in a pattern across the buildings of an area:
 * correct points' numbers cluster tightly per building. That pattern
 * hints at WHICH mistake was made when a point sits in the wrong
 * building — the code typed wrong at capture (the point is in the right
 * place, its number fits the building it sits in) or the point dropped
 * in the wrong place (its number fits the entered building).
 */
export type CustomerRange = { min: number; max: number; count: number };

/**
 * Per-building customer-number ranges from CORRECT points only, keyed by
 * normalised building code. Pass ALL users' rows (checked + reference) —
 * the more users uploaded for the area, the stronger the pattern.
 */
export function buildCustomerRanges(rows: Classified[]): Map<string, CustomerRange> {
  const ranges = new Map<string, CustomerRange>();
  for (const r of rows) {
    if (r.verdict !== "correct" || r.customerNo === null) continue;
    const code = r.canonicalCode ?? r.actualCodes[0];
    if (!code) continue;
    const key = normalizeCode(code);
    const prev = ranges.get(key);
    if (prev) {
      prev.min = Math.min(prev.min, r.customerNo);
      prev.max = Math.max(prev.max, r.customerNo);
      prev.count++;
    } else {
      ranges.set(key, { min: r.customerNo, max: r.customerNo, count: 1 });
    }
  }
  return ranges;
}

export type PatternKind =
  | "code-typed-wrong"
  | "point-dropped-wrong"
  | "fits-both"
  | "fits-neither"
  | "no-data";

export type PatternHint = {
  kind: PatternKind;
  label: string;
  /** Range of the building the point sits in, when known. */
  actualRange: CustomerRange | null;
  /** Range of the entered building, when known. */
  enteredRange: CustomerRange | null;
};

export const PATTERN_LABELS: Record<PatternKind, string> = {
  "code-typed-wrong": "Likely code typed wrong — number fits the building it sits in",
  "point-dropped-wrong": "Likely point dropped in wrong place — number fits the entered building",
  "fits-both": "Fits both — no clear pattern",
  "fits-neither": "Fits neither — no clear pattern",
  "no-data": "No pattern data — upload more users in this area",
};

/**
 * Pattern hint for one wrong-building error. The number is compared with
 * the actual building's range and the entered building's range (small
 * margin either side). A side with no range data cannot rule the number
 * in or out: fitting the one known range still points that way, fitting
 * neither known range while the other side is unknown proves nothing.
 */
export function patternHint(
  row: Classified, ranges: Map<string, CustomerRange>, margin = 2,
): PatternHint | null {
  if (row.verdict !== "wrong") return null;
  const actualRange = row.actualCodes.length
    ? ranges.get(normalizeCode(row.actualCodes[0]!)) ?? null
    : null;
  const enteredRange = row.canonicalCode
    ? ranges.get(normalizeCode(row.canonicalCode)) ?? null
    : null;
  const hint = (kind: PatternKind): PatternHint => ({
    kind, label: PATTERN_LABELS[kind], actualRange, enteredRange,
  });
  if (row.customerNo === null) return hint("no-data");
  const fits = (range: CustomerRange | null) =>
    range !== null && row.customerNo! >= range.min - margin && row.customerNo! <= range.max + margin;
  const fitsActual = fits(actualRange);
  const fitsEntered = fits(enteredRange);
  if (fitsActual && fitsEntered) return hint("fits-both");
  if (fitsActual) return hint("code-typed-wrong");
  if (fitsEntered) return hint("point-dropped-wrong");
  if (actualRange && enteredRange) return hint("fits-neither");
  return hint("no-data");
}

/** Hints for every wrong-building row, keyed by rowIndex. */
export function patternHints(rows: Classified[], ranges: Map<string, CustomerRange>): Map<number, PatternHint> {
  const out = new Map<number, PatternHint>();
  for (const r of rows) {
    const h = patternHint(r, ranges);
    if (h) out.set(r.rowIndex, h);
  }
  return out;
}

/* ---------- coverage: buildings nobody captured (v19.1) ---------- */

/**
 * Buildings inside the work extent (the bounding box of all uploaded
 * points) that have no work point inside them at all — the buildings the
 * pattern of work missed. Light version: a count plus the record indices
 * so the map can outline them. Capped; `truncated` says the extent held
 * more buildings than the cap.
 */
export function uncoveredBuildings(
  set: BuildingSet, rows: Classified[], cap = 20000,
): { indices: number[]; truncated: boolean; inExtent: number } {
  const pts = rows.filter((r) => r.lon !== null && r.lat !== null);
  if (!pts.length) return { indices: [], truncated: false, inExtent: 0 };
  const covered = new Set<number>();
  for (const r of pts) r.actualRecs.forEach((rec) => covered.add(rec));
  const lons = pts.map((r) => r.lon!), lats = pts.map((r) => r.lat!);
  const { indices, truncated } = recordsInBbox(
    set, Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats), cap,
  );
  return {
    indices: indices.filter((rec) => !covered.has(rec)),
    truncated,
    inExtent: indices.length,
  };
}

/* ---------- exports ---------- */

const csvCell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

/** One flat record per classified row — shared by the CSV and Excel exports. */
export function errorExportRows(
  rows: Classified[], hints?: Map<number, PatternHint>,
): Record<string, string | number>[] {
  return rows.map((r) => ({
    username: r.username,
    entered_code: r.enteredCode,
    verdict: VERDICT_META[r.verdict].label.replace(/^[✓⚠✗?] /, ""),
    actual_building: r.actualCodes.join("; ") || (r.verdict === "no-building" ? "no building" : ""),
    distance_to_entered_m: r.distanceM === null ? "" : Math.round(r.distanceM * 10) / 10,
    customer_no: r.customerNo ?? "",
    pattern_hint: hints?.get(r.rowIndex)?.label ?? "",
    code_fixed: r.codeFixed ? `yes — shapefile code is ${r.canonicalCode}` : "",
    dt_id: r.dtId,
    feeder: r.feeder,
    customer: r.customer,
    time: r.time,
    longitude: r.lon ?? "",
    latitude: r.lat ?? "",
  }));
}

export function errorsCsv(rows: Classified[], hints?: Map<number, PatternHint>): string {
  const recs = errorExportRows(rows, hints);
  if (!recs.length) return "";
  const head = Object.keys(recs[0]!);
  return [head.join(","), ...recs.map((r) => head.map((h) => csvCell(r[h])).join(","))].join("\r\n");
}
