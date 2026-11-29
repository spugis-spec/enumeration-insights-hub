import { describe, expect, it } from "vitest";
import {
  buildDownloadFilename,
  countCsvRows,
  mockCsvForJob,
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
  ...over,
});

describe("buildDownloadFilename", () => {
  it("builds {Project}-{Layer}-{YYYYMMDD-HHmm}.csv", () => {
    const d = new Date(2026, 10, 29, 10, 31); // local time, month is 0-based
    expect(buildDownloadFilename(job(), d)).toBe(
      "AEDC-Feeder-Asset-Registration-Issue-Log-20261129-1031.csv",
    );
  });
  it("uses the chosen format extension", () => {
    expect(buildDownloadFilename(job({ format: "KML" }), new Date(2026, 0, 2, 3, 4))).toBe(
      "AEDC-Feeder-Asset-Registration-Issue-Log-20260102-0304.kml",
    );
  });
  it("falls back when names are blank", () => {
    expect(buildDownloadFilename(job({ project: "", layer: "" }), new Date(2026, 0, 2, 3, 4))).toBe(
      "project-layer-20260102-0304.csv",
    );
  });
});

describe("slugifyName", () => {
  it("turns names into safe filename parts", () => {
    expect(slugifyName("AEDC Customer Enumeration Map")).toBe("AEDC-Customer-Enumeration-Map");
    expect(slugifyName("  Issue/Log (1) ")).toBe("Issue-Log-1");
  });
});

describe("validateJobs", () => {
  it("accepts the two default jobs (second layer filled in)", () => {
    expect(validateJobs([job(), job({ id: "j2", project: "AEDC Customer Enumeration Map", layer: "Customers" })])).toEqual([]);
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
