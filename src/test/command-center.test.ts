import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const htmlPath = join(__dirname, "../../public/legacy/index.html");
const html = readFileSync(htmlPath, "utf8");

/** Extract a top-level `function NAME(...) { ... }` from the legacy page source. */
function extractFn(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in index.html`);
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

function makeSandbox(overrides: Record<string, unknown> = {}) {
  const sandbox: Record<string, unknown> = {
    console,
    document,
    requestAnimationFrame: (cb: FrameRequestCallback) => { cb(0); return 0; },
    remarksData: {},
    feederCompletionStatus: {},
    perfOv: (username: string) => (sandbox.remarksData as Record<string, any>)[username] || {},
    perfDailyTarget: () => 30,
    reportResults: { dateKey: "2026-11-29", endDateKey: "2026-11-29" },
    ccG: "ALL",
    ccST: "",
    ccQv: "",
    ccSel: null,
    CC_GR: ["aedc", "bss", "nysc"],
    CC_GN: { aedc: "AEDC", bss: "BSS", nysc: "NYSC" },
    fvSessionOverrides: {},
    getTopFeeder: () => "",
    // v20: NYSC activation defaults OFF in the app; these fixtures were
    // written for the all-groups Command Centre, so enable it here.
    eihNyscEnabled: true,
    ...overrides,
  };
  // escapeHtml stub (same escaping as the export stub in the page).
  sandbox.escapeHtml = (s: unknown) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
  // ccE is a const arrow in the page, not a function declaration — define it the same way here.
  sandbox.ccE = (v: unknown) => (sandbox.escapeHtml as (s: unknown) => string)(String(v == null ? "" : v));
  vm.createContext(sandbox);
  // NC_PENDING_REMARK is a const in the page (not a function declaration) — take it verbatim too.
  const ncConst = html.match(/const NC_PENDING_REMARK = '[^']*';/);
  if (!ncConst) throw new Error("NC_PENDING_REMARK not found in index.html");
  vm.runInContext(ncConst[0], sandbox);
  // Helpers + the functions under test, taken verbatim from the page.
  for (const name of ["ccNyscOn", "ccActiveGroups", "ccRem", "ccStatusOv", "ccRowKey", "ccTarget", "ccRange", "ccFeeder", "ccRows", "ccView", "ccKpis", "ccAttendance", "ccTable", "ccNcPending", "ccFeederStatus", "ccFeederBadge", "ccDirectIndirectLines", "ccCustFooterCell", "ccNotConnTotalOf", "ccNotConnCell", "ccNotConnFooterCell"]) {
    vm.runInContext(extractFn(html, name), sandbox);
  }
  // shortFeederName is called by ccTable (and renderFeederNetwork) — take
  // the ccScript copy, which wins in the live page (defined after the main
  // script's identical copy), so the sandbox runs the real code.
  const ccScript = html.match(/<script id="ccScript">([\s\S]*?)<\/script>/)?.[1];
  if (!ccScript) throw new Error("ccScript not found in index.html");
  vm.runInContext(extractFn(ccScript, "shortFeederName"), sandbox);
  return sandbox;
}

const presentZero = {
  username: "rpu1",
  fullname: "Ada RPU",
  dss: 0, ht: 0, cust: 0, lt: 0, issues: 0, total: 0, status: "present",
  excuseRemark: "", excuseApproval: "", zeroRemark: "",
};
const presentMet = {
  username: "top1",
  fullname: "Bola Top",
  dss: 20, ht: 10, cust: 5, lt: 0, issues: 0, total: 35, status: "present",
  excuseRemark: "", excuseApproval: "", zeroRemark: "",
};
const presentBelow = {
  username: "low1",
  fullname: "Chidi Low",
  dss: 5, ht: 0, cust: 0, lt: 0, issues: 0, total: 5, status: "present",
  excuseRemark: "", excuseApproval: "", zeroRemark: "",
};

function withRows(sb: Record<string, unknown>, rows: unknown[]) {
  (sb.reportResults as Record<string, unknown>).aedc = { results: rows };
  (sb.reportResults as Record<string, unknown>).bss = { results: [] };
  (sb.reportResults as Record<string, unknown>).nysc = { results: [] };
}

describe("Command Center custom status (public/legacy/index.html)", () => {
  it("ccStatusOv reads the row, remarksData, and perfOv — blank means no override", () => {
    const sb = makeSandbox();
    expect((sb as any).ccStatusOv({ username: "x" })).toBe("");
    expect((sb as any).ccStatusOv({ username: "x", customStatus: "  On RPU task  " })).toBe("On RPU task");
    (sb.remarksData as Record<string, any>).rpu1 = { customStatus: "Office duty", customRemark: "RPU duty" };
    expect((sb as any).ccStatusOv({ username: "rpu1" })).toBe("Office duty");
    expect((sb as any).ccRem({ username: "rpu1" })).toBe("RPU duty");
    expect((sb as any).ccRowKey({ ...presentZero, username: "plain1" }, 30)).toBe("below");
    expect((sb as any).ccRowKey({ ...presentZero }, 30)).toBe("off");
    expect((sb as any).ccRowKey({ ...presentMet }, 30)).toBe("met");
    expect((sb as any).ccRowKey({ ...presentBelow }, 30)).toBe("below");
    expect((sb as any).ccRowKey({ ...presentBelow, status: "absent" }, 30)).toBe("off");
  });

  it("ccTable shows the manual custom status, not '0 ✓ (0%)', and Remark shows the manual remark", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = makeSandbox();
    (sb.remarksData as Record<string, any>).rpu1 = { customStatus: "On RPU task", customRemark: "RPU duty" };
    withRows(sb, [presentZero, presentMet, presentBelow]);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    expect(out).toContain("On RPU task");
    expect(out).not.toContain("0 ✓ (0%)");
    expect(out).toContain("RPU duty");
    expect(out).toContain("35 ✓ (117%)");
    // The special-duty row is classified 'off', so the Below filter must not include it.
    sb.ccST = "below";
    (sb as any).ccTable();
    const below = document.getElementById("ccTbl")!.innerHTML;
    expect(below).toContain("Chidi Low");
    expect(below).not.toContain("Ada RPU");
    sb.ccST = "off";
    (sb as any).ccTable();
    const off = document.getElementById("ccTbl")!.innerHTML;
    expect(off).toContain("Ada RPU");
  });

  it("blank custom status restores the automatic status", () => {
    document.body.innerHTML = '<div id="ccTbl"></div>';
    const sb = makeSandbox();
    (sb.remarksData as Record<string, any>).rpu1 = { customStatus: "   ", customRemark: "" };
    withRows(sb, [presentZero]);
    (sb as any).ccTable();
    expect(document.getElementById("ccTbl")!.innerHTML).toContain("0 ✓ (0%)");
  });

  it("ccAttendance chip shows the custom status instead of 'zero entries'", () => {
    document.body.innerHTML = '<div id="ccAttT"></div><div id="ccCh"></div>';
    const sb = makeSandbox();
    (sb.remarksData as Record<string, any>).rpu1 = { customStatus: "On RPU task", customRemark: "RPU duty" };
    withRows(sb, [presentZero]);
    (sb as any).ccAttendance();
    const chips = document.getElementById("ccCh")!.innerHTML;
    expect(chips).toContain("On RPU task");
    expect(chips).not.toContain("zero entries");
  });

  it("ccKpis does not count a special-duty row as Met target", () => {
    document.body.innerHTML = '<div id="ccKpis"></div>';
    const sb = makeSandbox();
    const big = { ...presentMet, total: 40, dss: 40 };
    (sb.remarksData as Record<string, any>).top1 = { customStatus: "On RPU task" };
    withRows(sb, [big]);
    (sb as any).ccKpis();
    // Met target KPI is the 5th card; with the only high scorer on special duty it must be 0.
    const cards = [...document.querySelectorAll("#ccKpis .kpi b")].map((b) => b.textContent);
    expect(cards[4]).toBe("0");
  });

  it("export rows carry customStatus, and the light theme is darkened with visible borders", () => {
    expect(html).toContain("customStatus: ccStatusOv(r)");
    // Light theme: background clearly darker than the old #eef2fb, stronger borders.
    expect(html).toContain('--bg:#d3dbf0');
    expect(html).toContain('--ln:#aebbe8');
    expect(html).toContain('--cc-cardln:#aab8e6');
    expect(html).toContain('background-color:#d3dbf0!important');
    expect(html).toContain('#dashboardCapture[data-cc-theme="light"] #ccRoot .card{background:#ffffff');
    expect(html).toContain('#dashboardCapture[data-cc-theme="light"] #ccRoot th{border-bottom:2px solid var(--ln)');
    expect(html).toContain('#dashboardCapture[data-cc-theme="light"] #ccRoot .bd.cs{background:#e0e7ff;color:#3730a3}');
    // Dark / ocean / sunset themes untouched.
    expect(html).toContain('#dashboardCapture.cc-on[data-cc-theme="ocean"]{--bg:#1d6fa3');
    expect(html).toContain('#dashboardCapture.cc-on[data-cc-theme="sunset"]{--bg:#9a4571');
  });
});

describe("Command Center Not Connected in dark theme + feeder status (v9)", () => {
  // v8 fixture, dashboard date 1 Dec 2026: Adaeze Cust 12 + 5 pending, Total 26;
  // Bola 8 + 3 approved = 11 (+3), Total 17; Chidi Cust 0 + 7 pending, Total 3.
  const ncRows = [
    { username: "ada1", fullname: "Adaeze Okonkwo", dss: 3, ht: 4, cust: 12, notConn: 5, notConnApproved: 0, lt: 6, issues: 1, total: 26, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
    { username: "bola1", fullname: "Bola Adeyemi", dss: 2, ht: 1, cust: 11, notConn: 0, notConnApproved: 3, lt: 3, issues: 0, total: 17, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
    { username: "chidi1", fullname: "Chidi Eze", dss: 1, ht: 0, cust: 0, notConn: 7, notConnApproved: 0, lt: 2, issues: 0, total: 3, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
  ];
  const feederByUser: Record<string, string> = {
    ada1: "132KV KATAMPE 1 TS_33KV JABI FDR",
    bola1: "132KV KUKWABA TS_33KV FDR L31",
    chidi1: "",
  };
  function ncSandbox() {
    const sb = makeSandbox({ getTopFeeder: (u: string) => feederByUser[u] || "" });
    (sb.feederCompletionStatus as Record<string, string>)["132KV KATAMPE 1 TS_33KV JABI FDR"] = "Completed";
    (sb.feederCompletionStatus as Record<string, string>)["132KV KUKWABA TS_33KV FDR L31"] = "Ongoing";
    return sb;
  }

  it("ccTable header groups Cust and Not Conn. under one Customer heading, like Classic", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = ncSandbox();
    withRows(sb, ncRows);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    expect(out).toContain('<th colspan="2">Customer</th>');
    expect(out).toContain("<th>Cust</th>");
    // The second sub-heading is stacked: "Not" over "Connected", small font.
    expect(out).toContain("Not<br>Connected");
    // The other headings span both header rows.
    expect(out).toContain('<th rowspan="2">S/N</th>');
    expect(out).toContain('<th rowspan="2">Remark</th>');
    // Footer still lines up: Cust 23, Not Conn. total 15 (✓ 3 approved · 12 pending), Total 46.
    expect(out).toContain('<td class="n">23</td>');
    expect(out).toContain('>15 <span');
    expect(out).toContain("✓ 3 approved");
    expect(out).toContain("12 pending");
    expect(out).toContain('<td class="n">46</td>');
  });

  it("ccTable shows pending Not Conn. counts, the approved (+n) part and the pending remark — with no hardcoded dark-amber colours", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = ncSandbox();
    withRows(sb, ncRows);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    expect(out).toContain("(+3)");
    expect(out).toContain("Not Connected pending review and approval by supervisor");
    // v18: each Not Conn. cell shows its TOTAL, with approved/pending underneath.
    const adaRow = out.split("</tr>").find((r) => r.includes("Adaeze Okonkwo"))!;
    expect(adaRow).toContain(">5<span");
    expect(adaRow).toContain("5 pending");
    expect(adaRow).not.toContain("approved");
    const bolaRow = out.split("</tr>").find((r) => r.includes("Bola Adeyemi"))!;
    expect(bolaRow).toContain(">3<span");
    expect(bolaRow).toContain("✓ 3 approved");
    expect(bolaRow).not.toContain("pending");
    const chidiRow = out.split("</tr>").find((r) => r.includes("Chidi Eze"))!;
    expect(chidiRow).toContain(">7<span");
    expect(chidiRow).toContain("7 pending");
    // Theme-aware colours only: no hardcoded dark-brown/amber that vanishes on the dark theme.
    for (const bad of ["#92400e", "#b45309", "#d97706", "#15803d"]) expect(out).not.toContain(bad);
    expect(out).toContain("color:var(--wa)");
    expect(out).toContain("color:var(--ok)");
    // v18.1: the Not Connected header has no amber colour of its own — it looks like the Cust header next to it.
    expect(out).not.toContain("color:var(--wa);font-size:10px");
    // Attendance chips are theme-aware too.
    (sb as any).ccAttendance();
    const chips = document.getElementById("ccCh")!.innerHTML;
    for (const bad of ["#92400e", "#b45309", "#d97706"]) expect(chips).not.toContain(bad);
  });

  it("ccTable shows the feeder Ongoing/Completed badge from Classic, and none where no status is set", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = ncSandbox();
    withRows(sb, ncRows);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    expect(out).toContain("Completed");
    expect(out).toContain("Ongoing");
    expect(out).toContain('class="bd ok">Completed<');
    expect(out).toContain('class="bd su">Ongoing<');
    // Chidi has no feeder and no status: his row must not carry a badge.
    const chidiRow = out.split("</tr>").find((r) => r.includes("Chidi Eze"))!;
    expect(chidiRow).not.toContain("bd ok");
    expect(chidiRow).not.toContain("bd su");
    // Suspended / Pending / custom text map to the matching badge classes.
    expect((sb as any).ccFeederBadge("x")).toBe("");
    (sb.feederCompletionStatus as Record<string, string>).x = "Suspended";
    expect((sb as any).ccFeederBadge("x")).toContain('class="bd ab">Suspended<');
    (sb.feederCompletionStatus as Record<string, string>).x = "Pending";
    expect((sb as any).ccFeederBadge("x")).toContain('class="bd no">Pending<');
    (sb.feederCompletionStatus as Record<string, string>).x = "On hold";
    expect((sb as any).ccFeederBadge("x")).toContain('class="bd cs">On hold<');
  });

  it("ccTable shows feeder names shortened after 33KV, with the full name on hover (v13, display only)", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = ncSandbox();
    withRows(sb, ncRows);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    // "132KV KATAMPE 1 TS_33KV JABI FDR" -> "JABI FDR"; "132KV KUKWABA TS_33KV FDR L31" -> "FDR L31".
    expect(out).toContain("⚡ JABI FDR");
    expect(out).toContain("⚡ FDR L31");
    expect(out).toContain('title="132KV KATAMPE 1 TS_33KV JABI FDR"');
    expect(out).toContain('title="132KV KUKWABA TS_33KV FDR L31"');
    // Full names appear only in the hover title, never as visible cell text.
    expect(out).not.toContain("⚡ 132KV KATAMPE");
    expect(out).not.toContain("⚡ 132KV KUKWABA");
    // The status lookup still used the FULL name: badges are present.
    expect(out).toContain('class="bd ok">Completed<');
    expect(out).toContain('class="bd su">Ongoing<');
  });

  it("ccFeederStatus reads the exported Command Center payload, and the export carries feeder statuses", () => {
    const sb = makeSandbox();
    (sb as any).window = { CC_EXPORT: { fcs: { "Feeder X": "Suspended" } } };
    expect((sb as any).ccFeederStatus("Feeder X")).toBe("Suspended");
    expect((sb as any).ccFeederStatus("Feeder Y")).toBe("");
    expect(html).toContain("fcs,");
    expect(html).toContain("window.CC_EXPORT.fcs");
  });
});

describe("Command Center Not Connected total always shows (v18)", () => {
  // Same 1 Dec 2026 fixture, with notConnTotal carried like the live rows:
  // Adaeze 5 pending, Bola 3 approved, Chidi 7 pending — total 15.
  const totRows = [
    { username: "ada1", fullname: "Adaeze Okonkwo", dss: 3, ht: 4, cust: 12, notConn: 5, notConnApproved: 0, notConnTotal: 5, lt: 6, issues: 1, total: 26, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
    { username: "bola1", fullname: "Bola Adeyemi", dss: 2, ht: 1, cust: 11, notConn: 0, notConnApproved: 3, notConnTotal: 3, lt: 3, issues: 0, total: 17, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
    { username: "chidi1", fullname: "Chidi Eze", dss: 1, ht: 0, cust: 0, notConn: 7, notConnApproved: 0, notConnTotal: 7, lt: 2, issues: 0, total: 3, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
  ];

  it("ccNotConnCell / ccNotConnFooterCell: total first, approved/pending underneath, '-' only when empty", () => {
    const sb = makeSandbox();
    const fns = sb as any;
    // Partly approved: total 8, both parts underneath.
    expect(fns.ccNotConnTotalOf({ notConn: 5, notConnApproved: 3, notConnTotal: 8 })).toBe(8);
    const ada = fns.ccNotConnCell({ notConn: 5, notConnApproved: 3, notConnTotal: 8 });
    expect(ada.startsWith("8<span")).toBe(true);
    expect(ada).toContain("✓ 3 approved");
    expect(ada).toContain("5 pending");
    // Fully approved: total still shows, only the approved line.
    const bola = fns.ccNotConnCell({ notConn: 0, notConnApproved: 3, notConnTotal: 3 });
    expect(bola.startsWith("3<span")).toBe(true);
    expect(bola).toContain("✓ 3 approved");
    expect(bola).not.toContain("pending");
    // Nothing approved: total with only the pending line.
    const chidi = fns.ccNotConnCell({ notConn: 7, notConnApproved: 0, notConnTotal: 7 });
    expect(chidi.startsWith("7<span")).toBe(true);
    expect(chidi).toContain("7 pending");
    expect(chidi).not.toContain("approved");
    // No Not Connected at all, and old rows without notConnTotal.
    expect(fns.ccNotConnCell({ cust: 10 })).toBe("-");
    expect(fns.ccNotConnTotalOf({ notConn: 5, notConnApproved: 3 })).toBe(8);
    // Footer sums the same way; '0' with no split when there is nothing.
    expect(fns.ccNotConnFooterCell(totRows)).toContain("15");
    expect(fns.ccNotConnFooterCell(totRows)).toContain("✓ 3 approved");
    expect(fns.ccNotConnFooterCell(totRows)).toContain("12 pending");
    expect(fns.ccNotConnFooterCell([{ notConn: 0, notConnApproved: 3, notConnTotal: 3 }])).toContain("3");
    expect(fns.ccNotConnFooterCell([{ notConn: 0, notConnApproved: 3, notConnTotal: 3 }])).not.toContain("pending");
    expect(fns.ccNotConnFooterCell([])).toBe("0");
    // Theme-aware colours only — no hardcoded colours in the new cells.
    for (const bad of ["#92400e", "#b45309", "#d97706", "#15803d"]) {
      expect(ada).not.toContain(bad);
      expect(fns.ccNotConnFooterCell(totRows)).not.toContain(bad);
    }
    // v18.1: muted small text only (var(--mu)), and the footer split is stacked, not one combined line.
    expect(ada).toContain("color:var(--mu)");
    expect(ada).not.toContain("var(--ok)");
    expect(ada).not.toContain("var(--wa)");
    const foot = fns.ccNotConnFooterCell(totRows);
    expect(foot).toContain("✓ 3 approved<br>12 pending");
    expect(foot).not.toContain("(✓ 3 approved");
  });

  it("ccTable footer and Grand Total line show the total + approved + pending; Cust unchanged; remark only while pending", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = makeSandbox();
    withRows(sb, totRows);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    // Row cells: totals 5 / 3 / 7 with the split underneath.
    const adaRow = out.split("</tr>").find((r) => r.includes("Adaeze Okonkwo"))!;
    expect(adaRow).toContain(">5<span");
    expect(adaRow).toContain("5 pending");
    const bolaRow = out.split("</tr>").find((r) => r.includes("Bola Adeyemi"))!;
    expect(bolaRow).toContain(">3<span");
    expect(bolaRow).toContain("✓ 3 approved");
    expect(bolaRow).not.toContain("pending");
    const chidiRow = out.split("</tr>").find((r) => r.includes("Chidi Eze"))!;
    expect(chidiRow).toContain(">7<span");
    expect(chidiRow).toContain("7 pending");
    // Cust cell is exactly as before: 12, 11 (+3), 0.
    expect(bolaRow).toContain("11");
    expect(bolaRow).toContain("(+3)");
    // Footer: Not Conn. total 15 with the split; Grand Total line the same.
    expect(out).toContain(">15 <span");
    expect(out).toContain("Not Connected 15 (✓ 3 approved · 12 pending)");
    expect(out).toContain("Customers 23");
    // The pending remark shows for Adaeze and Chidi only — Bola's remark has none.
    expect(adaRow).toContain("Not Connected pending review and approval by supervisor");
    expect(chidiRow).toContain("Not Connected pending review and approval by supervisor");
    expect(bolaRow).not.toContain("Not Connected pending");
    // The KPI still reports the pending count (5 + 7 = 12) — it is the
    // "needs attention" number, not a table cell, so it is unchanged.
    (sb as any).ccKpis();
    const cards = [...document.querySelectorAll("#ccKpis .kpi")].map((el) => el.textContent);
    expect(cards[cards.length - 1]).toContain("Not Connected");
    expect(cards[cards.length - 1]).toContain("12");
  });
});

describe("Command Center Christmas themes (v13)", () => {
  // The Command Center CSS is the `CC_CSS` template literal in the page; the
  // export embeds it verbatim, so whatever is in CC_CSS travels to the export.
  const ccCssStart = html.indexOf("const CC_CSS = `");
  const ccCssEnd = html.indexOf("\n`;", ccCssStart);
  const ccCss = html.slice(ccCssStart, ccCssEnd);
  const ccScriptStart = html.indexOf('<script id="ccScript">');
  const ccScript = html.slice(ccScriptStart);

  it("both Christmas themes are in the picker, Christmas first, and the old themes are still there", () => {
    expect(html).toContain('<option value="christmas"');
    expect(html).toContain('🎄 Christmas');
    expect(html).toContain('<option value="christmas-light"');
    expect(html).toContain('❄️ Christmas Light');
    expect(html.indexOf('<option value="christmas"')).toBeLessThan(html.indexOf('<option value="dark"'));
    expect(html.indexOf('<option value="christmas-light"')).toBeLessThan(html.indexOf('<option value="dark"'));
    for (const v of ["dark", "light", "ocean", "sunset"]) expect(html).toContain(`<option value="${v}"`);
  });

  it("Christmas is the default theme, and it persists the same way the other themes do", () => {
    expect(html).toContain("const CC_THEMES = { dark: 1, light: 1, ocean: 1, sunset: 1, christmas: 1, 'christmas-light': 1 }");
    expect(html).toContain("let ccTheme = 'christmas';");
    expect(html).toContain("localStorage.getItem('eih_cc_theme') || 'christmas'");
    expect(html).toContain("getAttribute('data-cc-theme') || 'christmas'");
    // Switching back still works: an unknown stored value falls back to dark, not Christmas.
    expect(html).toContain("if (!CC_THEMES[t]) t = 'dark'; ccTheme = t;");
    expect(html).toContain("localStorage.setItem('eih_cc_theme', t)");
  });

  it("both themes define their variables, hero and page background in CC_CSS", () => {
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="christmas"]{--bg:#07130b');
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="christmas-light"]{--bg:#e9f2ec');
    // Christmas is the rich dark one; Christmas Light is the snowy pale one with deep-green text.
    expect(ccCss).toContain('--tx:#f0fdf4');
    expect(ccCss).toContain('--tx:#14532d');
    // Gold accent on the dark theme, readable amber for Not Connected on the light one.
    expect(ccCss).toContain('--ac:#fbbf24');
    expect(ccCss).toContain('--wa:#b45309');
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="christmas"] .gis-hero{background:');
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="christmas-light"] .gis-hero{background:');
    // The header-band rule sets the hero background with !important, so the Christmas hero needs it too.
    expect(ccCss).toContain('#07130b!important');
    expect(ccCss).toContain('#92400e 100%)!important');
    expect(ccCss).toContain('body.cc-mode[data-cc-theme="christmas"]{background-color:#07130b');
    expect(ccCss).toContain('body.cc-mode[data-cc-theme="christmas-light"]{background-color:#e9f2ec');
    // The light theme keeps the readable badge/card/table treatment from the plain Light theme.
    expect(ccCss).toContain('#dashboardCapture[data-cc-theme="christmas-light"] #ccRoot .bd.ok{background:#dcfce7;color:#166534}');
    expect(ccCss).toContain('#dashboardCapture[data-cc-theme="christmas-light"] #ccRoot .card{background:#ffffff');
    expect(ccCss).toContain('#dashboardCapture[data-cc-theme="christmas-light"] #ccRoot th{border-bottom:2px solid var(--ln)');
    // The old themes are untouched.
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="ocean"]{--bg:#1d6fa3');
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="sunset"]{--bg:#9a4571');
  });

  it("the tree, lights and fireworks markup sits inside #dashboardCapture, so the export clone carries it", () => {
    const capture = html.indexOf('id="dashboardCapture"');
    const legacy = html.indexOf("<!-- ===== LEGACY MODE CONTENT ===== -->");
    for (const marker of ['class="cc-xmas-tree"', 'class="cc-xmas-lights"', 'id="ccXmasFw"']) {
      const at = html.indexOf(marker);
      expect(at).toBeGreaterThan(capture);
      expect(at).toBeLessThan(legacy);
    }
    // The tree is drawn SVG shapes inside the #ccBg background svg, behind the nodes.
    const bg = html.indexOf('id="ccBg"');
    const tree = html.indexOf('class="cc-xmas-tree"');
    expect(tree).toBeGreaterThan(bg);
    expect(tree).toBeLessThan(html.indexOf("</svg>", bg));
    expect(html).toContain('<polygon class="xst"');
    expect(html).toContain('<rect class="xtk"');
    // The lights are a string of bulbs across the top of the hero.
    const hero = html.indexOf('id="gisHero"');
    const lights = html.indexOf('class="cc-xmas-lights"');
    expect(lights).toBeGreaterThan(hero);
    expect((html.match(/class="cc-bulb"/g) || []).length).toBeGreaterThanOrEqual(20);
    // The fireworks canvas is a direct child of #dashboardCapture, exempt from the CC hide rule.
    expect(html).toContain('#dashboardCapture.cc-on>:not(.gis-hero):not(#ccRoot):not(#ccBg):not(#ccXmasFw){display:none!important}');
  });

  it("the decoration CSS lives in CC_CSS and is self-contained (no external URLs anywhere in it)", () => {
    for (const sel of ["#ccXmasFw", ".cc-xmas-lights", ".cc-bulb", "@keyframes ccBulbGlow", "#ccBg .cc-xmas-tree", "@keyframes ccOrnTwinkle"]) {
      expect(ccCss).toContain(sel);
    }
    // Lights glow in a loop with staggered delays; ornaments twinkle; fireworks never cover text.
    expect(ccCss).toContain("animation:ccBulbGlow 1.6s ease-in-out infinite");
    expect(ccCss).toContain("animation-delay:.4s");
    expect(ccCss).toContain("#ccXmasFw{display:none;position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:0;opacity:.55}");
    // The tree only shows on the Christmas themes, never on Dark/Light/Ocean/Sunset.
    expect(ccCss).toContain('#ccBg .cc-xmas-tree{display:none}');
    expect(ccCss).toContain('#dashboardCapture[data-cc-theme="christmas"] #ccBg .cc-xmas-tree{display:block');
    expect(ccCss).toContain('#dashboardCapture[data-cc-theme="christmas-light"] #ccBg .cc-xmas-tree{display:block');
    // Self-contained: no external asset references in the Command Center CSS or the decoration markup.
    expect(ccCss).not.toMatch(/https?:\/\//);
    expect(ccCss).not.toContain("url(");
    expect(ccCss).not.toContain("<image");
    const deco = html.slice(html.indexOf('class="cc-xmas-tree"'), html.indexOf('class="cc-xmas-tree"') + 1200);
    expect(deco).not.toMatch(/https?:\/\//);
    expect(deco).not.toContain("<image");
  });

  it("the fireworks loop is in ccScript, starts on a Christmas theme and stops on any other", () => {
    expect(ccScript).toContain("function ccXmasFwStart()");
    expect(ccScript).toContain("function ccXmasFwStop()");
    expect(ccScript).toContain("function ccXmasFwApply()");
    expect(ccScript).toContain("ccXmasFwApply();");
    // Random bursts, looping forever, festive colours only.
    expect(ccScript).toContain("Math.random() * 0.84");
    expect(ccScript).toContain("requestAnimationFrame(tick)");
    expect(ccScript).toContain("setTimeout(loop, 600 + Math.random() * 900)");
    expect(ccScript).toContain("'#ff5b5b', '#4ade80', '#fbbf24', '#60a5fa', '#f472b6', '#ffffff'");
    expect(ccScript).toContain("const on = ccTheme === 'christmas' || ccTheme === 'christmas-light'");
    // The export embeds the whole ccScript, so the fireworks animate in the exported HTML too.
    expect(html).toContain("document.getElementById('ccScript').textContent");
    expect(html).toContain("<style>${exportCSS}${activeView === 'cc' && typeof CC_CSS==='string' ? CC_CSS : '' }${loCss}</style>".replace(" }","}"));
    // The export builder strips chart canvases but keeps both fireworks canvases.
    expect(html).toContain("clone.querySelectorAll('canvas:not(#ccXmasFw):not(#ccNetFw)')");
  });

  it("ccSetTheme applies a Christmas theme to the capture, the body and the picker, and falls back for unknown values", () => {
    document.body.innerHTML = '<div id="dashboardCapture" class="cc-on" data-cc-theme="dark"></div>'
      + '<select id="ccThemeSel"><option value="dark">Dark</option><option value="christmas">Christmas</option><option value="christmas-light">Christmas Light</option></select>';
    const sb = makeSandbox({
      window: { innerWidth: 1280, innerHeight: 800, addEventListener: () => {} },
      localStorage: { getItem: () => null, setItem: () => {} },
    });
    const themes = html.match(/const CC_THEMES = \{[^}]*\};/);
    if (!themes) throw new Error("CC_THEMES not found in index.html");
    vm.runInContext(themes[0], sb);
    const fwState = html.match(/let ccFwRAF = 0, ccFwTimer = 0, ccFwParts = \[\], ccFwCtx = null, ccFwResizeBound = false;/);
    if (!fwState) throw new Error("fireworks state not found in index.html");
    vm.runInContext(fwState[0], sb);
    // ccSetTheme also applies the network fireworks (v14) — load their state + functions too.
    const netFwState = html.match(/let ccNetFwRAF = 0, ccNetFwTimer = 0, ccNetFwParts = \[\], ccNetFwCtx = null;/);
    if (!netFwState) throw new Error("network fireworks state not found in index.html");
    vm.runInContext(netFwState[0], sb);
    vm.runInContext("let ccTheme = 'dark';", sb);
    for (const name of ["ccXmasFwStop", "ccXmasFwStart", "ccXmasFwApply", "ccNetFwStop", "ccNetFwStart", "ccNetFwApply", "ccSetTheme"]) {
      vm.runInContext(extractFn(html, name), sb);
    }
    (sb as any).ccSetTheme("christmas");
    expect(document.getElementById("dashboardCapture")!.getAttribute("data-cc-theme")).toBe("christmas");
    expect((document.getElementById("ccThemeSel") as HTMLSelectElement).value).toBe("christmas");
    (sb as any).ccSetTheme("christmas-light");
    expect(document.getElementById("dashboardCapture")!.getAttribute("data-cc-theme")).toBe("christmas-light");
    (sb as any).ccSetTheme("nope");
    expect(document.getElementById("dashboardCapture")!.getAttribute("data-cc-theme")).toBe("dark");
  });

  it("v14: the network card carries its own corner-fireworks canvas in a wrapper, never inside #ccNet", () => {
    // The canvas must be a sibling of #ccNet (inside .cc-net-wrap), so
    // renderFeederNetwork's net.innerHTML = svg can never wipe it.
    expect(ccScript).toContain('<div class="cc-net-wrap"><div id="ccNet"></div><canvas id="ccNetFw" aria-hidden="true"></canvas></div>');
    const card = ccScript.indexOf("Feeder network · tap a node to filter");
    const canvas = ccScript.indexOf('id="ccNetFw"');
    expect(canvas).toBeGreaterThan(card);
    expect(ccScript.indexOf('<div id="ccNet"></div>', card)).toBeLessThan(canvas);
    // The wrapper is the canvas's parent, so it tracks the card's size.
    expect(ccScript).toContain("const wrap = cv.parentElement");
  });

  it("v14: the network fireworks CSS shows the canvas only on Christmas themes, behind the svg, never blocking taps", () => {
    expect(ccCss).toContain("#ccRoot .cc-net-wrap{position:relative;flex:1;display:flex;min-width:0;min-height:0}");
    expect(ccCss).toContain('#ccNetFw{display:none;position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0;');
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="christmas"] #ccNetFw');
    expect(ccCss).toContain('#dashboardCapture.cc-on[data-cc-theme="christmas-light"] #ccNetFw{display:block}');
    // The canvas is BEHIND the network svg, and the svg background goes
    // transparent on the Christmas themes so bursts show through the empty
    // corners — nodes and labels always paint on top.
    expect(ccCss).toContain("#ccRoot #ccNet{position:relative;z-index:1}");
    expect(ccCss).toContain('#dashboardCapture[data-cc-theme="christmas"] #ccRoot #ccNet svg');
    expect(ccCss).toContain('#dashboardCapture[data-cc-theme="christmas-light"] #ccRoot #ccNet svg{background:transparent}');
    // No such rule for the plain themes: Dark/Light/Ocean/Sunset stay clean.
    expect(ccCss).not.toContain('#dashboardCapture[data-cc-theme="dark"] #ccRoot #ccNet svg');
    expect(ccCss).not.toContain('#dashboardCapture[data-cc-theme="light"] #ccRoot #ccNet svg');
  });

  it("v14: the network fireworks loop bursts only in corners/edges, starts on Christmas, stops off it", () => {
    expect(ccScript).toContain("function ccNetFwStart()");
    expect(ccScript).toContain("function ccNetFwStop()");
    expect(ccScript).toContain("function ccNetFwApply()");
    // Corner + mid-edge spots only — nothing aimed at the middle.
    expect(ccScript).toContain("const SPOTS = [[0.05, 0.07], [0.95, 0.07], [0.05, 0.93], [0.95, 0.93], [0.02, 0.5], [0.98, 0.5]]");
    expect(ccScript).toContain("setTimeout(loop, 900 + Math.random() * 1200)");
    expect(ccScript).toContain("requestAnimationFrame(tick)");
    // Same festive colours as the main fireworks.
    expect(ccScript).toContain("'#ff5b5b', '#4ade80', '#fbbf24', '#60a5fa', '#f472b6', '#ffffff'");
    // ccSetTheme applies the network fireworks alongside the main ones…
    const setTheme = extractFn(html, "ccSetTheme");
    expect(setTheme).toContain("ccXmasFwApply();");
    expect(setTheme).toContain("ccNetFwApply();");
    // …and every ccRenderAll re-binds the loop to the freshly rendered
    // canvas, so a re-render can never leave it drawing on a detached node.
    expect(extractFn(html, "ccRenderAll")).toContain("ccNetFwApply();");
    // …and leaving the Command Center pauses the network loop.
    const applyMode = extractFn(html, "ccApplyMode");
    expect(applyMode).toContain("ccNetFwStop()");
    // The export keeps the network canvas, and the export embeds the whole
    // ccScript, so the loop animates in the exported HTML too.
    expect(html).toContain("clone.querySelectorAll('canvas:not(#ccXmasFw):not(#ccNetFw)')");
    expect(html).toContain("document.getElementById('ccScript').textContent");
  });

  it("v14: the network loop really runs corner-only, and a node tap still reaches ccPick with the overlay present", () => {
    document.body.innerHTML = '<div id="dashboardCapture" class="cc-on" data-cc-theme="dark">'
      + '<div class="card cc-fill"><h2>Feeder network</h2><div class="cc-net-wrap">'
      + '<div id="ccNet"><svg class="cc-svg"><g class="nd" data-f="132KV KATAMPE 1 TS_33KV JABI FDR" onclick="ccPick(this.dataset.f)"><circle r="20"></circle><text>JABI FDR</text></g></svg></div>'
      + '<canvas id="ccNetFw" aria-hidden="true"></canvas></div></div></div>'
      + '<select id="ccThemeSel"><option value="dark">Dark</option><option value="christmas">Christmas</option><option value="christmas-light">Christmas Light</option></select>';
    // Apply the real CC_CSS so computed styles reflect the theme rules.
    const style = document.createElement("style");
    style.textContent = ccCss.slice(ccCss.indexOf("`") + 1);
    document.head.appendChild(style);
    const sb = makeSandbox({
      window: { innerWidth: 1280, innerHeight: 800, addEventListener: () => {} },
      localStorage: { getItem: () => null, setItem: () => {} },
      requestAnimationFrame: () => 1,
      setTimeout: () => 0,
      clearTimeout: () => {},
      cancelAnimationFrame: () => {},
    });
    vm.runInContext(html.match(/const CC_THEMES = \{[^}]*\};/)![0], sb);
    vm.runInContext(html.match(/let ccFwRAF = 0, ccFwTimer = 0, ccFwParts = \[\], ccFwCtx = null, ccFwResizeBound = false;/)![0], sb);
    vm.runInContext(html.match(/let ccNetFwRAF = 0, ccNetFwTimer = 0, ccNetFwParts = \[\], ccNetFwCtx = null;/)![0], sb);
    vm.runInContext("let ccTheme = 'dark';", sb);
    for (const name of ["ccXmasFwStop", "ccXmasFwStart", "ccXmasFwApply", "ccNetFwStop", "ccNetFwStart", "ccNetFwApply", "ccSetTheme", "ccApplyMode"]) {
      vm.runInContext(extractFn(html, name), sb);
    }
    const cv = document.getElementById("ccNetFw") as HTMLCanvasElement;
    const fakeCtx = { clearRect: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, fillStyle: "", globalAlpha: 1 };
    (cv as any).getContext = () => fakeCtx;
    // `let` bindings in the vm context are lexical, not properties of the
    // sandbox object — read them by evaluating the identifier.
    const netParts = () => vm.runInContext("ccNetFwParts", sb) as any[];
    const netRaf = () => vm.runInContext("ccNetFwRAF", sb) as number;
    const cs = (el: Element) => getComputedStyle(el);
    // Dark theme: no network fireworks at all.
    expect(cs(cv).display).toBe("none");
    expect(cs(cv).pointerEvents).toBe("none");
    // Christmas theme: the canvas shows, and the loop starts.
    (sb as any).ccSetTheme("christmas");
    expect(document.getElementById("dashboardCapture")!.getAttribute("data-cc-theme")).toBe("christmas");
    expect(cs(cv).display).toBe("block");
    expect(cs(cv).pointerEvents).toBe("none");
    expect(netParts().length).toBe(52); // two bursts: one at start, one from the first loop tick (same as the main fireworks)
    // Every burst across many runs stays out of the middle of the card:
    // no particle may sit inside the central 60% x 60% box.
    const w = cv.width, h = cv.height;
    const middle = netParts().some((p: any) => p.x > w * 0.2 && p.x < w * 0.8 && p.y > h * 0.2 && p.y < h * 0.8);
    expect(middle).toBe(false);
    const spots = new Set<string>();
    for (let i = 0; i < 12; i++) {
      (sb as any).ccNetFwStop();
      (sb as any).ccNetFwStart();
      expect(netParts().length).toBe(52); // two bursts: one at start, one from the first loop tick (same as the main fireworks)
      const parts = netParts();
      expect(parts.some((p: any) => p.x > w * 0.2 && p.x < w * 0.8 && p.y > h * 0.2 && p.y < h * 0.8)).toBe(false);
      spots.add(`${Math.round(parts[0].x / w * 10)}:${Math.round(parts[0].y / h * 10)}`);
    }
    expect(spots.size).toBeGreaterThan(1); // bursts land in more than one corner/edge
    // Leaving the Command Center pauses the loop and clears the canvas.
    (sb as any).ccApplyMode(false);
    expect(netParts().length).toBe(0);
    expect(netRaf()).toBe(0);
    // The node is still there, still clickable, still wired to ccPick —
    // the overlay never sits between the tap and the node.
    const node = document.querySelector('#ccNet .nd') as Element;
    expect(node).not.toBeNull();
    expect(node.getAttribute("onclick")).toContain("ccPick(this.dataset.f)");
    expect(node.getAttribute("data-f")).toBe("132KV KATAMPE 1 TS_33KV JABI FDR");
    expect((node as HTMLElement).textContent).toContain("JABI FDR");
    document.head.removeChild(style);
  });
});

describe("Command Center Direct/Indirect breakdown + stacked heading (v10)", () => {

  // Same 1 Dec 2026 fixture, now with the split: Adaeze Direct 8 / Indirect 4,
  // Bola Direct 5 / Indirect 3, Chidi Direct 0 / Indirect 0.
  const diRows = [
    { username: "ada1", fullname: "Adaeze Okonkwo", dss: 3, ht: 4, cust: 12, custDirect: 8, custIndirect: 4, notConn: 5, notConnApproved: 0, lt: 6, issues: 1, total: 26, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
    { username: "bola1", fullname: "Bola Adeyemi", dss: 2, ht: 1, cust: 11, custDirect: 5, custIndirect: 3, notConn: 0, notConnApproved: 3, lt: 3, issues: 0, total: 17, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
    { username: "chidi1", fullname: "Chidi Eze", dss: 1, ht: 0, cust: 0, custDirect: 0, custIndirect: 0, notConn: 7, notConnApproved: 0, lt: 2, issues: 0, total: 3, status: "present", excuseRemark: "", excuseApproval: "", zeroRemark: "" },
  ];

  it("ccDirectIndirectLines stacks Direct over Indirect in small font, and stays silent without split data", () => {
    const sb = makeSandbox();
    const ada = (sb as any).ccDirectIndirectLines(diRows[0]);
    expect(ada).toContain("Direct 8");
    expect(ada).toContain("Indirect 4");
    expect(ada).toContain("font-size:10px");
    expect(ada.indexOf("Direct 8")).toBeLessThan(ada.indexOf("Indirect 4"));
    // A 0 part is still shown, so the lines always add up visibly.
    expect((sb as any).ccDirectIndirectLines(diRows[2])).toContain("Direct 0");
    expect((sb as any).ccDirectIndirectLines(diRows[2])).toContain("Indirect 0");
    // Old rows with no split data: no lines at all.
    expect((sb as any).ccDirectIndirectLines({ cust: 12 })).toBe("");
    expect((sb as any).ccDirectIndirectLines({})).toBe("");
    // Footer sums the parts the same way.
    expect((sb as any).ccCustFooterCell(diRows, 23)).toContain("Direct 13");
    expect((sb as any).ccCustFooterCell(diRows, 23)).toContain("Indirect 7");
    expect((sb as any).ccCustFooterCell([{ cust: 5 }], 5)).toBe("5");
  });

  it("ccTable Cust cells show the stacked Direct/Indirect lines under the main number, footer sums them", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = makeSandbox();
    withRows(sb, diRows);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    // Main numbers are unchanged: 12, 11 (+3), and 0 for Chidi (not '-').
    expect(out).toContain("(+3)");
    const chidiRow = out.split("</tr>").find((r) => r.includes("Chidi Eze"))!;
    expect(chidiRow).toContain('class="n">0<span');
    expect(chidiRow).toContain("Direct 0");
    expect(chidiRow).toContain("Indirect 0");
    const adaRow = out.split("</tr>").find((r) => r.includes("Adaeze Okonkwo"))!;
    expect(adaRow).toContain("Direct 8");
    expect(adaRow).toContain("Indirect 4");
    const bolaRow = out.split("</tr>").find((r) => r.includes("Bola Adeyemi"))!;
    expect(bolaRow).toContain("Direct 5");
    expect(bolaRow).toContain("Indirect 3");
    // Footer: Cust 23 with summed Direct 13 / Indirect 7.
    expect(out).toContain("Direct 13");
    expect(out).toContain("Indirect 7");
    // The heading is stacked, not "Not Conn.".
    expect(out).toContain("Not<br>Connected");
    expect(out).not.toContain("Not Conn.");
  });

  it("ccTable rows without split data render exactly as before (no breakdown, '-' for zero Cust)", () => {
    document.body.innerHTML = '<div id="ccTbl"></div><div id="ccAttT"></div><div id="ccCh"></div><div id="ccKpis"></div>';
    const sb = makeSandbox();
    withRows(sb, [presentZero, presentMet]);
    (sb as any).ccTable();
    const out = document.getElementById("ccTbl")!.innerHTML;
    expect(out).not.toContain("Direct");
    expect(out).not.toContain("Indirect");
    expect(out).toContain("35 ✓ (117%)");
  });

  it("the export payload carries custDirect/custIndirect so exported Command Center shows the breakdown", () => {
    expect(html).toContain("custDirect: r.custDirect");
    expect(html).toContain("custIndirect: r.custIndirect");
  });
});
