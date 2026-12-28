import { describe, expect, it, beforeEach } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const htmlPath = join(__dirname, "../../public/legacy/index.html");
const html = readFileSync(htmlPath, "utf8");
const modulePath = join(__dirname, "../../public/legacy/giscloud.js");
const moduleSrc = readFileSync(modulePath, "utf8");

/** In-memory localStorage for the pure-helper module load (no window there). */
const fakeStore = new Map<string, string>();

/** Load public/legacy/giscloud.js the way the page does (window.EihGisCloud). */
function loadModule(): any {
  const fakeWindow: any = {
    localStorage: {
      getItem: (k: string) => (fakeStore.has(k) ? fakeStore.get(k)! : null),
      setItem: (k: string, v: string) => {
        fakeStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        fakeStore.delete(k);
      },
    },
  };
  const sandbox: any = { console, module: { exports: {} }, window: fakeWindow };
  vm.createContext(sandbox);
  vm.runInContext(moduleSrc, sandbox);
  return sandbox.module.exports;
}
const gc = loadModule();

const job = (over: Record<string, unknown> = {}) => ({
  id: "j1",
  project: "AEDC Feeder Asset Registration",
  layer: "Issue Log",
  format: "CSV",
  outputFolder: "",
  dashboardSlot: "issues",
  ...over,
});

beforeEach(() => {
  window.localStorage.clear();
  fakeStore.clear();
});

describe("legacy GISCloud block — the five exact jobs (v18.4)", () => {
  it("pre-fills the five exact AEDC jobs Immanuel supplied, in order", () => {
    expect(gc.DEFAULT_JOBS).toHaveLength(5);
    expect(gc.DEFAULT_JOBS.map((j: any) => `${j.project} / ${j.layer}`)).toEqual([
      "AEDC Feeder Asset Registration / Distribution Substation",
      "AEDC Feeder Asset Registration / HT Pole",
      "AEDC Customer Enumeration Map / customer_enumeration",
      "AEDC Customer Enumeration Map / LT Pole",
      "AEDC Customer Enumeration Map / Issue Log",
    ]);
    expect(gc.DEFAULT_JOBS.map((j: any) => j.dashboardSlot)).toEqual(["dss", "ht", "cust", "lt", "issues"]);
    expect(gc.DEFAULT_JOBS.every((j: any) => j.format === "CSV")).toBe(true);
  });

  it("loads those jobs by default and round-trips an edited job list through localStorage", () => {
    expect(gc.loadJobs()).toEqual(gc.DEFAULT_JOBS);
    const edited = gc.loadJobs().slice(0, 4);
    gc.saveJobs(edited);
    expect(gc.loadJobs()).toHaveLength(4);
  });
});

describe("legacy GISCloud block — pure helpers", () => {
  it("layerSourceName matches the names GISCloud itself uses on its exports", () => {
    expect(gc.layerSourceName("Issue Log")).toBe("issue_log");
    expect(gc.layerSourceName("HT Pole")).toBe("ht_pole");
    expect(gc.layerSourceName("LT Pole")).toBe("lt_pole");
    expect(gc.layerSourceName("Distribution Substation")).toBe("distribution_substation");
    expect(gc.layerSourceName("customer_enumeration")).toBe("customer_enumeration");
  });

  it("builds <source>-csv-<YYYYMMDD-HHmm>.zip filenames, one stamp per run", () => {
    const d = new Date(2026, 10, 29, 15, 31); // local time, month is 0-based
    expect(gc.buildDownloadFilename(job(), d)).toBe("issue_log-csv-20261129-1531.zip");
    expect(gc.buildDownloadFilename(job({ layer: "HT Pole" }), d)).toBe("ht_pole-csv-20261129-1531.zip");
    const names = gc.buildRunFilenames(gc.DEFAULT_JOBS, d);
    expect(Object.values(names)).toHaveLength(5);
    expect(new Set(Object.values(names)).size).toBe(5);
    expect(Object.values(names).every((n: string) => n.endsWith("-20261129-1531.zip"))).toBe(true);
  });

  it("prefixes colliding filenames with the project slug", () => {
    const d = new Date(2026, 10, 29, 15, 31);
    const names = gc.buildRunFilenames(
      [job({ id: "a", project: "P One", layer: "Issue Log" }), job({ id: "b", project: "P Two", layer: "Issue Log" })],
      d,
    );
    expect(names.a).toBe("p-one-issue_log-csv-20261129-1531.zip");
    expect(names.b).toBe("p-two-issue_log-csv-20261129-1531.zip");
  });

  it("validates jobs: empty project/layer, unknown format, duplicates", () => {
    expect(gc.validateJobs([])).toContain("Add at least one job.");
    expect(gc.validateJobs([job({ project: "" })])).toEqual(["Job 1: project name is empty."]);
    expect(gc.validateJobs([job({ layer: "" })])).toEqual(["Job 1: layer name is empty — fill in the layer to export."]);
    expect(gc.validateJobs([job({ format: "XLSX" })])).toEqual(['Job 1: unknown format "XLSX".']);
    expect(gc.validateJobs([job(), job({ id: "j2" })])).toContain(
      'Duplicate job for project "AEDC Feeder Asset Registration" / layer "Issue Log".',
    );
    expect(gc.validateJobs(gc.DEFAULT_JOBS)).toEqual([]);
  });

  it("counts CSV rows (header excluded) and generates mock CSVs", () => {
    expect(gc.countCsvRows("A,B\n1,2\n3,4\n\n")).toBe(2);
    expect(gc.countCsvRows("")).toBe(0);
    const issue = gc.mockCsvForJob(job());
    expect(issue.split("\n")[0]).toContain("ISSUE_ID");
    expect(gc.countCsvRows(issue)).toBe(3);
    const generic = gc.mockCsvForJob(job({ layer: "Customers" }));
    expect(generic.split("\n")[0]).toContain("FEEDER_ID");
  });

  it("maps a job to its Dashboard slot, layer first", () => {
    expect(gc.dashboardSlotForJob({ project: "AEDC Feeder Asset Registration", layer: "Issue Log" })).toBe("issues");
    expect(gc.dashboardSlotForJob({ project: "AEDC Customer Enumeration Map", layer: "customer_enumeration" })).toBe("cust");
    expect(gc.dashboardSlotForJob({ project: "X", layer: "HT Poles" })).toBe("ht");
    expect(gc.dashboardSlotForJob({ project: "AEDC Feeder Asset Registration", layer: "Distribution Substation" })).toBe("dss");
    expect(gc.dashboardSlotForJob({ project: "AEDC Customer Enumeration Map", layer: "LT Pole" })).toBe("lt");
  });

  it("groups jobs by project, in first-appearance order", () => {
    const groups = gc.groupJobsByProject(gc.DEFAULT_JOBS);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveLength(2);
    expect(groups[1]).toHaveLength(3);
  });

  it("merges a retry run's results into the run on screen, in place", () => {
    const prev = [
      { jobId: "a", status: "downloaded" },
      { jobId: "b", status: "failed" },
    ];
    const merged = gc.mergeJobResults(prev, [{ jobId: "b", status: "downloaded", filename: "b.zip" }]);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toEqual({ jobId: "a", status: "downloaded" });
    expect(merged[1]).toEqual({ jobId: "b", status: "downloaded", filename: "b.zip" });
    expect(gc.failedJobs({ jobs: merged })).toEqual([]);
    expect(gc.failedJobs({ jobs: prev })).toHaveLength(1);
  });

  it("summarises the collapsed state: runner first, then the last run", () => {
    expect(gc.sectionSummary({ mockMode: false, runnerOnline: null, runnerPlaywright: null, run: null })).toBe(
      "Checking runner… · No run yet",
    );
    expect(gc.sectionSummary({ mockMode: false, runnerOnline: false, runnerPlaywright: null, run: null })).toBe(
      "Runner offline · No run yet",
    );
    expect(gc.sectionSummary({ mockMode: true, runnerOnline: false, runnerPlaywright: null, run: null })).toBe(
      "Mock mode · No run yet",
    );
    const run = {
      state: "running",
      testLoginOnly: false,
      jobs: [
        { status: "downloaded" },
        { status: "downloading" },
        { status: "failed" },
        { status: "queued" },
      ],
    };
    expect(gc.sectionSummary({ mockMode: false, runnerOnline: true, runnerPlaywright: true, run })).toBe(
      "Runner online · running…: 1 downloaded, 1 downloading, 1 failed",
    );
  });

  it("is collapsed by default and remembers the choice per browser", () => {
    expect(gc.loadCollapsed()).toBe(true);
    gc.saveCollapsed(false);
    expect(gc.loadCollapsed()).toBe(false);
    gc.saveCollapsed(true);
    expect(gc.loadCollapsed()).toBe(true);
  });

  it("keeps credentials in memory unless the user opts in, and clears them on request", () => {
    expect(gc.loadSavedCredentials()).toBeNull();
    gc.saveCredentials("a@b.c", "secret");
    expect(gc.loadSavedCredentials()).toEqual({ email: "a@b.c", password: "secret" });
    gc.clearSavedCredentials();
    expect(gc.loadSavedCredentials()).toBeNull();
  });

  it("escapes HTML in rendered values", () => {
    expect(gc.escHtml('<a href="x">&\'')).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  });
});

describe("legacy GISCloud block — placement in the card (v18.4)", () => {
  it("lives inside the Upload Data Files card, as a collapsible block next to the Merge Feeders tool", () => {
    expect(html).toContain('<script src="giscloud.js"></script>');
    expect(html).toContain('id="gcToggleBtn"');
    expect(html).toContain('onclick="giscloudToggle()"');
    expect(html).toContain('id="gcSummary"');
    expect(html).toContain('id="gcHost"');
    // The host sits right after the Merge Feeders host, inside the same card.
    const mfAt = html.indexOf('id="mfHost"');
    const gcAt = html.indexOf('id="gcHost"');
    expect(mfAt).toBeGreaterThan(-1);
    expect(gcAt).toBeGreaterThan(mfAt);
    expect(html.lastIndexOf("Upload Data Files", mfAt)).toBeGreaterThan(-1);
  });

  it("is admin-only: shown in Admin Mode, hidden for supervisors, public viewers and sign-out", () => {
    expect(html).toContain("giscloudApplyMode(true)");
    // Supervisor, public and sign-out paths all hide it.
    expect((html.match(/giscloudApplyMode\(false\)/g) || []).length).toBeGreaterThanOrEqual(3);
    // The whole Data Upload tab is admin-only too (belt and braces).
    expect(html).toContain('id="content-data" class="tab-content admin-only"');
  });

  it("hands files to the Merge Feeders tool directly in this page — no cross-document messaging", () => {
    expect(html).toContain("function giscloudLoadIntoMergeTool(mergeFile, filename, done)");
    expect(html).toContain("__giscloudMergePending");
    expect(html).toContain("mf-zipInput");
    expect(html).toContain("mf-loadBtn");
    expect(moduleSrc).not.toContain("postMessage");
    expect(moduleSrc).toContain("giscloudLoadIntoMergeTool");
    expect(moduleSrc).toContain("gcSendToMergeTool");
  });

  it("the React section above the iframe is gone", () => {
    expect(existsSync(join(__dirname, "../../src/components/field/GisCloudSection.tsx"))).toBe(false);
    const route = readFileSync(join(__dirname, "../../src/routes/index.tsx"), "utf8");
    expect(route).not.toContain("GisCloudSection");
    expect(route).not.toContain("giscloud-automation");
    // v20.3: share-link params pass through to the iframe
    expect(route).toContain('"/legacy/index.html"');
    expect(route).toContain("validateSearch");
    expect(route).toContain("/legacy/index.html?${qs}");
  });

  it("the runner is still v15 and the rules file is still the corrected 26-node file", () => {
    const runner = readFileSync(join(__dirname, "../../server/giscloud/runner.mjs"), "utf8");
    expect(runner).toContain('const RUNNER_VERSION = "v15"');
    const rules = JSON.parse(readFileSync(join(__dirname, "../../firebase/database.rules.json"), "utf8"));
    const nodes = Object.keys(rules.rules).filter((k) => !k.startsWith("."));
    expect(nodes).toHaveLength(26);
    for (const n of ["settings", "gisPoints", "gisPointsIndex", "clockIns", "clockInReviews", "clockInSettings", "supervisors"]) {
      expect(nodes).toContain(n);
    }
  });
});

describe("legacy GISCloud block — toggle and admin gating in a real DOM", () => {
  /** Load the module with a live jsdom document so the glue runs. */
  function loadInDom() {
    document.body.innerHTML =
      '<button type="button" id="gcToggleBtn" style="display:none">☁️ GISCloud automation ▸</button>' +
      '<div id="gcSummary" style="display:none"></div>' +
      '<div id="gcHost" style="display:none"></div>' +
      '<div id="mfHost" style="display:none"></div>';
    document.body.classList.remove("admin-mode");
    const sandbox: any = {
      console,
      module: { exports: {} },
      window,
      document,
      localStorage: window.localStorage,
      navigator: window.navigator,
      fetch: globalThis.fetch,
      AbortController: globalThis.AbortController,
      Blob: globalThis.Blob,
      File: globalThis.File,
      FileReader: globalThis.FileReader,
      URL: globalThis.URL,
      DataTransfer: (window as any).DataTransfer,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    vm.createContext(sandbox);
    vm.runInContext(moduleSrc, sandbox);
    return sandbox.window as any;
  }

  it("is hidden until admin mode, then shows collapsed with the summary line", async () => {
    const w = loadInDom();
    const btn = document.getElementById("gcToggleBtn") as HTMLButtonElement;
    const sum = document.getElementById("gcSummary") as HTMLDivElement;
    const host = document.getElementById("gcHost") as HTMLDivElement;
    expect(w.eihGisCloudAdmin).toBe(false);
    expect(btn.style.display).toBe("none");
    expect(sum.style.display).toBe("none");
    expect(host.style.display).toBe("none");

    document.body.classList.add("admin-mode");
    w.giscloudApplyMode(true);
    expect(w.eihGisCloudAdmin).toBe(true);
    expect(btn.style.display).toBe("");
    expect(sum.style.display).toBe("");
    expect(host.style.display).toBe("none");
    expect(btn.textContent).toContain("▸");
    // The default config is Mock mode, so the summary leads with that
    // (same as the old React section) — the silent runner check still
    // ran and reported offline underneath.
    await new Promise((r) => setTimeout(r, 300));
    expect(sum.textContent).toContain("Mock mode");
    expect(sum.textContent).toContain("No run yet");
  });

  it("expands to the five jobs and collapses back to the summary", async () => {
    const w = loadInDom();
    document.body.classList.add("admin-mode");
    w.giscloudApplyMode(true);
    // Let the silent runner check from first load finish, so the
    // Check runner button reads "Check runner" instead of "Checking…".
    await new Promise((r) => setTimeout(r, 300));
    const btn = document.getElementById("gcToggleBtn") as HTMLButtonElement;
    const sum = document.getElementById("gcSummary") as HTMLDivElement;
    const host = document.getElementById("gcHost") as HTMLDivElement;

    w.giscloudToggle();
    expect(host.style.display).toBe("block");
    expect(sum.style.display).toBe("none");
    expect(btn.textContent).toContain("▾");
    expect(host.innerHTML).toContain("Run automation (5 jobs)");
    expect(host.innerHTML).toContain("Run selected (5)");
    for (const layer of ["Distribution Substation", "HT Pole", "customer_enumeration", "LT Pole", "Issue Log"]) {
      expect(host.innerHTML).toContain(layer);
    }
    expect(host.innerHTML).toContain("Test login only");
    expect(host.innerHTML).toContain("Check runner");

    w.giscloudToggle();
    expect(host.style.display).toBe("none");
    expect(sum.style.display).toBe("");
    expect(btn.textContent).toContain("▸");
  });

  it("hides everything again when the mode leaves admin", () => {
    const w = loadInDom();
    document.body.classList.add("admin-mode");
    w.giscloudApplyMode(true);
    w.giscloudToggle(); // expanded
    expect((document.getElementById("gcHost") as HTMLDivElement).style.display).toBe("block");
    w.giscloudApplyMode(false);
    expect(w.eihGisCloudAdmin).toBe(false);
    expect((document.getElementById("gcToggleBtn") as HTMLButtonElement).style.display).toBe("none");
    expect((document.getElementById("gcSummary") as HTMLDivElement).style.display).toBe("none");
    expect((document.getElementById("gcHost") as HTMLDivElement).style.display).toBe("none");
    // Toggling while not admin is a no-op.
    w.giscloudToggle();
    expect((document.getElementById("gcHost") as HTMLDivElement).style.display).toBe("none");
  });
});
