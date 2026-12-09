import { createFileRoute } from "@tanstack/react-router";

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
// GISCloud automation (v18.4) lives INSIDE that dashboard — in its Upload
// Data Files card (public/legacy/giscloud.js), as a collapsible block next
// to the Merge Feeders tool — so this route renders only the iframe again.
// It used to be a React section above the iframe (v2–v18.2); Immanuel
// looks for it in the Data Upload card in Admin Mode, and the legacy page
// already recognises him by his owner UID, so the section is admin-only
// there without the role-field gate that hid it from him in v18.2.
function Index() {
  return (
    <div>
      <iframe
        id="dashboard-iframe"
        src="/legacy/index.html"
        title="AEDC GIS Enumeration Performance Report Dashboard"
        className="block h-[calc(100vh-3.5rem)] w-full border-0"
      />
    </div>
  );
}
