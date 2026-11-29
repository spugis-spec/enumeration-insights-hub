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
  GIS_CLOUD_FORMATS,
  GIS_CLOUD_JOB_STATUS_LABELS,
  buildDownloadFilename,
  clearSavedGisCloudCredentials,
  countCsvRows,
  deleteGisCloudFile,
  downloadStoredGisCloudFile,
  loadGisCloudConfig,
  loadGisCloudJobs,
  loadSavedGisCloudCredentials,
  listGisCloudFiles,
  mockCsvForJob,
  newGisCloudJob,
  saveGisCloudConfig,
  saveGisCloudCredentials,
  saveGisCloudFile,
  saveGisCloudJobs,
  uid,
  validateJobs,
  type GisCloudConfig,
  type GisCloudFormat,
  type GisCloudJob,
  type GisCloudJobResult,
  type GisCloudRun,
  type GisCloudStoredFile,
} from "@/lib/giscloud";

/**
 * GISCloud automation — new section in the Data Upload tab.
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

export function GisCloudSection({ onUploadsChanged }: { onUploadsChanged: () => void }) {
  const [config, setConfig] = useState<GisCloudConfig>(() => loadGisCloudConfig());
  const [jobs, setJobs] = useState<GisCloudJob[]>(() => loadGisCloudJobs());
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [runnerOnline, setRunnerOnline] = useState<boolean | null>(null);
  const [runnerPlaywright, setRunnerPlaywright] = useState<boolean | null>(null);
  const [running, setRunning] = useState(false);
  const [testingLogin, setTestingLogin] = useState(false);
  const [run, setRun] = useState<GisCloudRun | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [attached, setAttached] = useState<GisCloudStoredFile[]>([]);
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
    setJobs(next);
    saveGisCloudJobs(next);
  };

  const checkRunner = useCallback(async () => {
    try {
      const res = await fetchWithTimeout(`${config.runnerUrl.replace(/\/$/, "")}/health`, {}, 3000);
      if (!res.ok) throw new Error("runner unhealthy");
      const data = (await res.json()) as { playwright?: boolean };
      setRunnerOnline(true);
      setRunnerPlaywright(data.playwright ?? null);
    } catch {
      setRunnerOnline(false);
      setRunnerPlaywright(null);
    }
  }, [config.runnerUrl]);

  useEffect(() => {
    // Saved credentials are only ever written when the user opted in.
    const saved = loadSavedGisCloudCredentials();
    if (saved) {
      setPassword(saved.password);
      setConfig((prev) => ({ ...prev, email: saved.email, rememberLogin: true }));
    }
    void listGisCloudFiles().then(setAttached).catch(() => setAttached([]));
    void checkRunner();
  }, [checkRunner]);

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

  const appendLog = (msg: string) =>
    setLogLines((prev) => [...prev, `${new Date().toLocaleTimeString()} — ${msg}`]);

  /** Attach one downloaded file to the app's uploads (history + browser store). */
  const attachFile = useCallback(
    async (job: GisCloudJob, filename: string, text: string) => {
      const rows = job.format === "CSV" ? countCsvRows(text) : 0;
      const size = new Blob([text]).size;
      const stored: GisCloudStoredFile = {
        filename,
        project: job.project,
        layer: job.layer,
        format: job.format,
        createdAt: new Date().toISOString(),
        size,
        rows,
        text,
      };
      const where = await saveGisCloudFile(stored);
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
      setAttached((prev) => [stored, ...prev.filter((f) => f.filename !== filename)]);
      onUploadsChanged();
      return { rows, where };
    },
    [onUploadsChanged],
  );

  /** Mock run done entirely in the browser — no runner, no credentials needed. */
  const runMockInBrowser = useCallback(
    async (jobsToRun: GisCloudJob[]) => {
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
      for (const job of jobsToRun) {
        setStatus(job.id, "logging-in");
        appendLog(`[${job.project} / ${job.layer}] mock: skipping login`);
        await new Promise((r) => setTimeout(r, MOCK_STEP_MS));
        setStatus(job.id, "opening-project");
        await new Promise((r) => setTimeout(r, MOCK_STEP_MS));
        setStatus(job.id, "finding-layer");
        await new Promise((r) => setTimeout(r, MOCK_STEP_MS));
        setStatus(job.id, "exporting");
        const filename = buildDownloadFilename(job);
        const text = mockCsvForJob(job);
        const { rows } = await attachFile(job, filename, text);
        setStatus(job.id, "downloaded", { filename, rows });
        setRun((prev) => (prev ? { ...prev, files: [...prev.files, { filename, size: new Blob([text]).size, rows }] } : prev));
        appendLog(`[${job.project} / ${job.layer}] mock file attached: ${filename} (${rows} rows)`);
      }
      setRun((prev) => (prev ? { ...prev, state: "done", finishedAt: new Date().toISOString() } : prev));
      appendLog("Mock run finished — files are in the GISCloud downloads list below and in Upload history.");
      toast.success("Mock run finished — sample files attached to Data Uploads.");
    },
    [attachFile],
  );

  const pollRun = useCallback(
    (runId: string) => {
      if (pollRef.current != null) window.clearInterval(pollRef.current);
      pollRef.current = window.setInterval(async () => {
        try {
          const res = await fetchWithTimeout(`${config.runnerUrl.replace(/\/$/, "")}/api/giscloud/runs/${runId}`, {}, 8000);
          if (!res.ok) return;
          const data = (await res.json()) as GisCloudRun;
          setRun(data);
          setLogLines(data.log.map((l) => `${new Date(l.t).toLocaleTimeString()} — ${l.msg}`));
          if (data.state !== "running") {
            if (pollRef.current != null) window.clearInterval(pollRef.current);
            pollRef.current = null;
            setRunning(false);
            setTestingLogin(false);
            if (data.testLoginOnly) {
              if (data.state === "done") toast.success("GISCloud login works.");
              else toast.error(data.error ?? "Login failed — see the run log.");
              return;
            }
            // Attach every downloaded file (fetch it from the runner, then log it).
            let attachedCount = 0;
            for (const job of data.jobs) {
              if (job.status !== "downloaded" || !job.filename) continue;
              try {
                const fileRes = await fetchWithTimeout(
                  `${config.runnerUrl.replace(/\/$/, "")}/api/giscloud/downloads/${encodeURIComponent(job.filename)}`,
                  {},
                  30_000,
                );
                if (!fileRes.ok) throw new Error(`runner returned ${fileRes.status}`);
                const text = await fileRes.text();
                const src = jobs.find((j) => j.id === job.jobId) ?? { project: job.project, layer: job.layer, format: job.format as GisCloudFormat, outputFolder: "", id: job.jobId };
                await attachFile(src, job.filename, text);
                attachedCount++;
              } catch (e) {
                appendLog(`[${job.project} / ${job.layer}] could not attach ${job.filename}: ${e instanceof Error ? e.message : String(e)}`);
              }
            }
            if (attachedCount) toast.success(`Attached ${attachedCount} GISCloud file(s) to Data Uploads.`);
            else if (data.jobs.some((j) => j.status === "failed")) toast.error("GISCloud run finished with failures — see the run log.");
          }
        } catch {
          /* keep polling; a transient runner hiccup shouldn't kill the run */
        }
      }, 1000);
    },
    [attachFile, config.runnerUrl, jobs],
  );

  const startRun = async (testLoginOnly: boolean) => {
    const jobErrors = testLoginOnly ? [] : validateJobs(jobs);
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

    // Mock mode: prefer the runner (tests the server too); fall back to a
    // browser-only mock when the runner isn't running.
    if (config.mockMode && !testLoginOnly) {
      await checkRunner();
      if (!runnerOnline) {
        setRunning(true);
        try {
          await runMockInBrowser(jobs);
        } finally {
          setRunning(false);
        }
        return;
      }
    }

    setRunning(true);
    if (testLoginOnly) setTestingLogin(true);
    appendLog(
      testLoginOnly
        ? "Testing login only — no projects will be opened."
        : `Starting GISCloud run (${config.mockMode ? "mock" : "live"} mode, ${jobs.length} job(s), one at a time).`,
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
          jobs,
          mock: config.mockMode,
          headed: config.headed,
          testLoginOnly,
        }),
      }, 10_000);
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `Runner returned ${res.status}.`);
      }
      const { runId } = (await res.json()) as { runId: string };
      pollRun(runId);
    } catch (e) {
      setRunning(false);
      setTestingLogin(false);
      const msg = e instanceof Error ? e.message : String(e);
      appendLog(`Could not start the run: ${msg}`);
      toast.error(
        "Could not reach the GISCloud runner. Start it with `npm run giscloud` (and `npm run giscloud:install` once for Chromium), then try again.",
      );
    }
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

  return (
    <Section
      title="5. GISCloud automation"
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
                ? `Runner online${runnerPlaywright === false ? " (Playwright not installed — run npm run giscloud:install)" : ""}`
                : "Runner offline — start it with npm run giscloud"}
        </span>
      }
    >
      <p className="mb-3 text-sm text-muted-foreground">
        Pull layers straight from GISCloud instead of exporting them by hand. The runner logs in
        with the details below, opens each project under <b>Maps shared with me</b>, exports the
        layer you named, and attaches the download here so you can process it in the merged feeder
        tool right away. Jobs run <b>one at a time</b> — GISCloud only exports one layer at a time.
        No API key is needed; this drives the real viewer with Playwright.
      </p>

      {!config.mockMode && runnerOnline === false && (
        <p className="mb-3 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
          The GISCloud runner is not running. In a terminal, from the app folder, run{" "}
          <code>npm run giscloud</code> (first time only: <code>npm install</code> then{" "}
          <code>npm run giscloud:install</code>), then press <b>Check runner</b> below.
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
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th className="p-2">Project (exact name)</th>
              <th className="p-2">Layer (exact name)</th>
              <th className="p-2">File type</th>
              <th className="p-2">Output folder</th>
              <th className="p-2" />
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.id} className="border-t align-top">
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
                  <Input
                    value={job.outputFolder}
                    disabled={running}
                    placeholder="(runner downloads folder)"
                    onChange={(e) => patchJobs(jobs.map((j) => (j.id === job.id ? { ...j, outputFolder: e.target.value } : j)))}
                  />
                </td>
                <td className="p-1 text-right">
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
        <Button variant="outline" disabled={running || config.mockMode} onClick={() => void startRun(true)}>
          {testingLogin ? <Loader2 className="animate-spin" /> : "Test login only"}
        </Button>
        <Button variant="outline" size="sm" disabled={running} onClick={() => void checkRunner()}>
          <RefreshCw /> Check runner
        </Button>
      </div>

      {run && (
        <div className="mt-4">
          <h3 className="mb-2 font-display text-sm font-bold uppercase tracking-wide">
            Run {run.id} · {run.mode === "mock" ? "Mock" : "Live"}
            {run.state === "running" ? " — running…" : run.state === "done" ? " — finished" : " — failed"}
          </h3>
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

      {attached.length > 0 && (
        <div className="mt-4">
          <h3 className="mb-2 font-display text-sm font-bold uppercase tracking-wide">
            GISCloud downloads attached to Data Uploads
          </h3>
          <p className="mb-2 text-xs text-muted-foreground">
            These are also logged in Upload history below (Source: GISCloud). Download a file here
            and attach it in the Dashboard&rsquo;s merged feeder tool to start processing — or use
            the file straight from the runner&rsquo;s downloads folder.
          </p>
          <ul className="space-y-1 text-sm">
            {attached.map((f) => (
              <li key={f.filename} className="flex flex-wrap items-center gap-2 border-t py-1">
                <span className="font-bold">{f.filename}</span>
                <span className="text-muted-foreground">
                  {f.project} / {f.layer} · {f.format} · {f.rows ? `${f.rows.toLocaleString()} rows · ` : ""}
                  {(f.size / 1024).toFixed(1)} KB · {new Date(f.createdAt).toLocaleString()}
                </span>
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
          </ul>
        </div>
      )}
    </Section>
  );
}
