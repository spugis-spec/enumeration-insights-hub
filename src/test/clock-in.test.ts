import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const htmlPath = join(__dirname, "../../public/legacy/index.html");
const html = readFileSync(htmlPath, "utf8");
const modulePath = join(__dirname, "../../public/legacy/clock-in.js");
const moduleSrc = readFileSync(modulePath, "utf8");
const ncPath = join(__dirname, "../../public/legacy/not-connected.js");
const ncSrc = readFileSync(ncPath, "utf8");

/**
 * The fixtures are written for launch day, 2026-12-10 (DAY below): the
 * page stamps clock-ins with the viewed date, which defaults to "today".
 * Pin Date inside the vm sandboxes to that morning so the UI tests do not
 * rot as real today moves on. setTimeout stays real (debounce test).
 */
const FIXED_NOW = "2026-12-10T08:00:00";
class PinnedDate extends Date {
  constructor(...args: any[]) {
    if (args.length === 0) super(FIXED_NOW);
    else super(...(args as [any]));
  }
  static override now(): number {
    return new Date(FIXED_NOW).getTime();
  }
}

/** Load public/legacy/clock-in.js the way the page does (window.EihClockIn). */
function loadModule(): any {
  const sandbox: any = { console, module: { exports: {} }, Date: PinnedDate };
  vm.createContext(sandbox);
  vm.runInContext(moduleSrc, sandbox);
  return sandbox.module.exports;
}
const ci = loadModule();

/** Extract a top-level `function NAME(...) { ... }` from the legacy page source. */
function extractFn(src: string, name: string): string {
  let start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in index.html`);
  if (src.slice(Math.max(0, start - 6), start) === "async ") start -= 6;
  const open = src.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in ${name}`);
}

const escapeHtmlFn = (s: unknown) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

const START = "2026-12-10";
const DAY = "2026-12-10";
const DAY2 = "2026-12-11";

const staffIds = { ada: "AEDC-001", bola: "AEDC-002" };
const phones = { ada: "08031234567", bola: "+2348037654321", chidi: "09021234567" };

describe("Clock-In — pure module (public/legacy/clock-in.js)", () => {
  it("identifyPerson finds staff by Staff ID (case / space / dash-insensitive) and by phone (0803 / +234 / 234)", () => {
    expect(ci.identifyPerson("AEDC-001", staffIds, phones)).toEqual({ username: "ada", via: "id" });
    expect(ci.identifyPerson("aedc 001", staffIds, phones)).toEqual({ username: "ada", via: "id" });
    expect(ci.identifyPerson("AEDC001", staffIds, phones)).toEqual({ username: "ada", via: "id" });
    expect(ci.identifyPerson("08031234567", staffIds, phones)).toEqual({ username: "ada", via: "phone" });
    expect(ci.identifyPerson("+234 803 123 4567", staffIds, phones)).toEqual({ username: "ada", via: "phone" });
    expect(ci.identifyPerson("2348037654321", staffIds, phones)).toEqual({ username: "bola", via: "phone" });
    expect(ci.identifyPerson("08037654321", staffIds, phones)).toEqual({ username: "bola", via: "phone" });
    expect(ci.identifyPerson("09021234567", staffIds, phones)).toEqual({ username: "chidi", via: "phone" });
  });

  it("identifyPerson matches nobody for an unknown ID/phone and never creates a record from it", () => {
    expect(ci.identifyPerson("AEDC-999", staffIds, phones)).toBeNull();
    expect(ci.identifyPerson("08000000000", staffIds, phones)).toBeNull();
    expect(ci.identifyPerson("", staffIds, phones)).toBeNull();
    expect(ci.identifyPerson("   ", staffIds, phones)).toBeNull();
    expect(ci.identifyPerson("ada", staffIds, phones)).toBeNull(); // a username is NOT an ID or a phone
  });

  it("clockIn records an Office clock-in as pending, and a second clock-in the same day returns the existing record", () => {
    const map: Record<string, any> = {};
    const first = ci.clockIn(map, "Ada", { dateKey: DAY, via: "id", input: "AEDC-001", location: "Office", now: "2026-12-10T07:30:00" });
    expect(first.already).toBe(false);
    expect(first.record.u).toBe("ada");
    expect(first.record.d).toBe(DAY);
    expect(first.record.loc).toBe("Office");
    expect(first.record.m).toBe("id");
    expect(first.record.st).toBe("pending");
    expect(first.record.t).toBe("07:30");
    expect(Object.keys(map)).toHaveLength(1);
    const second = ci.clockIn(map, "ada", { dateKey: DAY, via: "phone", input: "08031234567", location: "Office", now: "2026-12-10T07:35:00" });
    expect(second.already).toBe(true);
    expect(second.record).toBe(first.record);
    expect(Object.keys(map)).toHaveLength(1);
  });

  it("clockIn by phone records the phone method; a field video-confirmed record starts verified", () => {
    const map: Record<string, any> = {};
    const byPhone = ci.clockIn(map, "bola", { dateKey: DAY, via: "phone", input: "08037654321", location: "Office", now: "2026-12-10T08:00:00" });
    expect(byPhone.record.m).toBe("phone");
    expect(byPhone.record.st).toBe("pending");
    const field = ci.clockIn(map, "chidi", { dateKey: DAY, location: "Field", method: "video", verified: true, verifiedBy: "supervisor@aedc", now: "2026-12-10T08:15:00" });
    expect(field.record.loc).toBe("Field");
    expect(field.record.m).toBe("video");
    expect(field.record.st).toBe("verified");
    expect(field.record.vb).toBe("supervisor@aedc");
  });

  it("verifyRecord verifies a pending record with the verifier's name; nothing to verify returns null", () => {
    const map: Record<string, any> = {};
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    expect(ci.verifyRecord(map, "ada", DAY, "supervisor@aedc", "2026-12-10T09:00:00")).toMatchObject({ st: "verified", vb: "supervisor@aedc" });
    expect(ci.verifyRecord(map, "ada", DAY, "supervisor@aedc")).toBeNull(); // already verified
    expect(ci.verifyRecord(map, "nobody", DAY, "supervisor@aedc")).toBeNull();
  });

  it("adminConfirm verifies a pending record, and creates + verifies one (method 'admin') when the person never clocked in", () => {
    const map: Record<string, any> = {};
    const created = ci.adminConfirm(map, "bola", DAY, "admin@aedc", "2026-12-10T10:00:00");
    expect(created.st).toBe("verified");
    expect(created.m).toBe("admin");
    expect(created.vb).toBe("admin@aedc");
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    const verified = ci.adminConfirm(map, "ada", DAY, "admin@aedc", "2026-12-10T10:05:00");
    expect(verified.st).toBe("verified");
    expect(verified.m).toBe("id"); // the original physical clock-in method is kept
  });

  it("setPaperFlag notes paper attendance but never changes the clock-in status (way 2 still rules)", () => {
    const map: Record<string, any> = {};
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    const flagged = ci.setPaperFlag(map, "ada", DAY, true);
    expect(flagged.paper).toBe(true);
    expect(flagged.st).toBe("pending");
    expect(ci.setPaperFlag(map, "nobody", DAY, true)).toBeNull();
  });

  it("deleteRecord removes a record so the person can clock in again; false when absent", () => {
    const map: Record<string, any> = {};
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    expect(ci.deleteRecord(map, "ada", DAY)).toBe(true);
    expect(ci.deleteRecord(map, "ada", DAY)).toBe(false);
    expect(ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:40:00" }).already).toBe(false);
  });

  it("recordsToArray / recordsFromArray round-trip, accept Firebase's object form, and newer updatedAt wins", () => {
    const map: Record<string, any> = {};
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    ci.clockIn(map, "bola", { dateKey: DAY2, via: "phone", input: "08037654321", now: "2026-12-11T07:45:00" });
    const arr = ci.recordsToArray(map);
    expect(arr).toHaveLength(2);
    expect(arr[0].u).toBe("ada");
    const back = ci.recordsFromArray(arr);
    expect(back).toEqual(map);
    // Firebase object form (numeric keys).
    const fromObj = ci.recordsFromArray({ "0": arr[0], "1": arr[1] });
    expect(Object.keys(fromObj)).toHaveLength(2);
    // A stale copy does not overwrite a newer record.
    const stale = [{ ...arr[0], st: "verified", ua: 1 }];
    const merged = ci.recordsFromArray(stale, ci.recordsFromArray(arr));
    expect(merged["ada::" + DAY].st).toBe("pending");
  });

  it("reviewsToArray / reviewsFromArray round-trip and drop malformed entries", () => {
    const map = { "ghost|b|2026-12-10|ada": { id: "ghost|b|2026-12-10|ada", d: "2026-12-10", s: "confirmed", by: "admin@aedc", at: 123 } };
    const arr = ci.reviewsToArray(map);
    expect(arr).toEqual([{ id: "ghost|b|2026-12-10|ada", d: "2026-12-10", s: "confirmed", by: "admin@aedc", at: 123 }]);
    expect(ci.reviewsFromArray(arr)).toEqual(map);
    expect(ci.reviewsFromArray([{ id: "x", s: "bogus" }, null])).toEqual({});
  });

  it("rowStateForDate: off without a start date or before it; none / pending / verified otherwise", () => {
    const map: Record<string, any> = {};
    expect(ci.rowStateForDate(map, "ada", DAY, null)).toBe("off");
    expect(ci.rowStateForDate(map, "ada", "2026-12-09", START)).toBe("off");
    expect(ci.rowStateForDate(map, "ada", DAY, START)).toBe("none");
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    expect(ci.rowStateForDate(map, "ada", DAY, START)).toBe("pending");
    ci.verifyRecord(map, "ada", DAY, "sup@aedc");
    expect(ci.rowStateForDate(map, "ada", DAY, START)).toBe("verified");
  });

  it("rowStateForRange: verified only when at least one verified and nothing pending; pending wins over verified; none when nowhere", () => {
    const map: Record<string, any> = {};
    expect(ci.rowStateForRange(map, "ada", [DAY, DAY2], START)).toBe("none");
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    expect(ci.rowStateForRange(map, "ada", [DAY, DAY2], START)).toBe("pending");
    ci.verifyRecord(map, "ada", DAY, "sup@aedc");
    expect(ci.rowStateForRange(map, "ada", [DAY, DAY2], START)).toBe("verified");
    ci.clockIn(map, "ada", { dateKey: DAY2, via: "id", input: "AEDC-001", now: "2026-12-11T07:30:00" });
    expect(ci.rowStateForRange(map, "ada", [DAY, DAY2], START)).toBe("pending");
    expect(ci.rowStateForRange(map, "ada", [DAY, DAY2], null)).toBe("off");
  });

  it("dateKeysForDashboard: single date and ranges", () => {
    expect(ci.dateKeysForDashboard({ dateKey: DAY })).toEqual([DAY]);
    expect(ci.dateKeysForDashboard({ dateKey: DAY + "_to_" + DAY2, isDateRange: true })).toEqual([DAY, DAY2]);
    expect(ci.dateKeysForDashboard({})).toEqual([]);
  });

  it("canVerify / canTableVerify: admin + supervisor verify in the view; only the admin verifies from the table", () => {
    expect(ci.canVerify(true, "unknown")).toBe(true);
    expect(ci.canVerify(false, "supervisor")).toBe(true);
    expect(ci.canVerify(false, "none")).toBe(false);
    expect(ci.canVerify(false, "unknown")).toBe(false);
    expect(ci.canTableVerify(true, "admin")).toBe(true);
    expect(ci.canTableVerify(true, "unknown")).toBe(true); // fallback: legacy admin flag
    expect(ci.canTableVerify(true, "supervisor")).toBe(false);
    expect(ci.canTableVerify(false, "supervisor")).toBe(false);
  });

  it("haversineM: same point is 0; 0.001 degrees of latitude is about 111 m", () => {
    expect(ci.haversineM(9.06, 7.48, 9.06, 7.48)).toBe(0);
    const d = ci.haversineM(9.06, 7.48, 9.061, 7.48);
    expect(d).toBeGreaterThan(100);
    expect(d).toBeLessThan(125);
  });

  it("parseRowTimeMs reads ISO and DD/MM/YYYY HH:mm (day-first, the page default)", () => {
    expect(ci.parseRowTimeMs("2026-12-10T09:15:00")).toBe(Date.parse("2026-12-10T09:15:00"));
    const dm = ci.parseRowTimeMs("10/12/2026 09:15");
    expect(dm).not.toBeNull();
    const d = new Date(dm as number);
    expect(d.getDate()).toBe(10);
    expect(d.getMonth()).toBe(11);
    expect(d.getHours()).toBe(9);
    expect(ci.parseRowTimeMs("garbage")).toBeNull();
    expect(ci.parseRowTimeMs(null)).toBeNull();
  });

  it("findCustCols finds the real customer_enumeration header", () => {
    const cols = ci.findCustCols(["FID", "structure_no", "username", "model", "time", "feeder", "long_x", "lat_y", "customer_name", "landlord_name", "connection_status", "billing_status", "call_back_form_no", "customer_no", "building_code", "DT ID"]);
    expect(cols).toMatchObject({ user: "username", model: "model", time: "time", feeder: "feeder", lat: "lat_y", lng: "long_x", dt: "DT ID" });
    expect(ci.findCustCols(["a", "b"])).toBeNull();
  });
});

/* ---------- Ghost-work analysis ---------- */
const ghostPeople = [
  { username: "ada", fullname: "Ada A", total: 12, status: "present", usualFeeder: "FDR 5" },
  { username: "bola", fullname: "Bola B", total: 3, status: "present", usualFeeder: "FDR 5" },
  { username: "chidi", fullname: "Chidi C", total: 2, status: "present", usualFeeder: "FDR 9" },
  { username: "dara", fullname: "Dara D", total: 0, status: "present", usualFeeder: "FDR 9" },
];
const ghostState = (verified: string[] = [], pending: string[] = []) => (username: string) =>
  verified.includes(username) ? "verified" : pending.includes(username) ? "pending" : "none";

describe("Clock-In — ghost-work analysis (possible ghost work)", () => {
  it("the caveat copy is present: same model + same DT alone does NOT prove ghost work", () => {
    expect(ci.GHOST_CAVEAT).toContain("does NOT prove one person worked for another");
    expect(ci.GHOST_CAVEAT).toContain("guide for investigation");
    expect(moduleSrc).toContain("does NOT prove one person worked for another");
  });

  it("(a) flags same model + same DT under two usernames close in space and time — and not when far apart, different model, or hours apart", () => {
    const rows = [
      { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:00", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-101" },
      { username: "bola", model: "Tecno Spark 10", time: "10/12/2026 09:20", feeder: "FDR 5", long_x: 7.4803, lat_y: 9.0602, "DT ID": "DT-101" },
    ];
    const res = ci.analyzeGhostWork({ custRows: rows, people: ghostPeople, clockInState: ghostState(["ada"]), dateKeys: [DAY] });
    expect(res.counts.a).toBe(1);
    const f = res.flags.find((x: any) => x.kind === "a");
    expect(f.users.map((u: any) => u.username).sort()).toEqual(["ada", "bola"]);
    expect(f.dtId).toBe("DT-101");
    expect(f.model).toBe("Tecno Spark 10");
    expect(f.distanceM).toBeLessThanOrEqual(150);
    expect(f.gapMin).toBeLessThanOrEqual(120);

    const far = ci.analyzeGhostWork({
      custRows: [
        { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:00", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-101" },
        { username: "bola", model: "Tecno Spark 10", time: "10/12/2026 09:20", feeder: "FDR 5", long_x: 7.49, lat_y: 9.07, "DT ID": "DT-101" },
      ],
      people: ghostPeople, clockInState: ghostState(["ada"]), dateKeys: [DAY],
    });
    expect(far.counts.a).toBe(0); // ~1.5 km apart is not "close together"
    const otherModel = ci.analyzeGhostWork({
      custRows: [
        { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:00", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-101" },
        { username: "bola", model: "Infinix Hot 30", time: "10/12/2026 09:20", feeder: "FDR 5", long_x: 7.4803, lat_y: 9.0602, "DT ID": "DT-101" },
      ],
      people: ghostPeople, clockInState: ghostState(["ada"]), dateKeys: [DAY],
    });
    expect(otherModel.counts.a).toBe(0);
    const late = ci.analyzeGhostWork({
      custRows: [
        { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:00", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-101" },
        { username: "bola", model: "Tecno Spark 10", time: "10/12/2026 13:00", feeder: "FDR 5", long_x: 7.4803, lat_y: 9.0602, "DT ID": "DT-101" },
      ],
      people: ghostPeople, clockInState: ghostState(["ada"]), dateKeys: [DAY],
    });
    expect(late.counts.a).toBe(0); // 4 hours apart is not "close"
    const sameUser = ci.analyzeGhostWork({
      custRows: [
        { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:00", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-101" },
        { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:20", feeder: "FDR 5", long_x: 7.4803, lat_y: 9.0602, "DT ID": "DT-101" },
      ],
      people: ghostPeople, clockInState: ghostState(["ada"]), dateKeys: [DAY],
    });
    expect(sameUser.counts.a).toBe(0);
  });

  it("(b) flags captures by a username with no clock-in — low counts first — and never flags verified or pending people", () => {
    const res = ci.analyzeGhostWork({ custRows: null, people: ghostPeople, clockInState: ghostState(["ada"], ["bola"]), dateKeys: [DAY] });
    const b = res.flags.filter((x: any) => x.kind === "b");
    expect(b.map((x: any) => x.users[0].username).sort()).toEqual(["chidi"]);
    expect(b[0].lowCaptures).toBe(true); // 2 captures: just enough to show they were there
    expect(b[0].detail).toContain("no clock-in");
    expect(res.flags.some((x: any) => x.kind === "b" && x.users[0].username === "ada")).toBe(false);
    expect(res.flags.some((x: any) => x.kind === "b" && x.users[0].username === "bola")).toBe(false);
    expect(res.flags.some((x: any) => x.kind === "b" && x.users[0].username === "dara")).toBe(false); // zero captures
    expect(res.hasCustRows).toBe(false); // (b) still runs with no uploaded rows
  });

  it("(c) flags a username working entirely outside their usual feeder; (d) flags a foreign username with few captures where known workers differ", () => {
    const rows = [
      { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:00", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-101" },
      { username: "bola", model: "Tecno Spark 10", time: "10/12/2026 09:05", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-102" },
      { username: "chidi", model: "Infinix Hot 30", time: "10/12/2026 09:10", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-103" },
      { username: "chidi", model: "Infinix Hot 30", time: "10/12/2026 09:12", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-104" },
    ];
    const res = ci.analyzeGhostWork({ custRows: rows, people: ghostPeople, clockInState: ghostState(["ada", "bola", "chidi"]), dateKeys: [DAY] });
    const c = res.flags.filter((x: any) => x.kind === "c");
    expect(c.map((x: any) => x.users[0].username)).toContain("chidi"); // usual FDR 9, nothing there, 2 captures on FDR 5
    expect(c.find((x: any) => x.users[0].username === "chidi").usualFeeder).toBe("FDR 9");
    const d = res.flags.filter((x: any) => x.kind === "d");
    expect(d.map((x: any) => x.users[0].username)).toContain("chidi"); // FDR 5's known workers are ada + bola
    expect(d.find((x: any) => x.users[0].username === "chidi").knownWorkers).toEqual(expect.arrayContaining(["Ada A", "Bola B"]));
    // ada and bola worked their usual feeder — no (c)/(d) for them.
    expect(c.some((x: any) => x.users[0].username === "ada")).toBe(false);
    expect(d.some((x: any) => x.users[0].username === "ada")).toBe(false);
  });

  it("ghost flags carry stable ids", () => {
    const rows = [
      { username: "ada", model: "Tecno Spark 10", time: "10/12/2026 09:00", feeder: "FDR 5", long_x: 7.48, lat_y: 9.06, "DT ID": "DT-101" },
      { username: "bola", model: "Tecno Spark 10", time: "10/12/2026 09:20", feeder: "FDR 5", long_x: 7.4803, lat_y: 9.0602, "DT ID": "DT-101" },
    ];
    const a = ci.analyzeGhostWork({ custRows: rows, people: ghostPeople, clockInState: ghostState(["ada"]), dateKeys: [DAY] });
    const b = ci.analyzeGhostWork({ custRows: rows, people: ghostPeople, clockInState: ghostState(["ada"]), dateKeys: [DAY] });
    expect(a.flags.map((f: any) => f.id)).toEqual(b.flags.map((f: any) => f.id));
    expect(a.flags.every((f: any) => typeof f.id === "string" && f.id.length > 0)).toBe(true);
  });
});

/* ---------- Export rows + filters ---------- */
describe("Clock-In — register / export rows honour the filters", () => {
  const people = [
    { username: "ada", fullname: "Ada A", total: 12, status: "present", usualFeeder: "FDR 5" },
    { username: "bola", fullname: "Bola B", total: 3, status: "present", usualFeeder: "FDR 5" },
    { username: "chidi", fullname: "Chidi C", total: 0, status: "absent", usualFeeder: "FDR 9" },
  ];
  const map: Record<string, any> = {};
  ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
  ci.verifyRecord(map, "ada", DAY, "sup@aedc");
  ci.clockIn(map, "bola", { dateKey: DAY, via: "phone", input: "08037654321", now: "2026-12-10T07:45:00" });

  it("builds one row per person per date, with the record joined in, and no-clock-in rows carry empty clock-in fields", () => {
    const rows = ci.buildExportRows({ people, dateKeys: [DAY, DAY2], clockIns: map, startDate: START, staffIds, phones, filters: {} });
    expect(rows).toHaveLength(6);
    const adaDay = rows.find((r: any) => r.username === "ada" && r.date === DAY);
    expect(adaDay).toMatchObject({ name: "Ada A", staffId: "AEDC-001", phone: "08031234567", time: "07:30", location: "Office", method: "id", status: "verified", verifiedBy: "sup@aedc" });
    const bolaDay = rows.find((r: any) => r.username === "bola" && r.date === DAY);
    expect(bolaDay).toMatchObject({ time: "07:45", method: "phone", status: "pending" });
    const chidiDay = rows.find((r: any) => r.username === "chidi" && r.date === DAY);
    expect(chidiDay).toMatchObject({ time: "", location: "", method: "", status: "no clock-in" });
  });

  it("filters by person search, location and status", () => {
    const base = { people, dateKeys: [DAY], clockIns: map, startDate: START, staffIds, phones };
    expect(ci.buildExportRows({ ...base, filters: { q: "bola" } })).toHaveLength(1);
    expect(ci.buildExportRows({ ...base, filters: { q: "BOL" } })).toHaveLength(1);
    expect(ci.buildExportRows({ ...base, filters: { st: "verified" } }).map((r: any) => r.username)).toEqual(["ada"]);
    expect(ci.buildExportRows({ ...base, filters: { st: "pending" } }).map((r: any) => r.username)).toEqual(["bola"]);
    expect(ci.buildExportRows({ ...base, filters: { st: "no clock-in" } }).map((r: any) => r.username)).toEqual(["chidi"]);
    expect(ci.buildExportRows({ ...base, filters: { loc: "Office" } })).toHaveLength(2);
    expect(ci.buildExportRows({ ...base, filters: { loc: "Field" } })).toHaveLength(0);
    expect(ci.buildExportRows({ ...base, filters: { q: "ada", st: "pending" } })).toHaveLength(0);
  });

  it("before the start date the status is blank (integration off) — the export never invents a clock-in state", () => {
    const rows = ci.buildExportRows({ people, dateKeys: ["2026-12-09"], clockIns: map, startDate: START, staffIds, phones, filters: {} });
    expect(rows.every((r: any) => r.status === "")).toBe(true);
  });
});

/* ---------- Legacy page integration: Classic + Command Center ---------- */
function makePageSandbox(overrides: Record<string, unknown> = {}) {
  const sandbox: Record<string, unknown> = {
    console,
    document,
    localStorage,
    Date: PinnedDate,
    clockIns: {},
    clockInReviews: {},
    clockInStartDate: START,
    isAdminMode: true,
    remarksData: {},
    notConnApprovals: {},
    reportResults: { dateKey: DAY, endDateKey: DAY, isDateRange: false },
    fvSessionOverrides: {},
    getTopFeeder: () => "",
    showStatus: () => {},
    eihNyscEnabled: true, // v20 NYSC activation; fixtures predate it
    setCustomStatus: () => {},
    updateDashboard: () => {},
    perfCountWeekdays: () => 2,
    ...overrides,
  };
  sandbox.perfOv = (username: string) => (sandbox.remarksData as Record<string, any>)[username] || {};
  sandbox.perfDailyTarget = () => 30;
  sandbox.escapeHtml = escapeHtmlFn;
  sandbox.ccE = (v: unknown) => (sandbox.escapeHtml as (s: unknown) => string)(String(v == null ? "" : v));
  vm.createContext(sandbox);
  // The page loads not-connected.js then clock-in.js before the main script.
  vm.runInContext(ncSrc, sandbox);
  vm.runInContext(moduleSrc, sandbox);
  return sandbox;
}

function loadPageFns(sb: Record<string, unknown>, names: string[]) {
  for (const name of names) vm.runInContext(extractFn(html, name), sb);
}

const classicRow = (over: Record<string, unknown> = {}) => ({
  username: "ada", fullname: "Ada A", dss: 2, ht: 1,
  cust: 9, custBase: 9, notConnByDate: {}, notConn: 0, notConnApproved: 0, notConnTotal: 0,
  lt: 0, issues: 0, total: 12, status: "present",
  excuseRemark: "", excuseApproval: "pending", zeroRemark: "", savedFeeder: "", ...over,
});

function seedClockIns(sb: Record<string, unknown>) {
  const map: Record<string, any> = {};
  // bola: pending office clock-in; chidi: verified field clock-in.
  ci.clockIn(map, "bola", { dateKey: DAY, via: "id", input: "AEDC-002", now: "2026-12-10T07:45:00" });
  ci.clockIn(map, "chidi", { dateKey: DAY, location: "Field", method: "video", verified: true, verifiedBy: "sup@aedc", now: "2026-12-10T08:15:00" });
  sb.clockIns = map;
}

describe("Clock-In — Classic Status / Remark integration (public/legacy/index.html)", () => {
  const fns = ["perfExpectedDays", "perfColor", "perfPct", "perfRowTarget", "perfOutcomeLabel", "perfAutoRemark", "buildRemarkCell", "buildRemarkCellEditable", "buildStatusCellWithOverride"];

  it("no clock-in → Status shows 'No clockin detected' (not the capture count); pending → 'pending supervisor approval'; verified → the normal 'N ✓ (N%)'", () => {
    const sb = makePageSandbox();
    seedClockIns(sb);
    loadPageFns(sb, fns);
    const ada = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<orig>", false);
    expect(ada).toContain("No clockin detected");
    expect(ada).not.toContain("12 ✓");
    const bola = (sb as any).buildStatusCellWithOverride(classicRow({ username: "bola", fullname: "Bola B", total: 3 }), "aedc", 1, "<orig>", false);
    expect(bola).toContain("pending supervisor approval");
    expect(bola).not.toContain("3 ✓");
    const chidi = (sb as any).buildStatusCellWithOverride(classicRow({ username: "chidi", fullname: "Chidi C", total: 35 }), "aedc", 2, "<span>35 ✓</span>", false);
    expect(chidi).toContain("35 ✓");
    expect(chidi).toContain("(117%)");
    expect(chidi).not.toContain("No clockin detected");
    expect(chidi).not.toContain("pending supervisor approval");
  });

  it("the admin Verify button appears on a no-clock-in / pending row (single date only), and the custom-status input is still there", () => {
    const sb = makePageSandbox();
    seedClockIns(sb);
    loadPageFns(sb, fns);
    const ada = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<orig>", false);
    expect(ada).toContain("clockInVerifyFromTable('ada')");
    expect(ada).toContain("custom status…");
    const range = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<orig>", true);
    expect(range).toContain("No clockin detected");
    expect(range).not.toContain("clockInVerifyFromTable");
    sb.isAdminMode = false;
    const pub = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<orig>", false);
    expect(pub).toContain("No clockin detected");
    expect(pub).not.toContain("clockInVerifyFromTable");
    expect(pub).not.toContain("custom status…");
  });

  it("the start-date gate: integration off until set, and dates before it render exactly as today", () => {
    const sb = makePageSandbox({ clockInStartDate: null });
    seedClockIns(sb);
    loadPageFns(sb, fns);
    const off = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<span>12 ✓</span>", false);
    expect(off).toContain("12 ✓");
    expect(off).toContain("(40%)");
    expect(off).not.toContain("No clockin detected");
    sb.clockInStartDate = START;
    (sb.reportResults as any).dateKey = "2026-12-09";
    (sb.reportResults as any).endDateKey = "2026-12-09";
    const before = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<span>12 ✓</span>", false);
    expect(before).toContain("12 ✓");
    expect(before).toContain("(40%)");
    expect(before).not.toContain("No clockin detected");
  });

  it("non-present rows are never overridden (an Absent row already explains itself)", () => {
    const sb = makePageSandbox();
    seedClockIns(sb);
    loadPageFns(sb, fns);
    const absent = (sb as any).buildStatusCellWithOverride(classicRow({ status: "absent", total: 0 }), "aedc", 0, "<orig>", false);
    expect(absent).not.toContain("No clockin detected");
  });

  it("Remark carries the same clock-in state, and drops it once verified", () => {
    const sb = makePageSandbox();
    seedClockIns(sb);
    loadPageFns(sb, fns);
    const ada = (sb as any).buildRemarkCellEditable(classicRow(), "aedc", 0, "#bfdbfe");
    expect(ada).toContain("No clockin detected");
    const bola = (sb as any).buildRemarkCellEditable(classicRow({ username: "bola", fullname: "Bola B", total: 3 }), "aedc", 1, "#bfdbfe");
    expect(bola).toContain("pending supervisor approval");
    const chidi = (sb as any).buildRemarkCellEditable(classicRow({ username: "chidi", fullname: "Chidi C", total: 35 }), "aedc", 2, "#bfdbfe");
    expect(chidi).not.toContain("No clockin detected");
    expect(chidi).not.toContain("pending supervisor approval");
    // Public view sees it too.
    sb.isAdminMode = false;
    const pub = (sb as any).buildRemarkCellEditable(classicRow(), "aedc", 0, "#bfdbfe");
    expect(pub).toContain("No clockin detected");
  });

  it("verifying from the table flips the row to the normal status immediately (adminConfirm + re-render)", () => {
    const sb = makePageSandbox();
    seedClockIns(sb);
    loadPageFns(sb, fns);
    // Admin verifies Ada from the table row.
    (sb as any).clockInVerifyFromTable("ada");
    const after = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<span>12 ✓</span>", false);
    expect(after).toContain("12 ✓");
    expect(after).toContain("(40%)");
    expect(after).not.toContain("No clockin detected");
    const rec = (sb.clockIns as Record<string, any>)["ada::" + DAY];
    expect(rec.st).toBe("verified");
    expect(rec.m).toBe("admin"); // created by the admin, marked as such
  });

  it("a supervisor (role) can verify in the view but NOT from the table", () => {
    const sb = makePageSandbox();
    seedClockIns(sb);
    (sb as any).eihClockInRole = "supervisor";
    loadPageFns(sb, fns);
    const ada = (sb as any).buildStatusCellWithOverride(classicRow(), "aedc", 0, "<orig>", false);
    expect(ada).toContain("No clockin detected");
    expect(ada).not.toContain("clockInVerifyFromTable");
  });
});

describe("Clock-In — Command Center patch (ccTable is untouched; the patch runs after it)", () => {
  function makeCcSandbox() {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = makePageSandbox({
      ccG: "ALL", ccST: "", ccQv: "", ccSel: null,
      CC_GR: ["aedc", "bss", "nysc"], CC_GN: { aedc: "AEDC", bss: "BSS", nysc: "NYSC" },
      feederCompletionStatus: {},
      NC_PENDING_REMARK: "Not Connected pending review and approval by supervisor",
      reportResults: {
        dateKey: DAY, endDateKey: DAY, isDateRange: false,
        aedc: { results: [classicRow(), classicRow({ username: "bola", fullname: "Bola B", total: 3 }), classicRow({ username: "chidi", fullname: "Chidi C", total: 35 })] },
        bss: { results: [] },
        nysc: { results: [] },
      },
    });
    seedClockIns(sb);
    const ccScript = html.match(/<script id="ccScript">([\s\S]*?)<\/script>/)?.[1];
    if (!ccScript) throw new Error("ccScript not found in index.html");
    const names = ["ccNyscOn", "ccActiveGroups", "ccRem", "ccStatusOv", "ccRowKey", "ccTarget", "ccRange", "ccFeeder", "ccRows", "ccView", "ccKpis", "ccAttendance", "ccTable", "ccNcPending", "ccFeederStatus", "ccFeederBadge", "ccDirectIndirectLines", "ccCustFooterCell", "ccNotConnTotalOf", "ccNotConnCell", "ccNotConnFooterCell"];
    for (const name of names) vm.runInContext(extractFn(html, name), sb);
    vm.runInContext(extractFn(ccScript, "shortFeederName"), sb);
    vm.runInContext(extractFn(html, "buildRemarkCellEditable") && "var __x = 1;", sb); // keep extractFn honest about nothing
    return sb;
  }

  it("after ccTable, the patch shows 'No clockin detected' / 'pending supervisor approval' in the CC Status + Remark cells, verified rows stay normal", () => {
    const sb = makeCcSandbox();
    (sb as any).ccTable();
    (sb as any).clockInPatchCcTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    const adaRow = out.split("</tr>").find((r) => r.includes("Ada A"))!;
    expect(adaRow).toContain("No clockin detected");
    expect(adaRow).not.toContain("12 ✓");
    expect(adaRow).toContain("clockInVerifyFromTable('ada')");
    const bolaRow = out.split("</tr>").find((r) => r.includes("Bola B"))!;
    expect(bolaRow).toContain("pending supervisor approval");
    const chidiRow = out.split("</tr>").find((r) => r.includes("Chidi C"))!;
    expect(chidiRow).toContain("35 ✓ (117%)");
    expect(chidiRow).not.toContain("No clockin detected");
    // Patching again without a re-render does not duplicate the remark note.
    (sb as any).clockInPatchCcTable();
    const out2 = document.getElementById("ccTbl")!.innerHTML;
    const adaRow2 = out2.split("</tr>").find((r) => r.includes("Ada A"))!;
    expect(adaRow2.match(/No clockin detected/g)).toHaveLength(2); // once in Status, once in Remark
  });

  it("with the integration off (no start date), ccTable output is untouched by the patch", () => {
    const sb = makeCcSandbox();
    sb.clockInStartDate = null;
    (sb as any).ccTable();
    const before = document.getElementById("ccTbl")!.innerHTML;
    (sb as any).clockInPatchCcTable();
    expect(document.getElementById("ccTbl")!.innerHTML).toBe(before);
    expect(before).toContain("12 ✓ (40%)");
  });
});

describe("Clock-In — wiring in index.html", () => {
  it("loads clock-in.js + the Firestore SDK, adds the Clock-In button and view root", () => {
    expect(html).toContain('<script src="clock-in.js"></script>');
    expect(html).toContain("firebase-firestore-compat.js");
    expect(html).toContain('id="clockInToggleBtn"');
    expect(html).toContain('id="clockInRoot"');
    expect(html).toContain("clockInApplyMode(true)"); // v20 four-view switcher
  });

  it("declares the clock-in state next to notConnApprovals and loads it from its own RTDB nodes (single + range)", () => {
    expect(html).toContain("let clockIns = {};");
    expect(html).toContain("let clockInReviews = {};");
    expect(html).toContain("let clockInStartDate = null;");
    // Records are NOT stored inside dashboards/{date}: only Immanuel's
    // UID may write that record, and a whole-record save would wipe a
    // supervisor's clock-in. They live in clockIns/{date} +
    // clockInReviews/{date} (firebase/database.rules.json).
    expect(html).not.toContain("dashData.clockIns =");
    expect(html).not.toContain("dashData.clockInReviews =");
    expect(html).toContain("database.ref(`clockIns/${dateKey}`)");
    expect(html).toContain("database.ref(`clockInReviews/${dateKey}`)");
    expect(html).toContain("database.ref(`clockIns/${dk}`)");
    expect(html).toContain("database.ref(`clockInReviews/${dk}`)");
    // The dashboard copy is still merged as a fallback for older saves.
    expect(html).toContain("clockIns = (typeof EihClockIn !== 'undefined') ? EihClockIn.recordsFromArray(reportResults.clockIns) : {};");
    expect(html).toContain("aggregated.clockIns = mergedClockInRecords;");
    expect(html).toContain("aggregated.clockInReviews = mergedClockInReviews;");
    // The start date lives in its own node too (the old settings/
    // path has no rule in Immanuel's database rules).
    expect(moduleSrc).toContain("clockInSettings/startDate");
    expect(moduleSrc).not.toContain("settings/clockInStartDate");
  });

  it("hooks Status/Remark with a single call-out each, and never rewrites the Not Connected cells", () => {
    expect(html).toContain("clockInStatusCellHtml(r, group, index, isDateRange)");
    expect(html).toContain("clockInRemarkHtml(r, isDateRange)");
    // The hooks are guarded: with no clock-in module the page renders as before.
    expect(html).toContain("if (typeof clockInStatusCellHtml === 'function')");
    expect(html).toContain("(typeof clockInRemarkHtml === 'function')");
  });

  it("the Clock-In view copy states the field rule plainly (no self-service field clock-in without a video call)", () => {
    expect(moduleSrc).toContain("no self-service field clock-in");
    expect(moduleSrc).toContain("video call");
    expect(moduleSrc).toContain("No clockin detected");
    expect(moduleSrc).toContain("pending supervisor approval");
  });

  it("the Command Center table itself is untouched (Worker B's region) — the patch wraps it instead", () => {
    expect(moduleSrc).toContain("clockInPatchCcTable");
    expect(moduleSrc).toContain("_ccTableOrig");
    // ccTable's row template in index.html has no clock-in references.
    const ccScript = html.match(/<script id="ccScript">([\s\S]*?)<\/script>/)?.[1] || "";
    expect(ccScript).not.toContain("clockIn");
    expect(ccScript).not.toContain("No clockin detected");
  });
});

/* ---------- Realtime Database rules (firebase/database.rules.json) ---------- */
const OWNER_UID = "DYF3J9cWSQgSeGQu925tcef8mdU2";
const ORIGINAL_RTDB_NODES = [
  "dashboards", "dashboardData", "mappings", "pairings", "feederLookup", "dtLookup",
  "feederOverrides", "lastFid", "feederCompletionStatus", "monthlyPerformance",
  "feederRemarks", "provisionalEnumerators", "historyLinks", "staffHistory",
  "callbackFormConfig", "callbackFormRegistry", "supervisionList",
  "enumeratorPhones", "enumeratorStaffIds",
];
const rulesJson = JSON.parse(readFileSync(join(__dirname, "../../firebase/database.rules.json"), "utf8"));

describe("Clock-In — Realtime Database rules (firebase/database.rules.json)", () => {
  it("is valid JSON with the root closed and every original node unchanged (read open, write owner-only)", () => {
    const rules = rulesJson.rules;
    expect(rules[".read"]).toBe(false);
    expect(rules[".write"]).toBe(false);
    for (const node of ORIGINAL_RTDB_NODES) {
      expect(rules[node], `node ${node} missing from database.rules.json`).toBeDefined();
      expect(rules[node][".read"]).toBe(true);
      expect(rules[node][".write"]).toBe(`auth.uid === '${OWNER_UID}'`);
    }
  });

  it("adds clockIns + clockInReviews (read open, write owner OR a supervisor listed under `supervisors`)", () => {
    const rules = rulesJson.rules;
    for (const node of ["clockIns", "clockInReviews"]) {
      expect(rules[node][".read"]).toBe(true);
      expect(rules[node][".write"]).toContain(`auth.uid === '${OWNER_UID}'`);
      expect(rules[node][".write"]).toContain("root.child('supervisors').child(auth.uid).val() === true");
    }
  });

  it("adds clockInSettings (start date, admin/owner writes only) and supervisors (owner-only read/write)", () => {
    const rules = rulesJson.rules;
    expect(rules.clockInSettings[".read"]).toBe(true);
    expect(rules.clockInSettings[".write"]).toBe(`auth.uid === '${OWNER_UID}'`);
    expect(rules.supervisors[".read"]).toBe(`auth.uid === '${OWNER_UID}'`);
    expect(rules.supervisors[".write"]).toBe(`auth.uid === '${OWNER_UID}'`);
  });
});

/* ---------- Permission-denied path ---------- */
describe("Clock-In — permission-denied path (a supervisor without access hears it plainly)", () => {
  it("writeDeniedText gives a supervisor the exact grant message, and anyone else a generic one", () => {
    expect(ci.writeDeniedText("supervisor")).toBe("Supervisor access not set up yet — ask the admin to grant it in the Clock-In view.");
    expect(ci.writeDeniedText("admin")).toContain("ask the admin to check supervisor access");
    expect(ci.writeDeniedText("unknown")).toContain("Could not save to the shared clock-in register");
  });
});

/** Clear every clock-in key this machine's localStorage mirror holds, so a
    fresh sandbox starts clean. (v18.1 removed the unsigned save path, so
    no new eih.clockIns.* key is ever written — this only sweeps leftovers
    from an older run, plus the start-date / view keys the tests set.) */
function clearClockInLocal() {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k && (k.indexOf("eih.clockIns.") === 0 || k === "eih.clockInStartDate" || k === "eih_view")) localStorage.removeItem(k);
  }
}

/** Minimal in-memory Realtime Database stub: ref(path).once/.set/.remove. */
function makeDbStub(store: Record<string, any> = {}, failPaths: Record<string, any> = {}) {
  const calls: any[] = [];
  const ref = (path: string): any => ({
    once: async () => ({ val: () => (path in store ? store[path] : null) }),
    set: async (v: any) => {
      if (failPaths[path]) throw failPaths[path];
      store[path] = v;
      calls.push({ op: "set", path, v });
    },
    remove: async () => {
      if (failPaths[path]) throw failPaths[path];
      delete store[path];
      calls.push({ op: "remove", path });
    },
    child: (c: string) => ref(path + "/" + c),
  });
  return { store, calls, ref };
}

function seedPersistMap() {
  const map: Record<string, any> = {};
  ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
  ci.verifyRecord(map, "ada", DAY, "sup@aedc");
  ci.clockIn(map, "bola", { dateKey: DAY, via: "phone", input: "08037654321", now: "2026-12-10T07:45:00" });
  return map;
}

describe("Clock-In — persistence to the clockIns / clockInReviews nodes", () => {
  it("clockInPersistDay writes the day's records to clockIns/{date} (never dashboards/{date}) and merges with what is already there", async () => {
    clearClockInLocal();
    const existing = [{ u: "chidi", d: DAY, sid: "AEDC-003", ph: "", t: "08:15", ts: 1, loc: "Field", m: "video", st: "verified", vb: "sup@aedc", va: 2, paper: false, ua: 2 }];
    const db = makeDbStub({ ["clockIns/" + DAY]: existing });
    const sb = makePageSandbox({ firebaseInitialized: true, currentUser: { uid: "u-sup-1", email: "sup@aedc" }, database: db });
    sb.clockIns = seedPersistMap();
    const res = await (sb as any).clockInPersistDay(DAY);
    expect(res).toBe("saved");
    expect(db.calls.map((c: any) => c.path)).toEqual(["clockIns/" + DAY]);
    const saved = db.store["clockIns/" + DAY];
    expect(saved.map((r: any) => r.u).sort()).toEqual(["ada", "bola", "chidi"]);
    expect(saved.find((r: any) => r.u === "ada").st).toBe("verified");
  });

  it("clockInPersistDay returns 'denied' (not a silent failure) when the rules refuse the write, and the plain message is shown", async () => {
    clearClockInLocal();
    const denied = Object.assign(new Error("PERMISSION_DENIED: Permission denied"), { code: "PERMISSION_DENIED" });
    const db = makeDbStub({}, { ["clockIns/" + DAY]: denied });
    const messages: string[] = [];
    const sb = makePageSandbox({
      firebaseInitialized: true,
      currentUser: { uid: "u-sup-1", email: "sup@aedc" },
      database: db,
      showStatus: (msg: string) => messages.push(msg),
    });
    (sb as any).eihClockInRole = "supervisor";
    sb.clockIns = seedPersistMap();
    const res = await (sb as any).clockInPersistDay(DAY);
    expect(res).toBe("denied");
    expect(messages).toContain("Supervisor access not set up yet — ask the admin to grant it in the Clock-In view.");
  });

  it("clockInPersistDay does nothing when signed out (no write attempted)", async () => {
    clearClockInLocal();
    const db = makeDbStub();
    const sb = makePageSandbox({ firebaseInitialized: true, currentUser: null, database: db });
    sb.clockIns = seedPersistMap();
    const res = await (sb as any).clockInPersistDay(DAY);
    expect(res).toBe("signed-out");
    expect(db.calls).toHaveLength(0);
  });

  it("clockInPersistReviewsForDates writes reviews to clockInReviews/{date}", async () => {
    clearClockInLocal();
    const db = makeDbStub();
    const sb = makePageSandbox({ firebaseInitialized: true, currentUser: { uid: OWNER_UID, email: "admin@aedc" }, database: db });
    sb.clockInReviews = { "flag-1": { id: "flag-1", d: DAY, s: "reviewed", by: "sup@aedc", at: 123 } };
    await (sb as any).clockInPersistReviewsForDates([DAY]);
    expect(db.calls.map((c: any) => c.path)).toEqual(["clockInReviews/" + DAY]);
    expect(db.store["clockInReviews/" + DAY]).toHaveLength(1);
    expect(db.store["clockInReviews/" + DAY][0].id).toBe("flag-1");
  });

  it("clockInSetStartDate writes clockInSettings/startDate for the admin, and refuses a supervisor", async () => {
    clearClockInLocal();
    document.body.innerHTML = '<input id="ciStartDate" type="date" value="2026-12-15">';
    const messages: string[] = [];
    const db = makeDbStub();
    const sb = makePageSandbox({
      firebaseInitialized: true,
      currentUser: { uid: OWNER_UID, email: "admin@aedc" },
      database: db,
      showStatus: (msg: string) => messages.push(msg),
    });
    await (sb as any).clockInSetStartDate();
    expect(db.store["clockInSettings/startDate"]).toBe("2026-12-15");
    // A supervisor cannot move the start date.
    sb.isAdminMode = false;
    (sb as any).eihClockInRole = "supervisor";
    document.body.innerHTML = '<input id="ciStartDate" type="date" value="2026-12-20">';
    await (sb as any).clockInSetStartDate();
    expect(db.store["clockInSettings/startDate"]).toBe("2026-12-15");
    expect(messages).toContain("Only the admin can set the start date");
    localStorage.removeItem("eih.clockInStartDate");
  });
});

describe("Clock-In — supervisor access grant / revoke (admin only)", () => {
  it("grant writes supervisors/{uid} = true and revoke removes it", async () => {
    clearClockInLocal();
    const db = makeDbStub();
    const sb = makePageSandbox({ firebaseInitialized: true, currentUser: { uid: OWNER_UID, email: "admin@aedc" }, database: db });
    expect(await (sb as any).clockInGrantSupervisor("uid-sup-1")).toBe(true);
    expect(db.store["supervisors/uid-sup-1"]).toBe(true);
    expect(await (sb as any).clockInRevokeSupervisor("uid-sup-1")).toBe(true);
    expect("supervisors/uid-sup-1" in db.store).toBe(false);
    expect(db.calls.map((c: any) => `${c.op}:${c.path}`)).toEqual(["set:supervisors/uid-sup-1", "remove:supervisors/uid-sup-1"]);
  });

  it("a non-admin cannot grant or revoke (no write attempted)", async () => {
    clearClockInLocal();
    const db = makeDbStub();
    const sb = makePageSandbox({ firebaseInitialized: true, currentUser: { uid: "u-sup-1", email: "sup@aedc" }, database: db, isAdminMode: false });
    expect(await (sb as any).clockInGrantSupervisor("uid-sup-2")).toBe(false);
    expect(await (sb as any).clockInRevokeSupervisor("uid-sup-2")).toBe(false);
    expect(db.calls).toHaveLength(0);
  });

  it("a denied grant says plainly that only Immanuel (the account owner) can change supervisor access", async () => {
    clearClockInLocal();
    const denied = Object.assign(new Error("PERMISSION_DENIED: Permission denied"), { code: "PERMISSION_DENIED" });
    const db = makeDbStub({}, { "supervisors/uid-sup-2": denied });
    const messages: string[] = [];
    const sb = makePageSandbox({
      firebaseInitialized: true,
      currentUser: { uid: OWNER_UID, email: "admin@aedc" },
      database: db,
      showStatus: (msg: string) => messages.push(msg),
    });
    expect(await (sb as any).clockInGrantSupervisor("uid-sup-2")).toBe(false);
    expect(messages.some((m) => m.includes("only Immanuel (the account owner) can change supervisor access"))).toBe(true);
  });
});

/* ---------- Supervisor management section in the Clock-In view ---------- */
describe("Clock-In — supervisor management section in the view", () => {
  function firebaseForSupervisors(list: { uid: string; email: string }[]) {
    return {
      firestore: () => ({
        collection: (name: string) => ({
          where: () => ({
            get: async () => ({ forEach: (cb: any) => list.forEach((s) => cb({ id: s.uid, data: () => ({ email: s.email }) })) }),
          }),
          doc: (id: string) => ({
            get: async () => ({ exists: true, data: () => ({ role: id === OWNER_UID ? "admin" : "supervisor" }) }),
          }),
        }),
      }),
      auth: () => ({ onAuthStateChanged: () => {} }),
    };
  }

  function viewBody() {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
  }

  it("admin sees the Supervisor access section collapsed by default (arrow ▸); expanding it shows the role supervisors for one-click grant/revoke", async () => {
    viewBody();
    const db = makeDbStub({ supervisors: { "uid-sup-1": true } });
    const sb = makePageSandbox({
      isAdminMode: true,
      firebaseInitialized: true,
      currentUser: { uid: OWNER_UID, email: "admin@aedc" },
      database: db,
      firebase: firebaseForSupervisors([
        { uid: "uid-sup-1", email: "sup1@aedc" },
        { uid: "uid-sup-2", email: "sup2@aedc" },
      ]),
    });
    await (sb as any).clockInLoadSupervisors();
    (sb as any).clockInApplyMode(true);
    // Collapsed by default (v18.2 item B): header + arrow only, no
    // grant buttons, no supervisor list until the arrow is clicked.
    let out = document.getElementById("clockInRoot")!.innerHTML;
    expect(out).toContain("Supervisor access");
    expect(out).toContain("▸");
    expect(out).not.toContain("sup1@aedc");
    expect(out).not.toContain("Grant access");
    expect(out).not.toContain('id="ciSupUid"');
    (sb as any).clockInToggleSupSection();
    out = document.getElementById("clockInRoot")!.innerHTML;
    expect(out).toContain("▾");
    expect(out).toContain("sup1@aedc");
    expect(out).toContain("sup2@aedc");
    expect(out).toContain("Grant access"); // sup-2 not granted yet
    expect(out).toContain("Revoke"); // sup-1 already granted
    expect(out).toContain('id="ciSupUid"');
    // Clicking again collapses it.
    (sb as any).clockInToggleSupSection();
    out = document.getElementById("clockInRoot")!.innerHTML;
    expect(out).toContain("▸");
    expect(out).not.toContain("sup1@aedc");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("a supervisor never sees the Supervisor access section or the start-date setter, but keeps the field + verify powers", () => {
    viewBody();
    const sb = makePageSandbox({ isAdminMode: false, firebaseInitialized: true, currentUser: { uid: "u-sup-1", email: "sup@aedc" }, database: makeDbStub() });
    (sb as any).eihClockInRole = "supervisor";
    (sb as any).clockInApplyMode(true);
    const out = document.getElementById("clockInRoot")!.innerHTML;
    expect(out).not.toContain("Supervisor access");
    expect(out).toContain("Field — video call confirmed");
    expect(out).toContain("Only an admin can change it");
    expect(out).not.toContain("Set start date");
    expect(out).toContain("Clock in — supervisor records attendance");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });
});

/* ---------- v18.1: supervisor flow — name first, confirm, verified straight away, Undo; unsigned records nothing ---------- */
describe("Clock-In — supervisor flow v18.1 (name first, confirm, verified, Undo)", () => {
  const PEOPLE = {
    dateKey: DAY, endDateKey: DAY, isDateRange: false,
    aedc: {
      results: [
        { username: "ada", fullname: "Ada A", total: 12, status: "present", savedFeeder: "" },
        { username: "bola", fullname: "Bola B", total: 3, status: "present", savedFeeder: "" },
        { username: "chidi", fullname: "Chidi C", total: 0, status: "present", savedFeeder: "" },
      ],
    },
    bss: { results: [] },
    nysc: { results: [] },
  };

  function supervisorBox(confirmResult: boolean | "none" = true) {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const db = makeDbStub();
    const sb = makePageSandbox({
      isAdminMode: false,
      firebaseInitialized: true,
      currentUser: { uid: "u-sup-1", email: "sup@aedc" },
      database: db,
      reportResults: PEOPLE,
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = staffIds;
    (sb as any).eihPhones = phones;
    (sb as any).eihClockInRole = "supervisor";
    (sb as any).setTimeout = setTimeout;
    (sb as any).clearTimeout = clearTimeout;
    if (confirmResult !== "none") (sb as any).confirm = () => confirmResult;
    // v18.7: the roster comes only from the selected date's SAVED
    // dashboard (the view cache) — seed it BEFORE applyMode, as
    // the old tests used to get it from reportResults (and the
    // loader skips dates already cached).
    (sb as any).clockInSeedViewDashboard(DAY, PEOPLE);
    (sb as any).clockInApplyMode(true);
    return { sb, db };
  }

  function typeId(sb: Record<string, unknown>, value: string) {
    (document.getElementById("ciInput") as HTMLInputElement).value = value;
    (sb as any).clockInUpdatePreview();
  }

  it("core clockIn with verified:true creates a verified record (Office/id and Field/video)", () => {
    const map: Record<string, any> = {};
    const office = ci.clockIn(map, "bola", { dateKey: DAY, via: "id", input: "AEDC-002", location: "Office", verified: true, verifiedBy: "sup@aedc", now: "2026-12-10T07:30:00" });
    expect(office.record.st).toBe("verified");
    expect(office.record.vb).toBe("sup@aedc");
    expect(office.record.loc).toBe("Office");
    expect(office.record.m).toBe("id");
    const field = ci.clockIn(map, "chidi", { dateKey: DAY, via: "phone", input: "09021234567", location: "Field", method: "video", verified: true, verifiedBy: "sup@aedc", now: "2026-12-10T08:15:00" });
    expect(field.record.st).toBe("verified");
    expect(field.record.loc).toBe("Field");
    expect(field.record.m).toBe("video");
    expect(field.record.vb).toBe("sup@aedc");
  });

  it("typing a Staff ID pops the person's name up BEFORE anything is recorded; confirming records it verified straight away", async () => {
    const { sb, db } = supervisorBox();
    const today = ci.todayKey();
    typeId(sb, "AEDC-002");
    expect(document.getElementById("ciPreview")!.innerHTML).toContain("Bola B");
    expect(document.getElementById("ciPreview")!.innerHTML).toContain("Press <b>Clock in</b> to confirm");
    expect((sb as any).clockIns).toEqual({});
    await (sb as any).clockInDoClockIn();
    const rec = (sb as any).clockIns["bola::" + today];
    expect(rec).toBeDefined();
    expect(rec.st).toBe("verified");
    expect(rec.vb).toBe("sup@aedc");
    expect(rec.loc).toBe("Office");
    expect(rec.m).toBe("id");
    expect(rec.t).toBeDefined();
    const result = document.getElementById("ciResult")!.innerHTML;
    expect(result).toContain("Bola B clocked in");
    expect(result).toContain("verified by you");
    expect(result).toContain("Undo this clock-in");
    // It reached the shared register too (clockIns/{date}), verified.
    await (sb as any).clockInPersistDay(today);
    expect((db.store["clockIns/" + today] || []).find((r: any) => r.u === "bola")?.st).toBe("verified");
  });

  it("the live lookup is debounced (~300ms): typing alone does not record, and the name appears after the pause", async () => {
    const { sb } = supervisorBox();
    (document.getElementById("ciInput") as HTMLInputElement).value = "AEDC-002";
    (sb as any).clockInPreviewDebounced();
    expect(document.getElementById("ciPreview")!.innerHTML).not.toContain("Bola B");
    await new Promise((r) => setTimeout(r, 350));
    expect(document.getElementById("ciPreview")!.innerHTML).toContain("Bola B");
    expect((sb as any).clockIns).toEqual({});
  });

  it("unknown ID/phone shows 'No staff found' in the preview and records nothing", () => {
    const { sb } = supervisorBox();
    typeId(sb, "AEDC-999");
    expect(document.getElementById("ciPreview")!.innerHTML).toContain("No staff found");
    (sb as any).clockInDoClockIn();
    expect((sb as any).clockIns).toEqual({});
    expect(document.getElementById("ciResult")!.innerHTML).toContain("No staff found");
  });

  it("picking Field records a verified Field clock-in (method video) after the confirm names the person, the location and the verifier", () => {
    const { sb } = supervisorBox();
    const today = ci.todayKey();
    (document.querySelector('input[name="ciLocChoice"][value="Field"]') as HTMLInputElement).checked = true;
    typeId(sb, "08037654321");
    expect(document.getElementById("ciPreview")!.innerHTML).toContain("Bola B");
    expect(document.getElementById("ciPreview")!.innerHTML).toContain("Field");
    (sb as any).clockInDoClockIn();
    const rec = (sb as any).clockIns["bola::" + today];
    expect(rec.st).toBe("verified");
    expect(rec.loc).toBe("Field");
    expect(rec.m).toBe("video");
    expect(rec.vb).toBe("sup@aedc");
  });

  it("saying No to the confirm prompt records nothing", () => {
    const { sb } = supervisorBox(false);
    typeId(sb, "AEDC-002");
    (sb as any).clockInDoClockIn();
    expect((sb as any).clockIns).toEqual({});
  });

  it("a person already clocked in today shows that record in the preview instead of a fresh clock-in, and the button is disabled", () => {
    const { sb } = supervisorBox();
    const today = ci.todayKey();
    ci.clockIn((sb as any).clockIns, "bola", { dateKey: today, via: "id", input: "AEDC-002", verified: true, verifiedBy: "sup@aedc", now: today + "T07:30:00" });
    typeId(sb, "AEDC-002");
    const preview = document.getElementById("ciPreview")!.innerHTML;
    expect(preview).toContain("already clocked in today");
    expect(preview).toContain("verified");
    expect((document.getElementById("ciClockInBtn") as HTMLButtonElement).disabled).toBe(true);
    (sb as any).clockInDoClockIn();
    expect(document.getElementById("ciResult")!.innerHTML).toContain("already clocked in today");
    expect(Object.keys((sb as any).clockIns)).toHaveLength(1);
  });

  it("Undo deletes the record just made (no second confirm) and the person can clock in again immediately", async () => {
    const { sb } = supervisorBox();
    const today = ci.todayKey();
    typeId(sb, "AEDC-002");
    await (sb as any).clockInDoClockIn();
    expect((sb as any).clockIns["bola::" + today]).toBeDefined();
    await (sb as any).clockInUndoClockIn("bola", today);
    expect((sb as any).clockIns["bola::" + today]).toBeUndefined();
    expect(document.getElementById("ciResult")!.innerHTML).toContain("Undone");
    expect(document.getElementById("ciResult")!.innerHTML).toContain("can be clocked in again");
    // Clock in again right away — verified, as before.
    typeId(sb, "AEDC-002");
    await (sb as any).clockInDoClockIn();
    expect((sb as any).clockIns["bola::" + today]?.st).toBe("verified");
  });

  it("UNSIGNED (v18.2): there is NO clock-in entry box at all in the public view — no input, no button — and an attempt records NOTHING, no pending record, no on-device queue", () => {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const db = makeDbStub();
    const sb = makePageSandbox({
      isAdminMode: false,
      firebaseInitialized: true,
      currentUser: null,
      database: db,
      reportResults: PEOPLE,
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = staffIds;
    (sb as any).eihPhones = phones;
    (sb as any).clockInApplyMode(true);
    const out = document.getElementById("clockInRoot")!.innerHTML;
    expect(document.getElementById("ciInput")).toBeNull();
    expect(document.getElementById("ciClockInBtn")).toBeNull();
    expect(out).not.toContain("Clock in — supervisor records attendance");
    expect(out).toContain("Not signed in — sign in as a supervisor or admin to clock someone in");
    expect(out).toContain("Register —"); // the register still renders
    expect(out).not.toContain("ghost"); // and nothing of the ghost review (v18.2 item A)
    (sb as any).clockInDoClockIn(); // no box to type in — the call itself must record nothing
    expect((sb as any).clockIns).toEqual({});
    expect(db.calls).toHaveLength(0);
    // Nothing queued on the device either: no local clock-in keys exist.
    const leftover: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf("eih.clockIns.") === 0) leftover.push(k);
    }
    expect(leftover).toEqual([]);
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("the view has Office / Field radios in the main box and NO separate Field section any more", () => {
    const { sb } = supervisorBox();
    const out = document.getElementById("clockInRoot")!.innerHTML;
    expect(out).toContain('name="ciLocChoice"');
    expect(out).toContain("Field — video call confirmed");
    expect(out).not.toContain('id="ciFieldPerson"');
    expect(out).not.toContain("Record field clock-in");
    expect((sb as any).clockInDoField).toBeUndefined();
  });
});

/* ---------- Supervisor sign-in + restricted view (legacy page) ---------- */
function makeSignInSandbox(overrides: Record<string, unknown> = {}) {
  document.body.innerHTML = `
    <div id="accessModal"><input id="adminEmail"><input id="adminPassword"><button id="adminLoginBtn">Sign in</button><div id="adminLoginError" class="hidden"></div></div>
    <div id="mainContent" style="display:none"><span id="accessBadge"></span>
      <div id="content-data"></div><div id="content-mapping"></div><div id="content-dashboard"></div><div id="content-monthly"></div>
      <div class="gis-hero-actions">
        <button type="button" id="refreshBtn">🔄 Refresh</button>
        <button type="button" id="controlsPanelToggleBtn">☰ Menu · Filters, Options &amp; Tools</button>
        <button type="button" id="ccToggleBtn">🕰️ Classic view</button>
        <button type="button" id="clockInToggleBtn">🕐 Clock-In</button>
        <button type="button" id="heroWhatsAppBtn">Share to WhatsApp</button>
      </div>
      <div id="controlsPanel" class="hidden"></div>
    </div>
    <span id="accessBadgeHero"></span>`;
  const sb: Record<string, unknown> = {
    console,
    document,
    localStorage,
    EIH_OWNER_UID: OWNER_UID,
    isAdminMode: false,
    isSupervisorMode: false,
    currentUser: null,
    showStatus: () => {},
    switchTab: (t: string) => {
      sb.__tab = t;
    },
    loadMappingsFromCloud: async () => {},
    loadPairingsFromCloud: async () => {},
    loadSavedDashboards: async () => {},
    loadFeederLookupFromCloud: async () => {},
    loadLastFidFromCloud: async () => {},
    loadFeederOverridesFromCloud: async () => {},
    loadFeederCompletionStatusFromCloud: async () => {},
    loadProvisionalFromCloud: async () => {},
    loadHistoryLinksFromCloud: async () => {},
    loadLatestDashboard: async () => {},
    mpLoadSavedMonths: () => {},
    renderSavedDatesList: () => {},
    syncTargetInputMode: () => {},
    clockInDetectRole: () => {},
    clockInFlushLocal: () => {},
    __clockInCalls: [] as boolean[],
    clockInApplyMode: (on: boolean) => {
      (sb.__clockInCalls as boolean[]).push(!!on);
    },
    ...overrides,
  };
  vm.createContext(sb);
  for (const name of ["resolveLoginEmailLegacy", "roleToAccessMode", "routeSignedInUser", "applyAdminMode", "applySupervisorMode", "applyPublicModeSignedIn", "enterAdminMode", "enterPublicMode", "updateMenuVisibility", "toggleControlsPanel", "switchAccessMode"]) {
    vm.runInContext(extractFn(html, name), sb);
  }
  return sb;
}

function makeAuthFirebase(roleByUid: Record<string, string>, usernames: Record<string, string>, emailToUid: Record<string, string>) {
  const signInCalls: string[] = [];
  return {
    signInCalls,
    stub: {
      firestore: () => ({
        collection: (name: string) => ({
          doc: (id: string) => ({
            get: async () => {
              if (name === "usernames") {
                const email = usernames[id];
                return email ? { exists: true, data: () => ({ email }) } : { exists: false, data: () => ({}) };
              }
              const role = roleByUid[id];
              return role ? { exists: true, data: () => ({ role }) } : { exists: false, data: () => ({}) };
            },
          }),
        }),
      }),
      auth: () => ({
        signInWithEmailAndPassword: async (email: string, _pw: string) => {
          signInCalls.push(email);
          return { user: { uid: emailToUid[email], email } };
        },
        signOut: async () => {},
      }),
    },
  };
}

describe("Supervisor sign-in + restricted view (legacy page)", () => {
  it("roleToAccessMode: admin or the owner UID → admin; supervisor → supervisor; anyone else → public", () => {
    const sb = makeSignInSandbox();
    const fn = (sb as any).roleToAccessMode;
    expect(fn("admin", "u-other")).toBe("admin");
    expect(fn(null, OWNER_UID)).toBe("admin"); // owner fallback when the role read fails
    expect(fn("supervisor", "u-sup-1")).toBe("supervisor");
    expect(fn("none", "u-plain")).toBe("public");
    expect(fn(null, "u-plain")).toBe("public");
  });

  it("supervisor sign-in lands in the supervisor view: public dashboard + Clock-In, no admin mode, no admin controls", () => {
    const sb = makeSignInSandbox();
    (sb as any).applySupervisorMode({ uid: "u-sup-1", email: "sup@aedc" });
    expect(sb.isSupervisorMode).toBe(true);
    expect(sb.isAdminMode).toBe(false);
    expect(document.body.classList.contains("supervisor-mode")).toBe(true);
    expect(document.body.classList.contains("admin-mode")).toBe(false);
    expect(document.getElementById("accessBadge")!.textContent).toBe("👤 Supervisor View");
    expect(document.getElementById("mainContent")!.style.display).toBe("block");
    expect(document.getElementById("accessModal")!.classList.contains("hidden")).toBe(true);
    expect((sb as any).__tab).toBe("dashboard");
    // No admin-mode class means every .admin-only control (Save to
    // Cloud, NC approvals, Data Upload / Mapping tabs, editing) stays hidden.
    expect(document.body.classList.contains("admin-mode")).toBe(false);
  });

  it("admin sign-in still lands in full admin mode", () => {
    const sb = makeSignInSandbox();
    (sb as any).applyAdminMode({ uid: OWNER_UID, email: "admin@aedc" });
    expect(sb.isAdminMode).toBe(true);
    expect(sb.isSupervisorMode).toBe(false);
    expect(document.body.classList.contains("admin-mode")).toBe(true);
    expect(document.getElementById("accessBadge")!.textContent).toBe("🔑 Admin Mode");
    expect((sb as any).__tab).toBe("data");
  });

  it("a supervisor signs in with their Field Manager username + password and lands in the supervisor view", async () => {
    const auth = makeAuthFirebase({ "u-sup-1": "supervisor" }, { "ada.sup": "ada@x.com" }, { "ada@x.com": "u-sup-1" });
    const sb = makeSignInSandbox({ firebase: auth.stub });
    (document.getElementById("adminEmail") as HTMLInputElement).value = "ada.sup";
    (document.getElementById("adminPassword") as HTMLInputElement).value = "pw123";
    await (sb as any).enterAdminMode();
    expect(auth.signInCalls).toEqual(["ada@x.com"]); // username resolved to the mapped email
    expect(sb.isSupervisorMode).toBe(true);
    expect(sb.isAdminMode).toBe(false);
    expect(document.getElementById("accessBadge")!.textContent).toBe("👤 Supervisor View");
  });

  it("an admin signs in with email and lands in admin mode", async () => {
    const auth = makeAuthFirebase({ [OWNER_UID]: "admin" }, {}, { "admin@aedc": OWNER_UID });
    const sb = makeSignInSandbox({ firebase: auth.stub });
    (document.getElementById("adminEmail") as HTMLInputElement).value = "admin@aedc";
    (document.getElementById("adminPassword") as HTMLInputElement).value = "pw123";
    await (sb as any).enterAdminMode();
    expect(auth.signInCalls).toEqual(["admin@aedc"]);
    expect(sb.isAdminMode).toBe(true);
    expect(sb.isSupervisorMode).toBe(false);
  });

  it("an unknown username fails with the generic message and never reaches sign-in", async () => {
    const auth = makeAuthFirebase({ "u-sup-1": "supervisor" }, { "ada.sup": "ada@x.com" }, { "ada@x.com": "u-sup-1" });
    const sb = makeSignInSandbox({ firebase: auth.stub });
    (document.getElementById("adminEmail") as HTMLInputElement).value = "nobody.here";
    (document.getElementById("adminPassword") as HTMLInputElement).value = "pw123";
    await (sb as any).enterAdminMode();
    expect(auth.signInCalls).toEqual([]);
    expect(document.getElementById("adminLoginError")!.textContent).toBe("Wrong username/email or password.");
    expect(sb.isAdminMode).toBe(false);
    expect(sb.isSupervisorMode).toBe(false);
  });

  it("the sign-in box is a general staff sign-in now (username or email), not admin-only", () => {
    expect(html).toContain("Staff sign-in");
    expect(html).toContain('placeholder="Email or username"');
    expect(html).toContain(">Sign in</button>");
    expect(html).toContain('id="adminEmail" placeholder="Email or username"');
    expect(html).not.toContain("Login as Admin");
  });

  it("a supervisor cannot trigger a Not Connected approval: the Approve/Revoke button only renders for admins", () => {
    const sb: Record<string, unknown> = { console, isAdminMode: true };
    vm.createContext(sb);
    for (const name of ["ncNotConnParts", "ncNotConnLines", "ncNotConnDisplay", "ncNotConnCell"]) vm.runInContext(extractFn(html, name), sb);
    const row = { username: "ada", fullname: "Ada A", notConn: 5, notConnApproved: 0, notConnTotal: 5 };
    const adminCell = (sb as any).ncNotConnCell(row, "aedc", 0, "#bfdbfe");
    expect(adminCell).toContain("✓ Approve");
    (sb as any).isAdminMode = false; // supervisor / public
    const supCell = (sb as any).ncNotConnCell(row, "aedc", 0, "#bfdbfe");
    expect(supCell).not.toContain("Approve");
    expect(supCell).not.toContain("Revoke");
    expect(supCell).toContain("5"); // the total still shows
    const approvedRow = { username: "ada", fullname: "Ada A", notConn: 0, notConnApproved: 3, notConnTotal: 3 };
    (sb as any).isAdminMode = true;
    expect((sb as any).ncNotConnCell(approvedRow, "aedc", 0, "#bfdbfe")).toContain("↩ Revoke");
    (sb as any).isAdminMode = false;
    expect((sb as any).ncNotConnCell(approvedRow, "aedc", 0, "#bfdbfe")).not.toContain("Revoke");
  });

  it("a supervisor cannot trigger a dashboard save: the function itself refuses non-admins (and the button is admin-only)", () => {
    expect(html).toContain("if(!isAdminMode){showStatus('Only the admin can save the dashboard','error');return;}");
    expect(html).toContain('onclick="saveDashboardToCloud()" class="admin-only');
    expect(html).toContain(".supervisor-mode #logoutBtn");
  });
});

/* ---------- v18.2: supervisor default view + restricted menu, register privacy / sorting / collapsed absent, ghost admin-only, paper button gone ---------- */
describe("Clock-In — v18.2 register + roles (public/legacy/clock-in.js + index.html)", () => {
  const PEOPLE2 = {
    dateKey: DAY, endDateKey: DAY, isDateRange: false,
    aedc: {
      results: [
        { username: "ada", fullname: "Ada A", total: 12, status: "present", savedFeeder: "" },
        { username: "bola", fullname: "Bola B", total: 3, status: "present", savedFeeder: "" },
        { username: "chidi", fullname: "Chidi C", total: 0, status: "present", savedFeeder: "" },
      ],
    },
    bss: { results: [] },
    nysc: { results: [] },
  };

  /** Register sandbox: ada verified 07:30, bola legacy pending 07:45, chidi absent. */
  function registerSandbox(role: "admin" | "supervisor" | "unknown") {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const sb = makePageSandbox({
      isAdminMode: role === "admin",
      firebaseInitialized: true,
      currentUser: role === "unknown" ? null : { uid: role === "admin" ? OWNER_UID : "u-sup-1", email: role === "admin" ? "admin@aedc" : "sup@aedc" },
      database: makeDbStub(),
      reportResults: PEOPLE2,
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = staffIds;
    (sb as any).eihPhones = phones;
    // v18.8: the absent list is the enumeration mapping (minus
    // supervisors), not the saved dashboard — the saved dashboard
    // seed below is kept only for the ghost (b) flags.
    (sb as any).usernameMappings = {
      aedc: new Map([["ada", "Ada A"], ["bola", "Bola B"], ["chidi", "Chidi C"]]),
      bss: new Map(),
      nysc: new Map(),
    };
    if (role !== "unknown") (sb as any).eihClockInRole = role;
    (sb as any).confirm = () => true;
    const map = (sb as any).clockIns as Record<string, any>;
    ci.clockIn(map, "ada", { dateKey: DAY, via: "id", input: "AEDC-001", now: "2026-12-10T07:30:00" });
    ci.verifyRecord(map, "ada", DAY, "sup@aedc");
    ci.clockIn(map, "bola", { dateKey: DAY, via: "phone", input: "08037654321", now: "2026-12-10T07:45:00" }); // legacy pending
    // v18.7: the roster comes only from the selected date's SAVED
    // dashboard (the view cache) — seed it BEFORE applyMode, as
    // the old tests used to get it from reportResults (and the
    // loader skips dates already cached).
    (sb as any).clockInSeedViewDashboard(DAY, PEOPLE2);
    (sb as any).clockInApplyMode(true);
    return sb;
  }

  const registerHtml = () => document.getElementById("ciRegisterBody")!.innerHTML;
  const countsText = () => document.getElementById("ciRegisterCounts")!.textContent || "";

  it("sortRegisterRows: present first in clock-in-time order, absent at the bottom (alphabetical); legacy pending sorts with present", () => {
    const rows = [
      { username: "chidi", name: "Chidi C", time: "", status: "no clock-in" },
      { username: "bola", name: "Bola B", time: "07:45", status: "pending" },
      { username: "ada", name: "Ada A", time: "07:30", status: "verified" },
      { username: "zara", name: "Zara Z", time: "", status: "no clock-in" },
      { username: "blank", name: "Blank B", time: "", status: "" }, // checks off — no clock-in
    ];
    expect(ci.sortRegisterRows(rows).map((r: any) => r.username)).toEqual(["ada", "bola", "blank", "chidi", "zara"]);
    expect(ci.sortRegisterRows([])).toEqual([]);
    // Same clock-in time falls back to name order.
    expect(ci.sortRegisterRows([
      { username: "b", name: "Bee B", time: "08:00", status: "verified" },
      { username: "a", name: "Aye A", time: "08:00", status: "verified" },
    ]).map((r: any) => r.username)).toEqual(["a", "b"]);
  });

  it("register table has NO Staff ID / Phone columns, but the export rows still carry them", () => {
    const sb = registerSandbox("supervisor");
    const head = [...document.querySelectorAll("#ciRegisterBody thead th")].map((th) => th.textContent);
    expect(head).toEqual(["Name", "Date", "Time", "Location", "Method", "Status", "Verified by", "Captures", ""]);
    const out = registerHtml();
    expect(out).not.toContain("AEDC-001");
    expect(out).not.toContain("AEDC-002");
    expect(out).not.toContain("08031234567");
    expect(out).not.toContain("08037654321");
    // The data is still there for the exports — only the table hides it.
    const rows = ci.buildExportRows({ people: PEOPLE2.aedc.results, dateKeys: [DAY], clockIns: (sb as any).clockIns, startDate: START, staffIds, phones, filters: {} });
    expect(rows.find((r: any) => r.username === "ada")).toMatchObject({ staffId: "AEDC-001", phone: "08031234567" });
    expect(rows.find((r: any) => r.username === "bola")).toMatchObject({ staffId: "AEDC-002", phone: "+2348037654321" });
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("present people are on top in clock-in order with a green tint (pending: amber); absent names are hidden behind the toggle by default", () => {
    registerSandbox("supervisor");
    const out = registerHtml();
    // Present first: Ada (07:30) before Bola (07:45).
    expect(out.indexOf("Ada A")).toBeLessThan(out.indexOf("Bola B"));
    expect(out).toContain("07:30");
    expect(out).toContain("07:45");
    expect(out).toContain('background:#f0fdf4;'); // verified tint
    expect(out).toContain('background:#fffbeb;'); // legacy pending tint
    // Chidi did not clock in: hidden by default, named only on the toggle.
    expect(out).not.toContain("Chidi C");
    expect(out).toContain("Show those who didn't clock in (1) ▸");
    expect(countsText()).toBe("2 shown · 1 verified · 1 didn't clock in (hidden)");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("the absent toggle reveals the absent names (plain rows, no Delete) and collapses again; a full re-render collapses it too", () => {
    const sb = registerSandbox("supervisor");
    (sb as any).clockInToggleAbsent();
    let out = registerHtml();
    expect(out).toContain("Chidi C");
    expect(out).toContain("Hide those who didn't clock in ▾");
    expect(countsText()).toBe("2 shown · 1 verified · 1 didn't clock in (shown below)");
    // The absent section is plain rows with no actions at all.
    const absentBody = document.getElementById("ciAbsentBody")!.innerHTML;
    expect(absentBody).not.toContain("Delete");
    expect(absentBody).not.toContain("background:#f0fdf4;");
    (sb as any).clockInToggleAbsent();
    expect(registerHtml()).not.toContain("Chidi C");
    // Expand again, then a full re-render (clock-in / Undo / filter
    // change path) collapses it back to the default.
    (sb as any).clockInToggleAbsent();
    expect(registerHtml()).toContain("Chidi C");
    (sb as any).clockInRender();
    expect(registerHtml()).not.toContain("Chidi C");
    expect(registerHtml()).toContain("Show those who didn't clock in (1) ▸");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("Delete shows only on rows WITH a clock-in record (verified + legacy pending); never on a no-clock-in row — and no paper button or paper note anywhere in the register", () => {
    const sb = registerSandbox("supervisor");
    const out = registerHtml();
    const adaRow = out.split("</tr>").find((r) => r.includes("Ada A"))!;
    const bolaRow = out.split("</tr>").find((r) => r.includes("Bola B"))!;
    expect(adaRow).toContain("✕ Delete");
    expect(bolaRow).toContain("✕ Delete");
    expect(bolaRow).toContain("✓ Verify"); // legacy pending can still be verified
    expect(out).not.toContain("clockInTogglePaper");
    expect(out).not.toContain("📄");
    expect(out).not.toContain("Paper");
    expect((sb as any).clockInTogglePaper).toBeUndefined();
    (sb as any).clockInToggleAbsent();
    const chidiRow = document.getElementById("ciAbsentBody")!.innerHTML.split("</tr>").find((r) => r.includes("Chidi C"))!;
    expect(chidiRow).not.toContain("✕ Delete");
    expect(chidiRow).not.toContain("✓ Verify");
    // The paper data itself is untouched: the field stays on records
    // and the exports still carry the column.
    expect(ci.setPaperFlag((sb as any).clockIns, "ada", DAY, true)).toMatchObject({ paper: true });
    expect(moduleSrc).toContain("'Paper noted'");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("the status filter has NO pending option and the counts line has no pending count", () => {
    registerSandbox("supervisor");
    const st = document.getElementById("ciSt")!.innerHTML;
    expect(st).not.toContain('value="pending"');
    expect([...document.querySelectorAll("#ciSt option")].map((o) => (o as HTMLOptionElement).value)).toEqual(["all", "verified", "no clock-in"]);
    expect(countsText()).not.toContain("pending");
    // The legacy pending BADGE still renders for old rows (it just
    // can never be created now), and the dashboard fallback is kept.
    expect(registerHtml()).toContain(">Pending<");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("live status (item 4): clocking in moves the person to the top of the register at once, and Undo moves them back behind the toggle — no reload", async () => {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    // The register shows the report date, and a clock-in is stamped
    // with the real today — so the fixture report must be for today,
    // or the new record would land on a different date than the view.
    const today = ci.todayKey();
    const sb = makePageSandbox({
      isAdminMode: false,
      firebaseInitialized: true,
      currentUser: { uid: "u-sup-1", email: "sup@aedc" },
      database: makeDbStub(),
      reportResults: { ...PEOPLE2, dateKey: today, endDateKey: today },
      clockInStartDate: today, // checks must be ON for today, or every row reads blank
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = staffIds;
    (sb as any).eihPhones = phones;
    (sb as any).eihClockInRole = "supervisor";
    (sb as any).confirm = () => true;
    // v18.8: the absent list is the enumeration mapping (minus
    // supervisors), not the saved dashboard.
    (sb as any).usernameMappings = {
      aedc: new Map([["ada", "Ada A"], ["bola", "Bola B"], ["chidi", "Chidi C"]]),
      bss: new Map(),
      nysc: new Map(),
    };
    // v18.7: the roster comes only from the selected date's SAVED
    // dashboard (the view cache) — seed it BEFORE applyMode.
    (sb as any).clockInSeedViewDashboard(today, { ...PEOPLE2, dateKey: today, endDateKey: today });
    (sb as any).clockInApplyMode(true);
    expect(registerHtml()).toContain("Show those who didn't clock in (3) ▸");
    expect(countsText()).toBe("0 shown · 0 verified · 3 didn't clock in (hidden)");
    (document.getElementById("ciInput") as HTMLInputElement).value = "AEDC-002";
    (sb as any).clockInUpdatePreview();
    await (sb as any).clockInDoClockIn();
    // Bola is present now, at the top, verified — same document, no reload.
    expect(registerHtml()).toContain("Bola B");
    expect(registerHtml()).toContain("✓ Verified");
    expect(registerHtml()).not.toContain("Chidi C");
    expect(countsText()).toBe("1 shown · 1 verified · 2 didn't clock in (hidden)");
    await (sb as any).clockInUndoClockIn("bola", ci.todayKey());
    expect(registerHtml()).not.toContain("Bola B");
    expect(registerHtml()).toContain("Show those who didn't clock in (3) ▸");
    expect(countsText()).toBe("0 shown · 0 verified · 3 didn't clock in (hidden)");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("supervisor sign-in opens the Clock-In view and hides the Menu button (panel closed); the four allowed buttons stay", () => {
    const sb = makeSignInSandbox();
    (sb as any).applySupervisorMode({ uid: "u-sup-1", email: "sup@aedc" });
    expect((sb as any).__clockInCalls).toEqual([true]); // clockInApplyMode(true)
    const menuBtn = document.getElementById("controlsPanelToggleBtn") as HTMLButtonElement;
    expect(menuBtn.style.display).toBe("none");
    expect(document.getElementById("controlsPanel")!.classList.contains("hidden")).toBe(true);
    for (const id of ["refreshBtn", "ccToggleBtn", "clockInToggleBtn", "heroWhatsAppBtn"]) {
      expect((document.getElementById(id) as HTMLElement).style.display).not.toBe("none");
    }
  });

  it("admin sign-in does NOT open Clock-In and keeps the full menu; public (unsigned) gets the same restricted menu", () => {
    const adminSb = makeSignInSandbox();
    (adminSb as any).applyAdminMode({ uid: OWNER_UID, email: "admin@aedc" });
    expect((adminSb as any).__clockInCalls).toEqual([]);
    expect((document.getElementById("controlsPanelToggleBtn") as HTMLButtonElement).style.display).toBe("");
    const pubSb = makeSignInSandbox();
    (pubSb as any).enterPublicMode();
    expect((pubSb as any).__clockInCalls).toEqual([]);
    expect((document.getElementById("controlsPanelToggleBtn") as HTMLButtonElement).style.display).toBe("none");
    expect(document.getElementById("controlsPanel")!.classList.contains("hidden")).toBe(true);
  });

  it("session restore routes a supervisor to Clock-In too (routeSignedInUser → applySupervisorMode)", async () => {
    const auth = makeAuthFirebase({ "u-sup-1": "supervisor" }, { "ada.sup": "ada@x.com" }, { "ada@x.com": "u-sup-1" });
    const sb = makeSignInSandbox({ firebase: auth.stub });
    await (sb as any).routeSignedInUser({ uid: "u-sup-1", email: "sup@aedc" });
    expect(sb.isSupervisorMode).toBe(true);
    expect((sb as any).__clockInCalls).toEqual([true]);
    expect((document.getElementById("controlsPanelToggleBtn") as HTMLButtonElement).style.display).toBe("none");
  });

  it("signing out leaves the Clock-In view; the menu stays hidden while signed out (public) and comes back for the admin", () => {
    const auth = makeAuthFirebase({ "u-sup-1": "supervisor" }, {}, {});
    const sb = makeSignInSandbox({ firebase: auth.stub });
    (sb as any).applySupervisorMode({ uid: "u-sup-1", email: "sup@aedc" });
    expect((sb as any).__clockInCalls).toEqual([true]);
    expect((document.getElementById("controlsPanelToggleBtn") as HTMLButtonElement).style.display).toBe("none");
    (sb as any).switchAccessMode();
    expect((sb as any).__clockInCalls).toEqual([true, false]);
    // Signed out is the public view: still restricted, menu hidden.
    expect((document.getElementById("controlsPanelToggleBtn") as HTMLButtonElement).style.display).toBe("none");
    (sb as any).applyAdminMode({ uid: OWNER_UID, email: "admin@aedc" });
    expect((document.getElementById("controlsPanelToggleBtn") as HTMLButtonElement).style.display).toBe("");
  });

  it("ghost review is ADMIN-ONLY: the admin sees the section + caveat; supervisor and public see nothing of it — no section, no caveat, no ghost mention", () => {
    const adminSb = registerSandbox("admin");
    const adminOut = document.getElementById("clockInRoot")!.innerHTML;
    expect(adminOut).toContain("Possible ghost work");
    expect(adminOut).toContain("does NOT prove");
    expect(adminOut).toContain('id="ciGhostBody"');
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
    const supSb = registerSandbox("supervisor");
    const supOut = document.getElementById("clockInRoot")!.innerHTML;
    expect(supOut.toLowerCase()).not.toContain("ghost");
    expect(supOut).not.toContain("ciGhostBody");
    expect(supOut).not.toContain("does NOT prove");
    expect(supOut).not.toContain("same DT");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
    registerSandbox("unknown");
    const pubOut = document.getElementById("clockInRoot")!.innerHTML;
    expect(pubOut.toLowerCase()).not.toContain("ghost");
    expect(pubOut).not.toContain("ciGhostBody");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
    // The hero button hint no longer tells anyone the review exists;
    // the admin-only hint survives only inside the gated code path.
    expect(html).not.toContain('title="Open the in-house clock-in register and ghost-work review"');
    expect(moduleSrc).toContain("Open the in-house clock-in register and ghost-work review");
  });

  it("a supervisor can no longer review ghost-work flags — only the admin can", () => {
    const messages: string[] = [];
    const sb = registerSandbox("supervisor");
    (sb as any).showStatus = (msg: string) => messages.push(msg);
    (sb as any).clockInReviewFlag("ghost|b|2026-12-10|ada", "reviewed");
    expect(messages).toContain("Only the admin can review ghost-work flags");
    expect((sb as any).clockInReviews).toEqual({});
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });
});


/* ---------- v18.6: launch-day failure — admin sees nothing ----------
   Confirmed causes (read from public/legacy/clock-in.js + index.html):
   (1) The Clock-In view never loaded clockIns/{date} for its selected
       date — the in-memory map was filled ONLY as a side effect of
       loading a dashboard. With no report published for today, the
       admin's register read an empty map and showed 0 verified even
       though the (granted) supervisors' writes had succeeded.
   (2) The green success box appeared before the RTDB write
       confirmed, so a refused write still looked successful.
   (3) A clock-in was stamped with the device's "today", while the
       register reads the view's date — the two could disagree.
   Ruled out by Immanuel's evidence: the published 23-node rules DO
   allow clockIns writes by his UID and granted supervisor UIDs, and
   the three supervisors ARE granted — so neither "rules unpublished"
   nor "ungranted supervisor" explains the missing records. The
   missing settings/gisPoints/gisPointsIndex nodes only affect
   dailyTarget + GIS points on Save to Cloud, never clock-ins. */
describe("Clock-In — v18.6 register loads without a dashboard, stamp date, confirmed saves", () => {
  const EMPTY_PEOPLE = {
    dateKey: DAY, endDateKey: DAY, isDateRange: false,
    aedc: { results: [] }, bss: { results: [] }, nysc: { results: [] },
  };

  /** Admin sandbox with NO dashboard people at all — the launch-day
      shape: no report published for the date, so the register can
      only show what the shared register holds. */
  function adminNoDashboardBox(db: any) {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const sb = makePageSandbox({
      isAdminMode: true,
      firebaseInitialized: true,
      currentUser: { uid: OWNER_UID, email: "admin@aedc" },
      database: db,
      reportResults: EMPTY_PEOPLE,
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = staffIds;
    (sb as any).eihPhones = phones;
    (sb as any).confirm = () => true;
    (sb as any).clockInApplyMode(true);
    return { sb, db };
  }

  /** Local supervisor box (the v18.1 helper lives inside its own
      describe block, so this one is scoped to the v18.6 tests). */
  function typeIdV186(sb: Record<string, unknown>, value: string) {
    (document.getElementById("ciInput") as HTMLInputElement).value = value;
    (sb as any).clockInUpdatePreview();
  }
  function supervisorBoxV186() {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const db = makeDbStub();
    const sb = makePageSandbox({
      isAdminMode: false,
      firebaseInitialized: true,
      currentUser: { uid: "u-sup-1", email: "sup@aedc" },
      database: db,
      reportResults: {
        dateKey: DAY, endDateKey: DAY, isDateRange: false,
        aedc: { results: [
          { username: "ada", fullname: "Ada A", total: 12, status: "present", savedFeeder: "" },
          { username: "bola", fullname: "Bola B", total: 3, status: "present", savedFeeder: "" },
          { username: "chidi", fullname: "Chidi C", total: 0, status: "present", savedFeeder: "" },
        ] },
        bss: { results: [] }, nysc: { results: [] },
      },
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = staffIds;
    (sb as any).eihPhones = phones;
    (sb as any).eihClockInRole = "supervisor";
    (sb as any).setTimeout = setTimeout;
    (sb as any).clearTimeout = clearTimeout;
    (sb as any).confirm = () => true;
    (sb as any).clockInApplyMode(true);
    return { sb, db };
  }

  function bolaRecord(day: string) {
    return [{ u: "bola", d: day, sid: "AEDC-002", ph: "", t: "07:30", ts: 1, loc: "Office", m: "id", st: "verified", vb: "sup@aedc", va: 2, paper: false, ua: 2 }];
  }

  it("reads the exact record shape from Immanuel's console (array of short-field records) — no mapping fix needed", () => {
    // Ground truth: clockIns/2026-12-10 index 0 in his Firebase console.
    const consoleNode = [{
      d: "2026-12-10", loc: "Office", m: "id", paper: false, ph: "",
      sid: "602668bss", st: "verified", t: "09:54", ts: 1796892877918,
      u: "agada_ene", ua: 1796892877918, va: 1796892877918,
      vb: "friday.ocheikwu@abujaelectricity.com",
    }];
    const map = ci.recordsFromArray(consoleNode, {});
    const r = map["agada_ene::2026-12-10"];
    expect(r).toBeDefined();
    expect(r.u).toBe("agada_ene");
    expect(r.d).toBe("2026-12-10");
    expect(r.loc).toBe("Office");
    expect(r.m).toBe("id");
    expect(r.st).toBe("verified");
    expect(r.t).toBe("09:54");
    expect(r.vb).toBe("friday.ocheikwu@abujaelectricity.com");
    expect(r.sid).toBe("602668bss");
    expect(r.ph).toBe("");
    expect(r.paper).toBe(false);
    expect(r.ts).toBe(1796892877918);
    expect(r.va).toBe(1796892877918);
    expect(r.ua).toBe(1796892877918);
    // And the same records as a username-keyed map (the other shape the code can produce).
    const asMap = ci.recordsFromArray({ agada_ene: consoleNode[0] }, {});
    expect(asMap["agada_ene::2026-12-10"]).toBeDefined();
  });

  it("the register shows a supervisor's clock-in for the date with NO dashboard loaded (load on view, not on dashboard load)", async () => {
    const db = makeDbStub({ ["clockIns/" + DAY]: bolaRecord(DAY) });
    const { sb } = adminNoDashboardBox(db);
    // Before the load, the in-memory map is empty — the old bug.
    expect((sb as any).clockIns).toEqual({});
    await (sb as any).clockInLoadDates([DAY]);
    expect((sb as any).clockIns["bola::" + DAY]).toBeDefined();
    expect((sb as any).clockIns["bola::" + DAY].st).toBe("verified");
    const body = document.getElementById("ciRegisterBody")!.innerHTML;
    // No dashboard person for this date, so the row shows the username.
    expect(body).toContain("bola");
    expect(body).toContain("✓ Verified");
    expect(document.getElementById("ciRegisterCounts")!.textContent).toContain("1 shown");
    expect(document.getElementById("ciRegisterCounts")!.textContent).toContain("1 verified");
    expect(document.getElementById("ciRegisterCounts")!.textContent).toContain("0 didn't clock in");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("opening the view loads the shared register for the shown date by itself (no dashboard needed)", async () => {
    const db = makeDbStub({ ["clockIns/" + DAY]: bolaRecord(DAY) });
    const { sb } = adminNoDashboardBox(db);
    // applyMode fired the load; wait for its async chain to land.
    for (let i = 0; i < 20 && !(sb as any).clockIns["bola::" + DAY]; i++) await new Promise((r) => setTimeout(r, 10));
    expect((sb as any).clockIns["bola::" + DAY]).toBeDefined();
    expect(document.getElementById("ciRegisterBody")!.innerHTML).toContain("bola");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("the range view surfaces records across the whole range (each day loaded)", async () => {
    const db = makeDbStub({ ["clockIns/" + DAY]: bolaRecord(DAY), ["clockIns/" + DAY2]: bolaRecord(DAY2) });
    const { sb } = adminNoDashboardBox(db);
    (sb as any).clockInSetView("range");
    (sb as any).clockInSetViewDate(DAY);
    (sb as any).clockInSetViewEnd(DAY2);
    await (sb as any).clockInLoadDates([DAY, DAY2]);
    const counts = document.getElementById("ciRegisterCounts")!.textContent;
    expect(counts).toContain("2 shown");
    expect(counts).toContain("2 verified");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("a clock-in is stamped with the date the view shows, not the device's today", async () => {
    const { sb } = supervisorBoxV186();
    // Move the view to tomorrow; the device's today stays 2026-12-10.
    (sb as any).clockInSetViewDate(DAY2);
    await (sb as any).clockInLoadDates([DAY2]);
    expect((sb as any).clockInStampDate()).toBe(DAY2);
    expect(document.getElementById("clockInRoot")!.innerHTML).toContain("Clocking in for <b>" + DAY2 + "</b>");
    typeIdV186(sb, "AEDC-002");
    await (sb as any).clockInDoClockIn();
    expect((sb as any).clockIns["bola::" + DAY2]).toBeDefined();
    expect((sb as any).clockIns["bola::" + ci.todayKey()]).toBeUndefined();
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("a refused write shows an error, NOT success — and the local-only record is rolled back", async () => {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const denied = Object.assign(new Error("PERMISSION_DENIED: Permission denied"), { code: "PERMISSION_DENIED" });
    const db = makeDbStub({}, { ["clockIns/" + DAY]: denied });
    const sb = makePageSandbox({
      isAdminMode: false,
      firebaseInitialized: true,
      currentUser: { uid: "u-sup-1", email: "sup@aedc" },
      database: db,
      reportResults: {
        dateKey: DAY, endDateKey: DAY, isDateRange: false,
        aedc: { results: [{ username: "bola", fullname: "Bola B", total: 3, status: "present", savedFeeder: "" }] },
        bss: { results: [] }, nysc: { results: [] },
      },
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = staffIds;
    (sb as any).eihPhones = phones;
    (sb as any).eihClockInRole = "supervisor";
    (sb as any).confirm = () => true;
    (sb as any).clockInApplyMode(true);
    (document.getElementById("ciInput") as HTMLInputElement).value = "AEDC-002";
    (sb as any).clockInUpdatePreview();
    await (sb as any).clockInDoClockIn();
    const result = document.getElementById("ciResult")!.innerHTML;
    expect(result).toContain("Could not save this clock-in");
    expect(result).not.toContain("clocked in at");
    expect(result).not.toContain("Undo this clock-in");
    expect((sb as any).clockIns).toEqual({});
    expect(db.store["clockIns/" + DAY]).toBeUndefined();
    expect(document.getElementById("clockInRoot")!.innerHTML).toContain("Supervisor access not set up yet");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("Undo rolls the record back when the shared register refuses the undo", async () => {
    const denied = Object.assign(new Error("PERMISSION_DENIED: Permission denied"), { code: "PERMISSION_DENIED" });
    const db = makeDbStub({}, { ["clockIns/" + DAY]: denied });
    const { sb } = supervisorBoxV186();
    // Re-point this sandbox at the denying database.
    (sb as any).database = db;
    const today = ci.todayKey();
    typeIdV186(sb, "AEDC-002");
    // The first clock-in is refused too, so seed the record directly.
    ci.clockIn((sb as any).clockIns, "bola", { dateKey: today, via: "id", input: "AEDC-002", verified: true, verifiedBy: "sup@aedc", now: today + "T07:30:00" });
    await (sb as any).clockInUndoClockIn("bola", today);
    expect((sb as any).clockIns["bola::" + today]).toBeDefined();
    expect(document.getElementById("ciResult")!.innerHTML).toContain("Could not undo");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });

  it("the start-date gate cannot hide today's records, and records before it render as No clock-in", () => {
    const map: Record<string, any> = {};
    ci.clockIn(map, "bola", { dateKey: DAY, via: "id", input: "AEDC-002", verified: true, verifiedBy: "sup@aedc", now: DAY + "T07:30:00" });
    ci.clockIn(map, "ada", { dateKey: "2026-10-12", via: "id", input: "AEDC-001", verified: true, verifiedBy: "sup@aedc", now: "2026-10-12T07:30:00" });
    expect(ci.rowStateForDate(map, "bola", DAY, START)).toBe("verified");
    expect(ci.rowStateForDate(map, "ada", "2026-10-12", START)).toBe("off");
    const rows = ci.buildExportRows({
      people: [{ username: "ada", fullname: "Ada A", total: 0, status: "present" }],
      dateKeys: ["2026-10-12"], clockIns: map, startDate: START,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("");
    expect(rows[0].time).toBe("07:30");
  });

  it("the admin diagnostic lists every date with records and jumps to one (supervisors see nothing of it)", async () => {
    const db = makeDbStub({
      clockIns: { "2026-12-10": bolaRecord(DAY), "2026-10-12": bolaRecord("2026-10-12") },
      ["clockIns/" + DAY]: bolaRecord(DAY),
      "clockIns/2026-10-12": bolaRecord("2026-10-12"),
    });
    const { sb } = adminNoDashboardBox(db);
    expect(document.getElementById("clockInRoot")!.innerHTML).toContain("Records on other dates");
    await (sb as any).clockInScanAllDates();
    const scan = document.getElementById("ciDateScanBody")!.innerHTML;
    const scanText = document.getElementById("ciDateScanBody")!.textContent || "";
    expect(scan).toContain("2026-12-10");
    expect(scanText).toContain("1 record");
    expect(scan).toContain("2026-10-12");
    expect(scan).toContain("before the start date");
    (sb as any).clockInJumpToDate("2026-10-12");
    await (sb as any).clockInLoadDates(["2026-10-12"]);
    expect((document.getElementById("ciDate") as HTMLInputElement).value).toBe("2026-10-12");
    expect((sb as any).clockIns["bola::2026-10-12"]).toBeDefined();
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
    // A supervisor never sees the diagnostic section at all.
    const { sb: supSb } = supervisorBoxV186();
    expect(document.getElementById("clockInRoot")!.innerHTML).not.toContain("Records on other dates");
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  });
});

describe("Clock-In — v18.8 register roster is the enumeration mapping (never a dashboard); ghost (b) still uses each date's saved dashboard", () => {
  const DAY9 = "2026-12-09";
  const dash9 = {
    dateKey: DAY9, endDateKey: DAY9, isDateRange: false,
    aedc: { results: [
      { username: "ada", fullname: "Ada A", total: 12, status: "present", savedFeeder: "" },
      { username: "bola", fullname: "Bola B", total: 3, status: "present", savedFeeder: "" },
      { username: "chidi", fullname: "Chidi C", total: 0, status: "present", savedFeeder: "" },
    ] },
    bss: { results: [] }, nysc: { results: [] },
  };
  const dash10 = {
    dateKey: DAY, endDateKey: DAY, isDateRange: false,
    aedc: { results: [
      { username: "ada", fullname: "Ada A", total: 5, status: "present", savedFeeder: "" },
      { username: "dave", fullname: "Dave D", total: 4, status: "present", savedFeeder: "" },
    ] },
    bss: { results: [] }, nysc: { results: [] },
  };
  const adaVerified10 = [{ u: "ada", d: DAY, sid: "AEDC-001", ph: "", t: "07:30", ts: 1, loc: "Office", m: "id", st: "verified", vb: "sup@aedc", va: 2, paper: false, ua: 2 }];

  it("dashboardPeopleForDates: each date contributes only its own roster, tagged by date; missing dates contribute nobody", () => {
    expect(ci.dashboardPeopleForDates({ [DAY9]: dash9, [DAY]: dash10 }, [DAY])).toEqual([
      { username: "ada", fullname: "Ada A", total: 5, status: "present", usualFeeder: "", group: "aedc", dateKey: DAY },
      { username: "dave", fullname: "Dave D", total: 4, status: "present", usualFeeder: "", group: "aedc", dateKey: DAY },
    ]);
    const both = ci.dashboardPeopleForDates({ [DAY9]: dash9, [DAY]: dash10 }, [DAY9, DAY]);
    expect(both).toHaveLength(5);
    expect(both.filter((p: any) => p.dateKey === DAY9).map((p: any) => p.username)).toEqual(["ada", "bola", "chidi"]);
    expect(both.filter((p: any) => p.dateKey === DAY).map((p: any) => p.username)).toEqual(["ada", "dave"]);
    expect(ci.dashboardPeopleForDates({ [DAY9]: dash9 }, [DAY])).toEqual([]);
    expect(ci.dashboardPeopleForDates({}, [DAY])).toEqual([]);
    expect(ci.dashboardPeopleForDates({ [DAY9]: dash9, [DAY]: dash10 }, [])).toEqual([]);
  });

  it("buildExportRows: a person tagged with a date only gets rows for that date (untagged people keep the old all-dates behaviour)", () => {
    const tagged = [
      { username: "bola", fullname: "Bola B", total: 3, status: "present", dateKey: DAY9 },
      { username: "dave", fullname: "Dave D", total: 4, status: "present", dateKey: DAY },
    ];
    const rows = ci.buildExportRows({ people: tagged, dateKeys: [DAY9, DAY], clockIns: {}, startDate: START, filters: {} });
    expect(rows.map((r: any) => r.username + "@" + r.date)).toEqual(["bola@" + DAY9, "dave@" + DAY]);
    const untagged = [{ username: "ada", fullname: "Ada A", total: 12, status: "present" }];
    expect(ci.buildExportRows({ people: untagged, dateKeys: [DAY9, DAY], clockIns: {}, startDate: START, filters: {} }).map((r: any) => r.date)).toEqual([DAY9, DAY]);
  });

  it("ghost (b) flags are per-date: a Dec 9 capture is not a Dec 10 no-clock-in", () => {
    const tagged = [
      { username: "chidi", fullname: "Chidi C", total: 3, status: "present", usualFeeder: "", dateKey: DAY9 },
      { username: "dave", fullname: "Dave D", total: 4, status: "present", usualFeeder: "", dateKey: DAY },
    ];
    const state = () => "none";
    const dec10 = ci.analyzeGhostWork({ custRows: null, people: tagged, clockInState: state, dateKeys: [DAY] });
    expect(dec10.counts.b).toBe(1);
    expect(dec10.flags.filter((f: any) => f.kind === "b").map((f: any) => f.users[0].username)).toEqual(["dave"]);
    expect(dec10.flags.find((f: any) => f.kind === "b").dateLabel).toBe(DAY);
    const dec9 = ci.analyzeGhostWork({ custRows: null, people: tagged, clockInState: state, dateKeys: [DAY9] });
    expect(dec9.counts.b).toBe(1);
    expect(dec9.flags.filter((f: any) => f.kind === "b").map((f: any) => f.users[0].username)).toEqual(["chidi"]);
    // Untagged people keep the old behaviour (flagged on the viewed date).
    const untagged = [{ username: "chidi", fullname: "Chidi C", total: 3, status: "present", usualFeeder: "" }];
    expect(ci.analyzeGhostWork({ custRows: null, people: untagged, clockInState: state, dateKeys: [DAY] }).counts.b).toBe(1);
  });

  /** Admin box whose MAIN dashboard is showing Dec 9 (the trap:
      the last-loaded dashboard). The Clock-In view is then put on
      Dec 10. `withDash10` seeds a saved Dec 10 dashboard.
      v18.8: the register roster is the ENUMERATION MAPPING
      (seeded below), never the last-loaded report and never a
      saved dashboard — the saved dashboard only feeds the ghost
      (b) check. Friday Ocheikwu is in the mapping but is a
      supervisor (seeded in both supervisor sources), so he is
      excluded from the roster. */
  const MAPPING = {
    aedc: new Map<string, string>([
      ["ada", "Ada A"],
      ["bola", "Bola B"],
      ["chidi", "Chidi C"],
      ["dave", "Dave D"],
      ["friday.ocheikwu", "Friday Ocheikwu"],
    ]),
    bss: new Map<string, string>(),
    nysc: new Map<string, string>(),
  };
  function trapBox(withDash10: boolean) {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const store: Record<string, any> = {
      ["dashboards/" + DAY9]: dash9,
      ["clockIns/" + DAY]: adaVerified10,
    };
    if (withDash10) store["dashboards/" + DAY] = dash10;
    const db = makeDbStub(store);
    const sb = makePageSandbox({
      isAdminMode: true,
      firebaseInitialized: true,
      currentUser: { uid: OWNER_UID, email: "admin@aedc" },
      database: db,
      reportResults: dash9,
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = { ...staffIds, dave: "AEDC-004" };
    (sb as any).eihPhones = phones;
    (sb as any).usernameMappings = MAPPING;
    (sb as any).clockInSeedSupervisors(
      [{ uid: "SUP1", email: "friday.ocheikwu@abujaelectricity.com", name: "Friday Ocheikwu" }],
      ["Friday Ocheikwu"],
    );
    (sb as any).confirm = () => true;
    (sb as any).clockInApplyMode(true);
    return { sb, db };
  }
  async function waitFor(fn: () => boolean) {
    for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 10));
  }
  const countsText = () => document.getElementById("ciRegisterCounts")!.textContent || "";
  const registerHtml = () => document.getElementById("ciRegisterBody")!.innerHTML;
  const ghostHtml = () => document.getElementById("ciGhostBody")!.innerHTML;
  async function openDec10(sb: any) {
    (sb as any).clockInSetViewDate(DAY);
    await (sb as any).clockInLoadDates([DAY]);
    await (sb as any).clockInLoadViewDashboards([DAY]);
  }
  function cleanLocal() {
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  }

  it("register on Dec 10: the roster is the mapping (never the last-loaded report, never a saved dashboard) — verified clock-ins show, the rest are absent, supervisors excluded", async () => {
    const { sb } = trapBox(false);
    await openDec10(sb);
    await waitFor(() => countsText().includes("3 didn't clock in"));
    expect(countsText()).toBe("1 shown · 1 verified · 3 didn't clock in (hidden)");
    expect(registerHtml()).not.toContain("No report for");
    expect(registerHtml()).not.toContain("No saved dashboard");
    expect(registerHtml()).toContain("Ada A");
    expect(registerHtml()).toContain("✓ Verified");
    // The absent list is the mapping minus the verified: Bola,
    // Chidi and Dave — with or without a saved Dec 10 dashboard.
    // Dec 9-only figures never leak, and the supervisor is out.
    (sb as any).clockInToggleAbsent();
    expect(registerHtml()).toContain("Hide those who didn't clock in ▾");
    expect(registerHtml()).toContain("Bola B");
    expect(registerHtml()).toContain("Chidi C");
    expect(registerHtml()).toContain("Dave D");
    expect(registerHtml()).not.toContain("Friday Ocheikwu");
    // Ghost: no (b) flags without a saved Dec 10 dashboard, and
    // the empty state says why.
    // (Poll for the dashboard clause itself — "Nothing flagged"
    // shows before the load settles too.)
    await waitFor(() => ghostHtml().includes("no saved dashboard for 2026-12-10 yet"));
    expect(ghostHtml()).toContain("Nothing flagged for this date / range");
    expect(ghostHtml()).toContain("no saved dashboard for 2026-12-10 yet");
    expect(ghostHtml()).not.toContain("Captures, no clock-in");
    cleanLocal();
  });

  it("register on Dec 10 WITH a saved Dec 10 dashboard: the absent list is STILL the mapping — the saved dashboard only feeds the ghost (b) flags", async () => {
    const { sb } = trapBox(true);
    await openDec10(sb);
    await waitFor(() => countsText().includes("3 didn't clock in"));
    expect(countsText()).toBe("1 shown · 1 verified · 3 didn't clock in (hidden)");
    expect(registerHtml()).not.toContain("No report for");
    // The mapping roster, not the saved dashboard's two people:
    // Bola and Chidi are absent too, Dave is not the only one.
    expect(registerHtml()).toContain("Show those who didn't clock in (3) ▸");
    (sb as any).clockInToggleAbsent();
    expect(registerHtml()).toContain("Dave D");
    expect(registerHtml()).toContain("Bola B");
    expect(registerHtml()).toContain("Chidi C");
    expect(registerHtml()).not.toContain("Friday Ocheikwu");
    // Ghost: one (b) flag — Dave, 4 captures, no clock-in on Dec 10.
    await waitFor(() => ghostHtml().includes("(b) Captures, no clock-in"));
    expect(ghostHtml()).toContain("Dave D");
    expect(ghostHtml()).not.toContain("Bola B");
    expect(ghostHtml()).not.toContain("Chidi C");
    cleanLocal();
  });

  it("switching the selected date reloads the right clock-ins (Dec 10 → Dec 9); the mapping roster is the same every day", async () => {
    const { sb } = trapBox(true);
    await openDec10(sb);
    await waitFor(() => countsText().includes("3 didn't clock in"));
    expect(countsText()).toBe("1 shown · 1 verified · 3 didn't clock in (hidden)");
    (sb as any).clockInSetViewDate(DAY9);
    await (sb as any).clockInLoadDates([DAY9]);
    await (sb as any).clockInLoadViewDashboards([DAY9]);
    await waitFor(() => countsText().includes("4 didn't clock in"));
    expect(countsText()).toBe("0 shown · 0 verified · 4 didn't clock in (hidden)");
    expect(registerHtml()).not.toContain("No report for");
    (sb as any).clockInToggleAbsent();
    expect(registerHtml()).toContain("Ada A");
    expect(registerHtml()).toContain("Bola B");
    expect(registerHtml()).toContain("Chidi C");
    expect(registerHtml()).toContain("Dave D");
    expect(registerHtml()).not.toContain("Friday Ocheikwu");
    cleanLocal();
  });

  it("range view: the mapping roster repeats per date, each with its own clock-in state", async () => {
    const { sb } = trapBox(true);
    (sb as any).clockInSetView("range");
    (sb as any).clockInSetViewDate(DAY9);
    (sb as any).clockInSetViewEnd(DAY);
    await (sb as any).clockInLoadDates([DAY9, DAY]);
    await (sb as any).clockInLoadViewDashboards([DAY9, DAY]);
    await waitFor(() => countsText().includes("7 didn't clock in"));
    expect(countsText()).toBe("1 shown · 1 verified · 7 didn't clock in (hidden)");
    (sb as any).clockInToggleAbsent();
    const html = registerHtml();
    const count = (s: string) => html.split(s).length - 1;
    expect(count("Bola B")).toBe(2); // Dec 9 + Dec 10
    expect(count("Dave D")).toBe(2);
    expect(count("Ada A")).toBe(2); // Dec 9 absent row + Dec 10 verified row
    expect(count("Chidi C")).toBe(2);
    expect(count("Friday Ocheikwu")).toBe(0);
    expect(html).toContain("2026-12-09");
    expect(html).toContain("2026-12-10");
    cleanLocal();
  });
});

/* ---------- v18.8: roster is the enumeration mapping; dashboard Absent without clock-in ---------- */
describe("Clock-In — v18.8 mapping roster + dashboard Absent rule", () => {
  const DAY9 = "2026-12-09";
  const ada10 = [{ u: "ada", d: DAY, sid: "AEDC-001", ph: "", t: "07:30", ts: 1, loc: "Office", m: "id", st: "verified", vb: "sup@aedc", va: 2, paper: false, ua: 2 }];
  /* ----- Pure supervisor / roster helpers ----- */
  it("squashKey / supervisorKeysFromSources / isSupervisorPerson: a supervisor is recognised by email local-part, full name, or enumerator-record name", () => {
    expect(ci.squashKey("Friday Ocheikwu")).toBe("fridayocheikwu");
    expect(ci.squashKey("friday.ocheikwu")).toBe("fridayocheikwu");
    expect(ci.squashKey("")).toBe("");
    const keys = ci.supervisorKeysFromSources(
      [{ uid: "U1", email: "friday.ocheikwu@abujaelectricity.com", name: "Friday Ocheikwu" }],
      ["Akachi Bialonwu"],
    );
    expect(ci.isSupervisorPerson("friday.ocheikwu", "Friday Ocheikwu", keys)).toBe(true);
    expect(ci.isSupervisorPerson("someone.else", "Friday Ocheikwu", keys)).toBe(true);
    expect(ci.isSupervisorPerson("akachi.bialonwu", "Akachi Bialonwu", keys)).toBe(true);
    expect(ci.isSupervisorPerson("ada", "Ada A", keys)).toBe(false);
    expect(ci.isSupervisorPerson("ada", "Ada A", {})).toBe(false);
  });

  it("mappingRoster: all mapping staff except supervisors, with their group; an empty mapping contributes nobody", () => {
    const mapping = {
      aedc: new Map([["ada", "Ada A"], ["friday.ocheikwu", "Friday Ocheikwu"]]),
      bss: new Map([["bola", "Bola B"]]),
      nysc: new Map(),
    };
    const keys = ci.supervisorKeysFromSources(
      [{ uid: "U1", email: "friday.ocheikwu@abujaelectricity.com", name: "Friday Ocheikwu" }], [],
    );
    expect(ci.mappingRoster(mapping, keys)).toEqual([
      { username: "ada", fullname: "Ada A", group: "aedc" },
      { username: "bola", fullname: "Bola B", group: "bss" },
    ]);
    expect(ci.mappingRoster(mapping, {})).toHaveLength(3);
    expect(ci.mappingRoster(null, keys)).toEqual([]);
  });

  it("dateKeysForDashboard: a generated range report (dateKey + endDateKey) covers every day in the range", () => {
    expect(ci.dateKeysForDashboard({ dateKey: DAY9, endDateKey: DAY, isDateRange: true })).toEqual([DAY9, DAY]);
    expect(ci.dateKeysForDashboard({ dateKey: DAY9 + "_to_" + DAY, isDateRange: true })).toEqual([DAY9, DAY]);
    expect(ci.dateKeysForDashboard({ dateKey: DAY, isDateRange: false })).toEqual([DAY]);
  });

  /* ----- Register: mapping roster ----- */
  const MAP2 = {
    aedc: new Map<string, string>([["ada", "Ada A"], ["bola", "Bola B"], ["chidi", "Chidi C"], ["dave", "Dave D"]]),
    bss: new Map<string, string>(),
    nysc: new Map<string, string>(),
  };
  async function waitFor(fn: () => boolean) {
    for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 10));
  }
  const countsText = () => document.getElementById("ciRegisterCounts")!.textContent || "";
  const registerHtml = () => document.getElementById("ciRegisterBody")!.innerHTML;
  async function openDec10(sb: any) {
    (sb as any).clockInSetViewDate(DAY);
    await (sb as any).clockInLoadDates([DAY]);
    await (sb as any).clockInLoadViewDashboards([DAY]);
  }
  function cleanLocal() {
    localStorage.removeItem("eih.clockInStartDate");
    localStorage.removeItem("eih_view");
  }
  function mapBox(records: any[]) {
    clearClockInLocal();
    document.body.innerHTML = '<div id="dashboardCapture"><div class="gis-hero"></div><div id="clockInRoot"></div></div>';
    const store: Record<string, any> = { ["clockIns/" + DAY]: records };
    const db = makeDbStub(store);
    const sb = makePageSandbox({
      isAdminMode: true,
      firebaseInitialized: true,
      currentUser: { uid: OWNER_UID, email: "admin@aedc" },
      database: db,
      reportResults: { dateKey: DAY, endDateKey: DAY, isDateRange: false },
    });
    (sb as any).window = sb;
    (sb as any).eihStaffIds = { ...staffIds, dave: "AEDC-004" };
    (sb as any).eihPhones = phones;
    (sb as any).usernameMappings = MAP2;
    (sb as any).confirm = () => true;
    (sb as any).clockInApplyMode(true);
    return { sb, db };
  }

  it("a person clocked in but NOT in the mapping still shows as verified (by username)", async () => {
    const zara = { u: "zara", d: DAY, sid: "", ph: "", t: "08:00", ts: 3, loc: "Office", m: "id", st: "verified", vb: "sup@aedc", va: 4, paper: false, ua: 4 };
    const { sb } = mapBox([ada10[0], zara]);
    await openDec10(sb);
    await waitFor(() => countsText().includes("2 verified"));
    expect(countsText()).toBe("2 shown · 2 verified · 3 didn't clock in (hidden)");
    expect(registerHtml()).toContain("zara");
    expect(registerHtml()).toContain("✓ Verified");
    cleanLocal();
  });

  it("clocking in a person moves them from the absent list to verified, and the toggle count drops — no reload", async () => {
    const { sb } = mapBox(ada10);
    await openDec10(sb);
    await waitFor(() => countsText().includes("3 didn't clock in"));
    expect(countsText()).toBe("1 shown · 1 verified · 3 didn't clock in (hidden)");
    (document.getElementById("ciInput") as HTMLInputElement).value = "AEDC-004";
    (sb as any).clockInUpdatePreview();
    expect(document.getElementById("ciPreview")!.innerHTML).toContain("Dave D");
    await (sb as any).clockInDoClockIn();
    await waitFor(() => countsText().includes("2 verified"));
    expect(countsText()).toBe("2 shown · 2 verified · 2 didn't clock in (hidden)");
    expect(registerHtml()).toContain("Show those who didn't clock in (2) ▸");
    expect(registerHtml()).toContain("Dave D");
    expect(registerHtml()).toContain("✓ Verified");
    cleanLocal();
  });

  /* ----- Dashboard Absent rule ----- */
  const RULE_FNS = ["toLocalDateKey", "parseDate", "enumerateDateKeys", "clockInReportKey", "clockInApplyAbsentRule", "clockInMarkManualStatus", "clockInSetRowPresent"];
  function ruleRow(username: string, fullname: string, total: number, status: string) {
    return { username, fullname, dss: 0, ht: 0, cust: total, custBase: total, notConnByDate: {}, notConn: 0, notConnApproved: 0, notConnTotal: 0, lt: 0, issues: 0, total, status, excuseRemark: "", excuseApproval: "pending", zeroRemark: "", savedFeeder: "" };
  }
  function ruleBox(opts: { range?: boolean; startDate?: string | null; markLoaded?: boolean; remarks?: Record<string, any>; clockIns?: Record<string, any> } = {}) {
    const report: any = {
      dateKey: opts.range ? DAY9 : DAY,
      endDateKey: opts.range ? DAY : DAY,
      isDateRange: !!opts.range,
      aedc: { results: [
        ruleRow("ada", "Ada A", 12, "present"),
        ruleRow("bola", "Bola B", 3, "present"),
        ruleRow("chidi", "Chidi C", 0, "present"),
        ruleRow("dave", "Dave D", 4, "present"),
        ruleRow("efe", "Efe E", 6, "sick"),
        ruleRow("femi", "Femi F", 2, "excused"),
      ] },
      bss: { results: [] },
      nysc: { results: [] },
    };
    const sb = makePageSandbox({
      reportResults: report,
      clockIns: opts.clockIns || {},
      clockInStartDate: opts.startDate === undefined ? START : opts.startDate,
      remarksData: opts.remarks || {},
    });
    loadPageFns(sb, RULE_FNS);
    if (opts.markLoaded !== false) (sb as any).clockInMarkDatesLoaded(opts.range ? [DAY9, DAY] : [DAY]);
    return { sb, report };
  }
  function verifiedMap(...usernames: string[]) {
    const map: Record<string, any> = {};
    usernames.forEach((u, i) => {
      ci.clockIn(map, u, { dateKey: DAY, verified: true, verifiedBy: "sup@aedc", now: `2026-12-10T07:3${i}:00` });
    });
    return map;
  }

  it("dashboard rule: submissions + no clock-in → Absent (auto marker set); verified stays Present; zero-total and sick/excused untouched", () => {
    const { sb, report } = ruleBox({ clockIns: verifiedMap("ada", "chidi") });
    const changed = (sb as any).clockInApplyAbsentRule();
    expect(changed).toBe(2);
    const rows = report.aedc.results as any[];
    const st = (u: string) => rows.find((r) => r.username === u).status;
    expect(st("ada")).toBe("present");
    expect(st("bola")).toBe("absent");
    expect(st("chidi")).toBe("present"); // total 0 — the admin marks those absent himself
    expect(st("dave")).toBe("absent");
    expect(st("efe")).toBe("sick");
    expect(st("femi")).toBe("excused");
    expect((sb as any).remarksData.bola.clockInAutoAbsent).toBe(DAY + "|" + DAY);
    expect((sb as any).remarksData.dave.clockInAutoAbsent).toBe(DAY + "|" + DAY);
    expect((sb as any).remarksData.ada?.clockInAutoAbsent).toBeUndefined();
  });

  it("dashboard rule does nothing before the date's clock-ins are read, and nothing when the integration is off", () => {
    const a = ruleBox({ clockIns: verifiedMap("ada"), markLoaded: false });
    expect((a.sb as any).clockInApplyAbsentRule()).toBe(0);
    expect((a.report.aedc.results as any[]).find((r) => r.username === "bola").status).toBe("present");
    const b = ruleBox({ clockIns: verifiedMap("ada"), startDate: null });
    expect((b.sb as any).clockInApplyAbsentRule()).toBe(0);
    expect((b.report.aedc.results as any[]).find((r) => r.username === "bola").status).toBe("present");
  });

  it("a manual Present (dropdown) is never flipped back by the rule; clockInMarkManualStatus sets and clears the markers", () => {
    const { sb, report } = ruleBox({ clockIns: verifiedMap("ada"), remarks: { bola: { clockInManualPresent: DAY + "|" + DAY } } });
    expect((sb as any).clockInApplyAbsentRule()).toBe(1); // only Dave flips
    const rows = report.aedc.results as any[];
    expect(rows.find((r) => r.username === "bola").status).toBe("present");
    expect(rows.find((r) => r.username === "dave").status).toBe("absent");
    (sb as any).clockInMarkManualStatus("dave", "present");
    expect((sb as any).remarksData.dave.clockInManualPresent).toBe(DAY + "|" + DAY);
    expect((sb as any).remarksData.dave.clockInAutoAbsent).toBeUndefined();
    (sb as any).clockInMarkManualStatus("dave", "absent");
    expect((sb as any).remarksData.dave.clockInManualPresent).toBeUndefined();
    expect((sb as any).remarksData.dave.clockInAutoAbsent).toBeUndefined();
  });

  it("a rule-set Absent flips back to Present when a clock-in appears; a manual Absent never flips", () => {
    const map = verifiedMap("ada");
    const { sb, report } = ruleBox({ clockIns: map });
    (sb as any).clockInApplyAbsentRule();
    const rows = report.aedc.results as any[];
    expect(rows.find((r) => r.username === "bola").status).toBe("absent");
    // Dave is Absent by the admin's own hand (no auto marker).
    rows.find((r) => r.username === "dave").status = "absent";
    delete (sb as any).remarksData.dave.clockInAutoAbsent;
    ci.clockIn(map, "bola", { dateKey: DAY, verified: true, verifiedBy: "sup@aedc", now: "2026-12-10T09:00:00" });
    ci.clockIn(map, "dave", { dateKey: DAY, verified: true, verifiedBy: "sup@aedc", now: "2026-12-10T09:05:00" });
    expect((sb as any).clockInApplyAbsentRule()).toBe(1); // only Bola flips back
    expect(rows.find((r) => r.username === "bola").status).toBe("present");
    expect(rows.find((r) => r.username === "dave").status).toBe("absent");
    expect((sb as any).remarksData.bola.clockInAutoAbsent).toBeUndefined();
  });

  it("clockInSetRowPresent: the button path sets Present, clears the auto marker, and records the manual marker", () => {
    const { sb, report } = ruleBox({ clockIns: verifiedMap("ada") });
    (sb as any).clockInApplyAbsentRule();
    const rows = report.aedc.results as any[];
    expect(rows.find((r) => r.username === "bola").status).toBe("absent");
    expect((sb as any).clockInSetRowPresent("bola")).toBe(true);
    expect(rows.find((r) => r.username === "bola").status).toBe("present");
    expect((sb as any).remarksData.bola.clockInAutoAbsent).toBeUndefined();
    expect((sb as any).remarksData.bola.clockInManualPresent).toBe(DAY + "|" + DAY);
    expect((sb as any).clockInSetRowPresent("nobody")).toBe(false);
  });

  it("range report: the rule checks every day in the range (verified on any day counts as clocked in)", () => {
    const { sb, report } = ruleBox({ range: true, clockIns: verifiedMap("ada") });
    const changed = (sb as any).clockInApplyAbsentRule();
    expect(changed).toBe(2); // Bola and Dave; Ada is verified on Dec 10, inside the range
    const rows = report.aedc.results as any[];
    expect(rows.find((r) => r.username === "ada").status).toBe("present");
    expect(rows.find((r) => r.username === "bola").status).toBe("absent");
    expect(rows.find((r) => r.username === "dave").status).toBe("absent");
  });

  /* ----- "Mark clocked in" button ----- */
  const STATUS_FNS = ["perfExpectedDays", "perfColor", "perfPct", "perfRowTarget", "perfOutcomeLabel", "perfAutoRemark", "buildRemarkCell", "buildRemarkCellEditable", "buildStatusCellWithOverride"];
  function statusBox(map: Record<string, any>, isAdmin: boolean) {
    const sb = makePageSandbox({ isAdminMode: isAdmin, clockIns: map });
    loadPageFns(sb, STATUS_FNS);
    return sb;
  }

  it("the 'Mark clocked in' button appears on an auto-Absent row (work, no clock-in), admin-only, single date only — and the attendance select is kept", () => {
    const sb = statusBox({}, true);
    seedClockIns(sb);
    const dave = (sb as any).buildStatusCellWithOverride(classicRow({ username: "dave", fullname: "Dave D", total: 4, status: "absent" }), "aedc", 0, "<orig>", false);
    expect(dave).toContain("No clockin detected");
    expect(dave).toContain("Mark clocked in");
    expect(dave).toContain("clockInVerifyFromTable('dave')");
    expect(dave).toContain("<orig>"); // the attendance select is kept under the badge
    const range = (sb as any).buildStatusCellWithOverride(classicRow({ username: "dave", fullname: "Dave D", total: 4, status: "absent" }), "aedc", 0, "<orig>", true);
    expect(range).toContain("No clockin detected");
    expect(range).not.toContain("clockInVerifyFromTable");
    const pub = statusBox({}, false);
    seedClockIns(pub);
    const pubCell = (pub as any).buildStatusCellWithOverride(classicRow({ username: "dave", fullname: "Dave D", total: 4, status: "absent" }), "aedc", 0, "<orig>", false);
    expect(pubCell).toContain("No clockin detected");
    expect(pubCell).not.toContain("clockInVerifyFromTable");
    // A manually Absent row with no work, and a Sick row, get no badge and no button.
    const zeroAbsent = (sb as any).buildStatusCellWithOverride(classicRow({ username: "dave", fullname: "Dave D", total: 0, status: "absent" }), "aedc", 0, "<orig>", false);
    expect(zeroAbsent).toContain("<orig>");
    expect(zeroAbsent).not.toContain("No clockin detected");
    expect(zeroAbsent).not.toContain("clockInVerifyFromTable");
    const sick = (sb as any).buildStatusCellWithOverride(classicRow({ username: "dave", fullname: "Dave D", total: 4, status: "sick" }), "aedc", 0, "<orig>", false);
    expect(sick).toContain("<orig>");
    expect(sick).not.toContain("No clockin detected");
    expect(sick).not.toContain("clockInVerifyFromTable");
  });

  it("the Remark cell also explains an auto-Absent row", () => {
    const sb = statusBox({}, true);
    seedClockIns(sb);
    const remark = (sb as any).buildRemarkCellEditable(classicRow({ username: "dave", fullname: "Dave D", total: 4, status: "absent" }), "aedc", 0, "#bfdbfe");
    expect(remark).toContain("No clockin detected");
  });
});
