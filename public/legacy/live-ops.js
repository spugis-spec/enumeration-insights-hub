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
    function collectRows(report, opts) {
        opts = opts || {};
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
                    customStatus: String(r.customStatus || ov.customStatus || '').trim(),
                    customRemark: String(r.customRemark || ov.customRemark || '').trim(),
                    zeroRemark: String(r.zeroRemark || '').trim(),
                    excuseRemark: String(r.excuseRemark || '').trim(),
                    excuseApproval: String(r.excuseApproval || '').trim()
                };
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
            staff: rows.length, captures: 0, customers: 0, custDirect: 0, custIndirect: 0,
            hasSplit: false, dss: 0, ht: 0, lt: 0, issues: 0,
            notConnTotal: 0, notConnApproved: 0, notConnPending: 0,
            present: 0, absent: 0, sick: 0, excused: 0, supervision: 0, zeroPresent: 0
        };
        rows.forEach(function (r) {
            t.captures += r.total; t.customers += r.cust;
            if (r.custDirect !== null || r.custIndirect !== null) {
                t.hasSplit = true;
                t.custDirect += num(r.custDirect); t.custIndirect += num(r.custIndirect);
            }
            t.dss += r.dss; t.ht += r.ht; t.lt += r.lt; t.issues += r.issues;
            t.notConnTotal += r.notConnTotal;
            t.notConnApproved += r.notConnApproved;
            t.notConnPending += r.notConnPending;
            if (t[r.status] !== undefined) t[r.status]++;
            if (r.status === 'present' && r.total === 0) t.zeroPresent++;
        });
        return t;
    }

    /* Target figures with Classic's exact semantics:
       working = present and not on special duty. */
    function targetFigures(rows, target) {
        var met = 0, below = 0, working = 0, excluded = 0, sum = 0;
        rows.forEach(function (r) {
            if (r.status !== 'present') return;
            if (isSpecialDuty(r)) { excluded++; return; }
            working++; sum += r.total;
            if (r.total >= target) met++; else below++;
        });
        return {
            target: target, met: met, below: below, working: working,
            excluded: excluded,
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
       Definitions (from existing data only):
         total       — every feeder the app knows: feeder
                       completion-status list + feeder lookup +
                       feeders appearing in this report/overrides
         assigned    — feeders with at least one enumerator
                       assigned (admin feeder override or the
                       feeder on their report row)
         submissions — feeders with customer-enumeration
                       captures in the viewed report (any
                       captures when no customer data at all)
         pending     — assigned feeders with no submissions
       input: {
         statusMap: {feeder: statusText},
         lookupNames: [feederName...],
         assigned: {feeder: [fullname...]},
         worked: {feeder: {names:[], captures, cust, dss, ht, lt, issues}},
         target: per-staff target for progress bars
       } */
    function feederSets(input) {
        input = input || {};
        var statusMap = input.statusMap || {};
        var assigned = input.assigned || {};
        var worked = input.worked || {};
        var target = num(input.target) || 30;
        var names = {};
        Object.keys(statusMap).forEach(function (f) { if (f) names[f] = 1; });
        (input.lookupNames || []).forEach(function (f) { if (f) names[f] = 1; });
        Object.keys(assigned).forEach(function (f) { if (f) names[f] = 1; });
        Object.keys(worked).forEach(function (f) { if (f) names[f] = 1; });

        var anyCust = Object.keys(worked).some(function (f) { return num(worked[f].cust) > 0; });
        var entries = Object.keys(names).map(function (f) {
            var w = worked[f] || {};
            var enumerators = (assigned[f] || []).slice();
            (w.names || []).forEach(function (n) {
                if (enumerators.indexOf(n) === -1) enumerators.push(n);
            });
            var captures = num(w.captures), cust = num(w.cust);
            var hasSubmissions = anyCust ? cust > 0 : captures > 0;
            var denom = enumerators.length * target;
            return {
                feeder: f,
                status: String(statusMap[f] || ''),
                enumerators: enumerators.sort(),
                assignedCount: (assigned[f] || []).length,
                captures: captures, cust: cust,
                dss: num(w.dss), ht: num(w.ht), lt: num(w.lt), issues: num(w.issues),
                hasSubmissions: hasSubmissions,
                isAssigned: (assigned[f] || []).length > 0,
                progressPct: denom ? Math.min(100, Math.round((captures / denom) * 100)) : 0
            };
        });
        var byActivity = function (a, b) {
            if (b.captures !== a.captures) return b.captures - a.captures;
            return String(a.feeder).localeCompare(String(b.feeder));
        };
        var total = entries.slice().sort(byActivity);
        var assignedList = entries.filter(function (e) { return e.isAssigned; }).sort(byActivity);
        var submissions = entries.filter(function (e) { return e.hasSubmissions; }).sort(byActivity);
        var pending = assignedList.filter(function (e) { return !e.hasSubmissions; }).sort(byActivity);
        return {
            total: total, assigned: assignedList,
            submissions: submissions, pending: pending,
            counts: {
                total: total.length, assigned: assignedList.length,
                submissions: submissions.length, pending: pending.length
            },
            progressPct: assignedList.length
                ? Math.round((submissions.filter(function (e) { return e.isAssigned; }).length / assignedList.length) * 100)
                : 0,
            submissionsBasis: anyCust ? 'customer-enumeration captures' : 'captures'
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
        ['dss', 'ht', 'lt', 'cust'].forEach(function (type) {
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
                var m = byDt[dtId] || (byDt[dtId] = {
                    dtId: dtId, lats: [], lngs: [], feeders: {}, users: {},
                    counts: { dss: 0, ht: 0, lt: 0, cust: 0, total: 0 },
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

    /* Add DT-lookup coordinates for DTs that appear in the
       report but have no capture points in the spool. The
       marker is labelled source:'lookup' so nobody mistakes it
       for a capture location. lookupEntries: [{id,name,feeder,
       lat,lng}]; reportDtIds: [id...] (empty = all lookup DTs
       with coordinates are eligible). */
    function mergeLookupMarkers(markers, lookupEntries, reportDtIds) {
        var have = {};
        (markers || []).forEach(function (m) { have[String(m.dtId).toLowerCase()] = 1; });
        var wanted = null;
        if (reportDtIds && reportDtIds.length) {
            wanted = {};
            reportDtIds.forEach(function (id) { wanted[String(id).toLowerCase()] = 1; });
        }
        var added = [];
        (lookupEntries || []).forEach(function (e) {
            if (!e || !e.id) return;
            var key = String(e.id).toLowerCase();
            if (have[key]) return;
            if (wanted && !wanted[key]) return;
            var lat = Number(e.lat), lng = Number(e.lng);
            if (!isFinite(lat) || !isFinite(lng) || !lat || !lng ||
                Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
            have[key] = 1;
            added.push({
                dtId: String(e.id), name: e.name || '', lat: lat, lng: lng,
                feeder: e.feeder || '',
                counts: { dss: 0, ht: 0, lt: 0, cust: 0, total: 0 },
                users: [], source: 'lookup'
            });
        });
        return (markers || []).concat(added);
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
                counts: { dss: 0, ht: 0, lt: 0, cust: 0, total: 0 },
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
        leaderboard: leaderboard, feederSets: feederSets,
        median: median, aggregateDtMarkers: aggregateDtMarkers,
        mergeLookupMarkers: mergeLookupMarkers,
        parseCoordCsv: parseCoordCsv, filterMarkers: filterMarkers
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
        '#liveOpsRoot .lo-kpis{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:9px;margin-bottom:12px}',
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
        '#liveOpsRoot .lo-maptools{position:absolute;z-index:500;top:10px;left:52px;display:flex;gap:6px;flex-wrap:wrap}',
        '#liveOpsRoot .lo-maptools button{background:rgba(16,35,56,.94);border:1px solid #7692a6;color:#fff;padding:6px 9px;border-radius:7px;cursor:pointer;font-size:11px;font-weight:700}',
        '#liveOpsRoot .lo-maptools button.on{background:#0ea5a0;color:#041b25;border-color:#0ea5a0}',
        '#liveOpsRoot .lo-mapnote{position:absolute;z-index:500;bottom:9px;left:10px;right:10px;background:rgba(11,29,44,.92);padding:7px 9px;border-radius:7px;color:#d4e6f6;font-size:10.5px;pointer-events:none}',
        '#liveOpsRoot .lo-mapempty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;color:#d4e6f6;font-size:13px;background:linear-gradient(160deg,#102b42,#081522)}',
        '#liveOpsRoot .lo-mapctl{display:flex;gap:8px;flex-wrap:wrap;margin-top:9px;align-items:center}',
        '#liveOpsRoot .lo-input,#liveOpsRoot select.lo-input{background:var(--lo-input);color:var(--lo-tx);border:1px solid var(--lo-line);border-radius:8px;padding:7px 9px;font-size:12px}',
        '#liveOpsRoot .lo-seg{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px}',
        '#liveOpsRoot .lo-feedcounts{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:10px}',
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
        '@media(max-width:1100px){#liveOpsRoot .lo-kpis{grid-template-columns:repeat(4,1fr)}#liveOpsRoot .lo-cols,#liveOpsRoot .lo-cols.equal{grid-template-columns:1fr}}',
        '@media(max-width:640px){#liveOpsRoot .lo-kpis{grid-template-columns:repeat(2,1fr)}#liveOpsRoot .lo-wrap{padding:9px}#liveOpsRoot .lo-mapbox{height:300px}#liveOpsRoot .lo-feedcounts{grid-template-columns:repeat(2,1fr)}#liveOpsRoot .lo-audit{grid-template-columns:1fr}}'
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

    function feederLabel(name, model) {
        if (!name) return '—';
        return '<span title="' + esc(name) + '" data-full-feeder="' + esc(name) + '">⚡ ' +
            esc(shortFeeder(name, model && model.exportMode)) + '</span>';
    }

    function statusPill(r, target) {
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
            ['Total captures', fmt(k.captures), k.staff + ' active staff', 'loLeaderCard'],
            ['Customers enumerated', fmt(k.customers),
                k.hasSplit ? 'Direct ' + fmt(k.custDirect) + ' · Indirect ' + fmt(k.custIndirect) : '', 'loRegisters'],
            ['DT / DSS poles', fmt(k.dss), '', 'loMapCard'],
            ['HT poles', fmt(k.ht), '', 'loMapCard'],
            ['LT poles', fmt(k.lt), '', 'loMapCard'],
            ['Enumeration issues', fmt(k.issues), '', 'loCompliance'],
            ['Met target', k.met + ' / ' + k.working,
                k.compliancePct + '% · target ' + model.target + '/staff' +
                (model.targetDays > 1 ? ' (' + model.targetDays + ' days)' : ''), 'loGroupsCard'],
            ['Not Connected', fmt(k.notConnTotal),
                (k.notConnApproved ? '✓ ' + k.notConnApproved + ' approved · ' : '') +
                (k.notConnPending ? k.notConnPending + ' pending approval' : 'none pending'), 'loCompliance']
        ];
        return '<section class="lo-kpis" id="loKpis">' + cards.map(function (c) {
            return '<button type="button" class="lo-kpi" onclick="loJump(\'' + c[3] + '\')" title="Inspect">' +
                '<b>' + esc(c[1]) + '</b><span>' + esc(c[0]) + '</span>' +
                (c[2] ? '<small>' + esc(c[2]) + '</small>' : '') + '</button>';
        }).join('') + '</section>';
    }

    function renderMapCard(model, state) {
        var feedersWithMarkers = {};
        (model.markers || []).forEach(function (m) { if (m.feeder) feedersWithMarkers[m.feeder] = 1; });
        var feederOptions = Object.keys(feedersWithMarkers).sort().map(function (f) {
            return '<option value="' + esc(f) + '"' + (state.feederFilter === f ? ' selected' : '') + '>' +
                esc(shortFeeder(f, model.exportMode)) + '</option>';
        }).join('');
        var layers = [['sat', 'Satellite'], ['hyb', 'Hybrid'], ['street', 'Street']].map(function (l) {
            return '<button type="button" class="' + (state.mapLayer === l[0] ? 'on' : '') +
                '" onclick="loSetMapLayer(\'' + l[0] + '\')">' + l[1] + '</button>';
        }).join('');
        var empty = !(model.markers || []).length;
        return '<div class="lo-card" id="loMapCard"><h3>Satellite / hybrid DT intelligence map</h3>' +
            '<div class="lo-muted" style="margin:-5px 0 9px">Real DT locations from saved capture coordinates — no invented markers. Click a marker to inspect the DT.</div>' +
            '<div class="lo-mapbox"><div class="lo-maptools">' + layers + '</div>' +
            '<div id="loMap" class="lo-map"></div>' +
            (empty
                ? '<div class="lo-mapempty"><div><b>No saved DT coordinates for this report date yet.</b><br>' +
                  'Points appear here after this date\'s report is generated and saved (Save to Cloud), ' +
                  'from the same coordinate spool the GIS Map uses. You can also import a coordinate CSV below as a fallback.</div></div>'
                : '<div class="lo-mapnote" id="loMapNote">' + esc(model.mapNote || '') + '</div>') +
            '</div>' +
            '<div class="lo-mapctl">' +
            '<select class="lo-input" id="loFeederFilter" onchange="loSetFeederFilter(this.value)" title="Filter markers by feeder">' +
            '<option value="">All feeders</option>' + feederOptions + '</select>' +
            '<input class="lo-input" id="loDtSearch" placeholder="🔍 Search DT ID or name…" value="' + esc(state.dtSearch || '') +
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
            ['pending', 'Pending feeders', fs.counts.pending]
        ];
        var list = fs[set] || [];
        var shown = visibleSlice(list, 'feeders', state);
        var rowsHtml = shown.map(function (e) {
            var open = state.expandedFeeder === e.feeder;
            var status = e.status
                ? '<span class="lo-pill ' + (/^complet/i.test(e.status) ? '' : /^suspend/i.test(e.status) ? 'bad' : /^pend/i.test(e.status) ? 'warn' : 'info') + '">' + esc(e.status) + '</span>'
                : '<span class="lo-muted">—</span>';
            var main = '<tr class="lo-feederrow" onclick="loToggleFeeder(\'' + esc(e.feeder).replace(/'/g, "\\'") + '\')" title="Inspect feeder">' +
                '<td>' + feederLabel(e.feeder, model) + '</td>' +
                '<td class="lo-num">' + e.enumerators.length + '</td>' +
                '<td class="lo-num"><b>' + fmt(e.captures) + '</b></td>' +
                '<td><div class="lo-bar"><i style="width:' + e.progressPct + '%"></i></div>' +
                '<span class="lo-muted">' + e.progressPct + '% of enumerator target</span></td>' +
                '<td>' + status + '</td></tr>';
            if (!open) return main;
            var dts = (model.markers || []).filter(function (m) { return m.feeder === e.feeder; });
            var detail = '<tr><td colspan="5" style="background:var(--lo-panel2)">' +
                '<b>' + esc(e.feeder) + '</b> · ' + fmt(e.captures) + ' captures' +
                ' (DT/DSS ' + e.dss + ' · HT ' + e.ht + ' · Customers ' + e.cust +
                ' · LT ' + e.lt + ' · Issues ' + e.issues + ')' +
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
            '<div class="lo-muted" style="margin-bottom:8px">Mapping progress: <b>' + fs.progressPct + '%</b> of assigned feeders have ' +
            esc(fs.submissionsBasis) + ' in this report. Click a feeder to inspect its enumerators, captures and DTs.</div>' +
            '<div class="lo-tablewrap"><table><thead><tr><th>Feeder</th><th class="lo-num">Enumerators</th>' +
            '<th class="lo-num">Captures</th><th>Progress</th><th>Status</th></tr></thead><tbody>' +
            (rowsHtml || '<tr><td colspan="5" class="lo-muted" style="text-align:center;padding:14px">No feeders in this set for this report.</td></tr>') +
            '</tbody></table></div>' +
            showAllButton('feeders', list.length, state) +
            '<div class="lo-muted" style="margin-top:8px">Total = feeder status list + feeder lookup + feeders in this report. ' +
            'Assigned = at least one enumerator assigned. Pending = assigned with no submissions in this report.</div></div>';
    }

    function renderLeaderboard(model, state) {
        var board = leaderboard(model.rows, model.target);
        var shown = visibleSlice(board, 'leader', state);
        var medal = ['🥇', '🥈', '🥉'];
        var rowsHtml = shown.map(function (r, i) {
            return '<tr><td>' + (i < 3 && r.total > 0 ? medal[i] : (i + 1)) + '</td>' +
                '<td><b>' + esc(r.fullname) + '</b>' +
                (r.staffId ? '<span style="display:block;font-size:10px;color:var(--lo-mu)">ID ' + esc(r.staffId) + '</span>' : '') + '</td>' +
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
                esc(audit.rangeStart) + '–' + esc(audit.rangeEnd) + '.</div>' +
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
        var zero = model.rows.filter(function (r) { return r.status === 'present' && r.total === 0 && !isSpecialDuty(r); });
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

        return '<section class="lo-cols equal" id="loCompliance">' +
            '<div class="lo-card"><h3>Performance &amp; compliance — integrated</h3>' + auditHtml + '</div>' +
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
                (r.staffId ? '<span style="display:block;font-size:10px;color:var(--lo-mu)">ID ' + esc(r.staffId) + '</span>' : '') + '</td>' +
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
            ' Feeder names shortened for display; full names on hover' + (model.exportMode ? ' and in this export.' : '.') + '</div></div>';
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
        dtSearch: '', banner: null, nyscSaving: false, csvMarkers: []
    };
    var loViewOn = false;
    var loModel = null;
    var loSignature = '';
    var loNyscEnabled = false; /* OFF by default (2026-12-28) */
    var loOwnSource = '';
    var loSpoolCache = {};     /* dateKey -> {markers, note} */
    var loSpoolLoading = {};
    var loMap = null, loTileLayers = {}, loMarkerLayer = null, loMarkerByDt = {};
    var loMapView = null;      /* {lat,lng,zoom} preserved across renders */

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
        var assigned = {}, worked = {};
        collected.active.forEach(function (r) {
            if (r.feederAssigned) {
                (assigned[r.feederAssigned] = assigned[r.feederAssigned] || []).push(r.fullname);
            }
            if (r.feederWorked) {
                var w = worked[r.feederWorked] || (worked[r.feederWorked] =
                    { names: [], captures: 0, cust: 0, dss: 0, ht: 0, lt: 0, issues: 0 });
                if (w.names.indexOf(r.fullname) === -1) w.names.push(r.fullname);
                w.captures += r.total; w.cust += r.cust;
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
                    flagged: flagged,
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

        var spool = loSpoolCache[s] || null;
        var markers = spool ? spool.markers.slice() : [];
        if (loState.csvMarkers.length) markers = markers.concat(loState.csvMarkers);
        var mapNote = spool ? spool.note : (s ? 'Loading saved DT coordinates for ' + s + '…' : '');
        if (loState.csvMarkers.length) {
            mapNote += (mapNote ? ' · ' : '') + loState.csvMarkers.length + ' CSV-imported points';
        }

        return {
            dateLabel: report.formattedDate || '',
            dateRangeLabel: report.dateRange || '',
            dateKey: s, endDateKey: e,
            target: daily * days, targetDays: days,
            nyscEnabled: loNyscEnabled,
            isAdmin: loIsAdmin(), exportMode: false,
            rows: collected.active, nyscRows: collected.nysc,
            feeders: feederSets({
                statusMap: statusMap, lookupNames: lookupNames,
                assigned: assigned, worked: worked, target: daily * days
            }),
            audit: audit,
            unauth: { violations: violations },
            markers: markers, mapNote: mapNote
        };
    }

    function loModelSignature(model) {
        var k = kpiTotals(model.rows, model.target);
        return [model.dateKey, model.endDateKey, k.captures, k.staff,
            model.nyscEnabled ? 1 : 0, loIsAdmin() ? 1 : 0,
            model.feeders.counts.total, model.feeders.counts.submissions,
            (model.markers || []).length,
            model.audit ? model.audit.flagged.length : -1,
            model.unauth ? model.unauth.violations.length : -1,
            loState.theme, loState.banner ? loState.banner.text : '',
            loState.nyscSaving ? 1 : 0].join('|');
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
        var out = [];
        try {
            if (typeof dtLookup !== 'undefined' && dtLookup) {
                Object.keys(dtLookup).forEach(function (k) { out.push(dtLookup[k]); });
            }
        } catch (e) {}
        return out;
    }
    function loReportDtIds() {
        try {
            var names = (typeof reportResults !== 'undefined' && reportResults &&
                reportResults.ccDt && reportResults.ccDt.names) || null;
            return names ? Object.keys(names) : [];
        } catch (e) { return []; }
    }
    function loSetSpool(dateKey, payload, sourceLabel) {
        var agg = aggregateDtMarkers(payload, {
            nameOf: function (id) {
                try { return (typeof ccDtName === 'function') ? ccDtName(id) : ''; } catch (e) { return ''; }
            }
        });
        var markers = mergeLookupMarkers(agg.markers, loLookupEntries(), loReportDtIds());
        var lookupCount = markers.length - agg.markers.length;
        var note = markers.length + ' DT markers · ' + fmt(agg.totalPoints) +
            ' saved capture points (' + sourceLabel + ')' +
            (lookupCount ? ' · ' + lookupCount + ' from DT lookup coordinates' : '') +
            (agg.skippedNoDt ? ' · ' + fmt(agg.skippedNoDt) + ' points had no DT ID and are not plotted' : '');
        loSpoolCache[dateKey] = { markers: markers, note: note };
        loSpoolLoading[dateKey] = false;
        loSignature = '';
        if (loViewOn) loRender(true);
    }
    function loEnsureSpool() {
        if (LO_EXPORT_MODE) return;
        var dk = '';
        try { dk = (typeof reportResults !== 'undefined' && reportResults && reportResults.dateKey) || ''; } catch (e) {}
        if (!dk || loSpoolCache[dk] || loSpoolLoading[dk]) return;
        loSpoolLoading[dk] = true;
        /* 1) This session's uploaded files, through the existing
              spool builder (same payload the GIS Map reads). */
        try {
            var hasUploads = typeof uploadedData !== 'undefined' && uploadedData &&
                Object.keys(uploadedData).some(function (t) { return uploadedData[t]; });
            if (hasUploads && typeof eihSpoolPoints === 'function') {
                var payload = eihSpoolPoints();
                if (payload) { loSetSpool(dk, payload, 'this session\'s uploaded files'); return; }
            }
        } catch (e) {}
        /* 2) Device spool, then 3) cloud spool. */
        loIdbGet(dk).then(function (local) {
            if (local) { loSetSpool(dk, local, 'saved on this device'); return; }
            var cloud = function () {
                loSpoolCache[dk] = {
                    markers: mergeLookupMarkers([], loLookupEntries(), loReportDtIds()),
                    note: ''
                };
                if (loSpoolCache[dk].markers.length) {
                    loSpoolCache[dk].note = loSpoolCache[dk].markers.length +
                        ' DT markers from DT lookup coordinates (no saved capture points for this date yet)';
                }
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
                { maxZoom: 19, attribution: 'Tiles © Esri' });
        }
        if (kind === 'street') {
            return L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
                { maxZoom: 19, attribution: '© OpenStreetMap' });
        }
        return L.layerGroup([
            L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                { maxZoom: 19, attribution: 'Tiles © Esri' }),
            L.tileLayer('https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png',
                { subdomains: 'abcd', maxZoom: 19, attribution: 'Labels © CARTO' })
        ]);
    }
    function loMarkerPopup(m) {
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
    function loDrawMarkers(fit) {
        if (!loMap || typeof L === 'undefined' || !loModel) return;
        if (loMarkerLayer) { loMap.removeLayer(loMarkerLayer); }
        loMarkerLayer = L.layerGroup();
        loMarkerByDt = {};
        var all = filterMarkers(loModel.markers || [], loState.feederFilter, loState.dtSearch);
        var shown = all.slice(0, MAP_RENDER_CAP);
        var bounds = [];
        shown.forEach(function (m) {
            var marker = L.circleMarker([m.lat, m.lng], {
                radius: Math.min(13, 5 + Math.sqrt((m.counts && m.counts.total) || 0)),
                color: '#ffffff', weight: 1.2,
                fillColor: loFeederColour(m.feeder), fillOpacity: 0.92
            }).bindPopup(loMarkerPopup(m));
            marker.addTo(loMarkerLayer);
            if (m.dtId) loMarkerByDt[String(m.dtId).toLowerCase()] = marker;
            bounds.push([m.lat, m.lng]);
        });
        loMarkerLayer.addTo(loMap);
        var note = loEl('loMapNote');
        if (note) {
            var base = loModel.mapNote || '';
            var filterNote = (loState.feederFilter || loState.dtSearch)
                ? 'Showing ' + shown.length + ' of ' + all.length + ' DTs matching the filter'
                : shown.length + ' DTs on map';
            if (all.length > MAP_RENDER_CAP) {
                filterNote += ' (first ' + fmt(MAP_RENDER_CAP) + ' drawn — filter by feeder to see the rest)';
            }
            note.textContent = filterNote + (base ? ' · ' + base : '');
        }
        if (fit && bounds.length) {
            try { loMap.fitBounds(bounds, { padding: [26, 26], maxZoom: 16 }); } catch (e) {}
        }
        return bounds;
    }
    function loInitMap() {
        var el = loEl('loMap');
        if (!el) return;
        if (typeof L === 'undefined') {
            el.innerHTML = '<div class="lo-mapempty"><div><b>Map library could not load.</b><br>' +
                'The satellite map needs internet access for the Leaflet library and map tiles. ' +
                'All figures, registers and feeder monitoring above and below still work.</div></div>';
            return;
        }
        if (loMap) { try { loMap.remove(); } catch (e) {} loMap = null; }
        loMap = L.map(el, { renderer: L.canvas(), zoomControl: true });
        loTileLayers = {
            sat: loTileLayer('sat'), hyb: loTileLayer('hyb'), street: loTileLayer('street')
        };
        loTileLayers[loState.mapLayer || 'hyb'].addTo(loMap);
        var bounds = loDrawMarkers(false);
        if (loMapView) loMap.setView([loMapView.lat, loMapView.lng], loMapView.zoom);
        else if (bounds && bounds.length) {
            try { loMap.fitBounds(bounds, { padding: [26, 26], maxZoom: 16 }); } catch (e) { loMap.setView([9.08, 7.48], 11); }
        } else loMap.setView([9.08, 7.48], 11);
        setTimeout(function () { try { loMap.invalidateSize(); } catch (e) {} }, 60);
    }
    function loSetMapLayer(kind) {
        loState.mapLayer = kind;
        if (loMap && loTileLayers[kind]) {
            Object.keys(loTileLayers).forEach(function (k) {
                try { loMap.removeLayer(loTileLayers[k]); } catch (e) {}
            });
            loTileLayers[kind].addTo(loMap);
            if (loMarkerLayer) loMarkerLayer.bringToFront && loMarkerLayer.bringToFront();
        }
        var tools = document.querySelectorAll('#liveOpsRoot .lo-maptools button');
        var order = ['sat', 'hyb', 'street'];
        tools.forEach(function (b, i) { b.classList.toggle('on', order[i] === kind); });
    }
    function loSetFeederFilter(v) { loState.feederFilter = v || ''; loDrawMarkers(true); }
    function loSetDtSearch(v) { loState.dtSearch = v || ''; loDrawMarkers(false); }
    function loFocusDt(dtId) {
        loState.feederFilter = ''; loState.dtSearch = '';
        loSignature = '';
        loRender(true);
        var marker = loMarkerByDt[String(dtId).toLowerCase()];
        if (marker && loMap) {
            loMap.setView(marker.getLatLng(), Math.max(loMap.getZoom(), 16));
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
        try {
            var h = loEl('dashboardDateHeader');
            if (h && typeof ccTitle === 'function') h.innerHTML = ccTitle();
        } catch (e) {}
        loPillStates();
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
                'window.loFocusDt=function(){};window.loLoadCoords=function(){};' +
                'window.loJump=function(id){var e=document.getElementById(id);if(e)e.scrollIntoView({behavior:"smooth"})};' +
                'document.addEventListener("DOMContentLoaded",function(){' +
                'var el=document.getElementById("loMap");if(!el||typeof L==="undefined")return;' +
                'var map=L.map(el,{renderer:L.canvas()}).setView([9.08,7.48],11);' +
                'L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",{maxZoom:19,attribution:"Tiles © Esri"}).addTo(map);' +
                'L.tileLayer("https://{s}.basemaps.cartocdn.com/light_only_labels/{z}/{x}/{y}{r}.png",{subdomains:"abcd",maxZoom:19,attribution:"Labels © CARTO"}).addTo(map);' +
                'var b=[];(window.LO_EXPORT.markers||[]).forEach(function(m){L.circleMarker([m.lat,m.lng],{radius:6,color:"#fff",weight:1,fillColor:"#0ea5a0",fillOpacity:.92}).bindPopup("<b>"+(m.name||m.dtId||"DT")+"</b>"+(m.feeder?"<br>"+m.feeder:"")).addTo(map);b.push([m.lat,m.lng]);});' +
                'if(b.length)map.fitBounds(b,{padding:[26,26],maxZoom:16});});';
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
            global.eihNyscEnabled = loNyscEnabled;
            loState.theme = global.LO_EXPORT.theme === 'light' ? 'light' : 'dark';
            loViewOn = true;
            loSyncHeroTheme();
            var cap0 = loEl('dashboardCapture');
            if (cap0) { cap0.classList.remove('cc-on'); cap0.classList.remove('ci-on'); cap0.classList.add('lo-on'); }
            loRender(true);
            loHeaderTitle();
            /* Entering the Command Centre from the export switcher
               must hide Live Ops (cc-on CSS already does), and
               returning re-renders the map at the right size. */
            try {
                if (typeof ccApplyMode === 'function' && !ccApplyMode._loWrapped) {
                    var origCc = ccApplyMode;
                    var wrappedCc = function (on) {
                        var r = origCc.apply(this, arguments);
                        loViewOn = !on;
                        var cap = loEl('dashboardCapture');
                        if (cap) cap.classList.toggle('lo-on', !on);
                        if (!on) { loSignature = ''; loRender(true); loHeaderTitle(); }
                        return r;
                    };
                    wrappedCc._loWrapped = true;
                    global.ccApplyMode = wrappedCc;
                }
            } catch (e) {}
            return;
        }

        /* Live page */
        loState.theme = loStore('eih.loTheme') === 'light' ? 'light' : 'dark';
        loSyncHeroTheme();
        loAdoptNysc(loStore('eih.nyscEnabled') === '1');
        loRefreshNyscSetting();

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
                        if (loViewOn) { loRender(false); loHeaderTitle(); }
                        loPillStates();
                    } catch (e) { try { console.error(e); } catch (err) {} }
                    return r;
                };
                wrappedUd._loWrapped = true;
                global.updateDashboard = wrappedUd;
            }
        } catch (e) {}
        try {
            if (typeof firebase !== 'undefined' && firebase.auth) {
                firebase.auth().onAuthStateChanged(function () {
                    loRefreshNyscSetting();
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
    Object.defineProperty(global, 'eihNyscEnabledState', {
        get: function () { return loNyscEnabled; }, configurable: true
    });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loInit);
    else loInit();
})(typeof window !== 'undefined' ? window : globalThis);
