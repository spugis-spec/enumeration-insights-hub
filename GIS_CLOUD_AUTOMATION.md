# GISCloud automation

Pull layers straight from GISCloud into the Dashboard's Data Upload — no API key needed.

The GISCloud admin will not issue an API key, so this drives the real viewer
(`https://viewer.giscloud.com/`) with **Playwright** (a real Chromium browser)
instead of the REST API. It logs in with the details you type in, opens each
project under **Maps Shared With Me**, exports the layer you named, and puts
the download straight into the Dashboard's **Upload Data Files** boxes — so
you can open the **Merge Feeders tool** in that same card and continue with
report generation, without switching sections.

## Where it lives (v18.4)

**Dashboard → Data Upload** — the block **"☁️ GISCloud automation"** sits
INSIDE the legacy Dashboard's **Upload Data Files** card
(`public/legacy/giscloud.js`, `gcToggleBtn` / `gcHost`), as a collapsible
block next to the **🧩 Merge Feeders tool** button, collapsed by default
with a one-line summary (runner status, last run). It is admin-only: the
whole Data Upload tab is hidden from non-admins, and `giscloudApplyMode()`
hides the button, summary and block whenever the page is not in Admin Mode.

It used to be a React section above the legacy Dashboard iframe (v2–v18.2,
`src/routes/index.tsx` + `src/components/field/GisCloudSection.tsx`). It
moved in v18.4 because that is where Immanuel looks for it in Admin Mode —
and the legacy page already recognises him by his owner UID, so the
role-field gate that hid the section from him in v18.2 does not apply here.
Before that it lived in Field Manager → Data Upload (v1). Field Manager
now only shows a short notice ("GISCloud automation has moved") linking
back to the Dashboard.

## What was added

| File | What it does |
|---|---|
| `public/legacy/giscloud.js` | The automation block itself (v18.4): login fields, job list, Run / Test login buttons, live progress, run log, attached-files list. It lives in the same page as the Merge Feeders tool, so downloaded files go straight into the tool's Step 1 via `giscloudLoadIntoMergeTool()` in `public/legacy/index.html` — no cross-document messaging. |
| `src/lib/giscloud.ts` | Shared types, default jobs, `<source>-<format>-<YYYYMMDD-HHmm>.zip` filenames (one timestamp per run), mock zips, localStorage persistence, browser file store (IndexedDB), Dashboard slot mapping (`dashboardSlotForJob`), Download All helpers. The iframe bridge helpers are kept for the tests but nothing posts into the iframe any more. |
| `public/legacy/index.html` | Upload Data Files card: the **☁️ GISCloud automation** button + summary line + host (`gcToggleBtn` / `gcSummary` / `gcHost`), the Merge Feeders tool host, and `giscloudLoadIntoMergeTool()` — the direct hand-off that puts a downloaded zip into the tool's Step 1. The old `postMessage` bridge listener is kept for compatibility but nothing sends those messages any more. |
| `server/giscloud/runner.mjs` | Standalone Node + Playwright server (default `http://localhost:8787`, binds `127.0.0.1` only). Endpoints: `GET /health`, `POST /api/giscloud/run`, `GET /api/giscloud/runs/:id`, `GET /api/giscloud/downloads`, `GET /api/giscloud/downloads/:filename`. |
| `src/components/field/UploadsTab.tsx` | The section was removed from here; a "moved to Dashboard" notice links to `/`. Upload history still knows the `giscloud` kind ("GISCloud export"). |
| `package.json` | `playwright` dependency, `concurrently` devDependency, scripts `giscloud`, `giscloud:install`, `dev:giscloud` (starts runner + app together). |
| `start-giscloud.bat` / `start-all.bat` | Windows one-click starters (see below). |

## Setup (once)

```sh
npm install
npm run giscloud:install   # downloads Chromium for Playwright (once)
```

## How to run — Windows two-terminal checklist

The runner is a **separate program**. Installing Chromium (`npm run
giscloud:install`) does **not** start it, and starting the app does **not**
start it either. You need two terminals, both in the app folder
(`enumeration-insights-hub`):

**Terminal 1 — the runner (keep this window open):**
```sh
npm run giscloud
```
Success looks like:
```
GISCloud runner listening on http://localhost:8787
Downloads folder: ...\server\giscloud\downloads
Health check: http://localhost:8787/health
```

**Terminal 2 — the app:**
```sh
npm run dev
```

**One-command alternative:** `npm run dev:giscloud` starts both together
(runner + app) in one terminal. Or, on Windows, double-click
`start-all.bat` in the app folder — it opens the runner in a new window
and starts the app in the current one. (`start-giscloud.bat` starts just
the runner.)

**Auto-start at login (optional):** double-click `setup-autostart.bat`
once — it puts a shortcut to `start-all.bat` in your Windows Startup
folder, so the app + runner start by themselves when you log in.
To stop it, double-click `remove-autostart.bat`, or delete that shortcut
from the Startup folder (`Win+R`, type `shell:startup`).

Then:
1. Open the **Dashboard** (the home page) — in Admin Mode, open the
   **Data Upload** tab and click **☁️ GISCloud automation** in the
   **Upload Data Files** card to expand the block.
2. It should say **Runner online** (green). If it says **Runner offline**,
   Terminal 1 is the problem — see Troubleshooting below.
3. Enter your GISCloud email + password, check the jobs, press
   **Run automation**.

Downloads land in `server/giscloud/downloads/` (plus any per-job output
sub-folder) and are attached to the Dashboard automatically.

## Configuring jobs

Each job is one layer export (GISCloud only exports one layer at a time, so
jobs run **sequentially**). The 5 jobs below are pre-filled — they are the
exact jobs Immanuel supplied on 2026-11-29, all CSV, all to the runner's
downloads folder (blank output folder):

| # | Project | Layer | Dashboard box |
|---|---|---|---|
| 1 | AEDC Feeder Asset Registration | Distribution Substation | DT / Substation |
| 2 | AEDC Feeder Asset Registration | HT Pole | HT Pole |
| 3 | AEDC Customer Enumeration Map | customer_enumeration | Customer Enumeration |
| 4 | AEDC Customer Enumeration Map | LT Pole | LT Pole |
| 5 | AEDC Customer Enumeration Map | Issue Log | Issue Log |

There is deliberately **no** "AEDC Feeder Asset Registration / Issue Log"
job — Immanuel's list has Issue Log only under the Enumeration Map.

- **Project** — the exact project name under Maps Shared With Me.
- **Layer** — the exact layer name in that project.
- **File type** — CSV (default), SHP, KML, GPX or DXF.
- **Dashboard box** — which Dashboard "Upload Data Files" box the file goes
  into: DT / Substation, HT Pole, LT Pole, Customer Enumeration, or Issue
  Log, as in the table above. Only **CSV** files can go into the boxes
  (they are parsed with SheetJS); SHP/KML/GPX/DXF exports are still
  downloaded and listed in the section, but cannot be put in a box —
  download them from the list instead.
- **Output folder** — optional sub-folder under the runner's downloads
  folder. Leave blank for the downloads root.

## Live-tested flow (2026-11-29)

Verified in a real browser with Immanuel's saved GISCloud login (account
shown as "GIS Supervisor", no one-time code). No data was changed.

1. Log in at `https://viewer.giscloud.com/` — labels "Username or
   email" and "Password", blue "Login" button. After login the heading is
   "What can I do for you, GIS?".
2. Click **Maps Shared With Me** in the header (All Maps / My Maps /
   Maps Shared With Me / Public Maps). The shared list showed 5 maps,
   including both projects, owner Uche_Anyalewechi:
   `AEDC Feeder Asset Registration` and `AEDC Customer Enumeration Map`.
3. All 5 layers were found with exactly the names in the table above.
4. In a project, select the layer in the left-sidebar **Layer List**
   (it is a tree item with a link of the same name; clicking it selects
   it), click the top toolbar **Export Layer**, and in the Export dialog
   ("Layer(s) chosen for export: …", "1. Select output format:")
   click the **CSV link** — the formats are links with exactly the texts
   "ESRI ShapeFile", "GeoJSON", "MapInfo", "KML", "DXF", "CSV", "XLSX",
   not buttons or radio buttons. A green "Exporting layer..." toast
   appears first; "2. Download file..." only shows after GISCloud has
   generated the file (a few seconds — the runner waits up to 60s for
   it), with a link like `issue_log-csv.zip, 276 kB` — clicking it
   downloads the file. Tested live for Issue Log in AEDC Feeder Asset
   Registration: 277 KB downloaded; and for Distribution Substation on
   2026-11-29: `distribution_substation-csv.zip, 2 MB`.
5. **Returning home between projects (v5 fix):** while inside a map
   viewer, "Maps Shared With Me" is NOT in the page at all — the header
   shows only "Home" and "Map" — so the runner never looks for it there.
   Between projects it clicks **Home** in the viewer header (which
   re-opens the home page with "Maps Shared With Me" visible), and if
   that does not work it reloads `https://viewer.giscloud.com/` and
   clicks "Maps Shared With Me" again. Jobs are grouped by project, so
   a project is opened once and all its layers are exported in sequence
   before returning home (5 jobs = 2 map-opens). If one job fails, the
   runner closes the Export dialog (Escape, then Close — best-effort,
   never fatal) and carries on with the next job instead of letting the
   failure cascade into the rest.
6. **Cookie banner:** the banner covered the download link on the first
   attempt, so the click was blocked until **Accept cookies** was
   clicked. The runner now accepts/dismisses the banner (best-effort —
   it never fails the run if there is no banner) before clicking the
   download link, and retries once if the first click still produces
   no download.

Jobs, the GISCloud URL and the runner URL are saved in the browser's
localStorage. Add / edit / remove jobs with the buttons in the section.

### Two project tabs, side by side (v12)

The step that kept failing was "finish project 1, go home, open
project 2" — the 2026-12-03 18:51 run failed all three Enumeration Map
jobs 4 seconds after "opening project…". There is no such step any
more: each project opens in its **own tab** of the same browser (one
login shared), and the two tabs export side by side, at most 2 tabs at
a time. If a project's tab cannot open it, that group is retried once
sequentially in the surviving tab, and the log says which path was
taken. A failure in one tab never stops the other tab. Downloads still
save in the background (v11) inside each tab.

### Clicking ahead in the browser (v12)

The runner's browser window is visible, and it is yours to click. Every
step checks the current state first and picks up from your click: if
the layer is already selected it is not clicked again (and if a
different layer is selected, the runner clicks the right one); if the
Export dialog is already open the toolbar button is skipped; if
"2. Download file..." is already showing the CSV link is skipped; if a
download has already started the download link is not clicked again.
If you click somewhere unexpected and the map view is left altogether,
the runner re-opens the project in that tab and retries the layer once
instead of failing it.

### Merge first, then attach (v12)

A downloaded file no longer goes straight into a Dashboard upload box.
It goes into the **Merge Feeders tool** (Step 1, "Upload zip file(s)"),
the merge runs there, and only the merged output is attached to the
Data Upload boxes by the tool's own attach — exactly as if the files
had been picked in the tool by hand. The section's log says "Sent to
Merge Feeders tool" and each file reads "In Merge Feeders" until the
merged output is attached. Files stay in the runner downloads folder
and in the section's list with Download buttons, and the upload-history
row is still written. If the Merge Tool cannot be reached, the file is
NOT dropped: it stays in the list with a log line telling you to open
the Merge Feeders tool and pick it from the downloads folder.

### Runner version (v12)

The runner stamps its version in every run log ("GISCloud runner v12 —
Run started …") and in `GET /health`, and the section shows it next to
"Runner online". If Check runner says "version unknown", the process
still running is older than v12 — restart it (Ctrl+C in the runner
window, then `npm run giscloud`) before running again. That is what
would have caught the 2026-12-03 18:51 run, which failed 4 seconds
after "opening project…" — faster than the v11 retry waits — because
it was still on the old runner process.

### File names — `<source>-csv-<YYYYMMDD-HHmm>.zip` (v4)

GISCloud returns a **zip even for a CSV export** (live: `issue_log-csv.zip,
276 kB`), so the runner saves the download as a zip with the date and
time at the end — never as `.csv`, which would lie about the contents.
The name uses the layer's source name (lowercase, underscores), exactly
like the names on Immanuel's own exports:

| Job | File name (run at 29 Nov 2026, 15:31) |
|---|---|
| Distribution Substation | `distribution_substation-csv-20261129-1531.zip` |
| HT Pole | `ht_pole-csv-20261129-1531.zip` |
| customer_enumeration | `customer_enumeration-csv-20261129-1531.zip` |
| LT Pole | `lt_pole-csv-20261129-1531.zip` |
| Issue Log | `issue_log-csv-20261129-1531.zip` |

All files from **one run share the same timestamp** (one run timestamp,
not a different minute per file), so the 5 zips sort together. Inside
each zip is the CSV (e.g. `issue_log.csv`) — that is what goes into the
Dashboard upload boxes. For other formats the pattern is the same:
`<source>-<format>-<timestamp>.zip` (e.g. `issue_log-shp-20261129-1531.zip`).
If two jobs ever have the same layer source (e.g. "Issue Log" in two
projects), the project slug is added as a prefix
(`aedc-feeder-asset-registration-issue_log-csv-…zip`) so nothing is
overwritten. Mock mode generates real zips in the same format.

## Buttons

- **Run automation (N jobs)** — checks the runner first (see below), logs
  in once, then runs every job in order. Per-job status: Queued → Logging
  in → Opening project → Finding layer → Exporting → Downloaded / Failed
  (with the reason). A failed job does not stop the others.
- **Test login only** — logs in and reports success/failure without opening
  any project. Use this first with new credentials. It also checks the
  runner first and tells you plainly if the runner is not running.
- **Check runner** — re-checks whether the local runner is reachable and
  **always reports the result**: while checking it says "Checking runner…",
  then a green/red message — "Runner online at http://localhost:8787
  (Playwright ready)" or "Could not reach the GISCloud runner at
  http://localhost:8787/health … Runner is not running. Open a second
  terminal, run `npm run giscloud`, keep it open, then try again."
- **Show the browser window (headed)** — runs Chromium visibly, for debugging
  a failing step. Off by default.
- **Open Merge Feeders tool** (in the attached-files list) — opens the Merge
  Feeders tool in the Dashboard card below and scrolls to it.
- **Send to Dashboard** (next to each attached file) — re-sends that file
  into its Dashboard upload box (useful if the Dashboard was reloaded
  after the run).
- **Download All (N zips)** (in the attached-files list, when there are 2+
  files) — downloads all the zips at once to **one folder you pick once**,
  with no save prompt per file. In Chrome/Edge it uses the folder picker:
  click Download All, choose the folder, and every zip is written there
  ("All 5 zips saved to \<folder name\>"). It only downloads files
  already downloaded in this run — it never re-runs the GISCloud export.
  The section shows the last folder you chose (name only — browsers never
  reveal the full path) and the runner's downloads folder. In browsers
  without a folder picker (Firefox/Safari), Download All saves each file
  in turn to the default Downloads folder instead — to avoid a prompt per
  file there, turn off "Ask where to save each file before downloading"
  in Chrome Settings > Downloads. The runner's own copy always stays in
  `server/giscloud/downloads/` (plus any per-job sub-folder).

## Mock / Dry-run mode (test without credentials)

Tick **Mock / Dry-run mode** (on by default). Running in mock mode
generates sample CSVs instead of logging in:

- If the runner is running, the mock runs through the runner (and writes
  sample files to its downloads folder).
- If the runner is *not* running, the mock runs in the browser instead, so
  you can still test the job list, progress display and the attach flow.

Either way, mock files appear in **GISCloud downloads attached** and in
**Upload history** (Source: GISCloud), and — in Mock mode — are also sent
into the Dashboard upload boxes below, exactly like real ones. Mock files
are clearly sample data — do not use them for real reports.

## How a download is attached to the Dashboard

The Dashboard's upload store is **not** Firestore. The Dashboard is the
legacy page (`public/legacy/index.html`) inside an iframe, and its Upload
Data Files boxes keep the parsed rows in memory in `uploadedData` — that is
what the Merge Feeders tool and Generate Report read. The Field Manager's
`uploads` collection is only a summary log. So a download is attached in
three places:

1. The runner saves the file to `server/giscloud/downloads/`.
2. The UI fetches it from the runner and keeps a copy in the browser
   (IndexedDB store `eih-giscloud`, files up to 10 MB; larger files stay
   on the runner only), and writes a summary with
   `logUpload({ kind: "giscloud", ... })`, so it appears in Upload history
   with type "GISCloud export" and the note
   `GISCloud · <project> · <layer> · <format>`.
3. **The Dashboard box (the important one):** the UI posts the CSV into the
   Dashboard iframe (`postMessage`, same origin only). The bridge in
   `legacy/index.html` builds a `File` from it and calls
   `handleFileUpload(input, slot)` — the exact path the Merge Feeders
   tool's Step 5 uses — so the file lands in the right Upload Data Files
   box and the zone shows "✓ filename · N rows". The section then shows
   "✓ In Dashboard → Issue Log box (3 rows)" next to the file. If the
   Dashboard was reloaded, use **Send to Dashboard** to re-send it.

From there: click **🧩 Merge Feeders tool** in the Upload Data Files card
(or **Open Merge Feeders tool** in the GISCloud section), process the
zips/files as usual, and generate the report — all on the Dashboard, no
section switch.

## Security

- The password field has show/hide. The password is **never logged** (not
  in the run log, not in the browser console, not on disk) and is only sent
  to the local runner (`localhost`), which holds it in memory for the run
  and posts it to GISCloud.
- **Remember login on this device** is off by default. When ticked, the
  email + password are stored in *this browser's* localStorage only.
  Use **Clear saved login** to remove them. Never commit credentials —
  `server/giscloud/downloads/` is git-ignored and no credentials are ever
  written into the repo.
- The runner only listens on `127.0.0.1` — it is not reachable from other
  machines. If you run the app on a different machine than the runner,
  change the **Runner URL** in the section to that machine's address.

## Troubleshooting

| Problem | Cause / fix |
|---|---|
| **"Could not reach the GISCloud runner" / "Runner is not running" when clicking Test login only or Run automation** | The runner is not started. `npm run giscloud:install` only downloads Chromium — it does **not** start the runner, and `npm run dev` does not start it either. Open a second terminal in the app folder and run `npm run giscloud`, keep it open, and check Terminal 1 says `GISCloud runner listening on http://localhost:8787`. Then press **Check runner** — it must say "Runner online". Or use `npm run dev:giscloud` / `start-all.bat` to start both at once. |
| **Check runner "does nothing"** | Fixed in v2: it now shows "Checking runner…" and then a success/error message with the exact URL tried. If you still see nothing, you are on the v1 build — use the v2 zip. |
| **Runner starts then exits / port in use** | Another copy is already running, or port 8787 is taken. Look at Terminal 1's output. To use another port: `GIS_PORT=8790 npm run giscloud` and set the Runner URL in the section to `http://localhost:8790`. |
| **"Playwright is not installed" / runner health says Playwright: false** | Run `npm install` and then `npm run giscloud:install`. |
| **"Login failed: GISCloud rejected the email/password"** | Check the email/password (try logging in manually in a browser first). If GISCloud asks for a captcha or two-factor code, the automation cannot pass it — log in manually once in the headed browser (tick **Show the browser window**) and try again. |
| **"Project not found" / "Layer not found"** | The names must match *exactly* — including capitals and spaces — what you see under Maps Shared With Me / in the layer list. Copy-paste them from the viewer. A project shared with you but not under "Maps Shared With Me" will not be found. Since v11 the runner also waits for the shared-maps list to finish rendering and retries once before giving up — and the error now says which it was: "The shared-maps list did not finish loading" (try the run again) versus "is not in your Maps Shared With Me list" (the name is wrong). |
| **Jobs after the first fail with "Project not found" while an earlier job is still Exporting** | Fixed in v11. Two things used to combine: (1) the runner waited for each big download to finish landing before starting the next layer, so a large file (customer_enumeration, 159,637 rows) sat on "Exporting" for minutes; (2) a second run could be started while the first was still going (for example after refreshing the page), and the two browsers fought over the same GISCloud session. Now a download saves in the background while the next layer in the same project is exported (jobs read "Downloading in background" until the file lands), and the runner refuses a second live run while one is in progress — it answers 409 "A run is already in progress" and the section follows the run that is already going instead of starting another. |
| **Could not find the "CSV" format link in the Export dialog / "Could not find format \"CSV\""** | Fixed in v5: the formats in the Export dialog are links, not buttons — the runner now clicks the link with the exact text "CSV" (`getByRole('link', { name: 'CSV', exact: true })` inside the dialog). If you still see this on the v4 build, use the v5 zip. |
| **Could not find "Maps Shared With Me" on the second / later job (jobs after the first fail in 1 second)** | Fixed in v5: while inside a map viewer that link is not in the page at all, so the runner now clicks **Home** first (falling back to reloading `https://viewer.giscloud.com/`) before looking for it. If you still see this on the v4 build, use the v5 zip. |
| **"Export timed out: no download started within 2 minutes"** | The layer may be large and still generating in GISCloud. Try again, or export it manually once to check how long it takes. Very large layers can also exceed the browser file-store limit — the file is still in the runner's downloads folder and in Upload history. |
| **Download link does not respond / click seems blocked in the Export dialog** | The cookie banner can cover the download link (seen live on 2026-11-29). The runner now clicks "Accept cookies" before the download and retries once. If it still happens, run headed (**Show the browser window**) and click "Accept cookies" yourself, then re-run. |
| **File is in the section's list but not in a Dashboard box** | That is by design since v12: files go to the **Merge Feeders tool** first, and only the merged output goes into the boxes (the tool's own attach). Check the status next to the file: "In Merge Feeders" means it is loaded in the tool — open the Merge Feeders tool, run the merge, then attach. If it says the tool could not be reached, press **Send to Merge Feeders** next to the file, or open the tool and pick the file from the downloads folder. Only CSV files go into the tool. |
| **Check runner says "version unknown"** | The runner process still running is older than v12 (it does not report a version). Restart it: Ctrl+C in the runner window, then `npm run giscloud` — or close both windows and double-click `start-all.bat`. Press **Check runner** again; it must show the version (v12). |
| **"warning: could not read the CSV inside … — row count unknown"** | The zip itself is fine — the Dashboard reads the rows when you attach it. The runner's row-count read failed on that file (a transient read hiccup); since v12 it logs the real error and retries once before giving up, so the log now says why. The file still downloads and still attaches. |
| **The viewer changed (selectors)** | The viewer is a single-page app and GISCloud changes its markup from time to time. If a step fails with "Could not find … on the GISCloud page", open the viewer in a normal browser, right-click the field/button that failed, Inspect it, and update the matching list in `server/giscloud/runner.mjs` (`SELECTORS` near the top of the file): `email` / `password` / `submit` (login), `sharedWithMe` (the shared-maps list), `search` (the project search box), `exportButton`. Then restart the runner. Running headed (**Show the browser window**) lets you watch exactly which step the browser gets stuck on. |
| **A job fails but the others still run** | That is by design — one bad project/layer name does not abort the run. Fix the job and run again; only the failed jobs need re-running. |

**Run log**
Every run keeps a full log (timestamps, per-job steps, errors). Use
**Copy log** / **Download log** in the section and include it when asking
for help with a failed run.
