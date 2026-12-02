import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const htmlPath = join(__dirname, "../../public/legacy/index.html");
const html = readFileSync(htmlPath, "utf8");
const modulePath = join(__dirname, "../../public/legacy/not-connected.js");
const moduleSrc = readFileSync(modulePath, "utf8");

/** Load public/legacy/not-connected.js the way the page does (window.EihNotConn). */
function loadModule(): any {
  const sandbox: any = { console, module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(moduleSrc, sandbox);
  return sandbox.module.exports;
}
const nc = loadModule();

/** Extract a top-level `function NAME(...) { ... }` from the legacy page source. */
function extractFn(src: string, name: string): string {
  let start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in index.html`);
  if (src.slice(Math.max(0, start - 6), start) === "async ") start -= 6; // keep `async` for async functions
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

/** YYYY-MM-DD from an ISO string or an MM/DD/YYYY cell value (fixture format). */
const toDateKeyStub = (v: unknown) => {
  const s = String(v == null ? "" : v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return "";
};

const row = (username: string, time: string, connection_status: string) => ({ username, time, connection_status });

describe("Not Connected split — pure module (public/legacy/not-connected.js)", () => {
  it("isNotConnected matches only the exact value, case-insensitive and trimmed", () => {
    expect(nc.isNotConnected("Not Connected")).toBe(true);
    expect(nc.isNotConnected("  not connected ")).toBe(true);
    expect(nc.isNotConnected("NOT CONNECTED")).toBe(true);
    expect(nc.isNotConnected("Direct")).toBe(false);
    expect(nc.isNotConnected("Indirect")).toBe(false);
    expect(nc.isNotConnected("")).toBe(false);
    expect(nc.isNotConnected(null)).toBe(false);
    expect(nc.isNotConnected("Not Connected ")).toBe(true);
    expect(nc.isNotConnected("Not-Connected")).toBe(false);
  });

  it("isSplitDate applies from 2026-12-01 onward only", () => {
    expect(nc.isSplitDate("2026-11-30")).toBe(false);
    expect(nc.isSplitDate("2026-12-01")).toBe(true);
    expect(nc.isSplitDate("2026-12-02")).toBe(true);
    expect(nc.isSplitDate("2025-06-15")).toBe(false);
  });

  it("splitCustRows: Direct/Indirect/blank count in base, Not Connected separated, only from the cutoff", () => {
    const rows = [
      row("ada", "2026-12-02T09:00:00", "Direct"),
      row("ada", "2026-12-02T10:00:00", "Indirect"),
      row("ada", "2026-12-02T11:00:00", "Not Connected"),
      row("ada", "2026-12-02T12:00:00", "not connected"),
      row("ada", "2026-12-02T13:00:00", ""),
      row("ada", "2026-12-02T14:00:00", "Something else"),
      row("ada", "2026-11-30T09:00:00", "Not Connected"),
      row("ada", "2026-11-30T10:00:00", "Direct"),
      row("bayo", "2026-12-02T09:00:00", "Not Connected"),
      row("bayo", "2026-12-05T09:00:00", "Direct"), // outside range
      row("", "2026-12-02T09:00:00", "Direct"), // no username
      row("ada", "garbage", "Direct"), // no parseable date
    ];
    const { totals, daily } = nc.splitCustRows(rows, {
      timeCol: "time", userCol: "username", connCol: "connection_status",
      startDateKey: "2026-11-30", endDateKey: "2026-12-02", toDateKey: toDateKeyStub,
    });
    // ada: 2026-11-30 → both rows base (pre-cutoff, even the Not Connected one);
    // 2026-12-02 → Direct + Indirect + blank + other = 4 base, 2 Not Connected.
    expect(totals.get("ada")).toEqual({ base: 6, notConn: 2 });
    expect(daily.get("ada")!.get("2026-11-30")).toEqual({ base: 2, notConn: 0 });
    expect(daily.get("ada")!.get("2026-12-02")).toEqual({ base: 4, notConn: 2 });
    expect(totals.get("bayo")).toEqual({ base: 0, notConn: 1 });
    expect(totals.has("")).toBe(false);
  });

  it("deriveCustFields: approved adds back, unapproved never counts, approval capped at what exists", () => {
    const byDate = { "2026-12-02": 4, "2026-12-03": 2 };
    expect(nc.deriveCustFields("ada", 10, byDate, {})).toEqual(
      { cust: 10, custBase: 10, notConnTotal: 6, notConnApproved: 0, notConn: 6 });
    expect(nc.deriveCustFields("ada", 10, byDate, { "ada::2026-12-02": 4 })).toEqual(
      { cust: 14, custBase: 10, notConnTotal: 6, notConnApproved: 4, notConn: 2 });
    // Approving more than the date has caps at what exists; other people's approvals don't leak in.
    expect(nc.deriveCustFields("ada", 10, byDate, { "ada::2026-12-02": 99, "bayo::2026-12-03": 2 })).toEqual(
      { cust: 14, custBase: 10, notConnTotal: 6, notConnApproved: 4, notConn: 2 });
    // Pre-cutoff dates never appear in notConnByDate, so they are unaffected.
    expect(nc.deriveCustFields("ada", 10, {}, { "ada::2026-11-30": 5 })).toEqual(
      { cust: 10, custBase: 10, notConnTotal: 0, notConnApproved: 0, notConn: 0 });
  });

  it("pendingRemarkText is the supervisor sentence only while something is pending", () => {
    expect(nc.pendingRemarkText(3)).toBe("Not Connected pending review and approval by supervisor");
    expect(nc.pendingRemarkText(0)).toBe("");
    expect(nc.pendingRemarkText(undefined)).toBe("");
  });

  it("approvals survive a Firebase round-trip, even with awkward usernames", () => {
    const map = { "ada.osei::2026-12-02": 4, "bayo_1::2026-12-03": 2, "chi::2026-12-02": 0 };
    const records = nc.approvalsToRecords(map);
    expect(records).toEqual([
      { u: "ada.osei", d: "2026-12-02", n: 4 },
      { u: "bayo_1", d: "2026-12-03", n: 2 },
    ]);
    expect(nc.approvalsFromRecords(records)).toEqual({
      "ada.osei::2026-12-02": 4,
      "bayo_1::2026-12-03": 2,
    });
    // Firebase's numeric-key object form of an array restores the same way.
    expect(nc.approvalsFromRecords({ "0": records[0], "1": records[1] })).toEqual({
      "ada.osei::2026-12-02": 4,
      "bayo_1::2026-12-03": 2,
    });
    expect(nc.approvalsFromRecords(null)).toEqual({});
    expect(nc.approvalsFromRecords(undefined)).toEqual({});
  });
});

/** Minimal CSV parser (handles quoted fields with commas / doubled quotes). */
function parseCsv(text: string): Record<string, string>[] {
  const clean = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let cur: string[] = [], field = "", inQ = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQ) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { cur.push(field); field = ""; }
    else if (ch === "\n") { cur.push(field); field = ""; rows.push(cur); cur = []; }
    else if (ch === "\r") { /* skip */ }
    else field += ch;
  }
  if (field !== "" || cur.length) { cur.push(field); rows.push(cur); }
  const [head, ...body] = rows;
  return body.filter((r) => r.length >= head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

const fixturePath = join(process.env.HOME || "", "workspace/user/files/customer_enumeration_MERGED_0_fte6.csv");
const hasFixture = existsSync(fixturePath);

describe("Not Connected split — real fixture (customer_enumeration_MERGED_0_fte6.csv)", () => {
  it.skipIf(!hasFixture)("splits the 159,637 real rows exactly: base 132,439 / Not Connected 27,198", () => {
    const parsed = parseCsv(readFileSync(fixturePath, "utf8"));
    expect(parsed.length).toBe(159637);
    // Pretend every row happened on 2026-12-02 (post-cutoff) to exercise the split on real data.
    const post = nc.splitCustRows(parsed, {
      timeCol: "time", userCol: "username", connCol: "connection_status",
      startDateKey: "2026-12-01", endDateKey: "2026-12-31", toDateKey: () => "2026-12-02",
    });
    let base = 0, notConn = 0;
    post.totals.forEach((v: { base: number; notConn: number }) => { base += v.base; notConn += v.notConn; });
    expect(base).toBe(132439); // Direct 77,503 + Indirect 54,935 + blank 1
    expect(notConn).toBe(27198);
    expect(base + notConn).toBe(159637);
    // Spot-check named users from the file's first rows: Celetine Akor has
    // Not Connected rows; and some user has only Direct/Indirect rows.
    expect(post.totals.get("celetine_akor").notConn).toBeGreaterThan(0);
    expect(post.totals.get("damilare_oladipo").base).toBeGreaterThan(0);
    let allDirect: string | null = null;
    post.totals.forEach((v: { base: number; notConn: number }, k: string) => {
      if (v.notConn === 0 && v.base > 0 && !allDirect) allDirect = k;
    });
    expect(allDirect).not.toBeNull();
    // Same rows on a pre-cutoff date: everything counts in base, nothing is separated.
    const pre = nc.splitCustRows(parsed, {
      timeCol: "time", userCol: "username", connCol: "connection_status",
      startDateKey: "2026-11-01", endDateKey: "2026-11-30", toDateKey: () => "2026-11-30",
    });
    let preBase = 0, preNc = 0;
    pre.totals.forEach((v: { base: number; notConn: number }) => { preBase += v.base; preNc += v.notConn; });
    expect(preBase).toBe(159637);
    expect(preNc).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Page-level tests: run the real legacy functions (extracted verbatim from
// public/legacy/index.html) in a vm sandbox, like command-center.test.ts.
// ---------------------------------------------------------------------------

function makePageSandbox(overrides: Record<string, unknown> = {}) {
  const sandbox: Record<string, unknown> = {
    console,
    document,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    EihNotConn: nc,
    escapeHtml: escapeHtmlFn,
    toLocalDateKey: toDateKeyStub,
    dateFormatHint: null,
    detectDateFormatForRows: () => null,
    isAdminMode: true,
    remarksData: {},
    notConnApprovals: {},
    reportResults: { dateKey: "2026-12-02", endDateKey: "2026-12-02", isDateRange: false },
    fvSessionOverrides: {},
    getTopFeeder: () => "",
    showStatus: () => {},
    ...overrides,
  };
  sandbox.perfOv = (username: string) => (sandbox.remarksData as Record<string, any>)[username] || {};
  sandbox.perfDailyTarget = () => 30;
  vm.createContext(sandbox);
  return sandbox;
}

function loadPageFns(sb: Record<string, unknown>, names: string[]) {
  for (const name of names) vm.runInContext(extractFn(html, name), sb);
}

const splitRow = (over: Record<string, unknown> = {}) => ({
  username: "ada", fullname: "Ada A", dss: 2, ht: 1,
  cust: 10, custBase: 10, notConnByDate: { "2026-12-02": 3 }, notConn: 3, notConnApproved: 0, notConnTotal: 3,
  lt: 0, issues: 0, total: 13, status: "present",
  excuseRemark: "", excuseApproval: "pending", zeroRemark: "", savedFeeder: "", ...over,
});

describe("Not Connected split — legacy page functions (public/legacy/index.html)", () => {
  it("processCustSheet (page) splits the same way as the module", () => {
    const sb = makePageSandbox();
    loadPageFns(sb, ["processDataSheet", "processCustSheet"]);
    const rows = [
      row("ada", "2026-12-02T09:00:00", "Direct"),
      row("ada", "2026-12-02T10:00:00", "Not Connected"),
      row("ada", "2026-11-30T09:00:00", "Not Connected"),
    ];
    const out = (sb as any).processCustSheet(rows, new Date("2026-11-30"), new Date("2026-12-02"));
    expect(out.splitTotals.get("ada")).toEqual({ base: 2, notConn: 1 });
    expect(out.splitDaily.get("ada").get("2026-11-30")).toEqual({ base: 1, notConn: 0 });
    expect(out.splitDaily.get("ada").get("2026-12-02")).toEqual({ base: 1, notConn: 1 });
    // The old all-rows totals are still there for any other consumer.
    expect(out.totals.get("ada")).toBe(3);
  });

  it("ncApplyToRow / ncRecomputeAllRows: effective Cust and group totals follow approvals", () => {
    const sb = makePageSandbox({
      reportResults: {
        dateKey: "2026-12-02", endDateKey: "2026-12-02", isDateRange: false,
        aedc: { results: [splitRow()], totals: {} },
        bss: { results: [], totals: {} },
        nysc: { results: [], totals: {} },
      },
    });
    loadPageFns(sb, ["ncBackfillRow", "ncApplyToRow", "ncRecalcGroupTotals", "ncRecomputeAllRows"]);
    (sb as any).ncRecomputeAllRows();
    let r = (sb.reportResults as any).aedc.results[0];
    expect(r.cust).toBe(10);
    expect(r.notConn).toBe(3);
    expect(r.total).toBe(13);
    expect((sb.reportResults as any).aedc.totals).toEqual(
      { dss: 2, ht: 1, cust: 10, notConn: 3, lt: 0, issues: 0, total: 13 });
    // Approve → Cust 13, pending 0, totals follow.
    (sb.notConnApprovals as Record<string, number>)["ada::2026-12-02"] = 3;
    (sb as any).ncRecomputeAllRows();
    r = (sb.reportResults as any).aedc.results[0];
    expect(r.cust).toBe(13);
    expect(r.notConn).toBe(0);
    expect(r.notConnApproved).toBe(3);
    expect(r.total).toBe(16);
    expect((sb.reportResults as any).aedc.totals.cust).toBe(13);
    expect((sb.reportResults as any).aedc.totals.notConn).toBe(0);
    expect((sb.reportResults as any).aedc.totals.total).toBe(16);
  });

  it("ncBackfillRow keeps pre-change saved rows counting exactly as before", () => {
    const sb = makePageSandbox();
    loadPageFns(sb, ["ncBackfillRow", "ncApplyToRow"]);
    const old = { username: "ada", dss: 2, ht: 1, cust: 10, lt: 0, issues: 0, total: 13, status: "present" };
    (sb as any).ncApplyToRow(old);
    expect(old).toMatchObject({ cust: 10, custBase: 10, notConn: 0, notConnApproved: 0, total: 13 });
  });

  it("ncApprovePerson / ncRevokePerson: approve adds to Cust/Total, revoke takes it back (admin only)", async () => {
    let dashboardCalls = 0, persistCalls = 0;
    const sb = makePageSandbox({
      reportResults: {
        dateKey: "2026-12-02", endDateKey: "2026-12-03", isDateRange: true,
        aedc: { results: [splitRow({ notConnByDate: { "2026-12-02": 3, "2026-12-03": 2 }, notConn: 5, notConnTotal: 5, cust: 10, total: 13 })], totals: {} },
        bss: { results: [], totals: {} },
        nysc: { results: [], totals: {} },
      },
      updateDashboard: () => { dashboardCalls++; },
      ncPersistApprovals: async () => { persistCalls++; },
    });
    loadPageFns(sb, ["ncBackfillRow", "ncApplyToRow", "ncRecalcGroupTotals", "ncSetPersonApproval", "ncApprovePerson", "ncRevokePerson"]);
    await (sb as any).ncApprovePerson("aedc", 0);
    let r = (sb.reportResults as any).aedc.results[0];
    expect(r.cust).toBe(15);
    expect(r.notConn).toBe(0);
    expect(r.notConnApproved).toBe(5);
    expect(r.total).toBe(18);
    expect(sb.notConnApprovals).toEqual({ "ada::2026-12-02": 3, "ada::2026-12-03": 2 });
    expect(dashboardCalls).toBe(1);
    expect(persistCalls).toBe(1);
    await (sb as any).ncRevokePerson("aedc", 0);
    r = (sb.reportResults as any).aedc.results[0];
    expect(r.cust).toBe(10);
    expect(r.notConn).toBe(5);
    expect(r.total).toBe(13);
    expect(sb.notConnApprovals).toEqual({});
    // Non-admin: nothing happens.
    sb.isAdminMode = false;
    await (sb as any).ncApprovePerson("aedc", 0);
    expect((sb.reportResults as any).aedc.results[0].cust).toBe(10);
    expect(dashboardCalls).toBe(2);
  });

  it("buildRemarkCellEditable appends the pending remark to a manual remark, never duplicates it, and drops it after approval", () => {
    const sb = makePageSandbox({
      remarksData: { ada: { customRemark: "On RPU task", customStatus: "" } },
    });
    loadPageFns(sb, ["perfColor", "perfExpectedDays", "perfPct", "perfRowTarget", "perfOutcomeLabel", "perfAutoRemark", "buildRemarkCell", "buildRemarkCellEditable"]);
    // perfOutcomeLabel / perfRowTarget helpers used by perfAutoRemark.
    const r = splitRow();
    const once = (sb as any).buildRemarkCellEditable(r, "aedc", 0, "#bfdbfe");
    expect(once).toContain("On RPU task");
    expect(once).toContain("Not Connected pending review and approval by supervisor");
    // Rendered twice (re-render), the sentence still appears exactly once.
    const twice = (sb as any).buildRemarkCellEditable(r, "aedc", 0, "#bfdbfe");
    expect(twice.match(/Not Connected pending review and approval by supervisor/g)).toHaveLength(1);
    // After approval there is nothing pending, so the sentence is gone but the manual remark stays.
    const approved = splitRow({ cust: 13, notConn: 0, notConnApproved: 3, total: 16 });
    const after = (sb as any).buildRemarkCellEditable(approved, "aedc", 0, "#bfdbfe");
    expect(after).toContain("On RPU task");
    expect(after).not.toContain("Not Connected pending");
    // Public (non-admin) view shows it too.
    sb.isAdminMode = false;
    const pub = (sb as any).buildRemarkCellEditable(r, "aedc", 0, "#bfdbfe");
    expect(pub).toContain("Not Connected pending review and approval by supervisor");
  });

  it("renderLegacyDashboardTable (Classic): Cust shows 12 (+3), Not Conn. has the admin Approve button, footer adds up", () => {
    document.body.innerHTML = '<table><tbody id="dashboardAedcBody"></tbody><tfoot id="dashboardAedcFoot"></tfoot></table>';
    const rowA = splitRow({ cust: 12, custBase: 9, notConn: 5, notConnApproved: 3, notConnTotal: 8, notConnByDate: { "2026-12-02": 5, "2026-12-03": 3 }, total: 15 });
    const sb = makePageSandbox({
      reportResults: {
        dateKey: "2026-12-02", endDateKey: "2026-12-02", isDateRange: false,
        aedc: { results: [rowA], totals: { dss: 2, ht: 1, cust: 12, notConn: 5, lt: 0, issues: 0, total: 15 }, provisionalResults: [] },
        bss: { results: [], totals: {}, provisionalResults: [] },
        nysc: { results: [], totals: {}, provisionalResults: [] },
      },
      buildFeederCell: () => "—",
    });
    loadPageFns(sb, ["perfColor", "perfExpectedDays", "perfPct", "perfRowTarget", "perfOutcomeLabel", "perfAutoRemark", "buildRemarkCell", "buildRemarkCellEditable", "buildStatusCellWithOverride",
      "makeEditableCell", "ncCustDisplay", "ncCustCell", "ncNotConnCell", "renderLegacyDashboardTable"]);
    (sb as any).renderLegacyDashboardTable("aedc");
    const body = document.getElementById("dashboardAedcBody")!.innerHTML;
    const foot = document.getElementById("dashboardAedcFoot")!.innerHTML;
    expect(body).toContain("(+3)");
    expect(body).toContain("ncApprovePerson('aedc',0)");
    expect(body).toContain("Not Connected pending review and approval by supervisor");
    expect(body).toContain("15 ✓"); // Status uses the effective total (15 of 30)
    expect(body).toContain("(50%)");
    expect(foot).toContain(">12<"); // Cust total
    expect(foot).toContain(">5<"); // Not Connected total
    expect(foot).toContain(">15<"); // Grand total
    // Public view: same numbers, no Approve button, status as one badge.
    sb.isAdminMode = false;
    (sb as any).renderLegacyDashboardTable("aedc");
    const pubBody = document.getElementById("dashboardAedcBody")!.innerHTML;
    expect(pubBody).toContain("(+3)");
    expect(pubBody).toContain("15 ✓ (50%)");
    expect(pubBody).not.toContain("ncApprovePerson");
    expect(pubBody).toContain("Not Connected pending review and approval by supervisor");
  });

  it("ccTable: Not Conn. column, Cust (+approved), pending remark, and a Not Connected KPI", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = makePageSandbox({
      reportResults: {
        dateKey: "2026-12-02", endDateKey: "2026-12-02", isDateRange: false,
        aedc: { results: [splitRow({ cust: 12, custBase: 9, notConn: 5, notConnApproved: 3, notConnTotal: 8, total: 15 })] },
        bss: { results: [] },
        nysc: { results: [] },
      },
      ccG: "ALL", ccST: "", ccQv: "", ccSel: null,
      CC_GR: ["aedc", "bss", "nysc"], CC_GN: { aedc: "AEDC", bss: "BSS", nysc: "NYSC" },
      NC_PENDING_REMARK: nc.NOT_CONN_PENDING_REMARK,
    });
    sb.ccE = (v: unknown) => escapeHtmlFn(String(v == null ? "" : v));
    loadPageFns(sb, ["ccRem", "ccStatusOv", "ccRowKey", "ccTarget", "ccRange", "ccFeeder", "ccRows", "ccView", "ccKpis", "ccAttendance", "ccNcPending", "ccTable"]);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    expect(out).toContain("Not Conn.");
    expect(out).toContain("(+3)");
    expect(out).toContain("Not Connected pending review and approval by supervisor");
    expect(out).toContain("Not Connected 5"); // grand total line
    expect(out).toContain("Customers 12");
    (sb as any).ccKpis();
    const cards = [...document.querySelectorAll("#ccKpis .kpi")].map((el) => el.textContent);
    expect(cards[cards.length - 1]).toContain("Not Connected");
    expect(cards[cards.length - 1]).toContain("5");
  });
});

describe("Not Connected split — wiring in public/legacy/index.html", () => {
  it("loads the module, has the admin approvals entry point, and exports the split", () => {
    expect(html).toContain('<script src="not-connected.js"></script>');
    expect(html).toContain("openNcApprovalsModal()");
    expect(html).toContain('id="ncApprovalsModal"');
    expect(html).toContain("Not Connected (pending)");
    expect(html).toContain("Not Connected (approved)");
    expect(html).toContain("notConnApprovals: ");
    // The pending sentence is the same literal in the module and in the
    // Command Center script (which is embedded into exports verbatim).
    expect(html).toContain(nc.NOT_CONN_PENDING_REMARK);
    // The split column is a shared "Customer" heading in every table.
    expect(html.match(/>Customer<\/th>/g)!.length).toBeGreaterThanOrEqual(7);
    expect(html).toContain("Not Conn.");
  });
});
