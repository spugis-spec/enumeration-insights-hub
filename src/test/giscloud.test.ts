import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  buildDownloadFilename,
  buildRunFilenames,
  countCsvRows,
  dashboardSlotForJob,
  DEFAULT_GIS_CLOUD_JOBS,
  extractCsvFromZip,
  gisCloudFormatLinkText,
  groupGisCloudJobsByProject,
  layerSourceName,
  loadGisCloudJobs,
  makeMockZip,
  mockCsvForJob,
  sendGisCloudFileToDashboard,
  slugifyName,
  validateJobs,
  type GisCloudJob,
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

describe("sendGisCloudFileToDashboard", () => {
  const file = { filename: "issue_log-csv-20261129-1531.zip", text: "A,B\n1,2\n", format: "CSV" };
  it("posts a CSV (inside its .zip download) into the Dashboard iframe's window, with the inner CSV name", () => {
    const postMessage = vi.fn();
    const iframe = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
    expect(sendGisCloudFileToDashboard(iframe, file, "issues", { project: "AEDC Feeder Asset Registration", layer: "Issue Log" })).toBe(true);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "giscloud-file", slot: "issues", filename: file.filename, innerFilename: "issue_log.csv" }),
      window.location.origin,
    );
  });
  it("refuses non-CSV formats (the Dashboard boxes only take spreadsheets) and a missing iframe", () => {
    const postMessage = vi.fn();
    const iframe = { contentWindow: { postMessage } } as unknown as HTMLIFrameElement;
    expect(sendGisCloudFileToDashboard(iframe, { ...file, format: "SHP" }, "issues", { project: "P", layer: "L" })).toBe(false);
    expect(sendGisCloudFileToDashboard(null, file, "issues", { project: "P", layer: "L" })).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();
  });
});
