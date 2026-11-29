import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const dataTools = vi.hoisted(() => ({ logUpload: vi.fn(async () => {}) }));
vi.mock("@/lib/field/dataTools", () => dataTools);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { GisCloudSection } from "@/components/field/GisCloudSection";

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
});

describe("GisCloudSection", () => {
  it("pre-fills the two AEDC jobs", () => {
    render(<GisCloudSection onUploadsChanged={() => {}} />);
    expect(screen.getByDisplayValue("AEDC Feeder Asset Registration")).toBeTruthy();
    expect(screen.getByDisplayValue("Issue Log")).toBeTruthy();
    expect(screen.getByDisplayValue("AEDC Customer Enumeration Map")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Run automation \(2 jobs\)/ })).toBeTruthy();
  });

  it("adds and removes jobs", () => {
    render(<GisCloudSection onUploadsChanged={() => {}} />);
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /Add job/ }));
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Remove job AEDC Feeder Asset Registration" }));
    expect(screen.getAllByPlaceholderText("AEDC Feeder Asset Registration")).toHaveLength(2);
  });

  it("mock run attaches both files and logs them as GISCloud uploads", async () => {
    const onUploadsChanged = vi.fn();
    render(<GisCloudSection onUploadsChanged={onUploadsChanged} />);
    // The second default job has an empty layer — fill it in so validation passes.
    const layerInputs = screen.getAllByPlaceholderText("Issue Log");
    fireEvent.change(layerInputs[1]!, { target: { value: "Customers" } });

    fireEvent.click(screen.getByRole("button", { name: /Run automation \(2 jobs\)/ }));

    await waitFor(
      () => expect(screen.getByText(/GISCloud downloads attached to Data Uploads/)).toBeTruthy(),
      { timeout: 10_000 },
    );
    await waitFor(() => expect(dataTools.logUpload).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(dataTools.logUpload).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "giscloud", filename: expect.stringContaining("AEDC-Feeder-Asset-Registration-Issue-Log-") }),
    );
    expect(dataTools.logUpload).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "giscloud", filename: expect.stringContaining("AEDC-Customer-Enumeration-Map-Customers-") }),
    );
    expect(onUploadsChanged).toHaveBeenCalled();
    expect(screen.getAllByText(/Downloaded/).length).toBeGreaterThan(0);
  }, 20_000);
});
