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

  it("isDirect / isIndirect match only the exact value, case-insensitive and trimmed", () => {
    expect(nc.isDirect("Direct")).toBe(true);
    expect(nc.isDirect("  DIRECT ")).toBe(true);
    expect(nc.isDirect("Indirect")).toBe(false);
    expect(nc.isDirect("")).toBe(false);
    expect(nc.isDirect(null)).toBe(false);
    expect(nc.isIndirect("Indirect")).toBe(true);
    expect(nc.isIndirect("  indirect")).toBe(true);
    expect(nc.isIndirect("Direct")).toBe(false);
    expect(nc.isIndirect("Not Connected")).toBe(false);
    expect(nc.isIndirect("")).toBe(false);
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
    // Direct / Indirect are counted separately too: blank and "Something else"
    // stay in base only, never in either part; pre-cutoff Direct still counts
    // as Direct (the breakdown is display only, the split is what is gated).
    expect(totals.get("ada")).toEqual({ base: 6, notConn: 2, direct: 2, indirect: 1 });
    expect(daily.get("ada")!.get("2026-11-30")).toEqual({ base: 2, notConn: 0, direct: 1, indirect: 0 });
    expect(daily.get("ada")!.get("2026-12-02")).toEqual({ base: 4, notConn: 2, direct: 1, indirect: 1 });
    expect(totals.get("bayo")).toEqual({ base: 0, notConn: 1, direct: 0, indirect: 0 });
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
  it.skipIf(!hasFixture)("splits the 159,637 real rows exactly: base 132,439 / Not Connected 27,198", { timeout: 60000 }, () => {
    const parsed = parseCsv(readFileSync(fixturePath, "utf8"));
    expect(parsed.length).toBe(159637);
    // Pretend every row happened on 2026-12-02 (post-cutoff) to exercise the split on real data.
    const post = nc.splitCustRows(parsed, {
      timeCol: "time", userCol: "username", connCol: "connection_status",
      startDateKey: "2026-12-01", endDateKey: "2026-12-31", toDateKey: () => "2026-12-02",
    });
    let base = 0, notConn = 0, direct = 0, indirect = 0;
    post.totals.forEach((v: { base: number; notConn: number; direct: number; indirect: number }) => { base += v.base; notConn += v.notConn; direct += v.direct; indirect += v.indirect; });
    expect(base).toBe(132439); // Direct 77,503 + Indirect 54,935 + blank 1
    expect(notConn).toBe(27198);
    expect(direct).toBe(77503);
    expect(indirect).toBe(54935);
    expect(direct + indirect + 1).toBe(base); // the 1 blank row is in base only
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
    eihNyscEnabled: true, // v20 NYSC activation; fixtures predate it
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
    expect(out.splitTotals.get("ada")).toEqual({ base: 2, notConn: 1, direct: 1, indirect: 0 });
    expect(out.splitDaily.get("ada").get("2026-11-30")).toEqual({ base: 1, notConn: 0, direct: 0, indirect: 0 });
    expect(out.splitDaily.get("ada").get("2026-12-02")).toEqual({ base: 1, notConn: 1, direct: 1, indirect: 0 });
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
      { dss: 2, ht: 1, cust: 10, notConn: 3, notConnTotal: 3, notConnApproved: 0, lt: 0, issues: 0, total: 13 });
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
    // The totals keep the total and the approved part, so the footer can
    // still show the count after approval (v18).
    expect((sb.reportResults as any).aedc.totals.notConnTotal).toBe(3);
    expect((sb.reportResults as any).aedc.totals.notConnApproved).toBe(3);
    expect((sb.reportResults as any).aedc.totals.total).toBe(16);
  });

  it("ncCustDisplay / ncCustCell / ncTotalsCustDisplay: stacked Direct/Indirect lines in small font, main number intact", () => {
    const sb = makePageSandbox();
    loadPageFns(sb, ["ncDirectIndirectLines", "ncCustDisplay", "ncTotalsCustDisplay", "ncCustCell"]);
    const ada = splitRow({ cust: 12, custBase: 12, custDirect: 8, custIndirect: 4, notConn: 5, total: 15 });
    const disp = (sb as any).ncCustDisplay(ada);
    expect(disp).toContain("12");
    expect(disp).toContain("Direct 8");
    expect(disp).toContain("Indirect 4");
    expect(disp).toContain("font-size:10px");
    expect(disp.indexOf("Direct 8")).toBeLessThan(disp.indexOf("Indirect 4"));
    // Approved part still shows, above the lines.
    const bola = splitRow({ cust: 11, custBase: 8, custDirect: 5, custIndirect: 3, notConn: 0, notConnApproved: 3, total: 14 });
    expect((sb as any).ncCustDisplay(bola)).toContain("(+3)");
    expect((sb as any).ncCustDisplay(bola)).toContain("Direct 5");
    // A 0 part is still shown, and a 0 Cust with split data shows 0, not '-'.
    const chidi = splitRow({ cust: 0, custBase: 0, custDirect: 0, custIndirect: 0, notConn: 7, total: 3 });
    const chidiDisp = (sb as any).ncCustDisplay(chidi);
    expect(chidiDisp).toContain("Direct 0");
    expect(chidiDisp).toContain("Indirect 0");
    expect(chidiDisp.startsWith("0")).toBe(true);
    // Old rows with no split data render exactly as before.
    expect((sb as any).ncCustDisplay(splitRow({ cust: 12, notConnApproved: 0 }))).toBe("12");
    expect((sb as any).ncCustDisplay({ cust: 0 })).toBe("-");
    expect((sb as any).ncDirectIndirectLines({ cust: 12 })).toBe("");
    expect((sb as any).ncDirectIndirectLines(splitRow())).toBe("");
    // Totals show the summed parts the same way.
    expect((sb as any).ncTotalsCustDisplay({ cust: 23, custDirect: 13, custIndirect: 7 })).toContain("Direct 13");
    expect((sb as any).ncTotalsCustDisplay({ cust: 23, custDirect: 13, custIndirect: 7 })).toContain("Indirect 7");
    expect((sb as any).ncTotalsCustDisplay({ cust: 23 })).toBe("23");
    // ncCustCell: the editable span holds only the main number; the lines
    // sit outside it, and the (+N) suffix is still there.
    const cell = (sb as any).ncCustCell(bola, "aedc", 0, "#bfdbfe");
    expect(cell).toContain("(+3)");
    expect(cell).toContain("Direct 5");
    expect(cell).toContain("Indirect 3");
    expect(cell).toContain(`onblur="updateFieldValue('aedc',0,'cust',this.textContent.trim())"`);
    expect(cell).toContain(">11<"); // editable span contains only the number
    sb.isAdminMode = false;
    const pub = (sb as any).ncCustCell(bola, "aedc", 0, "#bfdbfe");
    expect(pub).toContain("Direct 5");
    expect(pub).not.toContain("contenteditable");
  });

  it("ncNotConnDisplay / ncTotalsNotConnDisplay (v18): the total always shows, approved/pending underneath; Cust unchanged", () => {
    const sb = makePageSandbox();
    loadPageFns(sb, ["ncDirectIndirectLines", "ncNotConnParts", "ncNotConnLines", "ncNotConnDisplay", "ncTotalsNotConnDisplay", "ncCustDisplay", "ncNotConnCell"]);
    const fns = sb as any;
    // Partly approved: total 8 as the main number, both parts underneath.
    const ada = splitRow({ cust: 12, custBase: 9, notConn: 5, notConnApproved: 3, notConnTotal: 8, total: 15 });
    expect(fns.ncNotConnParts(ada)).toEqual({ total: 8, approved: 3, pending: 5 });
    const adaDisp = fns.ncNotConnDisplay(ada);
    expect(adaDisp).toContain(">8<");
    expect(adaDisp).toContain("✓ 3 approved");
    expect(adaDisp).toContain("5 pending");
    expect(adaDisp.indexOf(">8<")).toBeLessThan(adaDisp.indexOf("✓ 3 approved"));
    // Fully approved: total still shows, only the approved line underneath.
    const bola = splitRow({ cust: 11, custBase: 8, notConn: 0, notConnApproved: 3, notConnTotal: 3, total: 14 });
    const bolaDisp = fns.ncNotConnDisplay(bola);
    expect(bolaDisp).toContain(">3<");
    expect(bolaDisp).toContain("✓ 3 approved");
    expect(bolaDisp).not.toContain("pending");
    // Nothing approved: total with only the pending line underneath.
    const chidi = splitRow({ cust: 0, custBase: 0, notConn: 7, notConnApproved: 0, notConnTotal: 7, total: 3 });
    const chidiDisp = fns.ncNotConnDisplay(chidi);
    expect(chidiDisp).toContain(">7<");
    expect(chidiDisp).toContain("7 pending");
    expect(chidiDisp).not.toContain("approved");
    // No Not Connected at all: '-' as before.
    expect(fns.ncNotConnDisplay({ cust: 10 })).toBe("-");
    // Old rows without notConnTotal fall back to pending + approved (same total).
    expect(fns.ncNotConnParts({ notConn: 5, notConnApproved: 3 })).toEqual({ total: 8, approved: 3, pending: 5 });
    // The cell keeps the Approve / Revoke button logic: Approve while
    // pending, Revoke once everything is approved, none when empty.
    expect(fns.ncNotConnCell(ada, "aedc", 0, "#bfdbfe")).toContain("ncApprovePerson('aedc',0)");
    expect(fns.ncNotConnCell(ada, "aedc", 0, "#bfdbfe")).toContain(">8<");
    expect(fns.ncNotConnCell(bola, "aedc", 0, "#bfdbfe")).toContain("ncRevokePerson('aedc',0)");
    expect(fns.ncNotConnCell({ cust: 10 }, "aedc", 0, "#bfdbfe")).not.toContain("ncApprovePerson");
    expect(fns.ncNotConnCell({ cust: 10 }, "aedc", 0, "#bfdbfe")).not.toContain("ncRevokePerson");
    // Footer / Grand Total Summary: total + approved + pending, never empty.
    expect(fns.ncTotalsNotConnDisplay({ notConn: 12, notConnTotal: 15, notConnApproved: 3 })).toContain("15");
    expect(fns.ncTotalsNotConnDisplay({ notConn: 12, notConnTotal: 15, notConnApproved: 3 })).toContain("✓ 3 approved");
    expect(fns.ncTotalsNotConnDisplay({ notConn: 12, notConnTotal: 15, notConnApproved: 3 })).toContain("12 pending");
    expect(fns.ncTotalsNotConnDisplay({ notConn: 0, notConnTotal: 3, notConnApproved: 3 })).toContain("3");
    expect(fns.ncTotalsNotConnDisplay({ notConn: 0, notConnTotal: 3, notConnApproved: 3 })).toContain("✓ 3 approved");
    expect(fns.ncTotalsNotConnDisplay({ notConn: 0, notConnTotal: 3, notConnApproved: 3 })).not.toContain("pending");
    expect(fns.ncTotalsNotConnDisplay({ notConn: 0, notConnTotal: 0, notConnApproved: 0 })).toBe("0");
    // Old totals without notConnTotal fall back the same way.
    expect(fns.ncTotalsNotConnDisplay({ notConn: 5, notConnApproved: 3 })).toContain("8");
    // Cust cell is untouched by this change: "11 (+3)" exactly as before.
    expect(fns.ncCustDisplay(bola)).toContain("11");
    expect(fns.ncCustDisplay(bola)).toContain("(+3)");
    // v18.1: narrow + quiet — one line each, in the same muted small-text
    // colour as the Direct / Indirect lines; never green / amber / brown.
    expect(adaDisp).not.toContain("#15803d");
    expect(adaDisp).not.toContain("#b45309");
    expect(adaDisp).not.toContain("#92400e");
    expect(adaDisp).toContain("color:#64748b");
    expect(adaDisp).toContain("✓ 3 approved</span><br>");
    const adaFoot = fns.ncTotalsNotConnDisplay({ notConn: 12, notConnTotal: 15, notConnApproved: 3 });
    expect(adaFoot).toContain("✓ 3 approved<br>12 pending");
    expect(adaFoot).not.toContain("(✓ 3 approved");
    expect(adaFoot).not.toContain("#15803d");
    expect(adaFoot).not.toContain("#b45309");
  });

  it("v18.1: the Not Connected header looks like the Cust header — no amber background or brown text in any table header", () => {
    expect(html).not.toContain('style="background:#fffbeb;color:#92400e;font-size:10px;line-height:1.2;"');
    expect(html).not.toContain("background: #fffbeb; color: #92400e;font-size:10px;line-height:1.2;");
    // The heading itself is unchanged (two small lines, tooltip kept).
    expect(html).toContain("Not<br>Connected");
    expect(html).toContain("Not Connected captures — from 1 Dec 2026 these only count in Cust / Total once a supervisor approves them");
    // The cells carry only a faint lighter tint, never amber.
    expect(html).not.toContain('style="background:#fffbeb;color:#92400e;"');
    expect(html).toContain("background:rgba(255,255,255,0.35)");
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

  it("renderLegacyDashboardTable (Classic): Cust shows Direct/Indirect stacked under the number, footer sums them", () => {
    document.body.innerHTML = '<table><tbody id="dashboardAedcBody"></tbody><tfoot id="dashboardAedcFoot"></tfoot></table>';
    const rowA = splitRow({ cust: 12, custBase: 12, custDirect: 8, custIndirect: 4, notConn: 5, notConnApproved: 0, notConnTotal: 5, notConnByDate: { "2026-12-02": 5 }, total: 15 });
    const rowB = splitRow({ username: "bola", fullname: "Bola B", cust: 11, custBase: 8, custDirect: 5, custIndirect: 3, notConn: 0, notConnApproved: 3, notConnTotal: 3, notConnByDate: { "2026-12-02": 3 }, total: 14 });
    const sb = makePageSandbox({
      reportResults: {
        dateKey: "2026-12-02", endDateKey: "2026-12-02", isDateRange: false,
        aedc: { results: [rowA, rowB], totals: { dss: 5, ht: 2, cust: 23, custDirect: 13, custIndirect: 7, notConn: 5, lt: 0, issues: 0, total: 29 }, provisionalResults: [] },
        bss: { results: [], totals: {}, provisionalResults: [] },
        nysc: { results: [], totals: {}, provisionalResults: [] },
      },
      buildFeederCell: () => "—",
    });
    loadPageFns(sb, ["perfColor", "perfExpectedDays", "perfPct", "perfRowTarget", "perfOutcomeLabel", "perfAutoRemark", "buildRemarkCell", "buildRemarkCellEditable", "buildStatusCellWithOverride",
      "makeEditableCell", "ncDirectIndirectLines", "ncCustDisplay", "ncTotalsCustDisplay", "ncNotConnParts", "ncNotConnLines", "ncNotConnDisplay", "ncTotalsNotConnDisplay", "ncCustCell", "ncNotConnCell", "renderLegacyDashboardTable"]);
    (sb as any).renderLegacyDashboardTable("aedc");
    const body = document.getElementById("dashboardAedcBody")!.innerHTML;
    const foot = document.getElementById("dashboardAedcFoot")!.innerHTML;
    expect(body).toContain("Direct 8");
    expect(body).toContain("Indirect 4");
    expect(body).toContain("Direct 5");
    expect(body).toContain("Indirect 3");
    expect(body).toContain("(+3)");
    // Footer: Cust 23 with summed Direct 13 / Indirect 7.
    expect(foot).toContain("Direct 13");
    expect(foot).toContain("Indirect 7");
    // A row with no split data shows no breakdown lines.
    const sb2 = makePageSandbox({
      reportResults: {
        dateKey: "2026-12-02", endDateKey: "2026-12-02", isDateRange: false,
        aedc: { results: [splitRow()], totals: { dss: 2, ht: 1, cust: 10, notConn: 3, lt: 0, issues: 0, total: 13 }, provisionalResults: [] },
        bss: { results: [], totals: {}, provisionalResults: [] },
        nysc: { results: [], totals: {}, provisionalResults: [] },
      },
      buildFeederCell: () => "—",
    });
    loadPageFns(sb2, ["perfColor", "perfExpectedDays", "perfPct", "perfRowTarget", "perfOutcomeLabel", "perfAutoRemark", "buildRemarkCell", "buildRemarkCellEditable", "buildStatusCellWithOverride",
      "makeEditableCell", "ncDirectIndirectLines", "ncCustDisplay", "ncTotalsCustDisplay", "ncNotConnParts", "ncNotConnLines", "ncNotConnDisplay", "ncTotalsNotConnDisplay", "ncCustCell", "ncNotConnCell", "renderLegacyDashboardTable"]);
    (sb2 as any).renderLegacyDashboardTable("aedc");
    const oldBody = document.getElementById("dashboardAedcBody")!.innerHTML;
    expect(oldBody).not.toContain("Direct");
    expect(oldBody).not.toContain("Indirect");
    expect(oldBody).not.toContain("(+"); // no (+N) suffix without approvals
  });

  it("renderLegacyDashboardTable (Classic): Cust shows 12 (+3), Not Conn. has the admin Approve button, footer adds up", () => {
    document.body.innerHTML = '<table><tbody id="dashboardAedcBody"></tbody><tfoot id="dashboardAedcFoot"></tfoot></table>';
    const rowA = splitRow({ cust: 12, custBase: 9, notConn: 5, notConnApproved: 3, notConnTotal: 8, notConnByDate: { "2026-12-02": 5, "2026-12-03": 3 }, total: 15 });
    const sb = makePageSandbox({
      reportResults: {
        dateKey: "2026-12-02", endDateKey: "2026-12-02", isDateRange: false,
        aedc: { results: [rowA], totals: { dss: 2, ht: 1, cust: 12, notConn: 5, notConnTotal: 8, notConnApproved: 3, lt: 0, issues: 0, total: 15 }, provisionalResults: [] },
        bss: { results: [], totals: {}, provisionalResults: [] },
        nysc: { results: [], totals: {}, provisionalResults: [] },
      },
      buildFeederCell: () => "—",
    });
    loadPageFns(sb, ["perfColor", "perfExpectedDays", "perfPct", "perfRowTarget", "perfOutcomeLabel", "perfAutoRemark", "buildRemarkCell", "buildRemarkCellEditable", "buildStatusCellWithOverride",
      "makeEditableCell", "ncDirectIndirectLines", "ncCustDisplay", "ncTotalsCustDisplay", "ncNotConnParts", "ncNotConnLines", "ncNotConnDisplay", "ncTotalsNotConnDisplay", "ncCustCell", "ncNotConnCell", "renderLegacyDashboardTable"]);
    (sb as any).renderLegacyDashboardTable("aedc");
    const body = document.getElementById("dashboardAedcBody")!.innerHTML;
    const foot = document.getElementById("dashboardAedcFoot")!.innerHTML;
    expect(body).toContain("(+3)");
    expect(body).toContain("ncApprovePerson('aedc',0)");
    expect(body).toContain("Not Connected pending review and approval by supervisor");
    expect(body).toContain("15 ✓"); // Status uses the effective total (15 of 30)
    expect(body).toContain("(50%)");
    // v18: the Not Conn. cell shows the TOTAL (8), with approved/pending underneath.
    expect(body).toContain(">8<");
    expect(body).toContain("✓ 3 approved");
    expect(body).toContain("5 pending");
    expect(foot).toContain(">12<"); // Cust total
    expect(foot).toContain(">8 <span"); // Not Connected total (not just the 5 pending)
    expect(foot).toContain("✓ 3 approved");
    expect(foot).toContain("5 pending");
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
    loadPageFns(sb, ["ccNyscOn", "ccActiveGroups", "ccRem", "ccStatusOv", "ccRowKey", "ccTarget", "ccRange", "ccFeeder", "ccRows", "ccView", "ccKpis", "ccAttendance", "ccNcPending", "ccDirectIndirectLines", "ccCustFooterCell", "ccNotConnTotalOf", "ccNotConnCell", "ccNotConnFooterCell", "shortFeederName", "ccTable"]);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    // The sub-heading is stacked: "Not" over "Connected".
    expect(out).toContain("Not<br>Connected");
    expect(out).not.toContain("Not Conn.");
    expect(out).toContain("(+3)");
    expect(out).toContain("Not Connected pending review and approval by supervisor");
    // v18: the Not Conn. cell shows the TOTAL (8), with approved/pending underneath — and the Grand Total line does the same.
    expect(out).toContain(">8<");
    expect(out).toContain("✓ 3 approved");
    expect(out).toContain("5 pending");
    expect(out).toContain("Not Connected 8 (✓ 3 approved · 5 pending)"); // grand total line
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
    // The split column is a shared "Customer" heading in every table, and
    // the second sub-heading is stacked "Not" over "Connected" in small font.
    expect(html.match(/>Customer<\/th>/g)!.length).toBeGreaterThanOrEqual(7);
    expect(html).toContain("Not<br>Connected");
  });
});
