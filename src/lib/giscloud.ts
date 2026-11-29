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

export const DEFAULT_GIS_CLOUD_JOBS: GisCloudJob[] = [
  {
    id: "job-feeder-issue-log",
    project: "AEDC Feeder Asset Registration",
    layer: "Issue Log",
    format: "CSV",
    outputFolder: "",
  },
  {
    id: "job-enumeration-map",
    project: "AEDC Customer Enumeration Map",
    layer: "",
    format: "CSV",
    outputFolder: "",
  },
];

export interface GisCloudJob {
  id: string;
  /** Exact project name as shown under "Maps shared with me". */
  project: string;
  /** Exact layer name as shown in the project's layer list. */
  layer: string;
  format: GisCloudFormat;
  /** Sub-folder under the runner's downloads folder ("" = downloads root). */
  outputFolder: string;
}

export type GisCloudJobStatus =
  | "queued"
  | "logging-in"
  | "opening-project"
  | "finding-layer"
  | "exporting"
  | "downloaded"
  | "failed";

export const GIS_CLOUD_JOB_STATUS_LABELS: Record<GisCloudJobStatus, string> = {
  queued: "Queued",
  "logging-in": "Logging in",
  "opening-project": "Opening project",
  "finding-layer": "Finding layer",
  exporting: "Exporting",
  downloaded: "Downloaded",
  failed: "Failed",
};

export interface GisCloudJobResult {
  jobId: string;
  project: string;
  layer: string;
  format: GisCloudFormat;
  status: GisCloudJobStatus;
  /** File name as saved by the runner, e.g. AEDC-Feeder-Asset-Registration-Issue-Log-20261129-1031.csv */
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
  return { id: uid(), project: "", layer: "", format: "CSV", outputFolder: "" };
}

/** "AEDC Feeder Asset Registration" -> "AEDC-Feeder-Asset-Registration" */
export function slugifyName(value: string): string {
  return value
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function stampForFilename(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** {Project}-{Layer}-{YYYYMMDD-HHmm}.{ext} — the name the runner saves each export as. */
export function buildDownloadFilename(job: Pick<GisCloudJob, "project" | "layer" | "format">, d = new Date()): string {
  const project = slugifyName(job.project) || "project";
  const layer = slugifyName(job.layer) || "layer";
  return `${project}-${layer}-${stampForFilename(d)}.${job.format.toLowerCase()}`;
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
    return parsed.map((j) => ({ ...newGisCloudJob(), ...j, format: GIS_CLOUD_FORMATS.includes(j.format) ? j.format : "CSV" }));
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

/* ---------- browser file store (IndexedDB, in-memory fallback) ---------- */

export interface GisCloudStoredFile {
  filename: string;
  project: string;
  layer: string;
  format: string;
  createdAt: string;
  size: number;
  rows: number;
  text: string;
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

/** Download a stored file back to the user's computer (Merge Feeders / Excel). */
export function downloadStoredGisCloudFile(file: GisCloudStoredFile) {
  const blob = new Blob([file.text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
