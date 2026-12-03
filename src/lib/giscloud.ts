/**
 * GISCloud automation — shared types and pure helpers.
 *
 * The GISCloud admin will not issue an API key, so the automation drives the
 * real viewer (https://viewer.giscloud.com/) with Playwright instead of the
 * REST API. See GIS_CLOUD_AUTOMATION.md and server/giscloud/runner.mjs.
 *
 * Storage note (important): the Field Manager does NOT store uploaded file
 * bytes anywhere. UploadsTab parses files in the browser and saves the rows
 * into Firestore collections; the `uploads` collection only keeps a summary
 * log (filename, rows read, saved counts). GISCloud downloads are therefore
 * attached in exactly the same way:
 *   1. the file bytes live in the runner's downloads folder AND in a small
 *      IndexedDB store in the browser (`eih-giscloud` / `files`), so the
 *      user can re-download them from the Data Upload tab, and
 *   2. a summary row is written with logUpload({ kind: "giscloud", ... })
 *      so it shows up in the same Upload history table as a manual upload,
 *      with the note "GISCloud · <project> · <layer>".
 * Files larger than MAX_BROWSER_FILE_BYTES are kept server-side only (the
 * log row is still written) — see saveGisCloudFile.
 */

export const GIS_CLOUD_VIEWER_URL = "https://viewer.giscloud.com/";
export const GIS_CLOUD_RUNNER_DEFAULT_URL = "http://localhost:8787";
export const GIS_CLOUD_RUNNER_PORT = 8787;

export const GIS_CLOUD_FORMATS = ["CSV", "SHP", "KML", "GPX", "DXF"] as const;
export type GisCloudFormat = (typeof GIS_CLOUD_FORMATS)[number];

/**
 * Dashboard upload slot — the box in the Dashboard's "Upload Data Files"
 * card (public/legacy/index.html) the file is sent to. Those boxes are the
 * Dashboard's own store: the legacy page keeps the parsed rows in-memory in
 * `uploadedData` and feeds them to the Merge Feeders tool / Generate Report.
 * They are NOT the Field Manager Firestore upload log, so a GISCloud file
 * must be posted into the Dashboard iframe (see GIS_CLOUD_AUTOMATION.md)
 * as well as logged with logUpload().
 */
export const DASHBOARD_SLOTS = ["dss", "ht", "lt", "cust", "issues"] as const;
export type DashboardSlot = (typeof DASHBOARD_SLOTS)[number];
export const DASHBOARD_SLOT_LABELS: Record<DashboardSlot, string> = {
  dss: "DT / Substation",
  ht: "HT Pole",
  lt: "LT Pole",
  cust: "Customer Enumeration",
  issues: "Issue Log",
};

/**
 * Best guess for a job's Dashboard slot from its project / layer names.
 * The layer wins over the project: "LT Pole" under the Customer
 * Enumeration Map goes to the LT box, not the Customer Enumeration box
 * (and "Issue Log" under either project goes to the Issue Log box).
 */
export function dashboardSlotForJob(job: Pick<GisCloudJob, "project" | "layer">): DashboardSlot {
  const layer = job.layer.toLowerCase();
  const hay = `${job.project} ${job.layer}`.toLowerCase();
  if (/issue/.test(layer)) return "issues";
  if (/\blt\b|low tension/.test(layer)) return "lt";
  if (/\bht\b|high tension/.test(layer)) return "ht";
  if (/customer|enumeration|\bcust\b/.test(hay)) return "cust";
  return "dss";
}

/**
 * The 5 exact export jobs Immanuel supplied on 2026-11-29 (all CSV, runner
 * downloads folder — blank outputFolder). Verified live against the viewer
 * the same day: both projects exist under "Maps Shared With Me" (owner
 * Uche_Anyalewechi) and all 5 layers exist with exactly these names.
 * There is deliberately NO "AEDC Feeder Asset Registration / Issue Log"
 * job — Immanuel's list has Issue Log only under the Enumeration Map.
 */
export const DEFAULT_GIS_CLOUD_JOBS: GisCloudJob[] = [
  {
    id: "job-feeder-distribution-substation",
    project: "AEDC Feeder Asset Registration",
    layer: "Distribution Substation",
    format: "CSV",
    outputFolder: "",
    dashboardSlot: "dss",
  },
  {
    id: "job-feeder-ht-pole",
    project: "AEDC Feeder Asset Registration",
    layer: "HT Pole",
    format: "CSV",
    outputFolder: "",
    dashboardSlot: "ht",
  },
  {
    id: "job-enumeration-customer_enumeration",
    project: "AEDC Customer Enumeration Map",
    layer: "customer_enumeration",
    format: "CSV",
    outputFolder: "",
    dashboardSlot: "cust",
  },
  {
    id: "job-enumeration-lt-pole",
    project: "AEDC Customer Enumeration Map",
    layer: "LT Pole",
    format: "CSV",
    outputFolder: "",
    dashboardSlot: "lt",
  },
  {
    id: "job-enumeration-issue-log",
    project: "AEDC Customer Enumeration Map",
    layer: "Issue Log",
    format: "CSV",
    outputFolder: "",
    dashboardSlot: "issues",
  },
];

export interface GisCloudJob {
  id: string;
  /** Exact project name as shown under "Maps Shared With Me". */
  project: string;
  /** Exact layer name as shown in the project's layer list. */
  layer: string;
  format: GisCloudFormat;
  /** Sub-folder under the runner's downloads folder ("" = downloads root). */
  outputFolder: string;
  /** Which Dashboard "Upload Data Files" box the file is sent to. */
  dashboardSlot: DashboardSlot;
}

export type GisCloudJobStatus =
  | "queued"
  | "logging-in"
  | "opening-project"
  | "finding-layer"
  | "exporting"
  | "downloading"
  | "downloaded"
  | "failed";

export const GIS_CLOUD_JOB_STATUS_LABELS: Record<GisCloudJobStatus, string> = {
  queued: "Queued",
  "logging-in": "Logging in",
  "opening-project": "Opening project",
  "finding-layer": "Finding layer",
  exporting: "Exporting",
  // v11: the download has started and its file is saving in the
  // background while the next layer in the same project is exported.
  downloading: "Downloading in background",
  downloaded: "Downloaded",
  failed: "Failed",
};

export interface GisCloudJobResult {
  jobId: string;
  project: string;
  layer: string;
  format: GisCloudFormat;
  status: GisCloudJobStatus;
  /** File name as saved by the runner, e.g. issue_log-csv-20261129-1531.zip */
  filename?: string;
  rows?: number;
  error?: string;
}

export interface GisCloudRunLogLine {
  t: string;
  msg: string;
}

export interface GisCloudRun {
  id: string;
  state: "running" | "done" | "error";
  mode: "live" | "mock";
  testLoginOnly: boolean;
  startedAt: string;
  finishedAt?: string;
  jobs: GisCloudJobResult[];
  files: { filename: string; size: number; rows: number }[];
  log: GisCloudRunLogLine[];
  error?: string;
}

export interface GisCloudConfig {
  baseUrl: string;
  runnerUrl: string;
  mockMode: boolean;
  headed: boolean;
  rememberLogin: boolean;
  email: string;
}

export const DEFAULT_GIS_CLOUD_CONFIG: GisCloudConfig = {
  baseUrl: GIS_CLOUD_VIEWER_URL,
  runnerUrl: GIS_CLOUD_RUNNER_DEFAULT_URL,
  mockMode: true,
  headed: false,
  rememberLogin: false,
  email: "",
};

export function uid(): string {
  try {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  } catch {
    /* fall through */
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function newGisCloudJob(): GisCloudJob {
  return { id: uid(), project: "", layer: "", format: "CSV", outputFolder: "", dashboardSlot: "issues" };
}

/** "AEDC Feeder Asset Registration" -> "AEDC-Feeder-Asset-Registration" */
export function slugifyName(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/**
 * Layer "source" name as GISCloud itself names it: lowercased, words joined
 * with underscores — "Issue Log" -> "issue_log", "HT Pole" -> "ht_pole",
 * "customer_enumeration" stays "customer_enumeration". This is the name
 * Immanuel sees on his GISCloud exports (issue_log-csv, lt_pole-csv, ...).
 */
export function layerSourceName(layer: string): string {
  return (
    layer
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 80) || "layer"
  );
}

/** The CSV file inside a GISCloud export zip, e.g. issue_log.csv. */
export function innerCsvFilename(layer: string): string {
  return `${layerSourceName(layer)}.csv`;
}

export function stampForFilename(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/**
 * Zip name for an export: `<source>-<format>-<YYYYMMDD-HHmm>.zip`.
 * GISCloud returns a ZIP even for a CSV export (live test: "issue_log-csv.zip,
 * 276 kB"), so the bytes must keep a .zip name — saving them as .csv would
 * lie about the contents. Example, 29 Nov 2026 15:31:
 * `issue_log-csv-20261129-1531.zip`. Non-CSV formats follow the same
 * pattern (e.g. `issue_log-shp-20261129-1531.zip`).
 */
export function buildDownloadFilename(
  job: Pick<GisCloudJob, "project" | "layer" | "format">,
  d = new Date(),
): string {
  const source = layerSourceName(job.layer);
  return `${source}-${job.format.toLowerCase()}-${stampForFilename(d)}.zip`;
}

/**
 * Filenames for a whole run: every file shares ONE timestamp (the run's),
 * so the 5 zips from one run sort together, e.g. all ending
 * `-20261129-1531.zip`. If two jobs would collide (same layer source and
 * format — e.g. "Issue Log" in two projects), all colliding files get the
 * project slug as a prefix
 * (`aedc-feeder-asset-registration-issue_log-csv-…zip`) so nothing is
 * overwritten. Immanuel's 5 jobs have unique sources, so no prefix is
 * needed for them. Returns job id -> filename.
 */
export function buildRunFilenames(
  jobs: Pick<GisCloudJob, "id" | "project" | "layer" | "format">[],
  d = new Date(),
): Record<string, string> {
  const stamp = stampForFilename(d);
  const base = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const job of jobs) {
    const key = `${layerSourceName(job.layer)}-${job.format.toLowerCase()}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    base.set(job.id, key);
  }
  const out: Record<string, string> = {};
  for (const job of jobs) {
    const key = base.get(job.id)!;
    const collides = (counts.get(key) ?? 0) > 1;
    const prefix = collides ? `${slugifyName(job.project).toLowerCase() || "project"}-` : "";
    out[job.id] = `${prefix}${key}-${stamp}.zip`;
  }
  return out;
}

/**
 * Group jobs by project, keeping the order projects first appear in and
 * the order jobs appear in within each project. The runner opens a project
 * once and exports all its layers in sequence (his 5 jobs are 2 + 3, so
 * 2 map-opens instead of 5), and only returns home when switching projects.
 * A failed export must not make the next job fail instantly: the runner
 * closes the Export dialog / returns home before the next job, so a failure
 * is isolated to the one job that failed.
 */
export function groupGisCloudJobsByProject<T extends Pick<GisCloudJob, "project">>(jobs: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const job of jobs) {
    const list = groups.get(job.project) ?? [];
    list.push(job);
    groups.set(job.project, list);
  }
  return [...groups.values()];
}

/**
 * Retry helpers (v8): a run's failed jobs, and merging a retry run's
 * results back into the run on screen, in place.
 */

/** The jobs of a run that failed, in the order they ran. */
export function failedGisCloudJobs(run: GisCloudRun | null): GisCloudJobResult[] {
  if (!run) return [];
  return run.jobs.filter((j) => j.status === "failed");
}

/**
 * Merge a retry run's job results into the run already on screen: a
 * retried job's entry is replaced in place (same position, new status /
 * filename / error), jobs that were not retried keep their result, and a
 * result for a job the screen has never seen is appended.
 */
export function mergeGisCloudJobResults(prev: GisCloudJobResult[], next: GisCloudJobResult[]): GisCloudJobResult[] {
  const byId = new Map(next.map((j) => [j.jobId, j]));
  const merged = prev.map((j) => byId.get(j.jobId) ?? j);
  for (const j of next) if (!prev.some((p) => p.jobId === j.jobId)) merged.push(j);
  return merged;
}

/**
 * One-line summary shown while the GISCloud section is collapsed, so
 * Immanuel can see at a glance whether it needs opening: runner state
 * first, then the last run's result when there is one.
 */
export function gisCloudSectionSummary(opts: {
  mockMode: boolean;
  runnerOnline: boolean | null;
  runnerPlaywright: boolean | null;
  run: GisCloudRun | null;
}): string {
  const { mockMode, runnerOnline, runnerPlaywright, run } = opts;
  const runner = mockMode
    ? "Mock mode"
    : runnerOnline === null
      ? "Checking runner…"
      : runnerOnline
        ? runnerPlaywright === false
          ? "Runner online — Playwright missing"
          : "Runner online"
        : "Runner offline";
  if (!run) return `${runner} · No run yet`;
  const done = run.jobs.filter((j) => j.status === "downloaded").length;
  const failed = run.jobs.filter((j) => j.status === "failed").length;
  const downloading = run.jobs.filter((j) => j.status === "downloading").length;
  const state = run.state === "running" ? "running…" : run.testLoginOnly ? "login test" : "last run";
  return `${runner} · ${state}: ${done} downloaded${downloading ? `, ${downloading} downloading` : ""}${failed ? `, ${failed} failed` : ""}`;
}

/**
 * Exact text of the format in the GISCloud Export dialog, step
 * "1. Select output format:". The formats are LINKS, not buttons, radios
 * or dropdown items — live (2026-11-29): "ESRI ShapeFile", "GeoJSON",
 * "MapInfo", "KML", "DXF", "CSV", "XLSX", each a link with exactly that
 * text. The runner must click the link with this exact text (e.g.
 * getByRole('link', { name: 'CSV', exact: true }) scoped to the dialog);
 * searching for `format "CSV"` never matches anything.
 */
export function gisCloudFormatLinkText(format: string): string {
  switch (String(format).toUpperCase()) {
    case "SHP":
      return "ESRI ShapeFile";
    case "CSV":
      return "CSV";
    case "KML":
      return "KML";
    case "DXF":
      return "DXF";
    case "GPX":
      return "GPX";
    default:
      return String(format).toUpperCase();
  }
}

export function validateJobs(jobs: GisCloudJob[]): string[] {
  const errors: string[] = [];
  if (!jobs.length) errors.push("Add at least one job.");
  jobs.forEach((j, i) => {
    const n = `Job ${i + 1}`;
    if (!j.project.trim()) errors.push(`${n}: project name is empty.`);
    if (!j.layer.trim()) errors.push(`${n}: layer name is empty — fill in the layer to export.`);
    if (!GIS_CLOUD_FORMATS.includes(j.format)) errors.push(`${n}: unknown format "${j.format}".`);
    if (/[/\\]/.test(j.outputFolder) && j.outputFolder.includes(".."))
      errors.push(`${n}: output folder must not contain "..".`);
  });
  const seen = new Set<string>();
  jobs.forEach((j) => {
    const k = `${j.project.trim().toLowerCase()}|${j.layer.trim().toLowerCase()}`;
    if (seen.has(k)) errors.push(`Duplicate job for project "${j.project}" / layer "${j.layer}".`);
    seen.add(k);
  });
  return errors;
}

export function countCsvRows(text: string): number {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  return Math.max(0, lines.length - 1); // minus the header row
}

/** Sample CSV used by Mock / Dry-run mode (and by the runner's mock mode). */
export function mockCsvForJob(job: Pick<GisCloudJob, "project" | "layer">): string {
  const isIssueLog = /issue/i.test(job.layer);
  const headers = isIssueLog
    ? ["ISSUE_ID", "PROJECT", "FEEDER_ID", "DT_ID", "ISSUE_TYPE", "DESCRIPTION", "STATUS", "REPORTED_BY", "DATE_REPORTED"]
    : ["ID", "PROJECT", "FEEDER_ID", "DT_ID", "NAME", "STATUS", "DATE"];
  const rows: string[][] = isIssueLog
    ? [
        ["ISS-001", job.project, "FDR-001", "501101202901", "Missing meter", "Sample issue on feeder FDR-001", "Open", "mock-user", "2026-11-29"],
        ["ISS-002", job.project, "FDR-001", "501101202902", "Damaged pole", "Sample issue on feeder FDR-001", "Open", "mock-user", "2026-11-29"],
        ["ISS-003", job.project, "FDR-002", "501101202903", "No access", "Sample issue on feeder FDR-002", "In progress", "mock-user", "2026-11-29"],
      ]
    : [
        ["1", job.project, "FDR-001", "501101202901", "Sample point 1", "Active", "2026-11-29"],
        ["2", job.project, "FDR-001", "501101202902", "Sample point 2", "Active", "2026-11-29"],
        ["3", job.project, "FDR-002", "501101202903", "Sample point 3", "Active", "2026-11-29"],
      ];
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [headers, ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n";
}

/* ---------- localStorage: jobs + config + (opt-in) credentials ---------- */

const LS_JOBS = "eih_giscloud_jobs";
const LS_CONFIG = "eih_giscloud_config";
const LS_CREDENTIALS = "eih_giscloud_credentials";

function lsGet(key: string): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* storage full / private mode — settings just won't persist */
  }
}
function lsRemove(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

export function loadGisCloudJobs(): GisCloudJob[] {
  try {
    const raw = lsGet(LS_JOBS);
    if (!raw) return DEFAULT_GIS_CLOUD_JOBS;
    const parsed = JSON.parse(raw) as GisCloudJob[];
    if (!Array.isArray(parsed) || !parsed.length) return DEFAULT_GIS_CLOUD_JOBS;
    return parsed.map((j) => {
      const merged = { ...newGisCloudJob(), ...j, format: GIS_CLOUD_FORMATS.includes(j.format) ? j.format : "CSV" };
      // Jobs saved by v1 have no dashboardSlot — guess it from the names.
      merged.dashboardSlot = DASHBOARD_SLOTS.includes(j.dashboardSlot) ? j.dashboardSlot : dashboardSlotForJob(merged);
      return merged;
    });
  } catch {
    return DEFAULT_GIS_CLOUD_JOBS;
  }
}
export function saveGisCloudJobs(jobs: GisCloudJob[]) {
  lsSet(LS_JOBS, JSON.stringify(jobs));
}

export function loadGisCloudConfig(): GisCloudConfig {
  try {
    const raw = lsGet(LS_CONFIG);
    if (!raw) return DEFAULT_GIS_CLOUD_CONFIG;
    return { ...DEFAULT_GIS_CLOUD_CONFIG, ...(JSON.parse(raw) as Partial<GisCloudConfig>) };
  } catch {
    return DEFAULT_GIS_CLOUD_CONFIG;
  }
}
export function saveGisCloudConfig(config: GisCloudConfig) {
  const { email, ...rest } = config;
  // The email is only persisted when the user opted in; the password is never
  // stored with the config (see saveGisCloudCredentials).
  lsSet(LS_CONFIG, JSON.stringify(config.rememberLogin ? config : rest));
}

/**
 * Credentials are kept in memory only, unless the user ticks
 * "Remember login on this device". Even then they live in this browser's
 * localStorage only — never in the repo, never in a log, never sent anywhere
 * except the local GISCloud runner (localhost) which posts them to GISCloud.
 */
export function loadSavedGisCloudCredentials(): { email: string; password: string } | null {
  try {
    const raw = lsGet(LS_CREDENTIALS);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { email?: string; password?: string };
    if (!parsed.email || !parsed.password) return null;
    return { email: parsed.email, password: parsed.password };
  } catch {
    return null;
  }
}
export function saveGisCloudCredentials(email: string, password: string) {
  lsSet(LS_CREDENTIALS, JSON.stringify({ email, password }));
}
export function clearSavedGisCloudCredentials() {
  lsRemove(LS_CREDENTIALS);
}

/** localStorage key for the collapsed state (exported so tests can check it). */
export const GIS_CLOUD_SECTION_COLLAPSED_KEY = "eih_giscloud_section_collapsed";

/**
 * Whether the GISCloud section on the Dashboard is collapsed. Collapsed
 * by default (nothing stored yet) — the section is long and Immanuel
 * usually just needs the one-line summary. Remembered per browser.
 */
export function loadGisCloudSectionCollapsed(): boolean {
  const raw = lsGet(GIS_CLOUD_SECTION_COLLAPSED_KEY);
  if (raw === null) return true;
  return raw === "1";
}
export function saveGisCloudSectionCollapsed(collapsed: boolean) {
  lsSet(GIS_CLOUD_SECTION_COLLAPSED_KEY, collapsed ? "1" : "0");
}

/* ---------- browser file store (IndexedDB, in-memory fallback) ---------- */

export interface GisCloudStoredFile {
  filename: string;
  project: string;
  layer: string;
  format: string;
  createdAt: string;
  size: number;
  rows: number;
  /** CSV text (unzipped) — what the Dashboard upload boxes need. */
  text: string;
  /**
   * The actual downloaded bytes (the GISCloud .zip). Kept so Download /
   * Download All give back the real zip instead of CSV text renamed .zip.
   * IndexedDB stores Blobs; the in-memory fallback keeps the same object.
   * Not present for files attached by older versions (text-only).
   */
  blob?: Blob;
}

/** Files over this size are kept on the runner only — the log row is still written. */
export const MAX_BROWSER_FILE_BYTES = 10 * 1024 * 1024;

const IDB_NAME = "eih-giscloud";
const IDB_STORE = "files";
const memoryFiles = new Map<string, GisCloudStoredFile>();

function openIdb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE, { keyPath: "filename" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveGisCloudFile(file: GisCloudStoredFile): Promise<"indexeddb" | "memory" | "too-large"> {
  if (file.size > MAX_BROWSER_FILE_BYTES) return "too-large";
  const db = await openIdb();
  if (!db) {
    memoryFiles.set(file.filename, file);
    return "memory";
  }
  return new Promise((resolve) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).put(file);
    tx.oncomplete = () => resolve("indexeddb");
    tx.onerror = () => {
      memoryFiles.set(file.filename, file);
      resolve("memory");
    };
  });
}

export async function listGisCloudFiles(): Promise<GisCloudStoredFile[]> {
  const db = await openIdb();
  const fromDb: GisCloudStoredFile[] = await new Promise((resolve) => {
    if (!db) return resolve([]);
    const req = db.transaction(IDB_STORE, "readonly").objectStore(IDB_STORE).getAll();
    req.onsuccess = () => resolve((req.result ?? []) as GisCloudStoredFile[]);
    req.onerror = () => resolve([]);
  });
  const merged = new Map<string, GisCloudStoredFile>();
  for (const f of fromDb) merged.set(f.filename, f);
  for (const [k, v] of memoryFiles) merged.set(k, v);
  return [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function deleteGisCloudFile(filename: string): Promise<void> {
  memoryFiles.delete(filename);
  const db = await openIdb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    tx.objectStore(IDB_STORE).delete(filename);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

/* ---------- Dashboard iframe bridge (postMessage) ---------- */

/** Message the React side posts into the Dashboard iframe (legacy/index.html). */
export interface GisCloudDashboardMessage {
  type: "giscloud-file" | "giscloud-open-merge-tool" | "giscloud-merge-file";
  /** The download name, e.g. issue_log-csv-20261129-1531.zip — kept as-is
   * so the iframe replies with the name the section knows the file by. */
  filename?: string;
  /**
   * Name the file gets inside the Dashboard upload box, e.g. issue_log.csv.
   * The bridge only accepts .csv/.xlsx/.xls names, so a zip name alone
   * would be rejected — the inner CSV name is what the box parses.
   */
  innerFilename?: string;
  /** File text (CSV). Only CSV/Excel can go into the Dashboard upload boxes. */
  text?: string;
  /** The downloaded .zip itself — for "giscloud-merge-file", the Merge
   * Feeders tool reads zips, so the zip bytes are what it needs. */
  blob?: Blob;
  slot?: DashboardSlot;
  project?: string;
  layer?: string;
}

/** The iframe replies with one of these (same-origin only). */
export type GisCloudDashboardAck =
  | { type: "giscloud-file-attached"; filename: string; slot: DashboardSlot; rows: number }
  | { type: "giscloud-file-error"; filename: string; error: string }
  | { type: "giscloud-merge-file-loaded"; filename: string; files: number }
  | { type: "giscloud-merge-file-error"; filename: string; error: string };

export function isGisCloudDashboardAck(d: unknown): d is GisCloudDashboardAck {
  return (
    typeof d === "object" &&
    d !== null &&
    ((d as { type?: string }).type === "giscloud-file-attached" ||
      (d as { type?: string }).type === "giscloud-file-error" ||
      (d as { type?: string }).type === "giscloud-merge-file-loaded" ||
      (d as { type?: string }).type === "giscloud-merge-file-error")
  );
}

/**
 * Post a downloaded file into the Dashboard iframe so it lands in the
 * Merge Feeders tool's Step 1 (its "Upload zip file(s)" input) — NOT
 * straight into an Upload Data Files box. Merge first, then attach:
 * the raw GISCloud export has to go through the Merge Feeders tool
 * (which merges ring_main_unit rows into the DT/Substation file and
 * streamlines the columns) before the merged output is attached to the
 * boxes by the tool's own attachProcessed() — exactly as if the user
 * had picked the zip in the tool by hand. Returns false when there is
 * no Dashboard iframe on this page (the caller falls back to the
 * Download button and a plain log line) or when the file has no zip to
 * send: only CSV downloads carry a .zip, so SHP/KML/GPX/DXF have
 * nowhere to go in the tool either and stay in the runner's downloads
 * folder. The iframe replies with "giscloud-merge-file-loaded" once the
 * tool has loaded the file (see isGisCloudDashboardAck).
 *
 * v12 replaces the old direct path (sendGisCloudFileToDashboard, which
 * posted the raw CSV into an upload box and skipped the merge) — that
 * function is gone, so the direct route cannot come back by accident.
 */
export async function sendGisCloudFileToMergeTool(
  iframe: HTMLIFrameElement | null | undefined,
  file: Pick<GisCloudStoredFile, "filename" | "text" | "format" | "blob">,
  job: Pick<GisCloudJob, "project" | "layer">,
): Promise<boolean> {
  if (!iframe?.contentWindow) return false;
  if (file.format !== "CSV") return false;
  // The merge tool reads .zip files: prefer the real download bytes,
  // and rebuild a zip from the CSV text for older stored files that
  // only kept the text.
  const blob = file.blob ?? (await makeMockZip(file.text, innerCsvFilename(job.layer)));
  iframe.contentWindow.postMessage(
    {
      type: "giscloud-merge-file",
      filename: file.filename,
      blob,
      project: job.project,
      layer: job.layer,
    } satisfies GisCloudDashboardMessage,
    window.location.origin,
  );
  return true;
}

/** Ask the Dashboard iframe to open the Merge Feeders tool (same card). */
export function openDashboardMergeTool(iframe: HTMLIFrameElement | null | undefined): boolean {
  if (!iframe?.contentWindow) return false;
  iframe.contentWindow.postMessage(
    { type: "giscloud-open-merge-tool" } satisfies GisCloudDashboardMessage,
    window.location.origin,
  );
  return true;
}

/** Download a stored file back to the user's computer (Merge Feeders / Excel). */
export function downloadStoredGisCloudFile(file: GisCloudStoredFile) {
  const blob =
    file.blob ??
    new Blob([file.text], {
      type: /\.zip$/i.test(file.filename) ? "application/zip" : "text/csv;charset=utf-8",
    });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- Download All (one folder, no prompt per file) ---------- */

/** True in Chrome / Edge, where the File System Access API can write
 * several files into one folder the user picks once. Firefox / Safari
 * return false here and use the anchor-download fallback instead. */
export function hasDirectoryPicker(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";
}

export interface DownloadAllFile {
  filename: string;
  blob: Blob;
}

export interface DownloadAllResult {
  saved: number;
  failed: { filename: string; error: string }[];
}

/**
 * Write every file into an already-picked directory handle
 * (window.showDirectoryPicker(), picked once by the user). No save prompt
 * appears per file — that is the whole point. Returns how many were saved.
 */
export async function downloadAllToDirectory(
  files: DownloadAllFile[],
  dirHandle: {
    name: string;
    getFileHandle: (name: string, opts: { create: boolean }) => Promise<{
      createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }>;
    }>;
  },
  onProgress?: (done: number, total: number, filename: string) => void,
): Promise<DownloadAllResult> {
  const failed: DownloadAllResult["failed"] = [];
  let saved = 0;
  for (const [i, file] of files.entries()) {
    try {
      const handle = await dirHandle.getFileHandle(file.filename, { create: true });
      const writable = await handle.createWritable();
      await writable.write(file.blob);
      await writable.close();
      saved++;
      onProgress?.(saved, files.length, file.filename);
    } catch (e) {
      failed.push({ filename: file.filename, error: e instanceof Error ? e.message : String(e) });
      onProgress?.(saved, files.length, file.filename);
    }
  }
  return { saved, failed };
}

/**
 * Fallback when there is no directory picker: one anchor download per file,
 * in sequence with a short gap so the browser queues them instead of
 * blocking all but the first. They land in the browser's default Downloads
 * folder. If Chrome is set to "Ask where to save each file before
 * downloading" (Settings > Downloads) the browser will still ask once per
 * file — turning that off is the only way to avoid the prompts on this path.
 */
export async function downloadAllSequentially(files: DownloadAllFile[], onProgress?: (done: number, total: number, filename: string) => void): Promise<void> {
  for (const [i, file] of files.entries()) {
    const url = URL.createObjectURL(file.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    onProgress?.(i + 1, files.length, file.filename);
    if (i < files.length - 1) await new Promise((r) => setTimeout(r, 350));
  }
}

/** Build a real .zip (the GISCloud format) holding one CSV file, for Mock mode. */
export async function makeMockZip(csvText: string, innerFilename: string): Promise<Blob> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  zip.file(innerFilename, csvText);
  return zip.generateAsync({ type: "blob" });
}

/** Read the CSV out of a GISCloud .zip blob (first .csv entry). Falls back to the raw text for plain-CSV files. */
export async function extractCsvFromZip(blob: Blob): Promise<string> {
  try {
    const { default: JSZip } = await import("jszip");
    const zip = await JSZip.loadAsync(blob);
    const entry = Object.values(zip.files).find((f) => !f.dir && /\.csv$/i.test(f.name));
    if (!entry) throw new Error("no CSV inside the zip");
    return entry.async("string");
  } catch {
    // Plain CSV, not a zip. Blob.text() exists in real browsers but not
    // in jsdom (tests) — FileReader works in both.
    if (typeof blob.text === "function") return blob.text();
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error ?? new Error("Could not read the file."));
      reader.readAsText(blob);
    });
  }
}
