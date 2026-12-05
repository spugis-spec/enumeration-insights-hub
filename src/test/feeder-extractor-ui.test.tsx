import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as XLSX from "xlsx";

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
  patchMany: vi.fn(async () => 0),
  upsertMany: vi.fn(async () => {}),
  removeMany: vi.fn(async () => 0),
  updateRow: vi.fn(async () => {}),
  addRow: vi.fn(async () => "id"),
  safeId: (s: string) => s.replace(/\//g, "_"),
  listAll: vi.fn(async () => []),
}));
vi.mock("@/lib/field/db", () => db);
const dataTools = vi.hoisted(() => ({
  createSnapshot: vi.fn(async () => "snap1"),
  logUpload: vi.fn(async () => {}),
}));
vi.mock("@/lib/field/dataTools", () => dataTools);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { buildModel } from "@/lib/field/data";
import { FeederExtractor } from "@/components/field/FeederExtractor";

beforeEach(() => vi.clearAllMocks());

/** The saved database: one feeder with one assigned DT (with an allocation). */
const model = () =>
  buildModel({
    feeders: [
      { id: "f1", feeder_id: "501101", feeder_name: "Feeder One", area: "APO", feeder_type: "33KV", est_customer_points: null, start_date: null, target_per_staff_day: null, working_days_per_week: null },
    ] as any[],
    dts: [
      { id: "d1", dt_id: "509201081401", feeder_id: "501101", dt_name: "Alpha DT", dt_type: "POLE", status: "assigned", status_note: null },
    ] as any[],
    enumerators: [{ id: "e1", username: "ada", full_name: "Ada A", phone: null, supervisor: null, active: true }] as any[],
    allocations: [
      { id: "a1", dt_id: "509201081401", enumerator_id: "e1", status: "active", allocated_on: "2026-10-01", due_date: null, notes: null, completed_on: null, allocated_by: null },
    ] as any[],
    submissions: [],
    vehicles: [],
    trips: [],
  });

function xlsxFile(name: string, aoa: unknown[][]) {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  return new File([buf], name);
}

describe("FeederExtractor — mock end-to-end", () => {
  it("extracts from a small source file, skips the DT already in the database, and adds the new DTs", async () => {
    const onAdded = vi.fn();
    render(<FeederExtractor m={model()} onAdded={onAdded} />);

    // Step 1: source file. D1 is already in the database; D2 is new on the same
    // feeder; D3/D4 are new on feeder 501102, written once with D4's feeder cells blank.
    const src = xlsxFile("source.xlsx", [
      ["dss_id", "feeder_id", "dss_name", "dss_type", "area_id", "feeder_type", "long_x", "lat_y"],
      ["509201081401", "501101", "Alpha DT", "pole", "APO", "33KV", "7.1", "9.1"],
      ["509201081402", "501101", "Bravo DT", "pole", "APO", "33KV", "7.2", "9.2"],
      ["509201081403", "501102", "Charlie DT", "pole", "WUSE", "11KV", "7.3", "9.3"],
      ["509201081404", "", "Delta DT", "pole", "", "", "7.4", "9.4"],
    ]);
    fireEvent.change(screen.getByLabelText("Choose .zip / Excel / CSV file"), { target: { files: [src] } });
    await waitFor(() => expect(screen.getByText(/4 rows loaded from 1 file, 2 different feeder IDs/)).toBeTruthy());

    // Step 4: helper file names the brand-new feeder.
    const hlp = xlsxFile("helper.xlsx", [
      ["feeder_id", "feeder_name"],
      ["501102", "Feeder Two"],
    ]);
    fireEvent.change(screen.getByLabelText("Choose feeder name file"), { target: { files: [hlp] } });
    await waitFor(() => expect(screen.getByText(/1 feeder names loaded/)).toBeTruthy());

    // Step 5: stats — 1 already in the database, 3 new (D4's blank feeder filled down).
    expect(screen.getByText("Already in lookup")).toBeTruthy();
    expect(screen.getByText("New rows added")).toBeTruthy();
    // The preview shows only the new rows, with the feeder name from the helper.
    expect(screen.getByText("Bravo DT")).toBeTruthy();
    expect(screen.getByText("Charlie DT")).toBeTruthy();
    expect(screen.getByText("Delta DT")).toBeTruthy();
    expect(screen.getAllByText("Feeder Two")).toHaveLength(2); // Charlie + Delta share the new feeder
    expect(screen.queryByText("Alpha DT")).toBeNull();

    // Add them: confirm first, then the write.
    fireEvent.click(screen.getByRole("button", { name: /Add new DTs to database \(3\)/ }));
    const confirm = await screen.findByRole("button", { name: "Add 3 DTs" });
    expect(screen.getByText(/1 new feeder/)).toBeTruthy();
    expect(screen.getByText(/501102 \(Feeder Two\)/)).toBeTruthy();
    fireEvent.click(confirm);

    await waitFor(() => expect(db.upsertMany).toHaveBeenCalledTimes(2));
    const feederCall = db.upsertMany.mock.calls.find((c) => c[0] === "feeders")!;
    expect(feederCall[1]).toEqual([
      { feeder_id: "501102", feeder_name: "Feeder Two", area: "WUSE", feeder_type: "11KV" },
    ]);
    const dtCall = db.upsertMany.mock.calls.find((c) => c[0] === "dts")!;
    const written = dtCall[1] as any[];
    expect(written.map((d) => d.dt_id).sort()).toEqual(["509201081402", "509201081403", "509201081404"]);
    // Every new DT is created unassigned, with its coordinates; the existing DT
    // (assigned, with an allocation) is never written.
    expect(written.every((d) => d.status === "unassigned")).toBe(true);
    expect(written.find((d) => d.dt_id === "509201081402")).toMatchObject({ feeder_id: "501101", lat: 9.2, lng: 7.2 });
    expect(written.find((d) => d.dt_id === "509201081404")).toMatchObject({ feeder_id: "501102" });
    expect(written.some((d) => d.dt_id === "509201081401")).toBe(false);

    // A restore point first, an upload log entry, and a clear summary.
    expect(dataTools.createSnapshot).toHaveBeenCalledTimes(1);
    expect(dataTools.logUpload).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "lookup", dts: 3, feeders: 1 }),
    );
    await waitFor(() =>
      expect(
        screen.getByText(/Added 3 DTs to the database and created 1 new feeder \(501102\) · 1 skipped as already there/),
      ).toBeTruthy(),
    );
    expect(onAdded).toHaveBeenCalled();
  });

  it("uses an uploaded lookup file instead of the database when that mode is chosen", async () => {
    render(<FeederExtractor m={model()} onAdded={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Upload a lookup file" }));
    const lkp = xlsxFile("lookup.xlsx", [
      ["FEEDER NAME", "FEEDER_ID", "AREA", "FEEDER_TYPE", "DT_NAME", "DT_ID", "DT_TYPE", "STATUS", "LONGITUDE", "LATITUDE"],
      ["Feeder One", "501101", "APO", "33KV", "Alpha DT", "509201081401", "POLE", "completed", "7.1", "9.1"],
    ]);
    fireEvent.change(screen.getByLabelText("Choose lookup file"), { target: { files: [lkp] } });
    await waitFor(() => expect(screen.getByText(/1 existing rows loaded/)).toBeTruthy());

    const src = xlsxFile("source.xlsx", [
      ["dss_id", "feeder_id", "dss_name", "dss_type", "area_id", "feeder_type", "long_x", "lat_y"],
      ["509201081401", "501101", "Alpha DT", "pole", "APO", "33KV", "7.1", "9.1"],
      ["509201081402", "501101", "Bravo DT", "pole", "APO", "33KV", "7.2", "9.2"],
    ]);
    fireEvent.change(screen.getByLabelText("Choose .zip / Excel / CSV file"), { target: { files: [src] } });
    await waitFor(() => expect(screen.getByText(/2 rows loaded/)).toBeTruthy());
    // Only Bravo is new; the preview shows it alone.
    expect(screen.getByText("Bravo DT")).toBeTruthy();
    expect(screen.queryByText("Alpha DT")).toBeNull();
    expect(screen.getByRole("button", { name: /Add new DTs to database \(1\)/ })).toBeTruthy();
  });
});
