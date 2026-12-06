#!/usr/bin/env node
/**
 * GISCloud automation runner — Playwright browser automation for
 * https://viewer.giscloud.com/ (no API key needed).
 *
 * Why a separate process? The web app is a TanStack Start / Nitro app, and
 * Playwright (a real Chromium browser) cannot run in the browser or in the
 * SSR server. So this small Node server runs on the same machine as the app
 * (default http://localhost:8787) and the Data Upload tab talks to it.
 *
 *   npm run giscloud            # start the runner
 *   npm run giscloud:install    # install Chromium for Playwright (once)
 *
 * Endpoints (all JSON unless noted):
 *   GET  /health                              { ok, playwright, downloadsDir }
 *   POST /api/giscloud/run                     { baseUrl, email, password, jobs, mock, headed, testLoginOnly }
 *                                              -> 202 { runId }  (runs async; poll below)
 *   GET  /api/giscloud/runs/:id               run status, per-job status, log, files
 *   GET  /api/giscloud/downloads               list of downloaded files
 *   GET  /api/giscloud/downloads/:filename     the file itself (download)
 *
 * Env: GIS_PORT (default 8787), GIS_OUTPUT_DIR (default server/giscloud/downloads)
 *
 * Security: the password is kept only in memory for the duration of a run,
 * is never written to disk or to the run log, and is never logged. The runner
 * only listens on localhost.
 */
import http from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readCsvTextFromZip } from "./zipRows.mjs";
import { createZip } from "./zipWrite.mjs";
import {
  isDownloadStepVisible,
  isExportDialogOpen,
  isInMap,
  isLayerSelected,
  selectedLayerName,
  waitForDownloadAlreadyStarted,
} from "./pageState.mjs";

/** Runner version, stamped in every run log and in GET /health — so the
 * next log proves which code actually ran. v12: two project tabs in
 * parallel, click-ahead pickup. v15: zip read/write without jszip.
 * Bump this on every runner change. */
const RUNNER_VERSION = "v15";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.GIS_PORT ?? 8787);
const OUTPUT_DIR = path.resolve(process.env.GIS_OUTPUT_DIR ?? path.join(__dirname, "downloads"));
const DEFAULT_BASE_URL = "https://viewer.giscloud.com/";

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = () => `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const stamp = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
};
const slugify = (v) =>
  String(v ?? "")
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "item";
/** Layer "source" name as GISCloud names it: "Issue Log" -> "issue_log". */
const layerSource = (layer) =>
  String(layer ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "layer";
/**
 * Zip name: `<source>-<format>-<YYYYMMDD-HHmm>.zip`, e.g.
 * `issue_log-csv-20261129-1531.zip`. GISCloud returns a ZIP even for CSV
 * (live test: "issue_log-csv.zip, 276 kB"), so the bytes must keep a .zip
 * name — saving them as .csv would lie about the contents.
 */
const buildFilename = (job, runStamp) =>
  `${layerSource(job.layer)}-${String(job.format ?? "CSV").toLowerCase()}-${runStamp}.zip`;
/**
 * Filenames for a whole run, sharing ONE timestamp so all 5 zips from one
 * run sort together. If two jobs would collide (same layer source + format),
 * all colliding files get the project slug as a prefix.
 */
const buildRunFilenames = (jobs, runStamp) => {
  const counts = new Map();
  for (const j of jobs) {
    const k = `${layerSource(j.layer)}-${String(j.format ?? "CSV").toLowerCase()}`;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const out = {};
  for (const j of jobs) {
    const k = `${layerSource(j.layer)}-${String(j.format ?? "CSV").toLowerCase()}`;
    const prefix = (counts.get(k) ?? 0) > 1 ? `${slugify(j.project).toLowerCase()}-` : "";
    out[j.jobId] = `${prefix}${k}-${runStamp}.zip`;
  }
  return out;
};
/** Row count of the CSV inside a finished zip file. Retries once after a
 * short wait (a transient disk/lock hiccup on Windows), and logs the
 * REAL error — v12: the old code swallowed any error with a bare catch
 * ("could not read the CSV inside …"), so a zip the Dashboard read fine
 * still reported "row count unknown" with no clue why. Returns null when
 * the count is genuinely unknown; the caller keeps the old behaviour
 * (rows 0, job still "downloaded"). */
async function countRowsForFile(filePath, job, filename, run) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const text = await readCsvTextFromZip(await fs.readFile(filePath));
      return text == null ? null : countCsvRows(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt === 1) {
        log(run, `[${job.project} / ${job.layer}] row count read failed (${message}) — retrying once…`);
        await sleep(1500);
      } else {
        log(
          run,
          `[${job.project} / ${job.layer}] warning: could not read the CSV inside ${filename} — row count unknown (${message}). The zip itself is fine; the Dashboard reads the rows when you attach it.`,
        );
        return null;
      }
    }
  }
  return null;
}
/** v15: mock zips are written with Node built-ins only (zipWrite.mjs) —
 * the old JSZip import failed on machines whose node_modules never got
 * jszip (added to package.json in v4), which broke the row-count read. */
async function makeMockZip(csvText, innerName) {
  return createZip([{ name: innerName, data: csvText }]);
}
const safeFolder = (folder) =>
  String(folder ?? "")
    .split(/[\\/]+/)
    .filter((s) => s && s !== "." && s !== "..")
    .join(path.sep);
const countCsvRows = (text) => Math.max(0, text.split(/\r?\n/).filter((l) => l.trim() !== "").length - 1);

function mockCsvForJob(job) {
  const isIssueLog = /issue/i.test(job.layer ?? "");
  const headers = isIssueLog
    ? ["ISSUE_ID", "PROJECT", "FEEDER_ID", "DT_ID", "ISSUE_TYPE", "DESCRIPTION", "STATUS", "REPORTED_BY", "DATE_REPORTED"]
    : ["ID", "PROJECT", "FEEDER_ID", "DT_ID", "NAME", "STATUS", "DATE"];
  const rows = isIssueLog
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
  const esc = (v) => (/[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v);
  return [headers, ...rows].map((r) => r.map(esc).join(",")).join("\n") + "\n";
}

/* ------------------------------------------------------------------ */
/* run store + logging (passwords are NEVER put in the log)            */
/* ------------------------------------------------------------------ */

/** @type {Map<string, any>} */
const runs = new Map();

/**
 * The live (browser) run currently in progress, if any. A second live run
 * must not start while one is running: two Playwright browsers would fight
 * over the same GISCloud session, and the second run's jobs fail with
 * "Project not found" — exactly what the 2026-12-03 live run showed (the
 * first run was still exporting the big customer_enumeration file while
 * the later Enumeration Map jobs were already marked failed). Mock runs
 * are exempt — they touch no browser and no GISCloud session.
 */
let activeLiveRunId = null;

function newRun(body) {
  const run = {
    id: uid(),
    state: "running",
    mode: body.mock ? "mock" : "live",
    testLoginOnly: !!body.testLoginOnly,
    // One timestamp for the whole run — all files from one run share it.
    runStamp: stamp(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    jobs: (body.jobs ?? []).map((j) => ({
      jobId: j.id ?? uid(),
      project: j.project,
      layer: j.layer,
      format: j.format ?? "CSV",
      status: "queued",
    })),
    files: [],
    log: [],
    error: null,
  };
  runs.set(run.id, run);
  return run;
}
function log(run, msg) {
  const line = { t: new Date().toISOString(), msg };
  run.log.push(line);
  console.log(`[giscloud ${run.id}] ${msg}`);
}
function setJob(run, job, status, extra = {}) {
  Object.assign(job, { status }, extra);
}

/* ------------------------------------------------------------------ */
/* Playwright selectors — GISCloud viewer                              */
/*                                                                     */
/* The viewer is a single-page app and its markup changes from time    */
/* to time. Every step below tries several selectors in order and      */
/* waits for the element to actually appear (auto-wait) instead of     */
/* sleeping a fixed time. If GISCloud changes the viewer, update the   */
/* lists in SELECTORS below — that is the first place to look. See     */
/* GIS_CLOUD_AUTOMATION.md "Troubleshooting: the viewer changed".      */
/* ------------------------------------------------------------------ */

/* Live-tested against https://viewer.giscloud.com/ on 2026-11-29 (account
 * "GIS Supervisor", both projects found under Maps Shared With Me, export
 * of Issue Log to CSV downloaded as issue_log-csv.zip, 276 kB). First
 * priority in each list is the label/text seen live; the rest are fallbacks
 * in case GISCloud changes the markup. */
const SELECTORS = {
  // Login form labels, live: "Username or email" and "Password", blue "Login" button.
  email: [
    'input[aria-label*="Username or email" i]',
    'input[placeholder*="Username or email" i]',
    'input[type="email"]',
    'input[name="email"]',
    'input[name="username"]',
    'input[autocomplete="username"]',
    '#username',
    'input[placeholder*="mail" i]',
    'input[placeholder*="user" i]',
  ],
  password: [
    'input[aria-label*="Password" i]',
    'input[placeholder*="Password" i]',
    'input[type="password"]',
    'input[name="password"]',
    'input[autocomplete="current-password"]',
  ],
  submit: [
    'button:has-text("Login")',
    'button[type="submit"]',
    'button:has-text("Log in")',
    'button:has-text("Sign in")',
  ],
  // Header link, live: "Maps Shared With Me" (exact case — alongside
  // All Maps / My Maps / Public Maps). Only visible on the home page: while
  // inside a map viewer the header shows only "Home" and "Map", and this
  // link is not in the page at all — see goToSharedMaps().
  sharedWithMe: [/^maps shared with me$/i, /shared with me/i, /shared/i],
  // "Home" tab in the map-viewer header — the way back to the home page
  // from inside a map (route A in goToSharedMaps()).
  home: [/^home$/i],
  // Live: a "Search maps" box above the shared-maps list. It IS present,
  // but the project name can be clicked directly, so the runner prefers
  // that and only uses the box as a fallback (see openProject()).
  search: [
    'input[placeholder*="Search maps" i]',
    'input[placeholder*="Search" i]',
    'input[type="search"]',
    'input[placeholder*="search" i]',
  ],
  // Top toolbar button in an open project, live: "Export Layer".
  exportButton: [/^export layer$/i, /export layer/i, /export/i],
  // Cookie banner, live: an "Accept cookies" button that can cover the
  // download link in the Export dialog. Best-effort only (see dismissCookieBanner).
  cookieAccept: [/^accept cookies$/i, /^accept all$/i, /^accept$/i],
  // Export dialog, live (re-checked 2026-11-29 after the v4 live run
  // failed on the format step): heading "Export", "1. Select output
  // format:" then "2. Download file..." with a link like
  // "distribution_substation-csv.zip, 2 MB". The formats are LINKS with
  // exactly these texts — "ESRI ShapeFile", "GeoJSON", "MapInfo", "KML",
  // "DXF", "CSV", "XLSX" — NOT buttons, radios or dropdown items, and the
  // literal string `format "CSV"` never appears anywhere. See
  // formatLinkText() and clickFormatLink().
  downloadLink: [/-csv\.zip/i, /-csv/i, /download/i],
};

/** Exact link text for a format in the Export dialog (see formatLinkText in src/lib/giscloud.ts). */
const formatLinkText = (format) => {
  switch (String(format ?? "CSV").toUpperCase()) {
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
};
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Group jobs by project, keeping first-appearance order (mirrors groupGisCloudJobsByProject in src/lib/giscloud.ts). */
const groupJobsByProject = (jobs) => {
  const groups = new Map();
  for (const job of jobs) {
    const list = groups.get(job.project) ?? [];
    list.push(job);
    groups.set(job.project, list);
  }
  return [...groups.values()];
};

/** Fill the first selector in the list that exists and is visible. */
async function fillFirst(page, selectors, value, label) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      if ((await loc.count()) > 0 && (await loc.isVisible({ timeout: 2000 }).catch(() => false))) {
        await loc.fill(value);
        return sel;
      }
    } catch {
      /* try the next selector */
    }
  }
  throw new Error(`Could not find the ${label} field on the GISCloud page — the viewer layout may have changed (see GIS_CLOUD_AUTOMATION.md).`);
}

/** Click the first candidate that exists and is visible. Candidates are functions returning a Locator. */
async function clickFirst(page, candidates, label) {
  for (const make of candidates) {
    const loc = make(page).first();
    try {
      if ((await loc.count()) > 0 && (await loc.isVisible({ timeout: 3000 }).catch(() => false))) {
        await loc.click();
        return;
      }
    } catch {
      /* try the next candidate */
    }
  }
  throw new Error(`Could not find "${label}" on the GISCloud page — the viewer layout may have changed (see GIS_CLOUD_AUTOMATION.md).`);
}

const textClick = (pattern) => (page) => page.getByText(pattern);
const roleButton = (pattern) => (page) => page.getByRole("button", { name: pattern });
const roleLink = (pattern) => (page) => page.getByRole("link", { name: pattern });

/** Fill a textbox by its visible label first ("Username or email" /
 * "Password" live), falling back to the CSS selectors in `selectors`. */
async function fillByLabelOrSelector(page, labelPattern, selectors, value, label) {
  const byLabel = page.getByLabel(labelPattern, { exact: false }).first();
  try {
    if ((await byLabel.count()) > 0 && (await byLabel.isVisible({ timeout: 2000 }).catch(() => false))) {
      await byLabel.fill(value);
      return "label";
    }
  } catch {
    /* fall through to the CSS selectors */
  }
  return fillFirst(page, selectors, value, label);
}

/**
 * Accept/dismiss the cookie banner if one is showing. Best-effort only:
 * returns true when a banner button was clicked, false when there was no
 * banner — never throws. Live: the banner covered the Export dialog's
 * download link, so the first download click was blocked until "Accept
 * cookies" was clicked.
 */
async function dismissCookieBanner(page) {
  for (const pattern of SELECTORS.cookieAccept) {
    try {
      const btn = page.getByRole("button", { name: pattern }).first();
      if ((await btn.count()) > 0 && (await btn.isVisible({ timeout: 1500 }).catch(() => false))) {
        await btn.click();
        await page.waitForTimeout(500);
        return true;
      }
    } catch {
      /* try the next pattern */
    }
  }
  try {
    const btn = page.getByText(/^accept cookies$/i).first();
    if ((await btn.count()) > 0 && (await btn.isVisible({ timeout: 1000 }).catch(() => false))) {
      await btn.click();
      await page.waitForTimeout(500);
      return true;
    }
  } catch {
    /* no banner — fine */
  }
  return false;
}

/**
 * Close the Export dialog, best-effort only — never throws, never fails a
 * job. Live (2026-11-29): the dialog's "Close" button (bottom-right) and
 * "X" (top-right) do NOT appear as a named button/link in the accessibility
 * tree, so getByRole/getByText('Close') is unreliable. Try Escape first,
 * then a CSS/text locator for Close, and leave it at that — the caller
 * navigates home anyway, which also closes the dialog.
 */
async function closeExportDialog(page) {
  try {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    if ((await page.getByText("1. Select output format:", { exact: true }).count()) === 0) return true;
  } catch {
    /* fall through to the click attempts */
  }
  for (const make of [
    (p) => p.locator('button:has-text("Close")').first(),
    (p) => p.locator('a:has-text("Close")').first(),
    (p) => p.getByText("Close", { exact: true }).first(),
    (p) => p.locator('[aria-label="Close"], [title="Close"]').first(),
  ]) {
    try {
      const loc = make(page).first();
      if ((await loc.count()) > 0 && (await loc.isVisible({ timeout: 1000 }).catch(() => false))) {
        await loc.click();
        await page.waitForTimeout(400);
        return true;
      }
    } catch {
      /* try the next locator */
    }
  }
  return false;
}

/** True when the "Maps Shared With Me" link is visible right now (home page only). */
async function isSharedMapsVisible(page) {
  try {
    const loc = page.getByRole("link", { name: /^Maps Shared With Me$/i }).first();
    return (await loc.count()) > 0 && (await loc.isVisible({ timeout: 2000 }).catch(() => false));
  } catch {
    return false;
  }
}

/**
 * Get back to the "Maps Shared With Me" list — the step the v4 live run
 * got wrong. While inside a map viewer "Maps Shared With Me" is NOT in the
 * page at all (header shows only "Home" and "Map"), so searching for it
 * there always fails instantly, and that failure cascaded to every later
 * job. Sequence (live-verified 2026-11-29):
 *   Route A: click "Home" in the viewer header -> the GIS Cloud App
 *     Homepage overlay opens, "Maps Shared With Me" is visible again
 *     (shared selection is preserved), click it.
 *   Route B (fallback): navigate to https://viewer.giscloud.com/ — still
 *     signed in, but it defaults to "All Maps", so click
 *     "Maps Shared With Me" again after the reload.
 * Throws only if both routes fail to show the shared list.
 */
async function goToSharedMaps(page, baseUrl, run, logLine) {
  const logIt = logLine ?? ((m) => log(run, m));
  // Already on the home page? Click it directly, no Home / reload needed.
  if (await isSharedMapsVisible(page)) {
    await clickFirst(page, [roleLink(/^Maps Shared With Me$/i)], "Maps Shared With Me");
    await page.waitForTimeout(800);
    return;
  }
  // Route A: Home in the viewer header.
  try {
    const home = page.getByRole("link", { name: /^Home$/i }).first();
    const homeBtn = (await home.count()) > 0 ? home : page.getByText("Home", { exact: true }).first();
    if ((await homeBtn.count()) > 0 && (await homeBtn.isVisible({ timeout: 5000 }).catch(() => false))) {
      await homeBtn.click();
      await page.waitForTimeout(1000);
      if (await isSharedMapsVisible(page)) {
        await clickFirst(page, [roleLink(/^Maps Shared With Me$/i)], "Maps Shared With Me");
        await page.waitForTimeout(800);
        return;
      }
      logIt("Home did not show the shared-maps list — reloading the viewer home page instead.");
    }
  } catch {
    /* fall through to route B */
  }
  // Route B: reload the home page, then click "Maps Shared With Me".
  await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(1000);
  if (!(await isSharedMapsVisible(page))) {
    throw new Error(
      'Could not find "Maps Shared With Me" on the GISCloud page — the viewer layout may have changed (see GIS_CLOUD_AUTOMATION.md).',
    );
  }
  await clickFirst(page, [roleLink(/^Maps Shared With Me$/i)], "Maps Shared With Me");
  await page.waitForTimeout(800);
}

/**
 * Open a project from the shared-maps list. Assumes goToSharedMaps() has
 * just run (or the page is already on that list). Prefers clicking the
 * project name directly — the "Search maps" box is present, but waiting
 * 30s for it (as v4 did) wasted time when the name is right there; the
 * box is only a fallback, checked for at most 2s. Waits for
 * "Loading map! Please wait..." to disappear before returning, because
 * the top toolbar (including Export Layer) is disabled until the map loads.
 *
 * v11 — the list takes a few seconds to render after "Maps Shared With
 * Me" is clicked, and searching for the project too early reported
 * "Project not found" for a project that was right there (2026-12-03
 * live run). So: try, wait 5s, retry once, and only then fail — and say
 * WHICH it was: a list that never finished loading ("Loading" still
 * showing) is a different problem from a project name that genuinely is
 * not in the shared list, and the next log has to tell them apart.
 */
async function openProject(page, project) {
  const projectRe = new RegExp(`^${escapeRegExp(project)}$`);
  for (let attempt = 1; attempt <= 2; attempt++) {
    for (const make of [roleLink(projectRe), textClick(projectRe)]) {
      try {
        const loc = make(page).first();
        if ((await loc.count()) > 0 && (await loc.isVisible({ timeout: 5000 }).catch(() => false))) {
          await loc.click();
          await page
            .getByText(/Loading map/i)
            .waitFor({ state: "detached", timeout: 30_000 })
            .catch(() => {});
          await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
          return;
        }
      } catch {
        /* try the next locator, then the search-box fallback / retry */
      }
    }
    if (attempt === 1) {
      // Search-box fallback, then a short wait so the list can finish
      // rendering before the retry.
      for (const sel of SELECTORS.search) {
        const loc = page.locator(sel).first();
        if ((await loc.count()) > 0 && (await loc.isVisible({ timeout: 2000 }).catch(() => false))) {
          await loc.fill(project);
          await page.keyboard.press("Enter");
          await page.waitForTimeout(1000);
          break;
        }
      }
      await page.waitForTimeout(5000);
    }
  }
  // Two attempts and still nothing — distinguish the two causes.
  const stillLoading = await page
    .getByText(/loading/i)
    .first()
    .isVisible({ timeout: 1000 })
    .catch(() => false);
  if (stillLoading) {
    throw new Error(
      `The shared-maps list did not finish loading for project "${project}" — it was still showing "Loading" after waiting. Try the run again.`,
    );
  }
  throw new Error(
    `Project not found: "${project}" is not in your Maps Shared With Me list. Check the exact name under Maps Shared With Me.`,
  );
}

/**
 * Click the format in the Export dialog. ROOT CAUSE 1 of the v4 live run:
 * the formats are LINKS with exact text ("CSV", "ESRI ShapeFile", ...),
 * not buttons/radios, and the literal string `format "CSV"` never appears
 * — so the old `format "CSV"` search always failed. First priority is
 * getByRole('link', { name: 'CSV', exact: true }) scoped to the dialog
 * (via the "1. Select output format:" heading), then the same link
 * unscoped, then a plain `a` locator with the exact text.
 */
async function clickFormatLink(page, format) {
  const linkText = formatLinkText(format);
  const linkRe = new RegExp(`^${escapeRegExp(linkText)}$`);
  // Wait for step 1 of the dialog — the format links are clickable as
  // soon as the dialog opens, but without this a stale page can be
  // mistaken for a missing format.
  await page
    .getByText("1. Select output format:", { exact: true })
    .waitFor({ timeout: 15_000 })
    .catch(() => {});
  // Scope to the dialog when we can find its step-1 heading: the format
  // links sit in the same block as that heading.
  const candidates = [
    () => page.getByRole("link", { name: linkRe, exact: true }),
    () => page.getByRole("link", { name: linkText, exact: true }),
    () => page.locator(`a:text-is("${linkText}")`),
    () => page.locator("a", { hasText: linkRe }),
    () => page.getByText(linkRe),
  ];
  // Scope to the dialog when we can find its step-1 heading: the format
  // links sit in the same block as that heading. Guarded — a selector
  // that the viewer does not support must never fail the export itself.
  try {
    const dialogScope = page.locator("div:has(> h3:text-is(\"1. Select output format:\"))").first();
    if ((await dialogScope.count()) > 0) {
      candidates.unshift(() => dialogScope.getByRole("link", { name: linkRe, exact: true }));
    }
  } catch {
    /* unscoped candidates below are enough */
  }
  await clickFirst(page, candidates, `format "${format}"`).catch((e) => {
    throw new Error(
      `Could not find the "${linkText}" format link in the Export dialog — the viewer layout may have changed (see GIS_CLOUD_AUTOMATION.md). (${e.message})`,
    );
  });
}

/** Start listening for a download, run fn, and return the Download or null if none started. */
async function downloadDuring(page, fn, timeoutMs = 120_000) {
  const waiting = page.waitForEvent("download", { timeout: timeoutMs }).catch(() => null);
  await fn();
  return waiting;
}

/* ------------------------------------------------------------------ */
/* mock run (no browser, no credentials)                               */
/* ------------------------------------------------------------------ */

/**
 * Mock one job: generate its sample zip. `tab` is the mock tab label
 * ("tab 1" / "tab 2") so the log shows the two projects interleaving.
 * `body.mockFailLayer` is a mock-only test hook: a job whose layer
 * matches it fails on purpose, so a test can prove the other tab's jobs
 * still complete.
 */
async function mockOneJob(run, job, body, filenames, tab) {
  const src = body.jobs.find((j) => (j.id ?? job.jobId) === job.jobId) ?? {};
  setJob(run, job, "logging-in");
  log(run, `[${tab} · ${job.project} / ${job.layer}] mock: skipping login`);
  await sleep(250);
  if (body.mockFailLayer && job.layer === body.mockFailLayer) {
    setJob(run, job, "failed", { error: `Mock failure for layer "${job.layer}" (mockFailLayer test hook).` });
    log(run, `[${tab} · ${job.project} / ${job.layer}] mock: failing on purpose (mockFailLayer)`);
    return;
  }
  setJob(run, job, "opening-project");
  await sleep(250);
  setJob(run, job, "finding-layer");
  await sleep(250);
  setJob(run, job, "exporting");
  const filename = filenames[job.jobId];
  const dir = path.join(OUTPUT_DIR, safeFolder(src.outputFolder ?? ""));
  await fs.mkdir(dir, { recursive: true });
  const text = mockCsvForJob(job);
  // A real .zip holding the CSV, like GISCloud returns — never CSV text
  // in a file named .zip.
  const zipBuffer = await makeMockZip(text, `${layerSource(job.layer)}.csv`);
  const filePath = path.join(dir, filename);
  await fs.writeFile(filePath, zipBuffer);
  const rows = countCsvRows(text);
  const stat = await fs.stat(filePath);
  run.files.push({ filename, size: stat.size, rows });
  setJob(run, job, "downloaded", { filename, rows });
  log(run, `[${tab} · ${job.project} / ${job.layer}] mock file saved: ${filename} (${rows} rows)`);
  await sleep(150);
}

async function runMock(run, body) {
  log(run, `GISCloud runner ${RUNNER_VERSION} — Mock / dry-run mode, no browser, no GISCloud login. Generating sample zips.`);
  const filenames = buildRunFilenames(run.jobs, run.runStamp);
  // Same shape as the live run (v12): the project groups run in two
  // "tabs" side by side, two at a time — so the mock log proves the
  // concurrency instead of hiding it behind one sequential loop.
  const groups = groupJobsByProject(run.jobs);
  for (let i = 0; i < groups.length; i += 2) {
    const batch = groups.slice(i, i + 2);
    if (batch.length > 1) {
      log(run, `Mock: two tabs — ${batch.map((g) => g[0].project).join(" + ")} exporting side by side…`);
    }
    await Promise.all(
      batch.map(async (group, k) => {
        // Stagger the tabs a little so their logs interleave visibly.
        await sleep(k * 120);
        for (const job of group) await mockOneJob(run, job, body, filenames, `tab ${k + 1}`);
      }),
    );
  }
  run.state = "done";
  run.finishedAt = new Date().toISOString();
  log(run, `Mock run finished: ${run.files.length} file(s).`);
}

/* ------------------------------------------------------------------ */
/* live run (Playwright)                                               */
/* ------------------------------------------------------------------ */

/** Wait for the post-login app shell, or a login error — whichever appears first. */
async function waitForLoginOutcome(page) {
  return Promise.race([
    page
      .waitForSelector("text=/Shared with me|My maps|What can I do for you/i", { timeout: 30_000 })
      .then(() => "ok"),
    page
      .waitForSelector("text=/invalid credentials|incorrect password|login failed|wrong email or password/i", { timeout: 30_000 })
      .then(() => "bad-login"),
  ]).catch(() => "timeout");
}

/** Fill the login form and submit on a page that is already on the viewer home page. */
async function signInOnPage(page, body) {
  // Live labels: "Username or email" textbox, "Password" textbox, blue "Login" button.
  await fillByLabelOrSelector(page, /username or email/i, SELECTORS.email, body.email, "email / username");
  await fillByLabelOrSelector(page, /^password$/i, SELECTORS.password, body.password, "password");
  await clickFirst(
    page,
    [roleButton(/^login$/i), ...SELECTORS.submit.map((s) => (p) => p.locator(s))],
    "Login",
  );
  // Wait for the app shell OR a login error — whichever appears first.
  // Live post-login heading: "What can I do for you, GIS?"
  const outcome = await waitForLoginOutcome(page);
  if (outcome === "bad-login") throw new Error("Login failed: GISCloud rejected the email/password. Check the login details and try again.");
  if (outcome === "timeout")
    throw new Error("Login timed out: after signing in, the GISCloud maps page did not appear within 30 seconds.");
}

/** Open the viewer home page and sign in on it. */
async function loginOnPage(page, body, baseUrl) {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await signInOnPage(page, body);
}

/**
 * A second tab in the same browser context shares the login — but check
 * rather than assume: if the login form shows on this tab, sign in here
 * too (same credentials, same session).
 */
async function ensureLoggedIn(page, body, baseUrl, run) {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  const shell = await page
    .waitForSelector("text=/Shared with me|My maps|What can I do for you/i", { timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  if (shell) return;
  log(run, "Second tab was not signed in yet — signing in there too.");
  await signInOnPage(page, body);
}

/**
 * Export ONE layer in an already-open project tab — every step is
 * STATE-AWARE (v12): the browser is visible (headless=false) and he can
 * click in it, so before each action the runner checks whether that step
 * is already done and picks up from his click instead of redoing it:
 *   (a) layer already selected in the Layer List -> do not click it;
 *   (b) Export dialog already open -> do not click the toolbar button;
 *   (c) "2. Download file..." already showing -> do not click the CSV link;
 *   (d) a download already started -> do not click the download link.
 * After picking up, the runner VERIFIES the state matches this job (the
 * right layer is selected) and corrects it when it does not. A click is
 * never trusted blindly. If the page is no longer in a map at all (he
 * closed it / navigated away), the project is re-opened in this tab and
 * the layer is retried once, instead of failing the job.
 */
async function exportOneLayer(page, job, ctx, opts = {}) {
  const { run, body, baseUrl, filenames, pendingSaves } = ctx;
  const src = body.jobs.find((j) => (j.id ?? job.jobId) === job.jobId) ?? {};
  try {
    setJob(run, job, "finding-layer");
    log(run, `[${job.project} / ${job.layer}] finding layer…`);
    // Live: layers are listed in the left-sidebar "Layer List" panel.
    // The layer is a treeitem with a link of the same text; clicking
    // it selects it (highlighted blue). Wait for the panel if it is
    // there (best-effort — do not fail without it).
    await page.waitForSelector("text=/Layer List/i", { timeout: 10_000 }).catch(() => {});
    const layerRe = new RegExp(`^${escapeRegExp(job.layer)}$`);
    const layerCandidates = [
      (p) => p.getByRole("treeitem", { name: layerRe }),
      roleLink(layerRe),
      textClick(layerRe),
    ];
    if (await isLayerSelected(page, job.layer)) {
      log(run, `[${job.project} / ${job.layer}] layer already selected — continuing from your click.`);
    } else {
      await clickFirst(page, layerCandidates, `layer "${job.layer}"`).catch((e) => {
        throw new Error(`Layer not found: "${job.layer}" in project "${job.project}". Check the exact layer name. (${e.message})`);
      });
    }
    // Verify the selection is THIS job's layer — he may have clicked a
    // different one. Correct it instead of exporting the wrong layer.
    const selected = await selectedLayerName(page);
    if (selected && selected !== job.layer) {
      log(run, `[${job.project} / ${job.layer}] the selected layer is "${selected}" — clicking the right layer instead.`);
      await clickFirst(page, layerCandidates, `layer "${job.layer}"`).catch((e) => {
        throw new Error(`Layer not found: "${job.layer}" in project "${job.project}". Check the exact layer name. (${e.message})`);
      });
    }

    setJob(run, job, "exporting");
    log(run, `[${job.project} / ${job.layer}] exporting as ${job.format}…`);
    // Live: top toolbar "Export Layer" opens the Export dialog
    // ("Layer(s) chosen for export: <layer>", "1. Select output format:").
    // The toolbar is disabled until the map finishes loading, which
    // openProject() already waited for.
    if (await isExportDialogOpen(page)) {
      log(run, `[${job.project} / ${job.layer}] Export dialog already open — continuing from your click.`);
    } else {
      await clickFirst(
        page,
        [roleButton(/^export layer$/i), ...SELECTORS.exportButton.map((re) => roleButton(re)).concat(SELECTORS.exportButton.map((re) => textClick(re)))],
        "Export Layer",
      );
      await page.waitForSelector("text=/^Export$/", { timeout: 15_000 }).catch(() => {});
    }

    // Click the format LINK (see clickFormatLink — the v4 code
    // searched for `format "CSV"`, which never appears). A fast
    // download can also start right here, so listen briefly first —
    // unless step 2 is already showing, which means he already
    // clicked the format link.
    let download = null;
    if (await isDownloadStepVisible(page)) {
      log(run, `[${job.project} / ${job.layer}] download step already showing — continuing from your click.`);
    } else {
      download = await downloadDuring(page, () => clickFormatLink(page, job.format), 5_000);
    }
    if (!download) {
      // Maybe he already clicked the download link — listen briefly
      // before clicking it ourselves, so a second click does not
      // start a duplicate download.
      download = await waitForDownloadAlreadyStarted(page, 3000);
      if (download) log(run, `[${job.project} / ${job.layer}] download already started — continuing from your click.`);
    }
    if (!download) {
      // Step 2 is NOT instant: a green "Exporting layer..." toast
      // shows first, and "2. Download file..." only appears after
      // GISCloud has generated the file (a few seconds). Wait up to
      // 60s for it, then clear the cookie banner — live, it covered
      // the download link and blocked the first click.
      await page
        .getByText("2. Download file...", { exact: true })
        .waitFor({ timeout: 60_000 })
        .catch(() => {});
      await page.waitForSelector("text=/Download file/i", { timeout: 10_000 }).catch(() => {});
      if (await dismissCookieBanner(page)) log(run, `[${job.project} / ${job.layer}] cookie banner accepted before download.`);
      const zipRe = new RegExp(`-${escapeRegExp(String(job.format).toLowerCase())}\\.zip`, "i");
      download = await downloadDuring(
        page,
        () =>
          clickFirst(
            page,
            [
              roleLink(zipRe),
              textClick(zipRe),
              roleLink(/-\w+\.zip/i),
              textClick(/-\w+\.zip/i),
              roleButton(/download/i),
              roleLink(/download/i),
              textClick(/download/i),
            ],
            "Download link",
          ),
        120_000,
      );
      if (!download) {
        // One retry after dismissing the banner again (it can reappear).
        if (await dismissCookieBanner(page)) {
          log(run, `[${job.project} / ${job.layer}] cookie banner accepted — retrying download click.`);
          download = await downloadDuring(
            page,
            () => clickFirst(page, [roleLink(zipRe), textClick(zipRe)], "Download link"),
            60_000,
          );
        }
      }
    }
    if (!download) throw new Error(`Export timed out: no download started within 2 minutes for layer "${job.layer}". The export may still be generating in GISCloud — try again.`);

    // The download has STARTED — save it in the background and move
    // on to the next layer in this SAME project right away, instead
    // of waiting for a big file (customer_enumeration, 159,637 rows)
    // to finish landing. The old code awaited saveAs here, so the
    // run sat on "Exporting" for minutes and the later jobs looked
    // stuck (2026-12-03 live run). The job reads "downloading"
    // until its save finishes, then flips to "downloaded" with the
    // row count. The project is never re-opened mid-group: the
    // dialog is closed and the next layer is clicked in this map.
    const filename = filenames[job.jobId];
    const dir = path.join(OUTPUT_DIR, safeFolder(src.outputFolder ?? ""));
    await fs.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, filename);
    setJob(run, job, "downloading", { filename });
    log(run, `[${job.project} / ${job.layer}] download started: ${filename} — saving in the background, moving on to the next layer…`);
    pendingSaves.push(
      (async () => {
        await download.saveAs(filePath);
        const stat = await fs.stat(filePath);
        // Row count comes from the CSV inside the zip, not from the zip bytes.
        // v12: countRowsForFile logs the REAL error and retries once —
        // the old bare catch reported "row count unknown" for zips the
        // Dashboard read fine (2026-12-03 18:51 log).
        let rows = null;
        if (job.format === "CSV") rows = await countRowsForFile(filePath, job, filename, run);
        run.files.push({ filename, size: stat.size, rows: rows ?? 0 });
        setJob(run, job, "downloaded", { filename, rows: rows ?? undefined });
        log(run, `[${job.project} / ${job.layer}] downloaded: ${filename} (${stat.size} bytes)`);
      })().catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        setJob(run, job, "failed", { filename, error: `Download failed while saving ${filename}: ${message}` });
        log(run, `[${job.project} / ${job.layer}] FAILED while saving ${filename}: ${message}`);
      }),
    );
    // Close the Export dialog before the next layer in this project,
    // best-effort only — a stuck dialog must not block the next job.
    await closeExportDialog(page);
  } catch (err) {
    // Recovery: if the page is no longer in a map at all, he probably
    // closed the map or clicked somewhere unexpected — re-open this
    // project in this tab and retry the layer once, instead of
    // failing it. (A genuine "Layer not found" still fails: the page
    // IS in a map then, so isInMap is true and this branch is skipped.)
    if (!opts.recovered && !(await isInMap(page))) {
      log(run, `[${job.project} / ${job.layer}] the map view was left — re-opening "${job.project}" and retrying this layer.`);
      try {
        await goToSharedMaps(page, baseUrl, run);
        await openProject(page, job.project);
        return exportOneLayer(page, job, ctx, { recovered: true });
      } catch {
        /* fall through and fail the job below */
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    setJob(run, job, "failed", { error: message });
    log(run, `[${job.project} / ${job.layer}] FAILED: ${message}`);
    // Failure isolation: close the Export dialog (best-effort) so
    // the next layer in this same project starts from a clean map
    // view instead of inheriting a stuck dialog.
    await closeExportDialog(page);
    // Continue with the next job instead of aborting the whole run.
  }
}

/**
 * Export one project's group of jobs in one tab. Returns { opened } —
 * false when the project could not be opened at all (the caller may
 * retry the group sequentially in the surviving tab). A job failure
 * never aborts the group: the next layer in the same project is still
 * tried, in the same map view.
 */
async function exportProjectGroup(page, group, ctx) {
  const { run, baseUrl } = ctx;
  const project = group[0].project;
  // Open this project once for the whole group.
  try {
    setJob(run, group[0], "opening-project");
    log(run, `[${project}] opening project…`);
    await goToSharedMaps(page, baseUrl, run);
    await openProject(page, project);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    for (const job of group) {
      setJob(run, job, "failed", { error: message });
      log(run, `[${job.project} / ${job.layer}] FAILED: ${message}`);
    }
    // Failure isolation: get back to the home page before the next
    // project, so one bad project does not make the next group's jobs
    // fail instantly on "Maps Shared With Me".
    try {
      await goToSharedMaps(page, baseUrl, run);
    } catch {
      await closeExportDialog(page);
      await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
    }
    return { opened: false };
  }

  for (const job of group) await exportOneLayer(page, job, ctx);
  return { opened: true };
}

async function runLive(run, body) {
  let playwright;
  try {
    playwright = await import("playwright");
  } catch {
    run.state = "error";
    run.error = "Playwright is not installed. Run: npm install && npm run giscloud:install";
    log(run, run.error);
    run.finishedAt = new Date().toISOString();
    return;
  }

  const baseUrl = (body.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "") + "/";
  let browser;
  /**
   * Downloads saving in the background (v11): once a layer's download has
   * STARTED, its save runs here while the runner moves on to the next
   * layer in the same project — the run must not close the browser until
   * every one of these has settled, or a file is lost mid-save.
   */
  const pendingSaves = [];
  try {
    log(run, `Launching Chromium (headless=${!body.headed})…`);
    browser = await playwright.chromium.launch({ headless: !body.headed });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();

    // --- login (once, reused for every job) ---
    const firstJob = run.jobs[0];
    if (firstJob) setJob(run, firstJob, "logging-in");
    log(run, `Opening ${baseUrl}`);
    await loginOnPage(page, body, baseUrl);
    log(run, "Logged in to GISCloud.");

    if (body.testLoginOnly) {
      run.state = "done";
      run.finishedAt = new Date().toISOString();
      log(run, "Test login only — login succeeded, no projects opened.");
      return;
    }

    // --- two tabs, one per project (v12): the step that kept failing
    // was "finish project 1, go home, open project 2" — the 2026-12-03
    // 18:51 run failed all three Enumeration Map jobs 4 seconds after
    // "opening project…". There is no such step any more: each project
    // gets its own tab in the same browser and context (one login
    // shared), both tabs export side by side, max 2 tabs at a time.
    // His 5 jobs are 2 in Feeder Asset Registration + 3 in Customer
    // Enumeration Map, so they run as 2 tabs. One timestamp for the
    // whole run, shared by every file name. Inside each tab the v11
    // behaviour holds: once a layer's download has STARTED, its save
    // runs in the background while the next layer in the same project
    // is exported — a big file never blocks the rest of the group, and
    // the project is never re-opened mid-group.
    const filenames = buildRunFilenames(run.jobs, run.runStamp);
    const groups = groupJobsByProject(run.jobs);
    const ctx = { run, body, baseUrl, filenames, pendingSaves };
    for (let i = 0; i < groups.length; i += 2) {
      const batch = groups.slice(i, i + 2);
      const batchPages = [];
      for (let k = 0; k < batch.length; k++) {
        if (k === 0 && i === 0) {
          batchPages.push(page); // first group reuses the login tab
        } else {
          const tab = await context.newPage();
          await ensureLoggedIn(tab, body, baseUrl, run);
          batchPages.push(tab);
        }
      }
      if (batch.length > 1) {
        log(run, `Two tabs open — ${batch.map((g) => g[0].project).join("  +  ")} exporting side by side…`);
      }
      const results = await Promise.allSettled(batch.map((group, k) => exportProjectGroup(batchPages[k], group, ctx)));
      // Fallback: a group whose project never opened in its own tab
      // gets ONE sequential retry in the surviving tab (go home, open
      // the project there) instead of failing outright — and the log
      // says which path was taken.
      for (let k = 0; k < batch.length; k++) {
        const settled = results[k];
        const outcome = settled.status === "fulfilled" ? settled.value : { opened: false };
        if (outcome.opened || batch.length < 2) continue;
        const survivor = batchPages[1 - k];
        if (!survivor) continue;
        log(run, `[${batch[k][0].project}] did not open in its own tab — retrying sequentially in the other tab…`);
        await exportProjectGroup(survivor, batch[k], ctx);
      }
      // Close the extra tabs; the login tab stays for the next batch.
      for (const tab of batchPages) {
        if (tab !== page) await tab.close().catch(() => {});
      }
    }
    // Every background save must have settled before the run reports
    // "done": a job still "downloading" here means its save never
    // finished, so it is failed, not downloaded — no file is lost and no
    // run claims success while a save is still pending.
    await Promise.allSettled(pendingSaves);
    for (const job of run.jobs) {
      if (job.status === "downloading") {
        setJob(run, job, "failed", { error: `Download did not finish before the run ended (${job.filename ?? "no file"}). Try the retry.` });
        log(run, `[${job.project} / ${job.layer}] FAILED: download did not finish before the run ended.`);
      }
    }
    run.state = run.jobs.some((j) => j.status === "downloaded") || run.jobs.length === 0 ? "done" : "error";
    if (run.state === "error") run.error = "All jobs failed — see the per-job errors and the run log.";
    run.finishedAt = new Date().toISOString();
    log(run, `Run finished: ${run.jobs.filter((j) => j.status === "downloaded").length}/${run.jobs.length} job(s) downloaded.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A failure mid-run must not leave jobs stuck on "downloading": let
    // the background saves finish, then fail any that never landed.
    await Promise.allSettled(pendingSaves);
    for (const job of run.jobs) {
      if (job.status === "downloading") {
        setJob(run, job, "failed", { error: `Download did not finish — the run failed (${job.filename ?? "no file"}).` });
      }
    }
    run.state = "error";
    run.error = message;
    run.finishedAt = new Date().toISOString();
    log(run, `Run failed: ${message}`);
  } finally {
    // Never close the browser while a background save is still landing —
    // closing it would kill the download mid-save.
    await Promise.allSettled(pendingSaves);
    await browser?.close().catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                         */
/* ------------------------------------------------------------------ */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}
function cors(res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
}
async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  return JSON.parse(text);
}

let playwrightAvailable = null;
async function checkPlaywright() {
  if (playwrightAvailable === null) {
    try {
      await import("playwright");
      playwrightAvailable = true;
    } catch {
      playwrightAvailable = false;
    }
  }
  return playwrightAvailable;
}

const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") return res.writeHead(204).end();
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, service: "giscloud-runner", version: RUNNER_VERSION, playwright: await checkPlaywright(), downloadsDir: OUTPUT_DIR });
    }
    if (req.method === "GET" && url.pathname === "/api/giscloud/downloads") {
      const files = [];
      const walk = async (dir, rel = "") => {
        let entries = [];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.isDirectory()) await walk(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name);
          else if (e.isFile()) {
            const stat = await fs.stat(path.join(dir, e.name));
            files.push({ filename: rel ? `${rel}/${e.name}` : e.name, size: stat.size, createdAt: stat.mtime.toISOString() });
          }
        }
      };
      await walk(OUTPUT_DIR);
      return sendJson(res, 200, { files: files.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
    }
    const dlMatch = url.pathname.match(/^\/api\/giscloud\/downloads\/(.+)$/);
    if (req.method === "GET" && dlMatch) {
      const name = decodeURIComponent(dlMatch[1]).replace(/^[/\\]+/, "");
      if (name.includes("..")) return sendJson(res, 400, { error: "Invalid filename." });
      const filePath = path.join(OUTPUT_DIR, name);
      if (!filePath.startsWith(OUTPUT_DIR)) return sendJson(res, 400, { error: "Invalid filename." });
      try {
        const data = await fs.readFile(filePath);
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${path.basename(filePath)}"`,
          "content-length": data.length,
        });
        return res.end(data);
      } catch {
        return sendJson(res, 404, { error: `File not found: ${name}` });
      }
    }
    const runMatch = url.pathname.match(/^\/api\/giscloud\/runs\/([A-Za-z0-9-]+)$/);
    if (req.method === "GET" && runMatch) {
      const run = runs.get(runMatch[1]);
      if (!run) return sendJson(res, 404, { error: "Run not found." });
      return sendJson(res, 200, run);
    }
    if (req.method === "POST" && (url.pathname === "/api/giscloud/run" || url.pathname === "/api/giscloud/test-login")) {
      const body = await readJson(req);
      const isTestLogin = url.pathname === "/api/giscloud/test-login" || body.testLoginOnly === true;
      const jobs = isTestLogin ? [] : Array.isArray(body.jobs) ? body.jobs : [];
      if (!body.mock && (!body.email || !body.password)) return sendJson(res, 400, { error: "GISCloud email and password are required (unless Mock mode is on)." });
      if (!isTestLogin && !jobs.length) return sendJson(res, 400, { error: "Add at least one job." });
      for (const j of jobs) {
        if (!j.project?.trim() || !j.layer?.trim()) return sendJson(res, 400, { error: "Every job needs a project name and a layer name." });
      }
      // v11 — never start a second live (browser) run while one is in
      // progress. The UI disables its buttons while a run is running, but
      // a page refresh loses that state, and a second browser then fights
      // the first over the same GISCloud session (the 2026-12-03 run: the
      // first run was still exporting customer_enumeration while the later
      // Enumeration Map jobs were already failed with "Project not
      // found"). The 409 names the in-progress run so the UI can keep
      // polling that one instead of starting another. Mock runs are exempt.
      if (!body.mock) {
        const active = activeLiveRunId ? runs.get(activeLiveRunId) : null;
        if (active && active.state === "running") {
          return sendJson(res, 409, {
            error: `A GISCloud run is already in progress (${active.id}, started ${active.startedAt}) — wait for it to finish before starting another.`,
            runId: active.id,
            inProgressRunId: active.id,
          });
        }
      }
      const run = newRun({ ...body, jobs, testLoginOnly: isTestLogin });
      log(run, `GISCloud runner ${RUNNER_VERSION} — Run started (${run.mode}${isTestLogin ? ", test login only" : ""}, ${jobs.length} job(s)).`);
      // Run in the background; the UI polls GET /runs/:id.
      const task = body.mock ? runMock(run, { ...body, jobs }) : runLive(run, { ...body, jobs });
      if (!body.mock) {
        activeLiveRunId = run.id;
        task.finally(() => {
          if (activeLiveRunId === run.id) activeLiveRunId = null;
        });
      }
      task.catch((err) => {
        run.state = "error";
        run.error = err instanceof Error ? err.message : String(err);
        run.finishedAt = new Date().toISOString();
        log(run, `Run crashed: ${run.error}`);
      });
      return sendJson(res, 202, { runId: run.id });
    }
    return sendJson(res, 404, { error: "Not found. See GIS_CLOUD_AUTOMATION.md for the runner API." });
  } catch (err) {
    console.error(err);
    return sendJson(res, 500, { error: err instanceof Error ? err.message : "Runner error." });
  }
});

await fs.mkdir(OUTPUT_DIR, { recursive: true });
server.listen(PORT, "127.0.0.1", () => {
  console.log(`GISCloud runner ${RUNNER_VERSION} listening on http://localhost:${PORT}`);
  console.log(`Downloads folder: ${OUTPUT_DIR}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
});
