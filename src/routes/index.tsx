import { createFileRoute } from "@tanstack/react-router";
import { GisCloudSection } from "@/components/field/GisCloudSection";
import { useRole } from "@/lib/field/data";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "AEDC GIS Enumeration Performance Dashboard" },
      { name: "description", content: "Upload GIS enumeration data, generate daily reports, track enumerators and export styled Excel reports." },
      { property: "og:title", content: "AEDC GIS Enumeration Performance Dashboard" },
      { property: "og:description", content: "Daily and monthly GIS enumeration performance reporting for AEDC." },
    ],
  }),
  component: Index,
});

// The full report workflow (uploads, rosters, pairings, report generation,
// monthly tracking, Excel export) runs unchanged from the original dashboard.
//
// GISCloud automation lives here now (v2) — on the Dashboard, directly
// above the Data Upload card — instead of in the Field Manager. The
// Dashboard is the legacy page inside the iframe below, so the section
// posts each downloaded CSV into that iframe's Upload Data Files boxes
// (see the bridge in public/legacy/index.html) and the file is then ready
// for the Merge Feeders tool in that same card, with no section switch.
//
// Admin-only (v18.2): supervisors can see the dashboard, but the
// automation — runner status, login details, export jobs — is Immanuel's
// alone, so the section and the "How it flows" note below it render only
// when the signed-in user's role is "admin".
function Index() {
  const role = useRole();
  const isAdmin = role.data?.role === "admin";
  return (
    <div>
      {isAdmin && (
        <div id="giscloud-automation" className="mx-auto max-w-7xl px-4 pt-4">
          <GisCloudSection
            onUploadsChanged={() => {}}
            dashboardIframeId="dashboard-iframe"
            title="GISCloud automation — Dashboard Data Upload"
          />
          <p className="mt-2 text-sm text-muted-foreground">
            How it flows: run the export above → the file appears in the{" "}
            <b>Upload Data Files</b> boxes below → open the{" "}
            <b>🧩 Merge Feeders tool</b> in that same card and continue with report generation.
          </p>
        </div>
      )}
      <iframe
        id="dashboard-iframe"
        src="/legacy/index.html"
        title="AEDC GIS Enumeration Performance Report Dashboard"
        className="block h-[calc(100vh-3.5rem)] w-full border-0"
      />
    </div>
  );
}
