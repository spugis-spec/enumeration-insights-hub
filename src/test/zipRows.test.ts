import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { countRowsInZip, readCsvTextFromZip } from "../../server/giscloud/zipRows.mjs";
import { createZip } from "../../server/giscloud/zipWrite.mjs";
import { countCsvRows } from "@/lib/giscloud";

function bigCsv(rows: number): string {
  let csv = "ID,PROJECT,FEEDER_ID,DT_ID,NAME,STATUS,DATE\n";
  for (let i = 0; i < rows; i++) {
    csv += `${i},AEDC Feeder Asset Registration,FDR-001,509201${String(i).padStart(6, "0")},Sample point ${i} on MABUSHI STREET,Active,2026-12-03\n`;
  }
  return csv;
}

describe("readCsvTextFromZip / countRowsInZip (v12 — 2026-12-03 18:51 'row count unknown'; v15 — no jszip)", () => {
  it("reads a large CSV (50k rows) out of a deflated zip, like GISCloud's real zips", async () => {
    const buf = createZip([{ name: "ht_pole.csv", data: bigCsv(50000) }], { compress: true });
    expect(await countRowsInZip(buf)).toBe(50000);
  });

  it("reads a zip written with data descriptors (streamFiles — how server-side exporters write zips)", async () => {
    const buf = createZip([{ name: "distribution_substation.csv", data: bigCsv(1000) }], {
      compress: true,
      streamFiles: true,
    });
    expect(await countRowsInZip(buf)).toBe(1000);
  });

  it("reads a stored (uncompressed) entry", async () => {
    const buf = createZip([{ name: "lt_pole.csv", data: bigCsv(100) }]);
    expect(await countRowsInZip(buf)).toBe(100);
  });

  it("survives non-UTF-8 bytes in the CSV (Windows-1252 quotes / accents)", async () => {
    const bad = new Uint8Array([
      ...new TextEncoder().encode("ID,NAME\n1,"),
      0x93, 0x4d, 0x61, 0x62, 0x75, 0x73, 0x68, 0x69, 0x94, // “Mabushi” in cp1252 quotes
      ...new TextEncoder().encode("\n2,Caf"),
      0xe9, // é in cp1252
      ...new TextEncoder().encode(" S/S\n"),
    ]);
    const buf = createZip([{ name: "distribution_substation.csv", data: bad }]);
    const text = await readCsvTextFromZip(buf);
    expect(text).toContain("Mabushi");
    expect(await countRowsInZip(buf)).toBe(2);
  });

  it("returns null when the zip holds no CSV at all", async () => {
    const buf = createZip([{ name: "notes.txt", data: "hello" }]);
    // No .csv entry: falls back to the first file (the .txt) — still readable, not null.
    expect(await readCsvTextFromZip(buf)).toBe("hello");
    const emptyBuf = createZip([]);
    expect(await readCsvTextFromZip(emptyBuf)).toBeNull();
    expect(await countRowsInZip(emptyBuf)).toBeNull();
  });

  it("throws a descriptive error on a corrupt zip instead of failing silently", async () => {
    await expect(readCsvTextFromZip(Buffer.from("this is not a zip"))).rejects.toThrow(/could not open the zip/);
  });

  it("mock-zip round trip: the runner's own zip writer reads back the same row count the Dashboard counts", async () => {
    // The exact inner filename the live Issue Log zip uses.
    const csv = bigCsv(1234);
    const buf = createZip([{ name: "issue_log.csv", data: csv }]);
    expect(await readCsvTextFromZip(buf)).toBe(csv);
    expect(await countRowsInZip(buf)).toBe(1234);
    expect(await countRowsInZip(buf)).toBe(countCsvRows(csv));
  });

  it("the runner never imports jszip (v15 — its absence in node_modules broke every row-count read)", () => {
    // Match a real import/require, not the word in a comment explaining why.
    const importPattern = /(?:import\s*\(?\s*|require\s*\(\s*|from\s+)["']jszip["']/;
    for (const file of ["server/giscloud/runner.mjs", "server/giscloud/zipRows.mjs", "server/giscloud/zipWrite.mjs", "server/giscloud/pageState.mjs"]) {
      expect(readFileSync(file, "utf-8")).not.toMatch(importPattern);
    }
    // …and this test file itself builds its zips without it either.
    expect(readFileSync("src/test/zipRows.test.ts", "utf-8")).not.toMatch(importPattern);
  });
});
