/* ============================================================
   Live Operations Room — 2027 dashboard (legacy dashboard, v20)
   ------------------------------------------------------------
   WHAT THIS IS
   A second operational dashboard that lives INSIDE the legacy
   dashboard page, next to the existing Command Centre, Classic
   view and Clock-In — the same way Clock-In (v18) and the
   GISCloud block (v18.4) were added. Nothing existing is
   replaced: the Command Centre, Classic tables, Clock-In,
   GISCloud automation and the daily HTML export all keep
   working. Live Ops becomes the default landing view for the
   admin and public viewers; supervisors still land on
   Clock-In (the standing v18.2 rule).

   ONE CALCULATION SYSTEM
   Live Ops reads the SAME reportResults rows, feeder status
   map, call-back audit scan and unauthorized-mapping
   violations the Classic view and Command Centre read. It
   never recomputes captures from raw files and never ships
   sample figures. The only new stored value is the NYSC
   activation setting (RTDB settings/nyscEnabled, the same
   settings node the daily target already uses).

   NYSC ACTIVATION (Immanuel, 2026-12-28)
   The previous NYSC batch completed their programme and left,
   so "ENABLE NYSC ENUMERATORS" is OFF by default. While OFF,
   NYSC is excluded from the operational figures in Live Ops,
   the Command Centre and the exported HTML (staff counts,
   leaderboard, group comparison, target calculations,
   summaries). Classic view remains the complete record and
   still shows everyone; Live Ops keeps a clearly labelled
   collapsed "NYSC (inactive — historical records)" register.
   No NYSC record is ever deleted by this setting. Only the
   admin can change it, and the toggle only shows success
   after the database write confirms.

   MAP
   DT markers come from the EXISTING gisPoints spool (the
   compact capture coordinates the dashboard already saves per
   report date to IndexedDB 'eih-gis' and RTDB gisPoints/{date}
   for the GIS Map), aggregated per DT ID at the median of that
   DT's real capture coordinates, plus DT-lookup coordinates
   for report DTs with no captures. No coordinate is invented.
   The sample's CSV coordinate import stays as a fallback only.

   PURE vs PAGE
   Everything under "Pure helpers" and "Renderers" is DOM- and
   Firebase-free: renderers turn a plain model object into HTML
   strings. The live page builds the model from reportResults;
   the exported HTML embeds the same model as window.LO_EXPORT
   plus this file, so the export renders identically offline
   (map tiles still need internet). Unit tests load this file
   the same way as clock-in.js.
   ============================================================ */
(function (global) {
    'use strict';

    /* ================= Pure helpers ================= */

    var GROUPS = ['aedc', 'bss', 'nysc'];
    var GROUP_NAMES = { aedc: 'AEDC', bss: 'BSS', nysc: 'NYSC' };
    var SHOW_FIRST = 7;          /* rows shown before SHOW ALL */
    var MAP_RENDER_CAP = 2000;   /* markers drawn at once (stated in UI) */
    var MAP_PAYLOAD_CAP = 3000;  /* markers embedded in exported HTML */

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"]/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
        });
    }
    function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
    function fmt(n) { return num(n).toLocaleString('en-GB'); }

    /* Display-only feeder shortening (Immanuel's standing rule):
       drop everything up to the last "33KV". Stored data, keys,
       hover text and exports keep the full name — pass
       keepFull=true in the exported HTML, like the Command
       Centre does. */
    function shortFeeder(name, keepFull) {
        var full = String(name == null ? '' : name).trim();
        if (!full || keepFull) return full;
        var idx = full.lastIndexOf('33KV');
        if (idx === -1) return full;
        var rest = full.slice(idx + 4).trim();
        return rest || full;
    }

    function activeGroups(nyscEnabled) {
        return nyscEnabled ? ['aedc', 'bss', 'nysc'] : ['aedc', 'bss'];
    }

    /* Not Connected total for a row (same rule as Classic/CC):
       notConnTotal when present, else pending + approved. */
    function notConnTotalOf(r) {
        if (r && r.notConnTotal !== undefined && r.notConnTotal !== null) return num(r.notConnTotal);
        return num(r && r.notConn) + num(r && r.notConnApproved);
    }

    /* Flatten reportResults into display rows. opts:
         nyscEnabled  — include NYSC in `active` (else `nysc`)
         feederOf(r, group) -> {assigned, worked}
         staffIdOf(username) -> string
         ovOf(username) -> {customStatus, customRemark}
       Rows are copies; reportResults is never mutated. */
    function squashKey(s) { return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, ''); }
    function collectRows(report, opts) {
        opts = opts || {};
        var perfExclusions = {};
        (opts.perfExclusions || []).forEach(function (u) { perfExclusions[String(u || '').toLowerCase()] = true; });
        var supervisorKeys = opts.supervisorKeys || {};
        var active = [], nysc = [];
        GROUPS.forEach(function (g) {
            var results = (report && report[g] && report[g].results) || [];
            results.forEach(function (r) {
                var f = opts.feederOf ? (opts.feederOf(r, g) || {}) : {};
                var ov = opts.ovOf ? (opts.ovOf(r.username) || {}) : {};
                var ncTotal = notConnTotalOf(r);
                var ncApproved = num(r.notConnApproved);
                var row = {
                    group: g,
                    username: r.username || '',
                    fullname: r.fullname || r.username || '',
                    staffId: opts.staffIdOf ? String(opts.staffIdOf(r.username) || '') : '',
                    dss: num(r.dss), ht: num(r.ht), cust: num(r.cust),
                    custDirect: r.custDirect === undefined ? null : num(r.custDirect),
                    custIndirect: r.custIndirect === undefined ? null : num(r.custIndirect),
                    notConnTotal: ncTotal,
                    notConnApproved: ncApproved,
                    notConnPending: Math.max(0, ncTotal - ncApproved),
                    lt: num(r.lt), issues: num(r.issues), total: num(r.total),
                    status: r.status || 'present',
                    feederAssigned: f.assigned || '',
                    feederWorked: f.worked || '',
                    feeder: f.worked || f.assigned || '',
                    supervisor: !!(supervisorKeys[squashKey(r.username)] || supervisorKeys[squashKey(r.fullname)]),
                    perfExcluded: false, dutyLabel: '',
                    customStatus: String(r.customStatus || ov.customStatus || '').trim(),
                    customRemark: String(r.customRemark || ov.customRemark || '').trim(),
                    zeroRemark: String(r.zeroRemark || '').trim(),
                    excuseRemark: String(r.excuseRemark || '').trim(),
                    excuseApproval: String(r.excuseApproval || '').trim()
                };
                row.perfExcluded = !!(row.supervisor || perfExclusions[String(row.username || '').toLowerCase()]);
                row.dutyLabel = row.supervisor ? 'Supervisor — excluded from daily performance count'
                    : (row.perfExcluded ? 'Feeder Maps / Underground duty — excluded from count' : '');
                if (g === 'nysc' && !opts.nyscEnabled) nysc.push(row);
                else active.push(row);
            });
        });
        return { active: active, nysc: nysc };
    }

    /* Special duty = manually typed custom status and/or remark.
       Same exclusion as Classic's Performance vs Management
       Target panel (renderTargetKpis): such staff are never
       counted Below target. */
    function isSpecialDuty(r) { return !!(r.customStatus || r.customRemark); }
    function rowKey(r, target) {
        if (r.perfExcluded) return 'off';
        if (r.status !== 'present') return 'off';
        if (isSpecialDuty(r)) return 'off';
        return r.total >= target ? 'met' : 'below';
    }
    function achievement(total, target) {
        if (!target) return 0;
        return Math.round((num(total) / target) * 100);
    }

    function sumRows(rows) {
        var t = {
            staff: 0, totalStaff: rows.length, perfExcluded: 0, captures: 0, customers: 0, custDirect: 0, custIndirect: 0,
            hasSplit: false, dss: 0, ht: 0, lt: 0, issues: 0,
            notConnTotal: 0, notConnApproved: 0, notConnPending: 0,
            present: 0, absent: 0, sick: 0, excused: 0, supervision: 0, zeroPresent: 0
        };
        rows.forEach(function (r) {
            if (r.perfExcluded) t.perfExcluded++; else t.staff++;
            t.captures += r.total; t.customers += r.cust;
            if (r.custDirect !== null || r.custIndirect !== null) {
                t.hasSplit = true;
                t.custDirect += num(r.custDirect); t.custIndirect += num(r.custIndirect);
            }
            t.dss += r.dss; t.ht += r.ht; t.lt += r.lt; t.issues += r.issues;
            t.notConnTotal += r.notConnTotal;
            t.notConnApproved += r.notConnApproved;
            t.notConnPending += r.notConnPending;
            if (!r.perfExcluded && t[r.status] !== undefined) t[r.status]++;
            if (!r.perfExcluded && r.status === 'present' && r.total === 0) t.zeroPresent++;
        });
        return t;
    }

    /* Target figures with Classic's exact semantics:
       working = present and not on special duty. */
    function targetFigures(rows, target) {
        var met = 0, below = 0, working = 0, excluded = 0, perfExcluded = 0, sum = 0;
        rows.forEach(function (r) {
            if (r.perfExcluded) { perfExcluded++; return; }
            if (r.status !== 'present') return;
            if (isSpecialDuty(r)) { excluded++; return; }
            working++; sum += r.total;
            if (r.total >= target) met++; else below++;
        });
        return {
            target: target, met: met, below: below, working: working,
            excluded: excluded, perfExcluded: perfExcluded,
            compliancePct: working ? Math.round((met / working) * 100) : 0,
            avg: working ? Math.round(sum / working) : 0,
            groupTarget: working * target,
            groupAchievement: working && target ? Math.round((sum / (working * target)) * 100) : 0
        };
    }

    function kpiTotals(rows, target) {
        var t = sumRows(rows);
        var tf = targetFigures(rows, target);
        Object.keys(tf).forEach(function (k) { t[k] = tf[k]; });
        return t;
    }

    function groupSummary(rows, target) {
        var out = {};
        GROUPS.forEach(function (g) {
            var gr = rows.filter(function (r) { return r.group === g; });
            if (!gr.length) { out[g] = null; return; }
            var t = kpiTotals(gr, target);
            t.group = g;
            out[g] = t;
        });
        return out;
    }

    /* Leaderboard: everyone active, best first. Present staff
       with captures naturally lead; absent/sick/excused sink to
       the bottom with their status showing. */
    function leaderboard(rows, target) {
        return rows.slice().sort(function (a, b) {
            var aw = a.status === 'present' && a.total > 0 ? 0 : 1;
            var bw = b.status === 'present' && b.total > 0 ? 0 : 1;
            if (aw !== bw) return aw - bw;
            if (b.total !== a.total) return b.total - a.total;
            return String(a.fullname).localeCompare(String(b.fullname));
        }).map(function (r) {
            var copy = {};
            Object.keys(r).forEach(function (k) { copy[k] = r[k]; });
            copy.achievement = achievement(r.total, target);
            copy.key = rowKey(r, target);
            return copy;
        });
    }

    /* ---- Feeder monitoring sets ----
       Definitions (from existing data only, v20.5):
         total       — display feeders: manual selection saved in
                       Classic, else the Feeder Allocation Summary
                       feeders for the date (allocationFeeders);
                       weekly-report completed feeders always join
         assigned    — display feeders where work was captured
                       on the selected date
         submissions — display feeders with customer-enumeration
                       submissions that date
         completed   — display feeders whose status is Completed
                       (typed in Classic or weekly-report import)
         pending     — display feeders NOT completed and with no
                       work captured that date (a completed feeder
                       is never counted pending)

       NO feeder merging (v20.6, Immanuel's correction): every
       feeder name stands exactly as typed/imported. Similar
       names are distinct feeders (FDR L36_L2_FD1..FD4,
       FDR L36_PL_PL and KUKWABA_L36 are six feeders, not one),
       so there is no code-token matching and no "also typed
       as" aliasing anywhere. The only identity recognised is
       an exact normalised name (trim, collapsed spaces, spaces
       around underscores removed, case-insensitive) — that is
       how a weekly-import feeder matches an existing row.
       Category is exact-name lookup presence only: a name in
       the feeder lookup is "enumeration", every other name is
       "asset".
       input: {
         statusMap: {feeder: statusText},
         lookupNames: [feederName...],
         assigned: {feeder: [fullname...]},
         worked: {feeder: {names:[], captures, cust, dss, ht, lt, issues}},
         selectedFeeders: [feeder...] | null,
         countedByFeeder: {feeder: n},
         canonical: canonicaliseFeeders() result (optional),
         target: per-staff target for progress bars
       } */
    function normFeederKey(name) {
        return String(name == null ? '' : name)
            .replace(/\s+/g, ' ').trim().toLowerCase()
            .replace(/\s*_\s*/g, '_');
    }
    function canonicaliseFeeders(lookupNames, names) {
        var lookup = [];
        (lookupNames || []).forEach(function (f) {
            f = String(f || '').replace(/\s+/g, ' ').trim();
            if (f && lookup.indexOf(f) === -1) lookup.push(f);
        });
        var map = {}, aliases = {}, category = {};
        var byKey = {}; /* normalised key -> exact name (null = ambiguous) */
        lookup.forEach(function (f) {
            map[f] = f; category[f] = 'enumeration'; aliases[f] = [];
            var k = normFeederKey(f);
            if (byKey[k] === undefined) byKey[k] = f;
            else if (byKey[k] !== f) byKey[k] = null;
        });
        (names || []).forEach(function (raw) {
            var name = String(raw || '').replace(/\s+/g, ' ').trim();
            if (!name || map[name]) return;
            var k = normFeederKey(name);
            var target = (k && byKey[k]) || null;
            if (!target) {
                target = name;
                if (k && byKey[k] === undefined) byKey[k] = name;
                category[name] = 'asset';
                aliases[name] = [];
            }
            map[name] = target;
        });
        return { map: map, aliases: aliases, category: category, lookupFeeders: lookup };
    }
    /* Exact normalised-name resolution only (v20.6): returns the
       lookup/first-seen spelling for the same normalised name,
       otherwise the name exactly as typed (trimmed). */
    function canonName(canon, f) {
        if (!f) return f;
        var t = String(f).replace(/\s+/g, ' ').trim();
        return (canon && canon.map && (canon.map[f] || canon.map[t])) || t;
    }
    function feederCategoryLabel(category) {
        return category === 'enumeration' ? '(enumeration)' : '(Asset)';
    }
    /* Progress cell by status (v20.6): Completed = bar + 100%
       only (the till-date figure lives in Captures); Ongoing
       with counted enumerators = bar + "% of counted enumerator
       target (n counted)"; every other status (Feeder
       Correction, Underground, Pending, custom, blank) carries
       no percentage — the status badge already says it. */
    function feederProgressHtml(e) {
        e = e || {};
        var status = String(e.displayStatus || e.status || '').trim();
        if (e.isCompleted || /^complet/i.test(status)) {
            return '<div class="lo-bar"><i style="width:100%"></i></div>' +
                '<span class="lo-muted">100%</span>';
        }
        var countedN = e.countedEnumerators != null
            ? e.countedEnumerators : (e.enumerators || []).length;
        if (/^ongoing/i.test(status) && countedN > 0) {
            var pct = Math.max(0, Math.min(100, num(e.progressPct)));
            return '<div class="lo-bar"><i style="width:' + pct + '%"></i></div>' +
                '<span class="lo-muted">' + pct +
                '% of counted enumerator target (' + countedN + ' counted)</span>';
        }
        return '<span class="lo-muted">—</span>';
    }

    /* DT full name, merged from every name library the app has
       (v20.4): the Field Manager saved Feeder & DT lookup
       (Firestore `dts`: dt_id -> dt_name — where Immanuel's DT
       names actually live), the legacy DT lookup library (RTDB
       dtLookup / localStorage eih_dtLookup) and the names
       snapshot saved inside the dashboard (ccDt.names).
       Keys are normalised (trim, case, spaces/hyphens/
       underscores stripped, leading zeros stripped on numeric
       IDs) so "512102-008201", " 512102008201 " and
       "0512102008201" all find the same DT, without merging
       distinct IDs. Returns '' when unknown — never invents a
       name, and a "name" equal to the ID does not count. */
    function normDtKey(id) {
        var k = String(id == null ? '' : id).trim().toLowerCase()
            .replace(/[\s\-_]+/g, '');
        if (/^\d+$/.test(k)) k = k.replace(/^0+(?=\d)/, '');
        return k;
    }
    function buildDtNameIndex() {
        var index = {};
        var add = function (id, name) {
            var k = normDtKey(id);
            name = String(name || '').trim();
            if (k && name && !index[k] &&
                name.toLowerCase() !== String(id || '').trim().toLowerCase()) {
                index[k] = name;
            }
        };
        for (var a = 0; a < arguments.length; a++) {
            var src = arguments[a];
            if (!src) continue;
            if (Array.isArray(src)) {
                src.forEach(function (e) {
                    if (!e || typeof e !== 'object') return;
                    add(e.id || e.dt_id || e.dtId, e.name || e.dt_name || e.dtName);
                });
            } else if (typeof src === 'object') {
                Object.keys(src).forEach(function (key) {
                    var e = src[key];
                    if (typeof e === 'string') add(key, e);
                    else if (e && typeof e === 'object') {
                        add(e.id || e.dt_id || e.dtId || key,
                            e.name || e.dt_name || e.dtName);
                    }
                });
            }
        }
        return index;
    }
    function resolveDtName(id, lookup, snapshotNames, extraNames) {
        if (!normDtKey(id)) return '';
        var index = buildDtNameIndex(lookup, snapshotNames, extraNames);
        return index[normDtKey(id)] || '';
    }
    /* How many of the DTs on the map carry a real full name —
       shown in the map note so missing names are visible, not
       silent (v20.4). */
    function dtNameCoverage(markers) {
        var list = markers || [];
        var named = list.filter(function (m) {
            return m && m.name &&
                String(m.name).toLowerCase() !== String(m.dtId || '').toLowerCase();
        }).length;
        return { named: named, total: list.length };
    }
    /* Map popups (v20.4): DT full name BOLD first when known,
       then DT ID, feeder and the rest. A capture point keeps
       its type as a smaller label under the name. */
    function markerPopupHtml(m) {
        var src = m.source === 'lookup' ? 'DT lookup coordinates'
            : m.source === 'csv' ? 'CSV import (fallback)' : 'saved capture coordinates';
        return '<div style="font:13px/1.45 sans-serif;min-width:180px">' +
            '<b>' + esc(m.name || m.dtId || 'DT point') + '</b>' +
            (m.name && m.dtId ? '<br>DT ID: ' + esc(m.dtId) : '') +
            (m.feeder ? '<br>Feeder: ' + esc(m.feeder) : '') +
            (m.counts && m.counts.total
                ? '<br>Captures: <b>' + m.counts.total + '</b> (DT/DSS ' + m.counts.dss +
                  ' · HT ' + m.counts.ht + ' · LT ' + m.counts.lt + ' · Customers ' + m.counts.cust + ')'
                : '') +
            (m.users && m.users.length ? '<br>Enumerators: ' + m.users.map(esc).join(', ') : '') +
            '<br><span style="color:#64748b">Source: ' + src + '</span></div>';
    }
    function pointPopupHtml(pt) {
        var names = { cust: 'Customer enumeration point', lt: 'LT pole point', ht: 'HT pole point', issues: 'Issue log point' };
        var typeLabel = names[pt.type] || 'Capture point';
        var head = pt.dtName
            ? '<b>' + esc(pt.dtName) + '</b>' +
              '<br><span style="color:#64748b;font-size:11px">' + esc(typeLabel) + '</span>'
            : '<b>' + esc(typeLabel) + '</b>';
        return '<div style="font:13px/1.45 sans-serif;min-width:170px">' + head +
            (pt.dtId ? '<br>DT ID: ' + esc(pt.dtId) : '<br>No DT ID recorded (no line)') +
            (pt.customerNo ? '<br>Customer No: <b>' + esc(pt.customerNo) + '</b>' : '') +
            (pt.connStatus ? '<br>Connection: ' + esc(pt.connStatus) : '') +
            (pt.feeder ? '<br>Feeder: ' + esc(pt.feeder) : '') +
            (pt.user ? '<br>Enumerator: ' + esc(pt.user) : '') +
            (pt.building ? '<br>Building: ' + esc(pt.building) : '') + '</div>';
    }

    /* Share link for one date's performance: ?date=YYYY-MM-DD
       &view=liveops|command|classic. Parsing is strict — a bad
       date or unknown view is ignored, never guessed. */
    function parseShareLink(search) {
        var out = { date: '', view: '' };
        String(search || '').replace(/^\?/, '').split('&').forEach(function (pair) {
            var i = pair.indexOf('=');
            if (i < 0) return;
            var k, v;
            try {
                k = decodeURIComponent(pair.slice(0, i));
                v = decodeURIComponent(pair.slice(i + 1).replace(/\+/g, ' '));
            } catch (e) { return; }
            if (k === 'date') out.date = v;
            if (k === 'view') out.view = v;
        });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(out.date)) out.date = '';
        else {
            var d = new Date(out.date + 'T00:00:00Z');
            if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== out.date) out.date = '';
        }
        var views = { liveops: 'liveops', 'live-ops': 'liveops', command: 'command',
            cc: 'command', commandcentre: 'command', 'command-centre': 'command',
            classic: 'classic' };
        out.view = views[String(out.view || '').toLowerCase()] || '';
        return out;
    }
    function buildShareLink(base, date, view) {
        return String(base || '') + '?date=' + encodeURIComponent(date) +
            '&view=' + encodeURIComponent(view);
    }

    /* ---- Weekly Feederwise report (v20.5) ----
       Immanuel's weekly sheet: row 1 group headers, row 2 column
       headers; column F "New Feeder Name", U "Total Consumer
       Points Captured till date", V "Consumer/ Customer
       Enumeration Completion Status". Only COMPLETED rows are
       imported (his instruction); ONGOING/PENDING rows are
       counted as skipped in the preview, never imported.
       parseWeeklyCompletedRows(rows) takes an array-of-arrays
       (SheetJS header:1, or split CSV) and detects the header
       row by header names, falling back to row 2 / F,U,V. */
    function weeklyHeaderKey(v) {
        return String(v == null ? '' : v).toLowerCase()
            .replace(/[^a-z0-9]+/g, ' ').trim();
    }
    function parseWeeklyCompletedRows(rows) {
        var list = Array.isArray(rows) ? rows : [];
        var nameCol = 5, capCol = 20, statusCol = 21, headerRow = 1, detected = false;
        for (var i = 0; i < Math.min(list.length, 10); i++) {
            var row = Array.isArray(list[i]) ? list[i] : [];
            var n = -1, c = -1, st = -1;
            row.forEach(function (cell, idx) {
                var k = weeklyHeaderKey(cell);
                if (k === 'new feeder name') n = idx;
                else if (k.indexOf('total consumer points captured') !== -1) c = idx;
                else if (k.indexOf('enumeration completion status') !== -1) st = idx;
            });
            if (n !== -1 && c !== -1 && st !== -1) {
                nameCol = n; capCol = c; statusCol = st;
                headerRow = i; detected = true; break;
            }
        }
        var feeders = [], seen = {}, skippedOngoing = 0, skippedPending = 0,
            skippedBlank = 0, totalTillDate = 0;
        for (var r = headerRow + 1; r < list.length; r++) {
            var cells = Array.isArray(list[r]) ? list[r] : [];
            var name = String(cells[nameCol] == null ? '' : cells[nameCol])
                .replace(/\s+/g, ' ').trim();
            var status = String(cells[statusCol] == null ? '' : cells[statusCol])
                .replace(/\s+/g, ' ').trim().toUpperCase();
            if (!name && !status) continue;
            if (status === 'ONGOING') { skippedOngoing++; continue; }
            if (status === 'PENDING') { skippedPending++; continue; }
            if (status !== 'COMPLETED') { skippedBlank++; continue; }
            if (!name) { skippedBlank++; continue; }
            var key = normFeederKey(name);
            if (seen[key]) continue;
            seen[key] = true;
            var capRaw = cells[capCol];
            var cap = typeof capRaw === 'number' ? capRaw
                : Number(String(capRaw == null ? '' : capRaw).replace(/[^0-9.\-]/g, ''));
            if (!isFinite(cap) || cap < 0) cap = 0;
            cap = Math.round(cap);
            feeders.push({ name: name, capturesTillDate: cap });
            totalTillDate += cap;
        }
        return { feeders: feeders, totalTillDate: totalTillDate,
            skippedOngoing: skippedOngoing, skippedPending: skippedPending,
            skippedBlank: skippedBlank, headerDetected: detected,
            headerRow: headerRow + 1,
            columns: { name: nameCol + 1, captures: capCol + 1, status: statusCol + 1 } };
    }
    /* Stored weekly set -> clean {feeders,fileName,uploadedAt}
       or null when absent/cleared/empty. */
    function normalizeWeeklyCompleted(v) {
        if (!v || typeof v !== 'object' || !Array.isArray(v.feeders)) return null;
        var seen = {}, feeders = [];
        v.feeders.forEach(function (f) {
            if (!f) return;
            var name = String(f.name || '').replace(/\s+/g, ' ').trim();
            if (!name || seen[normFeederKey(name)]) return;
            seen[normFeederKey(name)] = true;
            feeders.push({ name: name,
                capturesTillDate: Math.max(0, Math.round(num(f.capturesTillDate))) });
        });
        if (!feeders.length) return null;
        return { feeders: feeders,
            fileName: String(v.fileName || ''),
            uploadedAt: num(v.uploadedAt) || 0 };
    }

    function feederSets(input) {
        input = input || {};
        var rawStatus = input.statusMap || {};
        var rawAssigned = input.assigned || {};
        var rawWorked = input.worked || {};
        var rawCounted = input.countedByFeeder || {};
        var target = input.target || 30;
        var weekly = normalizeWeeklyCompleted(
            Array.isArray(input.weeklyCompleted)
                ? { feeders: input.weeklyCompleted }
                : input.weeklyCompleted);
        var weeklyList = weekly ? weekly.feeders : [];
        var allocationList = Array.isArray(input.allocationFeeders)
            ? input.allocationFeeders.filter(Boolean).map(String) : null;
        var allNames = [].concat(Object.keys(rawStatus), input.lookupNames || [],
            Object.keys(rawAssigned), Object.keys(rawWorked), Object.keys(rawCounted),
            Array.isArray(input.selectedFeeders) ? input.selectedFeeders : [],
            allocationList || [],
            weeklyList.map(function (f) { return f.name; }));
        var canon = input.canonical || canonicaliseFeeders(input.lookupNames || [], allNames);
        var canonOf = function (f) { return canonName(canon, f); };
        /* Every feeder name stands as typed (v20.6, no merging);
           only an exact normalised name resolves to the same row. */
        var statusMap = {}, assigned = {}, worked = {}, countedByFeeder = {};
        Object.keys(rawStatus).forEach(function (f) {
            var c = canonOf(f);
            if (f === c) statusMap[c] = rawStatus[f];
            else if (!statusMap[c]) statusMap[c] = rawStatus[f];
        });
        Object.keys(rawAssigned).forEach(function (f) {
            var c = canonOf(f);
            assigned[c] = assigned[c] || [];
            (rawAssigned[f] || []).forEach(function (n) {
                if (assigned[c].indexOf(n) === -1) assigned[c].push(n);
            });
        });
        Object.keys(rawWorked).forEach(function (f) {
            var c = canonOf(f);
            var src = rawWorked[f] || {};
            var w = worked[c] || (worked[c] = { names: [], captures: 0, cust: 0,
                custSubmissions: 0, dss: 0, ht: 0, lt: 0, issues: 0 });
            (src.names || src.enumerators || []).forEach(function (n) {
                if (w.names.indexOf(n) === -1) w.names.push(n);
            });
            ['captures', 'cust', 'custSubmissions', 'dss', 'ht', 'lt', 'issues'].forEach(function (k) {
                w[k] += num(src[k]);
            });
            if (src.custSubmissions == null) w.custSubmissions += num(src.cust);
        });
        Object.keys(rawCounted).forEach(function (f) {
            var c = canonOf(f);
            countedByFeeder[c] = (countedByFeeder[c] || 0) + num(rawCounted[f]);
        });
        /* Weekly completed feeders match an existing row only on
           exact normalised name; otherwise their own row. */
        var weeklyByFeeder = {};
        weeklyList.forEach(function (f) {
            var c = canonOf(f.name);
            if (!weeklyByFeeder[c]) weeklyByFeeder[c] = f.capturesTillDate;
        });
        var allocationFeeders = allocationList
            ? allocationList.map(canonOf).filter(function (f) { return !!f; }) : null;
        if (allocationFeeders) {
            var seenAlloc = {};
            allocationFeeders = allocationFeeders.filter(function (f) {
                if (seenAlloc[f]) return false; seenAlloc[f] = true; return true;
            });
        }
        var known = {};
        Object.keys(statusMap).forEach(function (f) { if (f) known[f] = true; });
        (canon.lookupFeeders || []).forEach(function (f) { known[f] = true; });
        Object.keys(assigned).forEach(function (f) { if (f) known[f] = true; });
        Object.keys(worked).forEach(function (f) { if (f) known[f] = true; });
        Object.keys(weeklyByFeeder).forEach(function (f) { known[f] = true; });
        (allocationFeeders || []).forEach(function (f) { known[f] = true; });
        var knownFeeders = Object.keys(known).sort();
        var selected, selectionSource;
        if (Array.isArray(input.selectedFeeders)) {
            selected = input.selectedFeeders.map(canonOf).filter(function (f) { return !!f; });
            selectionSource = 'manual';
        } else if (allocationFeeders) {
            /* v20.5 default: what the Feeder Allocation Summary
               shows for this date, with statuses typed in Classic. */
            selected = allocationFeeders.slice();
            selectionSource = 'allocation';
        } else {
            selected = knownFeeders.filter(function (f) { return /ongoing/i.test(statusMap[f] || ''); });
            selectionSource = 'ongoing';
        }
        /* Weekly completed feeders always join the display set. */
        Object.keys(weeklyByFeeder).forEach(function (f) {
            if (selected.indexOf(f) === -1) selected.push(f);
        });
        var seenSel = {};
        selected = selected.filter(function (f) { if (seenSel[f]) return false; seenSel[f] = true; return true; });
        var topFeeder = '', topSub = -1, topCap = -1;
        selected.forEach(function (f) {
            if (weeklyByFeeder[f] !== undefined ||
                /^complet/i.test(String(statusMap[f] || '').trim())) return;
            var w = worked[f] || {};
            var sub = w.custSubmissions != null ? (w.custSubmissions || 0) : (w.cust || 0);
            var cap = w.captures || 0;
            if (sub > topSub || (sub === topSub && cap > topCap)) { topFeeder = f; topSub = sub; topCap = cap; }
        });
        if (topSub <= 0) topFeeder = '';
        var entries = selected.map(function (f) {
            var w = worked[f] || {};
            var enumerators = (assigned[f] || []).slice();
            (w.names || w.enumerators || []).forEach(function (n) { if (enumerators.indexOf(n) === -1) enumerators.push(n); });
            enumerators.sort();
            var countedEnumerators = countedByFeeder[f] != null ? countedByFeeder[f] : enumerators.length;
            var captures = w.captures || 0;
            var custSubmissions = w.custSubmissions != null ? (w.custSubmissions || 0) : (w.cust || 0);
            var denom = countedEnumerators * target;
            var rawStatus = statusMap[f] || '';
            var isWeekly = weeklyByFeeder[f] !== undefined;
            var isCompleted = isWeekly || /^complet/i.test(String(rawStatus).trim());
            var isTop = f === topFeeder && !isCompleted;
            return {
                feeder: f, status: isCompleted ? 'Completed' : rawStatus,
                category: canon.category[f] || 'asset',
                aliases: (canon.aliases[f] || []).slice(),
                isCompleted: isCompleted, weeklyCompleted: isWeekly,
                capturesTillDate: isWeekly ? weeklyByFeeder[f] : null,
                displayStatus: isCompleted ? 'Completed'
                    : isTop ? 'Ongoing' : (rawStatus || '—'),
                isTop: isTop,
                enumerators: enumerators, countedEnumerators: countedEnumerators,
                captures: captures, cust: w.cust || 0, custSubmissions: custSubmissions,
                dss: w.dss || 0, ht: w.ht || 0, lt: w.lt || 0, issues: w.issues || 0,
                hasWork: captures > 0, hasSubmissions: custSubmissions > 0,
                progressPct: denom > 0 ? Math.min(100, Math.round((captures / denom) * 100)) : 0
            };
        });
        entries.sort(function (a, b) {
            if (a.isTop !== b.isTop) return a.isTop ? -1 : 1;
            return (b.captures - a.captures) ||
                ((b.capturesTillDate || 0) - (a.capturesTillDate || 0)) ||
                a.feeder.localeCompare(b.feeder);
        });
        var assignedList = entries.filter(function (e) { return e.hasWork; });
        var submissionsList = entries.filter(function (e) { return e.hasSubmissions; });
        var completedList = entries.filter(function (e) { return e.isCompleted; });
        var pendingList = entries.filter(function (e) { return !e.isCompleted && !e.hasWork; });
        return {
            total: entries, assigned: assignedList,
            submissions: submissionsList, completed: completedList,
            pending: pendingList,
            counts: { total: entries.length, assigned: assignedList.length,
                submissions: submissionsList.length,
                completed: completedList.length, pending: pendingList.length },
            progressPct: entries.length ? Math.round((submissionsList.length / entries.length) * 100) : 0,
            completedPct: entries.length ? Math.round((completedList.length / entries.length) * 100) : 0,
            weeklyCompleted: weekly,
            weeklyCount: Object.keys(weeklyByFeeder).length,
            weeklyTillDate: weeklyList.reduce(function (a, f) { return a + f.capturesTillDate; }, 0),
            allocationFeeders: allocationFeeders || [],
            selectionSource: selectionSource,
            entries: entries, knownFeeders: knownFeeders,
            selectedFeeders: selected, topFeeder: topFeeder,
            statusByFeeder: statusMap, canonical: canon,
            feederMeta: knownFeeders.reduce(function (acc, f) {
                acc[f] = { category: canon.category[f] || 'asset',
                    aliases: (canon.aliases[f] || []).slice(),
                    weeklyCompleted: weeklyByFeeder[f] !== undefined,
                    capturesTillDate: weeklyByFeeder[f] !== undefined
                        ? weeklyByFeeder[f] : null,
                    status: weeklyByFeeder[f] !== undefined
                        ? 'Completed' : (statusMap[f] || '') };
                return acc;
            }, {}),
            selectionIsDefault: selectionSource !== 'manual',
            submissionsBasis: 'customer-enumeration submissions'
        };
    }
    function adjustCallbackAudit(audit, exemptZero) {
        var a = audit || {};
        var rows = (a.rows || []).slice();
        var ok = a.ok || 0, zeroExempt = 0;
        if (exemptZero) {
            rows = rows.filter(function (r) {
                var raw = String(r.rawForm == null ? '' : r.rawForm).trim();
                var numeric = raw.replace(/[^0-9]/g, '');
                if (numeric !== '' && Number(numeric) === 0) { zeroExempt++; return false; }
                return true;
            });
            ok += zeroExempt;
        }
        return {
            noAccessTotal: a.noAccessTotal || 0, ok: ok, rows: rows,
            flagged: rows.length, zeroExempt: zeroExempt,
            rangeStart: a.rangeStart, rangeEnd: a.rangeEnd,
            source: a.source || '', exemptZero: !!exemptZero
        };
    }
    /* ---- DT markers from the gisPoints spool ----
       Payload: {points:{dss,ht,lt,cust:[[lat,lng,user,feeder,
       date,fid,building,dtIndex],...]}, dts:[dtId...]}.
       One marker per DT ID at the median of its real capture
       coordinates. Points with no DT ID are grouped per feeder
       only when opts.includeNoDt is set (default: counted in
       `skippedNoDt`, never plotted at an invented place). */
    function median(values) {
        if (!values.length) return null;
        var s = values.slice().sort(function (a, b) { return a - b; });
        var mid = Math.floor(s.length / 2);
        return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    }

    function aggregateDtMarkers(payload, opts) {
        opts = opts || {};
        var out = { markers: [], totalPoints: 0, skippedNoDt: 0, skippedBadCoord: 0 };
        if (!payload || !payload.points) return out;
        var dts = payload.dts || [];
        var byDt = {};
        ['dss', 'ht', 'lt', 'cust', 'issues'].forEach(function (type) {
            (payload.points[type] || []).forEach(function (p) {
                if (!p) return;
                out.totalPoints++;
                var lat = Number(p[0]), lng = Number(p[1]);
                if (!isFinite(lat) || !isFinite(lng) || !lat || !lng ||
                    Math.abs(lat) > 90 || Math.abs(lng) > 180) {
                    out.skippedBadCoord++;
                    return;
                }
                var dtId = (p[7] !== undefined && p[7] !== null && p[7] >= 0)
                    ? String(dts[p[7]] || '').trim() : '';
                if (!dtId) { out.skippedNoDt++; return; }
                var m = byDt[normDtKey(dtId)] || (byDt[normDtKey(dtId)] = {
                    dtId: dtId, lats: [], lngs: [], feeders: {}, users: {},
                    counts: { dss: 0, ht: 0, lt: 0, cust: 0, issues: 0, total: 0 },
                    source: 'captures'
                });
                m.lats.push(lat); m.lngs.push(lng);
                if (p[3]) m.feeders[String(p[3])] = (m.feeders[String(p[3])] || 0) + 1;
                if (p[2]) m.users[String(p[2])] = 1;
                m.counts[type]++; m.counts.total++;
            });
        });
        out.markers = Object.keys(byDt).map(function (id) {
            var m = byDt[id];
            var feeder = Object.keys(m.feeders).sort(function (a, b) {
                return m.feeders[b] - m.feeders[a];
            })[0] || '';
            return {
                dtId: m.dtId,
                name: (opts.nameOf && opts.nameOf(m.dtId)) || '',
                lat: Math.round(median(m.lats) * 1e6) / 1e6,
                lng: Math.round(median(m.lngs) * 1e6) / 1e6,
                feeder: feeder,
                counts: m.counts,
                users: Object.keys(m.users).sort(),
                source: 'captures'
            };
        }).sort(function (a, b) { return b.counts.total - a.counts.total; });
        return out;
    }

    /* Date-scoped DT markers (v20.6, Immanuel's correction):
       the map shows ONLY the selected date's dashboard data.
       The DT layer is exactly the DT IDs appearing in that
       date's spool capture points (customer/LT/HT/DT-DSS/
       issues) — never lookup-fill DTs beyond the date, however
       many the lookup library holds. Marker position is the
       DT lookup coordinates when available, else the median of
       its real capture coordinates; source says which. A date
       DT with neither is counted, not plotted at an invented
       place. lookupEntries: [{id,name,feeder,lat,lng}]. */
    function validLatLng(lat, lng) {
        return isFinite(lat) && isFinite(lng) && !!lat && !!lng &&
            Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    }
    function buildDateDtMarkers(payload, lookupEntries, opts) {
        opts = opts || {};
        var out = { markers: [], totalPoints: 0, skippedNoDt: 0,
            skippedBadCoord: 0, skippedNoCoordDts: 0,
            lookupPositioned: 0, capturePositioned: 0 };
        if (!payload || !payload.points) return out;
        var lookupByKey = {};
        (lookupEntries || []).forEach(function (e) {
            if (!e || !(e.id || e.dt_id)) return;
            var key = normDtKey(e.id || e.dt_id);
            if (!key) return;
            var lat = Number(e.lat), lng = Number(e.lng);
            var prev = lookupByKey[key];
            if (!prev || (!validLatLng(prev.lat, prev.lng) && validLatLng(lat, lng))) {
                lookupByKey[key] = { lat: lat, lng: lng,
                    name: String(e.name || e.dt_name || '').trim(),
                    feeder: e.feeder || '' };
            }
        });
        var dts = payload.dts || [];
        var byDt = {};
        ['dss', 'ht', 'lt', 'cust', 'issues'].forEach(function (type) {
            (payload.points[type] || []).forEach(function (pt) {
                if (!pt) return;
                out.totalPoints++;
                var dtId = (pt[7] !== undefined && pt[7] !== null && pt[7] >= 0)
                    ? String(dts[pt[7]] || '').trim() : '';
                if (!dtId) { out.skippedNoDt++; return; }
                var m = byDt[normDtKey(dtId)] || (byDt[normDtKey(dtId)] = {
                    dtId: dtId, lats: [], lngs: [], feeders: {}, users: {},
                    counts: { dss: 0, ht: 0, lt: 0, cust: 0, issues: 0, total: 0 }
                });
                var lat = Number(pt[0]), lng = Number(pt[1]);
                if (validLatLng(lat, lng)) { m.lats.push(lat); m.lngs.push(lng); }
                else out.skippedBadCoord++;
                if (pt[3]) m.feeders[String(pt[3])] = (m.feeders[String(pt[3])] || 0) + 1;
                if (pt[2]) m.users[String(pt[2])] = 1;
                m.counts[type]++; m.counts.total++;
            });
        });
        Object.keys(byDt).forEach(function (key) {
            var m = byDt[key];
            var feeder = Object.keys(m.feeders).sort(function (a, b) {
                return m.feeders[b] - m.feeders[a];
            })[0] || '';
            var lk = lookupByKey[key];
            var lat, lng, source;
            if (lk && validLatLng(lk.lat, lk.lng)) {
                lat = lk.lat; lng = lk.lng; source = 'lookup';
                out.lookupPositioned++;
            } else if (m.lats.length) {
                lat = Math.round(median(m.lats) * 1e6) / 1e6;
                lng = Math.round(median(m.lngs) * 1e6) / 1e6;
                source = 'captures';
                out.capturePositioned++;
            } else { out.skippedNoCoordDts++; return; }
            var name = (opts.nameOf && opts.nameOf(m.dtId)) || '';
            if (!name && lk && lk.name &&
                lk.name.toLowerCase() !== m.dtId.toLowerCase()) name = lk.name;
            out.markers.push({
                dtId: m.dtId, name: name, lat: lat, lng: lng,
                feeder: feeder || (lk && lk.feeder) || '',
                counts: m.counts,
                users: Object.keys(m.users).sort(),
                source: source
            });
        });
        out.markers.sort(function (a, b) { return b.counts.total - a.counts.total; });
        return out;
    }
    /* Reposition existing (date) markers onto lookup
       coordinates where available. NEVER adds markers — lookup
       DTs beyond the selected date do not appear (v20.6). */
    function mergeLookupMarkers(markers, lookupEntries) {
        var byKey = {};
        (lookupEntries || []).forEach(function (e) {
            if (!e || !(e.id || e.dt_id)) return;
            var key = normDtKey(e.id || e.dt_id);
            var lat = Number(e.lat), lng = Number(e.lng);
            if (key && validLatLng(lat, lng) && !byKey[key]) {
                byKey[key] = { lat: lat, lng: lng,
                    name: String(e.name || e.dt_name || '').trim() };
            }
        });
        return (markers || []).map(function (m) {
            var lk = byKey[normDtKey(m.dtId)];
            if (!lk) return m;
            var copy = Object.assign({}, m);
            copy.lat = lk.lat; copy.lng = lk.lng; copy.source = 'lookup';
            if (!copy.name && lk.name &&
                lk.name.toLowerCase() !== String(m.dtId).toLowerCase()) {
                copy.name = lk.name;
            }
            return copy;
        });
    }

    /* CSV coordinate import (the sample's fallback, kept):
       columns dt_id, dt_name, feeder, latitude, longitude —
       header names matched loosely, bad rows skipped. */
    function parseCoordCsv(text) {
        var lines = String(text || '').trim().split(/\r?\n/).filter(function (l) { return l.trim(); });
        if (lines.length < 2) return { markers: [], error: 'CSV needs a header row and at least one data row' };
        var split = function (line) {
            var out = [], cur = '', q = false;
            for (var i = 0; i < line.length; i++) {
                var c = line[i];
                if (q) {
                    if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
                    else if (c === '"') q = false;
                    else cur += c;
                } else if (c === '"') q = true;
                else if (c === ',') { out.push(cur); cur = ''; }
                else cur += c;
            }
            out.push(cur);
            return out.map(function (x) { return x.trim(); });
        };
        var head = split(lines[0]).map(function (h) { return h.toLowerCase().replace(/[\s\-]+/g, '_'); });
        var find = function (names) {
            for (var i = 0; i < names.length; i++) {
                var idx = head.indexOf(names[i]);
                if (idx !== -1) return idx;
            }
            return -1;
        };
        var la = find(['latitude', 'lat', 'y']);
        var lo = find(['longitude', 'lng', 'lon', 'long', 'x']);
        if (la < 0 || lo < 0) return { markers: [], error: 'CSV needs latitude and longitude columns' };
        var idC = find(['dt_id', 'dtid', 'id', 'dt_code']);
        var nmC = find(['dt_name', 'name', 'dt']);
        var feC = find(['feeder', 'feeder_name']);
        var markers = [], skipped = 0;
        lines.slice(1).forEach(function (line) {
            var a = split(line);
            var lat = Number(a[la]), lng = Number(a[lo]);
            if (!isFinite(lat) || !isFinite(lng) || !lat || !lng ||
                Math.abs(lat) > 90 || Math.abs(lng) > 180) { skipped++; return; }
            markers.push({
                dtId: idC >= 0 ? (a[idC] || '') : '',
                name: nmC >= 0 ? (a[nmC] || '') : '',
                feeder: feC >= 0 ? (a[feC] || '') : '',
                lat: lat, lng: lng,
                counts: { dss: 0, ht: 0, lt: 0, cust: 0, issues: 0, total: 0 },
                users: [], source: 'csv'
            });
        });
        return { markers: markers, skipped: skipped, error: markers.length ? '' : 'No valid coordinate rows in that CSV' };
    }

    /* Filter markers for the map (feeder + search text). */
    function filterMarkers(markers, feeder, query) {
        var q = String(query || '').trim().toLowerCase();
        return (markers || []).filter(function (m) {
            if (feeder && m.feeder !== feeder) return false;
            if (q && (String(m.dtId) + ' ' + String(m.name || '') + ' ' + String(m.feeder || ''))
                .toLowerCase().indexOf(q) === -1) return false;
            return true;
        });
    }

    /* Individual capture points for the selected date, by layer.
       Real spool coordinates only. Points with no DT ID are kept
       as points (they are real captures) but can have no line. */
    /* "Not Connected" however it was typed: trim, case-insensitive,
       spaces/hyphens/underscores collapsed ("Not-Connected",
       "NOT_CONNECTED", "not  connected " all count). Classic's
       counting uses the exact trimmed value; the map must never
       show fewer NC points than the dashboard counted. */
    function isNotConnectedStatus(v) {
        var s = String(v == null ? '' : v).trim().toLowerCase()
            .replace(/[\s\-_]+/g, ' ');
        return s === 'not connected' || /(^| )not connected( |$)/.test(s);
    }
    function extractMapPoints(payload, opts) {
        opts = opts || {};
        var selected = null;
        if (Array.isArray(opts.selectedFeeders)) {
            selected = {};
            opts.selectedFeeders.forEach(function (f) { selected[f] = true; });
        }
        var out = { points: [], counts: { cust: 0, lt: 0, ht: 0, issues: 0, notConn: 0 },
            noDt: 0, badCoord: 0, outsideSelected: 0, hasIssuesCategory: false,
            hasPointDetail: false, hasCustomerNo: false, hasConnStatus: false };
        if (!payload || !payload.points) return out;
        out.hasIssuesCategory = Array.isArray(payload.points.issues);
        var dts = payload.dts || [];
        ['cust', 'lt', 'ht', 'issues'].forEach(function (type) {
            (payload.points[type] || []).forEach(function (p) {
                if (!p) return;
                var feeder = String(p[3] || '');
                if (selected && feeder && !selected[feeder]) { out.outsideSelected++; return; }
                var lat = Number(p[0]), lng = Number(p[1]);
                if (!isFinite(lat) || !isFinite(lng) || !lat || !lng ||
                    Math.abs(lat) > 90 || Math.abs(lng) > 180) { out.badCoord++; return; }
                var dtId = (p[7] !== undefined && p[7] !== null && p[7] >= 0)
                    ? String(dts[p[7]] || '').trim() : '';
                if (!dtId) out.noDt++;
                out.counts[type]++;
                /* v20.7 spool extension: tuple[8]=customer_no,
                   tuple[9]=connection_status (additive; older
                   spools lack them and stay backward compatible).
                   Not Connected captures were always spooled with
                   the customer points — now they are identified
                   so they plot in their own colour/layer. */
                var customerNo = p[8] == null ? '' : String(p[8]).trim();
                var connStatus = p[9] == null ? '' : String(p[9]).trim();
                if (customerNo) { out.hasPointDetail = true; out.hasCustomerNo = true; }
                if (connStatus) { out.hasPointDetail = true; out.hasConnStatus = true; }
                var notConn = type === 'cust' && isNotConnectedStatus(connStatus);
                if (notConn) out.counts.notConn++;
                out.points.push({ type: type, lat: lat, lng: lng,
                    user: String(p[2] || ''), feeder: feeder,
                    fid: p[5] == null ? '' : String(p[5]),
                    building: String(p[6] || ''), dtId: dtId,
                    customerNo: customerNo, connStatus: connStatus,
                    notConn: notConn });
            });
        });
        return out;
    }
    function buildMapLines(points, markers, cap) {
        cap = cap || 5000;
        var byId = {};
        (markers || []).forEach(function (m) {
            if (m.dtId) byId[normDtKey(m.dtId)] = m;
        });
        var lines = [], total = 0;
        (points || []).forEach(function (p) {
            if (!p.dtId) return;
            var m = byId[normDtKey(p.dtId)];
            if (!m) return;
            total++;
            if (lines.length < cap) lines.push({ from: [p.lat, p.lng], to: [m.lat, m.lng], type: p.type, dtId: p.dtId });
        });
        return { lines: lines, total: total, capped: total > lines.length };
    }
    function filterMapPoints(points, feeder, query) {
        var q = String(query || '').trim().toLowerCase();
        return (points || []).filter(function (p) {
            if (feeder && p.feeder !== feeder) return false;
            if (q && (String(p.dtId) + ' ' + String(p.dtName || '') + ' ' +
                String(p.feeder || '') + ' ' +
                String(p.user || '') + ' ' + String(p.building || ''))
                .toLowerCase().indexOf(q) === -1) return false;
            return true;
        });
    }

    /* Robust concentration framing (v20.2): fit where captures
       are concentrated, not where a few mistaken GPS points flew
       away to. Method: Tukey IQR fence per axis
       (Q1 - 1.0*IQR .. Q3 + 1.0*IQR; tightened v20.7) over plotted coordinates,
       intersected with the data range. With fewer than 20
       coordinates everything is framed (no trimming). Outliers
       stay plotted and viewable by panning / Show all points;
       only the fitted bounds exclude them. */
    function quantile(sorted, q) {
        if (!sorted.length) return 0;
        var pos = (sorted.length - 1) * q;
        var base = Math.floor(pos), rest = pos - base;
        return sorted[base + 1] !== undefined
            ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
            : sorted[base];
    }
    function concentrationBounds(coords) {
        var pts = (coords || []).filter(function (c) {
            return c && isFinite(c[0]) && isFinite(c[1]);
        });
        if (!pts.length) return { bounds: null, outside: 0, total: 0, trimmed: false };
        var lats = pts.map(function (c) { return c[0]; }).sort(function (a, b) { return a - b; });
        var lngs = pts.map(function (c) { return c[1]; }).sort(function (a, b) { return a - b; });
        var minLat = lats[0], maxLat = lats[lats.length - 1];
        var minLng = lngs[0], maxLng = lngs[lngs.length - 1];
        if (pts.length >= 20) {
            var latQ1 = quantile(lats, 0.25), latQ3 = quantile(lats, 0.75);
            var lngQ1 = quantile(lngs, 0.25), lngQ3 = quantile(lngs, 0.75);
            var latIqr = latQ3 - latQ1, lngIqr = lngQ3 - lngQ1;
            minLat = Math.max(minLat, latQ1 - 1.0 * latIqr);
            maxLat = Math.min(maxLat, latQ3 + 1.0 * latIqr);
            minLng = Math.max(minLng, lngQ1 - 1.0 * lngIqr);
            maxLng = Math.min(maxLng, lngQ3 + 1.0 * lngIqr);
        }
        if (maxLat - minLat < 0.001) { minLat -= 0.0005; maxLat += 0.0005; }
        if (maxLng - minLng < 0.001) { minLng -= 0.0005; maxLng += 0.0005; }
        var outside = pts.filter(function (c) {
            return c[0] < minLat || c[0] > maxLat || c[1] < minLng || c[1] > maxLng;
        }).length;
        return {
            bounds: [[minLat, minLng], [maxLat, maxLng]],
            outside: outside, total: pts.length, trimmed: outside > 0
        };
    }

    /* Static map snapshot (v20.3): an inline SVG of the same
       points/lines/DT symbols, rendered at export time. Shown
       when map tiles are blocked (WhatsApp's restricted viewer)
       or offline, so the exported file never shows a blank map.
       Framed on the concentration area like the live map. */
    var POINT_COLOURS = { cust: '#22d3ee', notConn: '#f472b6', lt: '#f59e0b', ht: '#a78bfa',
        issues: '#ef4444', dss: '#facc15' };
    function staticMapSvg(markers, points, opts) {
        opts = opts || {};
        markers = markers || []; points = points || [];
        var W = 880, H = 520, PAD = 36;
        var coords = markers.concat(points).filter(function (p) {
            return isFinite(p.lat) && isFinite(p.lng);
        });
        var light = opts.theme === 'light';
        var bg = light ? '#eef3f9' : '#0e2237';
        var grid = light ? 'rgba(15,42,67,0.10)' : 'rgba(148,197,255,0.12)';
        var lineStroke = light ? 'rgba(15,42,67,0.35)' : 'rgba(255,255,255,0.28)';
        var labelFill = light ? '#0f2a43' : '#e8f2fb';
        var head = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + H +
            '" width="100%" height="100%" preserveAspectRatio="xMidYMid meet" role="img" ' +
            'aria-label="Static map snapshot of DT and capture points">';
        var gridSvg = '';
        for (var gx = PAD; gx < W; gx += 80)
            gridSvg += '<line x1="' + gx + '" y1="0" x2="' + gx + '" y2="' + H + '" stroke="' + grid + '"/>';
        for (var gy = PAD; gy < H; gy += 80)
            gridSvg += '<line x1="0" y1="' + gy + '" x2="' + W + '" y2="' + gy + '" stroke="' + grid + '"/>';
        if (!coords.length) {
            return { svg: head + '<rect width="' + W + '" height="' + H + '" fill="' + bg + '"/>' +
                gridSvg + '<text x="' + (W / 2) + '" y="' + (H / 2) + '" fill="' + labelFill +
                '" font-size="18" text-anchor="middle">No saved coordinates for this date yet</text></svg>',
                outside: 0, drawnPoints: 0, totalPoints: 0, drawnDts: 0 };
        }
        var conc = concentrationBounds(coords.map(function (p) { return [p.lat, p.lng]; }));
        var bounds = { minLat: conc.bounds[0][0], minLng: conc.bounds[0][1],
            maxLat: conc.bounds[1][0], maxLng: conc.bounds[1][1] };
        var latSpan = Math.max(bounds.maxLat - bounds.minLat, 0.0005);
        var lngSpan = Math.max(bounds.maxLng - bounds.minLng, 0.0005);
        var midLat = (bounds.minLat + bounds.maxLat) / 2;
        var kx = Math.cos(midLat * Math.PI / 180);
        var scale = Math.min((W - PAD * 2) / (lngSpan * kx), (H - PAD * 2) / latSpan);
        var x0 = (W - lngSpan * kx * scale) / 2, y0 = (H - latSpan * scale) / 2;
        function proj(p) {
            return [x0 + (p.lng - bounds.minLng) * kx * scale,
                y0 + (bounds.maxLat - p.lat) * scale];
        }
        function inside(p) {
            return p.lat >= bounds.minLat && p.lat <= bounds.maxLat &&
                p.lng >= bounds.minLng && p.lng <= bounds.maxLng;
        }
        var outside = coords.filter(function (p) { return !inside(p); }).length;
        var lines = buildMapLines(points, markers, 1200).lines.filter(function (l) {
            return inside({ lat: l.from[0], lng: l.from[1] }) &&
                inside({ lat: l.to[0], lng: l.to[1] });
        });
        var svg = head + '<rect width="' + W + '" height="' + H + '" fill="' + bg + '"/>' + gridSvg;
        lines.forEach(function (l) {
            var a = proj({ lat: l.from[0], lng: l.from[1] });
            var b = proj({ lat: l.to[0], lng: l.to[1] });
            svg += '<line x1="' + a[0].toFixed(1) + '" y1="' + a[1].toFixed(1) +
                '" x2="' + b[0].toFixed(1) + '" y2="' + b[1].toFixed(1) +
                '" stroke="' + lineStroke + '" stroke-width="0.7"/>';
        });
        var drawnPoints = 0;
        points.slice().sort(function (a, b) {
            return (a.notConn ? 1 : 0) - (b.notConn ? 1 : 0);
        }).forEach(function (p) {
            if (drawnPoints >= 2500 || !inside(p)) return;
            var xy = proj(p);
            svg += '<circle cx="' + xy[0].toFixed(1) + '" cy="' + xy[1].toFixed(1) +
                '" r="2.4" fill="' + (p.notConn ? POINT_COLOURS.notConn : (POINT_COLOURS[p.type] || POINT_COLOURS.cust)) +
                '" fill-opacity="0.85"/>';
            drawnPoints++;
        });
        var drawnDts = 0;
        markers.forEach(function (m) {
            if (!inside(m)) return;
            var xy = proj(m);
            var label = esc(m.name || m.dtId || 'DT');
            svg += '<g><title>' + label + (m.dtId ? ' (' + esc(m.dtId) + ')' : '') + '</title>' +
                '<circle cx="' + xy[0].toFixed(1) + '" cy="' + xy[1].toFixed(1) +
                '" r="10" fill="#facc15" stroke="#713f12" stroke-width="1.6"/>' +
                '<text x="' + xy[0].toFixed(1) + '" y="' + (xy[1] + 4).toFixed(1) +
                '" font-size="11" text-anchor="middle">⚡</text></g>';
            drawnDts++;
        });
        svg += '</svg>';
        return { svg: svg, outside: outside, drawnPoints: drawnPoints,
            totalPoints: points.length, drawnDts: drawnDts };
    }

    var api = {
        GROUPS: GROUPS, GROUP_NAMES: GROUP_NAMES,
        SHOW_FIRST: SHOW_FIRST,
        MAP_RENDER_CAP: MAP_RENDER_CAP, MAP_PAYLOAD_CAP: MAP_PAYLOAD_CAP,
        esc: esc, num: num, fmt: fmt, shortFeeder: shortFeeder,
        activeGroups: activeGroups, notConnTotalOf: notConnTotalOf,
        collectRows: collectRows, isSpecialDuty: isSpecialDuty,
        rowKey: rowKey, achievement: achievement,
        sumRows: sumRows, targetFigures: targetFigures,
        kpiTotals: kpiTotals, groupSummary: groupSummary,
        leaderboard: leaderboard, feederSets: feederSets, adjustCallbackAudit: adjustCallbackAudit, squashKey: squashKey,
        parseWeeklyCompletedRows: parseWeeklyCompletedRows,
        normalizeWeeklyCompleted: normalizeWeeklyCompleted,
        median: median, aggregateDtMarkers: aggregateDtMarkers,
        mergeLookupMarkers: mergeLookupMarkers,
        parseCoordCsv: parseCoordCsv, filterMarkers: filterMarkers,
        extractMapPoints: extractMapPoints, buildDateDtMarkers: buildDateDtMarkers,
        isNotConnectedStatus: isNotConnectedStatus,
        buildMapLines: buildMapLines,
        filterMapPoints: filterMapPoints, concentrationBounds: concentrationBounds,
        canonicaliseFeeders: canonicaliseFeeders, normFeederKey: normFeederKey,
        feederProgressHtml: feederProgressHtml,
        feederCategoryLabel: feederCategoryLabel, resolveDtName: resolveDtName,
        normDtKey: normDtKey, buildDtNameIndex: buildDtNameIndex,
        dtNameCoverage: dtNameCoverage,
        markerPopupHtml: markerPopupHtml, pointPopupHtml: pointPopupHtml,
        parseShareLink: parseShareLink, buildShareLink: buildShareLink,
        staticMapSvg: staticMapSvg
    };

    /* ================= Styles =================
       Dark navy operational theme from Sample 01 (bg #081522 /
       #0e2237, panels #102338 / #1a2c41, teal #0ea5a0, blue
       #245bba) plus a light theme. Everything is scoped under
       #liveOpsRoot so Classic / Command Centre styles are
       untouched. */
    var LO_CSS = [
        '#liveOpsRoot{display:none}',
        '#dashboardCapture.lo-on #liveOpsRoot{display:block}',
        '#dashboardCapture.lo-on>:not(.gis-hero):not(#liveOpsRoot){display:none!important}',
        '#dashboardCapture.lo-on #ccThemeSel{display:none}',
        /* v20.1: the hero header blends with the Live Operations
           Room below it (Immanuel: "let the theme on that also
           change to match what is below it"). Scoped to .lo-on, so
           Command Centre / Classic / Clock-In heroes are untouched;
           the theme attribute lives on #dashboardCapture so the
           exported HTML can bake it in and open already blended.
           Hero bottom edge = --lo-bg, capture background = --lo-bg:
           one surface, no clashing band. */
        '#dashboardCapture.lo-on{background:#081522;border-radius:16px;padding:12px}',
        '#dashboardCapture.lo-on .gis-hero{background:linear-gradient(180deg,#102338 0%,#0e2237 55%,#081522 100%)!important;border:1px solid #203b54;box-shadow:inset 0 1px 0 rgba(94,224,210,.14),0 14px 34px -20px rgba(14,165,160,.45)!important;color:#e7eef8;margin-bottom:12px}',
        '#dashboardCapture.lo-on .gis-hero-title{color:#e7eef8;text-shadow:0 2px 12px rgba(4,27,37,.6)}',
        '#dashboardCapture.lo-on .gis-hero-sub{color:#91a6bc}',
        '#dashboardCapture.lo-on .gis-hero-rule{height:4px;background:linear-gradient(90deg,transparent,rgba(14,165,160,.8),rgba(36,91,186,.8),transparent);box-shadow:0 4px 16px -8px rgba(14,165,160,.8)}',
        '#dashboardCapture.lo-on .cc-xmas-lights{display:none!important}',
        '#dashboardCapture.lo-on .hero-pill{background:rgba(20,46,68,.72);border-color:#254056;color:#dbe7f3}',
        '#dashboardCapture.lo-on .hero-pill:hover{background:rgba(14,165,160,.22);border-color:#0ea5a0}',
        '#dashboardCapture.lo-on .hero-pill-static:hover{background:rgba(20,46,68,.72);border-color:#254056}',
        '#dashboardCapture.lo-on .hero-pill-wa{background:rgba(37,211,102,.18);border-color:rgba(37,211,102,.5)}',
        '#dashboardCapture.lo-on .hero-pill-wa:hover{background:rgba(37,211,102,.34)}',
        '#dashboardCapture.lo-on .hero-date-nav{background:rgba(20,46,68,.72);border-color:#254056;color:#e7eef8}',
        '#dashboardCapture.lo-on .hero-arrow{background:#142e44;border:1px solid #254056;color:#dbe7f3}',
        '#dashboardCapture.lo-on .hero-arrow:hover{background:rgba(14,165,160,.3)}',
        '#dashboardCapture.lo-on .hero-select{background-color:rgba(20,46,68,.88);border-color:#254056;color:#e7eef8}',
        '#dashboardCapture.lo-on .hero-select:focus{outline-color:rgba(14,165,160,.65)}',
        '#dashboardCapture.lo-on .hero-datebar button.hero-select{background:linear-gradient(135deg,#0ea5a0,#245bba)!important;color:#fff!important;border:none!important}',
        /* Light theme: hero fades into the light room background */
        '#dashboardCapture.lo-on[data-lo-theme="light"]{background:#eef3f9}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .gis-hero{background:linear-gradient(180deg,#ffffff 0%,#f4f8fc 55%,#eef3f9 100%)!important;border-color:#d7e2ee;box-shadow:0 14px 30px -22px rgba(26,44,65,.35)!important;color:#1a2c41}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .gis-hero-overlay{filter:invert(1);opacity:.14}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .gis-hero-title{color:#1a2c41;text-shadow:none}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .gis-hero-sub{color:#5d7084}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .gis-hero-rule{background:linear-gradient(90deg,transparent,rgba(11,124,120,.75),rgba(36,91,186,.75),transparent);box-shadow:0 4px 14px -8px rgba(11,124,120,.55)}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-pill{background:#ffffff;border-color:#d7e2ee;color:#1a2c41}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-pill:hover{background:#eef7f6;border-color:#0b7c78}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-pill-static:hover{background:#ffffff;border-color:#d7e2ee}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-pill-wa{background:rgba(37,211,102,.14);border-color:rgba(22,163,74,.45)}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-pill-wa:hover{background:rgba(37,211,102,.28)}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-date-nav{background:#ffffff;border-color:#d7e2ee;color:#1a2c41}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-arrow{background:#f0f4f9;border-color:#d7e2ee;color:#1a2c41}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-arrow:hover{background:rgba(11,124,120,.16)}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-select{background-color:#ffffff;background-image:url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'12\' height=\'8\' viewBox=\'0 0 12 8\'%3E%3Cpath fill=\'%231a2c41\' d=\'M1 1l5 5 5-5\'/%3E%3C/svg%3E");border-color:#d7e2ee;color:#1a2c41}',
        '#dashboardCapture.lo-on[data-lo-theme="light"] .hero-datebar button.hero-select{background:linear-gradient(135deg,#0b7c78,#245bba)!important;color:#fff!important}',
        '#liveOpsRoot .lo-wrap{--lo-bg:#081522;--lo-panel:#102338;--lo-panel2:#142e44;--lo-head:#0e2237;--lo-line:#203b54;--lo-line2:#254056;--lo-tx:#e7eef8;--lo-mu:#91a6bc;--lo-mu2:#9db5ca;--lo-teal:#0ea5a0;--lo-teal2:#5ee0d2;--lo-blue:#245bba;--lo-ok:#7cf0c2;--lo-okbg:#16483f;--lo-warn:#ffd27a;--lo-warnbg:#493719;--lo-bad:#ff9eaa;--lo-badbg:#4a252d;--lo-input:#0b1d2c;background:var(--lo-bg);color:var(--lo-tx);border-radius:14px;padding:14px;font:14px/1.45 "DM Sans",Inter,"Segoe UI",Arial,sans-serif}',
        '#liveOpsRoot .lo-wrap[data-lo-theme="light"]{--lo-bg:#eef3f9;--lo-panel:#ffffff;--lo-panel2:#f0f4f9;--lo-head:#ffffff;--lo-line:#d7e2ee;--lo-line2:#e0e7ef;--lo-tx:#1a2c41;--lo-mu:#5d7084;--lo-mu2:#536a83;--lo-teal:#0b7c78;--lo-teal2:#245bba;--lo-ok:#166534;--lo-okbg:#dcfce7;--lo-warn:#92400e;--lo-warnbg:#fef3c7;--lo-bad:#991b1b;--lo-badbg:#fee2e2;--lo-input:#ffffff}',
        '#liveOpsRoot .lo-head{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:14px 16px;background:var(--lo-head);border:1px solid var(--lo-line);border-radius:13px;margin-bottom:12px}',
        '#liveOpsRoot .lo-brand{font-size:11px;letter-spacing:2px;color:var(--lo-teal2);font-weight:800}',
        '#liveOpsRoot .lo-head h2{font-size:20px;margin:3px 0;color:var(--lo-tx)}',
        '#liveOpsRoot .lo-muted{color:var(--lo-mu);font-size:11px}',
        '#liveOpsRoot .lo-live{color:var(--lo-ok);font-size:11px;font-weight:700;letter-spacing:.06em}',
        '#liveOpsRoot .lo-head-right{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
        '#liveOpsRoot .lo-btn{border:1px solid var(--lo-line);background:var(--lo-panel2);color:var(--lo-tx);border-radius:9px;padding:8px 12px;cursor:pointer;font-weight:700;font-size:12px}',
        '#liveOpsRoot .lo-btn:hover{border-color:var(--lo-teal)}',
        '#liveOpsRoot .lo-btn.on{background:var(--lo-teal);color:#041b25;border-color:var(--lo-teal)}',
        '#liveOpsRoot .lo-wrap[data-lo-theme="light"] .lo-btn.on{color:#fff}',
        '#liveOpsRoot .lo-btn:disabled{opacity:.55;cursor:wait}',
        '#liveOpsRoot .lo-nysc{display:flex;align-items:center;gap:9px;border:1px solid var(--lo-line);background:var(--lo-panel);border-radius:10px;padding:7px 11px}',
        '#liveOpsRoot .lo-nysc b{font-size:11px;letter-spacing:.05em}',
        '#liveOpsRoot .lo-switch{position:relative;width:46px;height:25px;flex:none;border-radius:99px;border:1px solid var(--lo-line);background:var(--lo-input);cursor:pointer;padding:0}',
        '#liveOpsRoot .lo-switch i{position:absolute;top:2px;left:2px;width:19px;height:19px;border-radius:50%;background:var(--lo-mu);transition:all .18s}',
        '#liveOpsRoot .lo-switch[aria-checked="true"]{background:var(--lo-teal);border-color:var(--lo-teal)}',
        '#liveOpsRoot .lo-switch[aria-checked="true"] i{left:23px;background:#fff}',
        '#liveOpsRoot .lo-switch:disabled{opacity:.5;cursor:not-allowed}',
        '#liveOpsRoot .lo-banner{border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:12.5px;font-weight:600}',
        '#liveOpsRoot .lo-banner.err{background:var(--lo-badbg);color:var(--lo-bad);border:1px solid var(--lo-bad)}',
        '#liveOpsRoot .lo-banner.ok{background:var(--lo-okbg);color:var(--lo-ok);border:1px solid var(--lo-ok)}',
        '#liveOpsRoot .lo-kpis{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:9px;margin-bottom:12px}',
        '#liveOpsRoot .lo-kpi{background:var(--lo-panel);border:1px solid var(--lo-line);border-radius:12px;padding:12px;cursor:pointer;text-align:left;color:var(--lo-tx);font:inherit}',
        '#liveOpsRoot .lo-kpi:hover{border-color:var(--lo-teal)}',
        '#liveOpsRoot .lo-kpi b{display:block;font-size:23px;color:var(--lo-teal2);line-height:1.15}',
        '#liveOpsRoot .lo-kpi span{font-size:10px;color:var(--lo-mu);text-transform:uppercase;letter-spacing:.04em}',
        '#liveOpsRoot .lo-kpi small{display:block;font-size:10.5px;color:var(--lo-mu);margin-top:2px}',
        '#liveOpsRoot .lo-cols{display:grid;grid-template-columns:1.4fr 1fr;gap:12px;margin-bottom:12px}',
        '#liveOpsRoot .lo-cols.equal{grid-template-columns:1fr 1fr}',
        '#liveOpsRoot .lo-card{background:var(--lo-panel);border:1px solid var(--lo-line);border-radius:13px;padding:14px;min-width:0;overflow-x:auto}',
        '#liveOpsRoot .lo-card h3{font-size:12px;letter-spacing:.7px;text-transform:uppercase;color:var(--lo-mu2);margin:0 0 11px}',
        '#liveOpsRoot .lo-mapbox{height:380px;border-radius:10px;overflow:hidden;border:1px solid var(--lo-line);position:relative;background:#182e3c}',
        '#liveOpsRoot .lo-map{height:100%;width:100%}',
        /* v20.7: the export mobile CSS `img,svg,canvas{max-width:100%}`
           collapsed Leaflet's canvas to width 0 (its pane has no
           width), hiding every capture point/lines in exported HTML
           while DT divIcons still showed. Never cap the map canvas. */
        '#liveOpsRoot .lo-map .leaflet-pane canvas{max-width:none!important}',
        '#liveOpsRoot .lo-mapsnapshot{position:absolute;inset:0;display:none;z-index:450}',
        '#liveOpsRoot .lo-mapsnapshot svg{display:block;width:100%;height:100%}',
        '#liveOpsRoot .lo-mapsnapshot-note{position:absolute;left:10px;right:10px;bottom:9px;background:rgba(11,29,44,.94);color:#d4e6f6;padding:7px 9px;border-radius:7px;font-size:10.5px}',
        '#liveOpsRoot .lo-mapbox.tiles-failed .lo-mapsnapshot{display:block}',
        '#liveOpsRoot .lo-mapbox.tiles-failed .lo-map{visibility:hidden}',
        '#liveOpsRoot .lo-mapbox.tiles-failed .lo-mapnote{display:none}',
        '#liveOpsRoot .lo-maptools{position:absolute;z-index:500;top:10px;left:52px;display:flex;gap:6px;flex-wrap:wrap}',
        '#liveOpsRoot .lo-maptools button{background:rgba(16,35,56,.94);border:1px solid #7692a6;color:#fff;padding:6px 9px;border-radius:7px;cursor:pointer;font-size:11px;font-weight:700}',
        '#liveOpsRoot .lo-maptools button.on{background:#0ea5a0;color:#041b25;border-color:#0ea5a0}',
        '#liveOpsRoot .lo-mapnote{position:absolute;z-index:500;bottom:9px;left:10px;right:10px;background:rgba(11,29,44,.92);padding:7px 9px;border-radius:7px;color:#d4e6f6;font-size:10.5px;pointer-events:none}',
        '#liveOpsRoot .lo-mapempty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;color:#d4e6f6;font-size:13px;background:linear-gradient(160deg,#102b42,#081522)}',
        '#liveOpsRoot .lo-mapctl{display:flex;gap:8px;flex-wrap:wrap;margin-top:9px;align-items:center}',
        '#liveOpsRoot .lo-input,#liveOpsRoot select.lo-input{background:var(--lo-input);color:var(--lo-tx);border:1px solid var(--lo-line);border-radius:8px;padding:7px 9px;font-size:12px}',
        '#liveOpsRoot .lo-seg{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}',
        '#liveOpsRoot .lo-feedcounts{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin-bottom:10px}',
        '#liveOpsRoot .lo-feedcount{background:var(--lo-panel2);border:1px solid var(--lo-line);border-radius:10px;padding:9px;cursor:pointer;text-align:left;color:var(--lo-tx);font:inherit}',
        '#liveOpsRoot .lo-feedcount.on{border-color:var(--lo-teal);box-shadow:inset 0 0 0 1px var(--lo-teal)}',
        '#liveOpsRoot .lo-feedcount b{display:block;font-size:19px;color:var(--lo-teal2)}',
        '#liveOpsRoot .lo-feedcount span{font-size:9.5px;color:var(--lo-mu);text-transform:uppercase}',
        '#liveOpsRoot .lo-tablewrap{overflow:auto;max-height:420px;border-radius:9px;border:1px solid var(--lo-line2)}',
        '#liveOpsRoot table{width:100%;border-collapse:collapse;font-size:11.5px}',
        '#liveOpsRoot th{text-align:left;padding:8px 7px;border-bottom:1px solid var(--lo-line2);white-space:nowrap;color:var(--lo-mu2);background:var(--lo-panel2);position:sticky;top:0;z-index:1}',
        '#liveOpsRoot td{padding:7px;border-bottom:1px solid var(--lo-line2);color:var(--lo-tx);vertical-align:top}',
        '#liveOpsRoot td.lo-num,#liveOpsRoot th.lo-num{text-align:right;font-variant-numeric:tabular-nums}',
        '#liveOpsRoot tfoot td{font-weight:800;background:var(--lo-panel2)}',
        '#liveOpsRoot .lo-pill{display:inline-block;border-radius:30px;padding:3px 8px;background:var(--lo-okbg);color:var(--lo-ok);font-size:10px;font-weight:700;white-space:nowrap}',
        '#liveOpsRoot .lo-pill.warn{background:var(--lo-warnbg);color:var(--lo-warn)}',
        '#liveOpsRoot .lo-pill.bad{background:var(--lo-badbg);color:var(--lo-bad)}',
        '#liveOpsRoot .lo-pill.info{background:var(--lo-panel2);color:var(--lo-mu2);border:1px solid var(--lo-line)}',
        '#liveOpsRoot .lo-bar{height:7px;background:var(--lo-panel2);border-radius:8px;overflow:hidden;min-width:56px}',
        '#liveOpsRoot .lo-bar i{display:block;height:100%;background:#0cb6a8}',
        '#liveOpsRoot .lo-showall{width:100%;margin-top:9px;border:1px solid var(--lo-line);background:var(--lo-panel2);color:var(--lo-teal2);border-radius:9px;padding:9px;cursor:pointer;font-weight:800;font-size:12px;letter-spacing:.04em}',
        '#liveOpsRoot .lo-audit{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}',
        '#liveOpsRoot .lo-audit div{padding:12px;background:var(--lo-panel2);border-radius:9px}',
        '#liveOpsRoot .lo-audit b{display:block;font-size:21px;color:var(--lo-tx)}',
        '#liveOpsRoot .lo-audit span{font-size:10px;color:var(--lo-mu);text-transform:uppercase}',
        '#liveOpsRoot .lo-alert{padding:11px;border-left:3px solid #e6a23c;background:var(--lo-warnbg);color:var(--lo-warn);border-radius:8px;font-size:11.5px;margin:8px 0}',
        '#liveOpsRoot .lo-good{padding:11px;border-left:3px solid var(--lo-teal);background:var(--lo-okbg);color:var(--lo-ok);border-radius:8px;font-size:11.5px;margin:8px 0}',
        '#liveOpsRoot details.lo-details{border:1px solid var(--lo-line);border-radius:9px;margin-top:9px;overflow:hidden}',
        '#liveOpsRoot details.lo-details summary{padding:10px 12px;cursor:pointer;color:var(--lo-teal2);font-weight:700;background:var(--lo-panel2);list-style:none;font-size:12px}',
        '#liveOpsRoot details.lo-details summary::-webkit-details-marker{display:none}',
        '#liveOpsRoot .lo-detailbody{padding:10px}',
        '#liveOpsRoot .lo-chips{display:flex;flex-wrap:wrap;gap:5px}',
        '#liveOpsRoot .lo-chips span{background:var(--lo-panel2);border:1px solid var(--lo-line);border-radius:99px;padding:3px 9px;font-size:11px}',
        '#liveOpsRoot .lo-group{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px}',
        '#liveOpsRoot .lo-groupcard{background:var(--lo-panel2);border:1px solid var(--lo-line);border-radius:11px;padding:12px}',
        '#liveOpsRoot .lo-groupcard h4{margin:0 0 6px;font-size:13px}',
        '#liveOpsRoot .lo-groupcard .lo-big{font-size:24px;font-weight:800;color:var(--lo-teal2)}',
        '#liveOpsRoot .lo-foot{font-size:10.5px;color:var(--lo-mu);padding:10px 3px 2px}',
        '#liveOpsRoot .lo-feederrow{cursor:pointer}',
        '#liveOpsRoot .lo-feederrow:hover td{background:var(--lo-panel2)}',
        '#liveOpsRoot .leaflet-container{background:#172b38;font:inherit}',
        '#liveOpsRoot .lo-legend{display:flex;gap:7px;flex-wrap:wrap;margin-top:9px}',
        '#liveOpsRoot .lo-legend label{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--lo-line);background:var(--lo-panel2);border-radius:99px;padding:5px 9px;font-size:11px;cursor:pointer}',
        '#liveOpsRoot .lo-dot{width:10px;height:10px;border-radius:50%;display:inline-block;border:1px solid rgba(255,255,255,.75)}',
        '#liveOpsRoot .lo-dticon{background:#facc15;border:2px solid #713f12;border-radius:50%;color:#713f12;display:flex;align-items:center;justify-content:center;font-weight:900;box-shadow:0 1px 5px rgba(0,0,0,.55)}',
        '#liveOpsRoot .lo-mapcard-expanded{position:fixed!important;inset:10px;z-index:9999;overflow:auto;background:var(--lo-panel)}',
        '#liveOpsRoot .lo-mapcard-expanded .lo-mapbox{height:calc(100vh - 190px);min-height:420px}',
        '#liveOpsRoot .lo-duty{display:block;font-size:10px;color:var(--lo-warn);font-weight:700;margin-top:2px}',
        '#liveOpsRoot .lo-callback-controls{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 10px}',
        '#liveOpsRoot .lo-callback-controls label{display:inline-flex;gap:6px;align-items:center;border:1px solid var(--lo-line);background:var(--lo-panel2);border-radius:9px;padding:7px 9px;font-size:11px;font-weight:700}',
        '.eih-ops-panel{border:1px solid #cbd5e1;border-radius:12px;background:#fff;padding:12px;margin:12px 0;color:#1e293b}',
        '.eih-ops-panel summary{cursor:pointer;font-weight:800;color:#0f766e}',
        '.eih-ops-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:10px}',
        '.eih-ops-list{max-height:330px;overflow:auto;border:1px solid #e2e8f0;border-radius:9px;padding:6px}',
        '.eih-ops-row{display:flex;gap:8px;align-items:center;padding:5px;border-bottom:1px solid #f1f5f9;font-size:12px}',
        '.eih-ops-row select{margin-left:auto;max-width:150px}',
        '.eih-ops-search{width:100%;box-sizing:border-box;padding:8px;border:1px solid #cbd5e1;border-radius:8px;margin:7px 0}',
        '.eih-ops-note{font-size:11.5px;color:#64748b;margin:6px 0}',
        '.eih-ops-msg{font-size:12px;font-weight:700;margin-top:8px}',
        '@media(max-width:760px){.eih-ops-grid{grid-template-columns:1fr}}',
        '@media(max-width:1100px){#liveOpsRoot .lo-kpis{grid-template-columns:repeat(4,1fr)}#liveOpsRoot .lo-cols,#liveOpsRoot .lo-cols.equal{grid-template-columns:1fr}}',
        '@media(max-width:640px){#liveOpsRoot .lo-kpis{grid-template-columns:repeat(2,1fr)}#liveOpsRoot .lo-wrap{padding:9px}#liveOpsRoot .lo-mapbox{height:300px}#liveOpsRoot .lo-feedcounts{grid-template-columns:repeat(3,1fr)}#liveOpsRoot .lo-audit{grid-template-columns:1fr}}'
    ].join('\n');

    /* ================= Renderers =================
       model: {
         dateLabel, dateRangeLabel, target, targetDays,
         nyscEnabled, isAdmin, exportMode,
         rows (active), nyscRows (historical when OFF),
         feeders: feederSets() result,
         audit: {hasSource,noAccess,ok,flagged:[rows],rangeStart,rangeEnd} | null,
         unauth: {violations:[...]} | null,
         markers: [...], mapNote, mapCappedFrom
       }
       state: {theme, feederSet, showAll:{}, expandedFeeder,
               mapLayer, feederFilter, dtSearch, banner} */

    function feederLabel(name, model, category) {
        if (!name) return '—';
        return '<span title="' + esc(name) + '" data-full-feeder="' + esc(name) + '">⚡ ' +
            esc(shortFeeder(name, model && model.exportMode)) + '</span>' +
            (category ? ' <span class="lo-muted">' + feederCategoryLabel(category) + '</span>' : '');
    }

    function statusPill(r, target) {
        if (r.perfExcluded) return '<span class="lo-pill warn" title="' + esc(r.dutyLabel || '') + '">Excluded from count</span>';
        var lbl = { absent: 'Absent', sick: 'Sick', excused: 'Excused', supervision: 'ON SUPERVISION' };
        if (r.status !== 'present') {
            return '<span class="lo-pill ' + (r.status === 'supervision' ? 'info' : 'bad') + '">' +
                esc(lbl[r.status] || r.status) + '</span>';
        }
        if (r.customStatus) return '<span class="lo-pill info">' + esc(r.customStatus) + '</span>';
        var p = achievement(r.total, target);
        return '<span class="lo-pill ' + (r.total >= target ? '' : 'warn') + '">' +
            r.total + ' ✓ (' + p + '%)</span>';
    }

    function remarkText(r, target) {
        var bits = [];
        if (r.status !== 'present') {
            if (r.excuseRemark) bits.push(r.excuseRemark + (r.status === 'excused' && r.excuseApproval ? ' (' + r.excuseApproval + ')' : ''));
        } else {
            var p = achievement(r.total, target);
            bits.push(p + '% of target (' + (p > 100 ? 'EXCEEDED' : p === 100 ? 'MET' : 'NOT MET') + ')');
            if (!r.total && r.zeroRemark) bits.push(r.zeroRemark);
        }
        if (r.dutyLabel) bits.push(r.dutyLabel);
        if (r.customRemark) bits.push(r.customRemark);
        if (r.notConnPending > 0) bits.push('Not Connected pending review and approval by supervisor');
        return bits.join(' · ') || '—';
    }

    function custCell(r) {
        var main = r.cust ? String(r.cust) : (r.custDirect !== null || r.custIndirect !== null ? '0' : '-');
        var sub = '';
        if (r.custDirect !== null || r.custIndirect !== null) {
            sub = '<span style="display:block;font-size:10px;color:var(--lo-mu)">Direct ' + num(r.custDirect) +
                '<br>Indirect ' + num(r.custIndirect) + '</span>';
        }
        if (r.notConnApproved > 0) {
            sub += '<span style="display:block;font-size:10px;color:var(--lo-ok)">(+' + r.notConnApproved + ' approved)</span>';
        }
        return main + sub;
    }

    function notConnCell(r) {
        if (!r.notConnTotal) return '-';
        var bits = [];
        if (r.notConnApproved > 0) bits.push('✓ ' + r.notConnApproved + ' approved');
        if (r.notConnPending > 0) bits.push(r.notConnPending + ' pending');
        return String(r.notConnTotal) + (bits.length
            ? '<span style="display:block;font-size:10px;color:var(--lo-mu)">' + bits.join('<br>') + '</span>' : '');
    }

    function showAllButton(key, total, state) {
        if (total <= SHOW_FIRST) return '';
        var open = !!(state.showAll && state.showAll[key]);
        return '<button type="button" class="lo-showall" onclick="loToggleShowAll(\'' + key + '\')">' +
            (open ? 'SHOW LESS ▴' : 'SHOW ALL (' + total + ') ▾') + '</button>';
    }
    function visibleSlice(list, key, state) {
        return (state.showAll && state.showAll[key]) ? list : list.slice(0, SHOW_FIRST);
    }

    function renderKpis(model, state) {
        var k = kpiTotals(model.rows, model.target);
        var cards = [
            ['Total captures', fmt(k.captures), k.staff + ' counted active staff' + (k.perfExcluded ? ' · ' + k.perfExcluded + ' excluded from count' : ''), 'loLeaderCard'],
            ['Customers enumerated', fmt(k.customers),
                k.hasSplit ? 'Direct ' + fmt(k.custDirect) + ' · Indirect ' + fmt(k.custIndirect) +
                    ' · Not Connected ' + fmt(k.notConnApproved) +
                    (k.notConnPending ? ' (+' + fmt(k.notConnPending) + ' pending approval)' : '') : '', 'loRegisters'],
            ['DT / DSS', fmt(k.dss), '', 'loMapCard'],
            ['HT poles', fmt(k.ht), '', 'loMapCard'],
            ['LT poles', fmt(k.lt), '', 'loMapCard'],
            ['Enumeration issues', fmt(k.issues), '', 'loCompliance'],
            ['Met target', k.met + ' / ' + k.working,
                k.compliancePct + '% · target ' + model.target + '/staff' +
                (model.targetDays > 1 ? ' (' + model.targetDays + ' days)' : ''), 'loGroupsCard']
            /* v20.8: no standalone Not Connected card — it is
               already inside Customers enumerated above, with the
               count distinguished in that card's subline. */
        ];
        return '<section class="lo-kpis" id="loKpis">' + cards.map(function (c) {
            return '<button type="button" class="lo-kpi" onclick="loJump(\'' + c[3] + '\')" title="Inspect">' +
                '<b>' + esc(c[1]) + '</b><span>' + esc(c[0]) + '</span>' +
                (c[2] ? '<small>' + esc(c[2]) + '</small>' : '') + '</button>';
        }).join('') + '</section>';
    }

    function renderMapCard(model, state) {
        state = state || {};
        var layersState = state.mapLayers || { dt: true, cust: true, notconn: true, lt: false, ht: false, issues: false, lines: true };
        var feedersWithMarkers = {};
        (model.markers || []).forEach(function (m) { if (m.feeder) feedersWithMarkers[m.feeder] = 1; });
        (model.mapPoints || []).forEach(function (pt) { if (pt.feeder) feedersWithMarkers[pt.feeder] = 1; });
        var feederOptions = Object.keys(feedersWithMarkers).sort().map(function (f) {
            return '<option value="' + esc(f) + '"' + (state.feederFilter === f ? ' selected' : '') + '>' +
                esc(shortFeeder(f, model.exportMode)) + '</option>';
        }).join('');
        var baseLayers = [['sat', 'Satellite'], ['hyb', 'Hybrid'], ['street', 'Street']].map(function (l) {
            return '<button type="button" class="' + (state.mapLayer === l[0] ? 'on' : '') +
                '" onclick="loSetMapLayer(\'' + l[0] + '\')">' + l[1] + '</button>';
        }).join('');
        var counts = model.mapCounts || {};
        var pointCounts = counts.points || {};
        var legendItems = [
            ['dt', '⚡ DT (transformer)', counts.dt || (model.markers || []).length, '#facc15'],
            ['cust', 'Customer points', pointCounts.cust || 0, '#22d3ee'],
            ['notconn', 'Not Connected points', pointCounts.notConn || 0, '#f472b6'],
            ['lt', 'LT poles', pointCounts.lt || 0, '#f59e0b'],
            ['ht', 'HT poles', pointCounts.ht || 0, '#a78bfa'],
            ['issues', 'Issue log points', pointCounts.issues || 0, '#f87171'],
            ['lines', 'Lines to DT', counts.lines || 0, '#e7eef8']
        ];
        var legend = '<div class="lo-legend" aria-label="Map legend and layers">' + legendItems.map(function (it) {
            return '<label><input type="checkbox" ' + (layersState[it[0]] ? 'checked' : '') +
                ' onchange="loToggleMapLayer(\'' + it[0] + '\',this.checked)"> ' +
                '<span class="lo-dot" style="background:' + it[3] + '"></span>' + esc(it[1]) +
                ' <b>(' + fmt(it[2]) + ')</b></label>';
        }).join('') + '</div>';
        var empty = !(model.markers || []).length && !(model.mapPoints || []).length;
        /* Static snapshot baked into the HTML: shown when map
           tiles are blocked (WhatsApp viewer) or offline. */
        var snapshot = empty ? '' :
            '<div class="lo-mapsnapshot" id="loMapSnapshot">' +
            staticMapSvg(model.markers || [], model.mapPoints || [], { theme: model.theme }).svg +
            '<div class="lo-mapsnapshot-note">Static map snapshot — satellite tiles could not load here. ' +
            'Open this file in a browser, or use the share link, for the live satellite map.</div></div>';
        return '<div class="lo-card' + (state.mapExpanded ? ' lo-mapcard-expanded' : '') + '" id="loMapCard"><h3>Satellite / hybrid DT intelligence map</h3>' +
            '<div class="lo-muted" style="margin:-5px 0 9px">Only the selected date\'s dashboard data: the DTs appearing in that date\'s captures and the individual capture points, with thin lines to their DT. No other DTs, no invented markers.</div>' +
            '<div class="lo-mapbox"><div class="lo-maptools">' + baseLayers +
            '<button type="button" onclick="loFitCoverage()" title="Frame the map tightly on the plotted DTs and capture points">⌖ Fit coverage</button>' +
            '<button type="button" onclick="loShowAllPoints()" title="Frame every plotted point, including far outliers">Show all points</button>' +
            '<button type="button" onclick="loToggleMapExpand()" title="Expand or close the enlarged map">' +
            (state.mapExpanded ? '✕ Close enlarged map' : '⛶ Expand map') + '</button></div>' +
            '<div id="loMap" class="lo-map"></div>' + snapshot +
            (empty
                ? '<div class="lo-mapempty"><div><b>No saved DT or capture-point coordinates for this report date yet.</b><br>' +
                  'Points appear here after this date\'s report is generated and saved (Save to Cloud), ' +
                  'from the same coordinate spool the GIS Map uses. You can also import a coordinate CSV below as a fallback.</div></div>'
                : '<div class="lo-mapnote" id="loMapNote">' + esc(model.mapNote || '') + '</div>') +
            '</div>' + legend +
            '<div class="lo-mapctl">' +
            '<select class="lo-input" id="loFeederFilter" onchange="loSetFeederFilter(this.value)" title="Filter map by feeder">' +
            '<option value="">All feeders in this date</option>' + feederOptions + '</select>' +
            '<input class="lo-input" id="loDtSearch" placeholder="🔍 Search DT, feeder, user or building…" value="' + esc(state.dtSearch || '') +
            '" oninput="loSetDtSearch(this.value)">' +
            '<label class="lo-muted">Fallback import: <input type="file" accept=".csv" onchange="loLoadCoords(event)" style="max-width:190px;font-size:11px"></label>' +
            '<span class="lo-muted">CSV columns: dt_id, dt_name, feeder, latitude, longitude</span>' +
            '</div></div>';
    }

    function renderFeederCard(model, state) {
        var fs = model.feeders;
        var set = state.feederSet || 'submissions';
        if (!fs.counts[set] && set !== 'total') set = fs.counts.assigned ? 'assigned' : 'total';
        var counts = [
            ['total', 'Total feeders', fs.counts.total],
            ['assigned', 'Assigned feeders', fs.counts.assigned],
            ['submissions', 'With submissions', fs.counts.submissions],
            ['completed', 'Completed feeders', fs.counts.completed || 0],
            ['pending', 'Pending feeders', fs.counts.pending]
        ];
        var list = fs[set] || [];
        var shown = visibleSlice(list, 'feeders', state);
        var rowsHtml = shown.map(function (e) {
            var open = state.expandedFeeder === e.feeder;
            var shownStatus = e.displayStatus || e.status || '—';
            var status = '<span class="lo-pill ' + (/^complet/i.test(shownStatus) ? '' : /^suspend/i.test(shownStatus) ? 'bad' : /^pend/i.test(shownStatus) ? 'warn' : 'info') + '">' +
                esc(shownStatus) + (e.isTop ? ' ★' : '') + '</span>';
            var capturesCell = e.weeklyCompleted
                ? '<b>' + fmt(e.capturesTillDate) + '</b>' +
                  '<span style="display:block;font-size:10px;color:var(--lo-mu)">consumer points till date</span>' +
                  (e.captures
                      ? '<span style="display:block;font-size:10px;color:var(--lo-mu)">+' +
                        fmt(e.captures) + ' on selected date</span>' : '')
                : '<b>' + fmt(e.captures) + '</b>';
            var progressCell = feederProgressHtml(e);
            var main = '<tr class="lo-feederrow" onclick="loToggleFeeder(\'' + esc(e.feeder).replace(/'/g, "\\'") + '\')" title="Inspect feeder">' +
                '<td>' + feederLabel(e.feeder, model, e.category) + '</td>' +
                '<td class="lo-num">' + e.enumerators.length + '</td>' +
                '<td class="lo-num">' + capturesCell + '</td>' +
                '<td>' + progressCell + '</td>' +
                '<td>' + status + '</td></tr>';
            if (!open) return main;
            var dts = (model.markers || []).filter(function (m) { return m.feeder === e.feeder; });
            var detail = '<tr><td colspan="5" style="background:var(--lo-panel2);word-break:break-word;white-space:normal">' +
                '<b>' + esc(e.feeder) + '</b> <span class="lo-muted">' + feederCategoryLabel(e.category) + '</span>' +
                ' · ' + fmt(e.captures) + ' captures on the selected date' +
                ' (DT/DSS ' + e.dss + ' · HT ' + e.ht + ' · Customers ' + e.cust +
                ' · LT ' + e.lt + ' · Issues ' + e.issues + ')' +
                (e.weeklyCompleted
                    ? ' · <b>' + fmt(e.capturesTillDate) +
                      ' consumer points till date</b> (weekly report' +
                      (fs.weeklyCompleted && fs.weeklyCompleted.fileName
                          ? ': ' + esc(fs.weeklyCompleted.fileName) : '') + ')'
                    : '') +
                '<div style="margin-top:6px"><span class="lo-muted">Enumerators (' + e.enumerators.length + '):</span> ' +
                (e.enumerators.length ? e.enumerators.map(esc).join(', ') : 'none assigned') + '</div>' +
                (dts.length
                    ? '<div style="margin-top:6px"><span class="lo-muted">DTs on map (' + dts.length + '):</span> ' +
                      dts.slice(0, 40).map(function (m) {
                          return '<button type="button" class="lo-btn" style="padding:2px 8px;margin:2px" onclick="loFocusDt(\'' +
                              esc(m.dtId).replace(/'/g, "\\'") + '\')">' + esc(m.name || m.dtId) + '</button>';
                      }).join('') + (dts.length > 40 ? ' <span class="lo-muted">+' + (dts.length - 40) + ' more</span>' : '') + '</div>'
                    : '<div class="lo-muted" style="margin-top:6px">No DT coordinates on the map for this feeder in this report.</div>') +
                '</td></tr>';
            return main + detail;
        }).join('');
        return '<div class="lo-card" id="loFeederCard"><h3>Feeder status &amp; activity</h3>' +
            '<div class="lo-feedcounts">' + counts.map(function (c) {
                return '<button type="button" class="lo-feedcount' + (set === c[0] ? ' on' : '') +
                    '" onclick="loSetFeederSet(\'' + c[0] + '\')"><b>' + c[2] + '</b><span>' + c[1] + '</span></button>';
            }).join('') + '</div>' +
            '<div class="lo-muted" style="margin-bottom:8px">Mapping progress: <b>' +
            (fs.completedPct || 0) + '%</b> of display feeders are Completed (' +
            (fs.counts.completed || 0) + ' of ' + fs.counts.total + ') · <b>' +
            fs.progressPct + '%</b> have ' + esc(fs.submissionsBasis) +
            ' on the selected date. Click a feeder to inspect its enumerators, captures and DTs.</div>' +
            '<div class="lo-tablewrap"><table><thead><tr><th>Feeder</th><th class="lo-num">Enumerators</th>' +
            '<th class="lo-num">Captures</th><th>Progress</th><th>Status</th></tr></thead><tbody>' +
            (rowsHtml || '<tr><td colspan="5" class="lo-muted" style="text-align:center;padding:14px">No feeders in this set for this report.</td></tr>') +
            '</tbody></table></div>' +
            showAllButton('feeders', list.length, state) +
            '<div class="lo-muted" style="margin-top:8px">Total = display feeders' +
            (fs.selectionSource === 'manual'
                ? ' (your saved selection in Classic)'
                : fs.selectionSource === 'allocation'
                    ? ' (Feeder Allocation Summary for this date — no manual selection saved)'
                    : ' (no selection saved yet, so Ongoing feeders are pre-selected)') +
            (fs.weeklyCount
                ? ', plus ' + fs.weeklyCount + ' completed feeder(s) from the weekly report (' +
                  fmt(fs.weeklyTillDate) + ' consumer points till date)'
                : '') +
            '. Assigned = display feeders where work was captured on the selected date. ' +
            'With submissions = display feeders with customer-enumeration submissions that date. ' +
            'Completed = display feeders with Completed status (typed in Classic or from the weekly report). ' +
            'Pending = display feeders not completed and with no work captured that date. ' +
            'The feeder with the most submissions shows Ongoing with progress against counted enumerators × daily target.</div></div>';
    }

    function renderLeaderboard(model, state) {
        var board = leaderboard(model.rows, model.target);
        var shown = visibleSlice(board, 'leader', state);
        var medal = ['🥇', '🥈', '🥉'];
        var rowsHtml = shown.map(function (r, i) {
            return '<tr><td>' + (i < 3 && r.total > 0 ? medal[i] : (i + 1)) + '</td>' +
                '<td><b>' + esc(r.fullname) + '</b>' +
                (r.staffId ? '<span style="display:block;font-size:10px;color:var(--lo-mu)">ID ' + esc(r.staffId) + '</span>' : '') +
                (r.dutyLabel ? '<span class="lo-duty">' + esc(r.dutyLabel) + '</span>' : '') + '</td>' +
                '<td>' + GROUP_NAMES[r.group] + '</td>' +
                '<td>' + feederLabel(r.feeder, model) + '</td>' +
                '<td class="lo-num"><b>' + r.total + '</b></td>' +
                '<td class="lo-num">' + r.cust + '</td>' +
                '<td class="lo-num">' + r.dss + '</td>' +
                '<td class="lo-num">' + r.ht + '</td>' +
                '<td class="lo-num">' + r.lt + '</td>' +
                '<td class="lo-num">' + r.issues + '</td>' +
                '<td class="lo-num">' + model.target + '</td>' +
                '<td><div class="lo-bar"><i style="width:' + Math.min(100, r.achievement) + '%"></i></div>' +
                '<span class="lo-muted">' + r.achievement + '%</span></td>' +
                '<td>' + statusPill(r, model.target) + '</td></tr>';
        }).join('');
        return '<div class="lo-card" id="loLeaderCard"><h3>Enumerator leaderboard</h3>' +
            '<div class="lo-muted" style="margin:-5px 0 9px">Top names stay visible. Expand to see every active staff member.</div>' +
            '<div class="lo-tablewrap"><table><thead><tr><th>#</th><th>Enumerator</th><th>Group</th><th>Feeder</th>' +
            '<th class="lo-num">Total</th><th class="lo-num">Cust</th><th class="lo-num">DT/DSS</th><th class="lo-num">HT</th>' +
            '<th class="lo-num">LT</th><th class="lo-num">Issues</th><th class="lo-num">Target</th><th>Achieved</th><th>Status</th></tr></thead><tbody>' +
            (rowsHtml || '<tr><td colspan="13" class="lo-muted" style="text-align:center;padding:14px">No staff in this report yet.</td></tr>') +
            '</tbody></table></div>' + showAllButton('leader', board.length, state) + '</div>';
    }

    function renderGroups(model, state) {
        var summary = groupSummary(model.rows, model.target);
        var cards = activeGroups(model.nyscEnabled).map(function (g) {
            var s = summary[g];
            if (!s) {
                return '<div class="lo-groupcard"><h4>' + GROUP_NAMES[g] + ' Enumerators</h4>' +
                    '<div class="lo-muted">No ' + GROUP_NAMES[g] + ' staff in this report.</div></div>';
            }
            return '<div class="lo-groupcard"><h4>' + GROUP_NAMES[g] + ' Enumerators · ' + s.staff + ' staff</h4>' +
                '<div class="lo-big">' + fmt(s.captures) + '</div>' +
                '<div class="lo-muted">captures · ' + fmt(s.customers) + ' customers</div>' +
                '<div style="margin-top:8px"><div class="lo-bar"><i style="width:' + Math.min(100, s.groupAchievement) + '%"></i></div>' +
                '<span class="lo-muted">' + s.groupAchievement + '% of group target (' + fmt(s.groupTarget) + ')</span></div>' +
                '<div class="lo-muted" style="margin-top:6px">' + s.present + ' present · ' + s.absent + ' absent · ' +
                s.met + '/' + s.working + ' met target (' + s.compliancePct + '%) · avg ' + s.avg + '/staff</div></div>';
        }).join('');
        var k = kpiTotals(model.rows, model.target);
        return '<div class="lo-card" id="loGroupsCard"><h3>Field deployment &amp; target progress</h3>' +
            '<div class="lo-group">' + cards + '</div>' +
            '<div class="lo-alert">Daily target: ' + model.target + ' captures per enumerator' +
            (model.targetDays > 1 ? ' over ' + model.targetDays + ' working days' : '') +
            '. ' + k.met + ' of ' + k.working + ' working staff met target (' + k.compliancePct + '% compliance)' +
            (k.excluded ? '; ' + k.excluded + ' on special duty excluded from Below target' : '') +
            (k.perfExcluded ? '; ' + k.perfExcluded + ' supervisor/Feeder Maps/Underground duty excluded from the daily performance count (their captures still count in capture/customer totals)' : '') +
            '. Keep attendance, excuse, supervision and correction remarks in the registers below.</div></div>';
    }

    function renderCompliance(model, state) {
        var audit = model.audit;
        var auditHtml;
        if (!audit || !audit.hasSource) {
            auditHtml = '<div class="lo-muted">No call-back form audit loaded for this date. Upload the customer enumeration file (or re-save this date) to run this audit.</div>';
        } else {
            var flagged = audit.flagged || [];
            var detailRows = flagged.map(function (r, i) {
                return '<tr><td>' + (i + 1) + '</td><td>' + esc(r.rowDate || '—') + '</td><td><b>' + esc(r.fullname) + '</b></td>' +
                    '<td>' + esc(r.custNo || '—') + '</td><td>' + esc(r.bldg || '—') + '</td>' +
                    '<td><b>' + esc(r.rawForm || '(blank)') + '</b></td><td>' + (r.reasons || []).map(esc).join('<br>') + '</td></tr>';
            }).join('');
            auditHtml =
                '<div class="lo-audit">' +
                '<div><b>' + fmt(audit.noAccess) + '</b><span>No Access captures</span></div>' +
                '<div><b>' + fmt(audit.ok) + '</b><span>Correctly pasted</span></div>' +
                '<div><b>' + flagged.length + '</b><span>Flagged for review</span></div></div>' +
                '<div class="lo-alert">Call-back form audit: missing, invalid, duplicated or out-of-range form numbers need follow-up. Issued range: ' +
                esc(audit.rangeStart) + '–' + esc(audit.rangeEnd) + '.' +
                (model.callbackExemptZero ? ' Zero callback numbers are currently exempt from flagging (' + fmt(audit.zeroExempt || 0) + ' exempt in this view).' : '') + '</div>' +
                (flagged.length
                    ? '<details class="lo-details"><summary>Open detailed call-back audit (' + flagged.length + ')</summary>' +
                      '<div class="lo-detailbody"><div class="lo-tablewrap"><table><thead><tr><th>#</th><th>Date</th><th>Enumerator</th>' +
                      '<th>Customer No</th><th>Building Code</th><th>Form No</th><th>Issue</th></tr></thead><tbody>' +
                      detailRows + '</tbody></table></div></div></details>'
                    : '<div class="lo-good">✅ All “No Access” captures carry a valid call-back form number within the issued range.</div>');
        }

        var unauth = model.unauth || { violations: [] };
        var violations = unauth.violations || [];
        var staffSet = {}, poles = 0;
        violations.forEach(function (v) { staffSet[v.fullname || v.username] = 1; poles += num(v.count); });
        var unauthHtml;
        if (!violations.length) {
            unauthHtml = '<div class="lo-good">✅ No unauthorized mapping flagged for this report.</div>';
        } else {
            var uRows = violations.map(function (v, i) {
                return '<tr><td>' + (i + 1) + '</td><td><b>' + esc(v.fullname || v.username) + '</b>' +
                    (v.isManual ? ' <span class="lo-pill warn">✋ Manual</span>' : '') + '</td>' +
                    '<td>' + esc(GROUP_NAMES[v.group] || v.group || '') + '</td>' +
                    '<td>' + feederLabel(v.assignedFeeder === '—' ? '' : v.assignedFeeder, model) + '</td>' +
                    '<td>' + feederLabel(v.unauthorizedFeeder, model) + '</td>' +
                    '<td class="lo-num"><b>' + num(v.count) + '</b></td>' +
                    '<td>' + esc((v.structures || []).join(', ')) + '</td></tr>';
            }).join('');
            unauthHtml =
                '<div class="lo-audit" style="grid-template-columns:repeat(2,1fr)">' +
                '<div><b>' + Object.keys(staffSet).length + '</b><span>Staff flagged</span></div>' +
                '<div><b>' + poles + '</b><span>Poles outside assigned feeder</span></div></div>' +
                '<details class="lo-details"><summary>Open unauthorized mapping details (' + violations.length + ')</summary>' +
                '<div class="lo-detailbody"><div class="lo-tablewrap"><table><thead><tr><th>#</th><th>Enumerator</th><th>Group</th>' +
                '<th>Assigned feeder</th><th>Unauthorized feeder</th><th class="lo-num">Poles</th><th>Structures</th></tr></thead><tbody>' +
                uRows + '</tbody></table></div></div></details>';
        }

        var k = kpiTotals(model.rows, model.target);
        var issuePeople = model.rows.filter(function (r) { return r.issues > 0; })
            .sort(function (a, b) { return b.issues - a.issues; });
        var absent = model.rows.filter(function (r) { return r.status === 'absent'; });
        var zero = model.rows.filter(function (r) { return r.status === 'present' && r.total === 0 && !isSpecialDuty(r) && !r.perfExcluded; });
        var ncPending = model.rows.filter(function (r) { return r.notConnPending > 0; });
        var chips = function (list, label) {
            if (!list.length) return '';
            return '<div style="margin-top:8px"><span class="lo-muted">' + label + ' (' + list.length + '):</span> ' +
                '<span class="lo-chips">' + list.slice(0, 30).map(function (r) {
                    return '<span>' + esc(r.fullname) + '</span>';
                }).join('') + (list.length > 30 ? '<span>+' + (list.length - 30) + ' more</span>' : '') + '</span></div>';
        };
        var exceptions =
            '<div class="lo-audit" style="grid-template-columns:repeat(4,1fr)">' +
            '<div><b>' + fmt(k.issues) + '</b><span>Enumeration issues</span></div>' +
            '<div><b>' + k.below + '</b><span>Below target</span></div>' +
            '<div><b>' + absent.length + '</b><span>Absent</span></div>' +
            '<div><b>' + fmt(k.notConnPending) + '</b><span>Not Connected pending</span></div></div>' +
            chips(issuePeople, 'Issues by enumerator') +
            chips(absent, 'Absent') +
            chips(zero, 'Present, zero captures') +
            chips(ncPending, 'Not Connected awaiting approval');

        var callbackControls = '';
        if (!model.exportMode && model.isAdmin) {
            callbackControls = '<div class="lo-callback-controls">' +
                '<label><input type="checkbox" ' + (model.callbackExemptZero ? 'checked' : '') +
                ' onchange="loSetCallbackSetting(\'callbackExemptZero\',this.checked)"> Exempt zero callback numbers from flagging</label>' +
                '<label><input type="checkbox" ' + (model.showCallbackAudit !== false ? 'checked' : '') +
                ' onchange="loSetCallbackSetting(\'showCallbackAudit\',this.checked)"> Show call-back audit in operational views</label></div>';
        } else if (model.callbackExemptZero) {
            callbackControls = '<div class="lo-muted" style="margin-bottom:8px">Zero callback numbers are exempt from flagging in this view.</div>';
        }
        if (model.showCallbackAudit === false) {
            return '<section id="loCompliance"><div class="lo-card"><h3>Unauthorized mapping monitor</h3>' + callbackControls + unauthHtml +
                '<h3 style="margin-top:16px">Operational exceptions</h3>' + exceptions + '</div></section>';
        }
        return '<section class="lo-cols equal" id="loCompliance">' +
            '<div class="lo-card"><h3>Performance &amp; compliance — integrated</h3>' + callbackControls + auditHtml + '</div>' +
            '<div class="lo-card"><h3>Unauthorized mapping monitor</h3>' + unauthHtml +
            '<h3 style="margin-top:16px">Operational exceptions</h3>' + exceptions + '</div></section>';
    }

    function registerTable(rows, model, state, key) {
        var sorted = rows.slice().sort(function (a, b) { return b.total - a.total; });
        var shown = visibleSlice(sorted, key, state);
        var t = sumRows(rows);
        var body = shown.map(function (r, i) {
            return '<tr><td>' + (i + 1) + '</td>' +
                '<td><b>' + esc(r.fullname) + '</b>' +
                (r.staffId ? '<span style="display:block;font-size:10px;color:var(--lo-mu)">ID ' + esc(r.staffId) + '</span>' : '') +
                (r.dutyLabel ? '<span class="lo-duty">' + esc(r.dutyLabel) + '</span>' : '') + '</td>' +
                '<td class="lo-num">' + (r.dss || '-') + '</td>' +
                '<td class="lo-num">' + (r.ht || '-') + '</td>' +
                '<td class="lo-num">' + custCell(r) + '</td>' +
                '<td class="lo-num">' + notConnCell(r) + '</td>' +
                '<td class="lo-num">' + (r.lt || '-') + '</td>' +
                '<td class="lo-num">' + (r.issues || '-') + '</td>' +
                '<td class="lo-num"><b>' + r.total + '</b></td>' +
                '<td>' + statusPill(r, model.target) + '</td>' +
                '<td>' + feederLabel(r.feeder, model) + '</td>' +
                '<td>' + esc(remarkText(r, model.target)) + '</td></tr>';
        }).join('');
        return '<div class="lo-tablewrap"><table><thead><tr><th>S/N</th><th>Full Name</th>' +
            '<th class="lo-num">DT/DSS</th><th class="lo-num">HT</th><th class="lo-num">Cust</th>' +
            '<th class="lo-num">Not Connected</th><th class="lo-num">LT</th><th class="lo-num">Issues</th>' +
            '<th class="lo-num">Total</th><th>Status</th><th>Feeder</th><th>Remark</th></tr></thead><tbody>' +
            (body || '<tr><td colspan="12" class="lo-muted" style="text-align:center;padding:14px">No staff in this register for this report.</td></tr>') +
            '</tbody><tfoot><tr><td></td><td>TOTAL (' + rows.length + ')</td>' +
            '<td class="lo-num">' + t.dss + '</td><td class="lo-num">' + t.ht + '</td>' +
            '<td class="lo-num">' + t.customers + '</td><td class="lo-num">' + t.notConnTotal + '</td>' +
            '<td class="lo-num">' + t.lt + '</td><td class="lo-num">' + t.issues + '</td>' +
            '<td class="lo-num">' + t.captures + '</td><td colspan="3"></td></tr></tfoot></table></div>' +
            showAllButton(key, sorted.length, state);
    }

    function renderRegisters(model, state) {
        var html = '<section id="loRegisters">';
        activeGroups(model.nyscEnabled).forEach(function (g) {
            var rows = model.rows.filter(function (r) { return r.group === g; });
            html += '<div class="lo-card" style="margin-bottom:12px"><h3>' + GROUP_NAMES[g] +
                ' Enumerators register (' + rows.length + ')</h3>' +
                registerTable(rows, model, state, 'reg-' + g) + '</div>';
        });
        if (!model.nyscEnabled) {
            var nyscRows = model.nyscRows || [];
            html += '<details class="lo-details" style="margin-bottom:12px"><summary>NYSC (inactive — historical records, ' +
                nyscRows.length + ' in this report) — preserved, excluded from operational figures above</summary>' +
                '<div class="lo-detailbody">' +
                '<div class="lo-muted" style="margin-bottom:8px">NYSC enumerators are currently deactivated (ENABLE NYSC ENUMERATORS is OFF). ' +
                'Their historical records remain stored and visible here and in Classic view; nothing has been deleted. ' +
                'Turn the setting ON when a new NYSC batch joins to restore them to the operational dashboard.</div>' +
                registerTable(nyscRows, model, state, 'reg-nysc-historical') +
                '</div></details>';
        }
        return html + '</section>';
    }

    function renderLiveOps(model, state) {
        state = state || {};
        var theme = state.theme === 'light' ? 'light' : 'dark';
        var hasData = model.rows.length || (model.nyscRows || []).length;
        var nyscControl;
        if (model.exportMode) {
            nyscControl = '<span class="lo-pill ' + (model.nyscEnabled ? '' : 'warn') + '">NYSC enumerators: ' +
                (model.nyscEnabled ? 'ENABLED' : 'OFF (inactive)') + '</span>';
        } else if (model.isAdmin) {
            nyscControl = '<div class="lo-nysc"><b>ENABLE NYSC ENUMERATORS</b>' +
                '<button type="button" class="lo-switch" id="loNyscSwitch" role="switch" aria-checked="' +
                (model.nyscEnabled ? 'true' : 'false') + '" ' + (state.nyscSaving ? 'disabled' : '') +
                ' onclick="loToggleNysc()" title="Admin setting: include or exclude the NYSC group from operational figures. Historical NYSC records are always preserved."><i></i></button>' +
                '<span class="lo-muted" id="loNyscState">' + (state.nyscSaving ? 'Saving…' : (model.nyscEnabled ? 'ON' : 'OFF')) + '</span></div>';
        } else {
            nyscControl = '<span class="lo-pill ' + (model.nyscEnabled ? '' : 'warn') + '" title="Only the admin can change this setting">NYSC enumerators: ' +
                (model.nyscEnabled ? 'ENABLED' : 'OFF (inactive)') + '</span>';
        }
        var banner = state.banner
            ? '<div class="lo-banner ' + (state.banner.kind === 'err' ? 'err' : 'ok') + '">' + esc(state.banner.text) + '</div>'
            : '';
        var head = '<div class="lo-head"><div>' +
            '<div class="lo-brand">AEDC · GIS ENUMERATION &amp; ASSET MAPPING</div>' +
            '<h2>2027 Live Operations Room</h2>' +
            '<div class="lo-muted">' + esc(model.dateLabel || '') +
            (model.dateRangeLabel ? ' · ' + esc(model.dateRangeLabel) : '') + '</div></div>' +
            '<div class="lo-head-right"><span class="lo-live">● OPERATIONS VIEW</span>' + nyscControl +
            '<button type="button" class="lo-btn" onclick="loToggleTheme()" title="Switch Live Operations Room theme">' +
            (theme === 'dark' ? '☀️ Light theme' : '🌙 Dark theme') + '</button></div></div>';

        if (!hasData) {
            return '<div class="lo-wrap" data-lo-theme="' + theme + '">' + head + banner +
                '<div class="lo-card" style="text-align:center;padding:34px"><h3>Live Operations Room</h3>' +
                '<div class="lo-muted">Upload data files and generate a report (or pick a saved date) to see live operations.</div></div></div>';
        }

        return '<div class="lo-wrap" data-lo-theme="' + theme + '">' + head + banner +
            renderKpis(model, state) +
            '<section class="lo-cols">' + renderMapCard(model, state) + renderFeederCard(model, state) + '</section>' +
            '<section class="lo-cols equal">' + renderLeaderboard(model, state) + renderGroups(model, state) + '</section>' +
            renderCompliance(model, state) +
            renderRegisters(model, state) +
            '<div class="lo-foot">Live Operations Room · same report data and calculations as Classic view and the Command Centre' +
            (model.nyscEnabled ? '.' : ' · NYSC excluded from operational figures while deactivated (Classic remains the complete record).') +
            ' Supervisors and selected Feeder Maps / Underground duty staff are excluded from daily performance denominators; their captures still count in capture/customer totals and they remain in registers, marked. Feeder names shortened for display; full names on hover' + (model.exportMode ? ' and in this export.' : '.') + '</div></div>';
    }

    api.LO_CSS = LO_CSS;
    api.renderLiveOps = renderLiveOps;
    api.renderKpis = renderKpis;
    api.renderMapCard = renderMapCard;
    api.renderFeederCard = renderFeederCard;
    api.renderLeaderboard = renderLeaderboard;
    api.renderGroups = renderGroups;
    api.renderCompliance = renderCompliance;
    api.renderRegisters = renderRegisters;
    api.statusPill = statusPill;
    api.remarkText = remarkText;

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.EihLiveOps = api;

    /* ================= Browser glue =================
       Everything below only runs in a browser. In the exported
       HTML, window.LO_EXPORT carries the model snapshot and the
       same renderers rebuild the view; Firebase/admin paths are
       guarded off. */
    if (typeof document === 'undefined') return;

    var LO_EXPORT_MODE = typeof global.LO_EXPORT !== 'undefined' && !!global.LO_EXPORT;
    var loState = {
        theme: 'dark', feederSet: 'submissions', showAll: {},
        expandedFeeder: '', mapLayer: 'hyb', feederFilter: '',
        dtSearch: '', banner: null, nyscSaving: false, csvMarkers: [],
        mapLayers: { dt: true, cust: true, notconn: true, lt: false, ht: false, issues: false, lines: true },
        mapExpanded: false
    };
    /* v20.2 operational settings (RTDB settings/* + mirrors) */
    var loOpsSettings = { displayFeeders: null, perfExclusions: [],
        callbackExemptZero: false, showCallbackAudit: true,
        weeklyCompletedFeeders: null };
    var loPanel = { open: false, feederSearch: '', peopleSearch: '',
        pendingFeeders: null, pendingPeople: null, msg: '', saving: false,
        bulkTicked: {}, weeklyPreview: null };
    var loViewOn = false;
    var loModel = null;
    var loSignature = '';
    var loNyscEnabled = false; /* OFF by default (2026-12-28) */
    var loOwnSource = '';
    var loSpoolCache = {};     /* dateKey -> {markers, note} */
    var loSpoolLoading = {};
    var loMap = null, loTileLayers = {}, loMarkerLayer = null, loMarkerByDt = {};
    var loMapView = null;      /* {lat,lng,zoom} preserved across renders */
    /* v20.4: Field Manager DT name library (Firestore `dts`),
       loaded when signed in as staff; entries {id,name,feeder,
       lat,lng}. Names also cached on this device (same treatment
       as the legacy eih_dtLookup copy) so a signed-out revisit on
       the same device still names DTs. */
    var loFmDtEntries = [], loFmDtLoading = false, loFmDtLoaded = false;
    var loDtNameIndexCache = null;

    function loEl(id) { return document.getElementById(id); }
    function loIsAdmin() {
        try { return typeof isAdminMode !== 'undefined' && !!isAdminMode; } catch (e) { return false; }
    }
    function loShowStatus(msg, kind) {
        try { if (typeof showStatus === 'function') showStatus(msg, kind); } catch (e) {}
    }
    function loStore(key, val) {
        try {
            if (val === undefined) return localStorage.getItem(key);
            localStorage.setItem(key, val);
        } catch (e) { return null; }
    }

    /* ---- DT name sources (v20.4) ----
       Merged, in priority order: Field Manager saved lookup
       (Firestore `dts`, staff sign-in), legacy DT lookup library
       (global dtLookup, then the device copy eih_dtLookup),
       device-cached Field Manager names, saved-dashboard
       snapshot names. Any source may be absent; resolution
       degrades honestly to the DT ID. */
    function loLocalDtLookup() {
        try {
            var o = JSON.parse(localStorage.getItem('eih_dtLookup') || '{}');
            return o && typeof o === 'object' ? o : null;
        } catch (e) { return null; }
    }
    function loCachedFmNames() {
        try {
            var o = JSON.parse(localStorage.getItem('eih_fmDtNames') || '{}');
            return o && typeof o === 'object' ? o : null;
        } catch (e) { return null; }
    }
    function loDtNameIndex(snapshotNames) {
        var legacy = null;
        try { legacy = (typeof dtLookup !== 'undefined' && dtLookup) || null; } catch (e) {}
        if (!snapshotNames) {
            try {
                snapshotNames = (typeof reportResults !== 'undefined' && reportResults &&
                    reportResults.ccDt && reportResults.ccDt.names) || null;
            } catch (e) {}
        }
        return buildDtNameIndex(loFmDtEntries, legacy, loLocalDtLookup(),
            loCachedFmNames(), snapshotNames);
    }
    /* For the legacy page's ccDtName(): names the Command Centre
       snapshot should carry into saved dashboards, so public /
       share-link visitors see them too after a save. */
    global.eihDtNameExtra = function (id) {
        try {
            if (!loDtNameIndexCache) loDtNameIndexCache = loDtNameIndex(null);
            return loDtNameIndexCache[normDtKey(id)] || '';
        } catch (e) { return ''; }
    };
    function loLoadFmDtNames() {
        if (LO_EXPORT_MODE || loFmDtLoading || loFmDtLoaded) return;
        try {
            if (typeof firebase === 'undefined' || !firebase.firestore ||
                !firebase.auth || !firebase.auth().currentUser) return;
            loFmDtLoading = true;
            var db = firebase.firestore();
            Promise.all([
                db.collection('dts').get(),
                db.collection('feeders').get().catch(function () { return null; })
            ]).then(function (res) {
                var feederName = {};
                if (res[1]) res[1].forEach(function (doc) {
                    var d = doc.data() || {};
                    if (d.feeder_id) feederName[String(d.feeder_id)] = d.feeder_name || '';
                });
                var entries = [], names = {};
                res[0].forEach(function (doc) {
                    var d = doc.data() || {};
                    var id = d.dt_id || doc.id;
                    if (!id) return;
                    entries.push({ id: String(id), name: d.dt_name || '',
                        feeder: feederName[String(d.feeder_id || '')] || '',
                        lat: d.lat, lng: d.lng });
                    if (d.dt_name) names[normDtKey(id)] = d.dt_name;
                });
                loFmDtEntries = entries;
                loFmDtLoaded = true;
                loFmDtLoading = false;
                loDtNameIndexCache = null;
                try { localStorage.setItem('eih_fmDtNames', JSON.stringify(names)); } catch (e) {}
                /* Names may have arrived after the map/model was
                   built — re-resolve and re-render (v20.4). */
                loSignature = '';
                if (loViewOn) loRender(true);
            }).catch(function (err) {
                /* Not staff / rules deny / offline: keep other
                   sources, never block the dashboard. */
                loFmDtLoading = false;
                try { console.error('Field Manager DT names load', err); } catch (e) {}
            });
        } catch (e) { loFmDtLoading = false; }
    }

    function loNormalizeList(v) {
        if (!v) return null;
        if (typeof v === 'object' && !Array.isArray(v) &&
            v.source === 'allocation') return null;
        if (Array.isArray(v)) return v.filter(Boolean).map(String);
        if (typeof v === 'object') {
            if (Array.isArray(v.feeders)) return v.feeders.filter(Boolean).map(String);
            if (Array.isArray(v.usernames)) return v.usernames.filter(Boolean).map(String);
            return Object.keys(v).sort().map(function (k) { return v[k]; }).filter(Boolean).map(String);
        }
        return null;
    }
    function loSupervisorKeys() {
        try {
            if (typeof global.eihSupervisorKeys === 'function') return global.eihSupervisorKeys() || {};
        } catch (e) {}
        return {};
    }
    function loOpsSettingsCopy() {
        return {
            displayFeeders: loOpsSettings.displayFeeders ? loOpsSettings.displayFeeders.slice() : null,
            perfExclusions: loOpsSettings.perfExclusions.slice(),
            callbackExemptZero: !!loOpsSettings.callbackExemptZero,
            showCallbackAudit: loOpsSettings.showCallbackAudit !== false,
            weeklyCompletedFeeders: loOpsSettings.weeklyCompletedFeeders
                ? JSON.parse(JSON.stringify(loOpsSettings.weeklyCompletedFeeders))
                : null,
            supervisorKeys: loSupervisorKeys()
        };
    }
    function loAdoptOpsSetting(key, value) {
        loOpsSettings[key] = value;
        var mirrorKey = { displayFeeders: 'eih.displayFeeders', perfExclusions: 'eih.perfExclusions',
            callbackExemptZero: 'eih.callbackExemptZero', showCallbackAudit: 'eih.showCallbackAudit',
            weeklyCompletedFeeders: 'eih.weeklyCompletedFeeders' }[key];
        if (mirrorKey) loStore(mirrorKey, JSON.stringify(value));
        loSignature = '';
    }
    function loLoadOpsSettingsLocal() {
        try {
            var df = loStore('eih.displayFeeders');
            if (df) loOpsSettings.displayFeeders = loNormalizeList(JSON.parse(df));
            var pe = loStore('eih.perfExclusions');
            if (pe) loOpsSettings.perfExclusions = loNormalizeList(JSON.parse(pe)) || [];
            var cz = loStore('eih.callbackExemptZero');
            if (cz) loOpsSettings.callbackExemptZero = JSON.parse(cz) === true;
            var sc = loStore('eih.showCallbackAudit');
            if (sc) loOpsSettings.showCallbackAudit = JSON.parse(sc) !== false;
            var wk = loStore('eih.weeklyCompletedFeeders');
            if (wk) loOpsSettings.weeklyCompletedFeeders =
                normalizeWeeklyCompleted(JSON.parse(wk));
        } catch (e) {}
    }
    function loRefreshOpsSettings() {
        if (LO_EXPORT_MODE) return;
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized ||
                typeof database === 'undefined') return;
            database.ref('settings').once('value').then(function (snap) {
                var v = snap.val() || {};
                var changed = false;
                if (v.displayFeeders !== undefined && v.displayFeeders !== null) {
                    loAdoptOpsSetting('displayFeeders', loNormalizeList(v.displayFeeders)); changed = true;
                }
                if (v.weeklyCompletedFeeders !== undefined &&
                    v.weeklyCompletedFeeders !== null) {
                    loAdoptOpsSetting('weeklyCompletedFeeders',
                        normalizeWeeklyCompleted(v.weeklyCompletedFeeders));
                    changed = true;
                }
                if (v.perfExclusions !== undefined && v.perfExclusions !== null) {
                    loAdoptOpsSetting('perfExclusions', loNormalizeList(v.perfExclusions) || []); changed = true;
                }
                if (v.callbackExemptZero !== undefined && v.callbackExemptZero !== null) {
                    loAdoptOpsSetting('callbackExemptZero', !!v.callbackExemptZero); changed = true;
                }
                if (v.showCallbackAudit !== undefined && v.showCallbackAudit !== null) {
                    loAdoptOpsSetting('showCallbackAudit', !!v.showCallbackAudit); changed = true;
                }
                if (changed) loAfterOpsSettingChange();
            }).catch(function () { /* keep local mirrors/defaults */ });
        } catch (e) {}
    }
    function loAfterOpsSettingChange() {
        loSignature = '';
        if (loViewOn) loRender(true);
        try { loRenderClassicPanel(); } catch (e) {}
        try {
            var cap = loEl('dashboardCapture');
            if (cap && cap.classList.contains('cc-on') && typeof ccRenderAll === 'function') ccRenderAll();
        } catch (e) {}
        try { if (typeof buildCallbackFormPanel === 'function') buildCallbackFormPanel(); } catch (e) {}
        try { if (typeof renderTargetKpis === 'function') renderTargetKpis(); } catch (e) {}
    }
    function loSaveOpsSetting(key, value, label) {
        if (LO_EXPORT_MODE) return Promise.resolve(false);
        if (!loIsAdmin()) {
            loState.banner = { kind: 'err', text: 'Only the admin can change ' + label + '.' };
            loPanel.msg = loState.banner.text;
            loAfterOpsSettingChange();
            return Promise.resolve(false);
        }
        if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized ||
            typeof database === 'undefined') {
            loState.banner = { kind: 'err', text: 'Not connected to the database — ' + label + ' has NOT changed. Sign in as admin and try again.' };
            loPanel.msg = loState.banner.text;
            loAfterOpsSettingChange();
            return Promise.resolve(false);
        }
        loPanel.saving = true;
        var storedValue = key === 'displayFeeders'
                ? (Array.isArray(value) ? { feeders: value } : { source: 'allocation' })
            : key === 'perfExclusions' ? { usernames: value }
            : key === 'weeklyCompletedFeeders'
                ? (value || { feeders: [], fileName: '', uploadedAt: Date.now(), cleared: true })
            : value;
        return database.ref('settings/' + key).set(storedValue).then(function () {
            loPanel.saving = false;
            loAdoptOpsSetting(key, value);
            loState.banner = { kind: 'ok', text: label + ' saved.' };
            loPanel.msg = label + ' saved.';
            loAfterOpsSettingChange();
            loShowStatus(label + ' saved', 'success');
            return true;
        }).catch(function (err) {
            loPanel.saving = false;
            loState.banner = { kind: 'err', text: 'Could not save ' + label + ' — it has NOT changed. Likely cause: the corrected database rules (settings node) are not published yet, or this sign-in is not the admin account.' };
            loPanel.msg = loState.banner.text;
            loAfterOpsSettingChange();
            loShowStatus(label + ' not saved', 'error');
            try { console.error('ops setting save', key, err); } catch (e) {}
            return false;
        });
    }
    function loSetCallbackSetting(key, checked) {
        loSaveOpsSetting(key, !!checked,
            key === 'callbackExemptZero' ? 'Zero callback exemption' : 'Call-back audit visibility');
    }
    /* One feeder-status write; resolves true only after the
       database confirms. Shared by single + bulk updates. */
    function loWriteFeederStatus(feeder, status) {
        var key = String(feeder).replace(/[.#$/[\]]/g, '_');
        var ref = database.ref('feederCompletionStatus/' + key);
        var write = status ? ref.set({ feeder: feeder, status: status }) : ref.remove();
        return write.then(function () {
            try {
                if (typeof feederCompletionStatus !== 'undefined' && feederCompletionStatus) {
                    if (status) feederCompletionStatus[feeder] = status;
                    else delete feederCompletionStatus[feeder];
                }
            } catch (e) {}
            return true;
        }).catch(function (err) {
            try { console.error('feeder status save', feeder, err); } catch (e) {}
            return false;
        });
    }
    function loAfterFeederStatusChange() {
        loSignature = '';
        if (loViewOn) loRender(true);
        loRenderClassicPanel();
        try { if (typeof renderFeederSummary === 'function') renderFeederSummary(); } catch (e) {}
        try {
            var cap = loEl('dashboardCapture');
            if (cap && cap.classList.contains('cc-on') && typeof ccRenderAll === 'function') ccRenderAll();
        } catch (e) {}
    }
    function loSetFeederStatus(feeder, status) {
        if (!loIsAdmin()) { loPanel.msg = 'Only the admin can change feeder status.'; loRenderClassicPanel(); return; }
        if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized ||
            typeof database === 'undefined') {
            loPanel.msg = 'Not connected — feeder status has NOT changed.';
            loRenderClassicPanel(); return;
        }
        loPanel.saving = true; loRenderClassicPanel();
        loWriteFeederStatus(feeder, status).then(function (ok) {
            loPanel.saving = false;
            if (ok) {
                loPanel.msg = 'Feeder status saved: ' + shortFeeder(feeder) + ' = ' + (status || '(cleared)');
                loAfterFeederStatusChange();
                loShowStatus('Feeder status saved', 'success');
            } else {
                loPanel.msg = 'Could not save feeder status — it has NOT changed. Likely cause: database rules not published or this sign-in is not the admin account.';
                loRenderClassicPanel();
                loShowStatus('Feeder status not saved', 'error');
            }
        });
    }
    /* Bulk status: ticked feeders, one status, sequential
       confirm-then-success writes; failures named loudly. */
    function loPanelBulkApplyStatus() {
        var ticked = Object.keys(loPanel.bulkTicked).filter(function (f) { return loPanel.bulkTicked[f]; });
        if (!ticked.length) {
            loPanel.msg = 'Tick at least one feeder (left-hand tick boxes) before applying a bulk status.';
            loRenderClassicPanel(); return;
        }
        if (!loIsAdmin()) { loPanel.msg = 'Only the admin can change feeder status.'; loRenderClassicPanel(); return; }
        if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized ||
            typeof database === 'undefined') {
            loPanel.msg = 'Not connected — no feeder status has changed.';
            loRenderClassicPanel(); return;
        }
        var sel = loEl('loBulkStatus');
        var custom = loEl('loBulkCustomStatus');
        var status = custom && custom.value.trim() ? custom.value.trim()
            : (sel ? sel.value : '');
        loPanel.saving = true;
        loPanel.msg = 'Applying "' + (status || '(cleared)') + '" to ' + ticked.length + ' feeder(s)…';
        loRenderClassicPanel();
        var failed = [], done = 0;
        var chain = Promise.resolve();
        ticked.forEach(function (feeder) {
            chain = chain.then(function () {
                return loWriteFeederStatus(feeder, status).then(function (ok) {
                    if (ok) done++; else failed.push(shortFeeder(feeder));
                });
            });
        });
        chain.then(function () {
            loPanel.saving = false;
            loPanel.msg = 'Bulk status "' + (status || '(cleared)') + '": saved for ' + done +
                ' of ' + ticked.length + ' feeder(s).' +
                (failed.length
                    ? ' FAILED for: ' + failed.join(', ') +
                      ' — those have NOT changed. Likely cause: database rules not published or this sign-in is not the admin account.'
                    : '');
            if (!failed.length) loPanel.bulkTicked = {};
            loAfterFeederStatusChange();
            loShowStatus(failed.length ? 'Bulk status partly failed — see panel' : 'Bulk feeder status saved',
                failed.length ? 'error' : 'success');
        });
    }
    function loPanelBulkToggle(input) {
        loPanel.bulkTicked[input.getAttribute('data-bulk-feeder')] = !!input.checked;
        loPanel.open = true;
        /* Update the count in place — re-rendering the whole panel
           on every tick would lose scroll/search position. */
        var n = Object.keys(loPanel.bulkTicked).filter(function (f) { return loPanel.bulkTicked[f]; }).length;
        var el = loEl('loBulkCount');
        if (el) el.textContent = n + ' feeder(s) ticked';
    }
    function loPanelBulkTickShown() {
        document.querySelectorAll('#eihOpsPanel [data-bulk-feeder]').forEach(function (box) {
            var row = box.closest('[data-search]');
            if (!row || row.style.display !== 'none') loPanel.bulkTicked[box.getAttribute('data-bulk-feeder')] = true;
        });
        loPanel.open = true; loRenderClassicPanel();
    }
    function loPanelBulkUntickAll() {
        loPanel.bulkTicked = {};
        loPanel.open = true; loRenderClassicPanel();
    }
    function loPanelBulkDisplay(on) {
        var ticked = Object.keys(loPanel.bulkTicked).filter(function (f) { return loPanel.bulkTicked[f]; });
        if (!ticked.length) {
            loPanel.msg = 'Tick at least one feeder first.';
            loRenderClassicPanel(); return;
        }
        var info = loPanelFeederInfo();
        var current = loPanel.pendingFeeders ||
            (loOpsSettings.displayFeeders || loPanelDefaultFeeders(info)).slice();
        current = current.map(function (f) { return canonName(info.canon, f); });
        ticked.forEach(function (f) {
            if (on) { if (current.indexOf(f) === -1) current.push(f); }
            else current = current.filter(function (x) { return x !== f; });
        });
        loPanel.pendingFeeders = current;
        loPanel.msg = ticked.length + ' feeder(s) ' + (on ? 'ticked for display' : 'unticked from display') +
            ' — press "Save feeder selection" to save.';
        loPanel.open = true; loRenderClassicPanel();
    }

    /* ---------- Model from the live page ---------- */
    function loBuildModel() {
        if (LO_EXPORT_MODE) return global.LO_EXPORT;
        var report = null;
        try { report = (typeof reportResults !== 'undefined') ? reportResults : null; } catch (e) {}
        report = report || { aedc: { results: [] }, bss: { results: [] }, nysc: { results: [] } };
        var s = report.dateKey || '', e = report.endDateKey || s;
        var days = 1;
        try {
            if (report.isDateRange && typeof perfExpectedDays === 'function') days = perfExpectedDays() || 1;
        } catch (err) {}
        var daily = 30;
        try { if (typeof perfDailyTarget === 'function') daily = perfDailyTarget() || 30; } catch (err) {}

        var collected = collectRows(report, {
            nyscEnabled: loNyscEnabled,
            perfExclusions: loOpsSettings.perfExclusions,
            supervisorKeys: loSupervisorKeys(),
            feederOf: function (r) {
                var override = '', assignedOverride = '';
                try { override = (typeof fvSessionOverrides !== 'undefined' && fvSessionOverrides[r.username]) || ''; } catch (err) {}
                try { assignedOverride = (typeof feederOverrides !== 'undefined' && feederOverrides[r.username]) || ''; } catch (err) {}
                var assigned = override || assignedOverride || r.savedFeeder || '';
                var worked = '';
                if (num(r.total) > 0 && r.status === 'present') {
                    worked = override || r.savedFeeder || '';
                    if (!worked) {
                        try {
                            if (typeof getTopFeeder === 'function') worked = getTopFeeder(r.username, s, e) || '';
                        } catch (err) {}
                    }
                }
                return { assigned: assigned, worked: worked };
            },
            staffIdOf: function (u) {
                try { return (typeof eihStaffIdFor === 'function') ? eihStaffIdFor(u) : ''; } catch (err) { return ''; }
            },
            ovOf: function (u) {
                try { return (typeof remarksData !== 'undefined' && remarksData[u]) || {}; } catch (err) { return {}; }
            }
        });

        /* Feeder monitoring input from active rows + existing maps */
        var assigned = {}, worked = {}, countedByFeeder = {};
        collected.active.forEach(function (r) {
            if (r.feederAssigned) {
                (assigned[r.feederAssigned] = assigned[r.feederAssigned] || []).push(r.fullname);
            }
            if (r.feederWorked) {
                var w = worked[r.feederWorked] || (worked[r.feederWorked] =
                    { names: [], captures: 0, cust: 0, custSubmissions: 0, dss: 0, ht: 0, lt: 0, issues: 0 });
                if (w.names.indexOf(r.fullname) === -1) {
                    w.names.push(r.fullname);
                    if (!r.perfExcluded) countedByFeeder[r.feederWorked] = (countedByFeeder[r.feederWorked] || 0) + 1;
                }
                w.captures += r.total; w.cust += r.cust;
                w.custSubmissions += r.cust + (r.notConnTotal || 0);
                w.dss += r.dss; w.ht += r.ht; w.lt += r.lt; w.issues += r.issues;
            }
        });
        var statusMap = {}, lookupNames = [];
        try { statusMap = (typeof feederCompletionStatus !== 'undefined' && feederCompletionStatus) || {}; } catch (err) {}
        try {
            if (typeof feederLookup !== 'undefined' && feederLookup) {
                lookupNames = Object.keys(feederLookup).map(function (k) { return feederLookup[k]; });
            }
        } catch (err) {}

        /* Call-back audit: the existing scan, NYSC-flagged rows
           excluded from the active list while deactivated. The
           No Access / correctly-pasted totals come from the
           audit register as-is (they cannot be split by group
           from the existing scan result). */
        var audit = null;
        try {
            if (typeof cbfResolveScan === 'function') {
                var res = cbfResolveScan();
                var nyscUsers = {};
                collected.nysc.forEach(function (r) { nyscUsers[String(r.username).toLowerCase()] = 1; });
                var flagged = (res.rows || []).filter(function (r) {
                    return loNyscEnabled || !nyscUsers[String(r.username || '').toLowerCase()];
                });
                audit = {
                    hasSource: !!res.hasSource,
                    noAccess: num(res.noAccessTotal), ok: num(res.ok),
                    flagged: flagged, zeroExempt: num(res.zeroExempt),
                    rangeStart: (typeof cbfConfig !== 'undefined' && cbfConfig.start) || 1,
                    rangeEnd: (typeof cbfConfig !== 'undefined' && cbfConfig.end) || ''
                };
            }
        } catch (err) { audit = null; }

        /* Unauthorized mapping: existing violation records,
           NYSC group excluded while deactivated. */
        var violations = [];
        try {
            var saved = (typeof unauthSavedViolations !== 'undefined' && unauthSavedViolations) || [];
            var manual = (typeof unauthManualEntries !== 'undefined' && unauthManualEntries) || [];
            var dismissed = (typeof unauthDismissed !== 'undefined' && unauthDismissed) || [];
            violations = saved.concat(manual).filter(function (v) {
                return v && dismissed.indexOf(v.key) === -1 &&
                    (loNyscEnabled || v.group !== 'nysc');
            });
            if (!violations.length && report.unauthViolations) {
                var arr = Array.isArray(report.unauthViolations)
                    ? report.unauthViolations : Object.values(report.unauthViolations);
                violations = arr.filter(function (v) {
                    return v && (loNyscEnabled || v.group !== 'nysc');
                });
            }
        } catch (err) { violations = []; }

        /* No feeder merging (v20.6): names stand exactly as
           typed/imported; only exact normalised names resolve to
           the same row, labelled (enumeration)/(Asset) by exact
           feeder-lookup presence. */
        var spool = loSpoolCache[s] || null;
        var rawMarkers = spool ? spool.markers.slice() : [];
        var rawPoints = spool ? (spool.mapPoints || []) : [];
        var weeklySet = loOpsSettings.weeklyCompletedFeeders;
        var canonNames = [].concat(Object.keys(statusMap), lookupNames,
            Object.keys(assigned), Object.keys(worked),
            Array.isArray(loOpsSettings.displayFeeders) ? loOpsSettings.displayFeeders : [],
            weeklySet ? weeklySet.feeders.map(function (f) { return f.name; }) : []);
        collected.active.concat(collected.nysc).forEach(function (r) {
            if (r.feederAssigned) canonNames.push(r.feederAssigned);
            if (r.feederWorked) canonNames.push(r.feederWorked);
            if (r.feeder) canonNames.push(r.feeder);
        });
        rawMarkers.forEach(function (m) { if (m.feeder) canonNames.push(m.feeder); });
        rawPoints.forEach(function (pt) { if (pt.feeder) canonNames.push(pt.feeder); });
        var canon = canonicaliseFeeders(lookupNames, canonNames);
        var canonOf = function (f) { return f ? canonName(canon, f) : f; };
        collected.active.concat(collected.nysc).forEach(function (r) {
            r.feederAssigned = canonOf(r.feederAssigned);
            r.feederWorked = canonOf(r.feederWorked);
            r.feeder = canonOf(r.feeder);
        });

        var feedersModel = feederSets({
            statusMap: statusMap, lookupNames: lookupNames,
            assigned: assigned, worked: worked, target: daily * days,
            selectedFeeders: loOpsSettings.displayFeeders,
            /* v20.5 default: the Feeder Allocation Summary feeders
               for this date (present staff with work, same feeder
               resolution as Classic's summary table). */
            allocationFeeders: Object.keys(worked),
            weeklyCompleted: weeklySet,
            countedByFeeder: countedByFeeder, canonical: canon
        });
        /* DT full names resolved at model-build time from every
           name library (v20.4: Field Manager Firestore `dts`,
           legacy DT lookup, device copies, saved snapshot), so a
           library that finishes loading after the spool still
           names the markers and points. */
        var dtSnapshotNames = null;
        try { dtSnapshotNames = (report.ccDt && report.ccDt.names) || null; } catch (err) {}
        var dtNameIndex = loDtNameIndex(dtSnapshotNames);
        var dtNameOf = function (id, existing) {
            var resolved = dtNameIndex[normDtKey(id)] || '';
            if (resolved) return resolved;
            return existing && String(existing).toLowerCase() !== String(id || '').toLowerCase()
                ? existing : '';
        };
        rawMarkers = rawMarkers.map(function (m) {
            var copy = Object.assign({}, m);
            copy.feeder = canonOf(copy.feeder);
            copy.name = dtNameOf(copy.dtId, copy.name);
            return copy;
        });
        rawPoints = rawPoints.map(function (pt) {
            var copy = Object.assign({}, pt);
            copy.feeder = canonOf(copy.feeder);
            copy.dtName = copy.dtId ? dtNameOf(copy.dtId, '') : '';
            return copy;
        });
        /* Map = selected date's dashboard data only (v20.6):
           every capture point and DT from that date's spool,
           nothing from other dates or the lookup library. The
           feeder filter/search narrow within that date scope. */
        var mapPoints = rawPoints;
        var markers = rawMarkers;
        if (loState.csvMarkers.length) markers = markers.concat(loState.csvMarkers);
        var lineInfo = buildMapLines(mapPoints, markers, 5000);
        var pointCounts = { cust: 0, lt: 0, ht: 0, issues: 0, notConn: 0 };
        mapPoints.forEach(function (pt) {
            if (pointCounts[pt.type] !== undefined) pointCounts[pt.type]++;
            if (pt.notConn) pointCounts.notConn++;
        });
        var mapNote = spool ? spool.note : (s ? 'Loading saved DT coordinates for ' + s + '…' : '');
        if (spool) {
            mapNote += ' · DT layer: ' + markers.length + ' DTs from ' +
                (report.formattedDate || s || 'the selected date') + ' captures only' +
                ' · points: ' + fmt(mapPoints.length) + ' selected-date captures' +
                ' (customers ' + fmt(pointCounts.cust) +
                (pointCounts.notConn ? ' incl. Not Connected ' + fmt(pointCounts.notConn) : '') +
                ', LT ' + fmt(pointCounts.lt) +
                ', HT ' + fmt(pointCounts.ht) + ', issues ' + fmt(pointCounts.issues) + ')' +
                (pointCounts.cust && spool.hasConnStatus === false
                    ? ' · these saved points carry no connection status, so Not Connected points cannot be identified yet (they plot with the customer points) — regenerate and save this date again to add them'
                    : '') +
                (pointCounts.cust && spool.hasCustomerNo === false
                    ? ' · older saved points carry no customer number — regenerate and save this date again to add it'
                    : '') +
                ' · lines to DT: ' + fmt(lineInfo.lines.length) + (lineInfo.capped ? ' of ' + fmt(lineInfo.total) + ' (capped)' : '') +
                (spool.noDtPoints ? ' · ' + fmt(spool.noDtPoints) + ' points have no DT ID (plotted, no line)' : '') +
                (spool.hasIssuesCategory === false ? ' · issue-log points are not in older saved spools; they appear after this date is generated/saved again' : '');
            var nameCov = dtNameCoverage(markers);
            if (nameCov.total) {
                mapNote += ' · DT names: ' + nameCov.named + ' of ' + nameCov.total +
                    ' DTs named from lookup' +
                    (nameCov.named === 0
                        ? ' — names not found in lookup; check the DT lookup upload / Field Manager DT names'
                        : '');
            }
        }
        if (loState.csvMarkers.length) {
            mapNote += (mapNote ? ' · ' : '') + loState.csvMarkers.length + ' CSV-imported DT points';
        }

        return {
            dateLabel: report.formattedDate || '',
            dateRangeLabel: report.dateRange || '',
            dateKey: s, endDateKey: e,
            target: daily * days, targetDays: days,
            nyscEnabled: loNyscEnabled,
            isAdmin: loIsAdmin(), exportMode: false,
            rows: collected.active, nyscRows: collected.nysc,
            feeders: feedersModel,
            audit: audit,
            unauth: { violations: violations },
            markers: markers, mapPoints: mapPoints,
            dtNameCoverage: dtNameCoverage(markers),
            mapCounts: { dt: markers.length, points: pointCounts, lines: lineInfo.lines.length },
            mapNote: mapNote,
            callbackExemptZero: !!loOpsSettings.callbackExemptZero,
            showCallbackAudit: loOpsSettings.showCallbackAudit !== false,
            opsSettings: loOpsSettingsCopy()
        };
    }

    function loModelSignature(model) {
        var k = kpiTotals(model.rows, model.target);
        return [model.dateKey, model.endDateKey, k.captures, k.staff,
            model.nyscEnabled ? 1 : 0, loIsAdmin() ? 1 : 0,
            model.feeders.counts.total, model.feeders.counts.submissions,
            model.feeders.counts.completed || 0, model.feeders.counts.pending,
            model.feeders.selectionSource || '',
            (model.markers || []).length,
            model.audit ? model.audit.flagged.length : -1,
            model.unauth ? model.unauth.violations.length : -1,
            loState.theme, loState.banner ? loState.banner.text : '',
            loState.nyscSaving ? 1 : 0,
            JSON.stringify(model.opsSettings || {}),
            (model.mapPoints || []).length,
            (model.mapCounts && model.mapCounts.points
                ? model.mapCounts.points.notConn || 0 : 0),
            (model.mapPoints || []).filter(function (p) { return p.customerNo; }).length,
            JSON.stringify(loState.mapLayers || {}),
            (model.markers || []).map(function (m) { return m.name || ''; }).join(','),
            (model.mapPoints || []).map(function (p) { return p.dtName || ''; }).join(','),
            loState.mapExpanded ? 1 : 0].join('|');
    }

    /* v20.1: keep the hero header blended with the room below.
       The theme attribute lives on #dashboardCapture (not just the
       .lo-wrap) so hero CSS can key off it and the daily export
       can bake it into the clone — the exported HTML then opens
       already blended, dark or light, with no purple flash. */
    function loSyncHeroTheme() {
        var cap = loEl('dashboardCapture');
        if (cap) cap.setAttribute('data-lo-theme', loState.theme === 'light' ? 'light' : 'dark');
        if (LO_EXPORT_MODE && document.body &&
            document.body.classList.contains('lo-export')) {
            document.body.classList.toggle('lo-export-light', loState.theme === 'light');
        }
    }

    function loDestroyMap() {
        if (!loMap) return;
        try { loMap.stop(); } catch (e) {}
        /* Cancel any queued canvas redraw: it would otherwise fire
           after remove() deleted the renderer context. */
        try {
            var cancelRedraw = function (l) {
                var r = l && l._renderer;
                if (r && r._redrawRequest && typeof L !== 'undefined' && L.Util && L.Util.cancelAnimFrame) {
                    L.Util.cancelAnimFrame(r._redrawRequest);
                    r._redrawRequest = null;
                }
                if (l && l.eachLayer) l.eachLayer(cancelRedraw);
            };
            loMap.eachLayer(cancelRedraw);
        } catch (e) {}
        try { if (loMarkerLayer) loMarkerLayer.clearLayers(); } catch (e) {}
        try { loMap.eachLayer(function (l) { try { loMap.removeLayer(l); } catch (e) {} }); } catch (e) {}
        try { loMap.remove(); } catch (e) {}
        loMap = null; loMarkerLayer = null;
    }
    function loRender(force) {
        var root = loEl('liveOpsRoot');
        if (!root) return;
        loSyncHeroTheme();
        loModel = loBuildModel();
        var sig = loModelSignature(loModel);
        if (!force && sig === loSignature && root.innerHTML) return;
        loSignature = sig;
        if (loMap) {
            try {
                var c = loMap.getCenter();
                loMapView = { lat: c.lat, lng: c.lng, zoom: loMap.getZoom() };
            } catch (e) {}
        }
        loDestroyMap();
        root.innerHTML = renderLiveOps(loModel, loState);
        if (loViewOn) loInitMap();
    }

    /* ---------- NYSC setting ---------- */
    function loAdoptNysc(v) {
        loNyscEnabled = !!v;
        global.eihNyscEnabled = loNyscEnabled;
        loStore('eih.nyscEnabled', loNyscEnabled ? '1' : '0');
    }
    function loRefreshNyscSetting() {
        if (LO_EXPORT_MODE) return;
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized ||
                typeof database === 'undefined') return;
            database.ref('settings/nyscEnabled').once('value').then(function (snap) {
                var v = snap.val();
                if (v === null || v === undefined) return; /* unset = OFF default */
                if (!!v !== loNyscEnabled) {
                    loAdoptNysc(!!v);
                    loSignature = '';
                    if (loViewOn) loRender(true);
                    try {
                        var cap = loEl('dashboardCapture');
                        if (cap && cap.classList.contains('cc-on') && typeof ccRenderAll === 'function') ccRenderAll();
                    } catch (e) {}
                }
            }).catch(function () { /* keep local mirror / default */ });
        } catch (e) {}
    }
    function loToggleNysc() {
        if (LO_EXPORT_MODE || loState.nyscSaving) return;
        if (!loIsAdmin()) {
            loState.banner = { kind: 'err', text: 'Only the admin can change the NYSC enumerators setting.' };
            loRender(true);
            return;
        }
        var desired = !loNyscEnabled;
        if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized ||
            typeof database === 'undefined') {
            loState.banner = { kind: 'err', text: 'Not connected to the database — the NYSC setting has NOT changed. Sign in as admin and try again.' };
            loRender(true);
            return;
        }
        loState.nyscSaving = true;
        loState.banner = null;
        loRender(true);
        database.ref('settings/nyscEnabled').set(desired).then(function () {
            loState.nyscSaving = false;
            loAdoptNysc(desired);
            loState.banner = {
                kind: 'ok',
                text: desired
                    ? 'NYSC enumerators ENABLED and saved — the group is back in the operational dashboard, leaderboard, registers and target calculations.'
                    : 'NYSC enumerators OFF and saved — excluded from operational figures. Historical NYSC records are preserved (see the collapsed register below and Classic view).'
            };
            loSignature = '';
            loRender(true);
            try {
                var cap = loEl('dashboardCapture');
                if (cap && cap.classList.contains('cc-on') && typeof ccRenderAll === 'function') ccRenderAll();
            } catch (e) {}
            loShowStatus(desired ? 'NYSC enumerators enabled' : 'NYSC enumerators deactivated (records preserved)', 'success');
        }).catch(function (err) {
            loState.nyscSaving = false;
            loState.banner = {
                kind: 'err',
                text: 'Could not save the NYSC setting — it has NOT changed (still ' +
                    (loNyscEnabled ? 'ON' : 'OFF') + '). Likely cause: the corrected database rules ' +
                    '(the settings node in firebase/database.rules.json) are not published yet, ' +
                    'or this sign-in is not the admin account. Publish the rules in the Firebase console, then try again.'
            };
            loSignature = '';
            loRender(true);
            loShowStatus('NYSC setting not saved — see the Live Operations Room message', 'error');
            try { console.error('NYSC setting save', err); } catch (e) {}
        });
    }

    /* ---------- DT coordinate spool ---------- */
    function loIdbGet(key) {
        return new Promise(function (resolve) {
            try {
                var q = indexedDB.open('eih-gis', 1);
                q.onupgradeneeded = function () { q.result.createObjectStore('points'); };
                q.onerror = function () { resolve(null); };
                q.onsuccess = function () {
                    try {
                        var tx = q.result.transaction('points', 'readonly');
                        var r = tx.objectStore('points').get(key);
                        r.onsuccess = function () { resolve(r.result || null); };
                        r.onerror = function () { resolve(null); };
                    } catch (e) { resolve(null); }
                };
            } catch (e) { resolve(null); }
        });
    }
    function loLookupEntries() {
        var out = [], seen = {};
        /* Field Manager DTs first (their names are the library
           Immanuel maintains), then the legacy DT lookup. */
        loFmDtEntries.forEach(function (e) {
            var k = normDtKey(e.id);
            if (k && !seen[k]) { seen[k] = 1; out.push(e); }
        });
        try {
            if (typeof dtLookup !== 'undefined' && dtLookup) {
                Object.keys(dtLookup).forEach(function (k) {
                    var e = dtLookup[k];
                    var nk = normDtKey(e && e.id ? e.id : k);
                    if (nk && !seen[nk]) { seen[nk] = 1; out.push(e); }
                });
            }
        } catch (e) {}
        return out;
    }
    function loSetSpool(dateKey, payload, sourceLabel, stamp) {
        var nameIndex = loDtNameIndex(null);
        var built = buildDateDtMarkers(payload, loLookupEntries(), {
            nameOf: function (id) { return nameIndex[normDtKey(id)] || ''; }
        });
        var extracted = extractMapPoints(payload, {});
        var note = fmt(built.totalPoints) + ' saved capture points (' + sourceLabel + ')' +
            (built.markers.length
                ? ' · ' + built.markers.length + ' DTs in this date\'s captures (' +
                  built.lookupPositioned + ' positioned from DT lookup coordinates, ' +
                  built.capturePositioned + ' from capture coordinates)'
                : '') +
            (built.skippedNoCoordDts
                ? ' · ' + built.skippedNoCoordDts +
                  ' date DT(s) have no coordinates anywhere (not plotted)'
                : '');
        loSpoolCache[dateKey] = { markers: built.markers, mapPoints: extracted.points,
            noDtPoints: extracted.noDt, hasIssuesCategory: extracted.hasIssuesCategory,
            hasPointDetail: extracted.hasPointDetail,
            hasCustomerNo: extracted.hasCustomerNo,
            hasConnStatus: extracted.hasConnStatus,
            source: sourceLabel, stamp: stamp || '',
            savedAt: (payload && payload.savedAt) || 0, note: note };
        loSpoolLoading[dateKey] = false;
        loSignature = '';
        if (loViewOn) loRender(true);
    }
    /* Stamp of this session's uploaded files for the viewed date.
       When it changes (new upload / regenerate), the map spool
       must rebuild from the session files instead of serving the
       device/cloud copy cached earlier — otherwise a regenerated
       date keeps showing the old points (v20.8: Not Connected
       points stayed 0 after regenerating 17 Dec). */
    function loUploadStamp(dk) {
        try {
            if (typeof uploadedData === 'undefined' || !uploadedData) return '';
            var parts = [dk], any = false;
            ['dss', 'ht', 'lt', 'cust', 'issues'].forEach(function (t) {
                var a = uploadedData[t];
                if (Array.isArray(a) && a.length) {
                    any = true;
                    var first = a[0] || {}, last = a[a.length - 1] || {};
                    parts.push(t + ':' + a.length + ':' +
                        (first.FID != null ? first.FID : (first.fid != null ? first.fid : '')) + ':' +
                        (last.FID != null ? last.FID : (last.fid != null ? last.fid : '')));
                }
            });
            return any ? parts.join('|') : '';
        } catch (e) { return ''; }
    }
    function loEnsureSpool() {
        if (LO_EXPORT_MODE) return;
        var dk = '';
        try { dk = (typeof reportResults !== 'undefined' && reportResults && reportResults.dateKey) || ''; } catch (e) {}
        if (!dk) return;
        /* 1) This session's uploaded files, through the existing
              spool builder (same payload the GIS Map reads).
              Rebuilt whenever the uploads change, even if an
              older device/cloud spool is already cached. */
        var stamp = loUploadStamp(dk);
        if (stamp && typeof eihSpoolPoints === 'function') {
            var cached = loSpoolCache[dk];
            if (cached && cached.stamp === stamp) return;
            try {
                var payload = eihSpoolPoints();
                if (payload) {
                    loSetSpool(dk, payload, 'this session\'s uploaded files', stamp);
                    return;
                }
            } catch (e) {}
        }
        if (loSpoolCache[dk] || loSpoolLoading[dk]) return;
        loSpoolLoading[dk] = true;
        /* 2) Device spool, then 3) cloud spool. */
        loIdbGet(dk).then(function (local) {
            if (local) { loSetSpool(dk, local, 'saved on this device'); return; }
            var cloud = function () {
                /* No saved spool for this date = empty map (v20.6).
                   Lookup DTs are never auto-filled; only an explicit
                   CSV import adds markers beyond the date's data. */
                loSpoolCache[dk] = {
                    markers: [], mapPoints: [], noDtPoints: 0,
                    hasIssuesCategory: false, note: ''
                };
                loSpoolLoading[dk] = false;
                loSignature = '';
                if (loViewOn) loRender(true);
            };
            try {
                if (typeof firebaseInitialized !== 'undefined' && firebaseInitialized &&
                    typeof database !== 'undefined') {
                    database.ref('gisPoints/' + dk).once('value').then(function (snap) {
                        var v = snap.val();
                        if (v && v.points) loSetSpool(dk, v, 'saved in the cloud for this date');
                        else cloud();
                    }).catch(cloud);
                } else cloud();
            } catch (e) { cloud(); }
        });
    }

    /* ---------- Map ---------- */
    var LO_PALETTE = ['#0ea5a0', '#f59e0b', '#38bdf8', '#f472b6', '#a3e635',
        '#fb923c', '#a78bfa', '#34d399', '#f87171', '#e879f9'];
    function loFeederColour(feeder) {
        var h = 0, s = String(feeder || '');
        for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
        return LO_PALETTE[h % LO_PALETTE.length];
    }
    function loTileLayer(kind) {
        if (kind === 'sat') {
            return L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                { maxZoom: 19, maxNativeZoom: 19, attribution: 'Tiles © Esri' });
        }
        if (kind === 'street') {
            return L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
                { maxZoom: 19, maxNativeZoom: 19, attribution: '© OpenStreetMap' });
        }
        return L.layerGroup([
            L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                { maxZoom: 19, maxNativeZoom: 19, attribution: 'Tiles © Esri' }),
            L.tileLayer('https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png',
                { subdomains: 'abcd', maxZoom: 19, maxNativeZoom: 19, attribution: 'Labels © CARTO' })
        ]);
    }
    function loMarkerPopup(m) { return markerPopupHtml(m); }
    var loMapFitKey = '';
    function loMapScopeKey() {
        if (!loModel) return '';
        return [loModel.dateKey || '', loState.feederFilter || '', loState.dtSearch || '',
            JSON.stringify(loState.mapLayers || {}),
            (loModel.markers || []).length, (loModel.mapPoints || []).length].join('|');
    }
    function loPointPopup(pt) { return pointPopupHtml(pt); }
    function loDtIcon() {
        return L.divIcon({
            className: '', iconSize: [24, 24], iconAnchor: [12, 12],
            html: '<div class="lo-dticon" style="width:24px;height:24px" title="DT transformer">' +
                '<svg width="18" height="18" viewBox="0 0 24 24" aria-label="DT transformer symbol">' +
                '<circle cx="9" cy="12" r="5.5" fill="none" stroke="#713f12" stroke-width="1.8"/>' +
                '<circle cx="15" cy="12" r="5.5" fill="none" stroke="#713f12" stroke-width="1.8"/>' +
                '<path d="M12 6 L10.4 12 L12.6 12 L11 18" fill="none" stroke="#713f12" stroke-width="1.6"/></svg></div>'
        });
    }
    function loPointLayerOn(pt, layers) {
        if (pt.notConn) return layers.notconn !== false;
        return layers[pt.type] !== false && !!layers[pt.type];
    }
    function loDrawMarkers(fitMode) {
        if (!loMap || typeof L === 'undefined' || !loModel) return [];
        if (loMarkerLayer && loMap.hasLayer(loMarkerLayer)) {
            try { loMarkerLayer.clearLayers(); } catch (e) { loMarkerLayer = L.layerGroup(); }
        } else loMarkerLayer = L.layerGroup();
        loMarkerByDt = {};
        var layers = loState.mapLayers || {};
        var allMarkers = filterMarkers(loModel.markers || [], loState.feederFilter, loState.dtSearch);
        var shownMarkers = layers.dt === false ? [] : allMarkers.slice(0, MAP_RENDER_CAP);
        var allPoints = filterMapPoints(loModel.mapPoints || [], loState.feederFilter, loState.dtSearch)
            .filter(function (pt) { return loPointLayerOn(pt, layers); });
        var pointCap = 10000;
        var shownPoints = allPoints.slice(0, pointCap);
        var bounds = [];
        if (layers.lines) {
            var lineInfo = buildMapLines(shownPoints, shownMarkers, 5000);
            lineInfo.lines.forEach(function (ln) {
                L.polyline([ln.from, ln.to], { color: '#e7eef8', weight: 1, opacity: 0.28 }).addTo(loMarkerLayer);
            });
            loModel._linesDrawn = lineInfo.lines.length;
            loModel._linesTotal = lineInfo.total;
        }
        var colours = { cust: '#22d3ee', lt: '#f59e0b', ht: '#a78bfa', issues: '#f87171' };
        /* Not Connected points drawn last so they stay visible
           on top of overlapping customer points. */
        shownPoints.slice().sort(function (a, b) {
            return (a.notConn ? 1 : 0) - (b.notConn ? 1 : 0);
        }).forEach(function (pt) {
            L.circleMarker([pt.lat, pt.lng], {
                radius: pt.type === 'cust' ? 3.2 : 4.2, color: '#ffffff', weight: 0.7,
                fillColor: pt.notConn ? '#f472b6' : (colours[pt.type] || '#22d3ee'), fillOpacity: 0.92
            }).bindPopup(loPointPopup(pt)).addTo(loMarkerLayer);
            bounds.push([pt.lat, pt.lng]);
        });
        shownMarkers.forEach(function (m) {
            var marker = L.marker([m.lat, m.lng], { icon: loDtIcon(), title: m.name || m.dtId || 'DT' })
                .bindPopup(loMarkerPopup(m));
            marker.addTo(loMarkerLayer);
            if (m.dtId) loMarkerByDt[normDtKey(m.dtId)] = marker;
            bounds.push([m.lat, m.lng]);
        });
        if (!loMap.hasLayer(loMarkerLayer)) loMarkerLayer.addTo(loMap);
        var note = loEl('loMapNote');
        if (note) {
            var base = loModel.mapNote || '';
            var filterNote = 'Showing ' + shownMarkers.length + ' DTs from selected-date captures · ' +
                fmt(shownPoints.length) + ' points' +
                (loState.feederFilter || loState.dtSearch ? ' matching the filter' : '');
            if (allMarkers.length > MAP_RENDER_CAP && layers.dt !== false) {
                filterNote += ' (first ' + fmt(MAP_RENDER_CAP) + ' DTs drawn — filter by feeder to see the rest)';
            }
            if (allPoints.length > pointCap) filterNote += ' (points capped at ' + fmt(pointCap) + ')';
            var conc = concentrationBounds(bounds);
            if (conc.outside) {
                filterNote += ' · ' + fmt(conc.outside) + ' point' + (conc.outside === 1 ? '' : 's') +
                    ' outside the framed concentration area — pan or Show all points to view';
            }
            note.textContent = filterNote + (base ? ' · ' + base : '');
        }
        var scopeKey = loMapScopeKey();
        var shouldFit = fitMode === true || fitMode === 'all' ||
            (fitMode !== false && scopeKey !== loMapFitKey);
        if (shouldFit && bounds.length) {
            if (fitMode === 'all') loFitBounds(bounds);
            else {
                var concFit = concentrationBounds(bounds);
                if (concFit.bounds) loFitBounds(concFit.bounds, true);
            }
            loMapFitKey = scopeKey;
        }
        return bounds;
    }
    function loFitBounds(bounds, tight) {
        if (!loMap || !bounds || !bounds.length) return;
        try {
            if (bounds.length === 1) loMap.setView(bounds[0], 18);
            else {
                loMap.fitBounds(bounds, { padding: [8, 8], maxZoom: 19, animate: false });
                /* v20.7: a tall, narrow cluster in a wide map box
                   left a big empty gap beside it (fitBounds must
                   fit the height). Zoom a little further in,
                   centred on the cluster, so the framed area hugs
                   the captures. Show all points stays exact. */
                if (tight) {
                    var b = L.latLngBounds(bounds);
                    var z = loMap.getZoom();
                    if (z < 19) loMap.setView(b.getCenter(), Math.min(19, z + 0.5), { animate: false });
                }
            }
        } catch (e) {}
    }
    function loFitCoverage() {
        if (!loMap || !loModel) return;
        var layers = loState.mapLayers || {};
        var bounds = [];
        if (layers.dt !== false) {
            filterMarkers(loModel.markers || [], loState.feederFilter, loState.dtSearch)
                .slice(0, MAP_RENDER_CAP).forEach(function (m) { bounds.push([m.lat, m.lng]); });
        }
        filterMapPoints(loModel.mapPoints || [], loState.feederFilter, loState.dtSearch)
            .filter(function (pt) { return loPointLayerOn(pt, layers); })
            .slice(0, 10000).forEach(function (pt) { bounds.push([pt.lat, pt.lng]); });
        var conc = concentrationBounds(bounds);
        if (conc.bounds) loFitBounds(conc.bounds, true);
        loMapFitKey = loMapScopeKey();
    }
    function loShowAllPoints() {
        if (!loMap || !loModel) return;
        var layers = loState.mapLayers || {};
        var bounds = [];
        if (layers.dt !== false) {
            filterMarkers(loModel.markers || [], loState.feederFilter, loState.dtSearch)
                .slice(0, MAP_RENDER_CAP).forEach(function (m) { bounds.push([m.lat, m.lng]); });
        }
        filterMapPoints(loModel.mapPoints || [], loState.feederFilter, loState.dtSearch)
            .filter(function (pt) { return loPointLayerOn(pt, layers); })
            .slice(0, 10000).forEach(function (pt) { bounds.push([pt.lat, pt.lng]); });
        loFitBounds(bounds);
    }
    function loToggleMapLayer(key, checked) {
        loState.mapLayers[key] = !!checked;
        loSignature = '';
        /* Draw-only update (no DOM rebuild): scope changed, so
           refit to the concentration area. */
        loDrawMarkers('scope');
    }
    function loToggleMapExpand() {
        loState.mapExpanded = !loState.mapExpanded;
        loSignature = '';
        loRender(true);
        setTimeout(function () {
            try { if (loMap) loMap.invalidateSize(); } catch (e) {}
            loFitCoverage();
        }, 80);
        try {
            var card = loEl('loMapCard');
            if (loState.mapExpanded && card && card.requestFullscreen && !document.fullscreenElement) {
                var pr = card.requestFullscreen();
                if (pr && pr.catch) pr.catch(function () { /* overlay fallback already applied */ });
            } else if (!loState.mapExpanded && document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen();
            }
        } catch (e) { /* in-page expanded overlay fallback */ }
    }
    /* Tiles blocked (WhatsApp viewer) or offline: reveal the
       baked static snapshot instead of a blank map. */
    var loTileState = { loaded: 0, errors: 0, timer: null };
    function loWatchTiles(layer) {
        loTileState.loaded = 0; loTileState.errors = 0;
        var box = document.querySelector('#liveOpsRoot .lo-mapbox');
        if (box) box.classList.remove('tiles-failed');
        var each = function (l) {
            if (!l || !l.on) return;
            if (l.eachLayer) { l.eachLayer(each); return; }
            l.on('tileload', function () {
                loTileState.loaded++;
                var b = document.querySelector('#liveOpsRoot .lo-mapbox');
                if (b) b.classList.remove('tiles-failed');
            });
            l.on('tileerror', function () {
                loTileState.errors++;
                if (!loTileState.loaded && loTileState.errors >= 3) loShowSnapshot();
            });
        };
        each(layer);
        if (loTileState.timer) clearTimeout(loTileState.timer);
        loTileState.timer = setTimeout(function () {
            if (!loTileState.loaded) loShowSnapshot();
        }, 5000);
    }
    function loShowSnapshot() {
        var box = document.querySelector('#liveOpsRoot .lo-mapbox');
        if (box && box.querySelector('.lo-mapsnapshot')) box.classList.add('tiles-failed');
    }
    function loInitMap() {
        var el = loEl('loMap');
        if (!el) return;
        if (typeof L === 'undefined') {
            loShowSnapshot();
            if (!document.querySelector('#liveOpsRoot .lo-mapsnapshot')) {
                el.innerHTML = '<div class="lo-mapempty"><div><b>Map library could not load.</b><br>' +
                    'The satellite map needs internet access for map tiles. ' +
                    'All figures, registers and feeder monitoring above and below still work.</div></div>';
            }
            return;
        }
        /* A canvas redraw queued before a re-render tears the map
           down can fire after Leaflet deleted the renderer
           context; guard the clear so it is a no-op then. */
        try {
            if (L.Canvas && L.Canvas.prototype && !L.Canvas.prototype._loGuarded) {
                var origRedraw = L.Canvas.prototype._redraw;
                L.Canvas.prototype._redraw = function () {
                    if (!this._ctx) return;
                    return origRedraw.apply(this, arguments);
                };
                L.Canvas.prototype._loGuarded = true;
            }
        } catch (e) {}
        loDestroyMap();
        loMap = L.map(el, { renderer: L.canvas(), zoomControl: true, zoomSnap: 0.25 });
        loTileLayers = {
            sat: loTileLayer('sat'), hyb: loTileLayer('hyb'), street: loTileLayer('street')
        };
        loTileLayers[loState.mapLayer || 'hyb'].addTo(loMap);
        loWatchTiles(loTileLayers[loState.mapLayer || 'hyb']);
        var scopeKey = loMapScopeKey();
        var scopeChanged = scopeKey !== loMapFitKey;
        var bounds = loDrawMarkers(scopeChanged);
        /* v20.7: only restore the previous pan/zoom when the scope
           was already framed before this draw. loDrawMarkers sets
           loMapFitKey when it fits, so testing it afterwards
           always restored the old view and undid the fit — the
           cluster sat small with a big empty gap beside it. */
        if (!scopeChanged && loMapView) loMap.setView([loMapView.lat, loMapView.lng], loMapView.zoom);
        else if (!bounds || !bounds.length) loMap.setView([9.08, 7.48], 11);
        setTimeout(function () { try { loMap.invalidateSize(); } catch (e) {} }, 60);
    }
    function loSetMapLayer(kind) {
        loState.mapLayer = kind;
        if (loMap && loTileLayers[kind]) {
            Object.keys(loTileLayers).forEach(function (k) {
                try { loMap.removeLayer(loTileLayers[k]); } catch (e) {}
            });
            loTileLayers[kind].addTo(loMap);
            loWatchTiles(loTileLayers[kind]);
            if (loMarkerLayer) loMarkerLayer.bringToFront && loMarkerLayer.bringToFront();
        }
        var tools = document.querySelectorAll('#liveOpsRoot .lo-maptools button');
        var order = ['sat', 'hyb', 'street'];
        tools.forEach(function (b, i) { b.classList.toggle('on', order[i] === kind); });
    }
    function loSetFeederFilter(v) { loState.feederFilter = v || ''; loDrawMarkers('scope'); }
    function loSetDtSearch(v) { loState.dtSearch = v || ''; loDrawMarkers('scope'); }
    function loFocusDt(dtId) {
        loState.feederFilter = ''; loState.dtSearch = '';
        loSignature = '';
        loRender(true);
        var marker = loMarkerByDt[normDtKey(dtId)];
        if (marker && loMap) {
            loMap.setView(marker.getLatLng(), Math.min(19, Math.max(loMap.getZoom(), 17)));
            marker.openPopup();
            loJump('loMapCard');
        }
    }
    function loLoadCoords(event) {
        var file = event && event.target && event.target.files && event.target.files[0];
        if (!file) return;
        var rd = new FileReader();
        rd.onload = function () {
            var parsed = parseCoordCsv(String(rd.result || ''));
            if (parsed.error && !parsed.markers.length) {
                loState.banner = { kind: 'err', text: 'Coordinate CSV not loaded: ' + parsed.error };
            } else {
                loState.csvMarkers = parsed.markers;
                loState.banner = {
                    kind: 'ok',
                    text: parsed.markers.length + ' real coordinate points loaded from CSV (fallback import)' +
                        (parsed.skipped ? '; ' + parsed.skipped + ' rows skipped (bad coordinates)' : '') + '.'
                };
            }
            loSignature = '';
            loRender(true);
        };
        rd.readAsText(file);
    }

    /* ---------- Small interactions ---------- */
    function loJump(id) {
        var el = loEl(id);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    function loToggleShowAll(key) {
        loState.showAll[key] = !loState.showAll[key];
        loSignature = '';
        loRender(true);
    }
    function loSetFeederSet(set) {
        loState.feederSet = set;
        loSignature = '';
        loRender(true);
    }
    function loToggleFeeder(feeder) {
        loState.expandedFeeder = loState.expandedFeeder === feeder ? '' : feeder;
        loSignature = '';
        loRender(true);
    }
    function loToggleTheme() {
        loState.theme = loState.theme === 'light' ? 'dark' : 'light';
        loStore('eih.loTheme', loState.theme);
        loSignature = '';
        loRender(true);
    }

    /* ---------- View switching ---------- */
    function loPillStates() {
        var cap = loEl('dashboardCapture');
        var view = loViewOn ? 'liveops'
            : cap && cap.classList.contains('ci-on') ? 'clockin'
            : cap && cap.classList.contains('cc-on') ? 'cc' : 'classic';
        [['liveOpsToggleBtn', 'liveops'], ['ccToggleBtn', 'cc'],
         ['classicToggleBtn', 'classic'], ['clockInToggleBtn', 'clockin']].forEach(function (pair) {
            var b = loEl(pair[0]);
            if (b) b.classList.toggle('lo-active', view === pair[1]);
        });
        var ccBtn = loEl('ccToggleBtn');
        if (ccBtn) ccBtn.innerHTML = '🛰️ Command Centre';
        var ciBtn = loEl('clockInToggleBtn');
        if (ciBtn) ciBtn.innerHTML = '🕐 Clock-In';
        return view;
    }
    function loHeaderTitle() {
        var h = loEl('dashboardDateHeader');
        if (!h || !loViewOn) return;
        var d = '';
        try { d = (typeof reportResults !== 'undefined' && reportResults && reportResults.formattedDate) || ''; } catch (e) {}
        if (LO_EXPORT_MODE && global.LO_EXPORT) d = global.LO_EXPORT.dateLabel || d;
        h.innerHTML = '📡 ' + esc(d || 'Enumeration') + ' · Live Operations Room';
    }
    function loExitLiveOps() {
        loDestroyMap();
        var cap = loEl('dashboardCapture');
        if (cap) cap.classList.remove('lo-on');
        loViewOn = false;
    }
    function liveOpsApplyMode(on) {
        var cap = loEl('dashboardCapture');
        if (!cap) return;
        if (on) {
            try { if (typeof clockInIsOn === 'function' && clockInIsOn()) clockInApplyMode(false, { silent: true }); } catch (e) {}
            try { if (typeof ccApplyMode === 'function') ccApplyMode(false); } catch (e) {}
            cap.classList.remove('ci-on');
            cap.classList.add('lo-on');
            loViewOn = true;
            loSyncHeroTheme();
            loStore('eih_view', 'liveops');
            loHeaderTitle();
            loRefreshNyscSetting();
            loEnsureSpool();
            loSignature = '';
            loRender(true);
        } else {
            loExitLiveOps();
            try {
                var h = loEl('dashboardDateHeader');
                if (h && typeof ccTitle === 'function') h.innerHTML = ccTitle();
            } catch (e) {}
        }
        loPillStates();
    }
    function loClassicMode() {
        try { if (typeof clockInIsOn === 'function' && clockInIsOn()) clockInApplyMode(false, { silent: true }); } catch (e) {}
        try { if (typeof ccApplyMode === 'function') ccApplyMode(false); } catch (e) {}
        loExitLiveOps();
        loStore('eih_view', 'classic');
        try { loRenderClassicPanel(); } catch (e) {}
        try {
            var h = loEl('dashboardDateHeader');
            if (h && typeof ccTitle === 'function') h.innerHTML = ccTitle();
        } catch (e) {}
        loPillStates();
    }


    /* ---------- Classic admin settings panel ---------- */
    /* Feeder list for the picker (v20.6, no merging): every name
       exactly as typed/imported; (enumeration) only when the
       exact name is in the feeder lookup, else (Asset). */
    function loPanelFeederInfo() {
        var raw = {}, lookupNames = [], statusMap = {};
        try {
            if (typeof feederCompletionStatus !== 'undefined' && feederCompletionStatus) {
                statusMap = feederCompletionStatus;
                Object.keys(statusMap).forEach(function (f) { raw[f] = true; });
            }
        } catch (e) {}
        try {
            if (typeof feederLookup !== 'undefined' && feederLookup) {
                lookupNames = Object.values(feederLookup).filter(Boolean);
                lookupNames.forEach(function (f) { raw[f] = true; });
            }
        } catch (e) {}
        if (loModel && loModel.feeders) {
            (loModel.feeders.knownFeeders || []).forEach(function (f) { raw[f] = true; });
            var meta = loModel.feeders.feederMeta || {};
            Object.keys(meta).forEach(function (f) {
                (meta[f].aliases || []).forEach(function (a) { raw[a] = true; });
            });
        }
        (loOpsSettings.displayFeeders || []).forEach(function (f) { raw[f] = true; });
        var weeklySet = loOpsSettings.weeklyCompletedFeeders;
        if (weeklySet) weeklySet.feeders.forEach(function (f) { raw[f.name] = true; });
        if (loModel && loModel.feeders) {
            (loModel.feeders.allocationFeeders || []).forEach(function (f) { raw[f] = true; });
        }
        var canon = canonicaliseFeeders(lookupNames, Object.keys(raw));
        var names = [];
        Object.keys(canon.map).forEach(function (f) {
            var c = canon.map[f];
            if (names.indexOf(c) === -1) names.push(c);
        });
        names.sort();
        var statusByFeeder = {};
        Object.keys(statusMap).forEach(function (f) {
            var c = canonName(canon, f);
            if (f === c) statusByFeeder[c] = statusMap[f];
            else if (!statusByFeeder[c]) statusByFeeder[c] = statusMap[f];
        });
        var weeklyByFeeder = {};
        if (weeklySet) weeklySet.feeders.forEach(function (f) {
            var c = canonName(canon, f.name);
            if (weeklyByFeeder[c] === undefined) weeklyByFeeder[c] = f.capturesTillDate;
            statusByFeeder[c] = 'Completed';
        });
        var allocationFeeders = (loModel && loModel.feeders &&
            loModel.feeders.allocationFeeders) || [];
        return { names: names, canon: canon, statusByFeeder: statusByFeeder,
            weeklyByFeeder: weeklyByFeeder,
            allocationFeeders: allocationFeeders.slice() };
    }
    /* Default display set when no manual selection is saved:
       the Feeder Allocation Summary feeders for the viewed date
       (v20.5); Ongoing-status feeders only before any report. */
    function loPanelDefaultFeeders(info) {
        if (info.allocationFeeders && info.allocationFeeders.length) {
            return info.allocationFeeders.slice();
        }
        if (loModel && loModel.feeders) return [];
        return info.names.filter(function (f) {
            return /ongoing/i.test(info.statusByFeeder[f] || '');
        });
    }
    function loKnownFeedersForPanel() {
        return loPanelFeederInfo().names;
    }
    function loPeopleForPanel() {
        var people = {}, out = [];
        function add(username, fullname, group) {
            if (!username) return;
            var key = String(username).toLowerCase();
            if (people[key]) return;
            people[key] = true;
            out.push({ username: username, fullname: fullname || username, group: group || '' });
        }
        try {
            if (typeof usernameMappings !== 'undefined' && usernameMappings) {
                GROUPS.forEach(function (g) {
                    var m = usernameMappings[g];
                    if (m && m.forEach) m.forEach(function (fullname, username) { add(username, fullname, g); });
                });
            }
        } catch (e) {}
        try {
            if (typeof reportResults !== 'undefined' && reportResults) {
                GROUPS.forEach(function (g) {
                    ((reportResults[g] || {}).results || []).forEach(function (r) { add(r.username, r.fullname, g); });
                });
            }
        } catch (e) {}
        return out.sort(function (a, b) { return String(a.fullname).localeCompare(String(b.fullname)); });
    }
    function loRenderClassicPanel() {
        if (LO_EXPORT_MODE) return;
        var host = loEl('legacyModeContent');
        if (!host) return;
        var old = loEl('eihOpsPanel');
        if (!loIsAdmin()) { if (old) old.remove(); return; }
        if (!loModel) { try { loModel = loBuildModel(); } catch (e) {} }
        var info = loPanelFeederInfo();
        var known = info.names;
        var statusMap = info.statusByFeeder;
        var selected = (loPanel.pendingFeeders || loOpsSettings.displayFeeders ||
            loPanelDefaultFeeders(info))
            .map(function (f) { return canonName(info.canon, f); });
        var selectedSet = {};
        selected.forEach(function (f) { selectedSet[f] = true; });
        /* Weekly completed feeders always display while the
           import is active, whatever the manual ticks say. */
        Object.keys(info.weeklyByFeeder).forEach(function (f) {
            selectedSet[f] = true;
            if (selected.indexOf(f) === -1) selected.push(f);
        });
        var weeklySet = loOpsSettings.weeklyCompletedFeeders;
        var weeklyTotal = weeklySet
            ? weeklySet.feeders.reduce(function (a, f) { return a + f.capturesTillDate; }, 0)
            : 0;
        var sourceText = loOpsSettings.displayFeeders
            ? 'Your saved manual selection is in use' +
              (weeklySet ? ', plus the weekly-report completed feeders below.' : '.')
            : 'No manual selection saved — the ⚡ Feeder Allocation Summary feeders for this date display by default' +
              (weeklySet ? ', plus the weekly-report completed feeders below.' : '.');
        var statusValues = ['Ongoing', 'Completed', 'Pending', 'Suspended'];
        Object.values(statusMap).forEach(function (v) {
            if (v && statusValues.indexOf(v) === -1) statusValues.push(v);
        });
        var fq = loPanel.feederSearch.toLowerCase();
        var bulkCount = Object.keys(loPanel.bulkTicked).filter(function (f) { return loPanel.bulkTicked[f]; }).length;
        var feederRow = function (f) {
            var cur = statusMap[f] || '';
            var opts = [''].concat(statusValues).map(function (v) {
                return '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' +
                    esc(v || '— no status —') + '</option>';
            }).join('') + '<option value="__custom">Custom status…</option>';
            var isWeekly = info.weeklyByFeeder[f] !== undefined;
            var category = info.canon.category[f] || 'asset';
            var fSearch = (f + ' ' + shortFeeder(f) + ' ' +
                feederCategoryLabel(category)).toLowerCase();
            return '<div class="eih-ops-row" data-search="' + esc(fSearch) + '"' +
                (fq && fSearch.indexOf(fq) === -1 ? ' style="display:none"' : '') +
                '><label title="Tick for bulk update" style="display:flex;align-items:center">' +
                '<input type="checkbox" data-bulk-feeder="' + esc(f) + '" ' +
                (loPanel.bulkTicked[f] ? 'checked' : '') +
                ' onchange="loPanelBulkToggle(this)"></label>' +
                '<label style="display:flex;gap:7px;align-items:center;min-width:0;flex:1">' +
                '<input type="checkbox" data-feeder="' + esc(f) + '" ' + (selectedSet[f] ? 'checked' : '') +
                ' onchange="loPanelFeederToggle(this)"> <span title="' + esc(f) + '">⚡ ' + esc(shortFeeder(f)) +
                ' <span style="color:#64748b">' + feederCategoryLabel(category) + '</span>' +
                (isWeekly ? '<span style="display:block;font-size:10px;color:#0f766e;font-weight:700">' +
                    'weekly report: Completed · ' + fmt(info.weeklyByFeeder[f]) +
                    ' consumer points till date</span>' : '') +
                '</span></label>' +
                '<select data-feeder-status="' + esc(f) + '" onchange="loPanelFeederStatus(this)" ' +
                (loPanel.saving ? 'disabled' : '') + ' title="Feeder status (saved immediately)">' + opts + '</select></div>';
        };
        var enumFeeders = known.filter(function (f) { return info.canon.category[f] === 'enumeration'; });
        var assetFeeders = known.filter(function (f) { return info.canon.category[f] !== 'enumeration'; });
        var sectionHead = function (text) {
            return '<div style="font-weight:800;font-size:11px;letter-spacing:.4px;color:#475569;margin:10px 0 4px">' +
                esc(text) + '</div>';
        };
        var feederRows =
            (enumFeeders.length ? sectionHead('Enumeration feeders — from feeder lookup (' + enumFeeders.length + ')') +
                enumFeeders.map(feederRow).join('') : '') +
            (assetFeeders.length ? sectionHead('Asset feeders — other / Asset Mapping (' + assetFeeders.length + ')') +
                assetFeeders.map(feederRow).join('') : '');
        var bulkOpts = ['Ongoing', 'Completed', 'Pending', 'Suspended', ''].map(function (v) {
            return '<option value="' + esc(v) + '">' + esc(v || '— clear status —') + '</option>';
        }).join('');
        var bulkBar = '<div style="border:1px solid #cbd5e1;border-radius:10px;padding:8px;margin:8px 0;background:#f8fafc">' +
            '<div style="font-weight:800;font-size:12px;margin-bottom:6px">Bulk update — <span id="loBulkCount">' + bulkCount + ' feeder(s) ticked</span> ' +
            '<span style="font-weight:400;color:#64748b">(left-hand tick boxes)</span></div>' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
            '<select id="loBulkStatus" title="Status to apply to all ticked feeders">' + bulkOpts + '</select>' +
            '<input id="loBulkCustomStatus" placeholder="or type custom status" style="max-width:170px;padding:6px 8px;border:1px solid #cbd5e1;border-radius:8px">' +
            '<button type="button" onclick="loPanelBulkApplyStatus()" ' + (loPanel.saving ? 'disabled' : '') +
            ' style="background:#0f766e;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:800">Apply status to ticked</button>' +
            '<button type="button" onclick="loPanelBulkTickShown()" style="border-radius:8px;padding:8px 10px">Tick all shown</button>' +
            '<button type="button" onclick="loPanelBulkUntickAll()" style="border-radius:8px;padding:8px 10px">Untick all</button>' +
            '<button type="button" onclick="loPanelBulkDisplay(true)" style="border-radius:8px;padding:8px 10px">Display ticked</button>' +
            '<button type="button" onclick="loPanelBulkDisplay(false)" style="border-radius:8px;padding:8px 10px">Hide ticked</button>' +
            '</div><div class="eih-ops-note">Bulk status saves immediately for every ticked feeder. ' +
            'Display ticked / Hide ticked change the display ticks — press "Save feeder selection" to save them.</div></div>';
        var weeklyBlock = '<div style="border:1px solid #99f6e4;border-radius:10px;padding:8px;margin:8px 0;background:#f0fdfa">' +
            '<div style="font-weight:800;font-size:12px;margin-bottom:4px">📋 Weekly report — completed feeders</div>' +
            '<div class="eih-ops-note">Upload the weekly Feederwise sheet (.xlsx or .csv). ' +
            'Only rows whose Consumer/Customer Enumeration Completion Status is COMPLETED are imported, ' +
            'with Total Consumer Points Captured till date; ONGOING/PENDING rows are skipped. ' +
            'Imported feeders join the display feeders as Completed (enumerators 0) until you clear or replace the import.</div>' +
            (weeklySet
                ? '<div style="font-size:12px;margin:6px 0"><b>' + weeklySet.feeders.length +
                  ' completed feeder(s)</b> imported · ' + fmt(weeklyTotal) +
                  ' consumer points till date' +
                  (weeklySet.fileName ? ' · from ' + esc(weeklySet.fileName) : '') +
                  (weeklySet.uploadedAt
                      ? ' · ' + esc(new Date(weeklySet.uploadedAt).toLocaleString('en-GB')) : '') +
                  '</div>'
                : '<div style="font-size:12px;margin:6px 0;color:#64748b">No weekly import active.</div>') +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
            '<label style="border:1px solid #0f766e;color:#0f766e;border-radius:8px;padding:7px 10px;font-weight:800;cursor:pointer;background:#fff">' +
            'Upload weekly sheet<input type="file" id="loWeeklyFile" accept=".xlsx,.xls,.csv" ' +
            'style="display:none" onchange="loWeeklyFile(this)"></label>' +
            (weeklySet
                ? '<button type="button" onclick="loWeeklyClear()" ' +
                  (loPanel.saving ? 'disabled' : '') +
                  ' style="border-radius:8px;padding:8px 10px">Clear import</button>'
                : '') +
            '</div>';
        if (loPanel.weeklyPreview) {
            var pv = loPanel.weeklyPreview;
            weeklyBlock += '<div style="border:1px dashed #0f766e;border-radius:8px;padding:8px;margin-top:8px;background:#fff">' +
                '<div style="font-weight:800;font-size:12px">Preview — ' + esc(pv.fileName) + '</div>' +
                '<div style="font-size:12px;margin:4px 0"><b>' + pv.result.feeders.length +
                ' completed feeder(s)</b>, ' + fmt(pv.result.totalTillDate) +
                ' consumer points till date. Skipped: ' + pv.result.skippedOngoing +
                ' ONGOING, ' + pv.result.skippedPending + ' PENDING' +
                (pv.result.skippedBlank ? ', ' + pv.result.skippedBlank + ' blank/other' : '') +
                ' row(s) — only COMPLETED rows import.' +
                (pv.result.headerDetected
                    ? ' Columns detected from the header row.'
                    : ' Header names not found, so columns F / U / V were used.') +
                '</div>' +
                '<div style="max-height:150px;overflow:auto;font-size:11px;color:#334155">' +
                pv.result.feeders.map(function (f) {
                    var cat = info.canon.category[canonName(info.canon, f.name)] || 'asset';
                    return '<div>⚡ ' + esc(shortFeeder(f.name)) +
                        ' <span style="color:#64748b">' + feederCategoryLabel(cat) + '</span> — ' +
                        fmt(f.capturesTillDate) + ' till date</div>';
                }).join('') + '</div>' +
                '<div style="display:flex;gap:6px;margin-top:8px">' +
                '<button type="button" onclick="loWeeklyApply()" ' +
                (loPanel.saving || !pv.result.feeders.length ? 'disabled' : '') +
                ' style="background:#0f766e;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:800">Apply import</button>' +
                '<button type="button" onclick="loWeeklyCancel()" style="border-radius:8px;padding:8px 10px">Cancel</button>' +
                '</div></div>';
        }
        weeklyBlock += '</div>';
        var people = loPeopleForPanel();
        var excluded = loPanel.pendingPeople || loOpsSettings.perfExclusions;
        var excludedSet = {};
        excluded.forEach(function (u) { excludedSet[String(u).toLowerCase()] = true; });
        var supKeys = loSupervisorKeys();
        var pq = loPanel.peopleSearch.toLowerCase();
        var peopleRows = people.map(function (person) {
            var isSup = !!(supKeys[squashKey(person.username)] || supKeys[squashKey(person.fullname)]);
            var pSearch = (person.fullname + ' ' + person.username).toLowerCase();
            return '<div class="eih-ops-row" data-search="' + esc(pSearch) + '"' +
                (pq && pSearch.indexOf(pq) === -1 ? ' style="display:none"' : '') +
                '><label style="display:flex;gap:7px;align-items:center">' +
                '<input type="checkbox" data-person="' + esc(person.username) + '" ' +
                (excludedSet[String(person.username).toLowerCase()] ? 'checked' : '') +
                ' onchange="loPanelPersonToggle(this)"> <span><b>' + esc(person.fullname) + '</b> ' +
                '<span style="color:#64748b">' + esc(person.username) + (person.group ? ' · ' + GROUP_NAMES[person.group] : '') + '</span>' +
                (isSup ? ' <span style="color:#92400e;font-weight:700">Supervisor (already excluded)</span>' : '') +
                '</span></label></div>';
        }).join('');
        var html = '<details class="eih-ops-panel admin-only no-print" id="eihOpsPanel" ' +
            (loPanel.open ? 'open' : '') + ' ontoggle="loPanel.open=this.open">' +
            '<summary>⚙️ Live Operations settings — feeders to display &amp; performance exclusions (admin)</summary>' +
            '<div class="eih-ops-note">Choose which feeders display in the Live Operations Room. ' +
            esc(sourceText) + ' ' +
            'Feeders whose exact name is in your feeder lookup are labelled (enumeration); the rest are (Asset). ' +
            'No feeder names are merged — every name stands exactly as typed or imported, however similar. ' +
            'Status changes save immediately and show in Classic, Command Centre and Live Ops. ' +
            'The feeder with the most submissions on the selected date shows as Ongoing there.</div>' +
            '<div class="eih-ops-grid"><div><h4 style="margin:4px 0">Feeders to display in Live Operations Room (' +
            selected.length + ' selected)</h4>' +
            '<input class="eih-ops-search" placeholder="🔍 Search feeders…" value="' + esc(loPanel.feederSearch) +
            '" oninput="loPanelSearch(\'feeder\',this)">' + weeklyBlock + bulkBar +
            '<div class="eih-ops-list">' + (feederRows || '<div class="eih-ops-note">No feeders match.</div>') + '</div>' +
            '<div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:8px">' +
            '<button type="button" class="lo-btn" style="background:#0f766e;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:800" onclick="loSaveDisplayFeeders()" ' +
            (loPanel.saving ? 'disabled' : '') + '>Save feeder selection</button>' +
            '<button type="button" onclick="loUseAllocationSummary()" ' +
            (loPanel.saving ? 'disabled' : '') +
            ' style="border-radius:8px;padding:8px 12px">Use Feeder Allocation Summary</button>' +
            '<button type="button" onclick="loPanelSelectOngoing()" style="border-radius:8px;padding:8px 12px">Select Ongoing only</button>' +
            '<button type="button" onclick="loPanelClearFeeders()" style="border-radius:8px;padding:8px 12px">Clear</button></div></div>' +
            '<div><h4 style="margin:4px 0">Exclude from daily performance count</h4>' +
            '<div class="eih-ops-note">Supervisors are excluded automatically. Tick staff on Feeder Maps or Underground Feeder capture duty. ' +
            'They leave active-staff, met-target, group-target, feeder-progress and below-target denominators in Live Ops, Command Centre and exports; ' +
            'their captures still count in capture/customer totals and they stay in registers, marked.</div>' +
            '<input class="eih-ops-search" placeholder="🔍 Search staff…" value="' + esc(loPanel.peopleSearch) +
            '" oninput="loPanelSearch(\'people\',this)">' +
            '<div class="eih-ops-list">' + (peopleRows || '<div class="eih-ops-note">No staff match. Generate/load a report or mapping first.</div>') + '</div>' +
            '<button type="button" onclick="loSavePerfExclusions()" ' + (loPanel.saving ? 'disabled' : '') +
            ' style="margin-top:8px;background:#0f766e;color:#fff;border:0;border-radius:8px;padding:8px 12px;font-weight:800">Save performance exclusions</button>' +
            '<h4 style="margin:16px 0 4px">Call-back audit</h4>' +
            '<label style="display:flex;gap:7px;align-items:center;font-size:12px;margin:6px 0"><input type="checkbox" ' +
            (loOpsSettings.callbackExemptZero ? 'checked' : '') +
            ' onchange="loSetCallbackSetting(\'callbackExemptZero\',this.checked)"> Exempt zero callback numbers from flagging</label>' +
            '<label style="display:flex;gap:7px;align-items:center;font-size:12px;margin:6px 0"><input type="checkbox" ' +
            (loOpsSettings.showCallbackAudit !== false ? 'checked' : '') +
            ' onchange="loSetCallbackSetting(\'showCallbackAudit\',this.checked)"> Show call-back audit in Live Ops / Command Centre</label>' +
            '<div class="eih-ops-note">Classic keeps the audit panel as the record; when zero exemption is on, its counts are labelled accordingly.</div>' +
            '</div></div>' +
            (loPanel.msg ? '<div class="eih-ops-msg">' + esc(loPanel.msg) + '</div>' : '') +
            '</details>';
        if (old) old.outerHTML = html;
        else host.insertAdjacentHTML('afterbegin', html);
    }
    function loPanelSearch(kind, input) {
        var q = String(input.value || '').toLowerCase();
        if (kind === 'feeder') loPanel.feederSearch = input.value; else loPanel.peopleSearch = input.value;
        var list = input.parentElement && input.parentElement.querySelector('.eih-ops-list');
        if (!list) return;
        list.querySelectorAll('[data-search]').forEach(function (row) {
            row.style.display = !q || row.getAttribute('data-search').indexOf(q) !== -1 ? '' : 'none';
        });
    }
    function loPanelFeederToggle(input) {
        var feeder = input.getAttribute('data-feeder');
        var current = loPanel.pendingFeeders ||
            (loOpsSettings.displayFeeders ||
                loPanelDefaultFeeders(loPanelFeederInfo())).slice();
        if (input.checked) { if (current.indexOf(feeder) === -1) current.push(feeder); }
        else current = current.filter(function (f) { return f !== feeder; });
        loPanel.pendingFeeders = current;
        loPanel.open = true;
        loRenderClassicPanel();
    }
    function loPanelPersonToggle(input) {
        var username = input.getAttribute('data-person');
        var current = (loPanel.pendingPeople || loOpsSettings.perfExclusions).slice();
        if (input.checked) { if (current.indexOf(username) === -1) current.push(username); }
        else current = current.filter(function (u) { return u !== username; });
        loPanel.pendingPeople = current;
        loPanel.open = true;
        loRenderClassicPanel();
    }
    function loPanelFeederStatus(select) {
        loPanel.open = true;
        var feeder = select.getAttribute('data-feeder-status');
        if (select.value === '__custom') {
            var info = loPanelFeederInfo();
            var typed = window.prompt('Status for ' + shortFeeder(feeder) +
                ' (type any status text, e.g. Completed, Ongoing, or your own wording):',
                info.statusByFeeder[feeder] || '');
            if (typed === null) { loRenderClassicPanel(); return; }
            loSetFeederStatus(feeder, typed.trim());
            return;
        }
        loSetFeederStatus(feeder, select.value);
    }
    function loPanelSelectOngoing() {
        var info = loPanelFeederInfo();
        loPanel.pendingFeeders = info.names.filter(function (f) { return /ongoing/i.test(info.statusByFeeder[f] || ''); });
        loPanel.open = true; loRenderClassicPanel();
    }
    function loPanelClearFeeders() { loPanel.pendingFeeders = []; loPanel.open = true; loRenderClassicPanel(); }
    function loSaveDisplayFeeders() {
        var value = (loPanel.pendingFeeders || loOpsSettings.displayFeeders || []).slice();
        loSaveOpsSetting('displayFeeders', value, 'Feeder display selection').then(function (ok) {
            if (ok) loPanel.pendingFeeders = null;
            loRenderClassicPanel();
        });
    }
    function loSavePerfExclusions() {
        var value = (loPanel.pendingPeople || loOpsSettings.perfExclusions).slice();
        loSaveOpsSetting('perfExclusions', value, 'Performance exclusions').then(function (ok) {
            if (ok) loPanel.pendingPeople = null;
            loRenderClassicPanel();
        });
    }

    function loUseAllocationSummary() {
        loPanel.pendingFeeders = null;
        loSaveOpsSetting('displayFeeders', null,
            'Feeder display (Feeder Allocation Summary default)').then(function (ok) {
            if (ok) loPanel.msg = 'Display feeders now follow the ⚡ Feeder Allocation Summary' +
                (loOpsSettings.weeklyCompletedFeeders
                    ? ', plus the weekly-report completed feeders.' : '.');
            loPanel.open = true;
            loRenderClassicPanel();
        });
    }
    /* Weekly sheet upload: parse in the browser with the same
       SheetJS the dashboard already loads; preview first, apply
       only on his confirmation. Nothing is saved on preview. */
    function loWeeklyFile(input) {
        var file = input && input.files && input.files[0];
        if (!file) return;
        loPanel.open = true;
        if (typeof XLSX === 'undefined') {
            loPanel.msg = 'Excel library (XLSX) has not loaded — check your internet connection, reload, and try the weekly upload again. Nothing was imported.';
            loRenderClassicPanel();
            return;
        }
        loPanel.msg = 'Reading ' + file.name + '…';
        loRenderClassicPanel();
        file.arrayBuffer().then(function (buf) {
            var wb = XLSX.read(buf, { type: 'array' });
            var sheet = wb.Sheets[wb.SheetNames[0]];
            var rows = XLSX.utils.sheet_to_json(sheet,
                { header: 1, raw: true, defval: '' });
            var result = parseWeeklyCompletedRows(rows);
            loPanel.weeklyPreview = { fileName: file.name, result: result };
            loPanel.msg = result.feeders.length
                ? 'Preview ready — check it, then Apply import.'
                : 'No COMPLETED feeder rows found in ' + file.name +
                  ' — nothing to import. Check the sheet is the weekly Feederwise report.';
            loPanel.open = true;
            loRenderClassicPanel();
        }).catch(function (err) {
            loPanel.weeklyPreview = null;
            loPanel.msg = 'Could not read ' + file.name +
                ' — nothing was imported. ' + (err && err.message ? err.message : '');
            loPanel.open = true;
            loRenderClassicPanel();
        });
    }
    function loWeeklyApply() {
        var pv = loPanel.weeklyPreview;
        if (!pv || !pv.result.feeders.length) return;
        var value = { feeders: pv.result.feeders, fileName: pv.fileName,
            uploadedAt: Date.now() };
        loSaveOpsSetting('weeklyCompletedFeeders', value,
            'Weekly completed feeders (' + pv.result.feeders.length + ')')
            .then(function (ok) {
                if (ok) {
                    loPanel.weeklyPreview = null;
                    loPanel.msg = pv.result.feeders.length +
                        ' completed feeder(s) imported from ' + pv.fileName +
                        ' (' + fmt(pv.result.totalTillDate) +
                        ' consumer points till date). They now display in Live Ops as Completed.';
                }
                loPanel.open = true;
                loRenderClassicPanel();
            });
    }
    function loWeeklyCancel() {
        loPanel.weeklyPreview = null;
        loPanel.msg = 'Weekly import cancelled — nothing changed.';
        loPanel.open = true;
        loRenderClassicPanel();
    }
    function loWeeklyClear() {
        loSaveOpsSetting('weeklyCompletedFeeders', null,
            'Weekly completed feeders import').then(function (ok) {
            if (ok) loPanel.msg = 'Weekly import cleared — completed feeders from the sheet no longer display.';
            loPanel.open = true;
            loRenderClassicPanel();
        });
    }

    /* ---------- Export ---------- */
    function liveOpsExportPayload() {
        var model = loBuildModel();
        model.exportMode = true;
        model.isAdmin = false;
        model.theme = loState.theme;
        var markers = model.markers || [];
        if (markers.length > MAP_PAYLOAD_CAP) {
            model.markers = markers.slice(0, MAP_PAYLOAD_CAP);
            model.mapNote = (model.mapNote || '') + ' · export carries the first ' +
                fmt(MAP_PAYLOAD_CAP) + ' DT markers of ' + fmt(markers.length);
        }
        var points = model.mapPoints || [];
        if (points.length > 10000) {
            model.mapPoints = points.slice(0, 10000);
            model.mapNote = (model.mapNote || '') + ' · export carries the first 10,000 capture points of ' + fmt(points.length);
        }
        model.opsSettings = loOpsSettingsCopy();
        model.callbackExemptZero = !!loOpsSettings.callbackExemptZero;
        model.showCallbackAudit = loOpsSettings.showCallbackAudit !== false;
        return model;
    }
    function liveOpsExportScript() {
        try {
            var payload = liveOpsExportPayload();
            var head = '<script>window.LO_EXPORT=' +
                JSON.stringify(payload).replace(/<\//g, '<\\/') + ';</' + 'script>';
            if (loOwnSource) {
                return head + '<script>' +
                    loOwnSource.replace(/<\/script/gi, '<\\/script') + '</' + 'script>';
            }
            /* Fallback (own source could not be fetched): the baked
               Live Ops HTML is already in the export; this keeps
               the map + view switcher alive from the payload. */
            var fallback = 'window.loToggleShowAll=function(){};window.loSetFeederSet=function(){};' +
                'window.loToggleFeeder=function(){};window.loToggleTheme=function(){};' +
                'window.loFocusDt=function(){};window.loLoadCoords=function(){};window.loToggleMapLayer=function(){};window.loToggleMapExpand=function(){};window.loFitCoverage=function(){};window.loShowAllPoints=function(){};window.loSetCallbackSetting=function(){};' +
                'window.loJump=function(id){var e=document.getElementById(id);if(e)e.scrollIntoView({behavior:"smooth"})};' +
                'document.addEventListener("DOMContentLoaded",function(){' +
                'var el=document.getElementById("loMap");if(!el)return;' +
                'if(typeof L==="undefined"){var box=document.querySelector(".lo-mapbox");if(box&&box.querySelector(".lo-mapsnapshot"))box.classList.add("tiles-failed");return;}' +
                'var map=L.map(el,{renderer:L.canvas(),zoomSnap:0.25}).setView([9.08,7.48],11);' +
                'var tl=L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",{maxZoom:19,maxNativeZoom:19,attribution:"Tiles © Esri"});tl.addTo(map);' +
                'var loaded=0,errs=0;function snap(){var box=document.querySelector(".lo-mapbox");if(box&&box.querySelector(".lo-mapsnapshot"))box.classList.add("tiles-failed");}' +
                'tl.on("tileload",function(){loaded++;});tl.on("tileerror",function(){errs++;if(!loaded&&errs>=3)snap();});' +
                'setTimeout(function(){if(!loaded)snap();},5000);' +
                'L.tileLayer("https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png",{subdomains:"abcd",maxZoom:19,attribution:"Labels © CARTO"}).addTo(map);' +
                'var b=[],by={};(window.LO_EXPORT.markers||[]).forEach(function(m){if(m.dtId)by[String(m.dtId).toLowerCase()]=m;L.circleMarker([m.lat,m.lng],{radius:7,color:"#713f12",weight:2,fillColor:"#facc15",fillOpacity:.95}).bindPopup("<b>"+(m.name||m.dtId||"DT")+"</b>"+(m.name&&m.dtId?"<br>DT ID: "+m.dtId:"")+(m.feeder?"<br>Feeder: "+m.feeder:"")+(m.counts&&m.counts.total?"<br>Captures: <b>"+m.counts.total+"</b>":"")).addTo(map);b.push([m.lat,m.lng]);});' +
                '(window.LO_EXPORT.mapPoints||[]).slice().sort(function(a,b){return (a.notConn?1:0)-(b.notConn?1:0)}).forEach(function(p){var m=p.dtId&&by[String(p.dtId).toLowerCase()];if(m)L.polyline([[p.lat,p.lng],[m.lat,m.lng]],{color:"#e7eef8",weight:1,opacity:.28}).addTo(map);L.circleMarker([p.lat,p.lng],{radius:3.2,color:"#fff",weight:.7,fillColor:(p.notConn?"#f472b6":"#22d3ee"),fillOpacity:.92}).bindPopup((p.dtName?"<b>"+p.dtName+"</b><br>":"")+(p.dtId?"DT ID: "+p.dtId+"<br>":"")+(p.customerNo?"Customer No: <b>"+p.customerNo+"</b><br>":"")+(p.connStatus?"Connection: "+p.connStatus+"<br>":"")+(p.feeder?"Feeder: "+p.feeder+"<br>":"")+(p.user?"Enumerator: "+p.user:"")).addTo(map);b.push([p.lat,p.lng]);});' +
                'function q(a,x){var p=(a.length-1)*x,i=Math.floor(p),r=p-i;return a[i+1]!==undefined?a[i]+r*(a[i+1]-a[i]):a[i];}' +
                'if(b.length===1)map.setView(b[0],18);else if(b.length){var la=b.map(function(c){return c[0]}).sort(function(x,y){return x-y}),lo=b.map(function(c){return c[1]}).sort(function(x,y){return x-y});var bd=b;if(b.length>=20){var a1=q(la,.25),a3=q(la,.75),o1=q(lo,.25),o3=q(lo,.75);bd=[[Math.max(la[0],a1-(a3-a1)),Math.max(lo[0],o1-(o3-o1))],[Math.min(la[la.length-1],a3+(a3-a1)),Math.min(lo[lo.length-1],o3+(o3-o1))]];}map.fitBounds(bd,{padding:[8,8],maxZoom:19});if(map.getZoom()<19)map.setView(L.latLngBounds(bd).getCenter(),Math.min(19,map.getZoom()+0.5),{animate:false});}});';
            return head + '<script>' + fallback + '</' + 'script>';
        } catch (err) {
            try { console.error('liveOpsExportScript', err); } catch (e) {}
            return '';
        }
    }

    /* ---------- Init ---------- */
    function loInit() {
        var st = document.createElement('style');
        st.id = 'liveOpsStyle';
        st.textContent = LO_CSS +
            '\n.hero-pill.lo-active{background:rgba(14,165,160,.85)!important;color:#041b25!important;font-weight:800}';
        document.head.appendChild(st);

        if (LO_EXPORT_MODE) {
            loNyscEnabled = !!global.LO_EXPORT.nyscEnabled;
            if (global.LO_EXPORT.opsSettings) {
                loOpsSettings.displayFeeders = global.LO_EXPORT.opsSettings.displayFeeders || null;
                loOpsSettings.perfExclusions = global.LO_EXPORT.opsSettings.perfExclusions || [];
                loOpsSettings.callbackExemptZero = !!global.LO_EXPORT.opsSettings.callbackExemptZero;
                loOpsSettings.showCallbackAudit = global.LO_EXPORT.opsSettings.showCallbackAudit !== false;
                loOpsSettings.weeklyCompletedFeeders =
                    normalizeWeeklyCompleted(global.LO_EXPORT.opsSettings.weeklyCompletedFeeders);
            }
            global.eihNyscEnabled = loNyscEnabled;
            loState.theme = global.LO_EXPORT.theme === 'light' ? 'light' : 'dark';
            loViewOn = true;
            loSyncHeroTheme();
            var cap0 = loEl('dashboardCapture');
            if (cap0) { cap0.classList.remove('cc-on'); cap0.classList.remove('ci-on'); cap0.classList.add('lo-on'); }
            loRender(true);
            loHeaderTitle();
            return;
        }

        /* Live page */
        loState.theme = loStore('eih.loTheme') === 'light' ? 'light' : 'dark';
        loSyncHeroTheme();
        loAdoptNysc(loStore('eih.nyscEnabled') === '1');
        loLoadOpsSettingsLocal();
        loRefreshNyscSetting();
        loRefreshOpsSettings();
        loLoadFmDtNames();
        setTimeout(function () { try { loRenderClassicPanel(); } catch (e) {} }, 350);

        /* Fetch own source once so the daily HTML export can embed
           this exact file (same trick as the Command Centre's
           inline script, without duplicating code). */
        try {
            fetch('live-ops.js', { credentials: 'same-origin' })
                .then(function (r) { return r.ok ? r.text() : ''; })
                .then(function (t) { if (t) loOwnSource = t; })
                .catch(function () {});
        } catch (e) {}

        /* Wrap view switches so the four views stay mutually
           exclusive and the hero pills always show where you are.
           Clock-In's wrap of ccApplyMode is already installed
           (script order), so this wraps around it. */
        try {
            if (typeof ccApplyMode === 'function' && !ccApplyMode._loWrapped) {
                var origCc2 = ccApplyMode;
                var wrappedCc2 = function (on) {
                    if (on) loExitLiveOps();
                    var r = origCc2.apply(this, arguments);
                    if (!on && !loViewOn) { /* Classic via CC toggle */ }
                    loPillStates();
                    return r;
                };
                wrappedCc2._loWrapped = true;
                global.ccApplyMode = wrappedCc2;
            }
        } catch (e) {}
        try {
            if (typeof clockInApplyMode === 'function' && !clockInApplyMode._loWrapped) {
                var origCi = clockInApplyMode;
                var wrappedCi = function (on, opts) {
                    if (on) loExitLiveOps();
                    var r = origCi.apply(this, arguments);
                    loPillStates();
                    return r;
                };
                wrappedCi._loWrapped = true;
                global.clockInApplyMode = wrappedCi;
            }
        } catch (e) {}
        try {
            if (typeof updateDashboard === 'function' && !updateDashboard._loWrapped) {
                var origUd = updateDashboard;
                var wrappedUd = function () {
                    var r = origUd.apply(this, arguments);
                    try {
                        loEnsureSpool();
                        try { loRenderClassicPanel(); } catch (e) {}
                        if (loViewOn) { loRender(false); loHeaderTitle(); }
                        loPillStates();
                    } catch (e) { try { console.error(e); } catch (err) {} }
                    return r;
                };
                wrappedUd._loWrapped = true;
                global.updateDashboard = wrappedUd;
            }
        } catch (e) {}
        /* Legacy DT lookup finishing its cloud load / upload /
           clear calls ccRefresh() — re-resolve names then, so a
           late-arriving lookup names the map without a reload. */
        try {
            if (typeof ccRefresh === 'function' && !ccRefresh._loWrapped) {
                var origCr = ccRefresh;
                var wrappedCr = function () {
                    var r = origCr.apply(this, arguments);
                    loDtNameIndexCache = null;
                    loSignature = '';
                    if (loViewOn) loRender(true);
                    return r;
                };
                wrappedCr._loWrapped = true;
                global.ccRefresh = wrappedCr;
            }
        } catch (e) {}
        /* Any spool write (generate report / Save to Cloud, via
           the legacy eihSpoolPoints) refreshes the map cache for
           that date at once — regenerating a date must update
           the map without a page reload (v20.8). */
        try {
            if (typeof eihSpoolPoints === 'function' && !eihSpoolPoints._loWrapped) {
                var origSp = eihSpoolPoints;
                var wrappedSp = function () {
                    var payload = origSp.apply(this, arguments);
                    try {
                        var dk2 = (typeof reportResults !== 'undefined' &&
                            reportResults && reportResults.dateKey) || '';
                        if (payload && dk2 && !LO_EXPORT_MODE) {
                            loSetSpool(dk2, payload,
                                'this session\'s uploaded files', loUploadStamp(dk2));
                        }
                    } catch (e) {}
                    return payload;
                };
                wrappedSp._loWrapped = true;
                global.eihSpoolPoints = wrappedSp;
            }
        } catch (e) {}
        try {
            if (typeof firebase !== 'undefined' && firebase.auth) {
                firebase.auth().onAuthStateChanged(function () {
                    loRefreshNyscSetting();
                    loRefreshOpsSettings();
                    loLoadFmDtNames();
                    try { loRenderClassicPanel(); } catch (e) {}
                    loSignature = '';
                    if (loViewOn) loRender(true);
                    loPillStates();
                });
            }
        } catch (e) {}

        /* Default landing: Live Operations Room for admin and
           public viewers. A stored Clock-In view (supervisor
           flow) is never overridden here; supervisors are routed
           to Clock-In on sign-in by the existing code. First run
           after the upgrade lands on Live Ops once, then the
           stored view choice is respected. */
        var storedView = loStore('eih_view');
        var cap = loEl('dashboardCapture');
        if (storedView === 'clockin') {
            /* clock-in init already restored it */
        } else if (!loStore('eih.loDefaulted')) {
            loStore('eih.loDefaulted', '1');
            liveOpsApplyMode(true);
        } else if (storedView === 'liveops') {
            liveOpsApplyMode(true);
        } else if (storedView === 'cc') {
            if (cap && !cap.classList.contains('cc-on') && typeof ccApplyMode === 'function') ccApplyMode(true);
        } else if (storedView === 'classic') {
            if (cap && cap.classList.contains('cc-on') && typeof ccApplyMode === 'function') ccApplyMode(false);
        }
        loPillStates();
        loEnsureSpool();
    }

    /* Export switcher: Classic view inside the exported HTML
       (Live Ops and Command Centre both hidden). */
    function loExportClassic() {
        loExitLiveOps();
        var cap = loEl('dashboardCapture');
        if (cap) { cap.classList.remove('lo-on'); cap.classList.remove('cc-on'); }
        try {
            var h = loEl('dashboardDateHeader');
            if (h && typeof ccTitle === 'function') h.innerHTML = ccTitle();
        } catch (e) {}
    }
    global.loExportClassic = loExportClassic;
    global.liveOpsApplyMode = liveOpsApplyMode;
    global.liveOpsIsOn = function () { return loViewOn; };
    global.loClassicMode = loClassicMode;
    global.loRender = loRender;
    global.loToggleNysc = loToggleNysc;
    global.loToggleTheme = loToggleTheme;
    global.loToggleShowAll = loToggleShowAll;
    global.loSetFeederSet = loSetFeederSet;
    global.loToggleFeeder = loToggleFeeder;
    global.loJump = loJump;
    global.loSetMapLayer = loSetMapLayer;
    global.loSetFeederFilter = loSetFeederFilter;
    global.loSetDtSearch = loSetDtSearch;
    global.loFocusDt = loFocusDt;
    global.loLoadCoords = loLoadCoords;
    global.loToggleMapLayer = loToggleMapLayer;
    global.loToggleMapExpand = loToggleMapExpand;
    global.loFitCoverage = loFitCoverage;
    global.loShowAllPoints = loShowAllPoints;
    global.loSetCallbackSetting = loSetCallbackSetting;
    global.loRenderClassicPanel = loRenderClassicPanel;
    global.loPanel = loPanel;
    global.loPanelSearch = loPanelSearch;
    global.loPanelFeederToggle = loPanelFeederToggle;
    global.loPanelPersonToggle = loPanelPersonToggle;
    global.loPanelFeederStatus = loPanelFeederStatus;
    global.loPanelSelectOngoing = loPanelSelectOngoing;
    global.loPanelBulkToggle = loPanelBulkToggle;
    global.loPanelBulkApplyStatus = loPanelBulkApplyStatus;
    global.loPanelBulkTickShown = loPanelBulkTickShown;
    global.loPanelBulkUntickAll = loPanelBulkUntickAll;
    global.loPanelBulkDisplay = loPanelBulkDisplay;
    global.loPanelClearFeeders = loPanelClearFeeders;
    global.loSaveDisplayFeeders = loSaveDisplayFeeders;
    global.loSavePerfExclusions = loSavePerfExclusions;
    global.loUseAllocationSummary = loUseAllocationSummary;
    global.loWeeklyFile = loWeeklyFile;
    global.loWeeklyApply = loWeeklyApply;
    global.loWeeklyCancel = loWeeklyCancel;
    global.loWeeklyClear = loWeeklyClear;
    global.eihOpsSettings = loOpsSettingsCopy;
    global.liveOpsExportScript = liveOpsExportScript;
    global.liveOpsExportPayload = liveOpsExportPayload;
    global.liveOpsExportCss = function () { return LO_CSS; };
    /* v20.1: export builder bakes the active Live Ops theme into
       the clone + body class so the file opens already blended. */
    global.liveOpsCurrentTheme = function () {
        return loState.theme === 'light' ? 'light' : 'dark';
    };
    /* Test seams */
    global.loSeedSpool = function (dateKey, payload, label) { loSetSpool(dateKey, payload, label || 'test fixture'); };
    global.loLoadFmDtNames = loLoadFmDtNames;
    global.loMapForTest = function () { return loMap; };
    Object.defineProperty(global, 'eihNyscEnabledState', {
        get: function () { return loNyscEnabled; }, configurable: true
    });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loInit);
    else loInit();
})(typeof window !== 'undefined' ? window : globalThis);
