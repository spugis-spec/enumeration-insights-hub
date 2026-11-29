import { describe, expect, it } from "vitest";
import type { CaptureRow } from "@/lib/field/captureEngine";
import { buildModel } from "@/lib/field/data";
import { mergeFileCheckScan, missingAssignedDts, scanFileCheckRows } from "@/lib/field/fileCheck";

const feeder = (id: string): any => ({ id: `f-${id}`, feeder_id: id, feeder_name: `Feeder ${id}`, area: null, feeder_type: null, est_customer_points: null, start_date: null, locked: false });
const dt = (id: string, f = "F1", o: any = {}): any => ({ id: `d-${id}`, dt_id: id, feeder_id: f, dt_name: `DT ${id}`, dt_type: null, status: "assigned", status_note: null, ...o });
const en = (id: string, username: string, name: string): any => ({ id, username, full_name: name, phone: null, supervisor: null, active: true });
const al = (dt_id: string, enumerator_id: string, o: any = {}): any => ({ id: `${dt_id}-${enumerator_id}`, dt_id, enumerator_id, allocated_by: null, allocated_on: "2026-10-01", due_date: null, notes: null, status: "active", completed_on: null, ...o });

// D1 assigned, appears on the second date only; D2 assigned, appears on the first date;
// D3 assigned, appears on neither; D4 unassigned, appears on neither; D5 completed, appears on neither.
const model = () =>
  buildModel({
    feeders: [feeder("F1")],
    dts: [
      dt("D1", "F1"),
      dt("D2", "F1"),
      dt("D3", "F1"),
      dt("D4", "F1", { status: "unassigned" }),
      dt("D5", "F1", { status: "completed" }),
    ],
    enumerators: [en("e1", "ada", "Ada")],
    allocations: [al("D1", "e1"), al("D2", "e1"), al("D3", "e1")],
    submissions: [], vehicles: [], trips: [],
  });

const row = (dtId: string | null, time: string): CaptureRow => ({ username: "ada", feeder: "F1", "DT ID": dtId, time, fid: "7" });
const rows: CaptureRow[] = [
  row("D2", "2026-10-13 12:00:00"),
  row("D1", "2026-10-14 12:00:00"),
  row('="D1"', "2026-10-14 13:00:00"), // Excel text-forcing format still matches D1
  row("D9", "2026-10-14 12:00:00"), // not in the lookup
];

describe("scanFileCheckRows (multi-date)", () => {
  it("a DT appearing on the second date only counts as found (union across dates)", () => {
    const scan = scanFileCheckRows(rows, ["2026-10-13", "2026-10-14"]);
    expect([...scan.dts].sort()).toEqual(["D1", "D2", "D9"]);
    expect(scan.totalRows).toBe(4);
    expect(scan.perDate).toEqual([
      { date: "2026-10-13", rows: 1, withDt: 1 },
      { date: "2026-10-14", rows: 3, withDt: 3 },
    ]);
  });

  it("a DT appearing on only one of two dates is still found; a DT on neither is not", () => {
    const scan = scanFileCheckRows(rows, ["2026-10-13", "2026-10-14"]);
    const missing = missingAssignedDts(model(), "F1", scan.dts);
    expect(missing.map((x) => x.dt.dt_id)).toEqual(["D3"]);
  });

  it("a date with no rows is reported per date, not silently treated as all missing", () => {
    const scan = scanFileCheckRows(rows, ["2026-10-13", "2026-10-15"]);
    expect(scan.perDate.find((p) => p.date === "2026-10-15")).toEqual({ date: "2026-10-15", rows: 0, withDt: 0 });
    expect(scan.perDate.find((p) => p.date === "2026-10-13")!.rows).toBe(1);
    // D1 only appears on 2026-10-14, which was not chosen, so it is missing alongside D3.
    expect(missingAssignedDts(model(), "F1", scan.dts).map((x) => x.dt.dt_id)).toEqual(["D1", "D3"]);
  });

  it("chunk scans merge into the same result as one whole scan", () => {
    const whole = scanFileCheckRows(rows, ["2026-10-13", "2026-10-14"]);
    const acc = scanFileCheckRows([], ["2026-10-13", "2026-10-14"]);
    mergeFileCheckScan(acc, scanFileCheckRows(rows.slice(0, 2), ["2026-10-13", "2026-10-14"]));
    mergeFileCheckScan(acc, scanFileCheckRows(rows.slice(2), ["2026-10-13", "2026-10-14"]));
    expect([...acc.dts].sort()).toEqual([...whole.dts].sort());
    expect(acc.perDate).toEqual(whole.perDate);
    expect(acc.totalRows).toBe(whole.totalRows);
  });
});

describe("missingAssignedDts", () => {
  it("stays assigned-only: unassigned and completed DTs are never listed", () => {
    const scan = scanFileCheckRows(rows, ["2026-10-13", "2026-10-14"]);
    const ids = missingAssignedDts(model(), "F1", scan.dts).map((x) => x.dt.dt_id);
    expect(ids).toEqual(["D3"]);
    expect(ids).not.toContain("D4");
    expect(ids).not.toContain("D5");
  });

  it("names the holder and the assigned kind", () => {
    const scan = scanFileCheckRows(rows, ["2026-10-13"]);
    const d3 = missingAssignedDts(model(), "F1", scan.dts).find((x) => x.dt.dt_id === "D3")!;
    expect(d3.holders).toEqual(["Ada"]);
    expect(d3.kind).toBe("Assigned");
  });
});
