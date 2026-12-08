import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const route = readFileSync("src/routes/underground-analyzer.tsx", "utf8");
const field = readFileSync("src/routes/field.tsx", "utf8");
const header = readFileSync("src/components/AppHeader.tsx", "utf8");
const tab = readFileSync("src/components/field/DtAnalyzerTab.tsx", "utf8");

describe("Underground DT Analyzer — own page outside Field Manager", () => {
  it("has its own top-level route at /underground-analyzer rendering the analyzer", () => {
    expect(route).toContain('createFileRoute("/underground-analyzer")');
    expect(route).toContain("DtAnalyzerTab");
    expect(route).toContain("Underground DT Analyzer");
  });

  it("does NOT require sign-in or a Field Manager role", () => {
    expect(route).not.toContain("RequireAuth");
    expect(route).not.toContain("FieldRoleGate");
    expect(route).not.toContain("useAuth");
  });

  it("is gone from Field Manager", () => {
    expect(field).not.toContain('id: "analyzer"');
    expect(field).not.toContain("DtAnalyzerTab");
    expect(field).not.toContain("DT Analyzer");
  });

  it("is in the top navigation as Underground DT Analyzer", () => {
    expect(header).toContain('to="/underground-analyzer"');
    expect(header).toContain("Underground DT Analyzer");
  });

  it("is named Underground DT Analyzer on the page itself", () => {
    expect(tab).toContain("Underground DT Analyzer</h2>");
    // No bare "DT Analyzer" heading or title left: every visible occurrence
    // carries the "Underground" prefix.
    for (const m of tab.matchAll(/DT Analyzer/g)) {
      expect(tab.slice(0, m.index ?? 0)).toMatch(/Underground $/);
    }
  });
});
