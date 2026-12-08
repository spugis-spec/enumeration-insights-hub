import { createFileRoute } from "@tanstack/react-router";
import { DtAnalyzerTab } from "@/components/field/DtAnalyzerTab";

export const Route = createFileRoute("/underground-analyzer")({
  ssr: false,
  head: () => ({
    meta: [
      { title: "Underground DT Analyzer — AEDC Enumeration" },
      {
        name: "description",
        content: "Analyze DT survey files by feeder: counts, kVA, far-out DTs, possible duplicates across feeders and files, with a map and KML exports. No sign-in needed.",
      },
      { property: "og:title", content: "Underground DT Analyzer — AEDC Enumeration" },
      {
        property: "og:description",
        content: "DT survey analysis by feeder — counts, duplicates, map and KML. Works on uploaded files only, no sign-in needed.",
      },
    ],
  }),
  component: UndergroundAnalyzerPage,
});

// The analyzer lives on its own page, outside Field Manager, on purpose:
// it works on uploaded survey files only, so it needs no sign-in, no Field
// Manager role, no GISCloud login and no runner.
function UndergroundAnalyzerPage() {
  return (
    <div className="mx-auto max-w-[1500px] p-3 md:p-6">
      <DtAnalyzerTab />
    </div>
  );
}
