import { describe, expect, it, vi, beforeEach } from "vitest";
import * as XLSX from "xlsx";
import JSZip from "jszip";

// jsdom here has no File/Blob.arrayBuffer; the app itself uses file.arrayBuffer()
// in modern browsers, so tests polyfill it through FileReader.
if (typeof File.prototype.arrayBuffer !== "function") {
  (File.prototype as any).arrayBuffer = function (this: Blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as ArrayBuffer);
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(this);
    });
  };
}

const db = vi.hoisted(() => ({
  upsertMany: vi.fn(async () => {}),
}));
vi.mock("@/lib/field/db", () => db);

import {
  addExtractorRowsToDb,
  dbLookupRows,
  extractExtractorRows,
  extractorFileName,
  helperNamesFromTables,
  lookupRowsFromTables,
  parseAoa,
  planDbAdd,
  readExtractorFile,
  rowsToAoa,
  rowsToCsv,
  tablesToSourceRows,
  type ExtractorRow,
} from "@/lib/field/feederExtractor";
import { buildModel } from "@/lib/field/data";

beforeEach(() => vi.clearAllMocks());

const srcRow = (over: Record<string, string> = {}): Record<string, string> => ({
  feederid: "501101",
  dssid: "509201081401",
  dssname: "Alpha DT",
  dsstype: "pole",
  areaid: "APO",
  feedertype: "33KV",
  longx: "7.123",
  laty: "9.456",
  ...over,
});

const model = () =>
  buildModel({
    feeders: [
      { id: "f1", feeder_id: "501101", feeder_name: "Feeder One", area: "APO", feeder_type: "33KV", est_customer_points: null, start_date: null, target_per_staff_day: null, working_days_per_week: null },
    ] as any[],
    dts: [
      { id: "d1", dt_id: "509201081401", feeder_id: "501101", dt_name: "Alpha DT", dt_type: "POLE", status: "assigned", status_note: null },
    ] as any[],
    enumerators: [],
    allocations: [
      { id: "a1", dt_id: "509201081401", enumerator_id: "e1", status: "active", allocated_on: "2026-10-01", due_date: null, notes: null, completed_on: null, allocated_by: null },
    ] as any[],
    submissions: [],
    vehicles: [],
    trips: [],
  });

describe("extractExtractorRows — mapping", () => {
  it("maps source columns onto the result columns, first non-empty wins", () => {
    const r = extractExtractorRows({ sourceRows: [srcRow({ longx: "", x: "7.9", laty: "", y: "9.1" })] });
    expect(r.generated).toHaveLength(1);
    expect(r.generated[0]).toMatchObject({
      "FEEDER NAME": "",
      FEEDER_ID: "501101",
      AREA: "APO",
      FEEDER_TYPE: "33KV",
      DT_NAME: "Alpha DT",
      DT_ID: "509201081401",
      DT_TYPE: "POLE",
      STATUS: "",
      LONGITUDE: "7.9",
      LATITUDE: "9.1",
    });
    expect(r.stats).toMatchObject({ extracted: 1, alreadyInLookup: null, newRows: 1, finalRows: 1, duplicates: 0 });
  });

  it("prefers longx/laty over x/y when both are present", () => {
    const r = extractExtractorRows({ sourceRows: [srcRow({ x: "1.1", y: "2.2" })] });
    expect(r.generated[0]).toMatchObject({ LONGITUDE: "7.123", LATITUDE: "9.456" });
  });

  it("uppercases DT_TYPE and leaves STATUS empty", () => {
    const r = extractExtractorRows({ sourceRows: [srcRow({ dsstype: "Pole Mounted" })] });
    expect(r.generated[0]!.DT_TYPE).toBe("POLE MOUNTED");
    expect(r.generated[0]!.STATUS).toBe("");
  });

  it("filters by wanted feeder IDs and reports the ones not found", () => {
    const r = extractExtractorRows({
      sourceRows: [srcRow(), srcRow({ feederid: "501102", dssid: "509201081402" })],
      wantedIds: ["501102", "999999"],
    });
    expect(r.generated.map((x) => x.DT_ID)).toEqual(["509201081402"]);
    expect(r.missingIds).toEqual(["999999"]);
  });

  it("skips duplicate DT IDs in the source and counts them", () => {
    const r = extractExtractorRows({ sourceRows: [srcRow(), srcRow(), srcRow({ dssid: "509201081402" })] });
    expect(r.generated.map((x) => x.DT_ID)).toEqual(["509201081401", "509201081402"]);
    expect(r.stats.duplicates).toBe(1);
  });

  it("keeps rows with no DT_ID (they can never be 'already in lookup')", () => {
    const r = extractExtractorRows({ sourceRows: [srcRow({ dssid: "" })], dbDtIds: ["509201081401"] });
    expect(r.fresh).toHaveLength(1);
    expect(r.stats.alreadyInLookup).toBe(0);
  });
});

describe("extractExtractorRows — lookup", () => {
  it("skips DT IDs already in the saved database and counts them", () => {
    const r = extractExtractorRows({
      sourceRows: [srcRow(), srcRow({ dssid: "509201081402", dssname: "Bravo DT" })],
      lookupRows: dbLookupRows(model()),
      dbFeeders: [{ feeder_id: "501101", feeder_name: "Feeder One" }],
      dbDtIds: ["509201081401"],
    });
    expect(r.fresh.map((x) => x.DT_ID)).toEqual(["509201081402"]);
    expect(r.stats).toMatchObject({ extracted: 2, alreadyInLookup: 1, newRows: 1, finalRows: 2 });
    // The database rows are kept in the full result, ahead of the fresh rows.
    expect(r.all[0]).toMatchObject({ DT_ID: "509201081401", "FEEDER NAME": "Feeder One" });
    expect(r.all[1]).toMatchObject({ DT_ID: "509201081402" });
  });

  it("takes the feeder name from the database, then the helper file", () => {
    const withDb = extractExtractorRows({
      sourceRows: [srcRow({ dssid: "509201081402" })],
      dbFeeders: [{ feeder_id: "501101", feeder_name: "Feeder One" }],
      helperNames: { "501101": "Helper Name" },
    });
    expect(withDb.generated[0]!["FEEDER NAME"]).toBe("Feeder One");
    const helperOnly = extractExtractorRows({
      sourceRows: [srcRow({ dssid: "509201081402" })],
      helperNames: { "501101": "Helper Name" },
    });
    expect(helperOnly.generated[0]!["FEEDER NAME"]).toBe("Helper Name");
  });

  it("takes the feeder name from an uploaded lookup file first", () => {
    const lkp: ExtractorRow[] = [
      { "FEEDER NAME": "File Name", FEEDER_ID: "501101", AREA: "", FEEDER_TYPE: "", DT_NAME: "", DT_ID: "509201081401", DT_TYPE: "", STATUS: "completed", LONGITUDE: "", LATITUDE: "" },
    ];
    const r = extractExtractorRows({
      sourceRows: [srcRow({ dssid: "509201081402" })],
      lookupRows: lkp,
      dbFeeders: [{ feeder_id: "501101", feeder_name: "Feeder One" }],
    });
    expect(r.generated[0]!["FEEDER NAME"]).toBe("File Name");
    expect(r.all[0]).toMatchObject({ DT_ID: "509201081401", STATUS: "completed" });
    expect(r.stats.alreadyInLookup).toBe(0);
  });

  it("shows '–' (null) for already-in-lookup when there is no lookup at all", () => {
    const r = extractExtractorRows({ sourceRows: [srcRow()] });
    expect(r.stats.alreadyInLookup).toBeNull();
  });
});

describe("tablesToSourceRows — blank feeder cells filled down", () => {
  it("fills feeder_id / area_id / feeder_type down from the row above", async () => {
    const aoa = [
      ["dss_id", "feeder_id", "dss_name", "dss_type", "area_id", "feeder_type", "long_x", "lat_y"],
      ["509201081401", "501101", "Alpha DT", "pole", "APO", "33KV", "7.1", "9.1"],
      ["509201081402", "", "Bravo DT", "pole", "", "", "7.2", "9.2"],
      ["509201081403", "501102", "Charlie DT", "pole", "WUSE", "11KV", "7.3", "9.3"],
      ["509201081404", "", "Delta DT", "pole", "", "", "7.4", "9.4"],
    ];
    const { rows, used, skipped } = await tablesToSourceRows([{ name: "src.xlsx", aoa }]);
    expect(used).toBe(1);
    expect(skipped).toEqual([]);
    expect(rows.map((r) => [r.dssid, r.feederid, r.areaid, r.feedertype])).toEqual([
      ["509201081401", "501101", "APO", "33KV"],
      ["509201081402", "501101", "APO", "33KV"],
      ["509201081403", "501102", "WUSE", "11KV"],
      ["509201081404", "501102", "WUSE", "11KV"],
    ]);
    const r = extractExtractorRows({ sourceRows: rows, dbDtIds: [] });
    expect(r.generated.map((x) => x.FEEDER_ID)).toEqual(["501101", "501101", "501102", "501102"]);
  });

  it("skips a table without feeder_id and dss_id columns", async () => {
    const { rows, used, skipped } = await tablesToSourceRows([
      { name: "bad.xlsx", aoa: [["name", "value"], ["x", "1"]] },
      { name: "good.xlsx", aoa: [["dss_id", "feeder_id", "dss_name"], ["509201081401", "501101", "Alpha DT"]] },
    ]);
    expect(used).toBe(1);
    expect(skipped).toEqual(["bad.xlsx"]);
    expect(rows).toHaveLength(1);
  });
});

describe("file reading", () => {
  const makeXlsx = (aoa: unknown[][]) => {
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  };
  const header = ["dss_id", "feeder_id", "dss_name", "dss_type", "area_id", "feeder_type", "long_x", "lat_y"];

  it("reads a plain xlsx and keeps 12-digit DT IDs exact", async () => {
    const buf = makeXlsx([header, [509201081401, 501101, "Alpha DT", "pole", "APO", "33KV", 7.123, 9.456]]);
    const tables = await readExtractorFile(new File([buf], "src.xlsx"));
    expect(tables).toHaveLength(1);
    const { rows } = await tablesToSourceRows(tables);
    expect(rows[0]).toMatchObject({ dssid: "509201081401", feederid: "501101", longx: "7.123" });
  });

  it("combines several spreadsheets from one zip", async () => {
    const z = new JSZip();
    z.file("a.xlsx", makeXlsx([header, ["509201081401", "501101", "Alpha DT", "pole", "APO", "33KV", "7.1", "9.1"]]));
    z.file("b.csv", "dss_id,feeder_id,dss_name,dss_type\n509201081402,501101,Bravo DT,pole\n");
    z.file("notes.txt", "ignore me");
    const zb = await z.generateAsync({ type: "arraybuffer" });
    const tables = await readExtractorFile(new File([zb], "src.zip"));
    expect(tables.map((t) => t.name)).toEqual(["a.xlsx", "b.csv"]);
    const { rows, used } = await tablesToSourceRows(tables);
    expect(used).toBe(2);
    expect(rows.map((r) => r.dssid)).toEqual(["509201081401", "509201081402"]);
  });

  it("throws when a zip holds no spreadsheet", async () => {
    const z = new JSZip();
    z.file("notes.txt", "nothing here");
    const zb = await z.generateAsync({ type: "arraybuffer" });
    await expect(readExtractorFile(new File([zb], "src.zip"))).rejects.toThrow(/No .xlsx/);
  });

  it("parses a lookup file and a helper file", async () => {
    const lkpBuf = makeXlsx([
      ["FEEDER NAME", "FEEDER_ID", "AREA", "FEEDER_TYPE", "DT_NAME", "DT_ID", "DT_TYPE", "STATUS", "LONGITUDE", "LATITUDE"],
      ["Feeder One", "501101", "APO", "33KV", "Alpha DT", "509201081401", "pole", "completed", "7.1", "9.1"],
    ]);
    expect(lookupRowsFromTables(await readExtractorFile(new File([lkpBuf], "lkp.xlsx")))).toEqual([
      expect.objectContaining({ "FEEDER NAME": "Feeder One", DT_ID: "509201081401", STATUS: "completed" }),
    ]);
    const hlpBuf = makeXlsx([
      ["feeder_id", "feeder_name"],
      ["501101", "Feeder One"],
      ["501102", "Feeder Two"],
    ]);
    expect(helperNamesFromTables(await readExtractorFile(new File([hlpBuf], "hlp.xlsx")))).toEqual({
      "501101": "Feeder One",
      "501102": "Feeder Two",
    });
  });

  it("parseAoa reads the first sheet only", () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["a"], ["1"]]), "First");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["b"], ["2"]]), "Second");
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    expect(parseAoa(buf)).toEqual([["a"], ["1"]]);
  });
});

describe("dbLookupRows", () => {
  it("turns the saved database into lookup rows, feeder first", () => {
    const rows = dbLookupRows(model());
    expect(rows).toEqual([
      expect.objectContaining({ "FEEDER NAME": "Feeder One", FEEDER_ID: "501101", DT_ID: "509201081401", DT_TYPE: "POLE", STATUS: "assigned" }),
    ]);
  });
});

describe("planDbAdd — the database write respects the lookup rules", () => {
  it("adds only new DTs as unassigned, creates a new feeder, and never touches existing DTs", () => {
    const m = model();
    const fresh: ExtractorRow[] = [
      { "FEEDER NAME": "Feeder One", FEEDER_ID: "501101", AREA: "APO", FEEDER_TYPE: "33KV", DT_NAME: "Alpha DT", DT_ID: "509201081401", DT_TYPE: "POLE", STATUS: "", LONGITUDE: "7.1", LATITUDE: "9.1" },
      { "FEEDER NAME": "Feeder One", FEEDER_ID: "501101", AREA: "APO", FEEDER_TYPE: "33KV", DT_NAME: "Bravo DT", DT_ID: "509201081402", DT_TYPE: "POLE", STATUS: "", LONGITUDE: "7.2", LATITUDE: "9.2" },
      { "FEEDER NAME": "Feeder Two", FEEDER_ID: "501102", AREA: "WUSE", FEEDER_TYPE: "11KV", DT_NAME: "Charlie DT", DT_ID: "509201081403", DT_TYPE: "POLE", STATUS: "", LONGITUDE: "", LATITUDE: "" },
    ];
    const plan = planDbAdd(fresh, m);
    // The existing DT (assigned, with an allocation) is skipped — its saved status and
    // allocation are never touched.
    expect(plan.skippedExisting).toBe(1);
    expect(plan.dts.map((d) => d.dt_id)).toEqual(["509201081402", "509201081403"]);
    expect(plan.dts.every((d) => d.status === "unassigned")).toBe(true);
    expect(plan.dts[0]).toMatchObject({ feeder_id: "501101", dt_name: "Bravo DT", dt_type: "POLE", lat: 9.2, lng: 7.2 });
    expect(plan.dts[1]).not.toHaveProperty("lat");
    // Only the brand-new feeder is created; the existing feeder is not re-written.
    expect(plan.feeders).toEqual([
      { feeder_id: "501102", feeder_name: "Feeder Two", area: "WUSE", feeder_type: "11KV" },
    ]);
    expect(plan.skippedNoDt).toBe(0);
    expect(plan.skippedNoFeeder).toBe(0);
  });

  it("counts rows that cannot be added (no DT ID, no feeder)", () => {
    const plan = planDbAdd(
      [
        { "FEEDER NAME": "", FEEDER_ID: "501101", AREA: "", FEEDER_TYPE: "", DT_NAME: "No ID", DT_ID: "", DT_TYPE: "", STATUS: "", LONGITUDE: "", LATITUDE: "" },
        { "FEEDER NAME": "", FEEDER_ID: "", AREA: "", FEEDER_TYPE: "", DT_NAME: "No feeder", DT_ID: "509201081499", DT_TYPE: "", STATUS: "", LONGITUDE: "", LATITUDE: "" },
      ],
      model(),
    );
    expect(plan.dts).toEqual([]);
    expect(plan.skippedNoDt).toBe(1);
    expect(plan.skippedNoFeeder).toBe(1);
  });

  it("writes through upsertMany — the same path as the lookup upload", async () => {
    const plan = planDbAdd(
      [{ "FEEDER NAME": "Feeder Two", FEEDER_ID: "501102", AREA: "WUSE", FEEDER_TYPE: "11KV", DT_NAME: "Charlie DT", DT_ID: "509201081403", DT_TYPE: "POLE", STATUS: "", LONGITUDE: "", LATITUDE: "" }],
      model(),
    );
    const done = await addExtractorRowsToDb(plan);
    expect(done).toEqual({ feedersCreated: 1, dtsAdded: 1 });
    expect(db.upsertMany).toHaveBeenCalledTimes(2);
    const feederCall = db.upsertMany.mock.calls.find((c) => c[0] === "feeders")!;
    expect(feederCall[1]).toEqual([{ feeder_id: "501102", feeder_name: "Feeder Two", area: "WUSE", feeder_type: "11KV" }]);
    expect((feederCall[2] as (r: any) => string)({ feeder_id: "501102" })).toBe("501102");
    const dtCall = db.upsertMany.mock.calls.find((c) => c[0] === "dts")!;
    expect(dtCall[1]).toEqual([
      { dt_id: "509201081403", feeder_id: "501102", dt_name: "Charlie DT", dt_type: "POLE", status: "unassigned" },
    ]);
    expect((dtCall[2] as (r: any) => string)({ dt_id: "509201081403" })).toBe("509201081403");
  });
});

describe("download helpers", () => {
  const rows: ExtractorRow[] = [
    { "FEEDER NAME": "Feeder One", FEEDER_ID: "501101", AREA: "APO", FEEDER_TYPE: "33KV", DT_NAME: "Alpha DT", DT_ID: "509201081401", DT_TYPE: "POLE", STATUS: "", LONGITUDE: "7.1", LATITUDE: "9.1" },
  ];
  it("rowsToAoa keeps the result columns in order", () => {
    expect(rowsToAoa(rows)[0]).toEqual([
      "FEEDER NAME", "FEEDER_ID", "AREA", "FEEDER_TYPE", "DT_NAME", "DT_ID", "DT_TYPE", "STATUS", "LONGITUDE", "LATITUDE",
    ]);
    expect(rowsToAoa(rows)[1]![5]).toBe("509201081401");
  });
  it("rowsToCsv is a plain CSV of the same rows", () => {
    expect(rowsToCsv(rows)).toContain("509201081401");
  });
  it("extractorFileName matches the standalone app", () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(extractorFileName([])).toBe(`feeders_all_${today}`);
    expect(extractorFileName(["501101"])).toBe(`feeders_501101_${today}`);
    expect(extractorFileName(["501101", "501102", "501103", "501104"])).toBe(`feeders_4_feeders_${today}`);
  });
});
