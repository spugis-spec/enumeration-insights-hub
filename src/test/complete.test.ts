import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  patchMany: vi.fn(async () => 0),
  upsertMany: vi.fn(),
  removeMany: vi.fn(),
  updateRow: vi.fn(),
  addRow: vi.fn(),
  safeId: (s: string) => s,
  listAll: vi.fn(async () => []),
}));
vi.mock("@/lib/field/db", () => db);
vi.mock("@/lib/field/firebase", () => ({ auth: () => ({ currentUser: { uid: "u1" } }), db: () => ({}), currentUser: async () => ({ uid: "u1" }) }));

import { completeDts } from "@/lib/field/complete";
import { buildModel } from "@/lib/field/data";

const dt = (id: string, status: string, o: any = {}): any => ({ id: `d-${id}`, dt_id: id, feeder_id: "F1", dt_name: `DT ${id}`, dt_type: null, status, status_note: null, ...o });
const feeder = { id: "f-F1", feeder_id: "F1", feeder_name: "Feeder F1", area: null, feeder_type: null, est_customer_points: null, start_date: null, locked: false } as any;
const en = { id: "e1", username: "ada", full_name: "Ada", phone: null, supervisor: null, active: true } as any;
const al = (dt_id: string, status = "active"): any => ({ id: `${dt_id}-e1`, dt_id, enumerator_id: "e1", allocated_by: null, allocated_on: "2026-10-01", due_date: null, notes: null, status, completed_on: null });
const sub = (dt_id: string): any => ({ id: `s-${dt_id}`, username: "ada", feeder_id: "F1", dt_id, captured_at: "2026-10-13T12:00:00", day: "2026-10-13", count: 2 });

const model = () =>
  buildModel({
    feeders: [feeder],
    dts: [
      dt("D1", "assigned"), // active allocation → completes
      dt("D2", "unassigned"), // captured before, no allocation → completes (the "Check DTs by date" idle case)
      dt("D3", "unassigned"), // no allocation, no capture → skipped by the guard
      dt("D4", "completed"), // already completed → untouched, not counted as skipped
      dt("D5", "assigned"), // only a cancelled allocation, no capture → skipped
    ],
    enumerators: [en],
    allocations: [al("D1"), al("D5", "cancelled")],
    submissions: [sub("D2")],
    vehicles: [], trips: [],
  });

describe("completeDts guard", () => {
  beforeEach(() => vi.clearAllMocks());

  it("completes DTs with an active allocation or a capture, and skips DTs with neither", async () => {
    const m = model();
    const res = await completeDts(m, m.dts);
    expect(res.completed).toBe(2);
    expect(res.skipped).toBe(2);
    expect(res.skippedIds).toEqual(["D3", "D5"]);
    const dtPatches = (db.patchMany.mock.calls as unknown as [string, any[]][]).find((c) => c[0] === "dts")![1];
    expect(dtPatches.map((p: any) => p.id)).toEqual(["d-D1", "d-D2"]);
    expect(dtPatches.every((p: any) => p.patch.status === "completed")).toBe(true);
    const allocPatches = (db.patchMany.mock.calls as unknown as [string, any[]][]).find((c) => c[0] === "allocations")![1];
    expect(allocPatches.map((p: any) => p.id)).toEqual(["D1-e1"]);
  });

  it("completes nothing and reports the skip when every DT lacks a holder and a capture", async () => {
    const m = model();
    const res = await completeDts(m, [m.dtById.get("D3")!]);
    expect(res).toEqual({ completed: 0, skipped: 1, skippedIds: ["D3"] });
    expect(db.patchMany).not.toHaveBeenCalled();
  });

  it("returns zero/zero for an already-completed list", async () => {
    const m = model();
    const res = await completeDts(m, [m.dtById.get("D4")!]);
    expect(res).toEqual({ completed: 0, skipped: 0, skippedIds: [] });
    expect(db.patchMany).not.toHaveBeenCalled();
  });
});
