import { createFileRoute } from "@tanstack/react-router";
import { BuildingCodeAnalyzer } from "@/components/BuildingCodeAnalyzer";

export const Route = createFileRoute("/building-code-analyzer")({
  ssr: false,
  head: () => ({
    meta: [
      { title: "Building Code Analyzer — AEDC Enumeration" },
      {
        name: "description",
        content: "Cross-check field work points against the building-footprint shapefile: flag points that don't sit inside their entered building code's boundary, on a satellite map with arrows to the mistakes. No sign-in needed.",
      },
      { property: "og:title", content: "Building Code Analyzer — AEDC Enumeration" },
      {
        property: "og:description",
        content: "Building code mistake checker — shapefile + work data, blinking errors and arrows on satellite imagery. Works on uploaded files only, no sign-in needed.",
      },
    ],
  }),
  component: BuildingCodeAnalyzerPage,
});

// Like the Underground DT Analyzer, this page lives outside Field Manager:
// it works on uploaded files only (shapefile + work data, held in the
// browser), so it needs no sign-in, no Field Manager role and no cloud —
// and therefore no Firebase rules change.
function BuildingCodeAnalyzerPage() {
  return (
    <div className="mx-auto max-w-[1500px] p-3 md:p-6">
      <BuildingCodeAnalyzer />
    </div>
  );
}
