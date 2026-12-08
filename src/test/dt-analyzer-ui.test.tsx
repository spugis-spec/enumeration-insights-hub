import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as XLSX from "xlsx";
import { loadAnalyzerAnalysis } from "@/lib/field/analyzerStore";
import { installFakeIndexedDb, uninstallFakeIndexedDb } from "./fakeIndexedDb";

// jsdom has no File/Blob.arrayBuffer; the app uses file.arrayBuffer() in
// modern browsers, so tests polyfill it through FileReader.
if (typeof File.prototype.arrayBuffer !== "function") {
  (File.prototype as any).arrayBuffer = function (this: Blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as ArrayBuffer);
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(this);
    });
  };
}

// Leaflet needs a real browser map; stub it and check the component drives it
// through the same calls GisMap uses.
const leaflet = vi.hoisted(() => {
  const layer = { addTo: vi.fn(() => layer), clearLayers: vi.fn(), bindPopup: vi.fn(() => layer) };
  const mapObj = { setView: vi.fn(() => mapObj), remove: vi.fn(), fitBounds: vi.fn() };
  return {
    default: {
      map: vi.fn(() => mapObj),
      tileLayer: vi.fn(() => layer),
      layerGroup: vi.fn(() => layer),
      canvas: vi.fn(() => ({})),
      circleMarker: vi.fn(() => layer),
      marker: vi.fn(() => layer),
      divIcon: vi.fn((opts: Record<string, unknown>) => ({ options: opts })),
      polyline: vi.fn(() => layer),
      latLngBounds: vi.fn(() => ({})),
    },
  };
});
vi.mock("leaflet", () => leaflet);

import { DtAnalyzerTab } from "@/components/field/DtAnalyzerTab";

const captured: Blob[] = [];
beforeEach(() => {
  captured.length = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob) => { captured.push(blob); return "blob:mock"; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

function xlsxFile(name: string, aoa: unknown[][]) {
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" });
  return new File([buf], name, { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

const HEADERS = ["DT Name", "DT SLRN", "DT Rating kVA", "DT Metering Status", "Latitude", "Longitude", "11kV Feeder Name"];
const APO = "132KV APO TS_33KV FDR H5_R6_2B";
const JABI = "132KV JABI TS_33KV FDR 1";

function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsText(blob);
  });
}

describe("DtAnalyzerTab — mock end-to-end", () => {
  it("flags a cross-file same-feeder duplicate, a far-out DT, and downloads a per-DT KML", async () => {
    render(<DtAnalyzerTab />);
    expect(screen.getByText(/Works on uploaded files only — no GISCloud login needed/)).toBeInTheDocument();

    // File 1: four DTs on APO, one of them 5 km from the cluster.
    // File 2: the same DT again on the SAME feeder (cross-file duplicate),
    // plus one DT on JABI.
    const f1 = xlsxFile("survey-1.xlsx", [
      HEADERS,
      ["Alpha S/S", "S1", "500", "Metered", "9.0765", "7.3986", APO],
      ["Bravo", "S2", "300", "Metered", "9.0766", "7.3990", APO],
      ["Charlie", "S3", "500", "", "9.0764", "7.3985", APO],
      ["FarOne", "S4", "200", "", "9.1215", "7.3986", APO],
    ]);
    const f2 = xlsxFile("survey-2.xlsx", [
      HEADERS,
      ["Alpha S/S", "S1", "500", "Metered", "9.0765", "7.3986", APO],
      ["Delta", "S5", "500", "Metered", "9.0800", "7.4000", JABI],
    ]);
    const input = screen.getByLabelText("Choose files to analyze", { selector: "input" });
    fireEvent.change(input, { target: { files: [f1, f2] } });

    // Stats: 6 DTs, 2 feeders, 2 possible duplicates — Alpha/Alpha (same SLRN,
    // same spot, same name) plus Charlie, which sits within 30 m of the
    // file-2 Alpha on the same feeder, so it counts as a cross-file dup.
    // (Bravo is ~45 m away, outside the 30 m same-spot window.)
    await waitFor(() => expect(screen.getByText("possible duplicates")).toBeInTheDocument());
    expect(screen.getByText("DTs in total").previousElementSibling).toHaveTextContent("6");
    expect(screen.getByText("feeders").previousElementSibling).toHaveTextContent("2");
    expect(screen.getByText("possible duplicates").previousElementSibling).toHaveTextContent("2");

    // Duplicates table: the cross-file pairs, labelled Across: files.
    const dupHeading = screen.getByText("Possible duplicates across feeders and files");
    expect(dupHeading).toBeInTheDocument();
    expect(screen.getAllByText("files", { selector: "td" })).toHaveLength(2);
    expect(screen.getByText(/Same SLRN/)).toBeInTheDocument();

    // Google Maps links for the pairs open in a new tab.
    const bothLinks = screen.getAllByRole("link", { name: "Both" });
    expect(bothLinks).toHaveLength(2);
    const both = bothLinks[0]!;
    expect(both).toHaveAttribute("href", expect.stringContaining("google.com/maps/dir/"));
    expect(both).toHaveAttribute("target", "_blank");
    expect(both).toHaveAttribute("rel", "noopener");
    expect(screen.getAllByRole("link", { name: "A" })[0]).toHaveAttribute(
      "href", "https://www.google.com/maps/search/?api=1&query=9.0765,7.3986",
    );
    // Per-pair in-app view and the prominent both-feeders KML button.
    expect(screen.getAllByRole("button", { name: "View on map" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: "KML — both feeders" }).length).toBeGreaterThan(0);

    // Blinking duplicates: the 3 duplicate DTs (Alpha in both files, plus
    // Charlie) get divIcon markers with a pulsing ring and a blinking dot;
    // the 3 non-duplicate DTs (Bravo, FarOne, Delta) get plain circleMarkers.
    const L = leaflet.default;
    expect(L.divIcon).toHaveBeenCalledTimes(3);
    for (const call of L.divIcon.mock.calls) {
      const opts = call[0] as { className: string; html: string };
      expect(opts.className).toBe("dt-dup-marker");
      expect(opts.html).toContain("dt-dup-pulse");
      expect(opts.html).toContain("dt-dup-dot");
    }
    expect(L.circleMarker).toHaveBeenCalledTimes(3);
    // The lines joining each pair pulse too.
    expect(L.polyline).toHaveBeenCalledTimes(2);
    for (const call of L.polyline.mock.calls) {
      expect((call[1] as { className?: string }).className).toBe("dt-dup-line");
    }
    // Toggle off: duplicates become plain circleMarkers, no new blinking ones.
    const divBefore = L.divIcon.mock.calls.length;
    const circBefore = L.circleMarker.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Blinking duplicates: on" }));
    expect(screen.getByRole("button", { name: "Blinking duplicates: off" })).toBeInTheDocument();
    expect(L.divIcon.mock.calls.length).toBe(divBefore);
    expect(L.circleMarker.mock.calls.length).toBe(circBefore + 6);
    expect(L.polyline.mock.calls[2]![1]).not.toHaveProperty("className", "dt-dup-line");
    // Toggle back on: the blinking markers return.
    fireEvent.click(screen.getByRole("button", { name: "Blinking duplicates: off" }));
    expect(L.divIcon.mock.calls.length).toBe(divBefore + 3);

    // Far-out: search for FarOne and the flag line shows.
    fireEvent.change(screen.getByLabelText("Search DT names"), { target: { value: "FarOne" } });
    await waitFor(() =>
      expect(screen.getByText(/More than 3 km from the rest of this feeder: FarOne/)).toBeInTheDocument(),
    );

    // Per-DT KML: search Alpha, click its KML button, check the download.
    fireEvent.change(screen.getByLabelText("Search DT names"), { target: { value: "Alpha" } });
    const perDt = (await screen.findAllByTitle("Download a KML with just Alpha S/S"))[0]!;
    fireEvent.click(perDt);
    await waitFor(() => expect(captured.length).toBeGreaterThan(0));
    const kml = await blobText(captured[captured.length - 1]!);
    expect(kml).toContain("<Placemark><name>Alpha S/S</name>");
    expect(kml).toContain("<coordinates>7.3986,9.0765,0</coordinates>");
    expect((kml.match(/<Placemark>/g) ?? []).length).toBe(1);
  });
});

describe("DtAnalyzerTab — saved analysis survives a refresh", () => {
  beforeEach(() => installFakeIndexedDb());
  afterEach(() => uninstallFakeIndexedDb());

  function surveyFiles() {
    // File 1: four DTs on APO, one of them 5 km from the cluster.
    // File 2: the same DT again on the SAME feeder (cross-file duplicate),
    // plus one DT on JABI.
    const f1 = xlsxFile("survey-1.xlsx", [
      HEADERS,
      ["Alpha S/S", "S1", "500", "Metered", "9.0765", "7.3986", APO],
      ["Bravo", "S2", "300", "Metered", "9.0766", "7.3990", APO],
      ["Charlie", "S3", "500", "", "9.0764", "7.3985", APO],
      ["FarOne", "S4", "200", "", "9.1215", "7.3986", APO],
    ]);
    const f2 = xlsxFile("survey-2.xlsx", [
      HEADERS,
      ["Alpha S/S", "S1", "500", "Metered", "9.0765", "7.3986", APO],
      ["Delta", "S5", "500", "Metered", "9.0800", "7.4000", JABI],
    ]);
    return { f1, f2 };
  }

  async function uploadBoth() {
    const { f1, f2 } = surveyFiles();
    const input = screen.getByLabelText("Choose files to analyze", { selector: "input" });
    fireEvent.change(input, { target: { files: [f1, f2] } });
    await waitFor(() => expect(screen.getByText("possible duplicates")).toBeInTheDocument());
    expect(screen.getByText("DTs in total").previousElementSibling).toHaveTextContent("6");
    return { f1, f2 };
  }

  it("saves an analysis on upload and restores it on a fresh mount", async () => {
    const { unmount } = render(<DtAnalyzerTab />);
    await uploadBoth();
    await waitFor(async () => {
      const saved = await loadAnalyzerAnalysis();
      expect(saved).not.toBeNull();
      expect(saved!.feeders.reduce((a, f) => a + f.dts.length, 0)).toBe(6);
      expect(saved!.files).toEqual(["survey-1.xlsx", "survey-2.xlsx"]);
    });
    unmount();

    render(<DtAnalyzerTab />);
    const note = await waitFor(() => screen.getByText(/Restored your last analysis from/));
    expect(note.textContent).toContain("survey-1.xlsx");
    expect(note.textContent).toContain("survey-2.xlsx");
    expect(screen.getByText("DTs in total").previousElementSibling).toHaveTextContent("6");
    // The restored analysis is fully usable: duplicates and the map data are there.
    expect(screen.getByText(/Same SLRN/)).toBeInTheDocument();
  });

  it("Start over clears the saved analysis so a fresh mount opens empty", async () => {
    const { unmount } = render(<DtAnalyzerTab />);
    await uploadBoth();
    await waitFor(async () => expect(await loadAnalyzerAnalysis()).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Start over" }));
    await waitFor(async () => expect(await loadAnalyzerAnalysis()).toBeNull());
    expect(screen.queryByText("possible duplicates")).not.toBeInTheDocument();
    unmount();

    render(<DtAnalyzerTab />);
    expect(screen.queryByText(/Restored your last analysis from/)).not.toBeInTheDocument();
    expect(screen.queryByText("possible duplicates")).not.toBeInTheDocument();
  });

  it("asks before replacing a saved analysis, and keeps the old one when refused", async () => {
    const origConfirm = window.confirm;
    const confirm = vi.fn(() => false);
    (window as unknown as { confirm: typeof window.confirm }).confirm = confirm;
    try {
      render(<DtAnalyzerTab />);
      const { f2 } = await uploadBoth();
      const input = screen.getByLabelText("Choose files to analyze", { selector: "input" });

      fireEvent.change(input, { target: { files: [f2] } });
      await waitFor(() => expect(confirm).toHaveBeenCalled());
      expect(screen.getByText("DTs in total").previousElementSibling).toHaveTextContent("6");
      expect((await loadAnalyzerAnalysis())!.files).toEqual(["survey-1.xlsx", "survey-2.xlsx"]);

      confirm.mockReturnValue(true);
      fireEvent.change(input, { target: { files: [f2] } });
      await waitFor(() => expect(screen.getByText("DTs in total").previousElementSibling).toHaveTextContent("2"));
      expect((await loadAnalyzerAnalysis())!.files).toEqual(["survey-2.xlsx"]);
    } finally {
      (window as unknown as { confirm: typeof window.confirm }).confirm = origConfirm;
    }
  });

  it("still works for the session when IndexedDB is unavailable, and says so", async () => {
    uninstallFakeIndexedDb();
    render(<DtAnalyzerTab />);
    await waitFor(() => expect(screen.getByText(/won't survive a refresh/)).toBeInTheDocument());
    const { f1 } = surveyFiles();
    fireEvent.change(screen.getByLabelText("Choose files to analyze", { selector: "input" }), { target: { files: [f1] } });
    await waitFor(() => expect(screen.getByText("possible duplicates")).toBeInTheDocument());
    expect(await loadAnalyzerAnalysis()).toBeNull();
  });
});
