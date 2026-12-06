import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  CheckCircle2,
  Copy,
  Download,
  Eye,
  EyeOff,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Section, selectCls } from "./common";
import { logUpload } from "@/lib/field/dataTools";
import {
  DASHBOARD_SLOTS,
  DASHBOARD_SLOT_LABELS,
  GIS_CLOUD_FORMATS,
  GIS_CLOUD_JOB_STATUS_LABELS,
  buildRunFilenames,
  clearSavedGisCloudCredentials,
  countCsvRows,
  deleteGisCloudFile,
  downloadAllSequentially,
  downloadAllToDirectory,
  downloadStoredGisCloudFile,
  extractCsvFromZip,
  failedGisCloudJobs,
  gisCloudSectionSummary,
  hasDirectoryPicker,
  innerCsvFilename,
  isGisCloudDashboardAck,
  loadGisCloudConfig,
  loadGisCloudJobs,
  loadGisCloudSectionCollapsed,
  loadSavedGisCloudCredentials,
  listGisCloudFiles,
  makeMockZip,
  mergeGisCloudJobResults,
  mockCsvForJob,
  newGisCloudJob,
  openDashboardMergeTool,
  saveGisCloudConfig,
  saveGisCloudCredentials,
  saveGisCloudFile,
  saveGisCloudJobs,
  saveGisCloudSectionCollapsed,
  sendGisCloudFileToMergeTool,
  uid,
  validateJobs,
  type DashboardSlot,
  type DownloadAllFile,
  type GisCloudConfig,
  type GisCloudFormat,
  type GisCloudJob,
  type GisCloudJobResult,
  type GisCloudRun,
  type GisCloudStoredFile,
} from "@/lib/giscloud";

/**
 * GISCloud automation — Dashboard Data Upload section (src/routes/index.tsx).
 *
 * It used to live in the Field Manager Data Upload tab (v1); it moved to the
 * Dashboard in v2 because that is where the Merge Feeders tool and the
 * "Upload Data Files" boxes are. The Dashboard itself is the legacy page
 * (public/legacy/index.html) inside an iframe, so downloaded files are
 * posted into that iframe (see sendGisCloudFileToMergeTool in giscloud.ts
 * and the "GISCloud automation bridge" in legacy/index.html) and land in
 * the Merge Feeders tool's Step 1 — merge first, then attach: the tool
 * merges the raw exports and its own attach feeds the MERGED output into
 * the Upload Data Files boxes. (v12: the old direct path posted the raw
 * CSV straight into a box and skipped the merge; that route is gone.)
 * Each job still carries a dashboardSlot in its saved record, but the
 * section no longer routes by it — the Merge Tool matches each processed
 * file to its box by name and columns in its Step 5.
 *
 * The GISCloud admin will not issue an API key, so this drives the real
 * viewer (viewer.giscloud.com) with Playwright through a small local runner
 * (server/giscloud/runner.mjs, `npm run giscloud`). The UI never talks to
 * GISCloud directly.
 *
 * After each download the file is attached to the app the same way a manual
 * upload is: the bytes are kept in the browser (IndexedDB) + the runner's
 * downloads folder, and a summary row is written with logUpload() so it
 * appears in the Upload history table below with Source "GISCloud". See
 * src/lib/giscloud.ts for why the file bytes can't live in Firestore.
 *
 * Mock / Dry-run mode generates sample CSVs in the browser (or via the
 * runner when it is running) so the whole flow — jobs, progress, attach —
 * can be tested without GISCloud credentials.
 */

const MOCK_STEP_MS = 350;

function fetchWithTimeout(url: string, init: RequestInit, ms = 8000): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return fetch(url, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(t));
}

export function GisCloudSection({
  onUploadsChanged,
  dashboardIframeId,
  title = "GISCloud automation",
}: {
  onUploadsChanged: () => void;
  /** id of the Dashboard iframe on this page; when set, CSV downloads are also posted into its Upload Data Files boxes. */
  dashboardIframeId?: string;
  title?: string;
}) {
  const [config, setConfig] = useState<GisCloudConfig>(() => loadGisCloudConfig());
  const [jobs, setJobs] = useState<GisCloudJob[]>(() => loadGisCloudJobs());
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [runnerOnline, setRunnerOnline] = useState<boolean | null>(null);
  const [runnerPlaywright, setRunnerPlaywright] = useState<boolean | null>(null);
  /** Runner version from GET /health (v12) — null when the running
   * process is older than v12 and does not report one, which is how he
   * can tell at a glance that the runner needs restarting. */
  const [runnerVersion, setRunnerVersion] = useState<string | null>(null);
  const [checkingRunner, setCheckingRunner] = useState(false);
  /** Per-file Merge Feeders delivery state: sent -> in the tool (iframe
   * ack) / failed. v12: files go to the Merge Feeders tool first — the
   * merged output is what lands in the Dashboard upload boxes, via the
   * tool's own attach, not via this section. */
  const [dashboardStatus, setDashboardStatus] = useState<Record<string, { state: "sent" | "merge" | "attached" | "failed"; detail: string }>>({});
  const [running, setRunning] = useState(false);
  const [testingLogin, setTestingLogin] = useState(false);
  /** Which job (if any) a single-job retry is running for right now. */
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  /** Which job (if any) a single-job Download is running for right now. */
  const [downloadingJobId, setDownloadingJobId] = useState<string | null>(null);
  /** True while any single-job action (Download or Retry) is in flight —
   * the global `running` covers most of it, but there is a short gap
   * before executeJobs sets it, so the per-job buttons check this too. */
  const singleJobRunning = retryingJobId !== null || downloadingJobId !== null;
  /** v15: which jobs are ticked to run — all ticked by default, so Run
   * selected with everything ticked behaves exactly like Run all. The
   * selection is for this session only and does not persist. */
  const [selectedJobIds, setSelectedJobIds] = useState<Set<string>>(() => new Set(loadGisCloudJobs().map((j) => j.id)));
  const selectedJobs = jobs.filter((j) => selectedJobIds.has(j.id));
  /** A "Retry all failed" sequence is running (jobs retried one by one). */
  const [retryingAll, setRetryingAll] = useState(false);
  /** Collapsed by default — the section is long; remembered per browser. */
  const [collapsed, setCollapsed] = useState<boolean>(() => loadGisCloudSectionCollapsed());
  const toggleCollapsed = () =>
    setCollapsed((prev) => {
      const next = !prev;
      saveGisCloudSectionCollapsed(next);
      return next;
    });
  const [run, setRun] = useState<GisCloudRun | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [attached, setAttached] = useState<GisCloudStoredFile[]>([]);
  /** v15: files that downloaded fine but could not be sent to the Merge
   * Feeders tool even after retries — the zip itself is safe in the
   * runner downloads folder. Each row gets a "Retry send" button instead
   * of being silently dropped (2026-12-06 3:16 PM run: the first fetch
   * failed once with "Failed to fetch" and only 4 of 5 files reached
   * the tool, while the summary still claimed all of them were in). */
  type UnsentGisCloudFile = { filename: string; project: string; layer: string; format: string; error: string };
  const [unsentFiles, setUnsentFiles] = useState<UnsentGisCloudFile[]>([]);
  /** Filenames whose "Retry send" is in flight right now. */
  const [retryingSend, setRetryingSend] = useState<Set<string>>(new Set());
  /** Download All progress: folder is picked once, then every zip is saved there. */
  const [downloadAllState, setDownloadAllState] = useState<{
    status: "idle" | "picking" | "saving" | "done" | "error";
    done: number;
    total: number;
    folderName: string;
    message: string;
  }>({ status: "idle", done: 0, total: 0, folderName: "", message: "" });
  /** Last folder chosen with Download All — name only (browsers never expose the full path). */
  const [saveFolderName, setSaveFolderName] = useState("");
  const pollRef = useRef<number | null>(null);
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const patchConfig = (patch: Partial<GisCloudConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      saveGisCloudConfig(next);
      return next;
    });
  };
  const patchJobs = (next: GisCloudJob[]) => {
    // Only jobs that are genuinely new to the list (an id the previous
    // list did not have) are ticked by default — a job the user unticked
    // stays unticked when another job is added or edited.
    const prevIds = new Set(jobs.map((j) => j.id));
    setJobs(next);
    saveGisCloudJobs(next);
    setSelectedJobIds((prev) => {
      const ids = new Set(next.map((j) => j.id));
      const out = new Set([...prev].filter((id) => ids.has(id)));
      for (const j of next) if (!prevIds.has(j.id)) out.add(j.id);
      return out;
    });
  };

  const appendLog = (msg: string) =>
    setLogLines((prev) => [...prev, `${new Date().toLocaleTimeString()} — ${msg}`]);

  const RUNNER_OFFLINE_MSG =
    "Runner is not running. Open a second terminal, run `npm run giscloud`, keep it open, then try again. (Terminal 1: npm run giscloud — Terminal 2: npm run dev.)";

  /**
   * Check the runner and REPORT the result — this used to silently set a
   * status line, so "Check runner" looked like it did nothing. Returns
   * true when the runner answers /health. Callers must use the returned
   * value, not the `runnerOnline` state (which only updates on re-render —
   * v1's startRun read the stale value and mis-reported the runner state).
   */
  const checkRunner = useCallback(
    async (opts?: { silent?: boolean }): Promise<boolean> => {
      setCheckingRunner(true);
      try {
        const url = config.runnerUrl.replace(/\/$/, "");
        const res = await fetchWithTimeout(`${url}/health`, {}, 5000);
        if (!res.ok) throw new Error(`runner returned ${res.status}`);
        const data = (await res.json()) as { playwright?: boolean; version?: string };
        setRunnerOnline(true);
        setRunnerPlaywright(data.playwright ?? null);
        // v12: the runner stamps its version in /health. An older runner
        // reports no version at all — that is the tell that the process
        // needs restarting after an update, instead of silently serving
        // old code (the 2026-12-03 18:51 run).
        setRunnerVersion(typeof data.version === "string" && data.version ? data.version : null);
        if (!opts?.silent) {
          toast.success(
            data.playwright === false
              ? `Runner online at ${url}, but Playwright/Chromium is missing — run npm run giscloud:install.`
              : `Runner online at ${url} (Playwright ready)${data.version ? ` · ${data.version}` : " · version unknown — restart the runner to pick up the latest version"}.`,
          );
        }
        return true;
      } catch (e) {
        setRunnerOnline(false);
        setRunnerPlaywright(null);
        setRunnerVersion(null);
        if (!opts?.silent) {
          toast.error(
            `Could not reach the GISCloud runner at ${config.runnerUrl.replace(/\/$/, "")}/health (${e instanceof Error ? e.message : "connection failed"}). ${RUNNER_OFFLINE_MSG}`,
          );
        }
        return false;
      } finally {
        setCheckingRunner(false);
      }
    },
    [config.runnerUrl],
  );

  useEffect(() => {
    // Saved credentials are only ever written when the user opted in.
    const saved = loadSavedGisCloudCredentials();
    if (saved) {
      setPassword(saved.password);
      setConfig((prev) => ({ ...prev, email: saved.email, rememberLogin: true }));
    }
    void listGisCloudFiles().then(setAttached).catch(() => setAttached([]));
    void checkRunner({ silent: true });
  }, [checkRunner]);

  // The Dashboard iframe replies (same origin) when a posted file lands
  // in the Merge Feeders tool — or when it could not be loaded there.
  // (The old "giscloud-file-attached" acks are kept for the tool's own
  // attach path, which still feeds the merged output to the upload
  // boxes via handleFileUpload.)
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      if (!isGisCloudDashboardAck(e.data)) return;
      const ack = e.data;
      if (ack.type === "giscloud-merge-file-loaded") {
        setDashboardStatus((prev) => ({
          ...prev,
          [ack.filename]: { state: "merge", detail: `In Merge Feeders tool (${ack.files} file(s) loaded) — run the merge, then attach` },
        }));
        appendLog(`Merge Feeders: ${ack.filename} is loaded in the tool (${ack.files} file(s) in Step 1). Run the merge there, then attach the merged files to Data Upload.`);
      } else if (ack.type === "giscloud-merge-file-error") {
        setDashboardStatus((prev) => ({ ...prev, [ack.filename]: { state: "failed", detail: ack.error } }));
        appendLog(`Merge Feeders: could not load ${ack.filename} into the tool — ${ack.error}`);
      } else if (ack.type === "giscloud-file-attached") {
        setDashboardStatus((prev) => ({
          ...prev,
          [ack.filename]: { state: "attached", detail: `In Dashboard → ${DASHBOARD_SLOT_LABELS[ack.slot]} box (${ack.rows.toLocaleString()} rows)` },
        }));
        appendLog(`Dashboard: ${ack.filename} is in the ${DASHBOARD_SLOT_LABELS[ack.slot]} upload box (${ack.rows.toLocaleString()} rows). Open the Merge Feeders tool below to continue.`);
      } else {
        setDashboardStatus((prev) => ({ ...prev, [ack.filename]: { state: "failed", detail: ack.error } }));
        appendLog(`Dashboard: could not put ${ack.filename} in the upload box — ${ack.error}`);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    const el = logEndRef.current;
    // scrollIntoView is not implemented in jsdom (tests) — guard it.
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [logLines]);

  useEffect(
    () => () => {
      if (pollRef.current != null) window.clearInterval(pollRef.current);
    },
    [],
  );

  /**
   * Send an already-stored file into the Dashboard iframe's Merge
   * Feeders tool (v12 — merge first, then attach). The raw export goes
   * to the tool's Step 1; the merged output is what lands in the
   * Dashboard upload boxes, via the tool's own attach. Never straight
   * into an upload box.
   */
  const sendToMergeTool = useCallback(
    async (stored: GisCloudStoredFile, job: Pick<GisCloudJob, "project" | "layer">) => {
      if (!dashboardIframeId) return false;
      const iframe = document.getElementById(dashboardIframeId) as HTMLIFrameElement | null;
      if (!iframe) {
        appendLog(`Merge Feeders: no Dashboard frame found on this page — ${stored.filename} is in the Attached list below; open the Merge Feeders tool and pick it from the runner downloads folder.`);
        return false;
      }
      const ok = await sendGisCloudFileToMergeTool(iframe, stored, job);
      if (!ok) {
        appendLog(
          `Merge Feeders: ${stored.filename} cannot go into the tool (only CSV downloads carry a zip — ${stored.format} stays in the runner's downloads folder).`,
        );
        return false;
      }
      setDashboardStatus((prev) => ({
        ...prev,
        [stored.filename]: { state: "sent", detail: "Sent to Merge Feeders tool…" },
      }));
      appendLog(`Merge Feeders: sending ${stored.filename} to the Merge Feeders tool — run the merge there, then attach the merged files to Data Upload.`);
      return true;
    },
    [dashboardIframeId],
  );

  /**
   * Attach one downloaded file: (1) browser store (IndexedDB), (2) Field
   * Manager Upload history (best-effort — logUpload itself swallows
   * errors), and (3) the Merge Feeders tool in the Dashboard iframe, via
   * the iframe bridge — the tool merges the raw exports and its own
   * attach feeds the MERGED output into the Dashboard's Upload Data
   * Files boxes. Only CSV files can go into the tool (it reads .zip
   * files); SHP/KML/GPX/DXF stay in the runner's downloads folder.
   */
  const attachFile = useCallback(
    async (job: GisCloudJob, filename: string, text: string, zipBlob?: Blob) => {
      const rows = job.format === "CSV" ? countCsvRows(text) : 0;
      // The stored file is the real .zip (its size); `text` is the CSV
      // inside it, kept so the row count can be shown.
      const size = zipBlob ? zipBlob.size : new Blob([text]).size;
      const stored: GisCloudStoredFile = {
        filename,
        project: job.project,
        layer: job.layer,
        format: job.format,
        createdAt: new Date().toISOString(),
        size,
        rows,
        text,
        blob: zipBlob,
      };
      const where = await saveGisCloudFile(stored);
      try {
        await logUpload({
          kind: "giscloud",
          filename,
          rows_read: rows,
          rows_with_dt: 0,
          saved: rows,
          users: 0,
          dts: 0,
          feeders: 0,
          date_from: null,
          date_to: null,
          note: `GISCloud · ${job.project} · ${job.layer} · ${job.format}${where === "too-large" ? " · kept on the runner only (over 10 MB)" : ""}`,
        });
      } catch {
        appendLog(`Upload history: could not write the log row (are you signed in?). The file is still attached below and in the Merge Feeders tool.`);
      }
      setAttached((prev) => [stored, ...prev.filter((f) => f.filename !== filename)]);
      if (dashboardIframeId) void sendToMergeTool(stored, job);
      onUploadsChanged();
      return { rows, where };
    },
    [dashboardIframeId, onUploadsChanged, sendToMergeTool],
  );

  /** Mock run done entirely in the browser — no runner, no credentials needed. */
  const runMockInBrowser = useCallback(
    async (jobsToRun: GisCloudJob[], opts?: { retry?: boolean; action?: "retry" | "download" }) => {
      const runId = uid();
      const results: GisCloudJobResult[] = jobsToRun.map((j) => ({
        jobId: j.id,
        project: j.project,
        layer: j.layer,
        format: j.format,
        status: "queued",
      }));
      const setStatus = (id: string, status: GisCloudJobResult["status"], extra: Partial<GisCloudJobResult> = {}) => {
        setRun((prev) => {
          if (!prev) return prev;
          return { ...prev, jobs: prev.jobs.map((r) => (r.jobId === id ? { ...r, status, ...extra } : r)) };
        });
      };
      if (opts?.retry) {
        // A retry keeps the run already on screen and only resets the
        // retried jobs to queued, so a success updates in place.
        setRun((prev) =>
          prev
            ? { ...prev, state: "running", jobs: mergeGisCloudJobResults(prev.jobs, results) }
            : {
                id: runId,
                state: "running",
                mode: "mock",
                testLoginOnly: false,
                startedAt: new Date().toISOString(),
                jobs: results,
                files: [],
                log: [],
              },
        );
        appendLog(`Retrying ${jobsToRun.length} job(s) in mock mode — generating sample CSVs in the browser.`);
      } else {
        setRun({
          id: runId,
          state: "running",
          mode: "mock",
          testLoginOnly: false,
          startedAt: new Date().toISOString(),
          jobs: results,
          files: [],
          log: [],
        });
        appendLog("Mock / dry-run mode — generating sample CSVs in the browser (no GISCloud login).");
      }
      // One timestamp for the whole run, shared by every file name.
      const filenames = buildRunFilenames(jobsToRun);
      for (const job of jobsToRun) {
        setStatus(job.id, "logging-in");
        appendLog(`[${job.project} / ${job.layer}] mock: skipping login`);
        await new Promise((r) => setTimeout(r, MOCK_STEP_MS));
        setStatus(job.id, "opening-project");
        await new Promise((r) => setTimeout(r, MOCK_STEP_MS));
        setStatus(job.id, "finding-layer");
        await new Promise((r) => setTimeout(r, MOCK_STEP_MS));
        setStatus(job.id, "exporting");
        const filename = filenames[job.id]!;
        const text = mockCsvForJob(job);
        // A real .zip holding the CSV, like GISCloud returns.
        const zipBlob = await makeMockZip(text, innerCsvFilename(job.layer));
        const { rows } = await attachFile(job, filename, text, zipBlob);
        setStatus(job.id, "downloaded", { filename, rows });
        setRun((prev) => (prev ? { ...prev, files: [...prev.files, { filename, size: zipBlob.size, rows }] } : prev));
        appendLog(`[${job.project} / ${job.layer}] mock file attached: ${filename} (${rows} rows)`);
      }
      setRun((prev) => (prev ? { ...prev, state: "done", finishedAt: new Date().toISOString() } : prev));
      if (opts?.retry) {
        if (opts?.action === "download") {
          appendLog("Download finished — the file is in the Merge Feeders tool and in Upload history. Open the Merge Feeders tool below, run the merge, then attach the merged files to Data Upload.");
          toast.success("Download finished — sample file sent to the Merge Feeders tool.");
        } else {
          appendLog("Mock retry finished — retried files are in the Merge Feeders tool and in Upload history. Open the Merge Feeders tool below, run the merge, then attach the merged files to Data Upload.");
          toast.success("Mock retry finished — sample files sent to the Merge Feeders tool.");
        }
      } else {
        appendLog("Mock run finished — files are in the Merge Feeders tool and in Upload history. Open the Merge Feeders tool below, run the merge, then attach the merged files to Data Upload.");
        toast.success("Mock run finished — sample files sent to the Merge Feeders tool.");
      }
    },
    [attachFile],
  );

  /**
   * Fetch one downloaded file from the runner and hand it to the Merge
   * Feeders tool — up to 3 attempts, a few seconds apart. The runner
   * sometimes drops the first fetch right after a big download ("Failed
   * to fetch"), and one failure used to silently lose the file. Returns
   * null on success, or the last error when all attempts fail. A file
   * that gets through also drops out of the unsent list, if it was there.
   */
  const sendDownloadedFile = useCallback(
    async (job: GisCloudJobResult, src: GisCloudJob): Promise<string | null> => {
      if (!job.filename) return "no filename";
      let lastError = "";
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const fileRes = await fetchWithTimeout(
            `${config.runnerUrl.replace(/\/$/, "")}/api/giscloud/downloads/${encodeURIComponent(job.filename)}`,
            {},
            30_000,
          );
          if (!fileRes.ok) throw new Error(`runner returned ${fileRes.status}`);
          // The runner file is a .zip — unzip it to get the CSV text
          // for the Dashboard boxes, and keep the zip bytes for Download.
          const zipBlob = await fileRes.blob();
          const text = await extractCsvFromZip(zipBlob);
          await attachFile(src, job.filename, text, zipBlob);
          setUnsentFiles((prev) => prev.filter((u) => u.filename !== job.filename));
          return null;
        } catch (e) {
          lastError = e instanceof Error ? e.message : String(e);
          if (attempt < 3) {
            appendLog(`[${job.project} / ${job.layer}] could not fetch ${job.filename} (${lastError}) — retrying (${attempt}/3)…`);
            await new Promise((r) => setTimeout(r, 3000));
          }
        }
      }
      return lastError;
    },
    [attachFile, config.runnerUrl],
  );

  /**
   * Poll GET /runs/:id until the run finishes. Resolves with the final run
   * (or null when a retry gives up because the runner stopped answering).
   * For a retry (`opts.retry`) the polled run holds only the retried jobs,
   * so its results are merged into the run already on screen instead of
   * replacing it — a job that then succeeds updates in place, one that
   * fails again stays failed and retryable.
   */
  const pollRun = useCallback(
    (runId: string, opts?: { retry?: boolean; action?: "retry" | "download" }): Promise<GisCloudRun | null> => {
      return new Promise((resolve) => {
        if (pollRef.current != null) window.clearInterval(pollRef.current);
        // How many of the retry run's log lines have been appended already
        // (each poll returns the whole log, so only the new tail is added).
        let appendedLogLines = 0;
        // Consecutive failed polls — only a retry gives up on these, so a
        // "Retry all failed" sequence cannot hang forever when the runner
        // dies mid-retry. A normal run keeps polling, as before.
        let consecutiveErrors = 0;
        const stop = () => {
          if (pollRef.current != null) window.clearInterval(pollRef.current);
          pollRef.current = null;
        };
        pollRef.current = window.setInterval(async () => {
          try {
            const res = await fetchWithTimeout(`${config.runnerUrl.replace(/\/$/, "")}/api/giscloud/runs/${runId}`, {}, 8000);
            if (!res.ok) {
              consecutiveErrors++;
              if (opts?.retry && consecutiveErrors >= 10) {
                stop();
                setRunning(false);
                setTestingLogin(false);
                // The run is over but the retried jobs never finished —
                // leave them failed (with a reason) so they can be
                // retried again, instead of stuck mid-flight.
                const stoppedMsg =
                  opts?.action === "download"
                    ? "Runner stopped responding — try the download again."
                    : "Runner stopped responding — try the retry again.";
                setRun((prev) =>
                  prev
                    ? {
                        ...prev,
                        state: "done",
                        jobs: prev.jobs.map((r) =>
                          r.status === "queued" || r.status === "logging-in" || r.status === "opening-project" || r.status === "finding-layer" || r.status === "exporting" || r.status === "downloading"
                            ? { ...r, status: "failed", error: stoppedMsg }
                            : r,
                        ),
                      }
                    : prev,
                );
                if (opts?.action === "download") {
                  appendLog("Download stopped — the runner stopped responding. Start the runner and try the download again.");
                  toast.error("Download stopped — the runner stopped responding.");
                } else {
                  appendLog("Retry stopped — the runner stopped responding. Start the runner and retry the failed jobs again.");
                  toast.error("Retry stopped — the runner stopped responding.");
                }
                resolve(null);
              }
              return;
            }
            consecutiveErrors = 0;
            const data = (await res.json()) as GisCloudRun;
            if (opts?.retry) {
              setRun((prev) =>
                prev
                  ? {
                      ...prev,
                      state: "running",
                      jobs: mergeGisCloudJobResults(prev.jobs, data.jobs),
                      files: [...prev.files, ...data.files.filter((f) => !prev.files.some((p) => p.filename === f.filename))],
                    }
                  : // v15: a single-job Download can be the first action on
                    // a fresh section — there is no run on screen yet, so
                    // the polled run becomes the run on screen instead of
                    // being dropped. (A retry always has a run already.)
                    { ...data, state: "running" },
              );
              const newLines = data.log.slice(appendedLogLines);
              appendedLogLines = data.log.length;
              if (newLines.length)
                setLogLines((prev) => [...prev, ...newLines.map((l) => `${new Date(l.t).toLocaleTimeString()} — ${l.msg}`)]);
            } else {
              setRun(data);
              setLogLines(data.log.map((l) => `${new Date(l.t).toLocaleTimeString()} — ${l.msg}`));
            }
            if (data.state !== "running") {
              stop();
              setRunning(false);
              setTestingLogin(false);
              if (data.testLoginOnly) {
                if (data.state === "done") toast.success("GISCloud login works.");
                else toast.error(data.error ?? "Login failed — see the run log.");
                resolve(data);
                return;
              }
              // Attach every downloaded file (fetch it from the runner,
              // then hand it to the Merge Feeders tool). A fetch that
              // fails is retried, and a file that still cannot be sent
              // stays listed below with a "Retry send" button — it is
              // never silently dropped, and the summary below counts
              // only the files that actually got into the tool.
              let attachedCount = 0;
              const downloadedJobs = data.jobs.filter((j) => j.status === "downloaded" && j.filename);
              const failedSends: { filename: string; project: string; layer: string; format: string; error: string }[] = [];
              for (const job of downloadedJobs) {
                const src = jobs.find((j) => j.id === job.jobId) ?? { project: job.project, layer: job.layer, format: job.format as GisCloudFormat, outputFolder: "", id: job.jobId };
                const error = await sendDownloadedFile(job, src);
                if (error) {
                  failedSends.push({ filename: job.filename!, project: job.project, layer: job.layer, format: job.format, error });
                  appendLog(`[${job.project} / ${job.layer}] could not attach ${job.filename}: ${error} (after 3 attempts — the zip is safe in the runner downloads folder).`);
                } else {
                  attachedCount++;
                }
              }
              if (failedSends.length) {
                setUnsentFiles((prev) => [
                  ...prev.filter((u) => !failedSends.some((f) => f.filename === u.filename)),
                  ...failedSends,
                ]);
              }
              if (attachedCount) {
                toast.success(`Sent ${attachedCount} GISCloud file(s) to the Merge Feeders tool.`);
              }
              if (failedSends.length) {
                const names = failedSends.map((f) => f.filename).join(", ");
                toast.error(
                  `${attachedCount} of ${downloadedJobs.length} file(s) sent to the Merge Feeders tool — ${names} could not be sent. Press Retry send beside it below.`,
                );
                appendLog(
                  `${attachedCount} of ${downloadedJobs.length} downloaded file(s) are in the Merge Feeders tool — ${names} could not be sent, press Retry send beside it in the list below.`,
                );
              } else if (attachedCount) {
                appendLog(`All ${attachedCount} downloaded file(s) are in the Merge Feeders tool — open it below, run the merge, then attach the merged files to the Data Upload boxes.`);
              }
              if (opts?.retry) {
                setRun((prev) => {
                  if (!prev) return prev;
                  // exactOptionalPropertyTypes: `error` can't be set to
                  // undefined, so set it only when the retry run has one
                  // and drop a stale one when it doesn't.
                  const next: GisCloudRun = { ...prev, state: data.state, finishedAt: data.finishedAt ?? new Date().toISOString() };
                  if (data.error !== undefined) next.error = data.error;
                  else delete next.error;
                  return next;
                });
                const stillFailed = data.jobs.filter((j) => j.status === "failed");
                if (opts?.action === "download") {
                  if (stillFailed.length) toast.error("Download finished — that job failed. See the run log.");
                  else if (data.jobs.length) toast.success(`Download finished — ${data.jobs[0]!.layer} downloaded.`);
                } else if (stillFailed.length) toast.error(`Retry finished — ${stillFailed.length} job(s) still failing. See the run log.`);
                else if (data.jobs.length) toast.success("Retry finished — the failed job(s) downloaded.");
              } else if (data.jobs.some((j) => j.status === "failed")) {
                toast.error("GISCloud run finished with failures — see the run log.");
              }
              resolve(data);
            }
          } catch {
            /* keep polling; a transient runner hiccup shouldn't kill the run */
          }
        }, 1000);
      });
    },
    [attachFile, config.runnerUrl, jobs, sendDownloadedFile],
  );

  /**
   * Run jobs through the runner (or the browser mock when the runner is
   * down and mock mode is on) and wait until the run finishes. This is
   * the same path a full run takes — a retry just passes fewer jobs and
   * `retry: true`, so results merge into the run on screen instead of
   * starting a new one. No new runner endpoint: POST /api/giscloud/run
   * already accepts any subset of jobs.
   */
  const executeJobs = async (jobsToRun: GisCloudJob[], opts: { retry: boolean; testLoginOnly?: boolean; action?: "retry" | "download" }): Promise<void> => {
    const testLoginOnly = opts.testLoginOnly ?? false;
    // Check the runner FIRST and use the returned result (v1 read the
    // `runnerOnline` state here, which was still the old render's value).
    // Mock mode: prefer the runner (tests the server too); fall back to a
    // browser-only mock when the runner isn't running.
    if (config.mockMode && !testLoginOnly) {
      const online = await checkRunner({ silent: true });
      if (!online) {
        setRunning(true);
        try {
          await runMockInBrowser(jobsToRun, { retry: opts.retry, action: opts.action });
        } finally {
          setRunning(false);
        }
        return;
      }
    } else {
      const online = await checkRunner({ silent: true });
      if (!online) {
        appendLog(`Could not start: ${RUNNER_OFFLINE_MSG}`);
        toast.error(RUNNER_OFFLINE_MSG);
        return;
      }
    }

    setRunning(true);
    if (testLoginOnly) setTestingLogin(true);
    appendLog(
      testLoginOnly
        ? "Testing login only — no projects will be opened."
        : opts.retry
          ? opts.action === "download"
            ? `Downloading 1 job (${config.mockMode ? "mock" : "live"} mode) — one job only.`
            : `Retrying ${jobsToRun.length} job(s) (${config.mockMode ? "mock" : "live"} mode, one at a time).`
          : `Starting GISCloud run (${config.mockMode ? "mock" : "live"} mode, ${jobsToRun.length} job(s), one at a time).`,
    );
    try {
      const res = await fetchWithTimeout(`${config.runnerUrl.replace(/\/$/, "")}/api/giscloud/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          baseUrl: config.baseUrl,
          runnerUrl: config.runnerUrl,
          email: config.email.trim(),
          // The password is sent only to the local runner (localhost) and is
          // never logged or stored by it.
          password,
          jobs: jobsToRun,
          mock: config.mockMode,
          headed: config.headed,
          testLoginOnly,
        }),
      }, 10_000);
      // v11 — the runner refuses a second live run while one is in
      // progress (409, with the in-progress run's id): a page refresh
      // loses this tab's `running` state, so without this the user could
      // start a second browser that fights the first. Follow the run
      // that is already going instead of starting another.
      if (res.status === 409) {
        const data = (await res.json().catch(() => ({}))) as { error?: string; runId?: string; inProgressRunId?: string };
        const msg = data.error ?? "A GISCloud run is already in progress — wait for it to finish before starting another.";
        appendLog(msg);
        toast.error(msg);
        const inProgressId = data.inProgressRunId ?? data.runId;
        if (inProgressId) {
          appendLog(`Following the run already in progress (${inProgressId})…`);
          await pollRun(inProgressId, { retry: opts.retry, action: opts.action });
        } else {
          setRunning(false);
          setTestingLogin(false);
        }
        return;
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `Runner returned ${res.status}.`);
      }
      const { runId } = (await res.json()) as { runId: string };
      await pollRun(runId, { retry: opts.retry, action: opts.action });
    } catch (e) {
      setRunning(false);
      setTestingLogin(false);
      const msg = e instanceof Error ? e.message : String(e);
      appendLog(`Could not start the run: ${msg}`);
      // A failed fetch means the runner isn't up at all — say so plainly,
      // with the fix, instead of the generic "could not reach" message.
      if (/failed to fetch|networkerror|load failed|aborted/i.test(msg)) {
        appendLog(RUNNER_OFFLINE_MSG);
        toast.error(RUNNER_OFFLINE_MSG);
      } else {
        toast.error(`Could not start the run: ${msg}`);
      }
    }
  };

  /**
   * Run a fresh run (log and run on screen are cleared first) for the
   * given jobs — all of them for "Run automation", only the ticked ones
   * for "Run selected" (v15).
   */
  const startRun = async (testLoginOnly: boolean, jobsToRun: GisCloudJob[] = jobs) => {
    // v11: never start a second run from this tab while one is running —
    // the runner also refuses it (409), but the buttons are disabled here
    // first so the user is never left wondering why nothing happened.
    if (running) return;
    const jobErrors = testLoginOnly ? [] : validateJobs(jobsToRun);
    if (jobErrors.length) {
      jobErrors.forEach((e) => toast.error(e));
      return;
    }
    if (!config.mockMode && (!config.email.trim() || !password)) {
      toast.error("Enter your GISCloud email and password (or turn on Mock mode to test without them).");
      return;
    }
    if (config.rememberLogin && config.email.trim() && password) saveGisCloudCredentials(config.email.trim(), password);
    if (!config.rememberLogin) clearSavedGisCloudCredentials();

    setLogLines([]);
    setRun(null);
    await executeJobs(jobsToRun, { retry: false, testLoginOnly });
  };

  /**
   * Run only the ticked jobs, through the same fresh-run path as Run
   * automation — the run on screen holds just the ticked jobs, and the
   * unticked ones are left exactly as they were.
   */
  const runSelected = async () => {
    if (running || !selectedJobs.length) return;
    await startRun(false, selectedJobs);
  };

  /**
   * Re-send one file that downloaded fine but never reached the Merge
   * Feeders tool — same fetch-with-retries path as the run's own attach
   * step. The zip is still in the runner downloads folder, so this
   * never re-runs the GISCloud export.
   */
  const retrySendToMergeTool = async (entry: { filename: string; project: string; layer: string; format: string }) => {
    if (running || retryingSend.has(entry.filename)) return;
    setRetryingSend((prev) => new Set(prev).add(entry.filename));
    appendLog(`Retrying send of ${entry.filename} to the Merge Feeders tool…`);
    try {
      const src =
        jobs.find((j) => j.project === entry.project && j.layer === entry.layer) ??
        ({ project: entry.project, layer: entry.layer, format: entry.format as GisCloudFormat, outputFolder: "", id: "" } as GisCloudJob);
      const error = await sendDownloadedFile(
        { jobId: src.id, project: entry.project, layer: entry.layer, format: entry.format, status: "downloaded", filename: entry.filename },
        src,
      );
      if (error) {
        setUnsentFiles((prev) => prev.map((u) => (u.filename === entry.filename ? { ...u, error } : u)));
        appendLog(`[${entry.project} / ${entry.layer}] still could not send ${entry.filename}: ${error} — the zip is safe in the runner downloads folder.`);
        toast.error(`Still could not send ${entry.filename} — it is safe in the runner downloads folder.`);
      } else {
        appendLog(`${entry.filename} is in the Merge Feeders tool now.`);
        toast.success(`${entry.filename} sent to the Merge Feeders tool.`);
      }
    } finally {
      setRetryingSend((prev) => {
        const next = new Set(prev);
        next.delete(entry.filename);
        return next;
      });
    }
  };

  /**
   * Download one job only, right now, through the same run path — the
   * runner opens the project and exports just that layer. The result
   * updates in place (a new run row when there is no run on screen yet,
   * merged into the run already there otherwise); the other jobs' results
   * are untouched. A job that fails stays failed and can be retried.
   */
  const downloadJob = async (job: GisCloudJob) => {
    if (running || singleJobRunning) return;
    const jobErrors = validateJobs([job]);
    if (jobErrors.length) {
      jobErrors.forEach((e) => toast.error(e));
      return;
    }
    if (!config.mockMode && (!config.email.trim() || !password)) {
      toast.error("Enter your GISCloud email and password (or turn on Mock mode to test without them).");
      return;
    }
    setDownloadingJobId(job.id);
    appendLog(`Downloading ${job.project} / ${job.layer} — one job only.`);
    try {
      await executeJobs([job], { retry: true, action: "download" });
    } finally {
      setDownloadingJobId(null);
    }
  };

  /**
   * Re-run one failed job only, through the same run path — the runner
   * opens the project and exports just that layer. The result updates
   * the job's row in place; a job that fails again stays failed and can
   * be retried again. Returns once the retry finishes.
   */
  const retryJob = async (job: GisCloudJob) => {
    if (running || singleJobRunning) return;
    const jobErrors = validateJobs([job]);
    if (jobErrors.length) {
      jobErrors.forEach((e) => toast.error(e));
      return;
    }
    if (!config.mockMode && (!config.email.trim() || !password)) {
      toast.error("Enter your GISCloud email and password (or turn on Mock mode to test without them).");
      return;
    }
    setRetryingJobId(job.id);
    appendLog(`Retrying ${job.project} / ${job.layer} — one job only.`);
    try {
      await executeJobs([job], { retry: true });
    } finally {
      setRetryingJobId(null);
    }
  };

  /**
   * Retry every failed job of the last run, one after another — never in
   * parallel, because the runner opens one map at a time. Each result is
   * reported in the log as it lands; a job that fails again stays failed.
   */
  const retryAllFailed = async () => {
    if (running || !run) return;
    const failed = failedGisCloudJobs(run);
    if (!failed.length) return;
    setRetryingAll(true);
    appendLog(`Retrying ${failed.length} failed job(s), one at a time…`);
    try {
      for (const fj of failed) {
        const job = jobs.find((j) => j.id === fj.jobId);
        if (!job) {
          appendLog(`Skipping ${fj.project} / ${fj.layer} — that job was removed from the list.`);
          continue;
        }
        await retryJob(job);
      }
    } finally {
      setRetryingAll(false);
    }
  };

  /**
   * Download All: every attached zip goes to ONE folder the user picks
   * once — no save prompt per file. In Chrome/Edge the File System Access
   * API writes straight into the picked folder; everywhere else the files
   * download in sequence to the browser's default Downloads folder.
   * Only downloads files already downloaded in this run — it never
   * re-runs the GISCloud export.
   */
  const downloadAll = async () => {
    const files: DownloadAllFile[] = [];
    for (const f of attached) {
      if (f.blob) {
        files.push({ filename: f.filename, blob: f.blob });
      } else {
        // Older attached files have CSV text only — fetch the real zip
        // from the runner when it is up, else fall back to the text.
        try {
          const res = await fetchWithTimeout(
            `${config.runnerUrl.replace(/\/$/, "")}/api/giscloud/downloads/${encodeURIComponent(f.filename)}`,
            {},
            30_000,
          );
          if (res.ok) files.push({ filename: f.filename, blob: await res.blob() });
          else throw new Error(`runner returned ${res.status}`);
        } catch {
          files.push({ filename: f.filename, blob: new Blob([f.text], { type: "text/csv;charset=utf-8" }) });
        }
      }
    }
    if (!files.length) {
      toast.error("No GISCloud files to download yet.");
      return;
    }
    if (hasDirectoryPicker()) {
      setDownloadAllState({ status: "picking", done: 0, total: files.length, folderName: "", message: "Choose the folder — all zips will be saved there." });
      try {
        const dirHandle = await (
          window as unknown as {
            showDirectoryPicker: (opts: { mode: string }) => Promise<{ name: string; getFileHandle: never }>;
          }
        ).showDirectoryPicker({ mode: "readwrite" });
        setSaveFolderName(dirHandle.name);
        setDownloadAllState({ status: "saving", done: 0, total: files.length, folderName: dirHandle.name, message: `Saving to ${dirHandle.name}…` });
        const result = await downloadAllToDirectory(files, dirHandle as never, (done, total) =>
          setDownloadAllState((prev) => ({ ...prev, done, message: `${done}/${total} saved to ${dirHandle.name}…` })),
        );
        if (result.failed.length) {
          setDownloadAllState({
            status: "error",
            done: result.saved,
            total: files.length,
            folderName: dirHandle.name,
            message: `Saved ${result.saved}/${files.length} to ${dirHandle.name}. Failed: ${result.failed.map((f) => `${f.filename} (${f.error})`).join("; ")}`,
          });
          toast.error(`Download All saved ${result.saved}/${files.length} zips — see the message below.`);
        } else {
          setDownloadAllState({
            status: "done",
            done: result.saved,
            total: files.length,
            folderName: dirHandle.name,
            message: `All ${result.saved} zips saved to ${dirHandle.name}.`,
          });
          toast.success(`All ${result.saved} zips saved to ${dirHandle.name}.`);
        }
      } catch (e) {
        // The user closing the folder picker is not an error — just stop.
        if (e instanceof Error && /abort/i.test(e.name)) {
          setDownloadAllState({ status: "idle", done: 0, total: 0, folderName: "", message: "" });
        } else {
          setDownloadAllState({
            status: "error",
            done: 0,
            total: files.length,
            folderName: "",
            message: `Could not open the folder picker: ${e instanceof Error ? e.message : String(e)}. Try the per-file Download buttons instead.`,
          });
        }
      }
      return;
    }
    // Fallback: no folder picker in this browser — sequential downloads.
    setDownloadAllState({ status: "saving", done: 0, total: files.length, folderName: "Downloads", message: "Saving to your Downloads folder…" });
    await downloadAllSequentially(files, (done, total) =>
      setDownloadAllState((prev) => ({ ...prev, done, message: `${done}/${total} saved to Downloads…` })),
    );
    setDownloadAllState({
      status: "done",
      done: files.length,
      total: files.length,
      folderName: "Downloads",
      message: `All ${files.length} zips saved to your Downloads folder.`,
    });
    toast.success(`All ${files.length} zips saved to Downloads.`);
  };

  const copyLog = async () => {
    try {
      await navigator.clipboard.writeText(logLines.join("\n") || "No log yet.");
      toast.success("Run log copied.");
    } catch {
      toast.error("Could not copy the log.");
    }
  };
  const downloadLog = () => {
    const blob = new Blob([logLines.join("\n") || "No log yet."], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `giscloud-run-${new Date().toISOString().slice(0, 10)}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const clearSavedLogin = () => {
    clearSavedGisCloudCredentials();
    setPassword("");
    patchConfig({ rememberLogin: false, email: "" });
    toast.success("Saved GISCloud login cleared from this device.");
  };

  const statusTone = (s: GisCloudJobResult["status"]) =>
    s === "downloaded"
      ? "text-success"
      : s === "failed"
        ? "text-destructive"
        : s === "queued"
          ? "text-muted-foreground"
          : "text-accent";

  const failedCount = failedGisCloudJobs(run).length;

  return (
    <Section
      title={title}
      collapsible={{
        collapsed,
        onToggle: toggleCollapsed,
        summary: gisCloudSectionSummary({ mockMode: config.mockMode, runnerOnline, runnerPlaywright, run }),
      }}
      actions={
        <span
          className={
            "text-xs font-bold " +
            (config.mockMode ? "text-accent" : runnerOnline ? "text-success" : "text-destructive")
          }
        >
          {config.mockMode
            ? "Mock mode — no real login"
            : runnerOnline === null
              ? "Checking runner…"
              : runnerOnline
                ? `Runner online${runnerVersion ? ` · ${runnerVersion}` : " · version unknown — restart the runner to pick up the latest version"}${runnerPlaywright === false ? " (Playwright not installed — run npm run giscloud:install)" : ""}`
                : "Runner offline — start it with npm run giscloud"}
        </span>
      }
    >
      <p className="mb-3 text-sm text-muted-foreground">
        Pull layers straight from GISCloud instead of exporting them by hand. The runner logs in
        with the details below, opens each project under <b>Maps shared with me</b> in its own
        browser tab, exports the layer you named, and sends the download into the{" "}
        <b>Merge Feeders tool</b> below — the merge runs there first, and only the merged files
        go into the Dashboard&apos;s <b>Upload Data Files</b> boxes, so you can continue with
        report generation without switching sections. The two project tabs export side by side.
        The browser window is yours to click — if you click a layer, Export Layer, CSV or the
        download link ahead of the automation, it carries on from there. No API key is needed;
        this drives the real viewer with Playwright.
      </p>

      {runnerOnline === false && (
        <p className="mb-3 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
          <b>The GISCloud runner is not running.</b> It is a separate program — installing
          Chromium (<code>npm run giscloud:install</code>) does <b>not</b> start it, and starting
          the app does not start it either. Open <b>two terminals</b> in the app folder:
          <br />
          Terminal 1 (keep open): <code>npm run giscloud</code> — you should see{" "}
          <code>GISCloud runner listening on http://localhost:8787</code>
          <br />
          Terminal 2: <code>npm run dev</code> — then press <b>Check runner</b> below.
          <br />
          Or, on Windows, double-click <code>start-all.bat</code> in the app folder — it opens
          both for you.
        </p>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        <label className="block text-sm font-bold">
          GISCloud email
          <Input
            type="email"
            autoComplete="username"
            placeholder="you@example.com"
            value={config.email}
            disabled={running}
            onChange={(e) => patchConfig({ email: e.target.value })}
          />
        </label>
        <label className="block text-sm font-bold">
          GISCloud password
          <span className="relative block">
            <Input
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              placeholder="Your GISCloud password"
              value={password}
              disabled={running}
              onChange={(e) => setPassword(e.target.value)}
            />
            <button
              type="button"
              aria-label={showPassword ? "Hide password" : "Show password"}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground"
              onClick={() => setShowPassword((v) => !v)}
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </span>
        </label>
        <label className="block text-sm font-bold">
          GISCloud URL
          <Input
            value={config.baseUrl}
            disabled={running}
            onChange={(e) => patchConfig({ baseUrl: e.target.value })}
          />
        </label>
        <label className="block text-sm font-bold">
          Runner URL
          <Input
            value={config.runnerUrl}
            disabled={running}
            onChange={(e) => patchConfig({ runnerUrl: e.target.value })}
            placeholder="http://localhost:8787"
          />
        </label>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={config.mockMode}
            disabled={running}
            onChange={(e) => patchConfig({ mockMode: e.target.checked })}
          />
          Mock / Dry-run mode (test without GISCloud login)
        </label>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={config.headed}
            disabled={running}
            onChange={(e) => patchConfig({ headed: e.target.checked })}
          />
          Show the browser window (headed, for debugging)
        </label>
        <label className="flex items-center gap-2" title="Stored in this browser's localStorage only. Off by default.">
          <input
            type="checkbox"
            checked={config.rememberLogin}
            disabled={running}
            onChange={(e) => patchConfig({ rememberLogin: e.target.checked })}
          />
          Remember login on this device
        </label>
        <Button variant="ghost" size="sm" onClick={clearSavedLogin} disabled={running}>
          Clear saved login
        </Button>
      </div>

      <h3 className="mb-2 mt-5 font-display text-sm font-bold uppercase tracking-wide">Jobs</h3>
      <p className="mb-2 text-xs text-muted-foreground">
        Tick the jobs to run with <b>Run selected</b>, or press <b>Download</b> beside one job to run just that
        job — all jobs are ticked by default, so Run selected with everything ticked runs them all.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th className="p-2" aria-label="Tick to include in Run selected" />
              <th className="p-2">Project (exact name)</th>
              <th className="p-2">Layer (exact name)</th>
              <th className="p-2">File type</th>
              <th className="p-2">Dashboard box</th>
              <th className="p-2">Output folder</th>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.id} className="border-t align-top">
                <td className="p-1 pt-3">
                  <input
                    type="checkbox"
                    className="h-4 w-4"
                    checked={selectedJobIds.has(job.id)}
                    disabled={running}
                    onChange={() =>
                      setSelectedJobIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(job.id)) next.delete(job.id);
                        else next.add(job.id);
                        return next;
                      })
                    }
                    aria-label={`Run ${job.project} / ${job.layer}`}
                    title="Tick to include this job in Run selected"
                  />
                </td>
                <td className="p-1">
                  <Input
                    value={job.project}
                    disabled={running}
                    placeholder="AEDC Feeder Asset Registration"
                    onChange={(e) => patchJobs(jobs.map((j) => (j.id === job.id ? { ...j, project: e.target.value } : j)))}
                  />
                </td>
                <td className="p-1">
                  <Input
                    value={job.layer}
                    disabled={running}
                    placeholder="Issue Log"
                    onChange={(e) => patchJobs(jobs.map((j) => (j.id === job.id ? { ...j, layer: e.target.value } : j)))}
                  />
                </td>
                <td className="p-1">
                  <select
                    className={selectCls}
                    value={job.format}
                    disabled={running}
                    onChange={(e) =>
                      patchJobs(jobs.map((j) => (j.id === job.id ? { ...j, format: e.target.value as GisCloudFormat } : j)))
                    }
                  >
                    {GIS_CLOUD_FORMATS.map((f) => (
                      <option key={f} value={f}>
                        {f}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="p-1">
                  <select
                    className={selectCls}
                    value={job.dashboardSlot}
                    disabled={running}
                    title="Which Dashboard 'Upload Data Files' box this file goes into"
                    onChange={(e) =>
                      patchJobs(jobs.map((j) => (j.id === job.id ? { ...j, dashboardSlot: e.target.value as DashboardSlot } : j)))
                    }
                  >
                    {DASHBOARD_SLOTS.map((slot) => (
                      <option key={slot} value={slot}>
                        {DASHBOARD_SLOT_LABELS[slot]}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="p-1">
                  <Input
                    value={job.outputFolder}
                    disabled={running}
                    placeholder="(runner downloads folder)"
                    onChange={(e) => patchJobs(jobs.map((j) => (j.id === job.id ? { ...j, outputFolder: e.target.value } : j)))}
                  />
                </td>
                <td className="p-1 text-right">
                  <span className="inline-flex items-center gap-1">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={running || singleJobRunning}
                      onClick={() => void downloadJob(job)}
                      aria-label={`Download ${job.project} / ${job.layer}`}
                      title="Run the automation for this one job only"
                    >
                      {downloadingJobId === job.id ? <Loader2 className="animate-spin" /> : <Download />} Download
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive"
                      disabled={running || jobs.length <= 1}
                      onClick={() => patchJobs(jobs.filter((j) => j.id !== job.id))}
                      aria-label={`Remove job ${job.project || job.id}`}
                    >
                      <Trash2 />
                    </Button>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-2">
        <Button variant="outline" size="sm" disabled={running} onClick={() => patchJobs([...jobs, newGisCloudJob()])}>
          <Plus /> Add job
        </Button>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <Button disabled={running} onClick={() => void startRun(false)}>
          {running ? <Loader2 className="animate-spin" /> : <Play />} Run automation ({jobs.length} job{jobs.length === 1 ? "" : "s"})
        </Button>
        <Button variant="outline" disabled={running || selectedJobs.length === 0} onClick={() => void runSelected()}>
          {running ? <Loader2 className="animate-spin" /> : <Play />} Run selected ({selectedJobs.length})
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={running || selectedJobs.length === jobs.length}
          onClick={() => setSelectedJobIds(new Set(jobs.map((j) => j.id)))}
        >
          Select all
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={running || selectedJobs.length === 0}
          onClick={() => setSelectedJobIds(new Set())}
        >
          Clear
        </Button>
        <Button variant="outline" disabled={running || config.mockMode} onClick={() => void startRun(true)}>
          {testingLogin ? <Loader2 className="animate-spin" /> : "Test login only"}
        </Button>
        <Button variant="outline" size="sm" disabled={running || checkingRunner} onClick={() => void checkRunner()}>
          {checkingRunner ? <Loader2 className="animate-spin" /> : <RefreshCw />}{" "}
          {checkingRunner ? "Checking runner…" : "Check runner"}
        </Button>
      </div>
      {running && (
        <p className="mt-2 text-xs font-bold text-accent">
          Run in progress… Run, Run selected, Download, Retry and Test login are disabled until it finishes. The two project tabs export side
          by side, and downloads save in the background while the next layer in the same project is exported — a big
          file no longer blocks the rest.
        </p>
      )}

      {run && (
        <div className="mt-4">
          <h3 className="mb-2 font-display text-sm font-bold uppercase tracking-wide">
            Run {run.id} · {run.mode === "mock" ? "Mock" : "Live"}
            {run.state === "running" ? " — running…" : run.state === "done" ? " — finished" : " — failed"}
          </h3>
          {failedCount > 0 && run.state !== "running" && (
            <div className="mb-2">
              <Button variant="outline" size="sm" disabled={running} onClick={() => void retryAllFailed()}>
                {retryingAll ? <Loader2 className="animate-spin" /> : <RefreshCw />}{" "}
                {retryingAll ? "Retrying failed jobs…" : `Retry all failed (${failedCount})`}
              </Button>
            </div>
          )}
          <ul className="space-y-1 text-sm">
            {run.jobs.map((j) => (
              <li key={j.jobId} className="flex flex-wrap items-center gap-2">
                {j.status === "downloaded" ? (
                  <CheckCircle2 className="h-4 w-4 text-success" />
                ) : j.status === "failed" ? (
                  <XCircle className="h-4 w-4 text-destructive" />
                ) : (
                  <Loader2 className={"h-4 w-4 " + (j.status === "queued" ? "text-muted-foreground" : "animate-spin text-accent")} />
                )}
                <span className="font-bold">
                  {j.project} / {j.layer}
                </span>
                <span className={statusTone(j.status)}>{GIS_CLOUD_JOB_STATUS_LABELS[j.status]}</span>
                {j.filename && <span className="text-muted-foreground">{j.filename}{j.rows ? ` · ${j.rows.toLocaleString()} rows` : ""}</span>}
                {j.error && <span className="text-destructive">{j.error}</span>}
                {j.status === "failed" && run.state !== "running" && (
                  jobs.some((job) => job.id === j.jobId) ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={running}
                      onClick={() => {
                        const job = jobs.find((jj) => jj.id === j.jobId);
                        if (job) void retryJob(job);
                      }}
                      aria-label={`Retry ${j.project} / ${j.layer}`}
                    >
                      {retryingJobId === j.jobId ? <Loader2 className="animate-spin" /> : <RefreshCw />} Retry
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">Job removed from the list — add it back to retry.</span>
                  )
                )}
              </li>
            ))}
            {run.testLoginOnly && run.state === "done" && (
              <li className="flex items-center gap-2 text-success">
                <CheckCircle2 className="h-4 w-4" /> Login succeeded.
              </li>
            )}
            {run.error && <li className="text-destructive">{run.error}</li>}
          </ul>
        </div>
      )}

      {logLines.length > 0 && (
        <div className="mt-4">
          <div className="mb-1 flex items-center gap-2">
            <h3 className="font-display text-sm font-bold uppercase tracking-wide">Run log</h3>
            <Button variant="ghost" size="sm" onClick={() => void copyLog()}>
              <Copy /> Copy log
            </Button>
            <Button variant="ghost" size="sm" onClick={downloadLog}>
              <Download /> Download log
            </Button>
          </div>
          <pre className="max-h-56 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap">
            {logLines.join("\n")}
            <div ref={logEndRef} />
          </pre>
        </div>
      )}

      {(attached.length > 0 || unsentFiles.length > 0) && (
        <div className="mt-4">
          <h3 className="mb-2 font-display text-sm font-bold uppercase tracking-wide">
            GISCloud downloads attached to Data Uploads
          </h3>
          <p className="mb-2 text-xs text-muted-foreground">
            CSV files are also sent straight into the Dashboard&apos;s Upload Data Files boxes
            below (see the status next to each file). From there, open the{" "}
            <b>Merge Feeders tool</b> in that same card and continue with report generation —
            no need to download and re-upload by hand. Files are also logged in Upload history
            (Source: GISCloud) and kept in the runner&apos;s downloads folder
            (<code>server/giscloud/downloads/</code>
            {saveFolderName ? ` · last Download All folder: ${saveFolderName}` : ""}).
          </p>
          {attached.length >= 2 && (
            <div className="mb-3 rounded-md border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void downloadAll()} disabled={downloadAllState.status === "picking" || downloadAllState.status === "saving"}>
                  {downloadAllState.status === "saving" || downloadAllState.status === "picking" ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <Download />
                  )}{" "}
                  Download All ({attached.length} zips)
                </Button>
                <span className="text-xs text-muted-foreground">
                  Choose folder once — all zips will be saved there. No save prompt per file.
                </span>
              </div>
              {downloadAllState.status !== "idle" && (
                <p className={"mt-2 text-sm " + (downloadAllState.status === "error" ? "text-destructive" : downloadAllState.status === "done" ? "text-success" : "")}>
                  {downloadAllState.status === "saving" || downloadAllState.status === "picking"
                    ? `${downloadAllState.message} ${downloadAllState.total ? `(${downloadAllState.done}/${downloadAllState.total} saved)` : ""}`
                    : downloadAllState.message}
                </p>
              )}
              {!hasDirectoryPicker() && (
                <p className="mt-2 text-xs text-muted-foreground">
                  Your browser does not support picking a folder, so Download All saves to your
                  default Downloads folder instead. To avoid a prompt per file, turn off
                  &ldquo;Ask where to save each file before downloading&rdquo; in Chrome
                  Settings &gt; Downloads.
                </p>
              )}
            </div>
          )}
          <div className="mb-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const iframe = dashboardIframeId ? (document.getElementById(dashboardIframeId) as HTMLIFrameElement | null) : null;
                if (openDashboardMergeTool(iframe)) {
                  iframe?.scrollIntoView({ behavior: "smooth", block: "start" });
                  toast.success("Opening the Merge Feeders tool in the Dashboard below.");
                } else {
                  toast.error("Could not find the Dashboard on this page.");
                }
              }}
            >
              Open Merge Feeders tool
            </Button>
          </div>
          <ul className="space-y-1 text-sm">
            {attached.map((f) => (
              <li key={f.filename} className="flex flex-wrap items-center gap-2 border-t py-1">
                <span className="font-bold">{f.filename}</span>
                <span className="text-muted-foreground">
                  {f.project} / {f.layer} · {f.format} · {f.rows ? `${f.rows.toLocaleString()} rows · ` : ""}
                  {(f.size / 1024).toFixed(1)} KB · {new Date(f.createdAt).toLocaleString()}
                </span>
                {dashboardStatus[f.filename] && (
                  <span className={dashboardStatus[f.filename]!.state === "failed" ? "text-destructive" : "text-success"}>
                    {dashboardStatus[f.filename]!.state === "attached" ? "✓ " : dashboardStatus[f.filename]!.state === "merge" ? "🧩 " : ""}
                    {dashboardStatus[f.filename]!.detail}
                  </span>
                )}
                {dashboardIframeId && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      const job = jobs.find((j) => j.project === f.project && j.layer === f.layer);
                      void sendToMergeTool(f, job ?? { project: f.project, layer: f.layer });
                    }}
                  >
                    Send to Merge Feeders
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => downloadStoredGisCloudFile(f)}>
                  <Download /> Download
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive"
                  onClick={() => {
                    void deleteGisCloudFile(f.filename).then(() => setAttached((prev) => prev.filter((x) => x.filename !== f.filename)));
                  }}
                >
                  <Trash2 />
                </Button>
              </li>
            ))}
            {unsentFiles.map((u) => (
              <li key={`unsent-${u.filename}`} className="flex flex-wrap items-center gap-2 border-t py-1">
                <span className="font-bold">{u.filename}</span>
                <span className="text-muted-foreground">
                  {u.project} / {u.layer} · {u.format} · downloaded, but not sent to the Merge Feeders tool
                </span>
                <span className="text-destructive">Not sent — {u.error}</span>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={running || retryingSend.has(u.filename)}
                  onClick={() => void retrySendToMergeTool(u)}
                  aria-label={`Retry send ${u.filename} to Merge Feeders`}
                  title="The zip is safe in the runner downloads folder — this only re-sends it, it never re-runs the export"
                >
                  {retryingSend.has(u.filename) ? <Loader2 className="animate-spin" /> : <RefreshCw />} Retry send
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}
