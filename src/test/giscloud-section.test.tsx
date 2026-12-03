import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const dataTools = vi.hoisted(() => ({ logUpload: vi.fn(async () => {}) }));
vi.mock("@/lib/field/dataTools", () => dataTools);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { GisCloudSection } from "@/components/field/GisCloudSection";
import { makeMockZip } from "@/lib/giscloud";
import { toast } from "sonner";

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

/** The section is collapsed by default (v8) — open it before asserting on its body. */
function renderSection(props: { onUploadsChanged: () => void; dashboardIframeId?: string } = { onUploadsChanged: () => {} }) {
  const out = render(<GisCloudSection {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Expand GISCloud automation" }));
  return out;
}

describe("GisCloudSection", () => {
  it("pre-fills the five exact AEDC jobs Immanuel supplied", () => {
    renderSection();
    expect(screen.getAllByDisplayValue("AEDC Feeder Asset Registration")).toHaveLength(2);
    expect(screen.getAllByDisplayValue("AEDC Customer Enumeration Map")).toHaveLength(3);
    // Layer inputs use placeholder "Issue Log" for every job row.
    const layerInputs = screen.getAllByPlaceholderText("Issue Log");
    expect(layerInputs).toHaveLength(5);
    expect((layerInputs.map((el) => (el as HTMLInputElement).value))).toEqual([
      "Distribution Substation",
      "HT Pole",
      "customer_enumeration",
      "LT Pole",
      "Issue Log",
    ]);
    expect(screen.getByRole("button", { name: /Run automation \(5 jobs\)/ })).toBeTruthy();
  });

  it("adds and removes jobs", () => {
    renderSection();
    // Every project input uses the same placeholder, so this counts rows.
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: /Add job/ }));
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(6);
    // The remove button is labelled by project, and two jobs share the
    // Feeder project, so there are two identical buttons — remove the first.
    fireEvent.click(screen.getAllByRole("button", { name: "Remove job AEDC Feeder Asset Registration" })[0]!);
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(5);
  });

  it("mock run attaches all five files and logs them as GISCloud uploads", async () => {
    const onUploadsChanged = vi.fn();
    renderSection({ onUploadsChanged });

    fireEvent.click(screen.getByRole("button", { name: /Run automation \(5 jobs\)/ }));

    await waitFor(
      () => expect(screen.getByText(/GISCloud downloads attached to Data Uploads/)).toBeTruthy(),
      { timeout: 10_000 },
    );
    await waitFor(() => expect(dataTools.logUpload).toHaveBeenCalledTimes(5), { timeout: 10_000 });
    // One shared timestamp across the run, and real .zip names.
    const logged = dataTools.logUpload.mock.calls.map((c: unknown[]) => (c[0] as { filename: string }).filename);
    expect(logged).toHaveLength(5);
    expect(logged.map((f: string) => f.replace(/-\d{8}-\d{4}\.zip$/, ""))).toEqual([
      "distribution_substation-csv",
      "ht_pole-csv",
      "customer_enumeration-csv",
      "lt_pole-csv",
      "issue_log-csv",
    ]);
    const stamps = new Set(logged.map((f: string) => f.match(/-(\d{8}-\d{4})\.zip$/)?.[1]));
    expect(stamps.size).toBe(1); // same timestamp on all 5 files
    expect(onUploadsChanged).toHaveBeenCalled();
    expect(screen.getAllByText(/Downloaded/).length).toBeGreaterThan(0);
  }, 20_000);

  it("Download All picks one folder and saves every zip there, with no prompt per file", async () => {
    renderSection();
    fireEvent.click(screen.getByRole("button", { name: /Run automation \(5 jobs\)/ }));
    await waitFor(
      () => expect(screen.getByText(/GISCloud downloads attached to Data Uploads/)).toBeTruthy(),
      { timeout: 10_000 },
    );

    // Mock the File System Access API: one directory picker, files written into it.
    const written: string[] = [];
    const dirHandle = {
      name: "GISCloud exports",
      getFileHandle: vi.fn(async (name: string) => ({
        createWritable: vi.fn(async () => ({
          write: vi.fn(async () => {
            written.push(name);
          }),
          close: vi.fn(async () => {}),
        })),
      })),
    };
    Object.defineProperty(window, "showDirectoryPicker", {
      value: vi.fn(async () => dirHandle),
      configurable: true,
    });
    try {
      fireEvent.click(screen.getByRole("button", { name: /Download All \(5 zips\)/ }));
      await waitFor(() => expect(screen.getByText(/All 5 zips saved to GISCloud exports/)).toBeTruthy(), { timeout: 10_000 });
      expect(written).toHaveLength(5);
      // The attached list is newest first, so Download All writes in that order.
      expect(written.map((f) => f.replace(/-\d{8}-\d{4}\.zip$/, ""))).toEqual([
        "issue_log-csv",
        "lt_pole-csv",
        "customer_enumeration-csv",
        "ht_pole-csv",
        "distribution_substation-csv",
      ]);
      expect((window as unknown as { showDirectoryPicker: ReturnType<typeof vi.fn> }).showDirectoryPicker).toHaveBeenCalledTimes(1);
    } finally {
      // @ts-expect-error jsdom has no showDirectoryPicker — remove the mock.
      delete window.showDirectoryPicker;
    }
  }, 20_000);
});

describe("GisCloudSection (Dashboard, v2)", () => {
  it("shows a Dashboard box per job, defaulting to dss / ht / cust / lt / issues", () => {
    renderSection({ onUploadsChanged: () => {}, dashboardIframeId: "dashboard-iframe" });
    const selects = screen.getAllByTitle(/Which Dashboard 'Upload Data Files' box/);
    expect(selects).toHaveLength(5);
    expect(selects.map((s) => (s as HTMLSelectElement).value)).toEqual(["dss", "ht", "cust", "lt", "issues"]);
  });

  it("Check runner reports a result instead of doing nothing when the runner is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("Failed to fetch");
    }));
    try {
      renderSection();
      // Wait for the mount-time runner check to settle (the button reads
      // "Checking runner…" while it runs).
      await waitFor(() => expect(screen.getByRole("button", { name: /Check runner/ })).toBeTruthy(), { timeout: 10_000 });
      fireEvent.click(screen.getByRole("button", { name: /Check runner/ }));
      await waitFor(() => expect(toast.error).toHaveBeenCalled(), { timeout: 10_000 });
      const msg = String((toast.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)?.[0] ?? "");
      expect(msg).toMatch(/Runner is not running/);
      expect(msg).toMatch(/npm run giscloud/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("GisCloudSection collapsed by default (v8)", () => {
  it("starts collapsed with a one-line summary, expands on toggle, and remembers the choice", () => {
    render(<GisCloudSection onUploadsChanged={() => {}} />);
    // Jobs hidden; the summary line is visible instead.
    expect(screen.queryByPlaceholderText("AEDC Feeder Asset Registration")).toBeNull();
    expect(screen.getByText(/No run yet/)).toBeTruthy();
    expect(window.localStorage.getItem("eih_giscloud_section_collapsed")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand GISCloud automation" }));
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(5);
    expect(window.localStorage.getItem("eih_giscloud_section_collapsed")).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "Collapse GISCloud automation" }));
    expect(screen.queryByPlaceholderText("AEDC Feeder Asset Registration")).toBeNull();
    expect(window.localStorage.getItem("eih_giscloud_section_collapsed")).toBe("1");
  });

  it("stays expanded on a fresh render when that was the saved choice", () => {
    window.localStorage.setItem("eih_giscloud_section_collapsed", "0");
    render(<GisCloudSection onUploadsChanged={() => {}} />);
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(5);
  });
});

describe("GisCloudSection retry (v8)", () => {
  type RunJob = { jobId: string; project: string; layer: string; format: string; status: string; error?: string; filename?: string };
  /**
   * Fake runner: /health answers, each POST /run starts a run whose
   * result is decided by the next plan function, and each run polls
   * "running" once before returning its planned result. Downloads
   * return a real (mock) zip so the attach step works.
   */
  function installRunnerStub(plans: Array<(jobs: { id: string; project: string; layer: string; format: string }[]) => RunJob[]>) {
    const posts: { jobs: { id: string }[] }[] = [];
    const runJobs = new Map<string, RunJob[]>();
    const pollCounts = new Map<string, number>();
    let n = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/health")) return { ok: true, status: 200, json: async () => ({ playwright: true }) };
      if (u.endsWith("/api/giscloud/run") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { jobs: { id: string; project: string; layer: string; format: string }[] };
        posts.push(body);
        const runId = `run-${++n}`;
        const plan = plans[Math.min(posts.length - 1, plans.length - 1)]!;
        runJobs.set(runId, plan(body.jobs));
        return { ok: true, status: 202, json: async () => ({ runId }) };
      }
      const m = u.match(/\/api\/giscloud\/runs\/([\w-]+)$/);
      if (m) {
        const runId = m[1]!;
        const count = (pollCounts.get(runId) ?? 0) + 1;
        pollCounts.set(runId, count);
        const jobs = runJobs.get(runId) ?? [];
        const base = { id: runId, mode: "live", testLoginOnly: false, startedAt: new Date().toISOString(), files: [], log: [] };
        if (count === 1) {
          return { ok: true, status: 200, json: async () => ({ ...base, state: "running", jobs: jobs.map((j) => ({ ...j, status: "queued" })) }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...base,
            state: "done",
            finishedAt: new Date().toISOString(),
            jobs,
            files: jobs.filter((j) => j.status === "downloaded").map((j) => ({ filename: j.filename, size: 100, rows: 1 })),
          }),
        };
      }
      if (u.includes("/api/giscloud/downloads/")) {
        return { ok: true, status: 200, blob: async () => makeMockZip("A,B\n1,2\n", "x.csv") };
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    return { posts };
  }

  /** Live mode (mock off) with credentials, so the run goes through the runner stub. */
  function startLiveRun() {
    renderSection();
    fireEvent.click(screen.getByLabelText(/Mock \/ Dry-run mode/));
    fireEvent.change(screen.getByPlaceholderText("you@example.com"), { target: { value: "test@example.com" } });
    fireEvent.change(screen.getByPlaceholderText("Your GISCloud password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: /Run automation \(5 jobs\)/ }));
  }

  const downloaded = (j: { id: string; project: string; layer: string; format: string }): RunJob => ({
    jobId: j.id,
    project: j.project,
    layer: j.layer,
    format: j.format,
    status: "downloaded",
    filename: `${j.layer.toLowerCase().replace(/[^a-z0-9]+/g, "_")}-csv-20261129-1531.zip`,
  });
  const failed = (j: { id: string; project: string; layer: string; format: string }, error: string): RunJob => ({
    jobId: j.id,
    project: j.project,
    layer: j.layer,
    format: j.format,
    status: "failed",
    error,
  });

  it("a failed job gets a Retry button that re-runs only that job and updates it in place", async () => {
    const { posts } = installRunnerStub([
      (jobs) => [failed(jobs[0]!, "no such layer"), ...jobs.slice(1).map(downloaded)],
      (jobs) => jobs.map(downloaded),
    ]);
    try {
      startLiveRun();
      await waitFor(() => expect(screen.getByRole("button", { name: "Retry all failed (1)" })).toBeTruthy(), { timeout: 10_000 });
      expect(posts).toHaveLength(1);
      expect(posts[0]!.jobs).toHaveLength(5);

      const failedJobId = posts[0]!.jobs[0]!.id;
      fireEvent.click(screen.getByRole("button", { name: "Retry AEDC Feeder Asset Registration / Distribution Substation" }));
      // The retry posts only the failed job…
      await waitFor(() => expect(posts).toHaveLength(2), { timeout: 10_000 });
      expect(posts[1]!.jobs).toHaveLength(1);
      expect(posts[1]!.jobs[0]!.id).toBe(failedJobId);
      // …and the job's row updates in place: all 5 downloaded, no Retry left.
      await waitFor(() => expect(screen.getAllByText("Downloaded")).toHaveLength(5), { timeout: 10_000 });
      expect(screen.queryByRole("button", { name: /Retry all failed/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /Retry AEDC Feeder Asset Registration/ })).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);

  it("Retry all failed retries one job at a time, in order, and a job that fails again stays retryable", async () => {
    const { posts } = installRunnerStub([
      (jobs) => [failed(jobs[0]!, "no such layer"), failed(jobs[1]!, "timed out"), ...jobs.slice(2).map(downloaded)],
      (jobs) => jobs.map(downloaded),
      (jobs) => jobs.map((j) => failed(j, "export timed out")),
    ]);
    try {
      startLiveRun();
      await waitFor(() => expect(screen.getByRole("button", { name: "Retry all failed (2)" })).toBeTruthy(), { timeout: 10_000 });
      fireEvent.click(screen.getByRole("button", { name: "Retry all failed (2)" }));
      // Sequential: one POST per failed job, each with only that job, in order.
      await waitFor(() => expect(posts).toHaveLength(3), { timeout: 15_000 });
      expect(posts[1]!.jobs).toHaveLength(1);
      expect(posts[2]!.jobs).toHaveLength(1);
      expect(posts[1]!.jobs[0]!.id).toBe(posts[0]!.jobs[0]!.id);
      expect(posts[2]!.jobs[0]!.id).toBe(posts[0]!.jobs[1]!.id);
      // First job recovered, second failed again — still failed, still retryable.
      await waitFor(() => expect(screen.getByRole("button", { name: "Retry all failed (1)" })).toBeTruthy(), { timeout: 15_000 });
      expect(screen.getAllByText("Downloaded")).toHaveLength(4);
      expect(screen.getByText("export timed out")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry AEDC Feeder Asset Registration / HT Pole" })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);
});

describe("GisCloudSection merge-first routing (v12)", () => {
  it("mock run sends downloaded files to the Merge Feeders tool, never straight to an upload box", async () => {
    const iframe = document.createElement("iframe");
    iframe.id = "dashboard-iframe";
    document.body.appendChild(iframe);
    const postMessage = vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(() => {});
    try {
      renderSection({ onUploadsChanged: () => {}, dashboardIframeId: "dashboard-iframe" });
      fireEvent.click(screen.getByRole("button", { name: /Run automation \(5 jobs\)/ }));

      await waitFor(
        () => expect(screen.getByText(/GISCloud downloads attached to Data Uploads/)).toBeTruthy(),
        { timeout: 10_000 },
      );
      // Every file was posted to the Merge Feeders tool as its zip…
      // (wait for all five posts — the Attached list heading appears
      // after the first file, long before the run finishes).
      await waitFor(
        () => expect(postMessage.mock.calls.filter((c) => (c[0] as { type?: string }).type === "giscloud-merge-file")).toHaveLength(5),
        { timeout: 15_000 },
      );
      const types = postMessage.mock.calls.map((c) => (c[0] as { type?: string }).type);
      // …and none was ever posted straight into an upload box.
      expect(types).not.toContain("giscloud-file");
      for (const call of postMessage.mock.calls) {
        const msg = call[0] as { blob?: unknown };
        expect(msg.blob).toBeInstanceOf(Blob);
      }
      // The log says what actually happened now — one status line per file.
      expect(screen.getAllByText(/Sent to Merge Feeders tool/)).toHaveLength(5);
      expect(screen.queryByText(/is in the .* upload box/)).toBeNull();
    } finally {
      postMessage.mockRestore();
      iframe.remove();
    }
  }, 20_000);
});
