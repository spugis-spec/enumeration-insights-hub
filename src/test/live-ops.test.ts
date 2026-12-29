import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const htmlPath = join(__dirname, "../../public/legacy/index.html");
const html = readFileSync(htmlPath, "utf8");
const modulePath = join(__dirname, "../../public/legacy/live-ops.js");
const moduleSrc = readFileSync(modulePath, "utf8");
const rules = JSON.parse(
  readFileSync(join(__dirname, "../../firebase/database.rules.json"), "utf8"),
);

/** Load public/legacy/live-ops.js the way the page does (window.EihLiveOps). */
function loadModule(): any {
  const sandbox: any = { console, module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(moduleSrc, sandbox);
  return sandbox.module.exports;
}
const lo = loadModule();

/* Fixture report: target 30/day.
   AEDC Ada 45 (met), Bola 20 (below), Chidi absent 0,
        Damilola 5 on special duty (custom status)
   BSS  Efe 60 (met), Funmi 10 (below), Grace sick 0, Hassan 30 (met)
   NYSC Ibrahim 40 (met), Joy 15 (below)                        */
function fixtureReport(): any {
  const row = (username: string, fullname: string, o: any = {}) => ({
    username, fullname,
    dss: 0, ht: 0, cust: 0, custDirect: 0, custIndirect: 0,
    notConn: 0, notConnApproved: 0, notConnTotal: 0,
    lt: 0, issues: 0, total: 0, status: "present",
    excuseRemark: "", excuseApproval: "pending", zeroRemark: "",
    savedFeeder: "", ...o,
  });
  return {
    dateKey: "2026-12-17", endDateKey: "2026-12-17",
    formattedDate: "Thursday 17th December 2026", dateRange: "(2026-12-17)",
    aedc: { results: [
      row("ada", "Ada A", { dss: 2, ht: 3, cust: 30, custDirect: 18, custIndirect: 10,
        notConn: 3, notConnApproved: 2, notConnTotal: 5, lt: 8, issues: 2, total: 45,
        savedFeeder: "132KV APO TS_33KV FDR H5_R6_2B" }),
      row("bola", "Bola B", { cust: 12, custDirect: 12, custIndirect: 0, lt: 8, total: 20,
        savedFeeder: "132KV APO TS_33KV FDR H5_R6_2B" }),
      row("chidi", "Chidi C", { status: "absent" }),
      row("damilola", "Damilola D", { cust: 5, total: 5 }),
    ], totals: {} },
    bss: { results: [
      row("efe", "Efe E", { dss: 4, ht: 6, cust: 40, custDirect: 25, custIndirect: 15, lt: 9, issues: 1, total: 60,
        savedFeeder: "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL" }),
      row("funmi", "Funmi F", { cust: 6, lt: 4, total: 10, savedFeeder: "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL" }),
      row("grace", "Grace G", { status: "sick" }),
      row("hassan", "Hassan H", { cust: 20, custDirect: 20, lt: 10, total: 30,
        savedFeeder: "132KV CENTRAL AREA TS_33KV FDR 5_PL_PL" }),
    ], totals: {} },
    nysc: { results: [
      row("ibrahim", "Ibrahim I", { cust: 30, lt: 10, total: 40, savedFeeder: "FDR NYSC 1" }),
      row("joy", "Joy J", { cust: 10, lt: 5, total: 15, savedFeeder: "FDR NYSC 1" }),
    ], totals: {} },
  };
}
const feederOf = (r: any) => ({
  assigned: r.savedFeeder || "",
  worked: r.total > 0 && r.status === "present" ? (r.savedFeeder || "") : "",
});
const ovOf = (u: string) => (u === "damilola" ? { customStatus: "On RPU task" } : {});
const staffIdOf = (u: string) => (u === "ada" ? "602668bss" : "");

describe("Live Operations Room — NYSC activation (pure helpers)", () => {
  it("NYSC is excluded from active rows by default and kept as historical", () => {
    const { active, nysc } = lo.collectRows(fixtureReport(), {
      nyscEnabled: false, feederOf, ovOf, staffIdOf,
    });
    expect(active).toHaveLength(8);
    expect(active.some((r: any) => r.group === "nysc")).toBe(false);
    expect(nysc).toHaveLength(2);
    expect(nysc.map((r: any) => r.username).sort()).toEqual(["ibrahim", "joy"]);
    // records preserved intact
    expect(nysc.find((r: any) => r.username === "ibrahim").total).toBe(40);
  });

  it("enabling NYSC restores the group to active rows", () => {
    const { active, nysc } = lo.collectRows(fixtureReport(), {
      nyscEnabled: true, feederOf, ovOf, staffIdOf,
    });
    expect(active).toHaveLength(10);
    expect(nysc).toHaveLength(0);
  });

  it("KPI/target figures exclude NYSC while OFF; AEDC/BSS unchanged either way", () => {
    const off = lo.collectRows(fixtureReport(), { nyscEnabled: false, feederOf, ovOf, staffIdOf });
    const on = lo.collectRows(fixtureReport(), { nyscEnabled: true, feederOf, ovOf, staffIdOf });
    const kOff = lo.kpiTotals(off.active, 30);
    const kOn = lo.kpiTotals(on.active, 30);
    // captures: AEDC 70 + BSS 100 = 170; +NYSC 55 = 225
    expect(kOff.captures).toBe(170);
    expect(kOn.captures).toBe(225);
    expect(kOff.staff).toBe(8);
    expect(kOn.staff).toBe(10);
    // working = present, not special duty: Ada,Bola,Efe,Funmi,Hassan = 5 (Damilola excluded)
    expect(kOff.working).toBe(5);
    expect(kOff.met).toBe(3); // Ada, Efe, Hassan
    expect(kOff.below).toBe(2); // Bola, Funmi
    expect(kOff.excluded).toBe(1);
    expect(kOff.compliancePct).toBe(60);
    // NYSC on: working 7, met 4 (Ibrahim), below 3 (Joy)
    expect(kOn.working).toBe(7);
    expect(kOn.met).toBe(4);
    expect(kOn.below).toBe(3);
    // AEDC/BSS group figures identical in both states
    const gOff = lo.groupSummary(off.active, 30);
    const gOn = lo.groupSummary(on.active, 30);
    expect(gOff.aedc.captures).toBe(gOn.aedc.captures);
    expect(gOff.bss.captures).toBe(gOn.bss.captures);
    expect(gOff.nysc).toBeNull();
    expect(gOn.nysc.captures).toBe(55);
    // customers / not-connected reconcile with row sums
    expect(kOff.customers).toBe(30 + 12 + 5 + 40 + 6 + 20);
    expect(kOff.notConnTotal).toBe(5);
    expect(kOff.notConnApproved).toBe(2);
    expect(kOff.notConnPending).toBe(3);
    expect(kOff.dss).toBe(6);
    expect(kOff.ht).toBe(9);
    expect(kOff.lt).toBe(8 + 8 + 9 + 4 + 10);
    expect(kOff.issues).toBe(3);
  });

  it("leaderboard ranks active staff only, achievement vs target", () => {
    const { active } = lo.collectRows(fixtureReport(), { nyscEnabled: false, feederOf, ovOf, staffIdOf });
    const board = lo.leaderboard(active, 30);
    expect(board[0].username).toBe("efe");
    expect(board[0].achievement).toBe(200);
    expect(board.map((r: any) => r.username)).not.toContain("ibrahim");
    expect(board[board.length - 1].status).not.toBe("present"); // absent/sick sink
    const ada = board.find((r: any) => r.username === "ada");
    expect(ada.staffId).toBe("602668bss");
    expect(ada.key).toBe("met");
    expect(board.find((r: any) => r.username === "damilola").key).toBe("off");
  });

  it("feeder display names drop up to 33KV, full name kept for export/hover", () => {
    expect(lo.shortFeeder("132KV CENTRAL AREA TS_33KV FDR 5_PL_PL")).toBe("FDR 5_PL_PL");
    expect(lo.shortFeeder("132KV APO TS_33KV FDR H5_R6_2B")).toBe("FDR H5_R6_2B");
    expect(lo.shortFeeder("132KV APO TS_33KV FDR H5_R6_2B", true)).toBe("132KV APO TS_33KV FDR H5_R6_2B");
    expect(lo.shortFeeder("FDR NYSC 1")).toBe("FDR NYSC 1");
  });
});

describe("Live Operations Room — feeder monitoring sets", () => {
  const input = {
    statusMap: { "FDR A": "Ongoing", "FDR B": "Completed", "FDR E": "Pending" },
    lookupNames: ["FDR F"],
    assigned: { "FDR A": ["Ada A", "Bola B"], "FDR B": ["Efe E"], "FDR C": ["Hassan H"], "FDR D": ["Joy J"] },
    worked: {
      "FDR A": { names: ["Ada A", "Bola B"], captures: 65, cust: 42, dss: 2, ht: 3, lt: 16, issues: 2 },
      "FDR B": { names: ["Efe E"], captures: 60, cust: 40, dss: 4, ht: 6, lt: 9, issues: 1 },
      "FDR C": { names: ["Hassan H"], captures: 30, cust: 20, dss: 0, ht: 0, lt: 10, issues: 0 },
    },
    target: 30,
  };
  it("v20.2: selected display feeders; assigned = work captured that date", () => {
    // No selection saved: Ongoing feeders pre-selected (FDR A only)
    const def = lo.feederSets(input);
    expect(def.selectionIsDefault).toBe(true);
    expect(def.selectedFeeders).toEqual(["FDR A"]);
    expect(def.counts).toEqual({ total: 1, assigned: 1, submissions: 1, completed: 0, pending: 0 });
    // Explicit selection: only chosen feeders show
    const fs = lo.feederSets({ ...input,
      selectedFeeders: ["FDR A", "FDR B", "FDR E"],
      countedByFeeder: { "FDR A": 1, "FDR B": 1 } });
    expect(fs.counts).toEqual({ total: 3, assigned: 2, submissions: 2, completed: 1, pending: 1 }); // FDR B completed, FDR E pending
    expect(fs.pending[0].feeder).toBe("FDR E"); // selected, no work that date
    expect(fs.submissions.map((e: any) => e.feeder)).toEqual(["FDR A", "FDR B"]);
    expect(fs.progressPct).toBe(67); // 2 of 3 selected have submissions
    const a = fs.total.find((e: any) => e.feeder === "FDR A");
    expect(a.isTop).toBe(true); // most submissions (42 > 40)
    expect(a.displayStatus).toBe("Ongoing");
    expect(a.enumerators).toEqual(["Ada A", "Bola B"]);
    // progress denominator uses counted enumerators (1), not all names (2)
    expect(a.countedEnumerators).toBe(1);
    expect(a.progressPct).toBe(100); // 65 vs 1*30, capped
    const b = fs.total.find((e: any) => e.feeder === "FDR B");
    expect(b.displayStatus).toBe("Completed"); // selected status shown
    expect(fs.submissionsBasis).toBe("customer-enumeration submissions");
  });
  it("v20.2: LT-only work is assigned but not submissions or pending", () => {
    const fs = lo.feederSets({ ...input, selectedFeeders: ["FDR A"], worked: {
      "FDR A": { names: ["Ada A"], captures: 5, cust: 0, custSubmissions: 0, dss: 0, ht: 0, lt: 5, issues: 0 },
    } });
    expect(fs.counts).toEqual({ total: 1, assigned: 1, submissions: 0, completed: 0, pending: 0 });
  });
});

describe("Live Operations Room — DT markers from the gisPoints spool", () => {
  const payload = {
    dts: ["512102148001", "512102148002"],
    count: 7, savedAt: 1,
    points: {
      dss: [[9.1001, 7.3701, "ada", "FDR A", "2026-12-17", "1", "", 0]],
      ht: [[9.1003, 7.3703, "ada", "FDR A", "2026-12-17", "2", "", 0]],
      lt: [],
      cust: [
        [9.1002, 7.3702, "bola", "FDR A", "2026-12-17", "3", "HLDSV JHGW0", 0],
        [9.2000, 7.4000, "efe", "FDR B", "2026-12-17", "4", "", 1],
        [9.2002, 7.4002, "efe", "FDR B", "2026-12-17", "5", "", 1],
        [9.3000, 7.5000, "efe", "FDR B", "2026-12-17", "6", "", -1], // no DT ID
        [0, 0, "efe", "FDR B", "2026-12-17", "7", "", 1],              // bad coord
      ],
    },
  };
  it("aggregates per DT at the median of real capture coordinates", () => {
    const agg = lo.aggregateDtMarkers(payload, { nameOf: (id: string) => "DT " + id.slice(-3) });
    expect(agg.markers).toHaveLength(2);
    const m1 = agg.markers.find((m: any) => m.dtId === "512102148001");
    expect(m1.lat).toBeCloseTo(9.1002, 6); // median of .1001/.1003/.1002
    expect(m1.lng).toBeCloseTo(7.3702, 6);
    expect(m1.feeder).toBe("FDR A");
    expect(m1.counts).toEqual({ dss: 1, ht: 1, lt: 0, cust: 1, issues: 0, total: 3 });
    expect(m1.users).toEqual(["ada", "bola"]);
    expect(m1.source).toBe("captures");
    expect(agg.skippedNoDt).toBe(1);
    expect(agg.skippedBadCoord).toBe(1);
  });
  it("v20.6: DT layer is the selected date's DTs only — lookup positions, never fills", () => {
    const lookup = [
      { id: "512102148001", name: "Lookup Name One", feeder: "FDR A", lat: 9.9, lng: 7.9 },
      { id: "512102148003", name: "Lookup DT", feeder: "FDR C", lat: 9.15, lng: 7.45 },
      { id: "999", name: "Not in date", feeder: "FDR Z", lat: 9.16, lng: 7.46 },
    ];
    const built = lo.buildDateDtMarkers(payload, lookup, {});
    // only the 2 DTs appearing in that date's captures — the
    // extra lookup DTs (148003, 999) never appear
    expect(built.markers.map((m: any) => m.dtId).sort())
      .toEqual(["512102148001", "512102148002"]);
    const m1 = built.markers.find((m: any) => m.dtId === "512102148001");
    expect(m1.source).toBe("lookup"); // positioned from lookup
    expect(m1.lat).toBe(9.9); expect(m1.lng).toBe(7.9);
    expect(m1.name).toBe("Lookup Name One");
    expect(m1.counts.total).toBe(3); // date captures still counted
    const m2 = built.markers.find((m: any) => m.dtId === "512102148002");
    expect(m2.source).toBe("captures"); // median of capture coords
    expect(m2.lat).toBeCloseTo(9.2001, 6);
    expect(built.lookupPositioned).toBe(1);
    expect(built.capturePositioned).toBe(1);
    // mergeLookupMarkers repositions only — it never adds
    const agg = lo.aggregateDtMarkers(payload, {});
    const merged = lo.mergeLookupMarkers(agg.markers, lookup);
    expect(merged).toHaveLength(2);
    expect(merged.find((m: any) => m.dtId === "512102148001").source).toBe("lookup");
    // no spool payload = no markers, however big the lookup is
    expect(lo.buildDateDtMarkers(null, lookup, {}).markers).toEqual([]);
    expect(moduleSrc).toContain("DTs from selected-date captures");
    expect(moduleSrc).not.toContain("ongoing/displayed feeder(s) only");
  });
  it("CSV fallback parses the sample columns and skips bad rows", () => {
    const parsed = lo.parseCoordCsv(
      "dt_id,dt_name,feeder,latitude,longitude\n" +
      "DT1,Alpha,FDR A,9.1,7.37\nDT2,Beta,FDR B,0,0\nDT3,Gamma,FDR C,9.2,7.4\n");
    expect(parsed.markers).toHaveLength(2);
    expect(parsed.skipped).toBe(1);
    expect(parsed.markers[0]).toMatchObject({ dtId: "DT1", name: "Alpha", feeder: "FDR A", source: "csv" });
    expect(lo.parseCoordCsv("a,b\n1,2").error).toContain("latitude");
  });
  it("marker filtering by feeder and search", () => {
    const agg = lo.aggregateDtMarkers(payload, {});
    expect(lo.filterMarkers(agg.markers, "FDR B", "")).toHaveLength(1);
    expect(lo.filterMarkers(agg.markers, "", "148001")).toHaveLength(1);
    expect(lo.filterMarkers(agg.markers, "FDR A", "148002")).toHaveLength(0);
  });
});

describe("Live Operations Room — rendering", () => {
  function model(nyscEnabled: boolean): any {
    const { active, nysc } = lo.collectRows(fixtureReport(), {
      nyscEnabled, feederOf, ovOf, staffIdOf,
    });
    return {
      dateLabel: "Thursday 17th December 2026", dateRangeLabel: "(2026-12-17)",
      dateKey: "2026-12-17", target: 30, targetDays: 1,
      nyscEnabled, isAdmin: true, exportMode: false,
      rows: active, nyscRows: nysc,
      feeders: lo.feederSets({
        statusMap: { "132KV APO TS_33KV FDR H5_R6_2B": "Ongoing" },
        lookupNames: [], target: 30,
        assigned: { "132KV APO TS_33KV FDR H5_R6_2B": ["Ada A", "Bola B"] },
        worked: { "132KV APO TS_33KV FDR H5_R6_2B":
          { names: ["Ada A", "Bola B"], captures: 65, cust: 42, dss: 2, ht: 3, lt: 16, issues: 2 } },
      }),
      audit: { hasSource: true, noAccess: 105, ok: 59, rangeStart: 1, rangeEnd: 10000,
        flagged: [{ rowDate: "2026-12-17", username: "ada", fullname: "Ada A", custNo: "C1",
          bldg: "HLDSV JHGW0", rawForm: "", reasons: ["BLANK — no call-back form number entered"], key: "k1" }] },
      unauth: { violations: [{ username: "efe", fullname: "Efe E", group: "bss",
        assignedFeeder: "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL",
        unauthorizedFeeder: "132KV APO TS_33KV FDR H5_R6_2B", count: 3, structures: ["S1"], key: "u1" }] },
      markers: [], mapNote: "",
    };
  }
  const state = { theme: "dark", feederSet: "submissions", showAll: {}, mapLayer: "hyb" };

  it("renders KPIs, map, feeder, leaderboard, groups, compliance, registers", () => {
    const out = lo.renderLiveOps(model(false), state);
    expect(out).toContain("2027 Live Operations Room");
    expect(out).toContain("ENABLE NYSC ENUMERATORS");
    expect(out).toContain('aria-checked="false"');
    expect(out).toContain("Total captures");
    expect(out).toContain(">170<"); // KPI captures without NYSC
    expect(out).toContain("Satellite / hybrid DT intelligence map");
    expect(out).toContain("No saved DT or capture-point coordinates for this report date yet");
    expect(out).toContain("Feeder status &amp; activity");
    expect(out).toContain("Enumerator leaderboard");
    expect(out).toContain("Field deployment &amp; target progress");
    expect(out).toContain("Performance &amp; compliance — integrated");
    expect(out).toContain("Unauthorized mapping monitor");
    expect(out).toContain("AEDC Enumerators register (4)");
    expect(out).toContain("BSS Enumerators register (4)");
    // NYSC only in the collapsed historical register while OFF
    expect(out).toContain("NYSC (inactive — historical records, 2 in this report)");
    expect(out).not.toContain("NYSC Enumerators register");
    expect(out).toContain("Ibrahim I"); // historical register keeps the record
    // leaderboard excludes NYSC: first leaderboard section has no Ibrahim
    const leader = out.split("Enumerator leaderboard")[1].split("Field deployment")[0];
    expect(leader).not.toContain("Ibrahim");
    // feeder shortened for display, full name on hover
    expect(out).toContain("⚡ FDR H5_R6_2B");
    expect(out).toContain('title="132KV APO TS_33KV FDR H5_R6_2B"');
    // audit + unauth figures from existing data
    expect(out).toContain(">105<");
    expect(out).toContain("Poles outside assigned feeder");
  });

  it("NYSC ON restores group card, register and KPI totals", () => {
    const out = lo.renderLiveOps(model(true), state);
    expect(out).toContain('aria-checked="true"');
    expect(out).toContain(">225<");
    expect(out).toContain("NYSC Enumerators register (2)");
    expect(out).not.toContain("historical records");
  });

  it("registers and leaderboard show 7 first with SHOW ALL", () => {
    const many = model(false);
    many.rows = Array.from({ length: 12 }, (_, i) => ({
      group: "bss", username: "u" + i, fullname: "Person " + i, staffId: "",
      dss: 0, ht: 0, cust: i, custDirect: null, custIndirect: null,
      notConnTotal: 0, notConnApproved: 0, notConnPending: 0,
      lt: 0, issues: 0, total: 12 - i, status: "present",
      feederAssigned: "", feederWorked: "", feeder: "",
      customStatus: "", customRemark: "", zeroRemark: "", excuseRemark: "", excuseApproval: "",
    }));
    const out = lo.renderLiveOps(many, state);
    expect(out).toContain("SHOW ALL (12)");
    const open = lo.renderLiveOps(many, { ...state, showAll: { leader: true, "reg-bss": true } });
    expect(open).toContain("SHOW LESS");
    expect(open).toContain("Person 11");
  });

  it("light theme and export mode render without admin controls", () => {
    const m = model(false);
    m.exportMode = true; m.isAdmin = false;
    const out = lo.renderLiveOps(m, { ...state, theme: "light" });
    expect(out).toContain('data-lo-theme="light"');
    expect(out).toContain("NYSC enumerators: OFF (inactive)");
    expect(out).not.toContain("loToggleNysc()");
    // exports keep full feeder names
    expect(out).toContain("⚡ 132KV APO TS_33KV FDR H5_R6_2B");
  });

  it("no sample figures are hardcoded in live-ops.js", () => {
    // Sample 01 hardcoded KPIs must never ship as operational values
    expect(moduleSrc).not.toContain("602");
    expect(moduleSrc).not.toContain("Gbenga Fawe");
    expect(moduleSrc).not.toContain("17 DEC 2026");
  });
});

describe("Live Operations Room — page wiring (index.html)", () => {
  it("loads vendored Leaflet + live-ops.js, adds switcher pills and root", () => {
    // v20.3: Leaflet vendored same-origin so exports can inline it
    expect(html).toContain('href="vendor/leaflet.css"');
    expect(html).toContain('src="vendor/leaflet.js"');
    expect(html).toContain('<script src="live-ops.js"></script>');
    expect(html).toContain('id="liveOpsToggleBtn"');
    expect(html).toContain('id="classicToggleBtn"');
    expect(html).toContain('id="ccToggleBtn"');
    expect(html).toContain('id="clockInToggleBtn"');
    expect(html).toContain('<div id="liveOpsRoot"></div>');
    // existing views preserved
    expect(html).toContain('<div id="ccRoot"></div>');
    expect(html).toContain('<div id="clockInRoot"></div>');
    expect(html).toContain('id="legacyModeContent"');
  });

  it("Command Centre respects the NYSC setting; export carries it", () => {
    expect(html).toContain("function ccNyscOn()");
    expect(html).toContain("ccActiveGroups().forEach");
    expect(html).toContain("nyscEnabled: ccNyscOn()");
    expect(html).toContain("settings/nyscEnabled");
  });

  it("v20.2: export is per-view only, mobile-compact, no switcher", () => {
    expect(html).not.toContain("lo-export-switch");
    expect(html).toContain("activeView === 'liveops'");
    expect(html).toContain("activeView === 'cc'");
    expect(html).toContain("Export current view");
    expect(html).toContain('content="width=device-width, initial-scale=1, viewport-fit=cover"');
    expect(html).toContain("${filenameDate} ${viewLabel}.html");
    expect(html).toContain("liveOpsExportScript");
    expect(html).toContain("ccExportScript(clone)");
    // other views pruned from the clone; Clock-In stripped
    expect(html).toContain("clone.querySelector('#liveOpsRoot')");
    expect(html).toContain("clone.querySelector('#legacyModeContent')");
    expect(html).toContain("ciRootClone");
    expect(html).toContain("#eihOpsPanel");
  });

  it("ccRows excludes NYSC while OFF and restores it while ON (real page code)", () => {
    const extractFn = (name: string): string => {
      const start = html.indexOf(`function ${name}(`);
      if (start < 0) throw new Error(name + " not found");
      const open = html.indexOf("{", start);
      let depth = 0;
      for (let i = open; i < html.length; i++) {
        if (html[i] === "{") depth++;
        else if (html[i] === "}") { depth--; if (depth === 0) return html.slice(start, i + 1); }
      }
      throw new Error("unbalanced " + name);
    };
    const mk = (enabled: boolean) => {
      const sb: any = {
        console, ccG: "ALL",
        CC_GR: ["aedc", "bss", "nysc"], CC_GN: { aedc: "AEDC", bss: "BSS", nysc: "NYSC" },
        eihNyscEnabled: enabled,
        reportResults: fixtureReport(),
        ccFeeder: (r: any) => r.savedFeeder || "",
      };
      vm.createContext(sb);
      for (const n of ["ccNyscOn", "ccActiveGroups", "ccOpsSettings", "ccSquash", "ccPerfExcluded", "ccDutyLabel", "ccRows"]) vm.runInContext(extractFn(n), sb);
      return sb.ccRows();
    };
    const off = mk(false);
    expect(off).toHaveLength(8);
    expect(off.some((r: any) => r.g === "nysc")).toBe(false);
    expect(off.reduce((a: number, r: any) => a + r.total, 0)).toBe(170);
    const on = mk(true);
    expect(on).toHaveLength(10);
    expect(on.reduce((a: number, r: any) => a + r.total, 0)).toBe(225);
  });

  it("rules file already covers settings/nyscEnabled (no rules change)", () => {
    expect(rules.rules.settings[".read"]).toBe(true);
    expect(rules.rules.settings[".write"]).toContain("DYF3J9cWSQgSeGQu925tcef8mdU2");
    expect(Object.keys(rules.rules).filter((k) => !k.startsWith("."))).toHaveLength(26);
  });

  it("v20.1: hero blends with Live Ops dark and light themes", () => {
    // hero CSS lives in LO_CSS (live-ops.js) so the export carries it
    expect(moduleSrc).toContain("#dashboardCapture.lo-on .gis-hero{");
    expect(moduleSrc).toContain("linear-gradient(180deg,#102338 0%,#0e2237 55%,#081522 100%)");
    expect(moduleSrc).toContain('#dashboardCapture.lo-on[data-lo-theme="light"] .gis-hero{');
    expect(moduleSrc).toContain("linear-gradient(180deg,#ffffff 0%,#f4f8fc 55%,#eef3f9 100%)");
    // capture background matches the room background in both themes
    expect(moduleSrc).toContain("#dashboardCapture.lo-on{background:#081522");
    expect(moduleSrc).toContain('#dashboardCapture.lo-on[data-lo-theme="light"]{background:#eef3f9}');
    // pills / date bar / weekly button themed, readable in both
    expect(moduleSrc).toContain("#dashboardCapture.lo-on .hero-pill{");
    expect(moduleSrc).toContain('#dashboardCapture.lo-on[data-lo-theme="light"] .hero-pill{');
    expect(moduleSrc).toContain("#dashboardCapture.lo-on .hero-datebar button.hero-select{");
    // theme attribute synced onto #dashboardCapture
    expect(moduleSrc).toContain("function loSyncHeroTheme()");
    expect(moduleSrc).toContain("cap.setAttribute('data-lo-theme'");
    expect(moduleSrc).toContain("global.liveOpsCurrentTheme");
    // scoped to .lo-on only: CC / Classic / Clock-In heroes untouched
    expect(moduleSrc).not.toContain("#dashboardCapture.cc-on .gis-hero");
    expect(html).toContain('#dashboardCapture.cc-on[data-cc-theme="christmas"] .gis-hero{');
  });

  it("v20.1: export bakes theme + NYSC state and opens blended", () => {
    expect(html).toContain("liveOpsCurrentTheme()");
    expect(html).toContain("clone.setAttribute('data-lo-theme', loExportTheme)");
    expect(html).toContain("lo-export-light");
    expect(html).toContain("LO_EXPORT.theme==='light'");
    // NYSC state still travels in both payloads (v20 behaviour kept)
    expect(html).toContain("nyscEnabled: ccNyscOn()");
    expect(moduleSrc).toContain("loNyscEnabled = !!global.LO_EXPORT.nyscEnabled");
    expect(moduleSrc).toContain("model.theme = loState.theme");
  });
});

describe("v20.2 — exclusions, callback zero, map layers, concentration", () => {
  it("performance exclusions drop denominators, captures still count", () => {
    const { active } = lo.collectRows(fixtureReport(), {
      nyscEnabled: false, feederOf, ovOf, staffIdOf,
      perfExclusions: ["efe"], supervisorKeys: { hassanh: true },
    });
    const k = lo.kpiTotals(active, 30);
    expect(k.captures).toBe(170); // Efe 60 + Hassan 30 still in totals
    expect(k.staff).toBe(6); // 8 - Efe - Hassan
    expect(k.perfExcluded).toBe(2);
    expect(k.working).toBe(3); // Ada, Bola, Funmi
    expect(k.met).toBe(1); // Ada only
    expect(k.below).toBe(2);
    const efe = active.find((r: any) => r.username === "efe");
    expect(efe.dutyLabel).toContain("Feeder Maps / Underground duty");
    const hassan = active.find((r: any) => r.username === "hassan");
    expect(hassan.supervisor).toBe(true);
    expect(hassan.dutyLabel).toContain("Supervisor");
    const g = lo.groupSummary(active, 30);
    expect(g.bss.staff).toBe(2); // Funmi + Grace
    expect(g.bss.groupTarget).toBe(30); // Funmi working only
    expect(g.bss.captures).toBe(100);
  });

  it("callback zero exemption recomputes flagged/ok", () => {
    const audit = { noAccessTotal: 105, ok: 59, rows: [
      { rawForm: "0" }, { rawForm: "00" }, { rawForm: "123" }, { rawForm: "" },
    ] };
    const off = lo.adjustCallbackAudit(audit, false);
    expect(off.flagged).toBe(4); expect(off.ok).toBe(59); expect(off.zeroExempt).toBe(0);
    const on = lo.adjustCallbackAudit(audit, true);
    expect(on.flagged).toBe(2); expect(on.ok).toBe(61); expect(on.zeroExempt).toBe(2);
    expect(on.noAccessTotal).toBe(105);
    // page wiring: scan + snapshot + settings paths
    expect(html).toContain("function cbfExemptZero()");
    expect(html).toContain("cbfScan(false)");
    expect(html).toContain("settings/displayFeeders".split("/")[0]); // settings node
    expect(moduleSrc).toContain("settings/' + key");
    expect(moduleSrc).toContain("displayFeeders");
    expect(moduleSrc).toContain("perfExclusions");
    expect(moduleSrc).toContain("callbackExemptZero");
    expect(moduleSrc).toContain("showCallbackAudit");
    expect(html).toContain("issues:compact(uploadedData.issues");
  });

  it("map points and lines aggregate within the selected date", () => {
    const payload = {
      dts: ["DT1", "DT2"],
      points: {
        dss: [], ht: [[9.101, 7.371, "ada", "FDR A", "2026-12-17", "1", "", 0]],
        lt: [[9.102, 7.372, "ada", "FDR A", "2026-12-17", "2", "", 0]],
        cust: [
          [9.103, 7.373, "bola", "FDR A", "2026-12-17", "3", "B1", 0],
          [9.104, 7.374, "bola", "FDR A", "2026-12-17", "4", "B2", -1],
          [9.2, 7.4, "efe", "FDR B", "2026-12-17", "5", "", 1],
        ],
        issues: [[9.105, 7.375, "ada", "FDR A", "2026-12-17", "6", "", 0]],
      },
    };
    const ex = lo.extractMapPoints(payload, {});
    expect(ex.counts).toEqual({ cust: 3, lt: 1, ht: 1, issues: 1, notConn: 0 });
    expect(ex.noDt).toBe(1);
    expect(ex.hasIssuesCategory).toBe(true);
    // v20.6: no feeder-scope DT filtering — both date DTs show
    const built = lo.buildDateDtMarkers(payload, [
      { id: "DT9", name: "Other Date DT", feeder: "FDR Z", lat: 9.9, lng: 7.9 },
    ], {});
    expect(built.markers.map((m: any) => m.dtId).sort()).toEqual(["DT1", "DT2"]);
    const lines = lo.buildMapLines(ex.points, built.markers, 5000);
    expect(lines.total).toBe(5); // ht+lt+cust DT1+issues+cust DT2; no-DT cust has no line
    expect(lines.lines).toHaveLength(5);
    expect(lines.capped).toBe(false);
    expect(lo.ongoingFeederScope).toBeUndefined();
    expect(lo.scopeDtMarkers).toBeUndefined();
  });
  it("concentration bounds frame the cluster, outliers outside", () => {
    const coords: any[] = [];
    for (let i = 0; i < 40; i++) coords.push([9.1 + (i % 8) * 0.001, 7.37 + (i % 5) * 0.001]);
    coords.push([10.5, 8.9], [8.0, 6.0], [9.1, 9.5]);
    const c = lo.concentrationBounds(coords);
    expect(c.total).toBe(43);
    expect(c.outside).toBe(3);
    expect(c.trimmed).toBe(true);
    expect(c.bounds[0][0]).toBeGreaterThan(9.0);
    expect(c.bounds[1][0]).toBeLessThan(9.2);
    expect(c.bounds[1][1]).toBeLessThan(7.5);
    // small sets are never trimmed
    const small = lo.concentrationBounds([[9.1, 7.37], [10.5, 8.9]]);
    expect(small.outside).toBe(0);
    expect(moduleSrc).toContain("outside the framed concentration area");
    expect(moduleSrc).toContain("Show all points");
    expect(moduleSrc).toContain("maxNativeZoom: 19");
  });
});

describe("Live Ops v20.3 — DT names, feeder canonicalisation, bulk, self-contained export, share link", () => {
  it("resolveDtName reads the DT lookup library and saved snapshot, never invents", () => {
    const lookup = { "512102006301": { id: "512102006301", name: "Kubwa Village DT 3", feeder: "FDR A" } };
    expect(lo.resolveDtName("512102006301", lookup, null)).toBe("Kubwa Village DT 3");
    expect(lo.resolveDtName("512102006301", null, { "512102006301": "Snapshot DT Name" })).toBe("Snapshot DT Name");
    expect(lo.resolveDtName("999999", lookup, null)).toBe("");
    // a "name" equal to the ID is not a name
    expect(lo.resolveDtName("DT1", { dt1: { id: "DT1", name: "DT1" } }, null)).toBe("");
    // array form (Field Manager-style entries)
    expect(lo.resolveDtName("DT2", [{ id: "DT2", name: "Array DT" }], null)).toBe("Array DT");
    // popup wiring: bold name first, DT ID below
    expect(moduleSrc).toContain("'<b>' + esc(m.name || m.dtId || 'DT point') + '</b>'");
    expect(moduleSrc).toContain("buildDtNameIndex(loFmDtEntries");
  });

  it("v20.6: no feeder merging — L36 family and Kukwaba stand separate", () => {
    const lookup = [
      "132KV GWAGWALADA TS_33KV FDR L36_PL_PL",
      "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL",
    ];
    const names = [
      "132KV GWAGWALADA TS_33KV FDR L36_L2_FD1",
      "132KV GWAGWALADA TS_33KV FDR L36_L2_FD2",
      "132KV GWAGWALADA TS_33KV FDR L36_L2_FD3",
      "132KV GWAGWALADA TS_33KV FDR L36_L2_FD4",
      "132KV GWAGWALADA TS_33KV FDR L36_PL_PL",
      "KUKWABA_L36",
      "Kukwaba L31",
      "FDR L31 Pl_PL",
      "FDR 8_M2_7A",
    ];
    const canon = lo.canonicaliseFeeders(lookup, names);
    // every name maps to itself — nothing merged by code token
    names.forEach((n) => expect(canon.map[n]).toBe(n));
    expect(Object.values(canon.aliases).flat()).toEqual([]);
    // (enumeration) only on exact-name lookup presence
    expect(canon.category["132KV GWAGWALADA TS_33KV FDR L36_PL_PL"]).toBe("enumeration");
    expect(canon.category["132KV KUBWA TS_33KV DAWAKI FDR_PL_PL"]).toBe("enumeration");
    expect(canon.category["132KV GWAGWALADA TS_33KV FDR L36_L2_FD1"]).toBe("asset");
    expect(canon.category["KUKWABA_L36"]).toBe("asset");
    expect(canon.category["Kukwaba L31"]).toBe("asset");
    expect(lo.feederCategoryLabel("enumeration")).toBe("(enumeration)");
    expect(lo.feederCategoryLabel("asset")).toBe("(Asset)");
    expect(lo.feederCodeToken).toBeUndefined();
    // exact normalised name still resolves to the same row
    const exact = lo.canonicaliseFeeders(lookup,
      ["132KV KUBWA TS_ 33KV DAWAKI FDR_PL_PL", " 132kv kubwa ts_33kv dawaki fdr_pl_pl "]);
    expect(exact.map["132KV KUBWA TS_ 33KV DAWAKI FDR_PL_PL"])
      .toBe("132KV KUBWA TS_33KV DAWAKI FDR_PL_PL");
    expect(exact.map["132kv kubwa ts_33kv dawaki fdr_pl_pl"])
      .toBe("132KV KUBWA TS_33KV DAWAKI FDR_PL_PL");
    expect(lo.normFeederKey("FDR L36_L2_FD1")).not.toBe(lo.normFeederKey("FDR L36_L2_FD2"));
  });

  it("v20.6: feederSets keeps similar feeders as separate rows, no alias text", () => {
    const fs = lo.feederSets({
      statusMap: {
        "132KV GWAGWALADA TS_33KV FDR L36_PL_PL": "Completed",
        "KUKWABA_L36": "Ongoing",
      },
      lookupNames: ["132KV GWAGWALADA TS_33KV FDR L36_PL_PL"],
      assigned: { "KUKWABA_L36": ["Ada A"] },
      worked: {
        "132KV GWAGWALADA TS_33KV FDR L36_PL_PL":
          { names: [], captures: 0, cust: 0, custSubmissions: 0, dss: 0, ht: 0, lt: 0, issues: 0 },
        "KUKWABA_L36":
          { names: ["Ada A"], captures: 20, cust: 15, custSubmissions: 15, dss: 0, ht: 0, lt: 5, issues: 0 },
      },
      selectedFeeders: [
        "132KV GWAGWALADA TS_33KV FDR L36_PL_PL",
        "132KV GWAGWALADA TS_33KV FDR L36_L2_FD1",
        "KUKWABA_L36",
      ],
      countedByFeeder: { "KUKWABA_L36": 1 },
      target: 30,
    });
    expect(fs.entries).toHaveLength(3);
    expect(fs.counts).toEqual({ total: 3, assigned: 1, submissions: 1, completed: 1, pending: 1 });
    const kuk = fs.entries.find((e: any) => e.feeder === "KUKWABA_L36");
    expect(kuk.captures).toBe(20);
    expect(kuk.category).toBe("asset");
    expect(kuk.aliases).toEqual([]);
    const card = lo.renderFeederCard(
      { feeders: fs, markers: [], exportMode: false },
      { feederSet: "total", showAll: { feeders: true } });
    expect(card).toContain("FDR L36_PL_PL");
    expect(card).toContain("FDR L36_L2_FD1");
    expect(card).toContain("KUKWABA_L36");
    expect(card).not.toContain("also typed as");
  });
  it("bulk feeder update wiring: tick, apply one status, partial failures named", () => {
    expect(moduleSrc).toContain("data-bulk-feeder");
    expect(moduleSrc).toContain("Apply status to ticked");
    expect(moduleSrc).toContain("loPanelBulkApplyStatus");
    expect(moduleSrc).toContain("FAILED for: ");
    expect(moduleSrc).toContain("Display ticked");
    expect(moduleSrc).toContain("Hide ticked");
    expect(moduleSrc).toContain("Custom status…");
    expect(moduleSrc).toContain("Enumeration feeders — from feeder lookup");
    expect(moduleSrc).toContain("Asset feeders — other / Asset Mapping");
    expect(moduleSrc).not.toContain("also typed as ' +");
    expect(moduleSrc).toContain("No feeder names are merged");
  });

  it("static map snapshot SVG draws DT symbols, points and lines", () => {
    const markers = [{ dtId: "DT1", name: "Alpha DT", lat: 9.1, lng: 7.37 }];
    const points = [
      { type: "cust", lat: 9.101, lng: 7.371, dtId: "DT1" },
      { type: "lt", lat: 9.102, lng: 7.372, dtId: "DT1" },
    ];
    const snap = lo.staticMapSvg(markers, points, { theme: "dark" });
    expect(snap.svg).toContain("<svg");
    expect(snap.svg).toContain("Alpha DT");
    expect(snap.svg).toContain("⚡");
    expect(snap.drawnDts).toBe(1);
    expect(snap.drawnPoints).toBe(2);
    expect(moduleSrc).toContain("lo-mapsnapshot");
    expect(moduleSrc).toContain("Static map snapshot — satellite tiles could not load here");
    expect(moduleSrc).toContain("tiles-failed");
  });

  it("self-contained export: Leaflet vendored + inlined, no CDN/fonts in export", () => {
    // live page loads vendored Leaflet same-origin
    expect(html).toContain('href="vendor/leaflet.css"');
    expect(html).toContain('src="vendor/leaflet.js"');
    expect(html).not.toContain("unpkg.com/leaflet");
    // export builder inlines it and strips external CSS
    expect(html).toContain("fetchLeafletInline");
    expect(html).toContain("stripExternalCss");
    expect(html).toContain("async function buildDashboardExportHTML()");
    const exportSection = html.slice(html.indexOf("async function buildDashboardExportHTML()"),
      html.indexOf("async function exportToHTML()"));
    expect(exportSection).not.toContain("fonts.googleapis.com");
    expect(exportSection).not.toContain("unpkg.com");
    expect(exportSection).not.toContain('<link');
    expect(exportSection).not.toContain('<script src');
  });

  it("share link params parse strictly and build cleanly", () => {
    expect(lo.parseShareLink("?date=2026-12-17&view=liveops")).toEqual({ date: "2026-12-17", view: "liveops" });
    expect(lo.parseShareLink("?date=2026-12-17&view=command")).toEqual({ date: "2026-12-17", view: "command" });
    expect(lo.parseShareLink("?date=2026-12-17&view=classic")).toEqual({ date: "2026-12-17", view: "classic" });
    expect(lo.parseShareLink("?date=2026-13-40&view=liveops")).toEqual({ date: "", view: "liveops" });
    expect(lo.parseShareLink("?date=17-12-2026&view=admin")).toEqual({ date: "", view: "" });
    expect(lo.parseShareLink("")).toEqual({ date: "", view: "" });
    expect(lo.buildShareLink("https://app.example/", "2026-12-17", "liveops"))
      .toBe("https://app.example/?date=2026-12-17&view=liveops");
    // wiring: public landing, honest unsaved message, admin copy button
    expect(html).toContain("loadShareDateOrLatest");
    expect(html).toContain("has not been saved to the cloud yet");
    expect(html).toContain("Copy share link for this date");
    expect(html).toContain("copyShareLinkForDate");
  });
});

describe("Live Ops v20.4 — DT full name from every library", () => {
  it("name only in the Field Manager source resolves (dt_id/dt_name entries)", () => {
    const fm = [{ dt_id: "512102008201", dt_name: "Dawaki Village DT 2", feeder_id: "512102" }];
    expect(lo.resolveDtName("512102008201", null, null, fm)).toBe("Dawaki Village DT 2");
    const index = lo.buildDtNameIndex(fm, {}, { "512102008201": "512102008201" });
    expect(index[lo.normDtKey("512102008201")]).toBe("Dawaki Village DT 2");
    // wiring: Firestore dts load, re-render on arrival, ccDtName fallback
    expect(moduleSrc).toContain("collection('dts')");
    expect(moduleSrc).toContain("loLoadFmDtNames");
    expect(moduleSrc).toContain("eihDtNameExtra");
    expect(html).toContain("window.eihDtNameExtra");
  });

  it("key normalisation: spaces, hyphens, underscores, leading zeros, case", () => {
    const lookup = { "512102008201": { id: "512102008201", name: "Dawaki DT" } };
    expect(lo.resolveDtName(" 512102008201 ", lookup, null)).toBe("Dawaki DT");
    expect(lo.resolveDtName("512102-008201", lookup, null)).toBe("Dawaki DT");
    expect(lo.resolveDtName("0512102008201", lookup, null)).toBe("Dawaki DT");
    expect(lo.resolveDtName("dt-7", [{ dt_id: "DT_7", dt_name: "Seven DT" }], null)).toBe("Seven DT");
    // distinct IDs are never merged
    expect(lo.normDtKey("512102008201")).not.toBe(lo.normDtKey("512102008202"));
    expect(lo.resolveDtName("512102008202", lookup, null)).toBe("");
  });

  it("point popup: DT full name bold first, type as smaller label, ID below", () => {
    const htmlPt = lo.pointPopupHtml({ type: "cust", dtName: "Dawaki Village DT 2",
      dtId: "512102008201", feeder: "DAWAKI FDR_PL_PL", user: "Nasiru_Dantala", building: "HLDJP JHNLL" });
    expect(htmlPt.indexOf("<b>Dawaki Village DT 2</b>")).toBeLessThan(htmlPt.indexOf("Customer enumeration point"));
    expect(htmlPt.indexOf("Customer enumeration point")).toBeLessThan(htmlPt.indexOf("DT ID: 512102008201"));
    // unknown name falls back to type heading + ID, never invented
    const unknown = lo.pointPopupHtml({ type: "lt", dtName: "", dtId: "999", feeder: "F" });
    expect(unknown).toContain("<b>LT pole point</b>");
    expect(unknown).toContain("DT ID: 999");
    const marker = lo.markerPopupHtml({ name: "Dawaki Village DT 2", dtId: "512102008201",
      feeder: "DAWAKI FDR_PL_PL", counts: { total: 11, dss: 0, ht: 0, lt: 4, cust: 7 },
      users: ["Nasiru_Dantala"], source: "captures" });
    expect(marker.indexOf("<b>Dawaki Village DT 2</b>")).toBeLessThan(marker.indexOf("DT ID: 512102008201"));
  });

  it("name coverage count + honest zero-name diagnostic in the note", () => {
    expect(lo.dtNameCoverage([
      { dtId: "1", name: "One DT" }, { dtId: "2", name: "" }, { dtId: "3", name: "3" },
    ])).toEqual({ named: 1, total: 3 });
    expect(lo.dtNameCoverage([])).toEqual({ named: 0, total: 0 });
    expect(moduleSrc).toContain("DTs named from lookup");
    expect(moduleSrc).toContain("names not found in lookup");
  });

  it("late-loading lookup re-resolves: signature carries point names, ccRefresh re-renders", () => {
    expect(moduleSrc).toContain("p.dtName || ''");
    expect(moduleSrc).toContain("ccRefresh._loWrapped");
    expect(moduleSrc).toContain("loDtNameIndexCache = null");
  });

  it("DT lookup upload never picks a coordinate column as the name", () => {
    expect(html).toContain("c !== laC && c !== loC");
    expect(html).toContain("(dt|dss)_?name$");
  });
});

describe("Live Ops v20.5 — completed count, allocation default, weekly import", () => {
  const weeklyRows = () => {
    const head = new Array(42).fill("");
    head[5] = "New Feeder Name";
    head[20] = "Total Consumer Points Captured till date";
    head[21] = "Consumer/ Customer Enumeration Completion Status";
    const row = (name: string, cap: any, status: string) => {
      const r = new Array(42).fill("");
      r[5] = name; r[20] = cap; r[21] = status;
      return r;
    };
    return [
      new Array(42).fill("group headers"),
      head,
      row("132KV CENTRAL AREA TS_33KV FDR 8_M2_7A ", 4578, "COMPLETED"),
      row("132KV KUBWA TS_33KV DAWAKI FDR_PL_PL", 6088, "ONGOING"),
      row("132KV APO TS_ 33KV FDR H5_R6_2B", "3,019", " completed "),
      row("132KV APO TS_33KV FDR H9_PL_PL", 10, "PENDING"),
      row("", "", ""),
      row("132KV CENTRAL AREA TS_33KV FDR 8_M2_7A", 4578, "COMPLETED"), // duplicate
    ];
  };

  it("weekly parse: header detection, F/U/V, completed only, skipped counted", () => {
    const out = lo.parseWeeklyCompletedRows(weeklyRows());
    expect(out.headerDetected).toBe(true);
    expect(out.columns).toEqual({ name: 6, captures: 21, status: 22 });
    expect(out.feeders).toEqual([
      { name: "132KV CENTRAL AREA TS_33KV FDR 8_M2_7A", capturesTillDate: 4578 },
      { name: "132KV APO TS_ 33KV FDR H5_R6_2B", capturesTillDate: 3019 },
    ]);
    expect(out.totalTillDate).toBe(7597);
    expect(out.skippedOngoing).toBe(1);
    expect(out.skippedPending).toBe(1);
  });

  it("weekly parse: row-2 F/U/V fallback when headers are absent", () => {
    const rows = weeklyRows();
    rows[1] = new Array(42).fill("x");
    const out = lo.parseWeeklyCompletedRows(rows);
    expect(out.headerDetected).toBe(false);
    expect(out.feeders).toHaveLength(2);
    expect(out.totalTillDate).toBe(7597);
    expect(lo.normalizeWeeklyCompleted({ feeders: [] })).toBeNull();
    expect(lo.normalizeWeeklyCompleted(null)).toBeNull();
  });

  it("completed feeders are never pending; pending excludes completed", () => {
    const fs = lo.feederSets({
      statusMap: { "FDR DONE": "Completed", "FDR WAIT": "Pending", "FDR LIVE": "Ongoing" },
      lookupNames: [], target: 30,
      selectedFeeders: ["FDR DONE", "FDR WAIT", "FDR LIVE"],
      assigned: {}, worked: {
        "FDR LIVE": { names: ["Ada A"], captures: 40, cust: 30, custSubmissions: 30, dss: 0, ht: 0, lt: 10, issues: 0 },
      },
    });
    expect(fs.counts).toEqual({ total: 3, assigned: 1, submissions: 1, completed: 1, pending: 1 });
    expect(fs.completed.map((e: any) => e.feeder)).toEqual(["FDR DONE"]);
    expect(fs.pending.map((e: any) => e.feeder)).toEqual(["FDR WAIT"]);
    expect(fs.completedPct).toBe(33);
  });

  it("default display = Feeder Allocation Summary feeders; manual selection overrides", () => {
    const base = {
      statusMap: { "FDR LIVE": "Ongoing", "FDR DONE": "Completed" },
      lookupNames: [], target: 30, assigned: {},
      worked: {
        "FDR LIVE": { names: ["Ada A"], captures: 40, cust: 30, custSubmissions: 30, dss: 0, ht: 0, lt: 10, issues: 0 },
      },
      allocationFeeders: ["FDR LIVE"],
    };
    const def = lo.feederSets({ ...base, selectedFeeders: null });
    expect(def.selectionSource).toBe("allocation");
    expect(def.selectedFeeders).toEqual(["FDR LIVE"]);
    expect(def.counts).toEqual({ total: 1, assigned: 1, submissions: 1, completed: 0, pending: 0 });
    const manual = lo.feederSets({ ...base, selectedFeeders: ["FDR DONE"] });
    expect(manual.selectionSource).toBe("manual");
    expect(manual.counts.completed).toBe(1);
    expect(manual.counts.pending).toBe(0);
  });

  it("weekly completed join display, merge with allocation row, no double-count", () => {
    const fs = lo.feederSets({
      statusMap: {}, lookupNames: ["132KV KUBWA TS_33KV DAWAKI FDR_PL_PL"],
      target: 30, assigned: {},
      worked: {
        "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL":
          { names: ["Ada A"], captures: 50, cust: 40, custSubmissions: 40, dss: 0, ht: 0, lt: 10, issues: 0 },
      },
      selectedFeeders: null,
      allocationFeeders: ["132KV KUBWA TS_33KV DAWAKI FDR_PL_PL"],
      weeklyCompleted: { fileName: "week50.xlsx", uploadedAt: 1, feeders: [
        { name: "132KV KUBWA TS_ 33KV DAWAKI FDR_PL_PL", capturesTillDate: 6088 },
        { name: "132KV CENTRAL AREA TS_33KV FDR 8_M2_7A", capturesTillDate: 4578 },
      ] },
    });
    // Dawaki once (allocation + weekly merged), plus weekly-only feeder
    expect(fs.counts).toEqual({ total: 2, assigned: 1, submissions: 1, completed: 2, pending: 0 });
    const dawaki = fs.entries.find((e: any) => e.feeder.includes("DAWAKI"));
    expect(dawaki.displayStatus).toBe("Completed");
    expect(dawaki.capturesTillDate).toBe(6088);
    expect(dawaki.captures).toBe(50); // that-date work still shown
    expect(dawaki.category).toBe("enumeration");
    const weeklyOnly = fs.entries.find((e: any) => e.feeder.includes("8_M2_7A"));
    expect(weeklyOnly.enumerators).toEqual([]);
    expect(weeklyOnly.capturesTillDate).toBe(4578);
    expect(fs.weeklyTillDate).toBe(10666);
    // card renders five tiles + till-date label, no 0-counted progress
    const card = lo.renderFeederCard(
      { feeders: fs, markers: [], exportMode: false },
      { feederSet: "completed", showAll: {} });
    expect(card).toContain("Completed feeders");
    expect(card).toContain("consumer points till date");
    expect(card).toContain("4,578");
    expect(card).not.toContain("0 counted");
    expect(card).toContain("Feeder Allocation Summary");
  });

  it("weekly wiring: upload preview/apply/clear, settings path, allocation reset", () => {
    expect(moduleSrc).toContain("settings/' + key");
    expect(moduleSrc).toContain("weeklyCompletedFeeders");
    expect(moduleSrc).toContain("Upload weekly sheet");
    expect(moduleSrc).toContain("Apply import");
    expect(moduleSrc).toContain("Clear import");
    expect(moduleSrc).toContain("loWeeklyFile");
    expect(moduleSrc).toContain("Use Feeder Allocation Summary");
    expect(moduleSrc).toContain("allocationFeeders: Object.keys(worked)");
    expect(rules.rules.settings[".read"]).toBe(true);
  });
});

describe("Live Ops v20.6 — progress by status, weekly exact match", () => {
  it("completed = bar 100% only; ongoing keeps % comment; other statuses no percentage", () => {
    const done = lo.feederProgressHtml({ isCompleted: true, displayStatus: "Completed",
      weeklyCompleted: true, capturesTillDate: 55878, countedEnumerators: 0, enumerators: [] });
    expect(done).toContain('width:100%');
    expect(done).toContain(">100%<");
    expect(done).not.toContain("consumer points till date");
    expect(done).not.toContain("weekly report");
    const typedDone = lo.feederProgressHtml({ displayStatus: "Completed", countedEnumerators: 3 });
    expect(typedDone).toContain(">100%<");
    const ongoing = lo.feederProgressHtml({ displayStatus: "Ongoing", progressPct: 49,
      countedEnumerators: 41, enumerators: new Array(41) });
    expect(ongoing).toContain("49% of counted enumerator target (41 counted)");
    for (const st of ["Feeder Correction", "Underground", "Pending", "Suspended", "", "—"]) {
      const cell = lo.feederProgressHtml({ displayStatus: st, progressPct: 49,
        countedEnumerators: 41, enumerators: new Array(41) });
      expect(cell).toBe('<span class="lo-muted">—</span>');
    }
    // ongoing with nobody counted: no percentage either
    expect(lo.feederProgressHtml({ displayStatus: "Ongoing", progressPct: 0,
      countedEnumerators: 0, enumerators: [] })).toContain("—");
  });

  it("feeder card: weekly completed progress is 100% bar, till-date stays in Captures", () => {
    const fs = lo.feederSets({
      statusMap: { "FDR CORRECTION": "Feeder Correction",
        "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL": "Ongoing" },
      lookupNames: [], target: 30, assigned: {},
      worked: {
        "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL":
          { names: ["Ada A"], captures: 602, cust: 526, custSubmissions: 610, dss: 0, ht: 0, lt: 74, issues: 2 },
      },
      selectedFeeders: ["FDR CORRECTION", "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL"],
      allocationFeeders: ["132KV KUBWA TS_33KV DAWAKI FDR_PL_PL"],
      countedByFeeder: { "132KV KUBWA TS_33KV DAWAKI FDR_PL_PL": 41 },
      weeklyCompleted: { fileName: "week50.xlsx", uploadedAt: 1, feeders: [
        { name: "132KV CENTRAL AREA TS_33KV FDR 8_M2_7A", capturesTillDate: 4578 },
      ] },
    });
    const card = lo.renderFeederCard(
      { feeders: fs, markers: [], exportMode: false },
      { feederSet: "total", showAll: { feeders: true } });
    expect(card).toContain("4,578");
    expect(card).toContain("consumer points till date"); // Captures column
    expect(card).not.toContain("Completed — 4,578 consumer points till date (weekly report)");
    expect(card).toContain('width:100%');
    expect(card).toContain("of counted enumerator target (41 counted)"); // Dawaki ongoing
    expect(card).toContain("Feeder Correction");
  });

  it("weekly feeder matches existing row only on exact normalised name", () => {
    const fs = lo.feederSets({
      statusMap: {}, lookupNames: [], target: 30, assigned: {},
      worked: {
        "132KV GWAGWALADA TS_33KV FDR L36_PL_PL":
          { names: ["Ada A"], captures: 10, cust: 8, custSubmissions: 8, dss: 0, ht: 0, lt: 2, issues: 0 },
      },
      selectedFeeders: null,
      allocationFeeders: ["132KV GWAGWALADA TS_33KV FDR L36_PL_PL"],
      weeklyCompleted: { fileName: "w.xlsx", uploadedAt: 1, feeders: [
        // similar but distinct feeder: own row, never merged
        { name: "132KV GWAGWALADA TS_33KV FDR L36_L2_FD1", capturesTillDate: 100 },
        // exact normalised match (extra space): same row as allocation
        { name: "132KV GWAGWALADA TS_ 33KV FDR L36_PL_PL", capturesTillDate: 200 },
      ] },
    });
    expect(fs.entries).toHaveLength(2);
    const main = fs.entries.find((e: any) => e.feeder.endsWith("FDR L36_PL_PL"));
    expect(main.capturesTillDate).toBe(200);
    expect(main.captures).toBe(10);
    const fd1 = fs.entries.find((e: any) => e.feeder.endsWith("FD1"));
    expect(fd1.capturesTillDate).toBe(100);
    expect(fd1.captures).toBe(0);
  });
});

describe("Live Ops v20.7 — Not Connected in KPI/map, customer no, share clean, export points", () => {
  it("Customers KPI subline distinguishes approved Not Connected inside the total", () => {
    // Immanuel's 17 Dec figures: 526 = Direct 265 + Indirect 177 + NC 84 approved
    const rows = [{ group: "bss", username: "x", fullname: "X", dss: 0, ht: 0,
      cust: 526, custDirect: 265, custIndirect: 177, notConnTotal: 84,
      notConnApproved: 84, notConnPending: 0, lt: 74, issues: 2, total: 602,
      status: "present", feeder: "DAWAKI", perfExcluded: false,
      customStatus: "", customRemark: "" }];
    const htmlKpi = lo.renderKpis({ rows, target: 30, targetDays: 1 }, {});
    expect(htmlKpi).toContain("526");
    expect(htmlKpi).toContain("Direct 265 · Indirect 177 · Not Connected 84");
    // pending NC stays honest and outside the counted split
    rows[0].notConnPending = 5; rows[0].notConnTotal = 89;
    expect(lo.renderKpis({ rows, target: 30, targetDays: 1 }, {}))
      .toContain("Not Connected 84 (+5 pending approval)");
  });

  it("spool extension: customer_no + connection_status round-trip, NC identified", () => {
    const payload = { dts: ["DT1"], points: { cust: [
      [9.1, 7.37, "ada", "FDR A", "2026-12-17", "1", "B1", 0, "CUST-100", "Direct"],
      [9.101, 7.371, "ada", "FDR A", "2026-12-17", "2", "B2", 0, "CUST-101", "Not Connected"],
      [9.102, 7.372, "bola", "FDR A", "2026-12-17", "3", "B3", 0, "", "Indirect"],
    ], lt: [[9.103, 7.373, "ada", "FDR A", "2026-12-17", "4", "", 0, "", ""]] } };
    const ex = lo.extractMapPoints(payload, {});
    expect(ex.counts).toEqual({ cust: 3, lt: 1, ht: 0, issues: 0, notConn: 1 });
    expect(ex.hasPointDetail).toBe(true);
    const nc = ex.points.find((p: any) => p.notConn);
    expect(nc.customerNo).toBe("CUST-101");
    expect(nc.connStatus).toBe("Not Connected");
    expect(lo.isNotConnectedStatus("not connected")).toBe(true);
    expect(lo.isNotConnectedStatus("Direct")).toBe(false);
    // popup: DT name bold first, customer number + connection shown
    const pop = lo.pointPopupHtml({ ...nc, dtName: "Dawaki Village DT 2" });
    expect(pop).toContain("<b>Dawaki Village DT 2</b>");
    expect(pop).toContain("Customer No: <b>CUST-101</b>");
    expect(pop).toContain("Connection: Not Connected");
    // legend carries the Not Connected layer, on by default
    const card = lo.renderMapCard({ markers: [], mapPoints: ex.points,
      mapCounts: { dt: 0, points: ex.counts, lines: 3 }, mapNote: "", exportMode: false },
      { mapLayers: { dt: true, cust: true, notconn: true, lt: false, ht: false, issues: false, lines: true } });
    expect(card).toContain("Not Connected points");
    expect(card).toContain("loToggleMapLayer('notconn',this.checked)");
    // snapshot paints NC points in their own colour
    const svg = lo.staticMapSvg([], ex.points, {}).svg;
    expect(svg).toContain("#f472b6");
  });

  it("older spool without detail: points still plot, no invented customer no", () => {
    const payload = { dts: ["DT1"], points: { cust: [
      [9.1, 7.37, "ada", "FDR A", "2026-12-17", "1", "B1", 0],
    ] } };
    const ex = lo.extractMapPoints(payload, {});
    expect(ex.points).toHaveLength(1);
    expect(ex.hasPointDetail).toBe(false);
    expect(ex.counts.notConn).toBe(0);
    expect(lo.pointPopupHtml(ex.points[0])).not.toContain("Customer No");
    expect(moduleSrc).toContain("older saved points carry no customer number");
  });

  it("concentration framing hugs the cluster (tighter fence)", () => {
    const coords: any[] = [];
    for (let i = 0; i < 100; i++)
      coords.push([9.1 + (i % 10) * 0.001, 7.37 + (i % 7) * 0.001]);
    coords.push([9.35, 7.65]); // sparse eastern point inside old 1.5 fence reach
    const c = lo.concentrationBounds(coords);
    const lngSpan = c.bounds[1][1] - c.bounds[0][1];
    const latSpan = c.bounds[1][0] - c.bounds[0][0];
    expect(lngSpan).toBeLessThan(0.03); // cluster is 0.006 wide; no big empty margin
    expect(latSpan).toBeLessThan(0.03);
    expect(moduleSrc).toContain("padding: [8, 8]");
    expect(moduleSrc).toContain("zoomSnap: 0.25");
  });

  it("exported map canvas is never collapsed by mobile CSS (root cause)", () => {
    // His export had all 600 points in the payload but the canvas
    // rendered width 0: export CSS img,svg,canvas{max-width:100%}
    // against a width-less Leaflet pane.
    expect(html).toContain("#loMap .leaflet-pane canvas, .leaflet-pane canvas { max-width:none !important; }");
    expect(moduleSrc).toContain("#liveOpsRoot .lo-map .leaflet-pane canvas{max-width:none!important}");
  });

  it("share-link clean view + share button beside WhatsApp, public too", () => {
    expect(html).toContain("body.share-clean #tabNavigation");
    expect(html).toContain("body.share-clean .gis-hero-actions");
    expect(html).toContain("body.share-clean .hero-datebar");
    expect(html).toContain("applyShareClean");
    const wa = html.indexOf('id="heroWhatsAppBtn"');
    const share = html.indexOf('id="heroShareLinkBtn"');
    expect(wa).toBeGreaterThan(-1);
    expect(share).toBeGreaterThan(wa); // beside Share to WhatsApp
    expect(html).not.toContain("Only the admin can copy a share link");
    const root = readFileSync(join(__dirname, "../routes/__root.tsx"), "utf8");
    expect(root).toContain("shareClean ? null : <AppHeader />");
  });

  it("spool writer stores customer_no and connection_status", () => {
    expect(html).toContain("customer.?no");
    expect(html).toContain("connection.?status");
    const spool = readFileSync(join(__dirname, "../lib/gisSpool.ts"), "utf8");
    expect(spool).toContain("customerNo");
    expect(spool).toContain("connStatus");
  });
});

describe("Live Ops v20.8 — NC card removed, NC points, DT/DSS label", () => {
  const rows526 = [{ group: "bss", username: "x", fullname: "X", dss: 0, ht: 0,
    cust: 526, custDirect: 265, custIndirect: 177, notConnTotal: 84,
    notConnApproved: 84, notConnPending: 0, lt: 74, issues: 2, total: 602,
    status: "present", feeder: "DAWAKI", perfExcluded: false,
    customStatus: "", customRemark: "" }];

  it("no standalone Not Connected KPI card; 7 cards; DT / DSS label", () => {
    const kpi = lo.renderKpis({ rows: rows526, target: 30, targetDays: 1 }, {});
    expect(kpi).toContain("Direct 265 · Indirect 177 · Not Connected 84");
    expect((kpi.match(/class="lo-kpi"/g) || []).length).toBe(7);
    expect(kpi).not.toContain("<span>Not Connected</span>");
    expect(kpi).not.toContain("none pending");
    expect(kpi).toContain("<span>DT / DSS</span>");
    expect(kpi).not.toContain("DT / DSS poles");
    expect(kpi).toContain("<span>HT poles</span>");
    expect(kpi).toContain("<span>LT poles</span>");
    expect(moduleSrc).toContain("repeat(7,minmax(0,1fr))");
    expect(moduleSrc).not.toContain("DSS poles");
  });

  it("Not Connected matching tolerates typed variants", () => {
    for (const v of ["Not Connected", "Not connected", "NOT CONNECTED",
      " not connected ", "Not-Connected", "NOT_CONNECTED", "not  connected"]) {
      expect(lo.isNotConnectedStatus(v)).toBe(true);
    }
    for (const v of ["Direct", "Indirect", "", null, undefined, "Connected"]) {
      expect(lo.isNotConnectedStatus(v)).toBe(false);
    }
  });

  it("regenerated spool: NC points counted incl. variants, detail flags split", () => {
    const cust: any[] = [];
    for (let i = 0; i < 442; i++)
      cust.push([9.1 + i * 1e-5, 7.37, "ada", "DAWAKI", "2026-12-17",
        String(i), "B", 0, "CUST-" + i, i % 2 ? "Direct" : "Indirect"]);
    const variants = ["Not Connected", "Not connected", "NOT CONNECTED",
      "Not-Connected", " not connected "];
    for (let i = 0; i < 84; i++)
      cust.push([9.11 + i * 1e-5, 7.38, "bola", "DAWAKI", "2026-12-17",
        String(1000 + i), "B", 0, "CUST-N" + i, variants[i % variants.length]]);
    const ex = lo.extractMapPoints({ dts: ["DT1"], points: { cust } }, {});
    expect(ex.counts.cust).toBe(526);
    expect(ex.counts.notConn).toBe(84);
    expect(ex.hasCustomerNo).toBe(true);
    expect(ex.hasConnStatus).toBe(true);
    expect(ex.points.filter((p: any) => p.notConn)).toHaveLength(84);
    const card = lo.renderMapCard({ markers: [], mapPoints: ex.points,
      mapCounts: { dt: 0, points: ex.counts, lines: 0 }, mapNote: "", exportMode: false },
      { mapLayers: { dt: true, cust: true, notconn: true, lt: false, ht: false, issues: false, lines: true } });
    expect(card).toContain("Not Connected points <b>(84)</b>");
    // customer_no present but connection status absent: flags say so
    const partial = lo.extractMapPoints({ dts: [], points: { cust: [
      [9.1, 7.37, "ada", "F", "2026-12-17", "1", "B", 0, "CUST-1", ""],
    ] } }, {});
    expect(partial.hasCustomerNo).toBe(true);
    expect(partial.hasConnStatus).toBe(false);
    expect(partial.counts.notConn).toBe(0);
  });

  it("spool cache refreshes on regenerate/upload instead of serving stale points", () => {
    // Root cause of NC (0): cache was write-once per date, so a
    // regenerated date kept the pre-extension device spool.
    expect(moduleSrc).toContain("function loUploadStamp");
    expect(moduleSrc).toContain("cached.stamp === stamp");
    expect(moduleSrc).toContain("eihSpoolPoints._loWrapped");
    expect(moduleSrc).toContain("cannot be identified yet");
  });
});
