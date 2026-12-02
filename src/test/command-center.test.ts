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
  for (const name of ["ccRem", "ccStatusOv", "ccRowKey", "ccTarget", "ccRange", "ccFeeder", "ccRows", "ccView", "ccKpis", "ccAttendance", "ccTable", "ccNcPending"]) {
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
