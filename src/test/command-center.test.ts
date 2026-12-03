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
  for (const name of ["ccRem", "ccStatusOv", "ccRowKey", "ccTarget", "ccRange", "ccFeeder", "ccRows", "ccView", "ccKpis", "ccAttendance", "ccTable", "ccNcPending", "ccFeederStatus", "ccFeederBadge", "ccDirectIndirectLines", "ccCustFooterCell"]) {
    vm.runInContext(extractFn(html, name), sandbox);
  }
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
    // Footer still lines up: Cust 23, Not Conn. 12, Total 46.
    expect(out).toContain('<td class="n">23</td>');
    expect(out).toContain('<td class="n">12</td>');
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
    // Theme-aware colours only: no hardcoded dark-brown/amber that vanishes on the dark theme.
    for (const bad of ["#92400e", "#b45309", "#d97706", "#15803d"]) expect(out).not.toContain(bad);
    expect(out).toContain("color:var(--wa)");
    expect(out).toContain("color:var(--ok)");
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

  it("ccFeederStatus reads the exported Command Center payload, and the export carries feeder statuses", () => {
    const sb = makeSandbox();
    (sb as any).window = { CC_EXPORT: { fcs: { "Feeder X": "Suspended" } } };
    expect((sb as any).ccFeederStatus("Feeder X")).toBe("Suspended");
    expect((sb as any).ccFeederStatus("Feeder Y")).toBe("");
    expect(html).toContain("fcs,");
    expect(html).toContain("window.CC_EXPORT.fcs");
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
