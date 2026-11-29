import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const dataTools = vi.hoisted(() => ({ logUpload: vi.fn(async () => {}) }));
vi.mock("@/lib/field/dataTools", () => dataTools);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { GisCloudSection } from "@/components/field/GisCloudSection";
import { toast } from "sonner";

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("GisCloudSection", () => {
  it("pre-fills the five exact AEDC jobs Immanuel supplied", () => {
    render(<GisCloudSection onUploadsChanged={() => {}} />);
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
    render(<GisCloudSection onUploadsChanged={() => {}} />);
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
    render(<GisCloudSection onUploadsChanged={onUploadsChanged} />);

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
    render(<GisCloudSection onUploadsChanged={() => {}} />);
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
    render(<GisCloudSection onUploadsChanged={() => {}} dashboardIframeId="dashboard-iframe" />);
    const selects = screen.getAllByTitle(/Which Dashboard 'Upload Data Files' box/);
    expect(selects).toHaveLength(5);
    expect(selects.map((s) => (s as HTMLSelectElement).value)).toEqual(["dss", "ht", "cust", "lt", "issues"]);
  });

  it("Check runner reports a result instead of doing nothing when the runner is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("Failed to fetch");
    }));
    try {
      render(<GisCloudSection onUploadsChanged={() => {}} />);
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
