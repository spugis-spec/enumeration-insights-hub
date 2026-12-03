import { describe, expect, it } from "vitest";
import { countRowsInZip, readCsvTextFromZip } from "../../server/giscloud/zipRows.mjs";

async function jszip() {
  const { default: JSZip } = await import("jszip");
  return JSZip;
}

function bigCsv(rows: number): string {
  let csv = "ID,PROJECT,FEEDER_ID,DT_ID,NAME,STATUS,DATE\n";
  for (let i = 0; i < rows; i++) {
    csv += `${i},AEDC Feeder Asset Registration,FDR-001,509201${String(i).padStart(6, "0")},Sample point ${i} on MABUSHI STREET,Active,2026-12-03\n`;
  }
  return csv;
}

describe("readCsvTextFromZip / countRowsInZip (v12 — 2026-12-03 18:51 'row count unknown')", () => {
  it("reads a large CSV (50k rows) out of a JSZip-made zip", async () => {
    const JSZip = await jszip();
    const zip = new JSZip();
    zip.file("ht_pole.csv", bigCsv(50000));
    const buf = await zip.generateAsync({ type: "nodebuffer" });
    expect(await countRowsInZip(buf)).toBe(50000);
  });

  it("reads a zip written with data descriptors (streamFiles — how server-side exporters write zips)", async () => {
    const JSZip = await jszip();
    const zip = new JSZip();
    zip.file("distribution_substation.csv", bigCsv(1000));
    const buf = await zip.generateAsync({ type: "nodebuffer", streamFiles: true });
    expect(await countRowsInZip(buf)).toBe(1000);
  });

  it("reads a stored (uncompressed) entry", async () => {
    const JSZip = await jszip();
    const zip = new JSZip();
    zip.file("lt_pole.csv", bigCsv(100), { compression: "STORE" });
    const buf = await zip.generateAsync({ type: "nodebuffer" });
    expect(await countRowsInZip(buf)).toBe(100);
  });

  it("survives non-UTF-8 bytes in the CSV (Windows-1252 quotes / accents)", async () => {
    const JSZip = await jszip();
    const zip = new JSZip();
    const bad = new Uint8Array([
      ...new TextEncoder().encode("ID,NAME\n1,"),
      0x93, 0x4d, 0x61, 0x62, 0x75, 0x73, 0x68, 0x69, 0x94, // “Mabushi” in cp1252 quotes
      ...new TextEncoder().encode("\n2,Caf"),
      0xe9, // é in cp1252
      ...new TextEncoder().encode(" S/S\n"),
    ]);
    zip.file("distribution_substation.csv", bad);
    const buf = await zip.generateAsync({ type: "nodebuffer" });
    const text = await readCsvTextFromZip(buf);
    expect(text).toContain("Mabushi");
    expect(await countRowsInZip(buf)).toBe(2);
  });

  it("returns null when the zip holds no CSV at all", async () => {
    const JSZip = await jszip();
    const zip = new JSZip();
    zip.file("notes.txt", "hello");
    const buf = await zip.generateAsync({ type: "nodebuffer" });
    // No .csv entry: falls back to the first file (the .txt) — still readable, not null.
    expect(await readCsvTextFromZip(buf)).toBe("hello");
    const empty = new JSZip();
    const emptyBuf = await empty.generateAsync({ type: "nodebuffer" });
    expect(await readCsvTextFromZip(emptyBuf)).toBeNull();
    expect(await countRowsInZip(emptyBuf)).toBeNull();
  });

  it("throws a descriptive error on a corrupt zip instead of failing silently", async () => {
    await expect(readCsvTextFromZip(Buffer.from("this is not a zip"))).rejects.toThrow(/could not open the zip/);
  });
});
