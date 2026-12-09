import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  buildDownloadFilename,
  buildRunFilenames,
  countCsvRows,
  dashboardSlotForJob,
  DEFAULT_GIS_CLOUD_JOBS,
  extractCsvFromZip,
  failedGisCloudJobs,
  gisCloudSectionSummary,
  GIS_CLOUD_SECTION_COLLAPSED_KEY,
  gisCloudFormatLinkText,
  groupGisCloudJobsByProject,
  layerSourceName,
  loadGisCloudJobs,
  loadGisCloudSectionCollapsed,
  makeMockZip,
  mergeGisCloudJobResults,
  mockCsvForJob,
  saveGisCloudSectionCollapsed,
  sendGisCloudFileToMergeTool,
  slugifyName,
  validateJobs,
  type GisCloudJob,
  type GisCloudJobResult,
  type GisCloudRun,
} from "@/lib/giscloud";

const job = (over: Partial<GisCloudJob> = {}): GisCloudJob => ({
  id: "j1",
  project: "AEDC Feeder Asset Registration",
  layer: "Issue Log",
  format: "CSV",
  outputFolder: "",
  dashboardSlot: "issues",
  ...over,
});

describe("layerSourceName", () => {
  it("matches the names GISCloud itself uses on its exports", () => {
    expect(layerSourceName("Issue Log")).toBe("issue_log");
    expect(layerSourceName("HT Pole")).toBe("ht_pole");
    expect(layerSourceName("LT Pole")).toBe("lt_pole");
    expect(layerSourceName("Distribution Substation")).toBe("distribution_substation");
    expect(layerSourceName("customer_enumeration")).toBe("customer_enumeration");
  });
});

describe("buildDownloadFilename", () => {
  it("builds <source>-csv-<YYYYMMDD-HHmm>.zip, like GISCloud's own zips", () => {
    const d = new Date(2026, 10, 29, 15, 31); // local time, month is 0-based
    expect(buildDownloadFilename(job(), d)).toBe("issue_log-csv-20261129-1531.zip");
    expect(buildDownloadFilename(job({ layer: "HT Pole" }), d)).toBe("ht_pole-csv-20261129-1531.zip");
    expect(buildDownloadFilename(job({ layer: "customer_enumeration" }), d)).toBe(
      "customer_enumeration-csv-20261129-1531.zip",
    );
  });
  it("uses the same <source>-<format>-<stamp>.zip pattern for other formats", () => {
    expect(buildDownloadFilename(job({ format: "SHP" }), new Date(2026, 0, 2, 3, 4))).toBe(
      "issue_log-shp-20260102-0304.zip",
    );
  });
  it("falls back when the layer is blank", () => {
    expect(buildDownloadFilename(job({ project: "", layer: "" }), new Date(2026, 0, 2, 3, 4))).toBe(
      "layer-csv-20260102-0304.zip",
    );
  });
});

describe("buildRunFilenames", () => {
  it("gives every file in one run the SAME timestamp suffix", () => {
    const d = new Date(2026, 10, 29, 15, 31);
    const names = buildRunFilenames(DEFAULT_GIS_CLOUD_JOBS, d);
    expect(Object.values(names)).toEqual([
      "distribution_substation-csv-20261129-1531.zip",
      "ht_pole-csv-20261129-1531.zip",
      "customer_enumeration-csv-20261129-1531.zip",
      "lt_pole-csv-20261129-1531.zip",
      "issue_log-csv-20261129-1531.zip",
    ]);
  });
  it("prefixes colliding layer sources with the project slug", () => {
    const d = new Date(2026, 0, 2, 3, 4);
    const names = buildRunFilenames(
      [
        job({ id: "a", project: "AEDC Feeder Asset Registration", layer: "Issue Log" }),
        job({ id: "b", project: "AEDC Customer Enumeration Map", layer: "Issue Log" }),
      ],
      d,
    );
    expect(names).toEqual({
      a: "aedc-feeder-asset-registration-issue_log-csv-20260102-0304.zip",
      b: "aedc-customer-enumeration-map-issue_log-csv-20260102-0304.zip",
    });
  });
});

describe("groupGisCloudJobsByProject", () => {
  it("groups the 5 default jobs into 2 projects (2 + 3), in order", () => {
    const groups = groupGisCloudJobsByProject(DEFAULT_GIS_CLOUD_JOBS);
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.length)).toEqual([2, 3]);
    expect(groups[0].map((j) => j.layer)).toEqual(["Distribution Substation", "HT Pole"]);
    expect(groups[1].map((j) => j.layer)).toEqual(["customer_enumeration", "LT Pole", "Issue Log"]);
  });
  it("keeps first-appearance order when jobs are interleaved", () => {
    const groups = groupGisCloudJobsByProject([
      job({ id: "a", project: "P1", layer: "L1" }),
      job({ id: "b", project: "P2", layer: "L2" }),
      job({ id: "c", project: "P1", layer: "L3" }),
    ]);
    expect(groups.map((g) => g.map((j) => j.id))).toEqual([["a", "c"], ["b"]]);
  });
});

describe("gisCloudFormatLinkText", () => {
  it("is the exact link text in the Export dialog — CSV is a link, not a button", () => {
    expect(gisCloudFormatLinkText("CSV")).toBe("CSV");
    expect(gisCloudFormatLinkText("SHP")).toBe("ESRI ShapeFile");
    expect(gisCloudFormatLinkText("KML")).toBe("KML");
    expect(gisCloudFormatLinkText("DXF")).toBe("DXF");
  });
});

describe("runner live flow (v5 fixes for the 2026-11-29 live run, 0/5)", () => {
  const runner = readFileSync("server/giscloud/runner.mjs", "utf8");
  it("clicks the format as an exact link — never searches for `format \"CSV\"`", () => {
    expect(runner).toContain("clickFormatLink");
    expect(runner).toContain('getByRole("link", { name: linkRe, exact: true })');
    expect(runner).not.toContain('`format "${job.format}"`');
    expect(runner).toContain('"1. Select output format:"');
  });
  it("waits for Step 2 (\"2. Download file...\") after clicking the format — it is not instant", () => {
    expect(runner).toContain('"2. Download file..."');
    expect(runner).toContain("Exporting layer");
  });
  it("returns home before looking for \"Maps Shared With Me\" — that link is not in the map viewer", () => {
    expect(runner).toContain("goToSharedMaps");
    expect(runner).toContain('name: /^Home$/i');
    expect(runner).toContain("page.goto(baseUrl");
    // The v4 bug: looking for the shared link while still inside the map.
    expect(runner).not.toContain('"Maps shared with me"');
    expect(runner).not.toContain("no search box found");
  });
  it("groups jobs by project so a project is opened once, and isolates failures", () => {
    expect(runner).toContain("groupJobsByProject(run.jobs)");
    expect(runner).toContain("closeExportDialog(page)");
    // One failure must not cascade: the per-job catch closes the dialog
    // and the loop continues with the next job.
    expect(runner).toContain("Continue with the next job instead of aborting the whole run.");
  });
});

describe("mock zip round-trip", () => {
  it("makeMockZip produces a real zip holding the CSV, readable back with extractCsvFromZip", async () => {
    const csv = mockCsvForJob(job());
    const blob = await makeMockZip(csv, "issue_log.csv");
    expect(blob.type).toMatch(/zip/);
    expect(await extractCsvFromZip(blob)).toBe(csv);
  });
  it("extractCsvFromZip falls back to raw text for a plain CSV file", async () => {
    const csv = mockCsvForJob(job());
    expect(await extractCsvFromZip(new Blob([csv], { type: "text/csv" }))).toBe(csv);
  });
});

describe("slugifyName", () => {
  it("turns names into safe filename parts", () => {
    expect(slugifyName("AEDC Customer Enumeration Map")).toBe("AEDC-Customer-Enumeration-Map");
    expect(slugifyName("  Issue/Log (1) ")).toBe("Issue-Log-1");
  });
});

describe("validateJobs", () => {
  it("accepts the five exact default jobs Immanuel supplied (all CSV, all layers filled in)", () => {
    expect(DEFAULT_GIS_CLOUD_JOBS).toHaveLength(5);
    expect(DEFAULT_GIS_CLOUD_JOBS.map((j) => `${j.project} / ${j.layer}`)).toEqual([
      "AEDC Feeder Asset Registration / Distribution Substation",
      "AEDC Feeder Asset Registration / HT Pole",
      "AEDC Customer Enumeration Map / customer_enumeration",
      "AEDC Customer Enumeration Map / LT Pole",
      "AEDC Customer Enumeration Map / Issue Log",
    ]);
    expect(DEFAULT_GIS_CLOUD_JOBS.every((j) => j.format === "CSV" && j.outputFolder === "")).toBe(true);
    expect(validateJobs(DEFAULT_GIS_CLOUD_JOBS)).toEqual([]);
  });
  it("flags empty project / layer", () => {
    const errors = validateJobs([job({ project: "" }), job({ id: "j2", layer: "" })]);
    expect(errors.join(" ")).toMatch(/project name is empty/);
    expect(errors.join(" ")).toMatch(/layer name is empty/);
  });
  it("flags duplicate project + layer jobs", () => {
    const errors = validateJobs([job(), job({ id: "j2" })]);
    expect(errors.join(" ")).toMatch(/Duplicate job/);
  });
  it("requires at least one job", () => {
    expect(validateJobs([])).toEqual(["Add at least one job."]);
  });
});

describe("mockCsvForJob", () => {
  it("generates an Issue Log CSV with issue headers", () => {
    const csv = mockCsvForJob(job());
    expect(csv.split("\n")[0]).toContain("ISSUE_ID");
    expect(countCsvRows(csv)).toBe(3);
  });
  it("generates a generic CSV for other layers", () => {
    const csv = mockCsvForJob(job({ layer: "Customers" }));
    expect(csv.split("\n")[0]).toContain("FEEDER_ID");
    expect(countCsvRows(csv)).toBe(3);
  });
});

describe("countCsvRows", () => {
  it("counts data rows, ignoring the header and blank lines", () => {
    expect(countCsvRows("A,B\n1,2\n3,4\n\n")).toBe(2);
    expect(countCsvRows("")).toBe(0);
  });
});

describe("dashboardSlotForJob", () => {
  it("sends the Issue Log to the Issue Log box and the Enumeration Map to Customer Enumeration", () => {
    expect(dashboardSlotForJob({ project: "AEDC Feeder Asset Registration", layer: "Issue Log" })).toBe("issues");
    expect(dashboardSlotForJob({ project: "AEDC Customer Enumeration Map", layer: "customer_enumeration" })).toBe("cust");
    expect(dashboardSlotForJob({ project: "X", layer: "HT Poles" })).toBe("ht");
    expect(dashboardSlotForJob({ project: "AEDC Feeder Asset Registration", layer: "Distribution Substation" })).toBe("dss");
    expect(dashboardSlotForJob({ project: "AEDC Customer Enumeration Map", layer: "LT Pole" })).toBe("lt");
  });
  it("defaults the five pre-filled jobs to dss / ht / cust / lt / issues, in order", () => {
    const jobs = loadGisCloudJobs();
    expect(jobs).toHaveLength(5);
    expect(jobs.map((j) => j.dashboardSlot)).toEqual(["dss", "ht", "cust", "lt", "issues"]);
  });
});

describe("sendGisCloudFileToMergeTool (v12 — merge first, then attach)", () => {
  const file = { filename: "issue_log-csv-20261129-1531.zip", text: "A,B\n1,2\n", format: "CSV", blob: new Blob(["zip-bytes"], { type: "application/zip" }) };
  it("posts the downloaded .zip into the Dashboard iframe for the Merge Feeders tool — NOT into an upload box", async () => {
    const postMessage = vi.fn();
    const iframe = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
    expect(await sendGisCloudFileToMergeTool(iframe, file, { project: "AEDC Feeder Asset Registration", layer: "Issue Log" })).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "giscloud-merge-file", filename: file.filename, blob: file.blob }),
      window.location.origin,
    );
    // No direct-to-box message is ever posted for a GISCloud file.
    expect(postMessage.mock.calls.every((c) => (c[0] as { type?: string }).type !== "giscloud-file")).toBe(true);
  });
  it("rebuilds a zip from the CSV text when the stored file kept only the text", async () => {
    const postMessage = vi.fn();
    const iframe = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
    const { blob, ...textOnly } = file;
    expect(await sendGisCloudFileToMergeTool(iframe, textOnly, { project: "P", layer: "Issue Log" })).toBe(true);
    const sent = postMessage.mock.calls[0][0] as { type: string; blob: Blob };
    expect(sent.type).toBe("giscloud-merge-file");
    expect(sent.blob).toBeInstanceOf(Blob);
    expect(await extractCsvFromZip(sent.blob)).toBe(file.text);
  });
  it("refuses non-CSV formats (the tool reads .zip files) and a missing iframe", async () => {
    const postMessage = vi.fn();
    const iframe = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
    expect(await sendGisCloudFileToMergeTool(iframe, { ...file, format: "SHP" }, { project: "P", layer: "L" })).toBe(false);
    expect(await sendGisCloudFileToMergeTool(null, file, { project: "P", layer: "L" })).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();
  });
  it("the old direct-to-box route is gone from the library and the legacy block", () => {
    const lib = readFileSync("src/lib/giscloud.ts", "utf8");
    // No such function is defined or called any more (a doc comment may
    // still name it as the thing that was removed).
    expect(lib).not.toContain("export function sendGisCloudFileToDashboard");
    expect(lib).not.toContain("sendGisCloudFileToDashboard(iframe");
    // v18.4: the automation lives in public/legacy/giscloud.js now, in
    // the same page as the Merge Feeders tool — it calls the loader
    // directly and never sends a file anywhere.
    const block = readFileSync("public/legacy/giscloud.js", "utf8");
    expect(block).not.toContain("sendToDashboard(");
    expect(block).not.toContain("sendGisCloudFileToDashboard(");
    expect(block).not.toContain("postMessage");
    expect(block).toContain("giscloudLoadIntoMergeTool");
    expect(block).toContain("gcSendToMergeTool");
  });
  it("the legacy page loads merge files into the Merge Feeders tool (accumulated, then Load)", () => {
    const page = readFileSync("public/legacy/index.html", "utf8");
    expect(page).toContain('"giscloud-merge-file"');
    expect(page).toContain("__giscloudMergePending");
    expect(page).toContain("mf-zipInput");
    expect(page).toContain("mf-loadBtn");
    expect(page).toContain("giscloud-merge-file-loaded");
    expect(page).toContain("giscloud-merge-file-error");
    // The tool's own attach (merged output -> upload boxes) is untouched.
    expect(page).toContain("attachProcessed");
  });
});

describe("retry list logic (v8)", () => {
  const result = (over: Partial<GisCloudJobResult> = {}): GisCloudJobResult => ({
    jobId: "j1",
    project: "AEDC Feeder Asset Registration",
    layer: "Issue Log",
    format: "CSV",
    status: "downloaded",
    ...over,
  });
  const run = (jobs: GisCloudJobResult[], over: Partial<GisCloudRun> = {}): GisCloudRun => ({
    id: "run-1",
    state: "done",
    mode: "live",
    testLoginOnly: false,
    startedAt: new Date().toISOString(),
    jobs,
    files: [],
    log: [],
    ...over,
  });

  it("failedGisCloudJobs returns only the failed jobs, in run order", () => {
    expect(failedGisCloudJobs(null)).toEqual([]);
    expect(
      failedGisCloudJobs(
        run([
          result({ jobId: "j1", status: "downloaded" }),
          result({ jobId: "j2", layer: "HT Pole", status: "failed", error: "no such layer" }),
          result({ jobId: "j3", layer: "LT Pole", status: "queued" }),
          result({ jobId: "j4", layer: "Distribution Substation", status: "failed", error: "timed out" }),
        ]),
      ).map((j) => j.jobId),
    ).toEqual(["j2", "j4"]);
  });

  it("mergeGisCloudJobResults replaces a retried job in place and leaves the rest alone", () => {
    const prev = [
      result({ jobId: "j1", status: "downloaded", filename: "issue_log-csv-20261129-1531.zip", rows: 10 }),
      result({ jobId: "j2", layer: "HT Pole", status: "failed", error: "no such layer" }),
      result({ jobId: "j3", layer: "LT Pole", status: "downloaded", filename: "lt_pole-csv-20261129-1531.zip" }),
    ];
    const merged = mergeGisCloudJobResults(prev, [
      result({ jobId: "j2", layer: "HT Pole", status: "downloaded", filename: "ht_pole-csv-20261129-1540.zip", rows: 42 }),
    ]);
    // Same order, same untouched rows — only j2 changed, in its old slot.
    expect(merged.map((j) => j.jobId)).toEqual(["j1", "j2", "j3"]);
    expect(merged[0]).toEqual(prev[0]);
    expect(merged[2]).toEqual(prev[2]);
    expect(merged[1]).toEqual(
      expect.objectContaining({ jobId: "j2", status: "downloaded", filename: "ht_pole-csv-20261129-1540.zip", rows: 42 }),
    );
  });

  it("a job that fails again stays failed with its new error, and stays retryable", () => {
    const prev = [result({ jobId: "j2", layer: "HT Pole", status: "failed", error: "no such layer" })];
    const merged = mergeGisCloudJobResults(prev, [
      result({ jobId: "j2", layer: "HT Pole", status: "failed", error: "export timed out" }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.status).toBe("failed");
    expect(merged[0]!.error).toBe("export timed out");
    expect(failedGisCloudJobs(run(merged)).map((j) => j.jobId)).toEqual(["j2"]);
  });

  it("appends a result for a job the screen has never seen", () => {
    const merged = mergeGisCloudJobResults([result({ jobId: "j1" })], [result({ jobId: "j9", layer: "LT Pole" })]);
    expect(merged.map((j) => j.jobId)).toEqual(["j1", "j9"]);
  });
});

describe("collapsed section persistence (v8)", () => {
  it("is collapsed by default and remembers the choice under a stable key", () => {
    window.localStorage.clear();
    expect(GIS_CLOUD_SECTION_COLLAPSED_KEY).toBe("eih_giscloud_section_collapsed");
    expect(loadGisCloudSectionCollapsed()).toBe(true);
    saveGisCloudSectionCollapsed(false);
    expect(window.localStorage.getItem(GIS_CLOUD_SECTION_COLLAPSED_KEY)).toBe("0");
    expect(loadGisCloudSectionCollapsed()).toBe(false);
    saveGisCloudSectionCollapsed(true);
    expect(window.localStorage.getItem(GIS_CLOUD_SECTION_COLLAPSED_KEY)).toBe("1");
    expect(loadGisCloudSectionCollapsed()).toBe(true);
  });
});

describe("gisCloudSectionSummary (v8)", () => {
  const base = { mockMode: false, runnerOnline: true as boolean | null, runnerPlaywright: true as boolean | null, run: null as GisCloudRun | null };
  it("shows runner state and 'No run yet' before any run", () => {
    expect(gisCloudSectionSummary(base)).toBe("Runner online · No run yet");
    expect(gisCloudSectionSummary({ ...base, runnerOnline: false })).toBe("Runner offline · No run yet");
    expect(gisCloudSectionSummary({ ...base, runnerOnline: null })).toBe("Checking runner… · No run yet");
    expect(gisCloudSectionSummary({ ...base, mockMode: true, runnerOnline: false })).toBe("Mock mode · No run yet");
    expect(gisCloudSectionSummary({ ...base, runnerPlaywright: false })).toBe("Runner online — Playwright missing · No run yet");
  });
  it("summarises the last run, failures included", () => {
    const r: GisCloudRun = {
      id: "run-1",
      state: "done",
      mode: "live",
      testLoginOnly: false,
      startedAt: new Date().toISOString(),
      jobs: [
        { jobId: "j1", project: "P", layer: "L", format: "CSV", status: "downloaded" },
        { jobId: "j2", project: "P", layer: "L2", format: "CSV", status: "failed", error: "x" },
      ],
      files: [],
      log: [],
    };
    expect(gisCloudSectionSummary({ ...base, run: r })).toBe("Runner online · last run: 1 downloaded, 1 failed");
    expect(gisCloudSectionSummary({ ...base, run: { ...r, state: "running" } })).toBe("Runner online · running…: 1 downloaded, 1 failed");
  });
});

describe("background downloads + overlap guard (v11 — 2026-12-03 live run, 2/5)", () => {
  const runner = readFileSync("server/giscloud/runner.mjs", "utf8");
  it("does NOT await saveAs before moving on: the download saves in the background", () => {
    // The only saveAs call lives inside the background task pushed to
    // pendingSaves — the job loop itself never awaits it, so it closes
    // the dialog and moves to the next layer while the file lands.
    expect(runner.match(/download\.saveAs\(filePath\)/g)).toHaveLength(1);
    const pushAt = runner.indexOf("pendingSaves.push(");
    const saveAt = runner.indexOf("download.saveAs(filePath)");
    const closeAt = runner.indexOf("await closeExportDialog(page);", saveAt);
    expect(pushAt).toBeGreaterThan(-1);
    expect(saveAt).toBeGreaterThan(pushAt);
    expect(closeAt).toBeGreaterThan(saveAt);
    expect(runner).toContain("pendingSaves");
    expect(runner).toContain('"downloading"');
  });
  it("waits for every background save before the run reports done, and fails jobs whose save never lands", () => {
    expect(runner).toContain("await Promise.allSettled(pendingSaves)");
    expect(runner).toContain("Download did not finish before the run ended");
    expect(runner).toContain("FAILED while saving");
  });
  it("never closes the browser while a background save is still landing", () => {
    const finallyBlock = runner.slice(runner.indexOf("} finally {", runner.indexOf("async function runLive")));
    expect(finallyBlock).toContain("Promise.allSettled(pendingSaves)");
    expect(finallyBlock.indexOf("Promise.allSettled(pendingSaves)")).toBeLessThan(finallyBlock.indexOf("browser?.close()"));
  });
  it("rejects a second live run while one is in progress (409, naming the in-progress run)", () => {
    expect(runner).toContain("activeLiveRunId");
    expect(runner).toContain("409");
    expect(runner).toContain("already in progress");
    expect(runner).toContain("inProgressRunId");
    // Mock runs are exempt — they touch no browser and no GISCloud session.
    expect(runner).toContain("if (!body.mock) {");
  });
  it("openProject retries once after the list renders, and tells a list that never loaded apart from a genuinely missing project", () => {
    expect(runner).toContain("attempt <= 2");
    expect(runner).toContain("did not finish loading");
    expect(runner).toContain("is not in your Maps Shared With Me list");
    // The project is still opened once per group — no re-open mid-group.
    expect(runner).toContain("groupJobsByProject(run.jobs)");
    expect(runner).toContain("Continue with the next job instead of aborting the whole run.");
  });
});

describe("downloading status (v11)", () => {
  it("has a 'Downloading in background' label and shows in the collapsed summary", async () => {
    const { GIS_CLOUD_JOB_STATUS_LABELS } = await import("@/lib/giscloud");
    expect(GIS_CLOUD_JOB_STATUS_LABELS.downloading).toBe("Downloading in background");
    const r: GisCloudRun = {
      id: "run-1",
      state: "running",
      mode: "live",
      testLoginOnly: false,
      startedAt: new Date().toISOString(),
      jobs: [
        { jobId: "j1", project: "P", layer: "L", format: "CSV", status: "downloading", filename: "l-csv-20261203-1618.zip" },
        { jobId: "j2", project: "P", layer: "L2", format: "CSV", status: "queued" },
      ],
      files: [],
      log: [],
    };
    expect(
      gisCloudSectionSummary({ mockMode: false, runnerOnline: true, runnerPlaywright: true, run: r }),
    ).toBe("Runner online · running…: 0 downloaded, 1 downloading");
  });
});

describe("two project tabs in parallel (v12 — 2026-12-03 18:51 run, 2/5)", () => {
  const runner = readFileSync("server/giscloud/runner.mjs", "utf8");
  it("opens one tab per project in the same browser/context and runs the groups concurrently", () => {
    expect(runner).toContain("context.newPage()");
    expect(runner).toContain("Promise.allSettled(batch.map((group, k) => exportProjectGroup(batchPages[k], group, ctx)))");
    // Max 2 tabs at a time, and the first group reuses the login tab.
    expect(runner).toContain("groups.slice(i, i + 2)");
    expect(runner).toContain("batchPages.push(page); // first group reuses the login tab");
    // No more "finish project 1, go home, open project 2" between groups.
    expect(runner).toContain("Two tabs open");
    // The second tab shares the login but verifies it instead of assuming it.
    expect(runner).toContain("ensureLoggedIn");
  });
  it("a tab whose project never opens is retried once sequentially in the surviving tab, and the log says so", () => {
    expect(runner).toContain("did not open in its own tab — retrying sequentially in the other tab");
    expect(runner).toContain("exportProjectGroup(survivor, batch[k], ctx)");
    // A failure in one tab never aborts the other tab's group.
    expect(runner).toContain("Promise.allSettled");
  });
  it("mock mode runs the two groups side by side too (same shape as live)", () => {
    expect(runner).toContain("Mock: two tabs");
    expect(runner).toContain("mockFailLayer");
    expect(runner).toContain("mockOneJob");
  });
  it("the v11 overlap guard and background saves still hold", () => {
    expect(runner).toContain("activeLiveRunId");
    expect(runner).toContain("409");
    expect(runner).toContain("pendingSaves");
    expect(runner).toContain('"downloading"');
    expect(runner).toContain("await Promise.allSettled(pendingSaves)");
  });
});

describe("click-ahead pickup — state-aware steps (v12)", () => {
  const runner = readFileSync("server/giscloud/runner.mjs", "utf8");
  it("checks the current state before each step and picks up from his click", () => {
    expect(runner).toContain("isLayerSelected(page, job.layer)");
    expect(runner).toContain("layer already selected — continuing from your click.");
    expect(runner).toContain("isExportDialogOpen(page)");
    expect(runner).toContain("Export dialog already open — continuing from your click.");
    expect(runner).toContain("isDownloadStepVisible(page)");
    expect(runner).toContain("download step already showing — continuing from your click.");
    expect(runner).toContain("waitForDownloadAlreadyStarted(page, 3000)");
    expect(runner).toContain("download already started — continuing from your click.");
  });
  it("verifies the selected layer is this job's layer and corrects a different one", () => {
    expect(runner).toContain("selectedLayerName(page)");
    expect(runner).toContain("clicking the right layer instead.");
  });
  it("recovers when the map view was left instead of failing the job", () => {
    expect(runner).toContain("the map view was left — re-opening");
    expect(runner).toContain("return exportOneLayer(page, job, ctx, { recovered: true })");
  });
});

describe("row-count read + runner version stamp (v12 — 2026-12-03 18:51 log)", () => {
  const runner = readFileSync("server/giscloud/runner.mjs", "utf8");
  it("logs the real row-count error and retries once instead of swallowing it", () => {
    expect(runner).toContain("countRowsForFile");
    expect(runner).toContain("row count read failed");
    expect(runner).toContain("retrying once");
    expect(runner).toContain("row count unknown (");
    // The old bare-catch warning is gone.
    expect(runner).not.toContain("warning: could not read the CSV inside ${filename}, row count unknown.");
    expect(runner).toContain("readCsvTextFromZip");
  });
  it("stamps the runner version in the run log, in /health, and at startup", () => {
    // v15: the runner changed (zip read/write without jszip), so the
    // stamp moves to v15 — the UI shows it next to "Runner online", so
    // a stale runner process is visible at a glance.
    expect(runner).toContain('const RUNNER_VERSION = "v15"');
    expect(runner).toContain("GISCloud runner ${RUNNER_VERSION} — Run started");
    expect(runner).toContain("version: RUNNER_VERSION");
    expect(runner).toContain("GISCloud runner ${RUNNER_VERSION} listening");
  });
  it("the legacy block shows the runner version next to the online status", () => {
    const block = readFileSync("public/legacy/giscloud.js", "utf8");
    expect(block).toContain("gcRunnerVersion");
    expect(block).toContain("Runner online");
    expect(block).toContain("version unknown — restart the runner");
  });
});
