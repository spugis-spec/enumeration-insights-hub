# GISCloud automation

Pull layers straight from GISCloud into the Data Upload tab — no API key needed.

The GISCloud admin will not issue an API key, so this drives the real viewer
(`https://viewer.giscloud.com/`) with **Playwright** (a real Chromium browser)
instead of the REST API. It logs in with the details you type in, opens each
project under **Maps shared with me**, exports the layer you named, and
attaches the download to Data Uploads so you can process it in the merged
feeder tool right away.

## What was added

| File | What it does |
|---|---|
| `src/components/field/GisCloudSection.tsx` | The new **"5. GISCloud automation"** section in the Data Upload tab (`UploadsTab`). Login fields, job list, Run / Test login buttons, live progress, run log, attached-files list. |
| `src/lib/giscloud.ts` | Shared types, default jobs, `{Project}-{Layer}-{YYYYMMDD-HHmm}.{ext}` filenames, mock CSVs, localStorage persistence, and the browser file store (IndexedDB, in-memory fallback). |
| `server/giscloud/runner.mjs` | Standalone Node + Playwright server (default `http://localhost:8787`). Endpoints: `GET /health`, `POST /api/giscloud/run`, `GET /api/giscloud/runs/:id`, `GET /api/giscloud/downloads`, `GET /api/giscloud/downloads/:filename`. |
| `src/components/field/UploadsTab.tsx` | Renders the section; Upload history now knows the `giscloud` kind ("GISCloud export"). |
| `package.json` | `playwright` dependency + `giscloud` / `giscloud:install` scripts. |

## Setup (once)

```sh
npm install
npm run giscloud:install   # downloads Chromium for Playwright (once)
```

## How to run

1. Start the runner (keep this terminal open):
   ```sh
   npm run giscloud
   # GISCloud runner listening on http://localhost:8787
   ```
2. Start the app as usual (`npm run dev`) and open the Field Manager →
   **Data Upload** tab → section **5. GISCloud automation**.
3. The section shows **Runner online** when it can reach the runner. If it
   says **Runner offline**, start the runner (step 1) and press **Check runner**.
4. Enter your GISCloud email + password, check the jobs, press
   **Run automation**.

Downloads land in `server/giscloud/downloads/` (plus any per-job output
sub-folder) and are attached to the app automatically.

## Configuring jobs

Each job is one layer export (GISCloud only exports one layer at a time, so
jobs run **sequentially**):

- **Project** — the exact project name under Maps shared with me.
  Pre-filled: `AEDC Feeder Asset Registration` and
  `AEDC Customer Enumeration Map`.
- **Layer** — the exact layer name in that project, e.g. `Issue Log`.
  (The second pre-filled job has an empty layer — fill it in before running.)
- **File type** — CSV (default), SHP, KML, GPX or DXF.
- **Output folder** — optional sub-folder under the runner's downloads
  folder. Leave blank for the downloads root.

Jobs, the GISCloud URL and the runner URL are saved in the browser's
localStorage. Add / edit / remove jobs with the buttons in the section.

Files are named `{Project}-{Layer}-{YYYYMMDD-HHmm}.{ext}`, e.g.
`AEDC-Feeder-Asset-Registration-Issue-Log-20261129-1031.csv`.

## Buttons

- **Run automation (N jobs)** — logs in once, then runs every job in order.
  Per-job status: Queued → Logging in → Opening project → Finding layer →
  Exporting → Downloaded / Failed (with the reason). A failed job does not
  stop the others.
- **Test login only** — logs in and reports success/failure without opening
  any project. Use this first with new credentials.
- **Check runner** — re-checks whether the local runner is reachable.
- **Show the browser window (headed)** — runs Chromium visibly, for debugging
  a failing step. Off by default.

## Mock / Dry-run mode (test without credentials)

Tick **Mock / Dry-run mode** (on by default). Running in mock mode
generates sample CSVs instead of logging in:

- If the runner is running, the mock runs through the runner (and writes
  sample files to its downloads folder).
- If the runner is *not* running, the mock runs in the browser instead, so
  you can still test the job list, progress display and the attach flow.

Either way, mock files appear in **GISCloud downloads attached to Data
Uploads** and in **Upload history** (Source: GISCloud), exactly like real
ones. Mock files are clearly sample data — do not use them for real reports.

## How a download is attached to Data Uploads

The Field Manager does **not** store uploaded file bytes anywhere: manual
uploads are parsed in the browser and their rows are saved into Firestore
collections, while the `uploads` collection only keeps a summary log
(filename, rows read, saved counts). GISCloud downloads follow the same
pattern, so they show up in the same place:

1. The runner saves the file to `server/giscloud/downloads/`.
2. The UI fetches it from the runner and keeps a copy in the browser
   (IndexedDB store `eih-giscloud`, files up to 10 MB; larger files stay
   on the runner only).
3. The UI writes a summary with `logUpload({ kind: "giscloud", ... })`, so
   the file appears in the **Upload history** table with type
   "GISCloud export" and the note
   `GISCloud · <project> · <layer> · <format>`.
4. It also appears in the section's own **GISCloud downloads attached**
   list, with a **Download** button.

To process a downloaded file in the **merged feeder tool**: download it from
that list (or take it from the runner's downloads folder) and attach it in
the Dashboard's Merge Feeders tool, the same way you attach any file today.
The Merge Feeders tool lives in the legacy Dashboard iframe and takes files
through its own file picker, so the GISCloud section cannot push a file
into it directly.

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

**"Runner offline — start it with npm run giscloud"**
The UI cannot reach `http://localhost:8787`. Start the runner in a
terminal (`npm run giscloud`) and press **Check runner**. If the app runs
on another machine, set the Runner URL to that machine instead.

**"Playwright is not installed" / runner health says Playwright: false**
Run `npm install` and then `npm run giscloud:install`.

**"Login failed: GISCloud rejected the email/password"**
Check the email/password (try logging in manually in a browser first).
If GISCloud asks for a captcha or two-factor code, the automation cannot
pass it — log in manually once in the headed browser
(tick **Show the browser window**) and try again.

**"Project not found" / "Layer not found"**
The names must match *exactly* — including capitals and spaces — what you
see under Maps shared with me / in the layer list. Copy-paste them from
the viewer. A project shared with you but not under "Maps shared with me"
will not be found.

**"Export timed out: no download started within 2 minutes"**
The layer may be large and still generating in GISCloud. Try again, or
export it manually once to check how long it takes. Very large layers can
also exceed the browser file-store limit — the file is still in the
runner's downloads folder and in Upload history.

**The viewer changed (selectors)**
The viewer is a single-page app and GISCloud changes its markup from time
to time. If a step fails with "Could not find … on the GISCloud page",
open the viewer in a normal browser, right-click the field/button that
failed, Inspect it, and update the matching list in
`server/giscloud/runner.mjs` (`SELECTORS` near the top of the file):
`email` / `password` / `submit` (login), `sharedWithMe` (the shared-maps
list), `search` (the project search box), `exportButton`. Then restart the
runner. Running headed (**Show the browser window**) lets you watch
exactly which step the browser gets stuck on.

**A job fails but the others still run**
That is by design — one bad project/layer name does not abort the run.
Fix the job and run again; only the failed jobs need re-running.

**Run log**
Every run keeps a full log (timestamps, per-job steps, errors). Use
**Copy log** / **Download log** in the section and include it when asking
for help with a failed run.
