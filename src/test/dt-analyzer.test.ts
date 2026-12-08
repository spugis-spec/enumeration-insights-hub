import { describe, expect, it } from "vitest";
import {
  analyzeFeeders, duplicatesCsv, findColumn, googleMapsDirections, googleMapsPin, haversineKm, kmlAllFiles,
  kmlOneDt, kmlOneFeeder, kmlPair, kmlColorToHex, listTxt, nameSimilarity, normalizeName, normHeader,
  parseAnalyzerItems, shortFeeder, summaryCsv, type AnalyzerFeeder, type AnalyzerRow,
} from "@/lib/field/dtAnalyzer";

function rows(file: string, list: AnalyzerRow[]) {
  return { name: file, rows: list };
}

const HEADERS = ["DT Name", "DT SLRN", "DT Rating kVA", "DT Metering Status", "Latitude", "Longitude", "11kV Feeder Name"];

function dtRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    "DT Name": "Alpha S/S",
    "DT SLRN": "SLRN-1",
    "DT Rating kVA": "500 kVA",
    "DT Metering Status": "Metered",
    Latitude: "9.0765",
    Longitude: "7.3986",
    "11kV Feeder Name": "132KV APO TS_33KV FDR H5_R6_2B",
    ...over,
  };
}

describe("column detection", () => {
  it("finds columns by exact normalised header, then by contains", () => {
    const keys = HEADERS.map((raw) => ({ raw, n: normHeader(raw) }));
    expect(findColumn(keys, "11kvfeedername", "feedername")).toBe("11kV Feeder Name");
    expect(findColumn(keys, "latitude", "lat")).toBe("Latitude");
    expect(findColumn(keys, "longitude", "lon", "lng")).toBe("Longitude");
    expect(findColumn(keys, "dtname", "name")).toBe("DT Name");
    expect(findColumn(keys, "dtslrn", "slrn")).toBe("DT SLRN");
    expect(findColumn(keys, "dtratingkva", "rating")).toBe("DT Rating kVA");
    expect(findColumn(keys, "dtmeteringstatus", "metering")).toBe("DT Metering Status");
    // "contains" fallback: a header that only contains the key
    expect(findColumn([{ raw: "Feeder Name", n: "feedername" }], "11kvfeedername", "feedername")).toBe("Feeder Name");
    expect(findColumn([{ raw: "My Feeder Name Here", n: "myfeedernamehere" }], "11kvfeedername", "feedername")).toBe("My Feeder Name Here");
    expect(findColumn([{ raw: "Lat (deg)", n: "latdeg" }], "latitude", "lat")).toBe("Lat (deg)");
    expect(findColumn([{ raw: "X", n: "x" }], "latitude", "lat")).toBeNull();
  });

  it("rejects a file missing DT Name, Latitude or Longitude, naming it", () => {
    const { feeders, bad } = parseAnalyzerItems([
      rows("no-gps.csv", [{ "DT Name": "A", "11kV Feeder Name": "F1" }]),
      rows("ok.csv", [dtRow()]),
    ]);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain("no-gps.csv");
    expect(bad[0]).toContain("needs DT Name, Latitude and Longitude columns");
    expect(feeders).toHaveLength(1);
  });
});

describe("parsing + feeder grouping + source-file tracking", () => {
  it("groups by feeder column, falls back to the file name, tracks source files", () => {
    const { feeders, bad } = parseAnalyzerItems([
      rows("survey-a.csv", [dtRow(), dtRow({ "DT Name": "Bravo", Latitude: "9.0770", Longitude: "7.3990" })]),
      rows("survey-b.csv", [dtRow({ "DT Name": "Charlie", "11kV Feeder Name": "" })]),
      rows("survey-c.csv", [dtRow({ "DT Name": "Delta", "11kV Feeder Name": "132KV JABI TS_33KV FDR 1" })]),
    ]);
    expect(bad).toEqual([]);
    expect(feeders.map((f) => f.name)).toEqual([
      "132KV APO TS_33KV FDR H5_R6_2B",
      "132KV JABI TS_33KV FDR 1",
      "survey-b",
    ]);
    const apo = feeders[0]!;
    expect(apo.dts).toHaveLength(2);
    expect(apo.files).toEqual(["survey-a.csv"]);
    expect(apo.dts[0]!.sourceFile).toBe("survey-a.csv");
    // Same feeder from a second file adds to its file list.
    const { feeders: f2 } = parseAnalyzerItems([
      rows("a.csv", [dtRow()]),
      rows("b.csv", [dtRow({ "DT Name": "Echo" })]),
    ]);
    expect(f2[0]!.files).toEqual(["a.csv", "b.csv"]);
    expect(f2[0]!.dts.map((d) => d.sourceFile)).toEqual(["a.csv", "b.csv"]);
  });

  it("parses kva, metering, (unnamed) and No GPS rows", () => {
    const { feeders } = parseAnalyzerItems([
      rows("x.csv", [
        dtRow({ "DT Name": "  ", Latitude: "9.0765", Longitude: "7.3986" }),
        dtRow({ "DT Name": "NoGps", Latitude: "", Longitude: "" }),
        dtRow({ "DT Name": "ZeroZero", Latitude: "0", Longitude: "0" }),
        dtRow({ "DT Name": "BadLat", Latitude: "91", Longitude: "7.4", "DT Rating kVA": "abc", "DT Metering Status": "unmetered" }),
      ]),
    ]);
    const dts = feeders[0]!.dts;
    expect(dts[0]!.name).toBe("(unnamed)");
    expect(dts[0]!.kva).toBe(500);
    expect(dts[0]!.metered).toBe(true);
    expect(dts[1]!.lat).toBeNull(); // no GPS
    expect(dts[2]!.lat).toBeNull(); // (0,0) is not valid
    expect(dts[3]!.lat).toBeNull(); // |lat| > 90
    expect(dts[3]!.kva).toBe(0);
    expect(dts[3]!.metered).toBe(false);
    // Rows with neither name nor latitude are skipped entirely.
    const { feeders: f2 } = parseAnalyzerItems([rows("y.csv", [dtRow({ "DT Name": "", Latitude: "" })])]);
    expect(f2).toHaveLength(0);
  });
});

describe("far-out flag", () => {
  it("flags a DT 5 km from its feeder's median at the 3 km default", () => {
    const cluster = (name: string, lat: string) => dtRow({ "DT Name": name, Latitude: lat, Longitude: "7.3986", "DT SLRN": `S-${name}` });
    const { feeders } = parseAnalyzerItems([
      rows("f.csv", [
        cluster("A", "9.0765"), cluster("B", "9.0766"), cluster("C", "9.0764"),
        cluster("FarOne", "9.1215"), // ~5 km north
      ]),
    ]);
    const { feeders: out } = analyzeFeeders(feeders, 3, 30);
    expect(out[0]!.far).toEqual(["FarOne"]);
    // Widening the threshold to 10 km clears the flag.
    expect(analyzeFeeders(feeders, 10, 30).feeders[0]!.far).toEqual([]);
    expect(out[0]!.missing).toBe(0);
  });
});

describe("name similarity", () => {
  it("normalises s/s and crescent spellings", () => {
    // s/s → " substation " then "substation" → " ss " (the standalone's own
    // two-step normalisation), cresent → crescent, sub station → ss.
    expect(normalizeName("Alpha S/S")).toBe("alpha ss");
    expect(normalizeName("Beta Cresent")).toBe("beta crescent");
    expect(normalizeName("Gamma Sub Station")).toBe("gamma ss");
    expect(nameSimilarity("alpha substation", "alpha substation")).toBe(1);
    expect(nameSimilarity("alpha", "alpha")).toBe(1);
    expect(nameSimilarity("alpha", "beta")).toBeLessThan(0.8);
  });

  it("haversine: ~5 km apart for 0.045 degrees of latitude", () => {
    const d = haversineKm(9.0765, 7.3986, 9.1215, 7.3986);
    expect(d).toBeGreaterThan(4.9);
    expect(d).toBeLessThan(5.1);
  });
});

function feederWith(name: string, dts: { name: string; slrn?: string; lat: string; lon: string; file: string }[]): AnalyzerFeeder {
  return {
    name,
    files: [...new Set(dts.map((d) => d.file))],
    dts: dts.map((d) => ({
      name: d.name, slrn: d.slrn ?? "", rating: "500", kva: 500, metered: false,
      lat: parseFloat(d.lat), lon: parseFloat(d.lon), row: {}, sourceFile: d.file,
    })),
    far: [], missing: 0, kva: dts.length * 500, metered: 0,
  };
}

describe("duplicates", () => {
  it("finds the old cross-feeder case (same SLRN across feeders)", () => {
    const feeders = [
      feederWith("FDR A", [{ name: "Alpha", slrn: "S1", lat: "9.0765", lon: "7.3986", file: "a.csv" }]),
      feederWith("FDR B", [{ name: "Alpha copy", slrn: "S1", lat: "9.0766", lon: "7.3987", file: "b.csv" }]),
    ];
    const { dups } = analyzeFeeders(feeders, 3, 30);
    expect(dups).toHaveLength(1);
    expect(dups[0]!.why).toContain("Same SLRN");
    expect(dups[0]!.across).toBe("feeders + files");
  });

  it("finds the NEW cross-file same-feeder case", () => {
    const feeders = [
      feederWith("FDR A", [
        { name: "Alpha S/S", slrn: "S1", lat: "9.0765", lon: "7.3986", file: "survey-1.csv" },
        { name: "Alpha S/S", slrn: "S1", lat: "9.0765", lon: "7.3986", file: "survey-2.csv" },
      ]),
    ];
    const { dups } = analyzeFeeders(feeders, 3, 30);
    expect(dups).toHaveLength(1);
    expect(dups[0]!.across).toBe("files");
    expect(dups[0]!.a.dt.sourceFile).toBe("survey-1.csv");
    expect(dups[0]!.b.dt.sourceFile).toBe("survey-2.csv");
  });

  it("does NOT flag the same DT twice within one file on one feeder", () => {
    const feeders = [
      feederWith("FDR A", [
        { name: "Alpha", slrn: "S1", lat: "9.0765", lon: "7.3986", file: "a.csv" },
        { name: "Alpha", slrn: "S1", lat: "9.0765", lon: "7.3986", file: "a.csv" },
      ]),
    ];
    expect(analyzeFeeders(feeders, 3, 30).dups).toHaveLength(0);
  });

  it("flags same spot and similar names, and skips far-apart different names", () => {
    const feeders = [
      feederWith("FDR A", [{ name: "Alpha S/S", lat: "9.0765", lon: "7.3986", file: "a.csv" }]),
      feederWith("FDR B", [
        { name: "Alpha S/S", lat: "9.0766", lon: "7.3987", file: "b.csv" }, // same name, ~15 m
        { name: "Alph S/S", lat: "9.0765", lon: "7.3986", file: "b.csv" }, // similar name, same spot
        { name: "Zulu", lat: "9.2000", lon: "7.5000", file: "b.csv" }, // far away, different name
      ]),
    ];
    const { dups } = analyzeFeeders(feeders, 3, 30);
    expect(dups.map((d) => d.b.dt.name)).toEqual(["Alph S/S", "Alpha S/S"]);
    expect(dups[0]!.why).toContain("Same spot");
    expect(dups[1]!.why).toContain("Same name");
    // A '/' SLRN never counts as the same SLRN.
    const slash = [
      feederWith("FDR A", [{ name: "One", slrn: "/", lat: "9.0765", lon: "7.3986", file: "a.csv" }]),
      feederWith("FDR B", [{ name: "Two", slrn: "/", lat: "9.0800", lon: "7.3986", file: "b.csv" }]),
    ];
    expect(analyzeFeeders(slash, 3, 30).dups).toHaveLength(0);
  });

  it("duplicates CSV has File A / File B and Across columns", () => {
    const feeders = [
      feederWith("FDR A", [{ name: "Alpha", slrn: "S1", lat: "9.0765", lon: "7.3986", file: "a.csv" }]),
      feederWith("FDR B", [{ name: "Alpha", slrn: "S1", lat: "9.0766", lon: "7.3987", file: "b.csv" }]),
    ];
    const { dups } = analyzeFeeders(feeders, 3, 30);
    const csv = duplicatesCsv(dups);
    expect(csv.split("\r\n")[0]).toBe('"DT A","Feeder A","File A","DT B","Feeder B","File B","Metres apart","Why","Across"');
    expect(csv).toContain('"a.csv"');
    expect(csv).toContain('"b.csv"');
    expect(csv).toContain('"feeders + files"');
  });
});

describe("KML", () => {
  const feeders = [
    feederWith("132KV APO TS_33KV FDR H5_R6_2B", [{ name: "Alpha S/S", slrn: "S1", lat: "9.0765", lon: "7.3986", file: "a.csv" }]),
    feederWith("132KV JABI TS_33KV FDR 1", [{ name: "Beta", slrn: "S1", lat: "9.0800", lon: "7.4000", file: "b.csv" }]),
  ];

  it("per-feeder KML is valid XML with the DT name and coordinates", () => {
    const kml = kmlOneFeeder(feeders, 0);
    expect(kml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(kml).toContain("<Placemark><name>Alpha S/S</name>");
    expect(kml).toContain("<coordinates>7.3986,9.0765,0</coordinates>");
    expect(kml).toContain("ff2a2aff"); // first palette colour
    expect(kml).toContain("</kml>");
  });

  it("per-DT KML has exactly one placemark for that DT", () => {
    const dt = feeders[0]!.dts[0]!;
    const kml = kmlOneDt(dt, feeders[0]!, 0);
    expect(kml).toContain("<name>Alpha S/S</name>");
    expect(kml).toContain("<coordinates>7.3986,9.0765,0</coordinates>");
    expect((kml.match(/<Placemark>/g) ?? []).length).toBe(1);
  });

  it("all-files KML has a combined file plus one per feeder, named from the short feeder name", () => {
    const files = kmlAllFiles(feeders);
    expect(Object.keys(files).sort()).toEqual(["132KV_APO_TS_33KV_FDR_H5_R6_2B.kml", "132KV_JABI_TS_33KV_FDR_1.kml", "ALL_FEEDERS.kml"]);
    expect(files["ALL_FEEDERS.kml"]).toContain("<Folder><name>132KV APO TS_33KV FDR H5_R6_2B (1)</name>");
    expect(files["ALL_FEEDERS.kml"]).toContain("Alpha S/S");
    expect(files["ALL_FEEDERS.kml"]).toContain("Beta");
  });

  it("pair KML has both feeders' folders plus a highlighted Matched pair folder", () => {
    const { dups } = analyzeFeeders(feeders, 3, 30);
    expect(dups).toHaveLength(1);
    const kml = kmlPair(dups[0]!);
    expect(kml).toContain("<Folder><name>Matched pair</name>");
    expect(kml).toContain("MATCH A: Alpha S/S");
    expect(kml).toContain("MATCH B: Beta");
    expect(kml).toContain('id="sd"');
    expect(kml).toContain("<coordinates>7.3986,9.0765,0</coordinates>");
  });

  it("short() strips everything up to FDR_ (when the name has FDR_ joined) and colours convert to hex for the map", () => {
    expect(shortFeeder("132KV APO TS_33KV FDR_H5_R6_2B")).toBe("FDR_H5_R6_2B");
    // A name with "FDR " (space) has no "FDR_" to strip, so it stays whole — same as the standalone file.
    expect(shortFeeder("132KV APO TS_33KV FDR H5_R6_2B")).toBe("132KV APO TS_33KV FDR H5_R6_2B");
    expect(kmlColorToHex("ff2a2aff")).toBe("#ff2a2a");
    expect(kmlColorToHex("ff1f9bff")).toBe("#ff9b1f");
  });

  it("summary CSV and name lists keep the standalone format", () => {
    expect(summaryCsv(feeders).split("\r\n")[0]).toBe('"Feeder","DTs","Total kVA","Metered","No GPS","Far out","Source files"');
    expect(summaryCsv(feeders)).toContain('"TOTAL"');
    expect(listTxt(feeders)).toContain("Total DTs: 2");
    expect(listTxt(feeders)).toContain("1. Alpha S/S");
  });
});

describe("Google Maps links", () => {
  const a = feederWith("FDR A", [{ name: "Alpha", lat: "9.0765", lon: "7.3986", file: "a.csv" }]).dts[0]!;
  const b = feederWith("FDR B", [{ name: "Beta", lat: "9.08", lon: "7.4", file: "b.csv" }]).dts[0]!;
  it("builds a directions link between the pair and single-pin links", () => {
    expect(googleMapsDirections(a, b)).toBe(
      "https://www.google.com/maps/dir/?api=1&origin=9.0765,7.3986&destination=9.08,7.4&travelmode=walking",
    );
    expect(googleMapsPin(a)).toBe("https://www.google.com/maps/search/?api=1&query=9.0765,7.3986");
    expect(googleMapsPin(b)).toBe("https://www.google.com/maps/search/?api=1&query=9.08,7.4");
  });
});
