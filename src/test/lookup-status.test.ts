import { describe, expect, it } from "vitest";
import { buildWorkEvidenceSet, lookupStatusFor, normaliseLookupStatus } from "@/lib/field/lookupStatus";
import { buildModel } from "@/lib/field/data";

describe("normaliseLookupStatus", () => {
  it("accepts the app's DT statuses, case- and spacing-insensitively", () => {
    expect(normaliseLookupStatus("completed")).toBe("completed");
    expect(normaliseLookupStatus(" COMPLETED ")).toBe("completed");
    expect(normaliseLookupStatus("Assigned")).toBe("assigned");
    expect(normaliseLookupStatus("unassigned")).toBe("unassigned");
    expect(normaliseLookupStatus("Problematic")).toBe("problematic");
    expect(normaliseLookupStatus("access denied")).toBe("access_denied");
    expect(normaliseLookupStatus("Access_Denied")).toBe("access_denied");
  });

  it("maps 'complete' to 'completed'", () => {
    expect(normaliseLookupStatus("Complete")).toBe("completed");
    expect(normaliseLookupStatus(" complete ")).toBe("completed");
  });

  it("rejects blank, non-string and unknown values", () => {
    expect(normaliseLookupStatus("")).toBeNull();
    expect(normaliseLookupStatus("   ")).toBeNull();
    expect(normaliseLookupStatus(null)).toBeNull();
    expect(normaliseLookupStatus(undefined)).toBeNull();
    expect(normaliseLookupStatus(42)).toBeNull();
    expect(normaliseLookupStatus("done")).toBeNull();
    expect(normaliseLookupStatus("in progress")).toBeNull();
  });
});

describe("lookupStatusFor", () => {
  it("applies a non-work status when the DT is new (no current status)", () => {
    expect(lookupStatusFor(undefined, "problematic")).toBe("problematic");
    expect(lookupStatusFor(null, "unassigned")).toBe("unassigned");
    expect(lookupStatusFor("", "access_denied")).toBe("access_denied");
  });

  it("applies a non-work status when the DT is currently unassigned", () => {
    expect(lookupStatusFor("unassigned", "problematic")).toBe("problematic");
    expect(lookupStatusFor("unassigned", "access_denied")).toBe("access_denied");
  });

  it("applies file 'completed'/'assigned' when the DT is new or unassigned AND there is evidence somebody worked on it", () => {
    const ev = { hasWorkEvidence: true };
    expect(lookupStatusFor(undefined, "completed", ev)).toBe("completed");
    expect(lookupStatusFor(null, "assigned", ev)).toBe("assigned");
    expect(lookupStatusFor("unassigned", "completed", ev)).toBe("completed");
    expect(lookupStatusFor("unassigned", "assigned", ev)).toBe("assigned");
  });

  it("ignores file 'completed'/'assigned' when there is no evidence somebody worked on the DT — the guard", () => {
    // No opts at all (fail-closed), and explicitly no evidence: both stay unassigned.
    expect(lookupStatusFor(undefined, "completed")).toBeNull();
    expect(lookupStatusFor(null, "assigned")).toBeNull();
    expect(lookupStatusFor("unassigned", "completed")).toBeNull();
    expect(lookupStatusFor("unassigned", "assigned")).toBeNull();
    expect(lookupStatusFor(undefined, "completed", { hasWorkEvidence: false })).toBeNull();
    expect(lookupStatusFor("unassigned", "assigned", { hasWorkEvidence: false })).toBeNull();
  });

  it("never overwrites a status recorded in the app, even with evidence", () => {
    const ev = { hasWorkEvidence: true };
    expect(lookupStatusFor("assigned", "completed", ev)).toBeNull();
    expect(lookupStatusFor("assigned", "unassigned", ev)).toBeNull();
    expect(lookupStatusFor("completed", "unassigned", ev)).toBeNull();
    expect(lookupStatusFor("completed", "problematic", ev)).toBeNull();
    expect(lookupStatusFor("problematic", "completed", ev)).toBeNull();
    expect(lookupStatusFor("access_denied", "completed", ev)).toBeNull();
  });

  it("returns null for blank or unknown file values, whatever the current status", () => {
    expect(lookupStatusFor("unassigned", "")).toBeNull();
    expect(lookupStatusFor("unassigned", null)).toBeNull();
    expect(lookupStatusFor(undefined, undefined)).toBeNull();
    expect(lookupStatusFor("unassigned", "nonsense")).toBeNull();
    expect(lookupStatusFor("completed", "also nonsense")).toBeNull();
  });

  it("normalises the file value before applying it", () => {
    expect(lookupStatusFor("unassigned", "Complete", { hasWorkEvidence: true })).toBe("completed");
    expect(lookupStatusFor(undefined, " COMPLETED ", { hasWorkEvidence: true })).toBe("completed");
  });

  it("file 'unassigned' over an unassigned DT returns 'unassigned' (harmless rewrite)", () => {
    expect(lookupStatusFor("unassigned", "unassigned")).toBe("unassigned");
    expect(lookupStatusFor(undefined, "unassigned")).toBe("unassigned");
  });
});

describe("buildWorkEvidenceSet", () => {
  const dt = (id: string, o: any = {}): any => ({ id: `d-${id}`, dt_id: id, feeder_id: "F1", dt_name: `DT ${id}`, dt_type: null, status: "unassigned", status_note: null, ...o });
  const feeder = { id: "f-F1", feeder_id: "F1", feeder_name: "Feeder F1", area: null, feeder_type: null, est_customer_points: null, start_date: null, locked: false } as any;
  const model = () =>
    buildModel({
      feeders: [feeder],
      dts: [
        dt("D1"), // no evidence at all
        dt("D2", { workers: [{ username: "ada", first: null, last: null, source: "customer" }] }),
        dt("D3"),
        dt("D4"),
      ],
      enumerators: [{ id: "e1", username: "ada", full_name: "Ada", phone: null, supervisor: null, active: true } as any],
      allocations: [{ id: "D3-e1", dt_id: "D3", enumerator_id: "e1", allocated_by: null, allocated_on: "2026-10-01", due_date: null, notes: null, status: "cancelled", completed_on: null } as any],
      submissions: [{ id: "s1", username: "ada", feeder_id: "F1", dt_id: "D4", captured_at: "2026-10-13T12:00:00", day: "2026-10-13", count: 2 } as any],
      vehicles: [], trips: [],
    });

  it("finds evidence from a workers record, any allocation record, or a capture submission — and nothing for a DT with none of them", () => {
    const ev = buildWorkEvidenceSet(model());
    expect(ev.has("D1")).toBe(false); // unassigned, never worked on: the guarded case
    expect(ev.has("D2")).toBe(true); // workers record
    expect(ev.has("D3")).toBe(true); // allocation record, even though cancelled
    expect(ev.has("D4")).toBe(true); // capture submission
  });
});
