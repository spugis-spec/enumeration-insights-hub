import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { parseAnalyzerItems, type AnalyzerFeeder } from "@/lib/field/dtAnalyzer";
import {
  analyzerStorageAvailable, clearAnalyzerAnalysis, loadAnalyzerAnalysis, saveAnalyzerAnalysis,
  type SavedAnalyzerAnalysis,
} from "@/lib/field/analyzerStore";
import { fakeIdbPut, installFakeIndexedDb, uninstallFakeIndexedDb } from "./fakeIndexedDb";

const HEADERS = ["DT Name", "DT SLRN", "DT Rating kVA", "DT Metering Status", "Latitude", "Longitude", "11kV Feeder Name"];
const APO = "132KV APO TS_33KV FDR H5_R6_2B";

function fixtureFeeders(): AnalyzerFeeder[] {
  const r = parseAnalyzerItems([
    {
      name: "survey-1.xlsx",
      rows: [
        { "DT Name": "Alpha S/S", "DT SLRN": "S1", "DT Rating kVA": "500", "DT Metering Status": "Metered", Latitude: 9.0765, Longitude: 7.3986, "11kV Feeder Name": APO },
        { "DT Name": "Bravo", "DT SLRN": "S2", "DT Rating kVA": "300", "DT Metering Status": "Metered", Latitude: 9.0766, Longitude: 7.399, "11kV Feeder Name": APO },
      ],
    },
  ]);
  expect(r.feeders).toHaveLength(1);
  return r.feeders;
}

function saved(feeders: AnalyzerFeeder[]): SavedAnalyzerAnalysis {
  return {
    version: 1,
    savedAt: "2026-12-07T12:00:00.000Z",
    files: ["survey-1.xlsx"],
    farKm: 3,
    dupM: 30,
    feeders,
  };
}

describe("analyzerStore — IndexedDB save/restore", () => {
  beforeEach(() => installFakeIndexedDb());
  afterEach(() => uninstallFakeIndexedDb());

  it("round-trips an analysis: feeders, settings, files and saved-at come back identical", async () => {
    const feeders = fixtureFeeders();
    expect(await saveAnalyzerAnalysis(saved(feeders))).toBe(true);
    const loaded = await loadAnalyzerAnalysis();
    expect(loaded).not.toBeNull();
    expect(loaded!.version).toBe(1);
    expect(loaded!.savedAt).toBe("2026-12-07T12:00:00.000Z");
    expect(loaded!.files).toEqual(["survey-1.xlsx"]);
    expect(loaded!.farKm).toBe(3);
    expect(loaded!.dupM).toBe(30);
    expect(loaded!.feeders).toEqual(feeders);
    // The restored feeders still carry the DT rows the KML needs.
    expect(loaded!.feeders[0]!.dts[0]!.name).toBe("Alpha S/S");
    expect(loaded!.feeders[0]!.dts[0]!.sourceFile).toBe("survey-1.xlsx");
    expect(loaded!.feeders[0]!.dts[0]!.row["DT SLRN"]).toBe("S1");
    expect(await analyzerStorageAvailable()).toBe(true);
  });

  it("returns null when nothing was ever saved, and clear removes the saved analysis", async () => {
    expect(await loadAnalyzerAnalysis()).toBeNull();
    await saveAnalyzerAnalysis(saved(fixtureFeeders()));
    expect(await loadAnalyzerAnalysis()).not.toBeNull();
    expect(await clearAnalyzerAnalysis()).toBe(true);
    expect(await loadAnalyzerAnalysis()).toBeNull();
  });

  it("returns null for a malformed saved value instead of crashing", async () => {
    await fakeIdbPut("eih-analyzer", "analysis", "latest", "this is not json");
    expect(await loadAnalyzerAnalysis()).toBeNull();
    await fakeIdbPut("eih-analyzer", "analysis", "latest", JSON.stringify({ ...saved(fixtureFeeders()), version: 2 }));
    expect(await loadAnalyzerAnalysis()).toBeNull();
    await fakeIdbPut("eih-analyzer", "analysis", "latest", JSON.stringify({ ...saved(fixtureFeeders()), feeders: "nope" }));
    expect(await loadAnalyzerAnalysis()).toBeNull();
  });

  it("fails soft when IndexedDB is unavailable — no throw, just false/null", async () => {
    uninstallFakeIndexedDb();
    expect(await saveAnalyzerAnalysis(saved(fixtureFeeders()))).toBe(false);
    expect(await loadAnalyzerAnalysis()).toBeNull();
    expect(await clearAnalyzerAnalysis()).toBe(false);
    expect(await analyzerStorageAvailable()).toBe(false);
  });
});
