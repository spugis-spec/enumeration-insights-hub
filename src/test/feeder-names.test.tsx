import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { shortFeederName } from "@/lib/field/feederNames";
import { buildModel } from "@/lib/field/data";
import { OverviewTab } from "@/components/field/OverviewTab";

describe("shortFeederName", () => {
  it("shortens the Central Area example to the part after 33KV", () => {
    expect(shortFeederName("132KV CENTRAL AREA TS_33KV FDR 5_PL_PL")).toBe("FDR 5_PL_PL");
  });

  it("shortens the Apo example to the part after 33KV", () => {
    expect(shortFeederName("132KV APO TS_33KV FDR H5_R6_2B")).toBe("FDR H5_R6_2B");
  });

  it("leaves a name with no 33KV unchanged", () => {
    expect(shortFeederName("Gwagwalada 11kV Feeder")).toBe("Gwagwalada 11kV Feeder");
  });

  it("leaves a name with nothing after 33KV unchanged", () => {
    expect(shortFeederName("132KV APO TS_33KV")).toBe("132KV APO TS_33KV");
    expect(shortFeederName("33KV")).toBe("33KV");
    expect(shortFeederName("132KV APO TS_33KV   ")).toBe("132KV APO TS_33KV");
  });

  it("uses the LAST occurrence of 33KV when it appears twice", () => {
    expect(shortFeederName("132KV X TS_33KV FDR 33KV Y")).toBe("Y");
    expect(shortFeederName("33KV A 33KV B")).toBe("B");
  });

  it("trims the remainder and handles empty input", () => {
    expect(shortFeederName("132KV APO TS_33KV   FDR 1  ")).toBe("FDR 1");
    expect(shortFeederName("")).toBe("");
    expect(shortFeederName(null)).toBe("");
    expect(shortFeederName(undefined)).toBe("");
  });
});

describe("OverviewTab feeder summary (display only)", () => {
  it("shows the short name in the table row while the model keeps the full name", () => {
    const fullName = "132KV CENTRAL AREA TS_33KV FDR 5_PL_PL";
    const m = buildModel({
      feeders: [{ id: "f1", feeder_id: "509201", feeder_name: fullName, locked: false, area: "APO", feeder_type: null, est_customer_points: null, start_date: null }],
      dts: [{ id: "d1", dt_id: "D1", feeder_id: "509201", dt_name: "Alpha DT", dt_type: null, status: "unassigned", status_note: null }],
      enumerators: [],
      allocations: [],
      submissions: [],
      vehicles: [],
      trips: [],
    });

    render(<OverviewTab m={m} goTo={() => {}} />);

    // The row shows the short name…
    const row = screen.getByRole("row", { name: /FDR 5_PL_PL/ });
    expect(within(row).getByText("FDR 5_PL_PL")).toBeInTheDocument();
    // …with the full name one hover away (title tooltip)…
    expect(within(row).getByText("FDR 5_PL_PL").getAttribute("title")).toBe(fullName);
    // …and the full name is NOT shown as visible text anywhere.
    expect(screen.queryByText(fullName)).toBeNull();
    // …while the underlying model data still carries the full name.
    expect(m.feeders[0]!.feeder_name).toBe(fullName);
  });
});
