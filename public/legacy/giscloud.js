/* ============================================================
   GISCloud automation — inside the Dashboard's Upload Data Files
   card (legacy dashboard, v18.4)
   ------------------------------------------------------------
   WHY THIS EXISTS
   Immanuel exports five layers from GISCloud (viewer.giscloud.com)
   by hand, one by one. This block drives the real viewer with
   Playwright through a small local runner (server/giscloud/,
   `npm run giscloud`, http://localhost:8787) — no API key, because
   the GISCloud admin will not issue one — and sends each download
   into the Merge Feeders tool in this same card, so the merge runs
   first and only the merged files go into the Upload Data Files
   boxes below.

   WHERE IT LIVES
   v1 put it in the Field Manager, v2 moved it above this page's
   iframe on the Dashboard (a React section), and v18.4 moved it
   HERE — inside this page's Upload Data Files card, as a
   collapsible block next to the Merge Feeders tool, because that
   is where Immanuel looks for it in Admin Mode. It is admin-only:
   the whole Data Upload tab is hidden from anyone who is not an
   admin, and giscloudApplyMode() hides the button, the summary
   and the block itself whenever the page is not in admin mode,
   so supervisors and public viewers see no trace of it.

   MERGE-FIRST ROUTING (v12, kept)
   A downloaded file NEVER goes straight into an upload box. It
   goes into the Merge Feeders tool's Step 1 (giscloudLoadIntoMergeTool
   in this page's main script) and the tool's own attach feeds the
   MERGED output to the boxes. Same page now, so the hand-off is a
   direct function call — no cross-document messaging.

   STORAGE (same keys as the old React section, so saved settings
   carry over)
   - localStorage: jobs (eih_giscloud_jobs), config
     (eih_giscloud_config), opt-in credentials
     (eih_giscloud_credentials), collapsed state
     (eih_giscloud_section_collapsed).
   - IndexedDB (eih-giscloud / files): downloaded zips + CSV text,
     so the Download list survives a reload. Files over 10 MB are
     kept on the runner only.
   - Upload history: a best-effort row in Firestore `uploads`
     (kind "giscloud"), like a manual upload.

   PURE vs PAGE
   Everything under "Pure helpers" is DOM- and Firebase-free and
   is unit-tested from src/test/legacy-giscloud.test.ts (loaded the
   same way as clock-in.js). The "Browser glue" section at the
   bottom renders the block and talks to the runner; it only runs
   when `document` exists.
   ============================================================ */
(function (global) {
    'use strict';

    /* ---------- Constants ---------- */

    var RUNNER_DEFAULT_URL = 'http://localhost:8787';
    var VIEWER_URL = 'https://viewer.giscloud.com/';
    var FORMATS = ['CSV', 'SHP', 'KML', 'GPX', 'DXF'];
    var SLOT_LABELS = { dss: 'DT / Substation', ht: 'HT Pole', lt: 'LT Pole', cust: 'Customer Enumeration', issues: 'Issue Log' };
    var STATUS_LABELS = {
        queued: 'Queued',
        'logging-in': 'Logging in',
        'opening-project': 'Opening project',
        'finding-layer': 'Finding layer',
        exporting: 'Exporting',
        /* v11: the download has started and its file is saving in the
           background while the next layer in the same project is exported. */
        downloading: 'Downloading in background',
        downloaded: 'Downloaded',
        failed: 'Failed'
    };
    var RUNNER_OFFLINE_MSG = 'Runner is not running. Open a second terminal, run `npm run giscloud`, keep it open, then try again. (Terminal 1: npm run giscloud — Terminal 2: npm run dev.)';

    /* The 5 exact export jobs Immanuel supplied on 2026-11-29 (all CSV,
       runner downloads folder — blank outputFolder). Verified live
       against the viewer the same day: both projects exist under
       "Maps Shared With Me" (owner Uche_Anyalewechi) and all 5 layers
       exist with exactly these names. There is deliberately NO "AEDC
       Feeder Asset Registration / Issue Log" job — his list has Issue
       Log only under the Enumeration Map. */
    var DEFAULT_JOBS = [
        { id: 'job-feeder-distribution-substation', project: 'AEDC Feeder Asset Registration', layer: 'Distribution Substation', format: 'CSV', outputFolder: '', dashboardSlot: 'dss' },
        { id: 'job-feeder-ht-pole', project: 'AEDC Feeder Asset Registration', layer: 'HT Pole', format: 'CSV', outputFolder: '', dashboardSlot: 'ht' },
        { id: 'job-enumeration-customer_enumeration', project: 'AEDC Customer Enumeration Map', layer: 'customer_enumeration', format: 'CSV', outputFolder: '', dashboardSlot: 'cust' },
        { id: 'job-enumeration-lt-pole', project: 'AEDC Customer Enumeration Map', layer: 'LT Pole', format: 'CSV', outputFolder: '', dashboardSlot: 'lt' },
        { id: 'job-enumeration-issue-log', project: 'AEDC Customer Enumeration Map', layer: 'Issue Log', format: 'CSV', outputFolder: '', dashboardSlot: 'issues' }
    ];
    var DEFAULT_CONFIG = { baseUrl: VIEWER_URL, runnerUrl: RUNNER_DEFAULT_URL, mockMode: true, headed: false, rememberLogin: false, email: '' };

    var LS_JOBS = 'eih_giscloud_jobs';
    var LS_CONFIG = 'eih_giscloud_config';
    var LS_CREDENTIALS = 'eih_giscloud_credentials';
    var LS_COLLAPSED = 'eih_giscloud_section_collapsed';
    var IDB_NAME = 'eih-giscloud';
    var IDB_STORE = 'files';
    /** Files over this size are kept on the runner only — the log row is still written. */
    var MAX_BROWSER_FILE_BYTES = 10 * 1024 * 1024;
    var MOCK_STEP_MS = 350;

    /* ---------- Pure helpers ---------- */

    function uid() {
        try {
            if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
        } catch (e) { /* fall through */ }
        return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    function newJob() {
        return { id: uid(), project: '', layer: '', format: 'CSV', outputFolder: '', dashboardSlot: 'issues' };
    }

    /** "AEDC Feeder Asset Registration" -> "AEDC-Feeder-Asset-Registration" */
    function slugifyName(value) {
        return String(value || '').trim().replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
    }

    /**
     * Layer "source" name as GISCloud itself names it: lowercased, words
     * joined with underscores — "Issue Log" -> "issue_log", "HT Pole" ->
     * "ht_pole", "customer_enumeration" stays "customer_enumeration".
     */
    function layerSourceName(layer) {
        return String(layer || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'layer';
    }

    /** The CSV file inside a GISCloud export zip, e.g. issue_log.csv. */
    function innerCsvFilename(layer) {
        return layerSourceName(layer) + '.csv';
    }

    function stampForFilename(d) {
        d = d || new Date();
        var p = function (n) { return String(n).padStart(2, '0'); };
        return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
    }

    /**
     * Zip name for an export: `<source>-<format>-<YYYYMMDD-HHmm>.zip`.
     * GISCloud returns a ZIP even for a CSV export, so the bytes must
     * keep a .zip name — saving them as .csv would lie about the
     * contents. Example, 29 Nov 2026 15:31:
     * `issue_log-csv-20261129-1531.zip`.
     */
    function buildDownloadFilename(job, d) {
        return layerSourceName(job.layer) + '-' + String(job.format).toLowerCase() + '-' + stampForFilename(d) + '.zip';
    }

    /**
     * Filenames for a whole run: every file shares ONE timestamp (the
     * run's), so the 5 zips from one run sort together. If two jobs
     * would collide (same layer source and format), all colliding files
     * get the project slug as a prefix so nothing is overwritten.
     * Returns job id -> filename.
     */
    function buildRunFilenames(jobs, d) {
        var stamp = stampForFilename(d);
        var counts = {};
        var base = {};
        jobs.forEach(function (job) {
            var key = layerSourceName(job.layer) + '-' + String(job.format).toLowerCase();
            counts[key] = (counts[key] || 0) + 1;
            base[job.id] = key;
        });
        var out = {};
        jobs.forEach(function (job) {
            var key = base[job.id];
            var prefix = (counts[key] || 0) > 1 ? (slugifyName(job.project).toLowerCase() || 'project') + '-' : '';
            out[job.id] = prefix + key + '-' + stamp + '.zip';
        });
        return out;
    }

    /**
     * Best guess for a job's Dashboard slot from its project / layer
     * names. The layer wins over the project: "LT Pole" under the
     * Customer Enumeration Map goes to the LT box, not the Customer
     * Enumeration box (and "Issue Log" under either project goes to
     * the Issue Log box).
     */
    function dashboardSlotForJob(job) {
        var layer = String(job.layer || '').toLowerCase();
        var hay = (String(job.project || '') + ' ' + String(job.layer || '')).toLowerCase();
        if (/issue/.test(layer)) return 'issues';
        if (/\blt\b|low tension/.test(layer)) return 'lt';
        if (/\bht\b|high tension/.test(layer)) return 'ht';
        if (/customer|enumeration|\bcust\b/.test(hay)) return 'cust';
        return 'dss';
    }

    /**
     * Group jobs by project, keeping the order projects first appear in
     * and the order jobs appear in within each project. The runner opens
     * a project once and exports all its layers in sequence (his 5 jobs
     * are 2 + 3, so 2 map-opens instead of 5).
     */
    function groupJobsByProject(jobs) {
        var groups = {};
        var order = [];
        jobs.forEach(function (job) {
            if (!groups[job.project]) { groups[job.project] = []; order.push(job.project); }
            groups[job.project].push(job);
        });
        return order.map(function (p) { return groups[p]; });
    }

    /** The jobs of a run that failed, in the order they ran. */
    function failedJobs(run) {
        if (!run) return [];
        return run.jobs.filter(function (j) { return j.status === 'failed'; });
    }

    /**
     * Merge a retry run's job results into the run already on screen: a
     * retried job's entry is replaced in place (same position, new status
     * / filename / error), jobs that were not retried keep their result,
     * and a result for a job the screen has never seen is appended.
     */
    function mergeJobResults(prev, next) {
        var byId = {};
        next.forEach(function (j) { byId[j.jobId] = j; });
        var merged = prev.map(function (j) { return byId[j.jobId] || j; });
        next.forEach(function (j) {
            var seen = prev.some(function (p) { return p.jobId === j.jobId; });
            if (!seen) merged.push(j);
        });
        return merged;
    }

    /**
     * One-line summary shown while the block is collapsed, so Immanuel
     * can see at a glance whether it needs opening: runner state first,
     * then the last run's result when there is one.
     */
    function sectionSummary(opts) {
        var mockMode = opts.mockMode, runnerOnline = opts.runnerOnline, runnerPlaywright = opts.runnerPlaywright, run = opts.run;
        var runner = mockMode
            ? 'Mock mode'
            : runnerOnline === null
                ? 'Checking runner…'
                : runnerOnline
                    ? (runnerPlaywright === false ? 'Runner online — Playwright missing' : 'Runner online')
                    : 'Runner offline';
        if (!run) return runner + ' · No run yet';
        var done = run.jobs.filter(function (j) { return j.status === 'downloaded'; }).length;
        var failed = run.jobs.filter(function (j) { return j.status === 'failed'; }).length;
        var downloading = run.jobs.filter(function (j) { return j.status === 'downloading'; }).length;
        var state = run.state === 'running' ? 'running…' : run.testLoginOnly ? 'login test' : 'last run';
        return runner + ' · ' + state + ': ' + done + ' downloaded' + (downloading ? ', ' + downloading + ' downloading' : '') + (failed ? ', ' + failed + ' failed' : '');
    }

    function validateJobs(jobs) {
        var errors = [];
        if (!jobs.length) errors.push('Add at least one job.');
        jobs.forEach(function (j, i) {
            var n = 'Job ' + (i + 1);
            if (!String(j.project || '').trim()) errors.push(n + ': project name is empty.');
            if (!String(j.layer || '').trim()) errors.push(n + ': layer name is empty — fill in the layer to export.');
            if (FORMATS.indexOf(j.format) < 0) errors.push(n + ': unknown format "' + j.format + '".');
            if (/[/\\]/.test(j.outputFolder || '') && String(j.outputFolder).indexOf('..') >= 0)
                errors.push(n + ': output folder must not contain "..".');
        });
        var seen = {};
        jobs.forEach(function (j) {
            var k = String(j.project || '').trim().toLowerCase() + '|' + String(j.layer || '').trim().toLowerCase();
            if (seen[k]) errors.push('Duplicate job for project "' + j.project + '" / layer "' + j.layer + '".');
            seen[k] = true;
        });
        return errors;
    }

    function countCsvRows(text) {
        var lines = String(text || '').split(/\r?\n/).filter(function (l) { return l.trim() !== ''; });
        return Math.max(0, lines.length - 1); // minus the header row
    }

    /** Sample CSV used by Mock / Dry-run mode (and by the runner's mock mode). */
    function mockCsvForJob(job) {
        var isIssueLog = /issue/i.test(job.layer || '');
        var headers = isIssueLog
            ? ['ISSUE_ID', 'PROJECT', 'FEEDER_ID', 'DT_ID', 'ISSUE_TYPE', 'DESCRIPTION', 'STATUS', 'REPORTED_BY', 'DATE_REPORTED']
            : ['ID', 'PROJECT', 'FEEDER_ID', 'DT_ID', 'NAME', 'STATUS', 'DATE'];
        var rows = isIssueLog
            ? [
                ['ISS-001', job.project, 'FDR-001', '501101202901', 'Missing meter', 'Sample issue on feeder FDR-001', 'Open', 'mock-user', '2026-11-29'],
                ['ISS-002', job.project, 'FDR-001', '501101202902', 'Damaged pole', 'Sample issue on feeder FDR-001', 'Open', 'mock-user', '2026-11-29'],
                ['ISS-003', job.project, 'FDR-002', '501101202903', 'No access', 'Sample issue on feeder FDR-002', 'In progress', 'mock-user', '2026-11-29']
            ]
            : [
                ['1', job.project, 'FDR-001', '501101202901', 'Sample point 1', 'Active', '2026-11-29'],
                ['2', job.project, 'FDR-001', '501101202902', 'Sample point 2', 'Active', '2026-11-29'],
                ['3', job.project, 'FDR-002', '501101202903', 'Sample point 3', 'Active', '2026-11-29']
            ];
        var esc = function (v) { return (/[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v); };
        return [headers].concat(rows).map(function (r) { return r.map(esc).join(','); }).join('\n') + '\n';
    }

    function escHtml(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    /* ---------- localStorage: jobs + config + (opt-in) credentials ---------- */

    function lsGet(key) {
        try { return typeof window === 'undefined' ? null : window.localStorage.getItem(key); }
        catch (e) { return null; }
    }
    function lsSet(key, value) {
        try { window.localStorage.setItem(key, value); } catch (e) { /* storage full / private mode */ }
    }
    function lsRemove(key) {
        try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ }
    }

    function loadJobs() {
        try {
            var raw = lsGet(LS_JOBS);
            if (!raw) return DEFAULT_JOBS.map(function (j) { return Object.assign({}, j); });
            var parsed = JSON.parse(raw);
            if (!Array.isArray(parsed) || !parsed.length) return DEFAULT_JOBS.map(function (j) { return Object.assign({}, j); });
            return parsed.map(function (j) {
                var merged = Object.assign(newJob(), j);
                merged.format = FORMATS.indexOf(j.format) >= 0 ? j.format : 'CSV';
                merged.dashboardSlot = SLOT_LABELS[j.dashboardSlot] ? j.dashboardSlot : dashboardSlotForJob(merged);
                return merged;
            });
        } catch (e) {
            return DEFAULT_JOBS.map(function (j) { return Object.assign({}, j); });
        }
    }
    function saveJobs(jobs) { lsSet(LS_JOBS, JSON.stringify(jobs)); }

    function loadConfig() {
        try {
            var raw = lsGet(LS_CONFIG);
            if (!raw) return Object.assign({}, DEFAULT_CONFIG);
            return Object.assign({}, DEFAULT_CONFIG, JSON.parse(raw));
        } catch (e) {
            return Object.assign({}, DEFAULT_CONFIG);
        }
    }
    function saveConfig(config) {
        // The email is only persisted when the user opted in; the password
        // is never stored with the config (see saveCredentials).
        var toSave = config.rememberLogin ? config : (function () { var c = Object.assign({}, config); delete c.email; return c; })();
        lsSet(LS_CONFIG, JSON.stringify(toSave));
    }

    /**
     * Credentials are kept in memory only, unless the user ticks
     * "Remember login on this device". Even then they live in this
     * browser's localStorage only — never in the repo, never in a log,
     * never sent anywhere except the local GISCloud runner (localhost)
     * which posts them to GISCloud.
     */
    function loadSavedCredentials() {
        try {
            var raw = lsGet(LS_CREDENTIALS);
            if (!raw) return null;
            var parsed = JSON.parse(raw);
            if (!parsed.email || !parsed.password) return null;
            return { email: parsed.email, password: parsed.password };
        } catch (e) {
            return null;
        }
    }
    function saveCredentials(email, password) { lsSet(LS_CREDENTIALS, JSON.stringify({ email: email, password: password })); }
    function clearSavedCredentials() { lsRemove(LS_CREDENTIALS); }

    /**
     * Whether the block is collapsed. Collapsed by default (nothing
     * stored yet) — the block is long and Immanuel usually just needs
     * the one-line summary. Remembered per browser.
     */
    function loadCollapsed() {
        var raw = lsGet(LS_COLLAPSED);
        if (raw === null) return true;
        return raw === '1';
    }
    function saveCollapsed(collapsed) { lsSet(LS_COLLAPSED, collapsed ? '1' : '0'); }

    /* ---------- Browser file store (IndexedDB, in-memory fallback) ---------- */

    var memoryFiles = {};

    function openIdb() {
        if (typeof indexedDB === 'undefined') return Promise.resolve(null);
        return new Promise(function (resolve) {
            try {
                var req = indexedDB.open(IDB_NAME, 1);
                req.onupgradeneeded = function () {
                    if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE, { keyPath: 'filename' });
                };
                req.onsuccess = function () { resolve(req.result); };
                req.onerror = function () { resolve(null); };
            } catch (e) {
                resolve(null);
            }
        });
    }

    function saveStoredFile(file) {
        if (file.size > MAX_BROWSER_FILE_BYTES) return Promise.resolve('too-large');
        return openIdb().then(function (db) {
            if (!db) { memoryFiles[file.filename] = file; return 'memory'; }
            return new Promise(function (resolve) {
                var tx = db.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).put(file);
                tx.oncomplete = function () { resolve('indexeddb'); };
                tx.onerror = function () { memoryFiles[file.filename] = file; resolve('memory'); };
            });
        });
    }

    function listStoredFiles() {
        return openIdb().then(function (db) {
            var fromDb = new Promise(function (resolve) {
                if (!db) return resolve([]);
                var req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).getAll();
                req.onsuccess = function () { resolve(req.result || []); };
                req.onerror = function () { resolve([]); };
            });
            return fromDb.then(function (rows) {
                var merged = {};
                rows.forEach(function (f) { merged[f.filename] = f; });
                Object.keys(memoryFiles).forEach(function (k) { merged[k] = memoryFiles[k]; });
                return Object.keys(merged).map(function (k) { return merged[k]; }).sort(function (a, b) {
                    return String(b.createdAt).localeCompare(String(a.createdAt));
                });
            });
        });
    }

    function deleteStoredFile(filename) {
        delete memoryFiles[filename];
        return openIdb().then(function (db) {
            if (!db) return;
            return new Promise(function (resolve) {
                var tx = db.transaction(IDB_STORE, 'readwrite');
                tx.objectStore(IDB_STORE).delete(filename);
                tx.oncomplete = function () { resolve(); };
                tx.onerror = function () { resolve(); };
            });
        });
    }

    /* ---------- ZIP helpers (vendored JSZip, same copy the Merge Feeders tool uses) ---------- */

    function ensureJSZip() {
        if (typeof window !== 'undefined' && window.JSZip) return Promise.resolve(window.JSZip);
        return new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            s.src = 'merge-feeders/jszip.min.js';
            s.onload = function () { resolve(window.JSZip); };
            s.onerror = function () { reject(new Error('Could not load JSZip (merge-feeders/jszip.min.js).')); };
            document.head.appendChild(s);
        });
    }

    /** Build a real .zip holding one CSV file, for Mock mode. */
    function makeZip(csvText, innerFilename) {
        return ensureJSZip().then(function (JSZip) {
            var zip = new JSZip();
            zip.file(innerFilename, csvText);
            return zip.generateAsync({ type: 'blob' });
        });
    }

    /** Read the CSV out of a GISCloud .zip blob (first .csv entry). Falls back to the raw text for plain-CSV files. */
    function extractCsvFromZip(blob) {
        return ensureJSZip().then(function (JSZip) {
            return JSZip.loadAsync(blob).then(function (zip) {
                var entry = null;
                Object.keys(zip.files).forEach(function (name) {
                    var f = zip.files[name];
                    if (!entry && !f.dir && /\.csv$/i.test(f.name)) entry = f;
                });
                if (!entry) throw new Error('no CSV inside the zip');
                return entry.async('string');
            });
        }).catch(function () {
            if (typeof blob.text === 'function') return blob.text();
            return new Promise(function (resolve, reject) {
                var reader = new FileReader();
                reader.onload = function () { resolve(String(reader.result || '')); };
                reader.onerror = function () { reject(reader.error || new Error('Could not read the file.')); };
                reader.readAsText(blob);
            });
        });
    }

    function downloadBlob(blob, filename) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }

    /* ---------- Upload history (best-effort Firestore row, like a manual upload) ---------- */

    function logUploadHistory(entry) {
        try {
            if (typeof firebase === 'undefined' || !firebase.firestore) return;
            var email = null;
            try { var u = firebase.auth().currentUser; email = u ? u.email : null; } catch (e) { email = null; }
            var row = Object.assign({}, entry, { uploaded_by: email, created_at: new Date().toISOString() });
            firebase.firestore().collection('uploads').add(row).catch(function () { /* history is best-effort */ });
        } catch (e) { /* history is best-effort */ }
    }

    /* ============================================================
       Browser glue — only runs when `document` exists.
       ============================================================ */

    var gcAdmin = false;
    var gcRendered = false;
    var gcInitDone = false;
    var gcCollapsed = loadCollapsed();
    var gcConfig = loadConfig();
    var gcJobs = loadJobs();
    var gcPassword = '';
    var gcShowPassword = false;
    var gcRunnerOnline = null;
    var gcRunnerVersion = null;
    var gcRunnerPlaywright = null;
    var gcCheckingRunner = false;
    var gcDashboardStatus = {}; /* filename -> { state, detail } */
    var gcRunning = false;
    var gcTestingLogin = false;
    var gcRetryingJobId = null;
    var gcDownloadingJobId = null;
    var gcRetryingAll = false;
    var gcSelectedJobIds = {};
    gcJobs.forEach(function (j) { gcSelectedJobIds[j.id] = true; });
    var gcRun = null;
    var gcLogLines = [];
    var gcAttached = [];
    var gcUnsentFiles = []; /* { filename, project, layer, format, error } */
    var gcRetryingSend = {};
    var gcDownloadAllState = { status: 'idle', done: 0, total: 0, folderName: '', message: '' };
    var gcSaveFolderName = '';
    var gcPollTimer = null;

    function gcSelectedJobs() {
        return gcJobs.filter(function (j) { return gcSelectedJobIds[j.id]; });
    }

    function gcNowTime() {
        try { return new Date().toLocaleTimeString(); } catch (e) { return ''; }
    }

    function gcAppendLog(msg) {
        gcLogLines.push(gcNowTime() + ' — ' + msg);
        if (gcRendered && !gcCollapsed) gcRenderLog();
        gcRenderSummary();
    }

    function gcSetDashboardStatus(filename, state, detail) {
        gcDashboardStatus[filename] = { state: state, detail: detail };
    }

    function gcRenderSummary() {
        var sum = typeof document !== 'undefined' ? document.getElementById('gcSummary') : null;
        if (!sum) return;
        sum.textContent = sectionSummary({ mockMode: gcConfig.mockMode, runnerOnline: gcRunnerOnline, runnerPlaywright: gcRunnerPlaywright, run: gcRun });
    }

    function gcStatusColor(status) {
        if (status === 'downloaded') return '#16a34a';
        if (status === 'failed') return '#dc2626';
        if (status === 'queued') return '#6b7280';
        return '#2563eb';
    }

    function gcJobRowHtml(job) {
        var dis = gcRunning ? ' disabled' : '';
        var fmtOpts = FORMATS.map(function (f) {
            return '<option value="' + f + '"' + (job.format === f ? ' selected' : '') + '>' + f + '</option>';
        }).join('');
        var slotOpts = Object.keys(SLOT_LABELS).map(function (s) {
            return '<option value="' + s + '"' + (job.dashboardSlot === s ? ' selected' : '') + '>' + escHtml(SLOT_LABELS[s]) + '</option>';
        }).join('');
        return '<tr class="border-t align-top">' +
            '<td class="p-1 pt-3"><input type="checkbox" class="h-4 w-4" ' + (gcSelectedJobIds[job.id] ? 'checked' : '') + dis +
                ' onchange="giscloudToggleJob(\'' + job.id + '\', this)" aria-label="Run ' + escHtml(job.project) + ' / ' + escHtml(job.layer) + '" title="Tick to include this job in Run selected"></td>' +
            '<td class="p-1"><input type="text" class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm" value="' + escHtml(job.project) + '"' + dis +
                ' placeholder="AEDC Feeder Asset Registration" oninput="giscloudJobField(\'' + job.id + '\', \'project\', this)" onchange="giscloudPersistJobs()"></td>' +
            '<td class="p-1"><input type="text" class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm" value="' + escHtml(job.layer) + '"' + dis +
                ' placeholder="Issue Log" oninput="giscloudJobField(\'' + job.id + '\', \'layer\', this)" onchange="giscloudPersistJobs()"></td>' +
            '<td class="p-1"><select class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm bg-white"' + dis +
                ' onchange="giscloudJobField(\'' + job.id + '\', \'format\', this); giscloudRender();">' + fmtOpts + '</select></td>' +
            '<td class="p-1"><select class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm bg-white" title="Which Dashboard \'Upload Data Files\' box this file goes into"' + dis +
                ' onchange="giscloudJobField(\'' + job.id + '\', \'dashboardSlot\', this); giscloudRender();">' + slotOpts + '</select></td>' +
            '<td class="p-1"><input type="text" class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm" value="' + escHtml(job.outputFolder || '') + '"' + dis +
                ' placeholder="(runner downloads folder)" oninput="giscloudJobField(\'' + job.id + '\', \'outputFolder\', this)" onchange="giscloudPersistJobs()"></td>' +
            '<td class="p-1 text-right whitespace-nowrap">' +
                '<button type="button" class="text-xs font-medium px-2 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' + (gcRunning || gcRetryingJobId !== null || gcDownloadingJobId !== null ? ' disabled' : '') +
                ' onclick="giscloudDownloadJob(\'' + job.id + '\')" title="Run the automation for this one job only">' + (gcDownloadingJobId === job.id ? '⏳ ' : '⬇ ') + 'Download</button> ' +
                '<button type="button" class="text-xs font-medium px-2 py-1.5 rounded-lg text-red-600 hover:bg-red-50"' + (gcRunning || gcJobs.length <= 1 ? ' disabled' : '') +
                ' onclick="giscloudRemoveJob(\'' + job.id + '\')" aria-label="Remove job ' + escHtml(job.project || job.id) + '">🗑</button>' +
            '</td></tr>';
    }

    function gcRunHtml() {
        if (!gcRun) return '';
        var failed = failedJobs(gcRun);
        var stateText = gcRun.state === 'running' ? ' — running…' : gcRun.state === 'done' ? ' — finished' : ' — failed';
        var h = '<div class="mt-4"><h3 class="mb-2 text-sm font-bold uppercase tracking-wide text-gray-700">Run ' + escHtml(gcRun.id) + ' · ' + (gcRun.mode === 'mock' ? 'Mock' : 'Live') + stateText + '</h3>';
        if (failed.length > 0 && gcRun.state !== 'running') {
            h += '<div class="mb-2"><button type="button" class="text-sm font-medium px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' + (gcRunning ? ' disabled' : '') +
                ' onclick="giscloudRetryAllFailed()">' + (gcRetryingAll ? '⏳ Retrying failed jobs…' : '↻ Retry all failed (' + failed.length + ')') + '</button></div>';
        }
        h += '<ul class="space-y-1 text-sm">';
        gcRun.jobs.forEach(function (j) {
            var icon = j.status === 'downloaded' ? '✅' : j.status === 'failed' ? '❌' : (j.status === 'queued' ? '⏸' : '⏳');
            h += '<li class="flex flex-wrap items-center gap-2"><span>' + icon + '</span><span class="font-bold">' + escHtml(j.project) + ' / ' + escHtml(j.layer) + '</span>' +
                '<span style="color:' + gcStatusColor(j.status) + ';font-weight:600">' + escHtml(STATUS_LABELS[j.status] || j.status) + '</span>';
            if (j.filename) h += '<span class="text-gray-500">' + escHtml(j.filename) + (j.rows ? ' · ' + Number(j.rows).toLocaleString() + ' rows' : '') + '</span>';
            if (j.error) h += '<span class="text-red-600">' + escHtml(j.error) + '</span>';
            if (j.status === 'failed' && gcRun.state !== 'running') {
                var jobStillThere = gcJobs.some(function (job) { return job.id === j.jobId; });
                if (jobStillThere) {
                    h += '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' + (gcRunning ? ' disabled' : '') +
                        ' onclick="giscloudRetryJob(\'' + j.jobId + '\')" aria-label="Retry ' + escHtml(j.project) + ' / ' + escHtml(j.layer) + '">' +
                        (gcRetryingJobId === j.jobId ? '⏳ ' : '↻ ') + 'Retry</button>';
                } else {
                    h += '<span class="text-xs text-gray-500">Job removed from the list — add it back to retry.</span>';
                }
            }
            h += '</li>';
        });
        if (gcRun.testLoginOnly && gcRun.state === 'done') h += '<li class="flex items-center gap-2" style="color:#16a34a">✅ Login succeeded.</li>';
        if (gcRun.error) h += '<li class="text-red-600">' + escHtml(gcRun.error) + '</li>';
        h += '</ul></div>';
        return h;
    }

    function gcLogHtml() {
        if (!gcLogLines.length) return '';
        return '<div class="mt-4"><div class="mb-1 flex items-center gap-2">' +
            '<h3 class="text-sm font-bold uppercase tracking-wide text-gray-700">Run log</h3>' +
            '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg text-gray-600 hover:bg-gray-100" onclick="giscloudCopyLog()">📋 Copy log</button>' +
            '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg text-gray-600 hover:bg-gray-100" onclick="giscloudDownloadLog()">⬇ Download log</button></div>' +
            '<pre id="gcLogPre" class="max-h-56 overflow-auto rounded-md bg-gray-100 p-3 text-xs whitespace-pre-wrap">' + escHtml(gcLogLines.join('\n')) + '</pre></div>';
    }

    function gcAttachedHtml() {
        if (!gcAttached.length && !gcUnsentFiles.length) return '';
        var h = '<div class="mt-4"><h3 class="mb-2 text-sm font-bold uppercase tracking-wide text-gray-700">GISCloud downloads attached to Data Uploads</h3>' +
            '<p class="mb-2 text-xs text-gray-500">Files are sent into the <b>Merge Feeders tool</b> in this same card — the merge runs there first, and only the merged files go into the Upload Data Files boxes. Files are also kept in the runner\u2019s downloads folder (<code>server/giscloud/downloads/</code>' +
            (gcSaveFolderName ? ' · last Download All folder: ' + escHtml(gcSaveFolderName) : '') + ').</p>';
        if (gcAttached.length >= 2) {
            h += '<div class="mb-3 rounded-md border p-3 bg-white"><div class="flex flex-wrap items-center gap-2">' +
                '<button type="button" class="text-sm font-medium px-3 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-700"' +
                ' onclick="giscloudDownloadAll()"' + (gcDownloadAllState.status === 'picking' || gcDownloadAllState.status === 'saving' ? ' disabled' : '') + '>' +
                (gcDownloadAllState.status === 'saving' || gcDownloadAllState.status === 'picking' ? '⏳ ' : '⬇ ') + 'Download All (' + gcAttached.length + ' zips)</button>' +
                '<span class="text-xs text-gray-500">Choose folder once — all zips will be saved there. No save prompt per file.</span></div>';
            if (gcDownloadAllState.status !== 'idle') {
                var tone = gcDownloadAllState.status === 'error' ? 'text-red-600' : gcDownloadAllState.status === 'done' ? 'text-green-600' : '';
                h += '<p class="mt-2 text-sm ' + tone + '">' + escHtml(gcDownloadAllState.message) +
                    ((gcDownloadAllState.status === 'saving' || gcDownloadAllState.status === 'picking') && gcDownloadAllState.total ? ' (' + gcDownloadAllState.done + '/' + gcDownloadAllState.total + ' saved)' : '') + '</p>';
            }
            h += '</div>';
        }
        h += '<div class="mb-2"><button type="button" class="text-sm font-medium px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100" onclick="gcOpenMergeTool()">Open Merge Feeders tool</button></div>';
        h += '<ul class="space-y-1 text-sm">';
        gcAttached.forEach(function (f) {
            var st = gcDashboardStatus[f.filename];
            h += '<li class="flex flex-wrap items-center gap-2 border-t py-1"><span class="font-bold">' + escHtml(f.filename) + '</span>' +
                '<span class="text-gray-500">' + escHtml(f.project) + ' / ' + escHtml(f.layer) + ' · ' + escHtml(f.format) +
                (f.rows ? ' · ' + Number(f.rows).toLocaleString() + ' rows · ' : ' · ') + (f.size / 1024).toFixed(1) + ' KB · ' + escHtml(new Date(f.createdAt).toLocaleString()) + '</span>';
            if (st) {
                h += '<span style="color:' + (st.state === 'failed' ? '#dc2626' : '#16a34a') + '">' + (st.state === 'merge' ? '🧩 ' : '') + escHtml(st.detail) + '</span>';
            }
            h += '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100" onclick="giscloudSendAttached(\'' + escHtml(f.filename) + '\')">Send to Merge Feeders</button>' +
                '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100" onclick="giscloudDownloadStored(\'' + escHtml(f.filename) + '\')">⬇ Download</button>' +
                '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg text-red-600 hover:bg-red-50" onclick="giscloudDeleteStored(\'' + escHtml(f.filename) + '\')">🗑</button></li>';
        });
        gcUnsentFiles.forEach(function (u) {
            h += '<li class="flex flex-wrap items-center gap-2 border-t py-1"><span class="font-bold">' + escHtml(u.filename) + '</span>' +
                '<span class="text-gray-500">' + escHtml(u.project) + ' / ' + escHtml(u.layer) + ' · ' + escHtml(u.format) + ' · downloaded, but not sent to the Merge Feeders tool</span>' +
                '<span class="text-red-600">Not sent — ' + escHtml(u.error) + '</span>' +
                '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' +
                ' onclick="giscloudRetrySend(\'' + escHtml(u.filename) + '\')"' + (gcRunning || gcRetryingSend[u.filename] ? ' disabled' : '') +
                ' aria-label="Retry send ' + escHtml(u.filename) + ' to Merge Feeders" title="The zip is safe in the runner downloads folder — this only re-sends it, it never re-runs the export">' +
                (gcRetryingSend[u.filename] ? '⏳ ' : '↻ ') + 'Retry send</button></li>';
        });
        h += '</ul></div>';
        return h;
    }

    /** Full inner HTML of the block (rendered into #gcHost when expanded). */
    function gcBlockHtml() {
        var dis = gcRunning ? ' disabled' : '';
        var runnerLine = gcConfig.mockMode
            ? 'Mock mode — no real login'
            : gcRunnerOnline === null
                ? 'Checking runner…'
                : gcRunnerOnline
                    ? 'Runner online' + (gcRunnerVersion ? ' · ' + gcRunnerVersion : ' · version unknown — restart the runner to pick up the latest version') + (gcRunnerPlaywright === false ? ' (Playwright not installed — run npm run giscloud:install)' : '')
                    : 'Runner offline — start it with npm run giscloud';
        var runnerColor = gcConfig.mockMode ? '#7c3aed' : gcRunnerOnline ? '#16a34a' : '#dc2626';
        var sel = gcSelectedJobs().length;
        var h = '<div class="mt-4 rounded-lg border border-gray-200 bg-gray-50 p-4">' +
            '<div class="flex items-center justify-between flex-wrap gap-2 mb-2">' +
            '<h3 class="text-base font-semibold text-gray-800">☁️ GISCloud automation</h3>' +
            '<span class="text-xs font-bold" style="color:' + runnerColor + '">' + escHtml(runnerLine) + '</span></div>' +
            '<p class="mb-3 text-sm text-gray-500">Pull layers straight from GISCloud instead of exporting them by hand. The runner logs in with the details below, opens each project under <b>Maps shared with me</b> in its own tab, exports the layer you named, and sends the download into the <b>Merge Feeders tool</b> in this same card — the merge runs there first, and only the merged files go into the Dashboard\u2019s <b>Upload Data Files</b> boxes, so you can continue with report generation without switching sections. The browser window is yours to click — if you click a layer, Export Layer, CSV or the download link ahead of the automation, it carries on from there. No API key is needed; this drives the real viewer with Playwright.</p>';
        if (gcRunnerOnline === false) {
            h += '<p class="mb-3 rounded-md bg-red-50 p-3 text-sm text-red-700"><b>The GISCloud runner is not running.</b> It is a separate program — installing Chromium (<code>npm run giscloud:install</code>) does <b>not</b> start it, and starting the app does not start it either. Open <b>two terminals</b> in the app folder:<br>' +
                'Terminal 1 (keep open): <code>npm run giscloud</code> — you should see <code>GISCloud runner listening on http://localhost:8787</code><br>' +
                'Terminal 2: <code>npm run dev</code> — then press <b>Check runner</b> below.<br>' +
                'Or, on Windows, double-click <code>start-all.bat</code> in the app folder — it opens both for you.</p>';
        }
        h += '<div class="grid gap-3 md:grid-cols-2">' +
            '<label class="block text-sm font-bold text-gray-700">GISCloud email<input type="email" autocomplete="username" placeholder="you@example.com" class="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-normal bg-white" value="' + escHtml(gcConfig.email) + '"' + dis + ' oninput="giscloudConfigInput(\'email\', this)" onchange="giscloudPersistConfig()"></label>' +
            '<label class="block text-sm font-bold text-gray-700">GISCloud password<span class="relative block"><input type="' + (gcShowPassword ? 'text' : 'password') + '" autocomplete="current-password" placeholder="Your GISCloud password" class="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-normal bg-white" value="' + escHtml(gcPassword) + '"' + dis + ' oninput="giscloudPasswordInput(this)">' +
            '<button type="button" aria-label="' + (gcShowPassword ? 'Hide password' : 'Show password') + '" class="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500" onclick="giscloudTogglePassword()">' + (gcShowPassword ? '🙈' : '👁') + '</button></span></label>' +
            '<label class="block text-sm font-bold text-gray-700">GISCloud URL<input type="text" class="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-normal bg-white" value="' + escHtml(gcConfig.baseUrl) + '"' + dis + ' oninput="giscloudConfigInput(\'baseUrl\', this)" onchange="giscloudPersistConfig()"></label>' +
            '<label class="block text-sm font-bold text-gray-700">Runner URL<input type="text" placeholder="http://localhost:8787" class="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg text-sm font-normal bg-white" value="' + escHtml(gcConfig.runnerUrl) + '"' + dis + ' oninput="giscloudConfigInput(\'runnerUrl\', this)" onchange="giscloudPersistConfig()"></label>' +
            '</div>' +
            '<div class="mt-3 flex flex-wrap items-center gap-4 text-sm text-gray-700">' +
            '<label class="flex items-center gap-2"><input type="checkbox"' + (gcConfig.mockMode ? ' checked' : '') + dis + ' onchange="giscloudConfigCheck(\'mockMode\', this)"> Mock / Dry-run mode (test without GISCloud login)</label>' +
            '<label class="flex items-center gap-2"><input type="checkbox"' + (gcConfig.headed ? ' checked' : '') + dis + ' onchange="giscloudConfigCheck(\'headed\', this)"> Show the browser window (headed, for debugging)</label>' +
            '<label class="flex items-center gap-2" title="Stored in this browser\'s localStorage only. Off by default."><input type="checkbox"' + (gcConfig.rememberLogin ? ' checked' : '') + dis + ' onchange="giscloudConfigCheck(\'rememberLogin\', this)"> Remember login on this device</label>' +
            '<button type="button" class="text-xs font-medium px-2 py-1 rounded-lg text-gray-600 hover:bg-gray-100"' + dis + ' onclick="giscloudClearSavedLogin()">Clear saved login</button></div>' +
            '<h3 class="mb-2 mt-5 text-sm font-bold uppercase tracking-wide text-gray-700">Jobs</h3>' +
            '<p class="mb-2 text-xs text-gray-500">Tick the jobs to run with <b>Run selected</b>, or press <b>Download</b> beside one job to run just that job — all jobs are ticked by default, so Run selected with everything ticked runs them all.</p>' +
            '<div class="overflow-x-auto bg-white rounded-lg border border-gray-200"><table class="w-full text-sm"><thead class="text-left text-xs uppercase text-gray-500"><tr>' +
            '<th class="p-2" aria-label="Tick to include in Run selected"></th><th class="p-2">Project (exact name)</th><th class="p-2">Layer (exact name)</th><th class="p-2">File type</th><th class="p-2">Dashboard box</th><th class="p-2">Output folder</th><th class="p-2"></th></tr></thead><tbody>';
        gcJobs.forEach(function (job) { h += gcJobRowHtml(job); });
        h += '</tbody></table></div>' +
            '<div class="mt-2"><button type="button" class="text-sm font-medium px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' + dis + ' onclick="giscloudAddJob()">＋ Add job</button></div>' +
            '<div class="mt-4 flex flex-wrap gap-2">' +
            '<button type="button" class="text-sm font-medium px-4 py-2 rounded-lg bg-blue-600 text-white hover:bg-blue-700"' + dis + ' onclick="giscloudStartRun(false)">' + (gcRunning ? '⏳ ' : '▶ ') + 'Run automation (' + gcJobs.length + ' job' + (gcJobs.length === 1 ? '' : 's') + ')</button>' +
            '<button type="button" class="text-sm font-medium px-4 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' + (gcRunning || sel === 0 ? ' disabled' : '') + ' onclick="giscloudRunSelected()">' + (gcRunning ? '⏳ ' : '▶ ') + 'Run selected (' + sel + ')</button>' +
            '<button type="button" class="text-xs font-medium px-3 py-2 rounded-lg text-gray-600 hover:bg-gray-100"' + (gcRunning || sel === gcJobs.length ? ' disabled' : '') + ' onclick="giscloudSelectAll(true)">Select all</button>' +
            '<button type="button" class="text-xs font-medium px-3 py-2 rounded-lg text-gray-600 hover:bg-gray-100"' + (gcRunning || sel === 0 ? ' disabled' : '') + ' onclick="giscloudSelectAll(false)">Clear</button>' +
            '<button type="button" class="text-sm font-medium px-3 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' + (gcRunning || gcConfig.mockMode ? ' disabled' : '') + ' onclick="giscloudStartRun(true)">' + (gcTestingLogin ? '⏳ ' : '') + 'Test login only</button>' +
            '<button type="button" class="text-sm font-medium px-3 py-2 rounded-lg border border-gray-300 text-gray-700 hover:bg-gray-100"' + (gcRunning || gcCheckingRunner ? ' disabled' : '') + ' onclick="giscloudCheckRunner()">' + (gcCheckingRunner ? '⏳ Checking runner…' : '↻ Check runner') + '</button></div>';
        if (gcRunning) {
            h += '<p class="mt-2 text-xs font-bold" style="color:#2563eb">Run in progress… Run, Run selected, Download, Retry and Test login are disabled until it finishes. The two project tabs export side by side, and downloads save in the background while the next layer in the same project is exported — a big file no longer blocks the rest.</p>';
        }
        h += gcRunHtml();
        h += '<div id="gcLogWrap">' + gcLogHtml() + '</div>';
        h += gcAttachedHtml();
        h += '</div>';
        return h;
    }

    /** Re-render the whole block body (only when it is expanded and admin). */
    function gcRender() {
        if (!gcAdmin || gcCollapsed) { gcRenderSummary(); return; }
        var host = document.getElementById('gcHost');
        if (!host) return;
        host.innerHTML = gcBlockHtml();
        var pre = document.getElementById('gcLogPre');
        if (pre) pre.scrollTop = pre.scrollHeight;
        gcRenderSummary();
    }

    /** Re-render just the run-log section (cheap, keeps focus elsewhere). */
    function gcRenderLog() {
        var wrap = document.getElementById('gcLogWrap');
        if (!wrap) return;
        wrap.innerHTML = gcLogHtml();
        var pre = document.getElementById('gcLogPre');
        if (pre) pre.scrollTop = pre.scrollHeight;
    }

    /* ---------- Toggle + admin gating ---------- */

    function gcApplyCollapsed() {
        var host = document.getElementById('gcHost');
        var btn = document.getElementById('gcToggleBtn');
        var sum = document.getElementById('gcSummary');
        if (!host || !btn || !sum) return;
        if (gcCollapsed) {
            host.style.display = 'none';
            sum.style.display = '';
            btn.textContent = '☁️ GISCloud automation ▸';
            gcRenderSummary();
        } else {
            host.style.display = 'block';
            sum.style.display = 'none';
            btn.textContent = '☁️ GISCloud automation ▾';
            if (!gcRendered) { gcRendered = true; gcRender(); }
            else gcRender();
        }
    }

    /** Show / hide the block. Called from the header button (inline onclick). */
    function giscloudToggle() {
        if (!gcAdmin) return;
        gcCollapsed = !gcCollapsed;
        saveCollapsed(gcCollapsed);
        gcApplyCollapsed();
    }

    /** First admin-only data load: saved files, saved login, silent runner check. */
    function gcInitData() {
        var saved = loadSavedCredentials();
        if (saved) {
            gcPassword = saved.password;
            gcConfig.email = saved.email;
            gcConfig.rememberLogin = true;
        }
        listStoredFiles().then(function (files) { gcAttached = files; if (gcRendered && !gcCollapsed) gcRender(); }).catch(function () { gcAttached = []; });
        void gcCheckRunner({ silent: true });
    }

    /**
     * Admin gating — the page's mode functions call this (like
     * clockInApplyMode): true in Admin Mode, false for supervisors,
     * public viewers and signed-out. When it is not admin the button,
     * the summary and the block itself are all hidden, so there is no
     * trace of the automation anywhere in the card.
     */
    function giscloudApplyMode(isAdmin) {
        gcAdmin = !!isAdmin;
        var btn = document.getElementById('gcToggleBtn');
        var sum = document.getElementById('gcSummary');
        var host = document.getElementById('gcHost');
        if (!btn || !sum || !host) return;
        if (!gcAdmin) {
            btn.style.display = 'none';
            sum.style.display = 'none';
            host.style.display = 'none';
            return;
        }
        btn.style.display = '';
        gcApplyCollapsed();
        if (!gcInitDone) { gcInitDone = true; gcInitData(); }
    }

    function gcShowStatus(msg, type) {
        try { if (typeof showStatus === 'function') showStatus(msg, type || 'info'); } catch (e) { /* ignore */ }
    }

    /* ---------- Runner calls ---------- */

    function gcFetchWithTimeout(url, init, ms) {
        ms = ms || 8000;
        if (typeof fetch === 'undefined' || typeof AbortController === 'undefined') {
            return Promise.reject(new Error('fetch is not available in this browser'));
        }
        var ctrl = new AbortController();
        var t = setTimeout(function () { ctrl.abort(); }, ms);
        var opts = Object.assign({}, init || {}, { signal: ctrl.signal });
        return fetch(url, opts).finally(function () { clearTimeout(t); });
    }

    function gcRunnerBase() {
        return String(gcConfig.runnerUrl || RUNNER_DEFAULT_URL).replace(/\/$/, '');
    }

    /**
     * Check the runner and REPORT the result — returns true when the
     * runner answers /health. Callers must use the returned value, not
     * the gcRunnerOnline variable (which only updates on re-render).
     */
    function gcCheckRunner(opts) {
        opts = opts || {};
        gcCheckingRunner = true;
        if (gcRendered && !gcCollapsed) gcRender();
        return gcFetchWithTimeout(gcRunnerBase() + '/health', {}, 5000).then(function (res) {
            if (!res.ok) throw new Error('runner returned ' + res.status);
            return res.json();
        }).then(function (data) {
            gcRunnerOnline = true;
            gcRunnerPlaywright = data.playwright != null ? data.playwright : null;
            gcRunnerVersion = typeof data.version === 'string' && data.version ? data.version : null;
            if (!opts.silent) {
                gcShowStatus(
                    gcRunnerPlaywright === false
                        ? 'Runner online at ' + gcRunnerBase() + ', but Playwright/Chromium is missing — run npm run giscloud:install.'
                        : 'Runner online at ' + gcRunnerBase() + ' (Playwright ready)' + (gcRunnerVersion ? ' · ' + gcRunnerVersion : ' · version unknown — restart the runner to pick up the latest version'),
                    gcRunnerPlaywright === false ? 'error' : 'success');
            }
            return true;
        }).catch(function (e) {
            gcRunnerOnline = false;
            gcRunnerPlaywright = null;
            gcRunnerVersion = null;
            if (!opts.silent) {
                gcShowStatus('Could not reach the GISCloud runner at ' + gcRunnerBase() + '/health (' + (e instanceof Error ? e.message : 'connection failed') + '). ' + RUNNER_OFFLINE_MSG, 'error');
            }
            return false;
        }).finally(function () {
            gcCheckingRunner = false;
            gcRenderSummary();
            if (gcRendered && !gcCollapsed) gcRender();
        });
    }

    function gcSetJobStatus(id, status, extra) {
        if (!gcRun) return;
        gcRun.jobs = gcRun.jobs.map(function (r) {
            return r.jobId === id ? Object.assign({}, r, { status: status }, extra || {}) : r;
        });
    }

    /**
     * Send an already-stored file into the Merge Feeders tool in this
     * SAME page (v18.4 — merge first, then attach). The raw export goes
     * to the tool's Step 1; the merged output is what lands in the
     * Dashboard upload boxes, via the tool's own attach. Never straight
     * into an upload box. Only CSV files can go into the tool (it reads
     * .zip files); SHP/KML/GPX/DXF stay in the runner's downloads
     * folder. Resolves true once the tool has loaded the file.
     */
    function gcSendToMergeTool(stored, job) {
        if (stored.format !== 'CSV') return Promise.resolve(false);
        return gcZipBlobFor(stored, job).then(function (blob) {
            if (!blob) return false;
            var file = blob instanceof File ? blob : new File([blob], stored.filename, { type: 'application/zip' });
            gcSetDashboardStatus(stored.filename, 'sent', 'Sent to Merge Feeders tool…');
            gcAppendLog('Merge Feeders: sending ' + stored.filename + ' to the Merge Feeders tool — run the merge there, then attach the merged files to Data Upload.');
            return new Promise(function (resolve) {
                if (typeof window.giscloudLoadIntoMergeTool !== 'function') {
                    gcAppendLog('Merge Feeders: the tool loader is not on this page — ' + stored.filename + ' is in the list below; open the Merge Feeders tool and pick it from the runner downloads folder.');
                    resolve(false);
                    return;
                }
                window.giscloudLoadIntoMergeTool(file, stored.filename, function (err, files) {
                    if (err) {
                        gcSetDashboardStatus(stored.filename, 'failed', err);
                        gcAppendLog('Merge Feeders: could not load ' + stored.filename + ' into the tool — ' + err);
                        gcRender();
                        resolve(false);
                    } else {
                        gcSetDashboardStatus(stored.filename, 'merge', 'In Merge Feeders tool (' + files + ' file(s) loaded) — run the merge, then attach');
                        gcAppendLog('Merge Feeders: ' + stored.filename + ' is loaded in the tool (' + files + ' file(s) in Step 1). Run the merge there, then attach the merged files to Data Upload.');
                        gcRender();
                        resolve(true);
                    }
                });
            });
        });
    }

    function gcZipBlobFor(stored, job) {
        if (stored.blob) return Promise.resolve(stored.blob);
        return makeZip(stored.text, innerCsvFilename(job.layer)).catch(function () { return null; });
    }

    /**
     * Attach one downloaded file: (1) browser store (IndexedDB),
     * (2) Upload history (best-effort), and (3) the Merge Feeders
     * tool in this same card, via the direct hand-off above.
     */
    function gcAttachFile(job, filename, text, zipBlob) {
        var rows = job.format === 'CSV' ? countCsvRows(text) : 0;
        var size = zipBlob ? zipBlob.size : new Blob([text]).size;
        var stored = {
            filename: filename, project: job.project, layer: job.layer, format: job.format,
            createdAt: new Date().toISOString(), size: size, rows: rows, text: text, blob: zipBlob
        };
        return saveStoredFile(stored).then(function (where) {
            try {
                logUploadHistory({
                    kind: 'giscloud', filename: filename, rows_read: rows, rows_with_dt: 0, saved: rows,
                    users: 0, dts: 0, feeders: 0, date_from: null, date_to: null,
                    note: 'GISCloud · ' + job.project + ' · ' + job.layer + ' · ' + job.format + (where === 'too-large' ? ' · kept on the runner only (over 10 MB)' : '')
                });
            } catch (e) { gcAppendLog('Upload history: could not write the log row (are you signed in?). The file is still attached below and in the Merge Feeders tool.'); }
            gcAttached = [stored].concat(gcAttached.filter(function (f) { return f.filename !== filename; }));
            void gcSendToMergeTool(stored, job);
            return { rows: rows, where: where };
        });
    }

    /** Mock run done entirely in the browser — no runner, no credentials needed. */
    function gcRunMockInBrowser(jobsToRun, opts) {
        opts = opts || {};
        var runId = uid();
        var results = jobsToRun.map(function (j) {
            return { jobId: j.id, project: j.project, layer: j.layer, format: j.format, status: 'queued' };
        });
        if (opts.retry) {
            if (gcRun) {
                gcRun.state = 'running';
                gcRun.jobs = mergeJobResults(gcRun.jobs, results);
            } else {
                gcRun = { id: runId, state: 'running', mode: 'mock', testLoginOnly: false, startedAt: new Date().toISOString(), jobs: results, files: [], log: [] };
            }
            gcAppendLog('Retrying ' + jobsToRun.length + ' job(s) in mock mode — generating sample CSVs in the browser.');
        } else {
            gcRun = { id: runId, state: 'running', mode: 'mock', testLoginOnly: false, startedAt: new Date().toISOString(), jobs: results, files: [], log: [] };
            gcAppendLog('Mock / dry-run mode — generating sample CSVs in the browser (no GISCloud login).');
        }
        gcRender();
        // One timestamp for the whole run, shared by every file name.
        var filenames = buildRunFilenames(jobsToRun);
        var chain = Promise.resolve();
        jobsToRun.forEach(function (job) {
            chain = chain.then(function () {
                gcSetJobStatus(job.id, 'logging-in');
                gcAppendLog('[' + job.project + ' / ' + job.layer + '] mock: skipping login');
                gcRender();
                return new Promise(function (r) { setTimeout(r, MOCK_STEP_MS); });
            }).then(function () {
                gcSetJobStatus(job.id, 'opening-project');
                gcRender();
                return new Promise(function (r) { setTimeout(r, MOCK_STEP_MS); });
            }).then(function () {
                gcSetJobStatus(job.id, 'finding-layer');
                gcRender();
                return new Promise(function (r) { setTimeout(r, MOCK_STEP_MS); });
            }).then(function () {
                gcSetJobStatus(job.id, 'exporting');
                gcRender();
                var filename = filenames[job.id];
                var text = mockCsvForJob(job);
                return makeZip(text, innerCsvFilename(job.layer)).then(function (zipBlob) {
                    return gcAttachFile(job, filename, text, zipBlob).then(function (res) {
                        gcSetJobStatus(job.id, 'downloaded', { filename: filename, rows: res.rows });
                        if (gcRun) gcRun.files.push({ filename: filename, size: zipBlob.size, rows: res.rows });
                        gcAppendLog('[' + job.project + ' / ' + job.layer + '] mock file attached: ' + filename + ' (' + res.rows + ' rows)');
                        gcRender();
                    });
                });
            });
        });
        return chain.then(function () {
            if (gcRun) { gcRun.state = 'done'; gcRun.finishedAt = new Date().toISOString(); }
            if (opts.retry) {
                if (opts.action === 'download') {
                    gcAppendLog('Download finished — the file is in the Merge Feeders tool and in Upload history. Open the Merge Feeders tool in this card, run the merge, then attach the merged files to Data Upload.');
                    gcShowStatus('Download finished — sample file sent to the Merge Feeders tool.', 'success');
                } else {
                    gcAppendLog('Mock retry finished — retried files are in the Merge Feeders tool and in Upload history. Open the Merge Feeders tool in this card, run the merge, then attach the merged files to Data Upload.');
                    gcShowStatus('Mock retry finished — sample files sent to the Merge Feeders tool.', 'success');
                }
            } else {
                gcAppendLog('Mock run finished — files are in the Merge Feeders tool and in Upload history. Open the Merge Feeders tool in this card, run the merge, then attach the merged files to Data Upload.');
                gcShowStatus('Mock run finished — sample files sent to the Merge Feeders tool.', 'success');
            }
            gcRender();
        });
    }

    /**
     * Fetch one downloaded file from the runner and hand it to the Merge
     * Feeders tool — up to 3 attempts, a few seconds apart. The runner
     * sometimes drops the first fetch right after a big download
     * ("Failed to fetch"), and one failure used to silently lose the
     * file. Resolves null on success, or the last error when all
     * attempts fail. A file that gets through also drops out of the
     * unsent list, if it was there.
     */
    function gcSendDownloadedFile(job, src) {
        if (!job.filename) return Promise.resolve('no filename');
        var lastError = '';
        var attempt = function (n) {
            return gcFetchWithTimeout(gcRunnerBase() + '/api/giscloud/downloads/' + encodeURIComponent(job.filename), {}, 30000).then(function (fileRes) {
                if (!fileRes.ok) throw new Error('runner returned ' + fileRes.status);
                return fileRes.blob();
            }).then(function (zipBlob) {
                return extractCsvFromZip(zipBlob).then(function (text) {
                    return gcAttachFile(src, job.filename, text, zipBlob);
                });
            }).then(function () {
                gcUnsentFiles = gcUnsentFiles.filter(function (u) { return u.filename !== job.filename; });
                return null;
            }).catch(function (e) {
                lastError = e instanceof Error ? e.message : String(e);
                if (n < 3) {
                    gcAppendLog('[' + job.project + ' / ' + job.layer + '] could not fetch ' + job.filename + ' (' + lastError + ') — retrying (' + n + '/3)…');
                    return new Promise(function (r) { setTimeout(r, 3000); }).then(function () { return attempt(n + 1); });
                }
                return lastError;
            });
        };
        return attempt(1);
    }

    /**
     * Poll GET /runs/:id until the run finishes. Resolves with the final
     * run (or null when a retry gives up because the runner stopped
     * answering). For a retry the polled run holds only the retried
     * jobs, so its results are merged into the run already on screen
     * instead of replacing it.
     */
    function gcPollRun(runId, opts) {
        opts = opts || {};
        return new Promise(function (resolve) {
            if (gcPollTimer != null) window.clearInterval(gcPollTimer);
            var appendedLogLines = 0;
            var consecutiveErrors = 0;
            var stop = function () {
                if (gcPollTimer != null) window.clearInterval(gcPollTimer);
                gcPollTimer = null;
            };
            gcPollTimer = window.setInterval(function () {
                gcFetchWithTimeout(gcRunnerBase() + '/api/giscloud/runs/' + runId, {}, 8000).then(function (res) {
                    if (!res.ok) {
                        consecutiveErrors++;
                        if (opts.retry && consecutiveErrors >= 10) {
                            stop();
                            gcRunning = false;
                            gcTestingLogin = false;
                            var stoppedMsg = opts.action === 'download'
                                ? 'Runner stopped responding — try the download again.'
                                : 'Runner stopped responding — try the retry again.';
                            if (gcRun) {
                                gcRun.state = 'done';
                                gcRun.jobs = gcRun.jobs.map(function (r) {
                                    return (r.status === 'queued' || r.status === 'logging-in' || r.status === 'opening-project' || r.status === 'finding-layer' || r.status === 'exporting' || r.status === 'downloading')
                                        ? Object.assign({}, r, { status: 'failed', error: stoppedMsg }) : r;
                                });
                            }
                            if (opts.action === 'download') {
                                gcAppendLog('Download stopped — the runner stopped responding. Start the runner and try the download again.');
                                gcShowStatus('Download stopped — the runner stopped responding.', 'error');
                            } else {
                                gcAppendLog('Retry stopped — the runner stopped responding. Start the runner and retry the failed jobs again.');
                                gcShowStatus('Retry stopped — the runner stopped responding.', 'error');
                            }
                            gcRender();
                            resolve(null);
                        }
                        return;
                    }
                    consecutiveErrors = 0;
                    return res.json().then(function (data) {
                        if (opts.retry) {
                            if (gcRun) {
                                gcRun.state = 'running';
                                gcRun.jobs = mergeJobResults(gcRun.jobs, data.jobs);
                                gcRun.files = gcRun.files.concat(data.files.filter(function (f) { return !gcRun.files.some(function (p) { return p.filename === f.filename; }); }));
                            } else {
                                /* v15: a single-job Download can be the first
                                   action on a fresh block — there is no run on
                                   screen yet, so the polled run becomes the
                                   run on screen instead of being dropped. */
                                gcRun = Object.assign({}, data, { state: 'running' });
                            }
                            var newLines = data.log.slice(appendedLogLines);
                            appendedLogLines = data.log.length;
                            newLines.forEach(function (l) { gcLogLines.push(new Date(l.t).toLocaleTimeString() + ' — ' + l.msg); });
                            if (gcRendered && !gcCollapsed) gcRenderLog();
                        } else {
                            gcRun = data;
                            gcLogLines = data.log.map(function (l) { return new Date(l.t).toLocaleTimeString() + ' — ' + l.msg; });
                        }
                        gcRenderSummary();
                        if (gcRendered && !gcCollapsed) gcRender();
                        if (data.state !== 'running') {
                            stop();
                            gcRunning = false;
                            gcTestingLogin = false;
                            if (data.testLoginOnly) {
                                if (data.state === 'done') gcShowStatus('GISCloud login works.', 'success');
                                else gcShowStatus(data.error || 'Login failed — see the run log.', 'error');
                                gcRender();
                                resolve(data);
                                return;
                            }
                            /* Attach every downloaded file (fetch it from
                               the runner, then hand it to the Merge Feeders
                               tool). A fetch that fails is retried, and a
                               file that still cannot be sent stays listed
                               below with a "Retry send" button — it is
                               never silently dropped, and the summary below
                               counts only the files that actually got into
                               the tool. */
                            var downloadedJobs = data.jobs.filter(function (j) { return j.status === 'downloaded' && j.filename; });
                            var chain = Promise.resolve({ attachedCount: 0, failedSends: [] });
                            downloadedJobs.forEach(function (job) {
                                chain = chain.then(function (acc) {
                                    var src = null;
                                    gcJobs.forEach(function (j) { if (j.id === job.jobId) src = j; });
                                    if (!src) src = { project: job.project, layer: job.layer, format: job.format, outputFolder: '', id: job.jobId };
                                    return gcSendDownloadedFile(job, src).then(function (error) {
                                        if (error) {
                                            acc.failedSends.push({ filename: job.filename, project: job.project, layer: job.layer, format: job.format, error: error });
                                            gcAppendLog('[' + job.project + ' / ' + job.layer + '] could not attach ' + job.filename + ': ' + error + ' (after 3 attempts — the zip is safe in the runner downloads folder).');
                                        } else {
                                            acc.attachedCount++;
                                        }
                                        return acc;
                                    });
                                });
                            });
                            chain.then(function (acc) {
                                if (acc.failedSends.length) {
                                    gcUnsentFiles = gcUnsentFiles.filter(function (u) { return !acc.failedSends.some(function (f) { return f.filename === u.filename; }); }).concat(acc.failedSends);
                                }
                                if (acc.attachedCount) gcShowStatus('Sent ' + acc.attachedCount + ' GISCloud file(s) to the Merge Feeders tool.', 'success');
                                if (acc.failedSends.length) {
                                    var names = acc.failedSends.map(function (f) { return f.filename; }).join(', ');
                                    gcShowStatus(acc.attachedCount + ' of ' + downloadedJobs.length + ' file(s) sent to the Merge Feeders tool — ' + names + ' could not be sent. Press Retry send beside it below.', 'error');
                                    gcAppendLog(acc.attachedCount + ' of ' + downloadedJobs.length + ' downloaded file(s) are in the Merge Feeders tool — ' + names + ' could not be sent, press Retry send beside it in the list below.');
                                } else if (acc.attachedCount) {
                                    gcAppendLog('All ' + acc.attachedCount + ' downloaded file(s) are in the Merge Feeders tool — open it in this card, run the merge, then attach the merged files to the Data Upload boxes.');
                                }
                                if (opts.retry) {
                                    if (gcRun) {
                                        gcRun.state = data.state;
                                        gcRun.finishedAt = data.finishedAt || new Date().toISOString();
                                        if (data.error !== undefined) gcRun.error = data.error;
                                        else delete gcRun.error;
                                    }
                                    var stillFailed = data.jobs.filter(function (j) { return j.status === 'failed'; });
                                    if (opts.action === 'download') {
                                        if (stillFailed.length) gcShowStatus('Download finished — that job failed. See the run log.', 'error');
                                        else if (data.jobs.length) gcShowStatus('Download finished — ' + data.jobs[0].layer + ' downloaded.', 'success');
                                    } else if (stillFailed.length) gcShowStatus('Retry finished — ' + stillFailed.length + ' job(s) still failing. See the run log.', 'error');
                                    else if (data.jobs.length) gcShowStatus('Retry finished — the failed job(s) downloaded.', 'success');
                                } else if (data.jobs.some(function (j) { return j.status === 'failed'; })) {
                                    gcShowStatus('GISCloud run finished with failures — see the run log.', 'error');
                                }
                                gcRender();
                                resolve(data);
                            });
                        }
                    });
                }).catch(function () { /* keep polling; a transient runner hiccup shouldn't kill the run */ });
            }, 1000);
        });
    }

    /**
     * Run jobs through the runner (or the browser mock when the runner is
     * down and mock mode is on) and wait until the run finishes. A retry
     * just passes fewer jobs — the runner endpoint already accepts any
     * subset of jobs.
     */
    function gcExecuteJobs(jobsToRun, opts) {
        opts = opts || {};
        var testLoginOnly = !!opts.testLoginOnly;
        // Mock mode: prefer the runner (tests the server too); fall back
        // to a browser-only mock when the runner isn't running.
        if (gcConfig.mockMode && !testLoginOnly) {
            return gcCheckRunner({ silent: true }).then(function (online) {
                if (!online) {
                    gcRunning = true;
                    gcRender();
                    return gcRunMockInBrowser(jobsToRun, { retry: opts.retry, action: opts.action }).finally(function () {
                        gcRunning = false;
                        gcRender();
                    });
                }
                return gcExecuteJobsLive(jobsToRun, opts);
            });
        }
        return gcCheckRunner({ silent: true }).then(function (online) {
            if (!online) {
                gcAppendLog('Could not start: ' + RUNNER_OFFLINE_MSG);
                gcShowStatus(RUNNER_OFFLINE_MSG, 'error');
                return;
            }
            return gcExecuteJobsLive(jobsToRun, opts);
        });
    }

    function gcExecuteJobsLive(jobsToRun, opts) {
        opts = opts || {};
        var testLoginOnly = !!opts.testLoginOnly;
        gcRunning = true;
        if (testLoginOnly) gcTestingLogin = true;
        gcAppendLog(
            testLoginOnly
                ? 'Testing login only — no projects will be opened.'
                : opts.retry
                    ? opts.action === 'download'
                        ? 'Downloading 1 job (' + (gcConfig.mockMode ? 'mock' : 'live') + ' mode) — one job only.'
                        : 'Retrying ' + jobsToRun.length + ' job(s) (' + (gcConfig.mockMode ? 'mock' : 'live') + ' mode, one at a time).'
                    : 'Starting GISCloud run (' + (gcConfig.mockMode ? 'mock' : 'live') + ' mode, ' + jobsToRun.length + ' job(s), one at a time).');
        gcRender();
        return gcFetchWithTimeout(gcRunnerBase() + '/api/giscloud/run', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                baseUrl: gcConfig.baseUrl,
                runnerUrl: gcConfig.runnerUrl,
                email: String(gcConfig.email || '').trim(),
                /* The password is sent only to the local runner (localhost)
                   and is never logged or stored by it. */
                password: gcPassword,
                jobs: jobsToRun,
                mock: gcConfig.mockMode,
                headed: gcConfig.headed,
                testLoginOnly: testLoginOnly
            })
        }, 10000).then(function (res) {
            // v11 — the runner refuses a second live run while one is in
            // progress (409, with the in-progress run's id): follow the run
            // that is already going instead of starting another.
            if (res.status === 409) {
                return res.json().catch(function () { return {}; }).then(function (data) {
                    var msg = data.error || 'A GISCloud run is already in progress — wait for it to finish before starting another.';
                    gcAppendLog(msg);
                    gcShowStatus(msg, 'error');
                    var inProgressId = data.inProgressRunId || data.runId;
                    if (inProgressId) {
                        gcAppendLog('Following the run already in progress (' + inProgressId + ')…');
                        return gcPollRun(inProgressId, { retry: opts.retry, action: opts.action });
                    }
                    gcRunning = false;
                    gcTestingLogin = false;
                    gcRender();
                });
            }
            if (!res.ok) {
                return res.json().catch(function () { return {}; }).then(function (data) {
                    throw new Error(data.error || ('Runner returned ' + res.status + '.'));
                });
            }
            return res.json().then(function (data) {
                return gcPollRun(data.runId, { retry: opts.retry, action: opts.action });
            });
        }).catch(function (e) {
            gcRunning = false;
            gcTestingLogin = false;
            var msg = e instanceof Error ? e.message : String(e);
            gcAppendLog('Could not start the run: ' + msg);
            if (/failed to fetch|networkerror|load failed|aborted/i.test(msg)) {
                gcAppendLog(RUNNER_OFFLINE_MSG);
                gcShowStatus(RUNNER_OFFLINE_MSG, 'error');
            } else {
                gcShowStatus('Could not start the run: ' + msg, 'error');
            }
            gcRender();
        });
    }

    /**
     * Run a fresh run (log and run on screen are cleared first) for the
     * given jobs — all of them for "Run automation", only the ticked ones
     * for "Run selected" (v15).
     */
    function gcStartRun(testLoginOnly, jobsToRun) {
        jobsToRun = jobsToRun || gcJobs;
        // v11: never start a second run from this tab while one is running.
        if (gcRunning) return Promise.resolve();
        var jobErrors = testLoginOnly ? [] : validateJobs(jobsToRun);
        if (jobErrors.length) {
            jobErrors.forEach(function (e) { gcShowStatus(e, 'error'); });
            return Promise.resolve();
        }
        if (!gcConfig.mockMode && (!String(gcConfig.email || '').trim() || !gcPassword)) {
            gcShowStatus('Enter your GISCloud email and password (or turn on Mock mode to test without them).', 'error');
            return Promise.resolve();
        }
        if (gcConfig.rememberLogin && String(gcConfig.email || '').trim() && gcPassword) saveCredentials(String(gcConfig.email).trim(), gcPassword);
        if (!gcConfig.rememberLogin) clearSavedCredentials();
        gcLogLines = [];
        gcRun = null;
        return gcExecuteJobs(jobsToRun, { retry: false, testLoginOnly: testLoginOnly });
    }

    function gcRunSelected() {
        if (gcRunning) return Promise.resolve();
        var sel = gcSelectedJobs();
        if (!sel.length) return Promise.resolve();
        return gcStartRun(false, sel);
    }

    /**
     * Re-send one file that downloaded fine but never reached the Merge
     * Feeders tool — same fetch-with-retries path as the run's own
     * attach step. The zip is still in the runner downloads folder, so
     * this never re-runs the GISCloud export.
     */
    function gcRetrySend(entry) {
        if (gcRunning || gcRetryingSend[entry.filename]) return Promise.resolve();
        gcRetryingSend[entry.filename] = true;
        gcAppendLog('Retrying send of ' + entry.filename + ' to the Merge Feeders tool…');
        gcRender();
        var src = null;
        gcJobs.forEach(function (j) { if (j.project === entry.project && j.layer === entry.layer) src = j; });
        if (!src) src = { project: entry.project, layer: entry.layer, format: entry.format, outputFolder: '', id: '' };
        return gcSendDownloadedFile(
            { jobId: src.id, project: entry.project, layer: entry.layer, format: entry.format, status: 'downloaded', filename: entry.filename },
            src
        ).then(function (error) {
            if (error) {
                gcUnsentFiles = gcUnsentFiles.map(function (u) { return u.filename === entry.filename ? Object.assign({}, u, { error: error }) : u; });
                gcAppendLog('[' + entry.project + ' / ' + entry.layer + '] still could not send ' + entry.filename + ': ' + error + ' — the zip is safe in the runner downloads folder.');
                gcShowStatus('Still could not send ' + entry.filename + ' — it is safe in the runner downloads folder.', 'error');
            } else {
                gcAppendLog(entry.filename + ' is in the Merge Feeders tool now.');
                gcShowStatus(entry.filename + ' sent to the Merge Feeders tool.', 'success');
            }
        }).finally(function () {
            delete gcRetryingSend[entry.filename];
            gcRender();
        });
    }

    /**
     * Download one job only, right now, through the same run path — the
     * runner opens the project and exports just that layer. The result
     * updates in place; the other jobs' results are untouched.
     */
    function gcDownloadJob(job) {
        if (gcRunning || gcRetryingJobId !== null || gcDownloadingJobId !== null) return Promise.resolve();
        var jobErrors = validateJobs([job]);
        if (jobErrors.length) {
            jobErrors.forEach(function (e) { gcShowStatus(e, 'error'); });
            return Promise.resolve();
        }
        if (!gcConfig.mockMode && (!String(gcConfig.email || '').trim() || !gcPassword)) {
            gcShowStatus('Enter your GISCloud email and password (or turn on Mock mode to test without them).', 'error');
            return Promise.resolve();
        }
        gcDownloadingJobId = job.id;
        gcAppendLog('Downloading ' + job.project + ' / ' + job.layer + ' — one job only.');
        gcRender();
        return gcExecuteJobs([job], { retry: true, action: 'download' }).finally(function () {
            gcDownloadingJobId = null;
            gcRender();
        });
    }

    /**
     * Re-run one failed job only, through the same run path. The result
     * updates the job's row in place; a job that fails again stays failed
     * and can be retried again.
     */
    function gcRetryJob(job) {
        if (gcRunning || gcRetryingJobId !== null || gcDownloadingJobId !== null) return Promise.resolve();
        var jobErrors = validateJobs([job]);
        if (jobErrors.length) {
            jobErrors.forEach(function (e) { gcShowStatus(e, 'error'); });
            return Promise.resolve();
        }
        if (!gcConfig.mockMode && (!String(gcConfig.email || '').trim() || !gcPassword)) {
            gcShowStatus('Enter your GISCloud email and password (or turn on Mock mode to test without them).', 'error');
            return Promise.resolve();
        }
        gcRetryingJobId = job.id;
        gcAppendLog('Retrying ' + job.project + ' / ' + job.layer + ' — one job only.');
        gcRender();
        return gcExecuteJobs([job], { retry: true }).finally(function () {
            gcRetryingJobId = null;
            gcRender();
        });
    }

    /**
     * Retry every failed job of the last run, one after another — never
     * in parallel, because the runner opens one map at a time.
     */
    function gcRetryAllFailed() {
        if (gcRunning || !gcRun) return Promise.resolve();
        var failed = failedJobs(gcRun);
        if (!failed.length) return Promise.resolve();
        gcRetryingAll = true;
        gcAppendLog('Retrying ' + failed.length + ' failed job(s), one at a time…');
        gcRender();
        var chain = Promise.resolve();
        failed.forEach(function (fj) {
            chain = chain.then(function () {
                var job = null;
                gcJobs.forEach(function (j) { if (j.id === fj.jobId) job = j; });
                if (!job) {
                    gcAppendLog('Skipping ' + fj.project + ' / ' + fj.layer + ' — that job was removed from the list.');
                    return;
                }
                return gcRetryJob(job);
            });
        });
        return chain.finally(function () {
            gcRetryingAll = false;
            gcRender();
        });
    }

    /**
     * Download All: every attached zip goes to ONE folder the user picks
     * once — no save prompt per file. In Chrome/Edge the File System
     * Access API writes straight into the picked folder; everywhere else
     * the files download in sequence to the browser's default Downloads
     * folder. Only downloads files already downloaded in this run — it
     * never re-runs the GISCloud export.
     */
    function gcDownloadAll() {
        var files = [];
        var chain = Promise.resolve();
        gcAttached.forEach(function (f) {
            chain = chain.then(function () {
                if (f.blob) { files.push({ filename: f.filename, blob: f.blob }); return; }
                return gcFetchWithTimeout(gcRunnerBase() + '/api/giscloud/downloads/' + encodeURIComponent(f.filename), {}, 30000).then(function (res) {
                    if (!res.ok) throw new Error('runner returned ' + res.status);
                    return res.blob();
                }).then(function (blob) {
                    files.push({ filename: f.filename, blob: blob });
                }).catch(function () {
                    files.push({ filename: f.filename, blob: new Blob([f.text], { type: 'text/csv;charset=utf-8' }) });
                });
            });
        });
        return chain.then(function () {
            if (!files.length) {
                gcShowStatus('No GISCloud files to download yet.', 'error');
                return;
            }
            var hasPicker = typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
            if (hasPicker) {
                gcDownloadAllState = { status: 'picking', done: 0, total: files.length, folderName: '', message: 'Choose the folder — all zips will be saved there.' };
                gcRender();
                return window.showDirectoryPicker({ mode: 'readwrite' }).then(function (dirHandle) {
                    gcSaveFolderName = dirHandle.name;
                    gcDownloadAllState = { status: 'saving', done: 0, total: files.length, folderName: dirHandle.name, message: 'Saving to ' + dirHandle.name + '…' };
                    gcRender();
                    var saved = 0;
                    var failed = [];
                    var seq = Promise.resolve();
                    files.forEach(function (file) {
                        seq = seq.then(function () {
                            return dirHandle.getFileHandle(file.filename, { create: true }).then(function (handle) {
                                return handle.createWritable();
                            }).then(function (writable) {
                                return writable.write(file.blob).then(function () { return writable.close(); }).then(function () {
                                    saved++;
                                    gcDownloadAllState = Object.assign({}, gcDownloadAllState, { done: saved, message: saved + '/' + files.length + ' saved to ' + dirHandle.name + '…' });
                                    gcRender();
                                });
                            }).catch(function (e) {
                                failed.push({ filename: file.filename, error: e instanceof Error ? e.message : String(e) });
                            });
                        });
                    });
                    return seq.then(function () {
                        if (failed.length) {
                            gcDownloadAllState = { status: 'error', done: saved, total: files.length, folderName: dirHandle.name, message: 'Saved ' + saved + '/' + files.length + ' to ' + dirHandle.name + '. Failed: ' + failed.map(function (f) { return f.filename + ' (' + f.error + ')'; }).join('; ') };
                            gcShowStatus('Download All saved ' + saved + '/' + files.length + ' zips — see the message below.', 'error');
                        } else {
                            gcDownloadAllState = { status: 'done', done: saved, total: files.length, folderName: dirHandle.name, message: 'All ' + saved + ' zips saved to ' + dirHandle.name + '.' };
                            gcShowStatus('All ' + saved + ' zips saved to ' + dirHandle.name + '.', 'success');
                        }
                        gcRender();
                    });
                }).catch(function (e) {
                    if (e instanceof Error && /abort/i.test(e.name)) {
                        gcDownloadAllState = { status: 'idle', done: 0, total: 0, folderName: '', message: '' };
                    } else {
                        gcDownloadAllState = { status: 'error', done: 0, total: files.length, folderName: '', message: 'Could not open the folder picker: ' + (e instanceof Error ? e.message : String(e)) + '. Try the per-file Download buttons instead.' };
                    }
                    gcRender();
                });
            }
            gcDownloadAllState = { status: 'saving', done: 0, total: files.length, folderName: 'Downloads', message: 'Saving to your Downloads folder…' };
            gcRender();
            var seq = Promise.resolve();
            files.forEach(function (file, i) {
                seq = seq.then(function () {
                    downloadBlob(file.blob, file.filename);
                    gcDownloadAllState = Object.assign({}, gcDownloadAllState, { done: i + 1, message: (i + 1) + '/' + files.length + ' saved to Downloads…' });
                    gcRender();
                    if (i < files.length - 1) return new Promise(function (r) { setTimeout(r, 350); });
                });
            });
            return seq.then(function () {
                gcDownloadAllState = { status: 'done', done: files.length, total: files.length, folderName: 'Downloads', message: 'All ' + files.length + ' zips saved to your Downloads folder.' };
                gcShowStatus('All ' + files.length + ' zips saved to Downloads.', 'success');
                gcRender();
            });
        });
    }

    function gcCopyLog() {
        try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(gcLogLines.join('\n') || 'No log yet.').then(function () {
                    gcShowStatus('Run log copied.', 'success');
                }).catch(function () {
                    gcShowStatus('Could not copy the log.', 'error');
                });
            } else {
                gcShowStatus('Could not copy the log.', 'error');
            }
        } catch (e) {
            gcShowStatus('Could not copy the log.', 'error');
        }
    }

    function gcDownloadLog() {
        downloadBlob(new Blob([gcLogLines.join('\n') || 'No log yet.'], { type: 'text/plain' }), 'giscloud-run-' + new Date().toISOString().slice(0, 10) + '.log');
    }

    function gcClearSavedLogin() {
        clearSavedCredentials();
        gcPassword = '';
        gcConfig.rememberLogin = false;
        gcConfig.email = '';
        saveConfig(gcConfig);
        gcShowStatus('Saved GISCloud login cleared from this device.', 'success');
        gcRender();
    }

    /** Open the Merge Feeders tool in this same card (direct call, same page). */
    function gcOpenMergeTool() {
        if (typeof toggleMergeTool === 'function') {
            var host = document.getElementById('mfHost');
            if (host && host.style.display === 'none') toggleMergeTool();
            if (host) host.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    /* ---------- Input setters (inline handlers in the rendered block) ---------- */

    function gcFindJob(id) {
        var found = null;
        gcJobs.forEach(function (j) { if (j.id === id) found = j; });
        return found;
    }

    /** Job text/select field edit. Text inputs update state without a
        re-render (so typing never loses focus); selects re-render. */
    function giscloudJobField(id, field, el) {
        var job = gcFindJob(id);
        if (!job) return;
        job[field] = el.value;
        if (el.tagName === 'SELECT') { saveJobs(gcJobs); gcRender(); }
    }
    function giscloudPersistJobs() { saveJobs(gcJobs); }

    function giscloudConfigInput(field, el) { gcConfig[field] = el.value; }
    function giscloudPersistConfig() { saveConfig(gcConfig); }
    function giscloudConfigCheck(field, el) {
        gcConfig[field] = !!el.checked;
        saveConfig(gcConfig);
        gcRender();
    }
    function giscloudPasswordInput(el) { gcPassword = el.value; }
    function giscloudTogglePassword() {
        gcShowPassword = !gcShowPassword;
        gcRender();
    }
    function giscloudToggleJob(id, el) {
        if (el.checked) gcSelectedJobIds[id] = true;
        else delete gcSelectedJobIds[id];
        gcRender();
    }
    function giscloudAddJob() {
        if (gcRunning) return;
        var job = newJob();
        gcJobs.push(job);
        gcSelectedJobIds[job.id] = true; /* a new job is ticked by default */
        saveJobs(gcJobs);
        gcRender();
    }
    function giscloudRemoveJob(id) {
        if (gcRunning || gcJobs.length <= 1) return;
        gcJobs = gcJobs.filter(function (j) { return j.id !== id; });
        delete gcSelectedJobIds[id];
        saveJobs(gcJobs);
        gcRender();
    }
    function giscloudSelectAll(all) {
        if (gcRunning) return;
        gcSelectedJobIds = {};
        if (all) gcJobs.forEach(function (j) { gcSelectedJobIds[j.id] = true; });
        gcRender();
    }
    function giscloudSendAttached(filename) {
        var stored = null;
        gcAttached.forEach(function (f) { if (f.filename === filename) stored = f; });
        if (!stored) return;
        var job = null;
        gcJobs.forEach(function (j) { if (j.project === stored.project && j.layer === stored.layer) job = j; });
        if (!job) job = { project: stored.project, layer: stored.layer, format: stored.format, outputFolder: '', id: '' };
        void gcSendToMergeTool(stored, job).then(function () { gcRender(); });
    }
    function giscloudDownloadStored(filename) {
        var stored = null;
        gcAttached.forEach(function (f) { if (f.filename === filename) stored = f; });
        if (!stored) return;
        var blob = stored.blob || new Blob([stored.text], { type: /\.zip$/i.test(stored.filename) ? 'application/zip' : 'text/csv;charset=utf-8' });
        downloadBlob(blob, stored.filename);
    }
    function giscloudDeleteStored(filename) {
        void deleteStoredFile(filename).then(function () {
            gcAttached = gcAttached.filter(function (f) { return f.filename !== filename; });
            gcRender();
        });
    }
    function giscloudRetrySend(filename) {
        var entry = null;
        gcUnsentFiles.forEach(function (u) { if (u.filename === filename) entry = u; });
        if (!entry) return;
        void gcRetrySend(entry);
    }

    /* ---------- Init ---------- */

    function giscloudInit() {
        try {
            if (document.body && document.body.classList.contains('admin-mode')) giscloudApplyMode(true);
            else giscloudApplyMode(false);
        } catch (e) { /* never break page load */ }
    }

    /* Expose the glue entry points the page's inline handlers call. */
    global.giscloudToggle = giscloudToggle;
    global.giscloudApplyMode = giscloudApplyMode;
    global.giscloudCheckRunner = function () { return gcCheckRunner(); };
    global.giscloudStartRun = function (testLoginOnly) { return gcStartRun(!!testLoginOnly); };
    global.giscloudRunSelected = function () { return gcRunSelected(); };
    global.giscloudDownloadJob = function (id) { var job = gcFindJob(id); return job ? gcDownloadJob(job) : Promise.resolve(); };
    global.giscloudRetryJob = function (id) { var job = gcFindJob(id); return job ? gcRetryJob(job) : Promise.resolve(); };
    global.giscloudRetryAllFailed = function () { return gcRetryAllFailed(); };
    global.giscloudRetrySend = giscloudRetrySend;
    global.giscloudDownloadAll = function () { return gcDownloadAll(); };
    global.giscloudCopyLog = gcCopyLog;
    global.giscloudDownloadLog = gcDownloadLog;
    global.giscloudClearSavedLogin = gcClearSavedLogin;
    global.giscloudJobField = giscloudJobField;
    global.giscloudPersistJobs = giscloudPersistJobs;
    global.giscloudConfigInput = giscloudConfigInput;
    global.giscloudPersistConfig = giscloudPersistConfig;
    global.giscloudConfigCheck = giscloudConfigCheck;
    global.giscloudPasswordInput = giscloudPasswordInput;
    global.giscloudTogglePassword = giscloudTogglePassword;
    global.giscloudToggleJob = giscloudToggleJob;
    global.giscloudAddJob = giscloudAddJob;
    global.giscloudRemoveJob = giscloudRemoveJob;
    global.giscloudSelectAll = giscloudSelectAll;
    global.giscloudSendAttached = giscloudSendAttached;
    global.giscloudDownloadStored = giscloudDownloadStored;
    global.giscloudDeleteStored = giscloudDeleteStored;
    global.gcOpenMergeTool = gcOpenMergeTool;
    global.giscloudRender = gcRender;
    global.giscloudInit = giscloudInit;
    /* Test seam: admin state. */
    Object.defineProperty(global, 'eihGisCloudAdmin', { get: function () { return gcAdmin; }, configurable: true });

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', giscloudInit);
        else giscloudInit();
    }

    /* ---------- Test seam: pure helpers ---------- */
    var api = {
        DEFAULT_JOBS: DEFAULT_JOBS,
        DEFAULT_CONFIG: DEFAULT_CONFIG,
        FORMATS: FORMATS,
        SLOT_LABELS: SLOT_LABELS,
        STATUS_LABELS: STATUS_LABELS,
        MAX_BROWSER_FILE_BYTES: MAX_BROWSER_FILE_BYTES,
        RUNNER_DEFAULT_URL: RUNNER_DEFAULT_URL,
        uid: uid,
        newJob: newJob,
        slugifyName: slugifyName,
        layerSourceName: layerSourceName,
        innerCsvFilename: innerCsvFilename,
        stampForFilename: stampForFilename,
        buildDownloadFilename: buildDownloadFilename,
        buildRunFilenames: buildRunFilenames,
        dashboardSlotForJob: dashboardSlotForJob,
        groupJobsByProject: groupJobsByProject,
        failedJobs: failedJobs,
        mergeJobResults: mergeJobResults,
        sectionSummary: sectionSummary,
        validateJobs: validateJobs,
        countCsvRows: countCsvRows,
        mockCsvForJob: mockCsvForJob,
        escHtml: escHtml,
        loadJobs: loadJobs,
        saveJobs: saveJobs,
        loadConfig: loadConfig,
        saveConfig: saveConfig,
        loadSavedCredentials: loadSavedCredentials,
        saveCredentials: saveCredentials,
        clearSavedCredentials: clearSavedCredentials,
        loadCollapsed: loadCollapsed,
        saveCollapsed: saveCollapsed
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.EihGisCloud = api;
})(typeof window !== 'undefined' ? window : globalThis);
