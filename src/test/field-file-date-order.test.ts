import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/field/db", () => ({ patchMany: vi.fn(async () => 0), upsertMany: vi.fn(), removeMany: vi.fn(), updateRow: vi.fn(), addRow: vi.fn(), safeId: (s: string) => s, listAll: vi.fn(async () => []) }));
vi.mock("@/lib/field/firebase", () => ({ auth: () => ({ currentUser: { uid: "u1" } }), db: () => ({}), currentUser: async () => ({ uid: "u1" }) }));

import { readRow } from "@/lib/field/captureEngine";
import { addAppearedRows, appearedList, createAppearedAcc } from "@/lib/field/appeared";
import { buildModel } from "@/lib/field/data";
import { dashboardDateOrder, dateOrderLabel, detectDateOrder, orderForFile, parseCaptureTime, setDateOrder } from "@/lib/field/dates";
import { missingAssignedDts, scanFileCheckRows } from "@/lib/field/fileCheck";

// Immanuel's exact rows: yesterday 2026-12-08 and today 2026-12-09, month-first (MM/DD/YYYY).
// The check flow used to read them day-first, so 12/09/2026 became 12 September and today
// was never detected. The dashboard's "Date format in uploaded files" picker
// (localStorage `dateFormatOverride`) is the choice both places must follow.
const NOW = new Date("2026-12-09T12:30:00Z");
const HIS_TIMES = [
  "12/09/2026 12:02", "12/09/2026 12:03", "12/08/2026 09:14", "12/09/2026 12:03",
  "12/08/2026 09:14", "12/08/2026 09:51", "12/08/2026 09:58", "12/09/2026 12:03",
  "12/08/2026 09:58", "12/08/2026 10:01", "12/08/2026 10:03",
];
// DT-A appears on both days, DT-B only on 12/09, DT-C only on 12/08.
const HIS_ROWS = [
  { username: "ada", "DT ID": "DT-A", time: "12/08/2026 09:14" },
  { username: "ada", "DT ID": "DT-A", time: "12/09/2026 12:02" },
  { username: "ada", "DT ID": "DT-B", time: "12/09/2026 12:03" },
  { username: "ada", "DT ID": "DT-B", time: "12/09/2026 12:03" },
  { username: "ada", "DT ID": "DT-B", time: "12/09/2026 12:03" },
  { username: "ada", "DT ID": "DT-C", time: "12/08/2026 09:14" },
  { username: "ada", "DT ID": "DT-C", time: "12/08/2026 09:51" },
  { username: "ada", "DT ID": "DT-C", time: "12/08/2026 09:58" },
  { username: "ada", "DT ID": "DT-C", time: "12/08/2026 09:58" },
  { username: "ada", "DT ID": "DT-C", time: "12/08/2026 10:01" },
  { username: "ada", "DT ID": "DT-C", time: "12/08/2026 10:03" },
];

const setStored = (v: string | null) => {
  if (v == null) window.localStorage.removeItem("dateFormatOverride");
  else window.localStorage.setItem("dateFormatOverride", v);
};

afterEach(() => {
  setStored(null);
  window.localStorage.removeItem("eih_field_date_order");
  setDateOrder("auto");
});

describe("the dashboard's stored date pattern", () => {
  it("reads the dashboard picker: MDY is month first, DMY is day first, auto/missing is auto", () => {
    setStored("MDY");
    expect(dashboardDateOrder()).toBe("mdy");
    setStored("DMY");
    expect(dashboardDateOrder()).toBe("dmy");
    setStored("auto");
    expect(dashboardDateOrder()).toBe("auto");
    setStored(null);
    expect(dashboardDateOrder()).toBe("auto");
    setStored("banana");
    expect(dashboardDateOrder()).toBe("auto");
  });
  it("labels the orders in plain words", () => {
    expect(dateOrderLabel("mdy")).toBe("month first (MM/DD/YYYY)");
    expect(dateOrderLabel("dmy")).toBe("day first (DD/MM/YYYY)");
    expect(dateOrderLabel("auto")).toBe("auto-detect");
  });
});

describe("orderForFile follows the stored pattern, then the file's own evidence", () => {
  it("stored MDY wins: his rows read month-first", () => {
    setStored("MDY");
    expect(orderForFile(HIS_TIMES)).toBe("mdy");
  });
  it("stored DMY wins even when the file itself proves month-first", () => {
    setStored("DMY");
    expect(orderForFile([...HIS_TIMES, "09/14/2026 09:14:51 AM"])).toBe("dmy");
  });
  it("stored auto falls back to the file's evidence (a 09/14 row proves month-first)", () => {
    setStored("auto");
    expect(orderForFile([...HIS_TIMES, "09/14/2026 09:14:51 AM"])).toBe("mdy");
    expect(orderForFile([...HIS_TIMES, "14/09/2026 09:14"])).toBe("dmy");
  });
  it("stored auto with only his ambiguous rows stays auto (nothing in the file proves it)", () => {
    setStored("auto");
    expect(orderForFile(HIS_TIMES)).toBe("auto");
    expect(detectDateOrder(HIS_TIMES, NOW).needsChoice).toBe(true);
  });
  it("the dashboard key wins over the Field Manager upload tab's own stored pick", () => {
    window.localStorage.setItem("eih_field_date_order", "dmy");
    setStored("MDY");
    expect(orderForFile(HIS_TIMES)).toBe("mdy");
  });
});

describe("his rows under the chosen pattern", () => {
  it("month-first: 12/09/2026 is 9 December, 12/08/2026 is 8 December, time of day kept", () => {
    expect(parseCaptureTime("12/09/2026 12:02", NOW, "mdy")).toBe("2026-12-09T12:02:00.000Z");
    expect(parseCaptureTime("12/08/2026 09:14", NOW, "mdy")).toBe("2026-12-08T09:14:00.000Z");
    expect(parseCaptureTime("12/09/2026 12:03", NOW, "mdy")?.slice(0, 10)).toBe("2026-12-09");
  });
  it("day-first: the same rows read the other way (12 September, 12 August)", () => {
    expect(parseCaptureTime("12/09/2026 12:02", NOW, "dmy")?.slice(0, 10)).toBe("2026-09-12");
    expect(parseCaptureTime("12/08/2026 09:14", NOW, "dmy")?.slice(0, 10)).toBe("2026-08-12");
  });
  it("the days derived from his rows are 8 and 9 December — no August or September", () => {
    setStored("MDY");
    setDateOrder(orderForFile(HIS_TIMES));
    const days = [...new Set(HIS_ROWS.map((r) => readRow(r).day))].sort();
    expect(days).toEqual(["2026-12-08", "2026-12-09"]);
  });
});

describe("Check DTs against a file with the pattern applied", () => {
  const scanWithStored = (stored: string | null, dates: string[]) => {
    setStored(stored);
    setDateOrder(orderForFile(HIS_TIMES));
    return scanFileCheckRows(HIS_ROWS as any, dates);
  };
  it("choosing today (2026-12-09) finds the DTs that appear on 12/09/2026", () => {
    const scan = scanWithStored("MDY", ["2026-12-09"]);
    expect(scan.totalRows).toBe(4);
    expect([...scan.dts].sort()).toEqual(["DTA", "DTB"]);
    expect(scan.perDate[0]).toMatchObject({ date: "2026-12-09", rows: 4, withDt: 4 });
  });
  it("choosing only 2026-12-08 leaves the 12/09-only DT missing", () => {
    const scan = scanWithStored("MDY", ["2026-12-08"]);
    expect([...scan.dts].sort()).toEqual(["DTA", "DTC"]);
    const feeder: any = { id: "f1", feeder_id: "F1", feeder_name: "Feeder 1", area: null, feeder_type: null, est_customer_points: null, start_date: null, locked: false };
    const dt = (id: string): any => ({ id: `d-${id}`, dt_id: id, feeder_id: "F1", dt_name: `DT ${id}`, dt_type: null, status: "assigned", status_note: null });
    const m = buildModel({ feeders: [feeder], dts: [dt("DT-A"), dt("DT-B"), dt("DT-C")], enumerators: [], allocations: [], submissions: [], vehicles: [], trips: [] } as any);
    expect(missingAssignedDts(m, "F1", scan.dts).map((x) => x.dt.dt_id)).toEqual(["DT-B"]);
  });
  it("choosing both days finds all three DTs", () => {
    const scan = scanWithStored("MDY", ["2026-12-08", "2026-12-09"]);
    expect(scan.totalRows).toBe(11);
    expect([...scan.dts].sort()).toEqual(["DTA", "DTB", "DTC"]);
  });
  it("with the file's own evidence (auto + a 09/14 row) today is detected too", () => {
    setStored("auto");
    setDateOrder(orderForFile([...HIS_TIMES, "09/14/2026 09:14:51 AM"]));
    const scan = scanFileCheckRows(HIS_ROWS as any, ["2026-12-09"]);
    expect([...scan.dts].sort()).toEqual(["DTA", "DTB"]);
  });
});

describe("Find unassigned DTs in a file shares the same pattern", () => {
  it("capturer first/last dates land in December under month-first", () => {
    setStored("MDY");
    setDateOrder(orderForFile(HIS_TIMES));
    const acc = createAppearedAcc();
    addAppearedRows(acc, HIS_ROWS as any);
    const list = appearedList(acc);
    const a = list.find((x) => x.dtId === "DT-A")!;
    expect(a.total).toBe(2);
    expect(a.capturers[0]?.first).toBe("2026-12-08T09:14:00.000Z");
    expect(a.capturers[0]?.last).toBe("2026-12-09T12:02:00.000Z");
  });
});
