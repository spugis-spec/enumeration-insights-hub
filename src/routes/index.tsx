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
  // Share link for one date (v20.3): ?date=YYYY-MM-DD&view=
  // liveops|command|classic is passed through to the legacy
  // dashboard iframe, which opens the public view on that saved
  // date. Only these two params travel; validation happens in
  // the legacy page (EihLiveOps.parseShareLink).
  validateSearch: (s: Record<string, unknown>): { date?: string; view?: string } => ({
    ...(typeof s["date"] === "string" ? { date: s["date"] } : {}),
    ...(typeof s["view"] === "string" ? { view: s["view"] } : {}),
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
  const search = Route.useSearch();
  const params = new URLSearchParams();
  if (search.date) params.set("date", search.date);
  if (search.view) params.set("view", search.view);
  const qs = params.toString();
  const shareClean = !!search.date && !!search.view;
  return (
    <div>
      <iframe
        id="dashboard-iframe"
        src={qs ? `/legacy/index.html?${qs}` : "/legacy/index.html"}
        title="AEDC GIS Enumeration Performance Report Dashboard"
        className={shareClean ? "block h-screen w-full border-0" : "block h-[calc(100vh-3.5rem)] w-full border-0"}
      />
    </div>
  );
}
