import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  arrowEndpoints, buildCustomerRanges, claimedCodes, classifyWork, countVerdicts,
  distanceToRecord, errorExportRows, errorsCsv, errorsFellInto, groupErrors,
  normalizeCode, parseBuildingShapefile, parseWorkRows, patternHint, patternHints,
  pointInRecord, recordsAtPoint, summarizeByUsername, uncoveredBuildings,
  type BuildingSet, type WorkRow,
} from "@/lib/buildingCode";

/* ---------- tiny SHP/DBF fixture builders (mirror the real file layout) ---------- */

type Pt = [number, number];
/** Clockwise ring (outer, negative signed area) — ESRI winding. */
const square = (x: number, y: number, s: number): Pt[] => [
  [x, y], [x, y + s], [x + s, y + s], [x + s, y], [x, y],
];
/** Counter-clockwise ring (hole). */
const hole = (x: number, y: number, s: number): Pt[] => [...square(x, y, s)].reverse();

function buildShp(records: Pt[][][]): ArrayBuffer {
  const contents: number[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  records.forEach((rings, i) => {
    const pts = rings.flat();
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    minX = Math.min(minX, bbox[0]!); minY = Math.min(minY, bbox[1]!);
    maxX = Math.max(maxX, bbox[2]!); maxY = Math.max(maxY, bbox[3]!);
    const contentBytes = 4 + 32 + 4 + 4 + rings.length * 4 + pts.length * 16;
    const buf = new ArrayBuffer(8 + contentBytes);
    const v = new DataView(buf);
    v.setInt32(0, i + 1, false);
    v.setInt32(4, contentBytes / 2, false);
    v.setInt32(8, 5, true);
    bbox.forEach((n, k) => v.setFloat64(12 + k * 8, n, true));
    v.setInt32(44, rings.length, true);
    v.setInt32(48, pts.length, true);
    let start = 0;
    rings.forEach((ring, p) => {
      v.setInt32(52 + p * 4, start, true);
      start += ring.length;
    });
    pts.forEach(([x, y], k) => {
      v.setFloat64(52 + rings.length * 4 + k * 16, x, true);
      v.setFloat64(52 + rings.length * 4 + k * 16 + 8, y, true);
    });
    contents.push(...new Uint8Array(buf));
  });
  const header = new ArrayBuffer(100);
  const hv = new DataView(header);
  hv.setInt32(0, 9994, false);
  hv.setInt32(24, (100 + contents.length) / 2, false);
  hv.setInt32(28, 1000, true);
  hv.setInt32(32, 5, true);
  [minX, minY, maxX, maxY].forEach((n, k) => hv.setFloat64(36 + k * 8, n, true));
  const out = new Uint8Array(100 + contents.length);
  out.set(new Uint8Array(header), 0);
  out.set(contents, 100);
  return out.buffer;
}

function buildDbf(codes: string[]): ArrayBuffer {
  const fields: [string, string, number][] = [
    ["FID", "N", 9], ["nac", "C", 80], ["region_id", "N", 5], ["region", "C", 80], ["objectid", "N", 9],
  ];
  const headerLen = 32 + fields.length * 32 + 1;
  const recordLen = 1 + fields.reduce((a, f) => a + f[2], 0);
  const buf = new ArrayBuffer(headerLen + codes.length * recordLen + 1);
  const v = new DataView(buf);
  const bytes = new Uint8Array(buf);
  const enc = new TextEncoder();
  v.setUint8(0, 0x03);
  v.setUint32(4, codes.length, true);
  v.setUint16(8, headerLen, true);
  v.setUint16(10, recordLen, true);
  fields.forEach(([name, type, length], i) => {
    const p = 32 + i * 32;
    bytes.set(enc.encode(name), p);
    v.setUint8(p + 11, type.charCodeAt(0));
    v.setUint8(p + 16, length);
  });
  v.setUint8(headerLen - 1, 0x0d);
  codes.forEach((code, i) => {
    const at = headerLen + i * recordLen;
    bytes.fill(0x20, at, at + recordLen);
    const put = (text: string, off: number, len: number, right = false) => {
      const t = text.slice(0, len);
      bytes.set(enc.encode(t), at + off + (right ? len - t.length : 0));
    };
    put(String(i + 1), 1, 9, true);
    put(code, 10, 80);
    put("1", 90, 5, true);
    put("Wuse", 95, 80);
    put(String(4000 + i), 175, 9, true);
  });
  v.setUint8(buf.byteLength - 1, 0x1a);
  return buf;
}

/**
 * Fixture buildings:
 *  0: HLDVC JHH07 — square at origin
 *  1: HLDTL JHGZJ — square with a courtyard hole
 *  2+3: HLDUP CODE1 — one code on two polygons
 *  4: HLNA0 CODE2 — plain square
 */
async function fixtureSet(): Promise<BuildingSet> {
  const shp = buildShp([
    [square(0, 0, 0.002)],
    [square(0.01, 0, 0.002), hole(0.0105, 0.0005, 0.001)],
    [square(0.02, 0, 0.002)],
    [square(0.03, 0, 0.002)],
    [square(0.04, 0, 0.002)],
  ]);
  const dbf = buildDbf(["HLDVC JHH07", "HLDTL JHGZJ", "HLDUP CODE1", "HLDUP CODE1", "HLNA0 CODE2"]);
  return parseBuildingShapefile(shp, dbf, "fixture.zip");
}

const workRow = (partial: Partial<WorkRow>): WorkRow => ({
  rowIndex: 0, username: "Tester", enteredCode: "", lon: null, lat: null,
  dtId: "512102148001", feeder: "512102", time: "", customer: "", customerNo: null,
  raw: {}, ...partial,
});

describe("Building Code Analyzer — SHP/DBF parser", () => {
  it("parses polygons, codes, duplicate codes and the grid", async () => {
    const set = await fixtureSet();
    expect(set.count).toBe(5);
    expect(set.uniqueCodes).toBe(4);
    expect(set.codes[0]).toBe("HLDVC JHH07");
    expect(set.byCode.get(normalizeCode("HLDUP CODE1"))).toEqual([2, 3]);
    expect(set.byCodeExact.get("HLDVC JHH07")).toEqual([0]);
    expect(recordsAtPoint(set, 0.001, 0.001)).toEqual([0]);
    expect(recordsAtPoint(set, 0.005, 0.005)).toEqual([]);
    expect(set.extent[0]).toBeCloseTo(0);
    expect(set.extent[2]).toBeCloseTo(0.042);
  });

  it("rejects a mismatched .shp/.dbf pair", async () => {
    const shp = buildShp([[square(0, 0, 0.002)]]);
    const dbf = buildDbf(["A", "B"]);
    await expect(parseBuildingShapefile(shp, dbf, "x.zip")).rejects.toThrow(/not a matching pair/);
  });

  it("rejects a non-polygon shapefile", async () => {
    const shp = buildShp([[square(0, 0, 0.002)]]);
    new DataView(shp).setInt32(32, 1, true); // shape type 1 = point
    await expect(parseBuildingShapefile(shp, buildDbf(["A"]), "x.zip")).rejects.toThrow(/not polygons/);
  });
});

describe("Building Code Analyzer — geometry", () => {
  it("point-in-polygon: inside, outside, hole, boundary, duplicate polygon", async () => {
    const set = await fixtureSet();
    expect(pointInRecord(set, 0, 0.001, 0.001)).toBe(true);
    expect(pointInRecord(set, 0, 0.005, 0.001)).toBe(false);
    expect(pointInRecord(set, 1, 0.0118, 0.0018)).toBe(true); // inside outer, outside hole
    expect(pointInRecord(set, 1, 0.011, 0.001)).toBe(false); // in the courtyard hole
    expect(pointInRecord(set, 0, 0.002, 0.001)).toBe(false); // exactly on the wall = not inside
    expect(pointInRecord(set, 3, 0.031, 0.001)).toBe(true); // second polygon of a duplicate code
  });

  it("distance to the entered building's boundary, in metres", async () => {
    const set = await fixtureSet();
    const d = distanceToRecord(set, 0, 0.0021, 0.001); // 0.0001° east of the wall
    expect(d.nearLon).toBeCloseTo(0.002, 9);
    expect(d.nearLat).toBeCloseTo(0.001, 9);
    expect(d.distM).toBeGreaterThan(10.9);
    expect(d.distM).toBeLessThan(11.4);
  });
});

describe("Building Code Analyzer — code normalisation", () => {
  it("case and spacing mistakes normalise to the same key; junk does not", () => {
    expect(normalizeCode("HLDVCJHH07")).toBe(normalizeCode("HLDVC JHH07"));
    expect(normalizeCode(" HlDVCjHH07 ")).toBe(normalizeCode("HLDVC JHH07"));
    expect(normalizeCode("NA")).toBe("NA");
    expect(normalizeCode("HLDVG JHGW3 region_id")).not.toBe(normalizeCode("HLDVG JHGW3"));
  });
});

describe("Building Code Analyzer — verdicts", () => {
  it("classifies correct / fixed / borderline / wrong / no-building / no-code / no-GPS", async () => {
    const set = await fixtureSet();
    const rows = [
      workRow({ rowIndex: 0, enteredCode: "HLDVC JHH07", lon: 0.001, lat: 0.001 }),
      workRow({ rowIndex: 1, enteredCode: "HLDVCJHH07", lon: 0.001, lat: 0.001 }),
      workRow({ rowIndex: 2, enteredCode: "HlDVCjHH07", lon: 0.001, lat: 0.001 }),
      workRow({ rowIndex: 3, enteredCode: "HLDVC JHH07", lon: 0.00203, lat: 0.001 }), // ~3.3 m outside
      workRow({ rowIndex: 4, enteredCode: "HLDVC JHH07", lon: 0.0118, lat: 0.0018 }), // in HLDTL JHGZJ
      workRow({ rowIndex: 5, enteredCode: "HLDVC JHH07", lon: 0.005, lat: 0.005 }), // open space
      workRow({ rowIndex: 6, enteredCode: "NA", lon: 0.001, lat: 0.001 }),
      workRow({ rowIndex: 7, enteredCode: "", lon: 0.001, lat: 0.001 }),
      workRow({ rowIndex: 8, enteredCode: "HLDUP CODE1", lon: 0.031, lat: 0.001 }), // duplicate code, 2nd polygon
      workRow({ rowIndex: 9, enteredCode: "HLDTL JHGZJ", lon: 0.011, lat: 0.001 }), // in the hole
      workRow({ rowIndex: 10, enteredCode: "HLDVC JHH07", lon: null, lat: null }),
    ];
    const out = classifyWork(set, rows, { toleranceM: 5, fixCodes: true });
    expect(out.map((r) => r.verdict)).toEqual([
      "correct", "correct", "correct", "borderline", "wrong",
      "no-building", "no-code", "no-code", "correct", "no-building", "no-coords",
    ]);
    expect(out[0]!.codeFixed).toBe(false);
    expect(out[1]!.codeFixed).toBe(true);
    expect(out[1]!.canonicalCode).toBe("HLDVC JHH07");
    expect(out[2]!.codeFixed).toBe(true);
    expect(out[3]!.distanceM).toBeGreaterThan(3);
    expect(out[3]!.distanceM).toBeLessThan(3.7);
    expect(out[4]!.actualCodes).toEqual(["HLDTL JHGZJ"]);
    expect(out[4]!.nearest).not.toBeNull();
    const counts = countVerdicts(out);
    expect(counts).toMatchObject({ total: 11, correct: 4, borderline: 1, wrong: 1, "no-building": 2, "no-code": 2, codeFixed: 2 });
  });

  it("strict mode (no fixing, no tolerance) flags the sloppy codes and the borderline point", async () => {
    const set = await fixtureSet();
    const rows = [
      workRow({ rowIndex: 0, enteredCode: "HLDVCJHH07", lon: 0.001, lat: 0.001 }),
      workRow({ rowIndex: 1, enteredCode: "HLDVC JHH07", lon: 0.00203, lat: 0.001 }),
    ];
    const out = classifyWork(set, rows, { toleranceM: 0, fixCodes: false });
    expect(out[0]!.verdict).toBe("no-code");
    expect(out[1]!.verdict).toBe("no-building");
  });
});

describe("Building Code Analyzer — work file parsing", () => {
  it("detects the real enumeration columns and formats Excel serial times", () => {
    const rows = [{
      FID: 161491, structure_no: 10, username: "Ujata_Lucy", model: "S62 Pro",
      time: 46215.47244212963, feeder: 512102, long_x: 7.371348289923, lat_y: 9.099688970213,
      customer_name: "Victor", landlord_name: "Victor", connection_status: "Direct",
      billing_status: "Bill", call_back_form_no: "", customer_no: 20,
      building_code: "HLDTL JHGZJ", "DT ID": "512102148001",
    }];
    const { work, detected, error } = parseWorkRows(rows);
    expect(error).toBeUndefined();
    expect(detected).toMatchObject({
      username: "username", buildingCode: "building_code", lon: "long_x", lat: "lat_y",
      dtId: "DT ID", feeder: "feeder", time: "time", customer: "customer_name",
    });
    expect(work[0]).toMatchObject({ username: "Ujata_Lucy", enteredCode: "HLDTL JHGZJ", dtId: "512102148001" });
    expect(work[0]!.time).toContain("2026");
  });

  it("names the missing columns when the file is wrong", () => {
    const { error } = parseWorkRows([{ a: 1, b: 2 }]);
    expect(error).toContain("building_code");
  });

  it("summary by username and CSV export carry the verdicts", async () => {
    const set = await fixtureSet();
    const rows = [
      workRow({ rowIndex: 0, username: "Lucy", enteredCode: "HLDVC JHH07", lon: 0.0118, lat: 0.0018 }),
      workRow({ rowIndex: 1, username: "Felix", enteredCode: "HLDVC JHH07", lon: 0.001, lat: 0.001 }),
    ];
    const out = classifyWork(set, rows, { toleranceM: 5, fixCodes: true });
    const summary = summarizeByUsername(out);
    expect(summary[0]!.username).toBe("Lucy"); // worst first
    expect(summary[0]!.counts.wrong).toBe(1);
    const csv = errorsCsv(out.filter((r) => r.verdict !== "correct"));
    expect(csv).toContain("entered_code");
    expect(csv).toContain("HLDTL JHGZJ");
    expect(csv).toContain("Wrong building");
  });
});

describe("Building Code Analyzer — own page outside Field Manager", () => {
  const route = readFileSync("src/routes/building-code-analyzer.tsx", "utf8");
  const header = readFileSync("src/components/AppHeader.tsx", "utf8");
  const page = readFileSync("src/components/BuildingCodeAnalyzer.tsx", "utf8");
  const lib = readFileSync("src/lib/buildingCode.ts", "utf8");

  it("has its own top-level route at /building-code-analyzer rendering the analyzer", () => {
    expect(route).toContain('createFileRoute("/building-code-analyzer")');
    expect(route).toContain("BuildingCodeAnalyzer");
    expect(route).toContain("Building Code Analyzer");
  });

  it("does NOT require sign-in or a Field Manager role, and touches no cloud", () => {
    expect(route).not.toContain("RequireAuth");
    expect(route).not.toContain("FieldRoleGate");
    expect(route).not.toContain("useAuth");
    // Local-only: the core and page must not import Firebase at all.
    expect(lib).not.toContain("firebase");
    expect(page).not.toContain("firebase");
  });

  it("is in the top navigation as Building Code Analyzer", () => {
    expect(header).toContain('to="/building-code-analyzer"');
    expect(header).toContain("Building Code Analyzer");
  });

  it("is named Building Code Analyzer on the page itself", () => {
    expect(page).toContain("Building Code Analyzer</h2>");
  });
});

/* ---------- v19.1: customer_no, arrows, building click, grouping, pattern, coverage ---------- */

// Fixture points: inside HLDVC JHH07 (0.001, 0.001), inside HLDTL JHGZJ
// (0.0118, 0.0018, outside its hole), inside HLNA0 CODE2 (0.041, 0.001).
const IN_HLDVC = { lon: 0.001, lat: 0.001 };
const IN_HLDTL = { lon: 0.0118, lat: 0.0018 };
const IN_HLNA0 = { lon: 0.041, lat: 0.001 };

describe("Building Code Analyzer v19.1 — customer_no parsing", () => {
  it("detects customer_no separately from customer_name and parses the number", () => {
    const rows = [{
      username: "Ujata_Lucy", building_code: "HLDTL JHGZJ", long_x: 7.3713, lat_y: 9.0997,
      customer_name: "Victor", customer_no: 20, "DT ID": "512102148001",
    }, {
      username: "Ujata_Lucy", building_code: "HLDTL JHGZJ", long_x: 7.3713, lat_y: 9.0997,
      customer_name: "Na", customer_no: "", "DT ID": "512102148001",
    }];
    const { work, detected, error } = parseWorkRows(rows);
    expect(error).toBeUndefined();
    expect(detected.customerNo).toBe("customer_no");
    expect(detected.customer).toBe("customer_name");
    expect(work[0]!.customerNo).toBe(20);
    expect(work[0]!.customer).toBe("Victor");
    expect(work[1]!.customerNo).toBeNull();
  });
});

describe("Building Code Analyzer v19.1 — arrow direction", () => {
  it("building-to-point and point-to-building flip the same endpoints", async () => {
    const set = await fixtureSet();
    const [wrong] = classifyWork(set, [
      workRow({ enteredCode: "HLDVC JHH07", ...IN_HLDTL }),
    ], { toleranceM: 5, fixCodes: true });
    const fwd = arrowEndpoints(wrong!, "building-to-point")!;
    const back = arrowEndpoints(wrong!, "point-to-building")!;
    expect(fwd.from).toEqual(back.to);
    expect(fwd.to).toEqual(back.from);
    expect(fwd.to).toEqual([IN_HLDTL.lat, IN_HLDTL.lon]); // head at the point
    expect(back.to[1]).toBeCloseTo(0.002, 9); // head at the entered building's wall
  });

  it("correct points and code-not-found rows have no arrow", async () => {
    const set = await fixtureSet();
    const out = classifyWork(set, [
      workRow({ rowIndex: 0, enteredCode: "HLDVC JHH07", ...IN_HLDVC }),
      workRow({ rowIndex: 1, enteredCode: "NA", ...IN_HLDVC }),
    ], { toleranceM: 5, fixCodes: true });
    expect(arrowEndpoints(out[0]!, "building-to-point")).toBeNull();
    expect(arrowEndpoints(out[1]!, "point-to-building")).toBeNull();
  });
});

describe("Building Code Analyzer v19.1 — click a building", () => {
  it("isolates exactly the wrong points that fell into the clicked building", async () => {
    const set = await fixtureSet();
    const out = classifyWork(set, [
      workRow({ rowIndex: 0, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL }),
      workRow({ rowIndex: 1, username: "Lucy", enteredCode: "HLDVC JHH07", lon: 0.0117, lat: 0.0017 }),
      workRow({ rowIndex: 2, username: "Felix", enteredCode: "HLNA0 CODE2", ...IN_HLDTL }),
      workRow({ rowIndex: 3, username: "Lucy", enteredCode: "HLDTL JHGZJ", ...IN_HLDTL }), // correct — not an error
      workRow({ rowIndex: 4, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLNA0 }), // fell elsewhere
    ], { toleranceM: 5, fixCodes: true });
    const fell = errorsFellInto(out, "HLDTL JHGZJ");
    expect(fell.map((r) => r.rowIndex)).toEqual([0, 1, 2]);
    expect(claimedCodes(fell)).toEqual([
      { code: "HLDVC JHH07", count: 2 },
      { code: "HLNA0 CODE2", count: 1 },
    ]);
    // Case/spacing-insensitive, and a building with no errors isolates none.
    expect(errorsFellInto(out, "hldtlj hgzj")).toHaveLength(3);
    expect(errorsFellInto(out, "HLDUP CODE1")).toEqual([]);
  });
});

describe("Building Code Analyzer v19.1 — grouped errors", () => {
  it("groups by entered code: biggest first, usernames and distance range carried", async () => {
    const set = await fixtureSet();
    const out = classifyWork(set, [
      workRow({ rowIndex: 0, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL }),
      workRow({ rowIndex: 1, username: "Lucy", enteredCode: "HLDVCJHH07", ...IN_HLNA0 }), // fixed code, same group
      workRow({ rowIndex: 2, username: "Felix", enteredCode: "HLDVC JHH07", lon: 0.005, lat: 0.005 }), // no building
      workRow({ rowIndex: 3, username: "Lucy", enteredCode: "HLDTL JHGZJ", ...IN_HLDVC }),
      workRow({ rowIndex: 4, username: "Benard", enteredCode: "NA", ...IN_HLDVC }),
      workRow({ rowIndex: 5, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDVC }), // correct, excluded by caller
    ], { toleranceM: 5, fixCodes: true });
    const errors = out.filter((r) => r.verdict !== "correct");
    const groups = groupErrors(errors, "entered");
    expect(groups.map((g) => [g.code, g.rows.length])).toEqual([
      ["HLDVC JHH07", 3],
      ["HLDTL JHGZJ", 1],
      ["NA", 1],
    ]);
    expect(groups[0]!.usernames).toEqual(["Felix", "Lucy"]);
    expect(groups[0]!.maxDistanceM).toBeGreaterThan(groups[0]!.minDistanceM!);
    // Rows inside a group are farthest-first.
    const dists = groups[0]!.rows.map((r) => r.distanceM ?? -1);
    expect(dists).toEqual([...dists].sort((a, b) => b - a));
  });

  it("groups by actual building, with a no-building sentinel group", async () => {
    const set = await fixtureSet();
    const out = classifyWork(set, [
      workRow({ rowIndex: 0, enteredCode: "HLDVC JHH07", ...IN_HLDTL }),
      workRow({ rowIndex: 1, enteredCode: "HLNA0 CODE2", ...IN_HLDTL }),
      workRow({ rowIndex: 2, enteredCode: "HLDVC JHH07", lon: 0.005, lat: 0.005 }),
    ], { toleranceM: 5, fixCodes: true });
    const groups = groupErrors(out, "actual");
    expect(groups.map((g) => [g.code, g.rows.length])).toEqual([
      ["HLDTL JHGZJ", 2],
      ["no building", 1],
    ]);
  });
});

describe("Building Code Analyzer v19.1 — customer-number pattern", () => {
  async function patternFixture() {
    const set = await fixtureSet();
    const rows = [
      // Correct points building the ranges: HLDVC 65–70, HLDTL 20–22, HLNA0 66–69.
      workRow({ rowIndex: 0, username: "Felix", enteredCode: "HLDVC JHH07", ...IN_HLDVC, customerNo: 65 }),
      workRow({ rowIndex: 1, username: "Felix", enteredCode: "HLDVC JHH07", ...IN_HLDVC, customerNo: 70 }),
      workRow({ rowIndex: 2, username: "Benard", enteredCode: "HLDTL JHGZJ", ...IN_HLDTL, customerNo: 20 }),
      workRow({ rowIndex: 3, username: "Benard", enteredCode: "HLDTL JHGZJ", ...IN_HLDTL, customerNo: 22 }),
      workRow({ rowIndex: 4, username: "Felix", enteredCode: "HLNA0 CODE2", ...IN_HLNA0, customerNo: 66 }),
      workRow({ rowIndex: 5, username: "Felix", enteredCode: "HLNA0 CODE2", ...IN_HLNA0, customerNo: 69 }),
      // Wrong points to classify.
      workRow({ rowIndex: 6, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL, customerNo: 21 }),
      workRow({ rowIndex: 7, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL, customerNo: 68 }),
      workRow({ rowIndex: 8, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLNA0, customerNo: 67 }),
      workRow({ rowIndex: 9, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL, customerNo: 40 }),
      workRow({ rowIndex: 10, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL, customerNo: null }),
      workRow({ rowIndex: 11, username: "Lucy", enteredCode: "HLDUP CODE1", ...IN_HLDTL, customerNo: 21 }),
      workRow({ rowIndex: 12, username: "Lucy", enteredCode: "HLDUP CODE1", ...IN_HLDTL, customerNo: 40 }),
      workRow({ rowIndex: 13, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL, customerNo: 72 }),
      workRow({ rowIndex: 14, username: "Lucy", enteredCode: "HLDVC JHH07", ...IN_HLDTL, customerNo: 73 }),
    ];
    return classifyWork(set, rows, { toleranceM: 5, fixCodes: true });
  }

  it("ranges come from correct points only, keyed by building code", async () => {
    const out = await patternFixture();
    const ranges = buildCustomerRanges(out);
    expect(ranges.get(normalizeCode("HLDVC JHH07"))).toEqual({ min: 65, max: 70, count: 2 });
    expect(ranges.get(normalizeCode("HLDTL JHGZJ"))).toEqual({ min: 20, max: 22, count: 2 });
    expect(ranges.get(normalizeCode("HLDUP CODE1"))).toBeUndefined();
  });

  it("classifies all hint outcomes, margin included", async () => {
    const out = await patternFixture();
    const ranges = buildCustomerRanges(out);
    const kind = (i: number) => patternHint(out[i]!, ranges)?.kind;
    expect(kind(6)).toBe("code-typed-wrong"); // 21 fits HLDTL (actual) only
    expect(kind(7)).toBe("point-dropped-wrong"); // 68 fits HLDVC (entered) only
    expect(kind(8)).toBe("fits-both"); // 67 fits HLNA0 and HLDVC
    expect(kind(9)).toBe("fits-neither"); // 40 fits neither known range
    expect(kind(10)).toBe("no-data"); // no customer number
    expect(kind(11)).toBe("code-typed-wrong"); // entered building has no range; fits actual
    expect(kind(12)).toBe("no-data"); // entered unknown, fits neither known side
    expect(kind(13)).toBe("point-dropped-wrong"); // 72 = 70 + margin 2, still fits entered
    expect(kind(14)).toBe("fits-neither"); // 73 is past the margin
    expect(patternHint(out[0]!, ranges)).toBeNull(); // correct rows get no hint
    const hint = patternHint(out[6]!, ranges)!;
    expect(hint.label).toContain("code typed wrong");
    expect(hint.actualRange).toEqual({ min: 20, max: 22, count: 2 });
    expect(hint.enteredRange).toEqual({ min: 65, max: 70, count: 2 });
  });

  it("reference users' correct points feed the ranges; checked-only counts stay clean", async () => {
    const out = await patternFixture();
    // Lucy checked; Felix + Benard reference. Ranges still use everyone.
    const checked = out.filter((r) => r.username === "Lucy");
    const ranges = buildCustomerRanges(out);
    const hints = patternHints(checked, ranges);
    expect(hints.get(6)?.kind).toBe("code-typed-wrong");
    const summary = summarizeByUsername(checked);
    expect(summary.map((s) => s.username)).toEqual(["Lucy"]);
    expect(countVerdicts(checked).total).toBe(9);
  });

  it("export carries customer_no and the pattern hint", async () => {
    const out = await patternFixture();
    const hints = patternHints(out, buildCustomerRanges(out));
    const errors = out.filter((r) => r.verdict !== "correct");
    const recs = errorExportRows(errors, hints);
    const typed = recs.find((r) => r.customer_no === 21)!;
    expect(typed.pattern_hint).toContain("code typed wrong");
    const csv = errorsCsv(errors, hints);
    expect(csv).toContain("customer_no");
    expect(csv).toContain("pattern_hint");
    expect(csv).toContain("point dropped in wrong place");
  });
});

describe("Building Code Analyzer v19.1 — coverage", () => {
  it("buildings in the work extent with no work point inside them", async () => {
    const set = await fixtureSet();
    const out = classifyWork(set, [
      workRow({ rowIndex: 0, enteredCode: "HLDVC JHH07", ...IN_HLDVC }),
      workRow({ rowIndex: 1, enteredCode: "HLNA0 CODE2", ...IN_HLNA0 }),
    ], { toleranceM: 5, fixCodes: true });
    const cov = uncoveredBuildings(set, out);
    expect(cov.inExtent).toBe(5);
    expect(cov.truncated).toBe(false);
    expect(cov.indices.sort()).toEqual([1, 2, 3]); // HLDTL + both HLDUP polygons
    expect(uncoveredBuildings(set, []).indices).toEqual([]);
  });
});
