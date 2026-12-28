/* ============================================================
   Clock-In — in-house attendance with 3-way verification
   (legacy dashboard, v18)
   ------------------------------------------------------------
   WHY THIS EXISTS
   Some BSS / Adhoc enumerators work for others in the field:
   a field submission counts as proof of presence on the
   dashboard, and the paper clock-in is written up for people
   who are not at work. From the day this ships, staff clock in
   in-house (Staff ID card number or phone number) and the
   dashboard verifies performance three ways:
     (1) field submission,
     (2) physical in-house clock-in attendance  <-- this file,
     (3) paper attendance.
   Way 2 supersedes the others. Anyone who goes straight to the
   field must first be confirmed by video call by their
   supervisor before any performance is officially accepted.

   WHAT COUNTS AS PROOF — AND WHAT DOES NOT
   Same phone model + same DT ID alone does NOT prove one person
   worked for another (many phones in the field share a model).
   It only guides an investigation when there is a report, or
   when a foreign username appears where the known workers are
   different people. The ghost-work review below flags evidence
   and NEVER states guilt as fact.

   STORAGE (same model as remarksData / notConnApprovals)
   - In memory (public/legacy/index.html): plain object
     `clockIns`, key "<username>::<YYYY-MM-DD>" -> record.
     `clockInReviews`, key "<flag id>" -> review.
     `clockInStartDate` — first day the system applies; dates
     before it render exactly as before, and until it is set the
     integration is off (safe default: nothing changes).
   - In a saved dashboard record (dashboards/{dateKey}):
     `clockIns` is an ARRAY of records, `clockInReviews` an
     ARRAY of reviews (array, not object, so any username
     characters are safe as Firebase keys). Serialized with
     recordsToArray() / reviewsToArray(), restored with
     recordsFromArray() / reviewsFromArray().
   - On the office machine, records are ALSO mirrored to
     localStorage (eih.clockIns.<date>) the moment they are made,
     so a reload never loses a clock-in; they are uploaded to the
     cloud when a signed-in admin or supervisor is around and
     clockInPersistDay() runs.
   - The start date lives at RTDB clockInSettings/startDate
     (its own node, readable by everyone, writable by the admin
     only) with a localStorage cache (eih.clockInStartDate).

   RECORD SHAPE (short keys, like {u,d,n} approvals)
     { u: username (lowercase), d: 'YYYY-MM-DD',
       sid: staff ID used ('' if phone), ph: phone used ('' if ID),
       t: 'HH:MM' clock-in time (local), ts: epoch ms,
       loc: 'Office' | 'Field',
       m: 'id' | 'phone' | 'video' | 'admin',
       st: 'pending' | 'verified',
       vb: verified by (name/email, '' while pending),
       va: verified-at epoch ms (0 while pending),
       paper: true when paper attendance was also noted,
       ua: updatedAt epoch ms }

   PURE vs PAGE
   Everything under "Pure helpers" is DOM- and Firebase-free and
   is unit-tested from src/test/clock-in.test.ts (loaded the same
   way as not-connected.js). The "Browser glue" section at the
   bottom wires the Clock-In view, the Status/Remark hooks and
   the Command Center patch into the live page; it only runs
   when `document` exists.
   ============================================================ */
(function (global) {
    'use strict';

    /* ---------- Constants ---------- */
    var NO_CLOCKIN_TEXT = 'No clockin detected';
    var PENDING_TEXT = 'pending supervisor approval';
    var GHOST_CAVEAT = 'Same phone model + same DT ID alone does NOT prove one person worked for another — many phones in the field share a model. ' +
        'It is a guide for investigation when there is a report, or when a foreign username appears where the known workers are different people.';
    /* "Close together" for the same-model + same-DT flag: within this
       distance and this time gap. Deliberately tight so a shared DT
       across a whole feeder does not flag by itself. */
    var CLOSE_DISTANCE_M = 150;
    var CLOSE_TIME_MIN = 120;
    /* "Just a few captures" — the ghost pattern is low performance
       with just enough captures to show they were there. */
    var LOW_CAPTURE_COUNT = 5;
    /* Plain message when a clock-in write is refused by the
       Realtime Database rules (firebase/database.rules.json):
       only Immanuel's UID and UIDs listed under `supervisors`
       may write clockIns / clockInReviews. A supervisor who has
       not been granted access yet must hear that plainly instead
       of failing silently. */
    function writeDeniedText(role) {
        if (role === 'supervisor') return 'Supervisor access not set up yet — ask the admin to grant it in the Clock-In view.';
        return 'Could not save to the shared clock-in register — ask the admin to check supervisor access in the Clock-In view.';
    }

    /* ---------- Small normalizers ---------- */
    function normUsername(u) {
        return String(u == null ? '' : u).trim().toLowerCase();
    }
    /** Staff ID card numbers compare case-insensitively, ignoring
        spaces and dashes (cards are typed by hand at the office). */
    function normStaffId(v) {
        return String(v == null ? '' : v).trim().toUpperCase().replace(/[\s\-]+/g, '');
    }
    /** Phone numbers compare as digits only. A leading 0 becomes
        the Nigerian country code 234; a leading + is dropped — so
        0803…, +234803… and 234803… all match the same person. */
    function normPhone(v) {
        var d = String(v == null ? '' : v).replace(/\D/g, '');
        if (d.indexOf('0') === 0) d = '234' + d.slice(1);
        return d;
    }

    function todayKey(now) {
        var d = now ? new Date(now) : new Date();
        var m = String(d.getMonth() + 1).padStart(2, '0');
        var dy = String(d.getDate()).padStart(2, '0');
        return d.getFullYear() + '-' + m + '-' + dy;
    }
    function hhmm(when) {
        var d = when ? new Date(when) : new Date();
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }

    /* ---------- Records: keys + (de)serialization ---------- */
    /** In-memory key: "<username>::<YYYY-MM-DD>" (username lowercased). */
    function recordKey(username, dateKey) {
        return normUsername(username) + '::' + dateKey;
    }
    function cleanRecord(r) {
        if (!r || typeof r !== 'object') return null;
        var u = normUsername(r.u || r.username);
        var d = String(r.d || r.dateKey || '');
        if (!u || !d) return null;
        return {
            u: u, d: d,
            sid: String(r.sid || r.staffId || ''),
            ph: String(r.ph || r.phone || ''),
            t: String(r.t || r.time || ''),
            ts: Number(r.ts || r.at || 0) || 0,
            loc: (r.loc === 'Field' || r.location === 'Field') ? 'Field' : 'Office',
            m: (r.m || r.method || 'id'),
            st: (r.st === 'verified' || r.status === 'verified') ? 'verified' : 'pending',
            vb: String(r.vb || r.verifiedBy || ''),
            va: Number(r.va || r.verifiedAt || 0) || 0,
            paper: !!(r.paper || r.paperNoted),
            ua: Number(r.ua || r.updatedAt || r.ts || 0) || 0
        };
    }
    /** In-memory map -> Firebase-safe array of records (sorted, so
        two saves of the same data produce the same array). */
    function recordsToArray(map) {
        var out = [];
        Object.keys(map || {}).sort().forEach(function (k) {
            var r = cleanRecord(map[k]);
            if (r) out.push(r);
        });
        return out;
    }
    /** Firebase records (array, or Firebase's numeric-key object
        form) -> in-memory map. A record already in the map is kept
        only when it is newer (updatedAt wins). */
    function recordsFromArray(records, into) {
        var map = into || {};
        if (!records) return map;
        var list = Array.isArray(records) ? records : Object.keys(records).sort().map(function (k) { return records[k]; });
        list.forEach(function (rec) {
            var r = cleanRecord(rec);
            if (!r) return;
            var k = recordKey(r.u, r.d);
            if (!map[k] || (r.ua || 0) >= (map[k].ua || 0)) map[k] = r;
        });
        return map;
    }

    /* ---------- Ghost-review marks: keys + (de)serialization ---------- */
    function reviewsToArray(map) {
        var out = [];
        Object.keys(map || {}).sort().forEach(function (k) {
            var v = map[k];
            if (!v || typeof v !== 'object') return;
            var s = v.s === 'confirmed' ? 'confirmed' : (v.s === 'reviewed' ? 'reviewed' : '');
            if (!s || !v.id) return;
            out.push({ id: String(v.id), d: String(v.d || ''), s: s, by: String(v.by || ''), at: Number(v.at || 0) || 0 });
        });
        return out;
    }
    function reviewsFromArray(records, into) {
        var map = into || {};
        if (!records) return map;
        var list = Array.isArray(records) ? records : Object.keys(records).sort().map(function (k) { return records[k]; });
        list.forEach(function (rec) {
            if (!rec || typeof rec !== 'object' || !rec.id) return;
            var s = rec.s === 'confirmed' ? 'confirmed' : (rec.s === 'reviewed' ? 'reviewed' : '');
            if (!s) return;
            var key = String(rec.id);
            if (!map[key] || (Number(rec.at) || 0) >= (Number(map[key].at) || 0)) {
                map[key] = { id: key, d: String(rec.d || ''), s: s, by: String(rec.by || ''), at: Number(rec.at) || 0 };
            }
        });
        return map;
    }

    /* ---------- Identifying a person by Staff ID or phone ---------- */
    /** staffIds / phones are the legacy page's maps: username
        (lowercase) -> staff ID / WhatsApp number. Returns
        { username, via: 'id' | 'phone' } or null when the input
        matches nobody — the caller must say so plainly and create
        no record. */
    function identifyPerson(input, staffIds, phones) {
        var raw = String(input == null ? '' : input).trim();
        if (!raw) return null;
        var sid = normStaffId(raw);
        var ids = staffIds || {};
        var found = null;
        Object.keys(ids).forEach(function (u) {
            if (found) return;
            if (ids[u] != null && normStaffId(ids[u]) === sid && sid) found = { username: normUsername(u), via: 'id' };
        });
        if (found) return found;
        var ph = normPhone(raw);
        var phs = phones || {};
        if (ph) {
            Object.keys(phs).forEach(function (u) {
                if (found) return;
                if (phs[u] != null && normPhone(phs[u]) === ph) found = { username: normUsername(u), via: 'phone' };
            });
        }
        return found;
    }

    /* ---------- Record operations (pure: they take the map) ---------- */
    /** Clock a person in. Returns { record, already } — `already`
        is true when they clocked in already today: the existing
        record is returned and nothing is duplicated. A fresh
        record starts as 'pending': a supervisor verifies it. */
    function clockIn(map, username, opts) {
        var o = opts || {};
        var u = normUsername(username);
        var d = String(o.dateKey || todayKey(o.now));
        var m = map || {};
        var k = recordKey(u, d);
        if (m[k]) return { record: m[k], already: true };
        var now = o.now ? new Date(o.now).getTime() : Date.now();
        var rec = {
            u: u, d: d,
            sid: o.via === 'id' ? String(o.input || '') : (String(o.staffId || '')),
            ph: o.via === 'phone' ? String(o.input || '') : (String(o.phone || '')),
            t: hhmm(now), ts: now,
            loc: o.location === 'Field' ? 'Field' : 'Office',
            m: o.method || (o.via === 'phone' ? 'phone' : 'id'),
            st: o.verified ? 'verified' : 'pending',
            vb: o.verified ? String(o.verifiedBy || '') : '',
            va: o.verified ? now : 0,
            paper: !!o.paper,
            ua: now
        };
        m[k] = rec;
        return { record: rec, already: false };
    }
    /** Verify a pending clock-in. Returns the record, or null when
        there is no record (or nothing pending) to verify. */
    function verifyRecord(map, username, dateKey, by, now) {
        var m = map || {};
        var r = m[recordKey(username, dateKey)];
        if (!r || r.st === 'verified') return null;
        var t = now ? new Date(now).getTime() : Date.now();
        r.st = 'verified'; r.vb = String(by || ''); r.va = t; r.ua = t;
        return r;
    }
    /** Admin verify from the dashboard table: verify the pending
        record, or — when the person never clocked in — create a
        record and verify it on the spot, marked method 'admin' so
        it is auditable as the admin's own judgement, not a
        physical clock-in. Returns the record. */
    function adminConfirm(map, username, dateKey, by, now) {
        var m = map || {};
        var k = recordKey(username, dateKey);
        var t = now ? new Date(now).getTime() : Date.now();
        var r = m[k];
        if (!r) {
            r = {
                u: normUsername(username), d: String(dateKey),
                sid: '', ph: '', t: hhmm(t), ts: t,
                loc: 'Office', m: 'admin', st: 'verified',
                vb: String(by || ''), va: t, paper: false, ua: t
            };
            m[k] = r;
            return r;
        }
        if (r.st !== 'verified') { r.st = 'verified'; r.vb = String(by || ''); r.va = t; r.ua = t; }
        return r;
    }
    /** Paper attendance (way 3) is a note on the record. It NEVER
        changes the clock-in status — way 2 still rules. */
    function setPaperFlag(map, username, dateKey, noted, now) {
        var m = map || {};
        var r = m[recordKey(username, dateKey)];
        if (!r) return null;
        r.paper = !!noted;
        r.ua = now ? new Date(now).getTime() : Date.now();
        return r;
    }
    /** Remove a record (supervisor correcting a mistake, so the
        person can clock in again). Returns true when one existed. */
    function deleteRecord(map, username, dateKey) {
        var m = map || {};
        var k = recordKey(username, dateKey);
        if (!m[k]) return false;
        delete m[k];
        return true;
    }

    /* ---------- Clock-in state for one person ---------- */
    /** 'off'      — the integration does not apply here (no start
                    date set yet, or this date is before it).
        'none'     — no clock-in record at all for this person/date.
        'pending'  — clocked in, not yet verified.
        'verified' — clocked in and verified (office, or field by
                    video call). */
    function rowStateForDate(map, username, dateKey, startDate) {
        if (!startDate || !dateKey) return 'off';
        if (String(dateKey) < String(startDate)) return 'off';
        var r = (map || {})[recordKey(username, dateKey)];
        if (!r) return 'none';
        return r.st === 'verified' ? 'verified' : 'pending';
    }
    /** Range view: a person is 'verified' when they have at least
        one verified clock-in in the range and nothing pending;
        'pending' when anything in the range still awaits approval;
        'none' when they clocked in nowhere in the range. Per-day
        views are the enforcement point — a range is a summary. */
    function rowStateForRange(map, username, dateKeys, startDate) {
        if (!startDate || !dateKeys || !dateKeys.length) return 'off';
        var seen = false, anyPending = false, anyVerified = false;
        dateKeys.forEach(function (dk) {
            var s = rowStateForDate(map, username, dk, startDate);
            if (s === 'off') return;
            seen = true;
            if (s === 'pending') anyPending = true;
            if (s === 'verified') anyVerified = true;
        });
        if (!seen) return 'off';
        if (anyPending) return 'pending';
        if (anyVerified) return 'verified';
        return 'none';
    }
    /** Date keys covered by a dashboard: [dateKey] for a single
        day, every day in the range for a range view. A saved range
        dashboard encodes the range in its key ("2026-12-09_to_
        2026-12-10"); a freshly GENERATED range report carries the
        end in endDateKey instead (dateKey is the start). Both
        shapes enumerate the whole range — v18.8 fixed the
        generated shape, which used to check only the start date. */
    function dateKeysForDashboard(dash) {
        var d = dash || {};
        var start = d.dateKey || '';
        if (!start) return [];
        if (!d.isDateRange) return [start];
        var endKey = start;
        if (start.indexOf('_to_') !== -1) {
            var parts = start.split('_to_');
            start = parts[0];
            endKey = parts[1] || parts[0];
        } else if (d.endDateKey) {
            endKey = d.endDateKey;
        }
        var out = [], cur = new Date(start + 'T00:00:00');
        var end = new Date(endKey + 'T00:00:00');
        if (isNaN(cur.getTime()) || isNaN(end.getTime())) return [d.dateKey];
        while (cur <= end) {
            out.push(todayKey(cur));
            cur.setDate(cur.getDate() + 1);
            if (out.length > 366) break;
        }
        return out.length ? out : [d.dateKey];
    }
    /** State for a dashboard row (single date or range). */
    function rowStateForDashboard(map, username, dash, startDate) {
        var d = dash || {};
        if (d.isDateRange) return rowStateForRange(map, username, dateKeysForDashboard(d), startDate);
        return rowStateForDate(map, username, d.dateKey || '', startDate);
    }
    /** Roster for the Clock-In view's selected dates, built from
        EACH date's OWN saved dashboard (dashboards/{date} in RTDB)
        — never the main dashboard's last-loaded report. `dashByDate`
        maps a date key to its saved dashboard object (or null when
        none was saved for that date). Every person is tagged with
        the date their row comes from, so a person on Dec 9's roster
        only never appears on Dec 10; dates with no saved dashboard
        contribute nobody. v18.7: the register used to read
        `reportResults` (whatever the main dashboard last loaded),
        so opening Clock-In on Dec 10 showed Dec 9's absent list
        and ghost flags. */
    function dashboardPeopleForDates(dashByDate, dateKeys) {
        var out = [];
        (dateKeys || []).forEach(function (dk) {
            var dash = (dashByDate || {})[dk];
            if (!dash) return;
            ['aedc', 'bss', 'nysc'].forEach(function (g) {
                ((dash[g] || {}).results || []).forEach(function (r) {
                    out.push({ username: r.username, fullname: r.fullname, total: r.total || 0, status: r.status || 'present', usualFeeder: r.savedFeeder || '', group: g, dateKey: dk });
                });
            });
        });
        return out;
    }
    /** Squashed identity key: lowercased, punctuation and spaces
        stripped ("Friday Ocheikwu" and "friday.ocheikwu" both
        become "fridayocheikwu"). This is the SAME identification
        the Field Manager already uses for supervisors
        (src/lib/field/data.ts: supervisorKeys squashes each
        enumerator's `supervisor` field the same way), so a
        supervisor is recognised whether the name arrives as a
        mapping username, a full name, or an email local-part. */
    function squashKey(s) {
        return String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    }
    /** Supervisor identity keys from the two existing sources:
        (a) people with role supervisor in Firestore users/{uid}
            ({uid, email, name/full_name} — the list the admin
            grants clock-in access from), matched by squashed
            email local-part and squashed full name;
        (b) supervisor NAMES recorded on Field Manager enumerator
            records (each enumerator's `supervisor` field).
        Pure — the caller loads the two lists; this only builds
        the lookup. An empty list degrades to "nobody is a
        supervisor", never to an error. */
    function supervisorKeysFromSources(supervisorList, enumeratorSupervisorNames) {
        var keys = {};
        (supervisorList || []).forEach(function (p) {
            var email = String((p && p.email) || '');
            var local = email.split('@')[0];
            if (local) keys[squashKey(local)] = true;
            if (p && p.name) keys[squashKey(p.name)] = true;
            if (p && p.full_name) keys[squashKey(p.full_name)] = true;
        });
        (enumeratorSupervisorNames || []).forEach(function (n) { if (n) keys[squashKey(n)] = true; });
        return keys;
    }
    /** True when a mapping person is one of the supervisors
        (matched by squashed username or squashed full name). */
    function isSupervisorPerson(username, fullname, supervisorKeys) {
        if (!supervisorKeys) return false;
        return !!supervisorKeys[squashKey(username)] || !!supervisorKeys[squashKey(fullname)];
    }
    /** The Clock-In roster (v18.8): ALL staff on the enumeration
        mapping — usernameMappings {aedc, bss, nysc}, each a Map
        of username -> full name — EXCEPT the supervisors.
        Pure: `mapping` is the three group Maps, `supervisorKeys`
        the lookup from supervisorKeysFromSources. A person with
        zero submissions is still on the roster (the admin marks
        those absent himself on the dashboard); the roster never
        depends on any dashboard, saved or generated. */
    function mappingRoster(mapping, supervisorKeys) {
        var out = [];
        ['aedc', 'bss', 'nysc'].forEach(function (g) {
            var m = (mapping || {})[g];
            if (m && m.forEach) m.forEach(function (fullname, username) {
                if (isSupervisorPerson(username, fullname, supervisorKeys)) return;
                out.push({ username: username, fullname: fullname, group: g });
            });
        });
        return out;
    }

    /* ---------- Access ---------- */
    /** In-view verification, ghost review, exports and the start
        date: Immanuel (the legacy page's signed-in admin) and his
        supervisors (Field Manager role 'supervisor'). When the
        role cannot be determined, only the signed-in admin counts
        (admin-only fallback). */
    function canVerify(isAdminMode, role) {
        return !!isAdminMode || role === 'supervisor';
    }
    /** Verify from the dashboard table itself is admin-only: a
        supervisor whose role is known may verify in the Clock-In
        view, not from a table row. Unknown role falls back to the
        legacy page's admin flag. */
    function canTableVerify(isAdminMode, role) {
        if (!isAdminMode) return false;
        return role !== 'supervisor';
    }

    /* ---------- Distance + time (ghost analysis) ---------- */
    function haversineM(lat1, lng1, lat2, lng2) {
        var R = 6371000;
        var toRad = function (x) { return x * Math.PI / 180; };
        var dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
        var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
        return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
    }
    /** Epoch ms for a customer_enumeration `time` cell. Handles
        Date objects, epoch numbers, ISO strings, and the file's
        usual "DD/MM/YYYY HH:mm" (day-first, the page's default).
        Returns null when it cannot be read. */
    function parseRowTimeMs(value) {
        if (value == null || value === '') return null;
        if (value instanceof Date) { var t = value.getTime(); return isNaN(t) ? null : t; }
        if (typeof value === 'number') return value > 0 ? value : null;
        var s = String(value).trim();
        if (!s) return null;
        var iso = Date.parse(s);
        if (/^\d{4}-\d{2}-\d{2}/.test(s) && !isNaN(iso)) return iso;
        var m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
        if (m) {
            var a = parseInt(m[1], 10), b = parseInt(m[2], 10);
            var day = a, month = b;
            if (a <= 12 && b > 12) { day = b; month = a; } /* unambiguous MDY */
            var d = new Date(parseInt(m[3], 10), month - 1, day,
                parseInt(m[4] || '0', 10), parseInt(m[5] || '0', 10), parseInt(m[6] || '0', 10));
            return isNaN(d.getTime()) ? null : d.getTime();
        }
        if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(s)) {
            var p = s.split(':');
            var now = new Date();
            return new Date(now.getFullYear(), now.getMonth(), now.getDate(),
                parseInt(p[0], 10), parseInt(p[1], 10), parseInt(p[2] || '0', 10)).getTime();
        }
        return isNaN(iso) ? null : iso;
    }
    function dateKeyOfMs(ms) {
        if (ms == null) return '';
        var d = new Date(ms);
        return isNaN(d.getTime()) ? '' : todayKey(d);
    }
    /** Find the customer_enumeration columns (header names vary
        between exports). Returns null when the username/time
        columns are missing — the analysis cannot run. */
    function findCustCols(keys) {
        var ks = (keys || []).map(function (k) { return String(k); });
        var pick = function (tests) {
            for (var i = 0; i < tests.length; i++) {
                for (var j = 0; j < ks.length; j++) {
                    if (tests[i].test(ks[j].trim())) return ks[j];
                }
            }
            return null;
        };
        var user = pick([/^username$/i, /^user$/i, /enumerator/i]);
        var time = pick([/^time$/i, /creation.?date/i, /created.?date/i, /^date$/i, /date/i, /time/i]);
        if (!user || !time) return null;
        return {
            user: user, time: time,
            model: pick([/^model$/i, /phone.?model/i, /device/i]),
            feeder: pick([/^feeder$/i, /feeder.?name/i]),
            lat: pick([/^lat(itude)?$/i, /latitude/i, /^y$/i, /lat/i]),
            lng: pick([/^(lng|lon|long|longitude)$/i, /longitude/i, /^x$/i, /lon/i]),
            dt: pick([/^dt.?id$/i, /^dtid$/i, /^dt$/i])
        };
    }

    /* ---------- Ghost-work analysis ("Possible ghost work") ----------
       Flags EVIDENCE, never guilt. Every flag carries the caveat
       (GHOST_CAVEAT) in the UI. Inputs are explicit so the function
       stays pure and testable:
         custRows: raw customer_enumeration rows (or null/[] when
           the file was not uploaded in this session — flags (a),
           (c) and (d) then cannot run and say so).
         people: [{ username, fullname, total, status,
                   usualFeeder }] — the dashboard rows for the date.
         clockInState: fn(username, dateKey) -> state string.
         dateKeys: [YYYY-MM-DD...] covered by the review.
       Flag kinds:
         (a) same phone model + same DT ID under DIFFERENT
             usernames, coordinates close and times close.
         (b) captures by a username with NO clock-in that day
             (low capture counts are the classic pattern).
         (c) a username capturing on a feeder that is not their
             usual feeder, with NO captures on their usual feeder
             at all in the period (they worked entirely elsewhere).
         (d) a foreign username appearing on a feeder whose known
             workers are different people, with only a few captures
             there (just enough to show they were there). */
    function ghostFlagId(flag) {
        var parts = ['ghost', flag.kind, flag.dateLabel || ''];
        if (flag.kind === 'a') parts.push(flag.dtId || '', flag.model || '', (flag.users || []).map(function (u) { return u.username; }).sort().join('+'));
        if (flag.kind === 'b') parts.push((flag.users[0] || {}).username || '');
        if (flag.kind === 'c') parts.push((flag.users[0] || {}).username || '', flag.feeder || '');
        if (flag.kind === 'd') parts.push(flag.feeder || '', (flag.users[0] || {}).username || '');
        return parts.join('|');
    }
    function analyzeGhostWork(opts) {
        var o = opts || {};
        var dateKeys = o.dateKeys || [];
        var dateSet = {};
        dateKeys.forEach(function (dk) { dateSet[dk] = true; });
        var rangeLabel = dateKeys.length > 1 ? (dateKeys[0] + ' → ' + dateKeys[dateKeys.length - 1]) : (dateKeys[0] || '');
        var people = o.people || [];
        var byUser = {};
        people.forEach(function (p) { byUser[normUsername(p.username)] = p; });
        var stateOf = function (username, dk) {
            try { return (typeof o.clockInState === 'function') ? o.clockInState(username, dk) : 'off'; }
            catch (e) { return 'off'; }
        };
        var stateLabel = function (username) {
            if (dateKeys.length === 1) return stateOf(username, dateKeys[0]);
            var anyVerified = false, anyPending = false, anyNone = false, anyInScope = false;
            dateKeys.forEach(function (dk) {
                var s = stateOf(username, dk);
                if (s === 'off') return;
                anyInScope = true;
                if (s === 'verified') anyVerified = true;
                else if (s === 'pending') anyPending = true;
                else if (s === 'none') anyNone = true;
            });
            if (!anyInScope) return 'off';
            if (anyPending) return 'pending';
            if (anyVerified) return 'verified';
            if (anyNone) return 'none';
            return 'off';
        };
        var personEntry = function (username) {
            var p = byUser[normUsername(username)];
            return {
                username: normUsername(username),
                fullname: p ? (p.fullname || p.username) : normUsername(username),
                clockIn: stateLabel(username),
                captures: p ? (p.total || 0) : 0
            };
        };
        var flags = [];
        var custRows = o.custRows || [];
        var hasCustRows = Array.isArray(custRows) && custRows.length > 0;
        var cols = hasCustRows ? findCustCols(Object.keys(custRows[0] || {})) : null;

        /* --- (b) captures with no clock-in: needs only the rows --- */
        people.forEach(function (p) {
            var total = Number(p.total) || 0;
            if (total <= 0) return;
            /* v18.7: a roster person tagged with a dateKey only
               counts on the dates being viewed — a Dec 9 roster
               person with captures and no clock-in on Dec 9 must
               never be flagged as a Dec 10 no-clock-in. Untagged
               people keep the old single-date / range logic. */
            if (p.dateKey && !dateSet[p.dateKey]) return;
            var st, when;
            if (p.dateKey) {
                st = stateOf(p.username, p.dateKey);
                when = ' on ' + p.dateKey;
            } else if (dateKeys.length === 1) {
                st = stateOf(p.username, dateKeys[0]);
                when = ' on ' + rangeLabel;
            } else {
                var any = false, anyInScope = false;
                dateKeys.forEach(function (dk) {
                    var s = stateOf(p.username, dk);
                    if (s === 'off') return;
                    anyInScope = true;
                    if (s === 'pending' || s === 'verified') any = true;
                });
                st = !anyInScope ? 'off' : (any ? 'has' : 'none');
                when = ' anywhere in ' + rangeLabel;
            }
            if (st !== 'none') return;
            var entry = personEntry(p.username);
            entry.captures = total; /* the entry's own date total, not a same-name row from another date */
            flags.push({
                kind: 'b', dateLabel: p.dateKey || rangeLabel,
                users: [entry],
                feeder: p.usualFeeder || '',
                captures: total,
                lowCaptures: total <= LOW_CAPTURE_COUNT,
                detail: (p.fullname || p.username) + ' captured ' + total + ' time' + (total === 1 ? '' : 's') +
                    ' with no clock-in' + when +
                    (total <= LOW_CAPTURE_COUNT ? ' — just a few captures, the pattern to look at first.' : '.')
            });
        });

        if (hasCustRows && cols) {
            /* Normalize the usable rows once. */
            var rows = [];
            custRows.forEach(function (row) {
                if (!row || typeof row !== 'object') return;
                var u = normUsername(row[cols.user]);
                if (!u) return;
                var ms = parseRowTimeMs(row[cols.time]);
                if (ms == null) return;
                var dk = dateKeyOfMs(ms);
                if (dateKeys.length && !dateSet[dk]) return;
                var lat = cols.lat ? Number(row[cols.lat]) : NaN;
                var lng = cols.lng ? Number(row[cols.lng]) : NaN;
                rows.push({
                    username: u,
                    ms: ms, dk: dk,
                    model: cols.model ? String(row[cols.model] == null ? '' : row[cols.model]).trim() : '',
                    feeder: cols.feeder ? String(row[cols.feeder] == null ? '' : row[cols.feeder]).trim() : '',
                    dtId: cols.dt ? String(row[cols.dt] == null ? '' : row[cols.dt]).trim().replace(/\.0+$/, '') : '',
                    lat: isFinite(lat) ? lat : null,
                    lng: isFinite(lng) ? lng : null
                });
            });
            /* Usual feeder per username = the feeder they captured on
               most in this period; the dashboard's savedFeeder breaks
               ties (it is where the person is recorded as working). */
            var feederCounts = {};
            rows.forEach(function (r) {
                if (!r.feeder) return;
                var m = feederCounts[r.username] || (feederCounts[r.username] = {});
                m[r.feeder] = (m[r.feeder] || 0) + 1;
            });
            var usualFeederOf = function (username) {
                var p = byUser[normUsername(username)];
                if (p && p.usualFeeder) return p.usualFeeder;
                var m = feederCounts[normUsername(username)] || {};
                var best = '', bestN = 0;
                Object.keys(m).forEach(function (f) { if (m[f] > bestN) { best = f; bestN = m[f]; } });
                return best;
            };

            /* --- (a) same model + same DT, different usernames --- */
            var byDtModel = {};
            rows.forEach(function (r) {
                if (!r.dtId || !r.model) return;
                var k = r.dtId + '||' + r.model.toLowerCase();
                (byDtModel[k] || (byDtModel[k] = [])).push(r);
            });
            Object.keys(byDtModel).forEach(function (k) {
                var group = byDtModel[k];
                var users = {};
                group.forEach(function (r) { users[r.username] = true; });
                if (Object.keys(users).length < 2) return;
                /* Best (closest) cross-username encounter per pair. */
                var pairs = {};
                for (var i = 0; i < group.length; i++) {
                    for (var j = i + 1; j < group.length; j++) {
                        var a = group[i], b = group[j];
                        if (a.username === b.username) continue;
                        if (a.lat == null || b.lat == null) continue;
                        var dist = haversineM(a.lat, a.lng, b.lat, b.lng);
                        if (dist > CLOSE_DISTANCE_M) continue;
                        var gapMin = Math.abs(a.ms - b.ms) / 60000;
                        if (gapMin > CLOSE_TIME_MIN) continue;
                        var pk = [a.username, b.username].sort().join('+');
                        var cur = pairs[pk];
                        if (!cur || dist < cur.distanceM) {
                            pairs[pk] = {
                                a: a, b: b, distanceM: Math.round(dist), gapMin: Math.round(gapMin),
                                encounters: (cur ? cur.encounters : 0) + 1
                            };
                        } else if (cur) { cur.encounters++; }
                    }
                }
                Object.keys(pairs).forEach(function (pk) {
                    var pr = pairs[pk];
                    var f = {
                        kind: 'a', dateLabel: pr.a.dk,
                        users: [personEntry(pr.a.username), personEntry(pr.b.username)],
                        dtId: pr.a.dtId, model: pr.a.model,
                        distanceM: pr.distanceM, gapMin: pr.gapMin,
                        timeA: new Date(pr.a.ms).toLocaleString('en-GB'),
                        timeB: new Date(pr.b.ms).toLocaleString('en-GB'),
                        feeder: pr.a.feeder || pr.b.feeder || '',
                        encounters: pr.encounters,
                        detail: 'Same phone model (' + pr.a.model + ') and same DT ID (' + pr.a.dtId + ') under two usernames, ' +
                            pr.distanceM + ' m apart and ' + pr.gapMin + ' min apart' +
                            (pr.encounters > 1 ? ' (' + pr.encounters + ' such close encounters)' : '') + '.'
                    };
                    f.id = ghostFlagId(f);
                    flags.push(f);
                });
            });

            /* --- (c) worked entirely outside their usual feeder --- */
            Object.keys(feederCounts).forEach(function (username) {
                var usual = usualFeederOf(username);
                if (!usual) return;
                var m = feederCounts[username];
                if ((m[usual] || 0) > 0) return; /* they did work their usual feeder */
                Object.keys(m).forEach(function (feeder) {
                    if (feeder === usual) return;
                    var f = {
                        kind: 'c', dateLabel: rangeLabel,
                        users: [personEntry(username)],
                        feeder: feeder, usualFeeder: usual,
                        count: m[feeder],
                        detail: (byUser[username] ? (byUser[username].fullname || username) : username) +
                            ' captured ' + m[feeder] + ' time' + (m[feeder] === 1 ? '' : 's') + ' on ' + feeder +
                            ' and nothing on their usual feeder (' + usual + ') in this period.'
                    };
                    f.id = ghostFlagId(f);
                    flags.push(f);
                });
            });

            /* --- (d) foreign username on a feeder with known workers --- */
            var knownWorkers = {};
            Object.keys(feederCounts).forEach(function (username) {
                var usual = usualFeederOf(username);
                if (!usual) return;
                (knownWorkers[usual] || (knownWorkers[usual] = {}))[username] = true;
            });
            Object.keys(feederCounts).forEach(function (username) {
                var m = feederCounts[username];
                Object.keys(m).forEach(function (feeder) {
                    if (usualFeederOf(username) === feeder) return;
                    var known = knownWorkers[feeder] || {};
                    var knownNames = Object.keys(known).filter(function (u) { return u !== username; });
                    if (!knownNames.length) return;
                    if (m[feeder] > LOW_CAPTURE_COUNT) return; /* (d) is the few-captures pattern */
                    var f = {
                        kind: 'd', dateLabel: rangeLabel,
                        users: [personEntry(username)],
                        feeder: feeder,
                        knownWorkers: knownNames.map(function (u) { var p = byUser[u]; return p ? (p.fullname || u) : u; }),
                        count: m[feeder],
                        detail: 'On ' + feeder + ' the known workers are ' + knownNames.map(function (u) { var p = byUser[u]; return p ? (p.fullname || u) : u; }).join(', ') +
                            ' — but ' + (byUser[username] ? (byUser[username].fullname || username) : username) +
                            ' (usual feeder ' + (usualFeederOf(username) || 'unknown') + ') also captured ' + m[feeder] +
                            ' time' + (m[feeder] === 1 ? '' : 's') + ' there.'
                    };
                    f.id = ghostFlagId(f);
                    flags.push(f);
                });
            });
        }

        /* (b) flags need ids too; sort strongest first: (a), then
           (b) with low captures, then (c), then (d). */
        flags.forEach(function (f) { if (!f.id) f.id = ghostFlagId(f); });
        var kindOrder = { a: 0, b: 1, c: 2, d: 3 };
        flags.sort(function (x, y) {
            var kx = kindOrder[x.kind] - kindOrder[y.kind];
            if (kx) return kx;
            if (x.kind === 'b' && y.kind === 'b') return (x.lowCaptures === y.lowCaptures ? 0 : (x.lowCaptures ? -1 : 1));
            return String(x.detail).localeCompare(String(y.detail));
        });
        return {
            flags: flags,
            caveat: GHOST_CAVEAT,
            hasCustRows: hasCustRows && !!cols,
            counts: {
                a: flags.filter(function (f) { return f.kind === 'a'; }).length,
                b: flags.filter(function (f) { return f.kind === 'b'; }).length,
                c: flags.filter(function (f) { return f.kind === 'c'; }).length,
                d: flags.filter(function (f) { return f.kind === 'd'; }).length
            }
        };
    }

    /* ---------- Register / export rows ---------- */
    /** One row per person per date in the range, joined with their
        clock-in record. `people` are the dashboard rows; when no
        dashboard is loaded, rows come from the clock-in records
        alone. Filters: { q, loc, st } — person search, location
        (all/Office/Field), status (all/verified/pending/none). */
    function buildExportRows(opts) {
        var o = opts || {};
        var dateKeys = o.dateKeys || [];
        var map = o.clockIns || {};
        var startDate = o.startDate || null;
        var people = o.people || [];
        var staffIds = o.staffIds || {};
        var phones = o.phones || {};
        var rows = [];
        var seen = {};
        var pushRow = function (username, fullname, dk, total, status) {
            var rec = map[recordKey(username, dk)];
            var st = rowStateForDate(map, username, dk, startDate);
            rows.push({
                name: fullname || username,
                username: normUsername(username),
                staffId: staffIds[normUsername(username)] || (rec ? rec.sid : '') || '',
                phone: phones[normUsername(username)] || (rec ? rec.ph : '') || '',
                date: dk,
                time: rec ? rec.t : '',
                location: rec ? rec.loc : '',
                method: rec ? rec.m : '',
                status: st === 'off' ? '' : (st === 'verified' ? 'verified' : (st === 'pending' ? 'pending' : 'no clock-in')),
                verifiedBy: rec ? (rec.vb || '') : '',
                paper: rec ? !!rec.paper : false,
                captures: total || 0,
                rowStatus: status || ''
            });
            seen[recordKey(username, dk)] = true;
        };
        dateKeys.forEach(function (dk) {
            /* v18.7: a roster person tagged with a dateKey only
               contributes to that date's rows — a Dec 9 roster
               person never appears on Dec 10. Untagged people
               (older callers / tests) still contribute to every
               date, as before. */
            people.forEach(function (p) { if (p.dateKey && p.dateKey !== dk) return; pushRow(p.username, p.fullname, dk, p.total, p.status); });
            /* Records for people with no dashboard row (e.g. a
               clock-in for someone not on this date's report). */
            Object.keys(map).forEach(function (k) {
                var r = map[k];
                if (!r || r.d !== dk) return;
                if (seen[k]) return;
                pushRow(r.u, r.u, dk, 0, '');
            });
        });
        return applyClockInFilters(rows, o.filters || {});
    }
    function applyClockInFilters(rows, filters) {
        var f = filters || {};
        var q = String(f.q || '').trim().toLowerCase();
        var loc = f.loc || 'all';
        var st = f.st || 'all';
        return (rows || []).filter(function (r) {
            if (q && (String(r.name || '').toLowerCase().indexOf(q) === -1 && String(r.username || '').toLowerCase().indexOf(q) === -1)) return false;
            if (loc !== 'all' && r.location !== loc) return false;
            if (st !== 'all' && r.status !== st) return false;
            return true;
        });
    }

    /* ---------- Register ordering (register table only, never the
       exports or the dashboard tables) ----------
       Present people first, in the order they were clocked in
       (earliest clock-in time first); absent people at the bottom,
       alphabetical. A legacy pending row has a record and a time,
       so it sorts with the present group. A blank status (checks
       off — no start date yet) has no clock-in, so it sorts absent. */
    function sortRegisterRows(rows) {
        var present = function (r) { return r.status === 'verified' || r.status === 'pending'; };
        return (rows || []).slice().sort(function (a, b) {
            var pa = present(a), pb = present(b);
            if (pa !== pb) return pa ? -1 : 1;
            if (pa && pb) {
                var ta = String(a.time || ''), tb = String(b.time || '');
                if (ta !== tb) {
                    if (!ta) return 1;
                    if (!tb) return -1;
                    return ta < tb ? -1 : 1;
                }
            }
            return String(a.name || a.username || '').localeCompare(String(b.name || b.username || ''));
        });
    }

    /* ---------- Public pure API ---------- */
    var api = {
        NO_CLOCKIN_TEXT: NO_CLOCKIN_TEXT,
        PENDING_TEXT: PENDING_TEXT,
        GHOST_CAVEAT: GHOST_CAVEAT,
        CLOSE_DISTANCE_M: CLOSE_DISTANCE_M,
        CLOSE_TIME_MIN: CLOSE_TIME_MIN,
        LOW_CAPTURE_COUNT: LOW_CAPTURE_COUNT,
        normUsername: normUsername,
        normStaffId: normStaffId,
        normPhone: normPhone,
        todayKey: todayKey,
        hhmm: hhmm,
        recordKey: recordKey,
        recordsToArray: recordsToArray,
        recordsFromArray: recordsFromArray,
        reviewsToArray: reviewsToArray,
        reviewsFromArray: reviewsFromArray,
        identifyPerson: identifyPerson,
        clockIn: clockIn,
        verifyRecord: verifyRecord,
        adminConfirm: adminConfirm,
        setPaperFlag: setPaperFlag,
        deleteRecord: deleteRecord,
        rowStateForDate: rowStateForDate,
        rowStateForRange: rowStateForRange,
        dateKeysForDashboard: dateKeysForDashboard,
        rowStateForDashboard: rowStateForDashboard,
        dashboardPeopleForDates: dashboardPeopleForDates,
        squashKey: squashKey,
        supervisorKeysFromSources: supervisorKeysFromSources,
        isSupervisorPerson: isSupervisorPerson,
        mappingRoster: mappingRoster,
        canVerify: canVerify,
        canTableVerify: canTableVerify,
        writeDeniedText: writeDeniedText,
        haversineM: haversineM,
        parseRowTimeMs: parseRowTimeMs,
        dateKeyOfMs: dateKeyOfMs,
        findCustCols: findCustCols,
        ghostFlagId: ghostFlagId,
        analyzeGhostWork: analyzeGhostWork,
        buildExportRows: buildExportRows,
        applyClockInFilters: applyClockInFilters,
        sortRegisterRows: sortRegisterRows,
        reviewBelongsToDay: reviewBelongsToDay
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.EihClockIn = api;

    /* ============================================================
       BROWSER GLUE — only runs where `document` exists. Every
       function here reads the legacy page's globals (clockIns,
       reportResults, isAdminMode, ...) with guards, so a missing
       piece degrades to "off" instead of breaking the dashboard.
       ============================================================ */
    var clockInRole = 'unknown';       /* 'admin' | 'supervisor' | 'none' | 'unknown' */
    var clockInViewOn = false;
    var clockInViewDate = '';
    var clockInViewEnd = '';
    var clockInViewRange = false;
    /* v18.7: the Clock-In view's OWN saved dashboards — dateKey ->
       dashboard object, or null when checked and none was saved
       for that date. v18.8: the register's absent list NO LONGER
       reads this (it comes from the enumeration mapping); only
       the ghost-work (b) "Captures, no clock-in" check still
       needs a saved dashboard's rows. It must NEVER be the main
       dashboard's reportResults: that is whatever the main
       dashboard last loaded, so a register opened on Dec 10 showed
       Dec 9's people. A missing entry means "not checked yet". */
    var clockInViewDash = {};
    var clockInViewDashLoading = {}; /* dateKey -> true while a dashboards/{date} fetch is in flight */
    /* v18.8: dates whose clock-in records have actually been read
       (clockIns/{date} fetched, even when nobody clocked in that
       day). The dashboard Absent rule only runs for a report whose
       dates are all in here — an empty clock-in map must never be
       mistaken for "nobody clocked in" before the read lands. */
    var clockInLoadedDates = {};
    /* v18.8: supervisor NAMES from Field Manager enumerator
       records (each enumerator's `supervisor` field) — the same
       identification src/lib/field/data.ts uses (supervisorKeys).
       Loaded for signed-in staff; a public viewer cannot read the
       collection, so their roster simply does not exclude by this
       source (the users-role source below still applies for the
       admin, and the roster degrades to the full mapping). */
    var clockInEnumeratorSupervisors = [];
    var clockInFilterQ = '';
    var clockInFilterLoc = 'all';
    var clockInFilterSt = 'all';
    var clockInShowAbsent = false; /* register: absent names hidden until the toggle is clicked; collapsed again on every full render */
    var clockInSupSectionOpen = false; /* supervisor-access section: collapsed by default, arrow toggles it */
    var clockInDateScan = null; /* admin "records on other dates" diagnostic: null | {state:'loading'} | {state:'done', rows:[{d, n}]} | {state:'error', text} */
    var clockInLastResult = null;      /* clock-in box result {kind, text, record} */
    var clockInPreview = null;         /* name-first preview {kind, username, via, input, record} */
    var clockInPreviewFor = '';        /* raw input the preview was built from */
    var clockInPreviewTimer = null;    /* debounce timer for the live lookup */
    var clockInGhost = null;           /* last ghost analysis result */
    var clockInSupervisors = {};      /* RTDB supervisors node: uid -> true (admin grants) */
    var clockInSupervisorList = [];   /* Firestore users with role supervisor: {uid, email} */
    var clockInSupLoaded = false;     /* supervisor list loaded at least once */
    var clockInSupLoadFailed = false; /* Firestore users query failed (manual UID fallback) */
    var clockInWriteNote = '';        /* last permission-denied note, shown until it succeeds */
    var clockInInitDone = false;
    var _ccApplyModeOrig = null;
    var _ccTableOrig = null;
    var _updateDashboardOrig = null;

    function ciEsc(s) {
        try {
            if (typeof escapeHtml === 'function') return escapeHtml(s);
        } catch (e) {}
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function ciJsStr(s) { return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }
    function ciEl(id) { try { return document.getElementById(id); } catch (e) { return null; } }
    function ciShowStatus(msg, type) {
        try { if (typeof showStatus === 'function') showStatus(msg, type || 'info'); } catch (e) {}
    }
    /* Page state, read defensively (the glue shares the page's
       global lexical scope, so these are the live bindings). */
    function ciMap() { try { return (typeof clockIns !== 'undefined' && clockIns) ? clockIns : {}; } catch (e) { return {}; } }
    function ciReviews() { try { return (typeof clockInReviews !== 'undefined' && clockInReviews) ? clockInReviews : {}; } catch (e) { return {}; } }
    function ciStartDate() { try { return (typeof clockInStartDate !== 'undefined' && clockInStartDate) ? String(clockInStartDate) : null; } catch (e) { return null; } }
    function ciSetStartDate(v) { try { clockInStartDate = v ? String(v) : null; } catch (e) {} }
    function ciReport() { try { return (typeof reportResults !== 'undefined' && reportResults) ? reportResults : null; } catch (e) { return null; } }
    function ciIsAdmin() { try { return !!(typeof isAdminMode !== 'undefined' && isAdminMode); } catch (e) { return false; } }
    function ciCurrentUserEmail() {
        try { if (typeof currentUser !== 'undefined' && currentUser && currentUser.email) return String(currentUser.email); } catch (e) {}
        try { if (typeof firebase !== 'undefined' && firebase.auth && firebase.auth().currentUser) return String(firebase.auth().currentUser.email || ''); } catch (e) {}
        return '';
    }
    function ciStaffIds() { try { return (typeof window !== 'undefined' && window.eihStaffIds) || {}; } catch (e) { return {}; } }
    function ciPhones() { try { return (typeof window !== 'undefined' && window.eihPhones) || {}; } catch (e) { return {}; } }

    /* ---------- Persistence ---------- */
    /* v18.1: there is NO unsigned / offline save path for clock-ins
       any more. An unsigned terminal records nothing at all — no
       pending record, no on-device copy waiting to be uploaded when
       someone signs in later (that was the loophole). So the local
       mirror (ciLocalSave / ciLocalLoad / ciLocalMerge / ciLocalDates)
       and the sign-in flush (clockInFlushLocal) are gone: the only
       copy of a record is the shared clockIns/{date} node, written
       by a signed-in admin or supervisor. */
    /** A clock-in write refused by the database rules
        (firebase/database.rules.json: only Immanuel's UID and UIDs
        listed under `supervisors` may write clockIns /
        clockInReviews). Say so plainly instead of failing
        silently — the record stays visible in the register on this
        page until it saves. */
    function ciIsWriteDenied(err) {
        try { return !!(err && (err.code === 'PERMISSION_DENIED' || String(err.message || '').indexOf('PERMISSION_DENIED') !== -1)); } catch (e) { return false; }
    }
    function clockInNoteWriteDenied() {
        try {
            clockInWriteNote = api.writeDeniedText(clockInRole);
            ciShowStatus(clockInWriteNote, 'error');
            if (clockInViewOn) clockInRender();
        } catch (e) {}
    }
    /** Write this date's records to their own node,
        clockIns/{date} (firebase/database.rules.json) — NOT inside
        dashboards/{date}, so a supervisor's clock-in can never be
        wiped by a later whole-record dashboard save, and so a
        supervisor with clock-in access can write it at all (only
        Immanuel's UID may write dashboards/{date}). Best-effort: it
        does nothing when signed out or offline — an unsigned
        terminal cannot record attendance at all (v18.1), so there
        is never a local-only record to upload later. */
    function clockInPersistDay(dk) {
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized) return Promise.resolve('offline');
            var user = null;
            try { user = (typeof currentUser !== 'undefined' && currentUser) || null; } catch (e) {}
            if (!user || typeof database === 'undefined') return Promise.resolve('signed-out');
            var ref = database.ref('clockIns/' + dk);
            return ref.once('value').then(function (snap) {
                var merged = api.recordsFromArray(snap.val(), {});
                api.recordsFromArray(api.recordsToArray(ciMap()).filter(function (r) { return r.d === dk; }), merged);
                return ref.set(api.recordsToArray(merged)).then(function () { clockInWriteNote = ''; return 'saved'; });
            }).catch(function (err) {
                if (ciIsWriteDenied(err)) { clockInNoteWriteDenied(); return 'denied'; }
                return 'error';
            });
        } catch (e) { return Promise.resolve('error'); }
    }
    /** Load the shared register for the given dates — clockIns/{date}
        and clockInReviews/{date} — into this page's in-memory maps.
        The Clock-In view used to get these ONLY as a side effect of
        loading a dashboard, so with no report published for a date
        the register showed 0 verified even when supervisors had
        clocked people in that morning (v18.6: the launch-day bug).
        Reads are public by the database rules, so this runs for
        admin, supervisors and the public view alike, with or
        without a dashboard. A date that fails to load never blocks
        the rest. */
    /** Mark dates whose clock-in records have been read (from
        clockIns/{date}, whether or not anyone clocked in that
        day). The dashboard Absent rule treats an unmarked date as
        "not loaded yet" and does nothing for it. */
    function clockInMarkDatesLoaded(dateKeys) {
        try { (dateKeys || []).forEach(function (dk) { if (dk) clockInLoadedDates[dk] = true; }); } catch (e) {}
    }
    /** True when every date in the list has had its clock-in
        records read. */
    function clockInDatesLoaded(dateKeys) {
        try {
            var keys = dateKeys || [];
            if (!keys.length) return false;
            for (var i = 0; i < keys.length; i++) { if (!clockInLoadedDates[keys[i]]) return false; }
            return true;
        } catch (e) { return false; }
    }
    function clockInLoadDates(dateKeys) {
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized || typeof database === 'undefined') return Promise.resolve(false);
            var keys = (dateKeys || []).filter(function (k) { return !!k; });
            if (!keys.length) return Promise.resolve(true);
            var chain = Promise.resolve();
            keys.forEach(function (dk) {
                chain = chain.then(function () {
                    return database.ref('clockIns/' + dk).once('value').then(function (snap) {
                        try { if (typeof clockIns !== 'undefined' && clockIns && typeof EihClockIn !== 'undefined') EihClockIn.recordsFromArray(snap.val(), clockIns); } catch (e) {}
                        clockInMarkDatesLoaded([dk]);
                        return database.ref('clockInReviews/' + dk).once('value');
                    }).then(function (snap) {
                        try { if (typeof clockInReviews !== 'undefined' && clockInReviews && typeof EihClockIn !== 'undefined') EihClockIn.reviewsFromArray(snap.val(), clockInReviews); } catch (e) {}
                    }).catch(function () { /* keep loading the other dates */ });
                });
            });
            return chain.then(function () {
                try { if (typeof updateDashboard === 'function') updateDashboard(); } catch (e) {}
                if (clockInViewOn) clockInRender();
                return true;
            });
        } catch (e) { return Promise.resolve(false); }
    }
    /** Load the saved dashboard for each of the Clock-In view's
        selected dates — dashboards/{date} in RTDB — into the view's
        own cache. v18.7: the view used to read `reportResults`
        (whatever the main dashboard last loaded), so a register
        opened on Dec 10 showed Dec 9's absent list and ghost
        flags. Now each date loads its own saved dashboard; a date
        with none saved caches as null and contributes no roster.
        Dates cached as null are re-checked on every trigger, so
        publishing a report and reopening the view picks it up. A
        failed read stays uncached, so the next trigger retries
        instead of claiming "no dashboard". Never touches
        reportResults or the main dashboard. */
    function clockInLoadViewDashboards(dateKeys) {
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized || typeof database === 'undefined') return Promise.resolve(false);
            var keys = (dateKeys || []).filter(function (k) { return !!k; });
            if (!keys.length) return Promise.resolve(true);
            var pending = [];
            keys.forEach(function (dk) {
                if (clockInViewDashLoading[dk]) { pending.push(Promise.resolve(false)); return; }
                if (Object.prototype.hasOwnProperty.call(clockInViewDash, dk) && clockInViewDash[dk]) return; /* already have this date's dashboard */
                clockInViewDashLoading[dk] = true;
                pending.push(database.ref('dashboards/' + dk).once('value').then(function (snap) {
                    var v = null;
                    try { v = snap.val(); } catch (e) { v = null; }
                    /* A fresher value may have landed while this
                       fetch was in flight — never clobber an object
                       already in the cache (a checked null may still
                       be replaced by a newly published dashboard). */
                    if (!Object.prototype.hasOwnProperty.call(clockInViewDash, dk) || !clockInViewDash[dk]) clockInViewDash[dk] = v || null;
                }).catch(function () { /* stays uncached — retry on the next trigger */ }).then(function () { delete clockInViewDashLoading[dk]; }));
            });
            return Promise.all(pending).then(function () {
                if (clockInViewOn) clockInRender();
                return true;
            });
        } catch (e) { return Promise.resolve(false); }
    }
    /** Dates the view selected whose saved dashboard has been
        checked and found missing (no saved dashboard for that
        date). Only checked dates count — a date whose saved-
        dashboard fetch is still in flight is not "missing".
        v18.8: this is used ONLY by the ghost-work empty state
        now — the register roster comes from the enumeration
        mapping, not from any dashboard, so it never needs it. */
    function clockInRosterMissing() {
        var out = [];
        clockInViewDateKeys().forEach(function (dk) {
            if (Object.prototype.hasOwnProperty.call(clockInViewDash, dk) && !clockInViewDash[dk]) out.push(dk);
        });
        return out;
    }
    /** True while any selected date's saved dashboard is still loading. */
    function clockInViewDashPending() {
        var keys = clockInViewDateKeys();
        for (var i = 0; i < keys.length; i++) {
            if (!Object.prototype.hasOwnProperty.call(clockInViewDash, keys[i])) return true;
        }
        return false;
    }
    /** Plain sub-text for a clock-in save that did NOT confirm.
        Names the likely cause so a supervisor is never left
        guessing — and never told it worked when it did not. */
    function clockInPersistFailSub(st) {
        if (st === 'denied') return 'The shared register refused the write — this supervisor has not been granted access yet, or the database rules for clock-ins have not been published. Nothing was recorded. Ask the admin to check the grant (and the rules) and try again.';
        if (st === 'signed-out') return 'You are no longer signed in — nothing was recorded. Sign in again and try again.';
        if (st === 'offline') return 'The app is not connected to the database — nothing was recorded. Check the connection and try again.';
        return 'The save failed — nothing was recorded. Check the connection and try again.';
    }
    /** Run a persist, then call `ok()` when the shared register
        confirms, or `fail(status)` when it does not. Always returns
        a promise, so callers can await the confirmed outcome. */
    function clockInPersistThen(dk, ok, fail) {
        try {
            var p = clockInPersistDay(dk);
            if (p && typeof p.then === 'function') return p.then(function (st) { if (st === 'saved') { if (ok) ok(); } else if (fail) fail(st); return st; });
            if (fail) fail('error');
            return Promise.resolve('error');
        } catch (e) { if (fail) fail('error'); return Promise.resolve('error'); }
    }
    /** Admin diagnostic (v18.6): list every date that has clock-in
        records in the shared register, with or without a published
        report for that date. Read-only — it never moves or deletes
        a record. A date that was saved under a wrong key shows up
        here, and clicking it opens that date's register. */
    function clockInScanAllDates() {
        if (!ciIsAdmin()) return Promise.resolve(false);
        clockInDateScan = { state: 'loading' };
        if (clockInViewOn) clockInRender();
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized || typeof database === 'undefined') {
                clockInDateScan = { state: 'error', text: 'Not connected to the database.' };
                if (clockInViewOn) clockInRender();
                return Promise.resolve(false);
            }
            return database.ref('clockIns').once('value').then(function (snap) {
                var v = (snap && snap.val()) || {};
                var rows = [];
                Object.keys(v).sort().forEach(function (dk) {
                    var day = v[dk];
                    var list = Array.isArray(day) ? day : Object.keys(day || {}).map(function (k) { return day[k]; });
                    rows.push({ d: dk, n: list.length });
                });
                clockInDateScan = { state: 'done', rows: rows };
                if (clockInViewOn) clockInRender();
                return true;
            }).catch(function () {
                clockInDateScan = { state: 'error', text: 'Could not read the shared register — check the connection and try again.' };
                if (clockInViewOn) clockInRender();
                return false;
            });
        } catch (e) {
            clockInDateScan = { state: 'error', text: 'Could not read the shared register — check the connection and try again.' };
            if (clockInViewOn) clockInRender();
            return Promise.resolve(false);
        }
    }
    function clockInJumpToDate(dk) {
        if (!dk) return;
        clockInViewRange = false;
        clockInViewDate = dk; clockInViewEnd = dk;
        clockInRender();
        clockInLoadDates([dk]);
        clockInLoadViewDashboards([dk]);
    }
    function clockInDateScanHtml() {
        var scan = clockInDateScan;
        if (!scan) return '<span style="font-size:12px;color:#94a3b8;">Not scanned yet.</span>';
        if (scan.state === 'loading') return '<span style="font-size:12px;color:#475569;">Scanning the shared register…</span>';
        if (scan.state === 'error') return '<div style="font-size:12px;color:#991b1b;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px;">' + ciEsc(scan.text || 'Could not read the shared register.') + '</div>';
        if (!scan.rows || !scan.rows.length) return '<div style="font-size:12px;color:#475569;">No clock-in records anywhere in the shared register yet.</div>';
        var startDate = ciStartDate();
        return '<div style="font-size:12px;">' + scan.rows.map(function (row) {
            var before = startDate && String(row.d) < String(startDate);
            return '<div style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid #f1f5f9;"><button onclick="clockInJumpToDate(\'' + ciJsStr(row.d) + '\')" style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;padding:5px 10px;font-weight:700;cursor:pointer;">' + ciEsc(row.d) + '</button><span><b>' + row.n + '</b> record' + (row.n === 1 ? '' : 's') + (before ? ' <span style="color:#92400e;">(before the start date — the register shows these as No clock-in)</span>' : '') + '</span></div>';
        }).join('') + '</div>';
    }
    /** A review belongs to a day when it was made on that single
        day, or when it was made in a range covering that day. */
    function reviewBelongsToDay(review, dk) {
        if (!review || !dk) return false;
        if (review.d === dk) return true;
        var m = String(review.d || '').match(/^(\d{4}-\d{2}-\d{2}) → (\d{4}-\d{2}-\d{2})$/);
        return !!m && dk >= m[1] && dk <= m[2];
    }
    /** Persist reviews into their own node, clockInReviews/{date}
        (same reason as clockInPersistDay: a supervisor with
        clock-in access must be able to write them, and a dashboard
        save must never wipe them). */
    function clockInPersistReviewsForDates(dateKeys) {
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized) return Promise.resolve();
            var user = null;
            try { user = (typeof currentUser !== 'undefined' && currentUser) || null; } catch (e) {}
            if (!user || typeof database === 'undefined') return Promise.resolve();
            var all = api.reviewsToArray(ciReviews());
            var chain = Promise.resolve();
            (dateKeys || []).forEach(function (dk) {
                chain = chain.then(function () {
                    var mine = all.filter(function (rv) { return reviewBelongsToDay(rv, dk); });
                    if (!mine.length) return;
                    var ref = database.ref('clockInReviews/' + dk);
                    return ref.once('value').then(function (snap) {
                        var merged = api.reviewsFromArray(snap.val(), {});
                        api.reviewsFromArray(mine, merged);
                        return ref.set(api.reviewsToArray(merged)).then(function () { clockInWriteNote = ''; });
                    }).catch(function (err) {
                        if (ciIsWriteDenied(err)) clockInNoteWriteDenied();
                    });
                });
            });
            return chain;
        } catch (e) { return Promise.resolve(); }
    }
    /* v18.1: clockInFlushLocal is gone with the unsigned save path.
       There is no local-only record to upload on sign-in any more —
       an unsigned terminal records nothing at all. */
    /** First use of the feature sets the start date to that day,
        so older reports never change. The admin can still move it.
        The shared copy lives in clockInSettings/startDate (its own
        node — the old settings/ path has no rule in Immanuel's
        database rules, so a write there would be refused). Only an
        admin writes it, so a supervisor clocking someone in never
        triggers a refused write. */
    function clockInEnsureStartDate(dk) {
        if (ciStartDate()) return;
        ciSetStartDate(dk);
        try { localStorage.setItem('eih.clockInStartDate', dk); } catch (e) {}
        try {
            if (typeof firebaseInitialized !== 'undefined' && firebaseInitialized && typeof database !== 'undefined') {
                var user = null;
                try { user = (typeof currentUser !== 'undefined' && currentUser) || null; } catch (e) {}
                if (user && ciIsAdmin()) database.ref('clockInSettings/startDate').set(dk).catch(function (err) { if (ciIsWriteDenied(err)) clockInNoteWriteDenied(); });
            }
        } catch (e) {}
    }

    /* ---------- Supervisor role ---------- */
    /** Field Manager roles live in Firestore users/{uid}.role; the
        legacy page has the same Firebase app and the signed-in
        user may read their own profile (firestore.rules: users
        allow read for the owner). When the SDK or the read fails,
        the role stays 'unknown' and verification falls back to
        admin-only (the legacy page's isAdminMode). */
    function clockInDetectRole() {
        try {
            var user = null;
            try { user = (typeof currentUser !== 'undefined' && currentUser) || null; } catch (e) {}
            if (!user && typeof firebase !== 'undefined' && firebase.auth) {
                try { user = firebase.auth().currentUser; } catch (e) {}
            }
            if (!user) { clockInRole = 'unknown'; return Promise.resolve('unknown'); }
            if (typeof firebase === 'undefined' || !firebase.firestore) { clockInRole = 'unknown'; return Promise.resolve('unknown'); }
            return firebase.firestore().collection('users').doc(user.uid).get().then(function (snap) {
                var data = (snap && snap.exists) ? snap.data() : null;
                var r = data ? data.role : null;
                clockInRole = (r === 'admin' || r === 'supervisor') ? r : 'none';
                try { if (clockInViewOn) clockInRender(); } catch (e) {}
                return clockInRole;
            }).catch(function () { clockInRole = 'unknown'; return 'unknown'; });
        } catch (e) { clockInRole = 'unknown'; return Promise.resolve('unknown'); }
    }

    /* ---------- Supervisor clock-in access (RTDB supervisors node) ----------
       The database rules (firebase/database.rules.json) let only
       Immanuel's UID and UIDs listed under `supervisors` write
       clockIns / clockInReviews. This section lets Immanuel grant
       or revoke that access from the Clock-In view — no Firebase
       console editing. Supervisors are the people with role
       supervisor in Firestore users/{uid}; they are listed here
       for one-click grant, with a manual UID box as fallback when
       the users query fails. */
    function clockInLoadSupervisors() {
        try {
            if (!ciIsAdmin()) return Promise.resolve(false);
            clockInSupLoaded = true;
            var done = function () { try { if (clockInViewOn) clockInRender(); } catch (e) {} };
            var p1 = Promise.resolve();
            try {
                if (typeof firebaseInitialized !== 'undefined' && firebaseInitialized && typeof database !== 'undefined') {
                    p1 = database.ref('supervisors').once('value').then(function (snap) {
                        var v = (snap && snap.val()) || {};
                        clockInSupervisors = {};
                        Object.keys(v).forEach(function (uid) { if (v[uid]) clockInSupervisors[uid] = true; });
                    }).catch(function () {});
                }
            } catch (e) {}
            var p2 = Promise.resolve();
            try {
                if (typeof firebase !== 'undefined' && firebase.firestore) {
                    p2 = firebase.firestore().collection('users').where('role', '==', 'supervisor').get().then(function (qs) {
                        var list = [];
                        try {
                            qs.forEach(function (d) {
                                var data = d.data() || {};
                                list.push({ uid: d.id, email: data.email || '', name: data.full_name || '' });
                            });
                        } catch (e) {}
                        list.sort(function (a, b) { return String(a.email || a.uid).localeCompare(String(b.email || b.uid)); });
                        clockInSupervisorList = list;
                        clockInSupLoadFailed = false;
                    }).catch(function () { clockInSupLoadFailed = true; });
                } else { clockInSupLoadFailed = true; }
            } catch (e) { clockInSupLoadFailed = true; }
            return Promise.all([p1, p2]).then(function () { done(); try { if (typeof loRender === 'function') loRender(true); } catch (e) {} try { if (typeof ccRenderAll === 'function') ccRenderAll(); } catch (e) {} try { if (typeof renderTargetKpis === 'function') renderTargetKpis(); } catch (e) {} return true; });
        } catch (e) { return Promise.resolve(false); }
    }
    /* v18.8: supervisor NAMES from the Field Manager enumerator
       records — each enumerator's `supervisor` field, the same
       identification src/lib/field/data.ts uses (supervisorKeys).
       Readable by signed-in staff (Firestore isStaff rule); a
       signed-out public viewer cannot read the collection, so
       the load fails silently and the roster simply does not
       exclude by this source. Never breaks the view. */
    function clockInLoadSupervisorNames() {
        try {
            if (typeof firebase === 'undefined' || !firebase.firestore) return Promise.resolve(false);
            return firebase.firestore().collection('enumerators').get().then(function (qs) {
                var names = [];
                try {
                    qs.forEach(function (d) {
                        var v = (d.data() || {}).supervisor;
                        if (v) names.push(String(v));
                    });
                } catch (e) {}
                clockInEnumeratorSupervisors = names;
                if (clockInViewOn) clockInRender();
                try { if (typeof loRender === 'function') loRender(true); } catch (e) {}
                try { if (typeof loRenderClassicPanel === 'function') loRenderClassicPanel(); } catch (e) {}
                try { if (typeof ccRenderAll === 'function') ccRenderAll(); } catch (e) {}
                try { if (typeof renderTargetKpis === 'function') renderTargetKpis(); } catch (e) {}
                return true;
            }).catch(function () { return false; });
        } catch (e) { return Promise.resolve(false); }
    }
    /** Supervisor identity keys from both existing sources:
        the granted-supervisor list (Firestore users role
        supervisor) and the enumerator records' supervisor names.
        Empty when neither list has loaded — the roster then
        degrades to the full mapping, never to an error. */
    function clockInSupervisorKeys() {
        try { return api.supervisorKeysFromSources(clockInSupervisorList, clockInEnumeratorSupervisors); } catch (e) { return {}; }
    }
    /** The register roster (v18.8): ALL staff on the enumeration
        mapping (usernameMappings), except the supervisors. The
        mapping is the legacy page's own global, read guarded. */
    function clockInMappingRoster() {
        try {
            var mapping = null;
            try { mapping = (typeof usernameMappings !== 'undefined' && usernameMappings) ? usernameMappings : null; } catch (e) { mapping = null; }
            return api.mappingRoster(mapping, clockInSupervisorKeys());
        } catch (e) { return []; }
    }
    /** Mapping roster people tagged with each selected date, in
        the shape buildExportRows expects (total 0 — the roster
        carries no dashboard figures; captures show 0 in the
        register and live on the dashboard itself). */
    function clockInMappingPeople(dateKeys) {
        try {
            var roster = clockInMappingRoster();
            var out = [];
            (dateKeys || []).forEach(function (dk) {
                roster.forEach(function (p) { out.push({ username: p.username, fullname: p.fullname, total: 0, status: '', group: p.group, dateKey: dk }); });
            });
            return out;
        } catch (e) { return []; }
    }
    function clockInGrantSupervisor(uid) {
        if (!ciIsAdmin()) { ciShowStatus('Only the admin can grant supervisor access', 'error'); return Promise.resolve(false); }
        uid = String(uid || '').trim();
        if (!uid) return Promise.resolve(false);
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized || typeof database === 'undefined') { ciShowStatus('Not connected — try again when signed in', 'error'); return Promise.resolve(false); }
            return database.ref('supervisors/' + uid).set(true).then(function () {
                clockInSupervisors[uid] = true;
                ciShowStatus('Supervisor access granted', 'success');
                if (clockInViewOn) clockInRender();
                return true;
            }).catch(function (err) {
                ciShowStatus(ciIsWriteDenied(err) ? 'Could not grant access — only Immanuel (the account owner) can change supervisor access.' : 'Could not grant access — try again.', 'error');
                return false;
            });
        } catch (e) { return Promise.resolve(false); }
    }
    function clockInRevokeSupervisor(uid) {
        if (!ciIsAdmin()) { ciShowStatus('Only the admin can revoke supervisor access', 'error'); return Promise.resolve(false); }
        uid = String(uid || '').trim();
        if (!uid) return Promise.resolve(false);
        try {
            if (typeof firebaseInitialized === 'undefined' || !firebaseInitialized || typeof database === 'undefined') { ciShowStatus('Not connected — try again when signed in', 'error'); return Promise.resolve(false); }
            return database.ref('supervisors/' + uid).remove().then(function () {
                delete clockInSupervisors[uid];
                ciShowStatus('Supervisor access revoked', 'success');
                if (clockInViewOn) clockInRender();
                return true;
            }).catch(function (err) {
                ciShowStatus(ciIsWriteDenied(err) ? 'Could not revoke access — only Immanuel (the account owner) can change supervisor access.' : 'Could not revoke access — try again.', 'error');
                return false;
            });
        } catch (e) { return Promise.resolve(false); }
    }
    function clockInGrantSupervisorByInput() {
        var inp = ciEl('ciSupUid');
        var uid = inp ? inp.value : '';
        if (!String(uid || '').trim()) { ciShowStatus('Type or pick the supervisor first', 'error'); return; }
        clockInGrantSupervisor(uid);
        if (inp) inp.value = '';
    }
    /* Collapsible (v18.2): collapsed by default — the admin clicks
       the arrow to reach the grant / revoke buttons. The open state
       lives in clockInSupSectionOpen and survives re-renders, so
       granting access does not snap the section shut again. */
    function clockInToggleSupSection() {
        clockInSupSectionOpen = !clockInSupSectionOpen;
        if (clockInViewOn) clockInRender();
    }
    function clockInSupervisorSectionHtml() {
        var arrow = clockInSupSectionOpen ? '▾' : '▸';
        var head = '<button onclick="clockInToggleSupSection()" style="background:none;border:0;padding:0;cursor:pointer;font-weight:800;font-size:0.95rem;color:#0f172a;text-align:left;">' + arrow + ' 🔑 Supervisor access — who can verify clock-ins</button>';
        if (!clockInSupSectionOpen) {
            return '<div style="' + clockInCardStyle() + '">' + head + '</div>';
        }
        var rows = {};
        clockInSupervisorList.forEach(function (p) { rows[p.uid] = p.email || ''; });
        Object.keys(clockInSupervisors).forEach(function (uid) { if (!(uid in rows)) rows[uid] = ''; });
        var uids = Object.keys(rows).sort(function (a, b) { return String(rows[a] || a).localeCompare(String(rows[b] || b)); });
        var body = '';
        if (!clockInSupLoaded) {
            body = '<div style="font-size:12px;color:#64748b;">Loading supervisors…</div>';
            try { clockInLoadSupervisors(); } catch (e) {}
        } else if (!uids.length) {
            body = '<div style="font-size:12px;color:#64748b;">No supervisors found.' + (clockInSupLoadFailed ? ' The staff list could not be loaded — type the person\'s sign-in UID below to grant access.' : ' Add someone as a supervisor in Field Manager → Users &amp; Staff first.') + '</div>';
        } else {
            body = '<div style="display:flex;flex-direction:column;gap:6px;">' + uids.map(function (uid) {
                var granted = !!clockInSupervisors[uid];
                var label = rows[uid] ? ciEsc(rows[uid]) + ' <span style="color:#94a3b8;font-size:11px;">(' + ciEsc(uid) + ')</span>' : ciEsc(uid);
                var btn = granted
                    ? '<button onclick="clockInRevokeSupervisor(\'' + ciJsStr(uid) + '\')" style="font-size:11px;padding:4px 10px;background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;border-radius:6px;cursor:pointer;font-weight:700;">Revoke</button>'
                    : '<button onclick="clockInGrantSupervisor(\'' + ciJsStr(uid) + '\')" style="font-size:11px;padding:4px 10px;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:6px;cursor:pointer;font-weight:700;">✓ Grant access</button>';
                return '<div style="display:flex;align-items:center;gap:8px;justify-content:space-between;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:8px 10px;"><span style="font-size:12px;">' + label + (granted ? ' <span style="color:#166534;font-weight:700;">· can verify</span>' : ' <span style="color:#94a3b8;">· no access yet</span>') + '</span>' + btn + '</div>';
            }).join('') + '</div>';
        }
        return '<div style="' + clockInCardStyle() + '">' +
            '<div style="margin-bottom:4px;">' + head + '</div>' +
            '<div style="font-size:12px;color:#475569;margin-bottom:10px;">Supervisors verify attendance and record field video confirmations. Only you (the admin) can grant this — the database rules only let your account and the people listed here write clock-in records. A supervisor who has not been granted access yet sees a plain message instead of a silent failure.</div>' +
            body +
            '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:center;"><input id="ciSupUid" type="text" placeholder="Sign-in UID (if someone is missing above)" autocomplete="off" style="flex:1;min-width:240px;border:1.5px solid #cbd5e1;border-radius:8px;padding:9px;font-size:13px;">' +
            '<button onclick="clockInGrantSupervisorByInput()" style="background:#2563eb;color:#fff;border:0;border-radius:8px;padding:9px 16px;font-weight:700;cursor:pointer;">Grant access</button>' +
            '<button onclick="clockInLoadSupervisors()" style="background:#e2e8f0;border:0;border-radius:8px;padding:9px 14px;font-weight:700;cursor:pointer;">↻ Refresh list</button></div>' +
            '<div style="font-size:11px;color:#94a3b8;margin-top:8px;">A person\'s UID is in Field Manager → Users &amp; Staff. Make someone a supervisor there first (set their role to supervisor), then grant them here.</div>' +
        '</div>';
    }

    /* ---------- Status / Remark hooks (Classic + paired remark) ----------
       Called from buildStatusCellWithOverride / buildRemarkCellEditable
       in index.html as a single call-out. Returns '' when the
       integration does not apply, so those functions render exactly
       as before. Only 'present' rows are ever overridden — an
       Absent / Sick / Excused row already explains itself. */
    function clockInBadgeHtml(st) {
        if (st === 'none') return '<span style="background:#fee2e2;color:#991b1b;padding:2px 6px;border-radius:4px;font-size:10px;font-weight:700;white-space:nowrap;">' + NO_CLOCKIN_TEXT + '</span>';
        if (st === 'pending') return '<span style="background:#fef3c7;color:#92400e;padding:2px 6px;border-radius:4px;font-size:10px;font-weight:700;white-space:nowrap;">' + PENDING_TEXT + '</span>';
        if (st === 'verified') return '<span style="background:#dcfce7;color:#166534;padding:2px 6px;border-radius:4px;font-size:10px;font-weight:700;white-space:nowrap;">&#10003; Clocked in</span>';
        return '';
    }
    function clockInStatusCellHtml(r, group, index, isDateRange) {
        try {
            if (!r) return '';
            var rowStatus = r.status || 'present';
            /* v18.8: an Absent row that HAS work (total > 0) but no
               clock-in is the clock-in rule's own doing — show the
               same "No clockin detected" badge and a button that
               marks the person clocked in (creates the verified
               record for the report date AND makes their work
               count). A manually Absent row with no work, or a
               Sick / Excused / supervision row, already explains
               itself and is left alone. */
            var isAutoAbsent = rowStatus === 'absent' && (r.total || 0) > 0;
            if (!isAutoAbsent && rowStatus !== 'present') return '';
            var st = api.rowStateForDashboard(ciMap(), r.username, ciReport() || {}, ciStartDate());
            if (st === 'off' || st === 'verified') return '';
            if (isAutoAbsent && st !== 'none') return '';
            var html = clockInBadgeHtml(st);
            var admin = ciIsAdmin();
            if (api.canTableVerify(admin, clockInRole) && !isDateRange) {
                var btnLabel = isAutoAbsent ? '&#10003; Mark clocked in' : '&#10003; Verify';
                html += '<div style="margin-top:3px;"><button onclick="clockInVerifyFromTable(\'' + ciJsStr(r.username) + '\')" class="no-print" style="font-size:9px;padding:2px 8px;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:4px;cursor:pointer;font-weight:700;">' + btnLabel + '</button></div>';
            }
            if (admin) {
                var ov = '';
                try { ov = (typeof perfOv === 'function' ? ((perfOv(r.username) || {}).customStatus || '') : ''); } catch (e) {}
                html += '<input class="remark-input" style="width:96px;font-size:9px;margin-top:3px;" value="' + ciEsc(ov) + '" placeholder="custom status…" onchange="setCustomStatus(\'' + ciJsStr(r.username) + '\', this.value)" title="Type a task-specific status e.g. \'On RPU task\', \'Office duty\'. Leave blank to use the automatic status with % of target.">';
            }
            return html;
        } catch (e) { return ''; }
    }
    function clockInRemarkHtml(r, isDateRange) {
        try {
            if (!r) return '';
            var rowStatus = r.status || 'present';
            /* v18.8: same extension as the Status cell — an Absent
               row with work and no clock-in explains itself here
               too, so the reason for the Absent is visible in the
               Remark as well as the Status cell. */
            var isAutoAbsent = rowStatus === 'absent' && (r.total || 0) > 0;
            if (!isAutoAbsent && rowStatus !== 'present') return '';
            var st = api.rowStateForDashboard(ciMap(), r.username, ciReport() || {}, ciStartDate());
            if (isAutoAbsent && st !== 'none') return '';
            if (st === 'none') return '<div data-ci-note="1" style="font-size:9px;color:#991b1b;font-weight:700;line-height:1.3;">&#128683; ' + NO_CLOCKIN_TEXT + '</div>';
            if (st === 'pending') return '<div data-ci-note="1" style="font-size:9px;color:#b45309;font-weight:700;line-height:1.3;">&#9203; ' + PENDING_TEXT + '</div>';
            return '';
        } catch (e) { return ''; }
    }

    /* ---------- Command Center patch ----------
       ccTable() is Worker B's region — never edited. Instead the
       Clock-In view wraps it: after every CC render, matching rows
       (by group, then full name) get the same clock-in Status /
       Remark treatment as Classic. A re-render rebuilds the cells,
       so the patch can never duplicate. */
    function clockInPatchCcTable() {
        try {
            var tbl = ciEl('ccTbl');
            if (!tbl || !ciStartDate()) return;
            var report = ciReport();
            if (!report) return;
            var gn = { aedc: 'AEDC', bss: 'BSS', nysc: 'NYSC' };
            var groups = ['aedc', 'bss', 'nysc'].filter(function (g) {
                try { return (typeof ccG === 'undefined' || ccG === 'ALL' || gn[g] === ccG); } catch (e) { return true; }
            });
            var tables = tbl.querySelectorAll('.tw table');
            var isRange = !!report.isDateRange;
            var admin = ciIsAdmin();
            var canTable = api.canTableVerify(admin, clockInRole);
            tables.forEach(function (table, ti) {
                var g = groups[ti];
                if (!g) return;
                var rows = ((report[g] || {}).results || []);
                var byName = {};
                rows.forEach(function (r) { byName[String(r.fullname || '').trim()] = r; });
                var body = table.querySelector('tbody');
                if (!body) return;
                Array.prototype.forEach.call(body.rows, function (tr) {
                    var cells = tr.cells;
                    if (!cells || cells.length < 12) return;
                    var r = byName[(cells[1].textContent || '').trim()];
                    if (!r) return;
                    /* v18.8: same extension as the Classic Status
                       cell — an Absent row with work and no
                       clock-in gets the badge and the button too,
                       keeping its "Absent" label above them. */
                    var rowStatus = r.status || 'present';
                    var isAutoAbsent = rowStatus === 'absent' && (r.total || 0) > 0;
                    if (!isAutoAbsent && rowStatus !== 'present') return;
                    var st = api.rowStateForDashboard(ciMap(), r.username, report, ciStartDate());
                    if (st !== 'none' && st !== 'pending') return;
                    if (isAutoAbsent && st !== 'none') return;
                    var badge = clockInBadgeHtml(st);
                    if (canTable && !isRange) {
                        var btnLabel = isAutoAbsent ? '&#10003; Mark clocked in' : '&#10003; Verify';
                        badge += '<div style="margin-top:3px;"><button onclick="clockInVerifyFromTable(\'' + ciJsStr(r.username) + '\')" class="no-print" style="font-size:9px;padding:2px 8px;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:4px;cursor:pointer;font-weight:700;">' + btnLabel + '</button></div>';
                    }
                    cells[9].innerHTML = (isAutoAbsent ? '<div style="font-weight:700;color:#991b1b;">Absent</div>' : '') + badge;
                    var note = clockInRemarkHtml(r, isRange);
                    if (note && !cells[11].querySelector('[data-ci-note]')) cells[11].innerHTML = cells[11].innerHTML + note;
                });
            });
        } catch (e) { /* never break the Command Center */ }
    }

    /* ---------- View switching (Classic / Command Center / Clock-In) ---------- */
    function clockInIsOn() { return clockInViewOn; }
    function clockInApplyMode(on, opts) {
        try {
            clockInViewOn = !!on;
            var cap = ciEl('dashboardCapture');
            if (cap) cap.classList.toggle('ci-on', !!on);
            var btn = ciEl('clockInToggleBtn');
            if (btn) {
                btn.innerHTML = on ? '&#8592; Dashboard' : '&#128338; Clock-In';
                /* The ghost-work review is admin-only (v18.2): the
                   button hint must not tell anyone else it exists. */
                btn.title = on ? 'Back to the dashboard' : (ciIsAdmin() ? 'Open the in-house clock-in register and ghost-work review' : 'Open the in-house clock-in register');
            }
            try { localStorage.setItem('eih_view', on ? 'clockin' : 'classic'); } catch (e) {}
            if (on) {
                try { if (_ccApplyModeOrig) _ccApplyModeOrig(false); } catch (e) {}
                if (!clockInViewDate) clockInViewDate = clockInDefaultDate();
                if (!clockInViewEnd) clockInViewEnd = clockInViewDate;
                clockInRender();
                /* v18.6: load the shared register for the date this
                   view shows — the view used to show 0 verified
                   whenever no dashboard was published for the date,
                   even when supervisors had clocked people in. */
                clockInLoadDates(clockInViewDateKeys());
                clockInLoadViewDashboards(clockInViewDateKeys());
                /* v18.8: supervisor names for the roster exclusion
                   (Field Manager enumerator records — fails
                   silently for public viewers, who cannot read
                   the collection). */
                clockInLoadSupervisorNames();
                var h = ciEl('dashboardDateHeader');
                if (h) h.innerHTML = '&#128338; Clock-In — in-house attendance';
            } else {
                var h2 = ciEl('dashboardDateHeader');
                if (h2) {
                    try { h2.innerHTML = (typeof ccTitle === 'function') ? ccTitle() : h2.innerHTML; } catch (e) {}
                }
                if (!opts || !opts.silent) {
                    try { if (_ccApplyModeOrig) _ccApplyModeOrig(false); } catch (e) {}
                }
            }
        } catch (e) { /* never break view switching */ }
    }
    function clockInDefaultDate() {
        try {
            var report = ciReport();
            if (report && report.dateKey && !report.isDateRange) return report.dateKey;
        } catch (e) {}
        return api.todayKey();
    }
    /** The date a clock-in is stamped with: the date this view is
        showing (the register date), never the device clock alone.
        The register, the box text and the record all use this one
        date, so a clock-in can never land on a date the register
        is not showing. Falls back to the device's today when the
        view has no date yet. */
    function clockInStampDate() { return clockInViewDate || api.todayKey(); }
    function clockInViewDateKeys() {
        if (clockInViewRange) {
            var s = clockInViewDate, e = clockInViewEnd || clockInViewDate;
            if (!s) return [];
            try { if (typeof enumerateDateKeys === 'function') return enumerateDateKeys(s, e); } catch (err) {}
            var out = [], cur = new Date(s + 'T00:00:00'), end = new Date((e || s) + 'T00:00:00');
            while (cur <= end) { out.push(api.todayKey(cur)); cur.setDate(cur.getDate() + 1); if (out.length > 366) break; }
            return out;
        }
        return clockInViewDate ? [clockInViewDate] : [];
    }
    /** Roster for the Clock-In view: each selected date's OWN
        SAVED dashboard (clockInViewDash, v18.7) — the durable
        record. v18.8: this is used ONLY by the ghost-work (b)
        "Captures, no clock-in" check now, which still needs a
        saved dashboard's rows (capture counts). The register
        roster comes from the enumeration mapping instead
        (clockInMappingPeople) — never from any dashboard. */
    function clockInDashboardPeople() {
        try {
            var keys = clockInViewDateKeys();
            var byDate = {};
            keys.forEach(function (dk) {
                if (clockInViewDash[dk]) byDate[dk] = clockInViewDash[dk];
            });
            return api.dashboardPeopleForDates(byDate, keys);
        } catch (e) { return []; }
    }
    function clockInStaffList() {
        var out = {}, order = [];
        var add = function (username, fullname) {
            var u = api.normUsername(username);
            if (!u || out[u]) return;
            out[u] = fullname || u;
            order.push(u);
        };
        try {
            clockInDashboardPeople().forEach(function (p) { add(p.username, p.fullname); });
        } catch (e) {}
        try {
            if (typeof usernameMappings !== 'undefined' && usernameMappings) {
                ['aedc', 'bss', 'nysc'].forEach(function (g) {
                    var m = usernameMappings[g];
                    if (m && m.forEach) m.forEach(function (fullname, username) { add(username, fullname); });
                });
            }
        } catch (e) {}
        try {
            Object.keys(ciStaffIds()).forEach(function (u) { add(u, ''); });
        } catch (e) {}
        order.sort(function (a, b) { return String(out[a]).localeCompare(String(out[b])); });
        return order.map(function (u) { return { username: u, fullname: out[u] }; });
    }
    function clockInExportRowSet() {
        var dateKeys = clockInViewDateKeys();
        return api.buildExportRows({
            people: clockInMappingPeople(dateKeys),
            dateKeys: dateKeys,
            clockIns: ciMap(),
            startDate: ciStartDate(),
            staffIds: ciStaffIds(),
            phones: ciPhones(),
            filters: { q: clockInFilterQ, loc: clockInFilterLoc, st: clockInFilterSt }
        });
    }
    function clockInRunGhost() {
        var dateKeys = clockInViewDateKeys();
        var custRows = null;
        try { custRows = (typeof uploadedData !== 'undefined' && uploadedData) ? uploadedData.cust : null; } catch (e) {}
        var stateFn = function (username, dk) { return api.rowStateForDate(ciMap(), username, dk, ciStartDate()); };
        clockInGhost = api.analyzeGhostWork({
            custRows: custRows,
            people: clockInDashboardPeople(),
            clockInState: stateFn,
            dateKeys: dateKeys
        });
        return clockInGhost;
    }

    /* ---------- Render ---------- */
    function clockInCardStyle() {
        return 'background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;margin-bottom:12px;box-shadow:0 1px 3px rgba(0,0,0,0.06);';
    }
    function clockInRender() {
        var root = ciEl('clockInRoot');
        if (!root || !clockInViewOn) return;
        /* v18.6: a re-render rebuilds the whole view, including the
           clock-in input — preserve what the supervisor already
           typed (and the focus), or a load finishing mid-typing
           wipes their input. Intentional clears happen before the
           render (doClockIn / Undo clear the box first), so a
           cleared box stays cleared. */
        var keepInput = null, keepFocus = false;
        try { var _ciIn = ciEl('ciInput'); if (_ciIn) { keepInput = _ciIn.value; keepFocus = (typeof document !== 'undefined' && document.activeElement === _ciIn); } } catch (e) {}
        var canV = api.canVerify(ciIsAdmin(), clockInRole);
        clockInShowAbsent = false; /* absent names collapse again on every full render (v18.2) */
        var startDate = ciStartDate();
        var today = api.todayKey();
        var dateKeys = clockInViewDateKeys();
        var dateLabel = clockInViewRange
            ? (dateKeys.length ? (dateKeys[0] + ' → ' + dateKeys[dateKeys.length - 1] + ' (' + dateKeys.length + ' days)') : '—')
            : (clockInViewDate || '—');
        var lockNote = '<div style="font-size:12px;color:#64748b;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:8px;padding:10px;">🔒 Sign in as admin or supervisor to use this section.</div>';
        var signedOutNote = '';
        try {
            var user = null;
            try { user = (typeof currentUser !== 'undefined' && currentUser) || null; } catch (e) {}
            if (!user) signedOutNote = '<div style="font-size:12px;color:#92400e;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:10px;margin-bottom:12px;">⚠️ Not signed in — sign in as a supervisor or admin to clock someone in. Only a supervisor who is here with the person can record attendance.</div>';
        } catch (e) {}
        var writeNoteHtml = clockInWriteNote ? '<div style="font-size:12px;color:#991b1b;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px;margin-bottom:12px;">⚠️ ' + ciEsc(clockInWriteNote) + ' The record is still shown in the register on this page but was not saved to the shared register.</div>' : '';

        root.innerHTML =
            '<div style="max-width:1080px;margin:0 auto;padding:6px 4px 20px;">' +
            '<div style="' + clockInCardStyle() + 'display:flex;flex-wrap:wrap;align-items:center;gap:10px;justify-content:space-between;">' +
                '<div><div style="font-size:1.25rem;font-weight:800;color:#0f172a;">🕐 Clock-In — in-house attendance</div>' +
                '<div style="font-size:12px;color:#64748b;margin-top:2px;">Physical presence clocks a person in. A field submission alone does not. Anyone going straight to the field needs a video-call confirmation first.</div></div>' +
                '<button onclick="clockInApplyMode(false)" style="background:#e2e8f0;border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;">← Back to dashboard</button>' +
            '</div>' +
            signedOutNote +
            writeNoteHtml +
            /* Start date (admin only — supervisors see it read-only) */
            '<div style="' + clockInCardStyle() + '">' +
                '<div style="font-weight:800;font-size:0.95rem;margin-bottom:4px;">📅 Clock-in start date</div>' +
                (ciIsAdmin()
                    ? '<div style="font-size:12px;color:#475569;margin-bottom:8px;">' + (startDate
                        ? 'Checking applies from <b>' + ciEsc(startDate) + '</b>. Dates before that render exactly as before, so old reports do not change.'
                        : 'Not set yet — clock-in checks are <b>off</b> and the dashboard renders as today. The first clock-in sets it to that day automatically.') + '</div>' +
                      '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;"><input id="ciStartDate" type="date" value="' + ciEsc(startDate || today) + '" style="border:1.5px solid #cbd5e1;border-radius:8px;padding:9px;font-size:14px;">' +
                      '<button onclick="clockInSetStartDate()" style="background:#2563eb;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;">Set start date</button></div>'
                    : '<div style="font-size:12px;color:#475569;">' + (startDate ? 'Checking applies from <b>' + ciEsc(startDate) + '</b>.' : 'Not set yet — clock-in checks are off.') + ' Only an admin can change it.</div>') +
            '</div>' +
            /* Supervisor access (admin only) */
            (ciIsAdmin() ? clockInSupervisorSectionHtml() : '') +
            /* Clock-in box — v18.2 item 3: NOT rendered at all in
               the public (unsigned) view, so there is no input, no
               radios and no button to find there. Supervisors and
               the admin keep it. (v18.1: the supervisor standing
               with the person IS the physical verification, so the
               record is verified straight away. An unsigned
               terminal records nothing at all.) */
            (canV ? '<div style="' + clockInCardStyle() + '">' +
                '<div style="font-weight:800;font-size:0.95rem;margin-bottom:4px;">👋 Clock in — supervisor records attendance</div>' +
                '<div style="font-size:12px;color:#475569;margin-bottom:10px;">You are the supervisor (or admin) standing with the person. Enter their <b>Staff ID card number</b> or <b>phone / WhatsApp number</b> — their name pops up first, then you confirm. Clocking in for <b>' + ciEsc(clockInStampDate()) + '</b>.</div>' +
                '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;"><input id="ciInput" type="text" placeholder="Staff ID card no. or phone no." autocomplete="off" style="flex:1;min-width:240px;border:2px solid #2563eb;border-radius:10px;padding:14px;font-size:18px;" onkeydown="if(event.key===\'Enter\'){clockInDoClockIn();}" oninput="clockInPreviewDebounced()">' +
                '<label style="font-size:13px;font-weight:700;display:flex;gap:6px;align-items:center;white-space:nowrap;"><input type="radio" name="ciLocChoice" value="Office" checked> Office</label>' +
                '<label style="font-size:13px;font-weight:700;display:flex;gap:6px;align-items:center;white-space:nowrap;"><input type="radio" name="ciLocChoice" value="Field"> Field — video call confirmed</label>' +
                '<button id="ciClockInBtn" onclick="clockInDoClockIn()" ' + (canV ? '' : 'disabled ') + 'style="background:#16a34a;color:#fff;border:0;border-radius:10px;padding:14px 26px;font-weight:800;font-size:16px;cursor:pointer;">🕐 Clock in</button></div>' +
                '<div id="ciPreview" style="margin-top:10px;">' + clockInPreviewHtml() + '</div>' +
                '<div id="ciResult" style="margin-top:10px;">' + clockInResultHtml() + '</div>' +
                '<div style="font-size:12px;color:#64748b;margin-top:10px;">Going straight to the field? There is no self-service field clock-in — choose <b>Field</b> above after the video call, once you have seen where they are working. Your name is recorded on it.</div>' +
            '</div>' : '') +
            /* Register */
            '<div style="' + clockInCardStyle() + '" id="ciRegisterCard">' +                '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;justify-content:space-between;"><div style="font-weight:800;font-size:0.95rem;">📋 Register — ' + ciEsc(dateLabel) + '</div>' +
                '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;font-size:12px;">' +
                    '<select id="ciMode" onchange="clockInSetView(this.value)" style="border:1px solid #cbd5e1;border-radius:6px;padding:6px;"><option value="single"' + (clockInViewRange ? '' : ' selected') + '>Single date</option><option value="range"' + (clockInViewRange ? ' selected' : '') + '>Date range</option></select>' +
                    '<input id="ciDate" type="date" value="' + ciEsc(clockInViewDate || today) + '" onchange="clockInSetViewDate(this.value)" style="border:1px solid #cbd5e1;border-radius:6px;padding:6px;">' +
                    (clockInViewRange ? '<input id="ciDateEnd" type="date" value="' + ciEsc(clockInViewEnd || clockInViewDate || today) + '" onchange="clockInSetViewEnd(this.value)" style="border:1px solid #cbd5e1;border-radius:6px;padding:6px;">' : '') +
                    '<input id="ciQ" type="text" placeholder="Search person…" value="' + ciEsc(clockInFilterQ) + '" oninput="clockInSetFilter(\'q\', this.value)" style="border:1px solid #cbd5e1;border-radius:6px;padding:6px;width:130px;">' +
                    '<select id="ciLoc" onchange="clockInSetFilter(\'loc\', this.value)" style="border:1px solid #cbd5e1;border-radius:6px;padding:6px;"><option value="all"' + (clockInFilterLoc === 'all' ? ' selected' : '') + '>All locations</option><option value="Office"' + (clockInFilterLoc === 'Office' ? ' selected' : '') + '>Office</option><option value="Field"' + (clockInFilterLoc === 'Field' ? ' selected' : '') + '>Field</option></select>' +
                    '<select id="ciSt" onchange="clockInSetFilter(\'st\', this.value)" style="border:1px solid #cbd5e1;border-radius:6px;padding:6px;"><option value="all"' + (clockInFilterSt === 'all' ? ' selected' : '') + '>All statuses</option><option value="verified"' + (clockInFilterSt === 'verified' ? ' selected' : '') + '>Verified</option><option value="no clock-in"' + (clockInFilterSt === 'no clock-in' ? ' selected' : '') + '>No clock-in</option></select>' +
                '</div></div>' +
                '<div id="ciRegisterCounts" style="font-size:12px;color:#475569;margin:8px 0;"></div>' +
                '<div id="ciRegisterBody" style="overflow-x:auto;"></div>' +
            '</div>' +
            /* Records on other dates (admin only, v18.6): if a
               clock-in was saved under a different date, find it
               here — this lists every date in the shared register,
               with or without a published report. Read-only. */
            (ciIsAdmin() ? '<div style="' + clockInCardStyle() + '">' +
                '<div style="font-weight:800;font-size:0.95rem;margin-bottom:4px;">🔍 Records on other dates</div>' +
                '<div style="font-size:12px;color:#475569;margin-bottom:8px;">Lists every date in the shared clock-in register, with or without a published report for that date. Click a date to open its register.</div>' +
                '<div><button onclick="clockInScanAllDates()" style="background:#e2e8f0;border:0;border-radius:8px;padding:9px 14px;font-weight:700;cursor:pointer;">🔍 Scan all dates</button></div>' +
                '<div id="ciDateScanBody" style="margin-top:8px;">' + clockInDateScanHtml() + '</div>' +
            '</div>' : '') +
            /* Ghost analysis — ADMIN ONLY (v18.2). Supervisors and
               public viewers see nothing of it: no section, no
               flags, no caveat note, no mention that the checks
               exist. The analysis and the admin review actions
               stay exactly as built, behind this gate. */
            (ciIsAdmin() ? '<div style="' + clockInCardStyle() + '">' +
                '<div style="font-weight:800;font-size:0.95rem;margin-bottom:4px;">🕵️ Possible ghost work — ' + ciEsc(dateLabel) + '</div>' +
                '<div id="ciGhostBody"></div>' +
            '</div>' : '') +
            /* Exports (admin / supervisor) */
            '<div style="' + clockInCardStyle() + '">' +
                '<div style="font-weight:800;font-size:0.95rem;margin-bottom:4px;">⬇️ Export</div>' +
                (canV
                    ? '<div style="font-size:12px;color:#475569;margin-bottom:10px;">Exports honour the filters and date / range above: name, username, staff ID, phone, date, clock-in time, location, method, status, verified-by.</div>' +
                      '<div style="display:flex;gap:8px;flex-wrap:wrap;"><button onclick="clockInExportXlsx()" style="background:#16a34a;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;">📗 Excel (.xlsx)</button>' +
                      '<button onclick="clockInExportHtml()" style="background:#2563eb;color:#fff;border:0;border-radius:8px;padding:10px 16px;font-weight:700;cursor:pointer;">🌐 HTML (printable)</button></div>'
                    : lockNote) +
            '</div>' +
            '</div>';
        clockInRenderRegister();
        if (ciIsAdmin()) clockInRenderGhost(); /* admin only (v18.2) */
        if (keepInput !== null) { try { var _ciIn2 = ciEl('ciInput'); if (_ciIn2) { _ciIn2.value = keepInput; if (keepFocus) _ciIn2.focus(); } } catch (e) {} }
    }
    function clockInResultHtml() {
        var r = clockInLastResult;
        if (!r) return '<span style="font-size:12px;color:#94a3b8;">Your result will show here.</span>';
        if (r.kind === 'ok') return '<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:10px;font-size:14px;color:#166534;"><b>✓ ' + ciEsc(r.text) + '</b><div style="font-size:12px;margin-top:2px;">' + ciEsc(r.sub || '') + '</div>' + (r.u && r.d ? '<button onclick="clockInUndoClockIn(\'' + ciJsStr(r.u) + '\',\'' + ciJsStr(r.d) + '\')" style="margin-top:8px;font-size:12px;padding:6px 12px;background:#fff;border:1px solid #86efac;border-radius:6px;color:#166534;font-weight:700;cursor:pointer;">↩ Undo this clock-in</button>' : '') + '</div>';
        if (r.kind === 'undone') return '<div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:10px;font-size:14px;color:#334155;"><b>↩ ' + ciEsc(r.text) + '</b></div>';
        if (r.kind === 'already') return '<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:10px;font-size:14px;color:#92400e;"><b>⚠️ ' + ciEsc(r.text) + '</b><div style="font-size:12px;margin-top:2px;">' + ciEsc(r.sub || '') + '</div></div>';
        return '<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px;font-size:14px;color:#991b1b;"><b>✕ ' + ciEsc(r.text) + '</b><div style="font-size:12px;margin-top:2px;">' + ciEsc(r.sub || '') + '</div></div>';
    }
    /* Register table (v18.2) — privacy, colour, order, collapsed absent:
       - NO Staff ID / phone columns anywhere in the table (they stay
         in the export rows and the Excel/HTML exports).
       - Present first, earliest clock-in first (sortRegisterRows);
         absent at the bottom, alphabetical.
       - Verified rows get a soft-green tint, legacy pending rows a
         soft-amber tint, absent rows stay plain.
       - Absent names are hidden by default behind the toggle below
         the table; the toggle count is the absent number after the
         other filters. Default is collapsed on every full render
         (clockInRender resets clockInShowAbsent).
       - Delete only shows on a row WITH a clock-in record (verified
         or legacy pending). A no-clock-in row never shows it, and a
         blank-status row (checks off, no start date) never shows
         any action at all — the old `status !== 'no clock-in'`
         gate would have shown buttons there.
       - No paper button and no paper indicator in the table any
         more (v18.2): the `paper` field stays on records and in
         the exports, but nothing in the view sets or shows it. */
    function clockInToggleAbsent() {
        clockInShowAbsent = !clockInShowAbsent;
        clockInRenderRegister();
    }
    function clockInRegisterRowHtml(r, canV) {
        var badge = r.status === 'verified' ? '<span style="background:#dcfce7;color:#166534;padding:2px 6px;border-radius:4px;font-weight:700;">✓ Verified</span>'
            : r.status === 'pending' ? '<span style="background:#fef3c7;color:#92400e;padding:2px 6px;border-radius:4px;font-weight:700;">Pending</span>'
            : '<span style="background:#fee2e2;color:#991b1b;padding:2px 6px;border-radius:4px;font-weight:700;">No clock-in</span>';
        var method = r.method === 'id' ? 'ID card' : r.method === 'phone' ? 'Phone' : r.method === 'video' ? 'Video call' : r.method === 'admin' ? 'Admin confirmed' : '—';
        var acts = '';
        if (canV && (r.status === 'verified' || r.status === 'pending')) {
            if (r.status === 'pending') acts += '<button onclick="clockInVerify(\'' + ciJsStr(r.username) + '\',\'' + r.date + '\')" style="font-size:11px;padding:3px 8px;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:4px;cursor:pointer;font-weight:700;margin-right:4px;">✓ Verify</button>';
            acts += '<button onclick="clockInDeleteRecord(\'' + ciJsStr(r.username) + '\',\'' + r.date + '\')" style="font-size:11px;padding:3px 8px;background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;border-radius:4px;cursor:pointer;">✕ Delete</button>';
        }
        var tint = r.status === 'verified' ? ' style="background:#f0fdf4;"' : r.status === 'pending' ? ' style="background:#fffbeb;"' : '';
        return '<tr' + tint + '><td style="border:1px solid #e2e8f0;padding:6px 8px;font-weight:600;">' + ciEsc(r.name) + '<div style="font-size:10px;color:#94a3b8;font-weight:400;">' + ciEsc(r.username) + '</div></td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + ciEsc(r.date) + '</td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + ciEsc(r.time || '—') + '</td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + ciEsc(r.location || '—') + '</td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + method + '</td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + badge + '</td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + ciEsc(r.verifiedBy || '—') + '</td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;text-align:center;">' + (r.captures || 0) + '</td>' +
            '<td style="border:1px solid #e2e8f0;padding:6px 8px;white-space:nowrap;">' + acts + '</td></tr>';
    }
    function clockInRenderRegister() {
        var body = ciEl('ciRegisterBody');
        var counts = ciEl('ciRegisterCounts');
        if (!body) return;
        var rows = sortRegisterRows(clockInExportRowSet());
        var startDate = ciStartDate();
        var canV = api.canVerify(ciIsAdmin(), clockInRole);
        var isPresent = function (r) { return r.status === 'verified' || r.status === 'pending'; };
        var present = rows.filter(isPresent);
        var absent = rows.filter(function (r) { return !isPresent(r); });
        var nVer = rows.filter(function (r) { return r.status === 'verified'; }).length;
        /* v18.8: the roster is the enumeration mapping (minus
           supervisors), so the register needs no dashboard at
           all — there is no "no report yet" state any more. All
           mapping staff show at first as not clocked in, until
           they are clocked in and verified, when their status
           changes and they move into the verified list. */
        if (counts) counts.textContent = present.length + ' shown · ' + nVer + ' verified · ' + absent.length + (clockInShowAbsent ? " didn't clock in (shown below)" : " didn't clock in (hidden)") + (startDate ? '' : ' · clock-in checks off (no start date set)');
        if (!rows.length) {
            body.innerHTML = '<div style="font-size:13px;color:#64748b;padding:10px;">No one matches these filters. Clock someone in to see the register.</div>';
            return;
        }
        var head = '<thead><tr style="background:#f8fafc;">' +
            ['Name', 'Date', 'Time', 'Location', 'Method', 'Status', 'Verified by', 'Captures', ''].map(function (h) { return '<th style="text-align:left;border:1px solid #e2e8f0;padding:6px 8px;">' + h + '</th>'; }).join('') +
            '</tr></thead>';
        var tableFor = function (list) {
            return '<table style="width:100%;border-collapse:collapse;font-size:12px;">' + head + '<tbody>' +
                list.map(function (r) { return clockInRegisterRowHtml(r, canV); }).join('') + '</tbody></table>';
        };
        var html = '';
        if (present.length) html += tableFor(present);
        else html += '<div style="font-size:13px;color:#64748b;padding:10px;">Nobody clocked in for this date yet.</div>';
        if (absent.length) {
            html += '<div style="margin-top:10px;"><button id="ciAbsentToggle" onclick="clockInToggleAbsent()" style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:8px;padding:8px 14px;font-weight:700;font-size:12px;cursor:pointer;">' +
                (clockInShowAbsent ? 'Hide those who didn\'t clock in ▾' : 'Show those who didn\'t clock in (' + absent.length + ') ▸') + '</button></div>';
            if (clockInShowAbsent) html += '<div id="ciAbsentBody" style="margin-top:8px;">' + tableFor(absent) + '</div>';
        }
        body.innerHTML = html;
    }
    function clockInRenderGhost() {
        var body = ciEl('ciGhostBody');
        if (!body) return;
        var res = clockInRunGhost();
        var reviews = ciReviews();
        var kindLabel = { a: 'Same model + same DT', b: 'Captures, no clock-in', c: 'Outside usual feeder', d: 'Foreign username' };
        var head = '<div style="font-size:12px;color:#7c2d12;background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:10px;margin-bottom:10px;"><b>⚠️ Read this first:</b> ' + ciEsc(res.caveat) + '</div>';
        if (!res.flags.length) {
            /* v18.7: when the selected date has no SAVED dashboard,
               the no-clock-in check had no roster to check — say so
               instead of implying it ran. v18.8: the register roster
               no longer needs a dashboard (it comes from the
               mapping), but this check still does — it needs the
               saved dashboard's rows and their capture counts. */
            var dashMissing = clockInRosterMissing();
            var dashPending = clockInViewDashPending();
            var noDash = !dashPending && dashMissing.length > 0;
            var why = '';
            if (!res.hasCustRows && noDash) why = ' (customer enumeration rows were not uploaded in this session, so the model + DT checks could not run — and no saved dashboard for ' + dashMissing.map(ciEsc).join(', ') + ' yet (not published), so the no-clock-in check had no roster to check).';
            else if (!res.hasCustRows) why = ' (customer enumeration rows were not uploaded in this session, so the model + DT checks could not run — the no-clock-in check above still ran).';
            else if (noDash) why = ' (no saved dashboard for ' + dashMissing.map(ciEsc).join(', ') + ' yet (not published), so the no-clock-in check had no roster to check).';
            body.innerHTML = head + '<div style="font-size:13px;color:#166534;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;padding:10px;">✅ Nothing flagged for this date / range' + (why || '.') + '</div>';
            return;
        }
        body.innerHTML = head +
            '<div style="font-size:12px;color:#475569;margin-bottom:8px;">' + res.flags.length + ' flag' + (res.flags.length === 1 ? '' : 's') +
            ' — (a) ' + res.counts.a + ' · (b) ' + res.counts.b + ' · (c) ' + res.counts.c + ' · (d) ' + res.counts.d +
            (res.hasCustRows ? '' : ' · <b>customer enumeration rows were not uploaded in this session, so checks (a), (c) and (d) could not run.</b> Upload the file and generate the report, or load the saved dashboard with the file, to check those.') + '</div>' +
            '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:12px;"><thead><tr style="background:#f8fafc;">' +
            ['Flag', 'Evidence', 'People · clock-in', 'Review'].map(function (h) { return '<th style="text-align:left;border:1px solid #e2e8f0;padding:6px 8px;">' + h + '</th>'; }).join('') +
            '</tr></thead><tbody>' +
            res.flags.map(function (f) {
                var rv = reviews[f.id];
                var people = f.users.map(function (u) {
                    return '<div><b>' + ciEsc(u.fullname) + '</b> <span style="color:#64748b;">(' + ciEsc(u.username) + ')</span> — clock-in: <b>' + ciEsc(u.clockIn) + '</b>' + (u.captures ? ' · ' + u.captures + ' captures' : '') + '</div>';
                }).join('');
                var extra = '';
                if (f.kind === 'a') extra = '<div style="font-size:11px;color:#64748b;">DT ' + ciEsc(f.dtId) + ' · model ' + ciEsc(f.model) + ' · ' + f.distanceM + ' m apart · ' + f.gapMin + ' min apart · ' + ciEsc(f.timeA) + ' vs ' + ciEsc(f.timeB) + (f.encounters > 1 ? ' · ' + f.encounters + ' close encounters' : '') + '</div>';
                if (f.kind === 'b') extra = '<div style="font-size:11px;color:#64748b;">' + f.captures + ' captures' + (f.lowCaptures ? ' — just a few' : '') + ' · feeder ' + ciEsc(f.feeder || '—') + '</div>';
                if (f.kind === 'c') extra = '<div style="font-size:11px;color:#64748b;">Usual feeder ' + ciEsc(f.usualFeeder || '—') + ' · ' + f.count + ' capture' + (f.count === 1 ? '' : 's') + ' on ' + ciEsc(f.feeder) + '</div>';
                if (f.kind === 'd') extra = '<div style="font-size:11px;color:#64748b;">Known workers here: ' + ciEsc((f.knownWorkers || []).join(', ')) + ' · ' + f.count + ' capture' + (f.count === 1 ? '' : 's') + '</div>';
                var reviewCell = rv
                    ? '<div style="font-size:11px;font-weight:700;color:' + (rv.s === 'confirmed' ? '#991b1b' : '#166534') + ';">' + (rv.s === 'confirmed' ? '🚩 Confirmed ghost work' : '✓ Reviewed') + '</div><div style="font-size:10px;color:#64748b;">by ' + ciEsc(rv.by || '') + '</div>'
                    : '<button onclick="clockInReviewFlag(\'' + ciJsStr(f.id) + '\',\'reviewed\')" style="font-size:11px;padding:3px 8px;background:#e2e8f0;border:1px solid #cbd5e1;border-radius:4px;cursor:pointer;margin-right:4px;">✓ Reviewed</button>' +
                      '<button onclick="clockInReviewFlag(\'' + ciJsStr(f.id) + '\',\'confirmed\')" style="font-size:11px;padding:3px 8px;background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;border-radius:4px;cursor:pointer;font-weight:700;">🚩 Confirmed ghost work</button>';
                return '<tr><td style="border:1px solid #e2e8f0;padding:6px 8px;font-weight:700;white-space:nowrap;">(' + f.kind + ') ' + ciEsc(kindLabel[f.kind] || f.kind) + '<div style="font-size:10px;color:#94a3b8;font-weight:400;">' + ciEsc(f.dateLabel || '') + '</div></td>' +
                    '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + ciEsc(f.detail) + extra + '</td>' +
                    '<td style="border:1px solid #e2e8f0;padding:6px 8px;">' + people + '</td>' +
                    '<td style="border:1px solid #e2e8f0;padding:6px 8px;white-space:nowrap;">' + reviewCell + '</td></tr>';
            }).join('') + '</tbody></table></div>';
    }

    /* ---------- Actions ---------- */
    function clockInPersonName(username) {
        var p = null;
        try { clockInDashboardPeople().forEach(function (x) { if (api.normUsername(x.username) === api.normUsername(username)) p = x; }); } catch (e) {}
        if (p) return p.fullname || p.username;
        try {
            var list = clockInStaffList();
            for (var i = 0; i < list.length; i++) { if (list[i].username === api.normUsername(username)) return list[i].fullname || list[i].username; }
        } catch (e) {}
        return username;
    }
    /** Re-render after a local change (dashboard rows + Clock-In
        view). No save — callers that change the shared register
        persist first (clockInPersistThen) and refresh here once
        the write confirms, so the screen never shows a change
        the shared register refused. */
    function clockInRefresh(dk) {
        try { if (typeof updateDashboard === 'function') updateDashboard(); } catch (e) {}
        if (clockInViewOn) clockInRender();
    }
    /* ---------- Name-first supervisor flow (v18.1) ----------
       The supervisor standing with the person IS the physical
       verification, so there is no pending step: the record is
       verified straight away. An unsigned terminal records nothing
       at all — no pending record, no on-device queue waiting for a
       later sign-in (that was the loophole v18.1 closes). */
    function clockInCanClockIn() { return api.canVerify(ciIsAdmin(), clockInRole); }
    function clockInChosenLocation() {
        try {
            var el = document.querySelector('input[name="ciLocChoice"]:checked');
            return el && el.value === 'Field' ? 'Field' : 'Office';
        } catch (e) { return 'Office'; }
    }
    function clockInPreviewForInput(raw) {
        var found = api.identifyPerson(raw, ciStaffIds(), ciPhones());
        if (!found) return { kind: 'notfound', input: String(raw || '').trim() };
        var dk = clockInStampDate();
        var rec = ciMap()[api.recordKey(found.username, dk)];
        if (rec) return { kind: 'already', username: found.username, via: found.via, input: String(raw || '').trim(), record: rec };
        return { kind: 'found', username: found.username, via: found.via, input: String(raw || '').trim() };
    }
    function clockInPreviewHtml() {
        var p = clockInPreview;
        if (!p) return '<span style="font-size:12px;color:#94a3b8;">Type a Staff ID card number or phone number — the person\'s name will pop up here before anything is recorded.</span>';
        if (p.kind === 'unsigned') return '<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px;font-size:13px;color:#991b1b;"><b>Sign in as a supervisor or admin to clock someone in.</b><div style="font-size:12px;margin-top:2px;">Only a supervisor who is here with the person can record attendance. Nothing was recorded.</div></div>';
        if (p.kind === 'notfound') return '<div style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px;font-size:13px;color:#991b1b;"><b>No staff found for "' + ciEsc(p.input) + '".</b><div style="font-size:12px;margin-top:2px;">Check the Staff ID card number or phone number — it must match the Staff ID or WhatsApp number saved for that person. Nothing was recorded.</div></div>';
        var name = clockInPersonName(p.username);
        if (p.kind === 'already') {
            var r0 = p.record || {};
            return '<div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:10px;font-size:13px;color:#92400e;"><b>⚠️ ' + ciEsc(name) + ' already clocked in today.</b><div style="font-size:12px;margin-top:2px;">Clocked in at ' + ciEsc(r0.t || '—') + ' (' + ciEsc(r0.loc || 'Office') + ', ' + (r0.m === 'id' ? 'ID card' : r0.m === 'phone' ? 'phone' : ciEsc(r0.m || '')) + ') — status: ' + (r0.st === 'verified' ? 'verified' : 'pending supervisor approval') + '. Use Delete in the register below if this is a mistake.</div></div>';
        }
        return '<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:10px;font-size:14px;color:#1e40af;"><b>👤 ' + ciEsc(name) + '</b><div style="font-size:12px;margin-top:2px;">Matched by ' + (p.via === 'id' ? 'Staff ID card' : 'phone number') + ' · ' + ciEsc(clockInChosenLocation()) + ' · Press <b>Clock in</b> to confirm — the record is verified straight away.</div></div>';
    }
    function clockInUpdatePreview() {
        var inp = ciEl('ciInput');
        var raw = inp ? inp.value : '';
        if (!String(raw || '').trim()) { clockInPreview = null; clockInPreviewFor = ''; }
        else if (!clockInCanClockIn()) { clockInPreview = { kind: 'unsigned' }; clockInPreviewFor = String(raw).trim(); }
        else { clockInPreview = clockInPreviewForInput(raw); clockInPreviewFor = String(raw).trim(); }
        var box = ciEl('ciPreview');
        if (box) box.innerHTML = clockInPreviewHtml();
        var btn = ciEl('ciClockInBtn');
        if (btn) btn.disabled = !clockInCanClockIn() || !!(clockInPreview && clockInPreview.kind === 'already');
    }
    function clockInPreviewDebounced() {
        try { if (clockInPreviewTimer) clearTimeout(clockInPreviewTimer); } catch (e) {}
        try {
            if (typeof setTimeout === 'function') clockInPreviewTimer = setTimeout(function () { clockInUpdatePreview(); }, 300);
            else clockInUpdatePreview();
        } catch (e) { clockInUpdatePreview(); }
    }
    function clockInDoClockIn() {
        var inp = ciEl('ciInput');
        var raw = inp ? inp.value : '';
        /* Gate: only a signed-in admin/supervisor standing with the
           person can record attendance. An unsigned terminal records
           nothing — no pending record, no on-device queue. */
        if (!clockInCanClockIn()) {
            clockInPreview = { kind: 'unsigned' }; clockInPreviewFor = String(raw || '').trim();
            clockInLastResult = {
                kind: 'error',
                text: 'Sign in as a supervisor or admin to clock someone in.',
                sub: 'Only a supervisor who is here with the person can record attendance. Nothing was recorded.'
            };
            if (clockInViewOn) clockInRender();
            return;
        }
        var found = api.identifyPerson(raw, ciStaffIds(), ciPhones());
        if (!found) {
            clockInPreview = { kind: 'notfound', input: String(raw || '').trim() }; clockInPreviewFor = String(raw || '').trim();
            clockInLastResult = {
                kind: 'notfound',
                text: 'No staff found for "' + String(raw || '').trim() + '".',
                sub: 'Check the Staff ID card number or phone number — it must match the Staff ID or WhatsApp number saved for that person in the mappings. Nothing was recorded.'
            };
            if (clockInViewOn) clockInRender();
            return;
        }
        /* Name first: if the preview is not fresh for what is typed,
           show it and stop — nothing is recorded yet. Pressing Clock
           in (or Enter) again, with the name already showing, goes
           on to the confirmation. */
        if (!clockInPreview || clockInPreviewFor !== String(raw).trim() || clockInPreview.username !== found.username) {
            clockInUpdatePreview();
            return;
        }
        var dk = clockInStampDate();
        clockInEnsureStartDate(dk);
        var existing = ciMap()[api.recordKey(found.username, dk)];
        var name = clockInPersonName(found.username);
        if (existing) {
            clockInLastResult = {
                kind: 'already',
                text: name + ' already clocked in today.',
                sub: 'Clocked in at ' + (existing.t || '—') + ' (' + (existing.loc || 'Office') + ', ' + (existing.m === 'id' ? 'ID card' : existing.m === 'phone' ? 'phone' : existing.m) + ') — status: ' + (existing.st === 'verified' ? 'verified' : 'pending supervisor approval') + '. Ask a supervisor to correct it if this is wrong.'
            };
            if (clockInViewOn) clockInRender();
            return;
        }
        var loc = clockInChosenLocation();
        var by = ciCurrentUserEmail() || (ciIsAdmin() ? 'Admin' : 'Supervisor');
        var method = loc === 'Field' ? 'video' : found.via;
        /* Confirm, naming the person, the location and the verifier —
           then the record is verified straight away, because the
           supervisor standing with the person IS the verification. */
        try {
            if (typeof confirm === 'function' && !confirm('Clock in ' + name + ' — ' + loc + ', verified by you (' + by + ')?')) return;
        } catch (e) {}
        var res = api.clockIn(ciMap(), found.username, { dateKey: dk, via: found.via, input: String(raw).trim(), location: loc, method: method, verified: true, verifiedBy: by });
        if (res.already) {
            clockInLastResult = {
                kind: 'already',
                text: name + ' already clocked in today.',
                sub: 'Clocked in at ' + (res.record.t || '—') + ' (' + (res.record.loc || 'Office') + ') — status: ' + (res.record.st === 'verified' ? 'verified' : 'pending supervisor approval') + '.'
            };
            clockInPreview = null; clockInPreviewFor = '';
            if (inp) inp.value = '';
            if (clockInViewOn) clockInRender();
            try { var boxA = ciEl('ciInput'); if (boxA) boxA.focus(); } catch (e) {}
            return;
        }
        /* v18.6: the record only counts as clocked in once the
           shared register confirms the write. Until then the green
           success box must NOT appear — a refused write used to
           show fake success while nothing was saved. On failure the
           local-only record is removed again, so the screen never
           disagrees with the shared register. */
        var finish = function () {
            clockInPreview = null; clockInPreviewFor = '';
            if (inp) inp.value = '';
            clockInRefresh(dk);
            try { var boxB = ciEl('ciInput'); if (boxB) boxB.focus(); } catch (e) {}
        };
        return clockInPersistThen(dk, function () {
            clockInLastResult = {
                kind: 'ok', u: found.username, d: dk,
                text: name + ' clocked in at ' + res.record.t + ' — ' + loc + ', verified by you.',
                sub: 'Verified straight away by ' + by + ' (' + (loc === 'Field' ? 'Field, video call confirmed' : (found.via === 'id' ? 'identified by Staff ID card' : 'identified by phone number')) + '). Wrong person? Press Undo below.'
            };
            finish();
        }, function (st) {
            api.deleteRecord(ciMap(), found.username, dk);
            clockInLastResult = {
                kind: 'error',
                text: 'Could not save this clock-in to the shared register.',
                sub: clockInPersistFailSub(st)
            };
            finish();
        });
    }
    /** Undo a clock-in just made (a mistake): one click, no second
        confirm on top of it — the click itself is the intent. The
        person can be clocked in again immediately. */
    function clockInUndoClockIn(username, dateKey) {
        if (!clockInCanClockIn()) { ciShowStatus('Only an admin or supervisor can undo a clock-in', 'error'); return; }
        var key = api.recordKey(username, dateKey);
        var before = ciMap()[key] || null;
        if (!api.deleteRecord(ciMap(), username, dateKey)) return;
        var name = clockInPersonName(username);
        clockInPreview = null; clockInPreviewFor = '';
        var done = function () { try { var box = ciEl('ciInput'); if (box) { box.value = ''; box.focus(); } } catch (e) {} };
        return clockInPersistThen(dateKey, function () {
            clockInLastResult = { kind: 'undone', text: 'Undone — ' + name + ' can be clocked in again.', sub: '' };
            clockInRefresh(dateKey);
            done();
        }, function (st) {
            if (before) ciMap()[key] = before;
            clockInLastResult = { kind: 'error', text: 'Could not undo this clock-in — the shared register did not accept the change.', sub: clockInPersistFailSub(st) };
            clockInRefresh(dateKey);
            done();
        });
    }
    function clockInVerify(username, dateKey) {
        if (!api.canVerify(ciIsAdmin(), clockInRole)) { ciShowStatus('Only an admin or supervisor can verify attendance', 'error'); return; }
        var by = ciCurrentUserEmail() || 'Supervisor';
        var key = api.recordKey(username, dateKey);
        var before = ciMap()[key] ? { st: ciMap()[key].st, vb: ciMap()[key].vb, va: ciMap()[key].va, ua: ciMap()[key].ua } : null;
        var r = api.verifyRecord(ciMap(), username, dateKey, by);
        if (!r) { ciShowStatus('Nothing pending to verify for ' + clockInPersonName(username), 'warning'); return; }
        return clockInPersistThen(dateKey, function () {
            clockInRefresh(dateKey);
            ciShowStatus('Verified: ' + clockInPersonName(username) + ' (' + dateKey + ')', 'success');
        }, function (st) {
            if (before && ciMap()[key]) { ciMap()[key].st = before.st; ciMap()[key].vb = before.vb; ciMap()[key].va = before.va; ciMap()[key].ua = before.ua; }
            clockInRefresh(dateKey);
            ciShowStatus('Could not save the verification — ' + clockInPersistFailSub(st), 'error');
        });
    }
    /** Admin verify from a dashboard table row (single date only).
        Verifies the pending record — or creates and verifies one
        when the person never clocked in (marked 'admin'). */
    function clockInVerifyFromTable(username) {
        var report = ciReport();
        if (!report || report.isDateRange) { ciShowStatus('Verify from the table on a single date — open the Clock-In view for ranges', 'warning'); return; }
        if (!api.canTableVerify(ciIsAdmin(), clockInRole)) { ciShowStatus('Only the admin can verify from the dashboard table', 'error'); return; }
        var dk = report.dateKey || api.todayKey();
        var by = ciCurrentUserEmail() || 'Admin';
        var key = api.recordKey(username, dk);
        var before = ciMap()[key] ? { st: ciMap()[key].st, vb: ciMap()[key].vb, va: ciMap()[key].va, ua: ciMap()[key].ua } : null;
        api.adminConfirm(ciMap(), username, dk, by);
        return clockInPersistThen(dk, function () {
            /* The write confirmed, so this date's clock-ins are
               known-good in memory now — and the dashboard row for
               this person is Present again (their work counts).
               Both happen before the refresh, so the re-render
               shows the row as Present and the person as verified. */
            clockInMarkDatesLoaded([dk]);
            try { if (typeof clockInSetRowPresent === 'function') clockInSetRowPresent(username); } catch (e) {}
            clockInRefresh(dk);
            ciShowStatus('Verified: ' + clockInPersonName(username) + ' (' + dk + ')', 'success');
        }, function (st) {
            if (before && ciMap()[key]) { ciMap()[key].st = before.st; ciMap()[key].vb = before.vb; ciMap()[key].va = before.va; ciMap()[key].ua = before.ua; }
            else if (!before) api.deleteRecord(ciMap(), username, dk);
            clockInRefresh(dk);
            ciShowStatus('Could not save the verification — ' + clockInPersistFailSub(st), 'error');
        });
    }
    /* clockInTogglePaper was removed in v18.2 (paper button gone at
       Immanuel's request). The `paper` field and setPaperFlag stay
       in the data layer and the exports — nothing in the view sets
       or shows it any more. */
    function clockInDeleteRecord(username, dateKey) {
        if (!api.canVerify(ciIsAdmin(), clockInRole)) { ciShowStatus('Only an admin or supervisor can delete a clock-in', 'error'); return; }
        try {
            if (typeof confirm === 'function' && !confirm('Delete the clock-in for ' + clockInPersonName(username) + ' on ' + dateKey + '? They can clock in again afterwards.')) return;
        } catch (e) {}
        var key = api.recordKey(username, dateKey);
        var before = ciMap()[key] || null;
        if (!api.deleteRecord(ciMap(), username, dateKey)) return;
        var name = clockInPersonName(username);
        return clockInPersistThen(dateKey, function () {
            clockInRefresh(dateKey);
            ciShowStatus('Clock-in deleted for ' + name, 'success');
        }, function (st) {
            if (before) ciMap()[key] = before;
            clockInRefresh(dateKey);
            ciShowStatus('Could not delete the clock-in — the shared register did not accept the change. ' + clockInPersistFailSub(st), 'error');
        });
    }
    function clockInSetStartDate() {
        if (!ciIsAdmin()) { ciShowStatus('Only the admin can set the start date', 'error'); return; }
        var inp = ciEl('ciStartDate');
        var v = inp ? inp.value : '';
        if (!v) { ciShowStatus('Pick a date first', 'error'); return; }
        ciSetStartDate(v);
        try { localStorage.setItem('eih.clockInStartDate', v); } catch (e) {}
        try {
            if (typeof firebaseInitialized !== 'undefined' && firebaseInitialized && typeof database !== 'undefined') {
                var user = null;
                try { user = (typeof currentUser !== 'undefined' && currentUser) || null; } catch (e) {}
                if (user) database.ref('clockInSettings/startDate').set(v).catch(function (err) { if (ciIsWriteDenied(err)) clockInNoteWriteDenied(); });
            }
        } catch (e) {}
        try { if (typeof updateDashboard === 'function') updateDashboard(); } catch (e) {}
        ciShowStatus('Clock-in checks now apply from ' + v + ' (earlier dates are unchanged)', 'success');
        if (clockInViewOn) clockInRender();
    }
    function clockInReviewFlag(flagId, decision) {
        /* Ghost review is admin-only (v18.2): supervisors lost the
           mark-reviewed power along with the section itself. */
        if (!ciIsAdmin()) { ciShowStatus('Only the admin can review ghost-work flags', 'error'); return; }
        var by = ciCurrentUserEmail() || 'Supervisor';
        var reviews = ciReviews();
        var flag = null;
        try { (clockInGhost ? clockInGhost.flags : []).forEach(function (f) { if (f.id === flagId) flag = f; }); } catch (e) {}
        reviews[flagId] = { id: flagId, d: flag ? (flag.dateLabel || '') : '', s: decision, by: by, at: Date.now() };
        clockInPersistReviewsForDates(clockInViewDateKeys());
        clockInRenderGhost();
        ciShowStatus(decision === 'confirmed' ? 'Flagged as confirmed ghost work — recorded for the admin to follow up.' : 'Flag marked as reviewed.', 'success');
    }
    function clockInSetView(mode) {
        clockInViewRange = (mode === 'range');
        if (!clockInViewEnd) clockInViewEnd = clockInViewDate;
        clockInRender();
        clockInLoadDates(clockInViewDateKeys());
        clockInLoadViewDashboards(clockInViewDateKeys());
    }
    function clockInSetViewDate(v) { if (v) { clockInViewDate = v; if (!clockInViewRange) clockInViewEnd = v; clockInRender(); clockInLoadDates(clockInViewDateKeys()); clockInLoadViewDashboards(clockInViewDateKeys()); } }
    function clockInSetViewEnd(v) { if (v) { clockInViewEnd = v; clockInRender(); clockInLoadDates(clockInViewDateKeys()); clockInLoadViewDashboards(clockInViewDateKeys()); } }
    function clockInSetFilter(field, value) {
        if (field === 'q') clockInFilterQ = value;
        if (field === 'loc') clockInFilterLoc = value;
        if (field === 'st') clockInFilterSt = value;
        clockInRenderRegister();
    }

    /* ---------- Exports (honour the same filters + date/range) ---------- */
    function clockInDownload(filename, blob) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url; a.download = filename;
        document.body.appendChild(a); a.click();
        setTimeout(function () { try { document.body.removeChild(a); URL.revokeObjectURL(url); } catch (e) {} }, 500);
    }
    function clockInExportFileBase() {
        var keys = clockInViewDateKeys();
        return 'clock-in-' + (keys.length > 1 ? (keys[0] + '_to_' + keys[keys.length - 1]) : (keys[0] || api.todayKey()));
    }
    function clockInExportXlsx() {
        if (!api.canVerify(ciIsAdmin(), clockInRole)) { ciShowStatus('Only an admin or supervisor can export the register', 'error'); return; }
        var rows = clockInExportRowSet();
        if (typeof XLSX === 'undefined') { ciShowStatus('The spreadsheet library (XLSX) did not load — check your internet connection and reload', 'error'); return; }
        var sheetRows = rows.map(function (r) {
            return {
                Name: r.name, Username: r.username, 'Staff ID': r.staffId, Phone: r.phone,
                Date: r.date, 'Clock-in time': r.time, Location: r.location,
                Method: r.method === 'id' ? 'ID card' : r.method === 'phone' ? 'Phone' : r.method === 'video' ? 'Video call' : r.method === 'admin' ? 'Admin confirmed' : '',
                Status: r.status, 'Verified by': r.verifiedBy, 'Paper noted': r.paper ? 'Yes' : '', Captures: r.captures
            };
        });
        var ws = XLSX.utils.json_to_sheet(sheetRows.length ? sheetRows : [{ Name: '', Username: '', 'Staff ID': '', Phone: '', Date: '', 'Clock-in time': '', Location: '', Method: '', Status: '', 'Verified by': '', 'Paper noted': '', Captures: '' }]);
        var wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Clock-In');
        XLSX.writeFile(wb, clockInExportFileBase() + '.xlsx');
        ciShowStatus('Clock-in register exported (' + rows.length + ' rows)', 'success');
    }
    function clockInExportHtml() {
        if (!api.canVerify(ciIsAdmin(), clockInRole)) { ciShowStatus('Only an admin or supervisor can export the register', 'error'); return; }
        var rows = clockInExportRowSet();
        var keys = clockInViewDateKeys();
        var range = keys.length > 1 ? (keys[0] + ' to ' + keys[keys.length - 1]) : (keys[0] || '');
        var doc = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Clock-In register — ' + ciEsc(range) + '</title>' +
            '<style>body{font-family:system-ui,sans-serif;color:#0f172a;margin:24px;}h1{font-size:20px;}p{color:#475569;font-size:13px;}table{width:100%;border-collapse:collapse;font-size:12px;}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left;}th{background:#f1f5f9;}@media print{body{margin:0;}}</style></head><body>' +
            '<h1>🕐 Clock-In register — ' + ciEsc(range) + '</h1>' +
            '<p>' + rows.length + ' rows · exported ' + new Date().toLocaleString('en-GB') + ' · in-house attendance (3-way verification: field submission, physical clock-in, paper attendance).</p>' +
            '<table><thead><tr><th>Name</th><th>Username</th><th>Staff ID</th><th>Phone</th><th>Date</th><th>Clock-in time</th><th>Location</th><th>Method</th><th>Status</th><th>Verified by</th><th>Paper noted</th><th>Captures</th></tr></thead><tbody>' +
            rows.map(function (r) {
                return '<tr><td>' + ciEsc(r.name) + '</td><td>' + ciEsc(r.username) + '</td><td>' + ciEsc(r.staffId) + '</td><td>' + ciEsc(r.phone) + '</td><td>' + ciEsc(r.date) + '</td><td>' + ciEsc(r.time) + '</td><td>' + ciEsc(r.location) + '</td><td>' + ciEsc(r.method === 'id' ? 'ID card' : r.method === 'phone' ? 'Phone' : r.method === 'video' ? 'Video call' : r.method === 'admin' ? 'Admin confirmed' : '') + '</td><td>' + ciEsc(r.status) + '</td><td>' + ciEsc(r.verifiedBy) + '</td><td>' + (r.paper ? 'Yes' : '') + '</td><td>' + (r.captures || 0) + '</td></tr>';
            }).join('') + '</tbody></table></body></html>';
        clockInDownload(clockInExportFileBase() + '.html', new Blob([doc], { type: 'text/html' }));
        ciShowStatus('Clock-in register exported as HTML (' + rows.length + ' rows)', 'success');
    }

    /* ---------- Init ---------- */
    function clockInInit() {
        if (clockInInitDone) return;
        clockInInitDone = true;
        try {
            if (typeof document === 'undefined') return;
            var st = document.createElement('style');
            st.id = 'clockInStyle';
            st.textContent = '#clockInRoot{display:none}' +
                '#dashboardCapture.ci-on #clockInRoot{display:block}' +
                '#dashboardCapture.ci-on>:not(.gis-hero):not(#clockInRoot){display:none!important}' +
                '#dashboardCapture.ci-on #ccThemeSel{display:none}';
            document.head.appendChild(st);
            /* Start date: local cache first, then the shared setting
               (clockInSettings/startDate — its own node, readable by
               everyone, writable by the admin only). */
            try { var cached = localStorage.getItem('eih.clockInStartDate'); if (cached) ciSetStartDate(cached); } catch (e) {}
            try {
                if (typeof firebaseInitialized !== 'undefined' && firebaseInitialized && typeof database !== 'undefined') {
                    database.ref('clockInSettings/startDate').once('value').then(function (s) {
                        var v = s.val();
                        if (v) { ciSetStartDate(String(v)); try { localStorage.setItem('eih.clockInStartDate', String(v)); } catch (e) {} }
                    }).catch(function () {});
                }
            } catch (e) {}
            /* Wrap ccApplyMode: entering Command Center exits
               Clock-In (and vice versa); keep the stored view. */
            try {
                if (typeof ccApplyMode === 'function' && !ccApplyMode._ciWrapped) {
                    _ccApplyModeOrig = ccApplyMode;
                    var wrappedCc = function (on) {
                        if (on) clockInApplyMode(false, { silent: true });
                        var r = _ccApplyModeOrig.apply(this, arguments);
                        try { localStorage.setItem('eih_view', on ? 'cc' : 'classic'); } catch (e) {}
                        return r;
                    };
                    wrappedCc._ciWrapped = true;
                    global.ccApplyMode = wrappedCc;
                }
            } catch (e) {}
            /* Wrap ccTable: the Command Center patch runs after
               every CC render (search, filter, group switch). */
            try {
                if (typeof ccTable === 'function' && !ccTable._ciWrapped) {
                    _ccTableOrig = ccTable;
                    var wrappedTbl = function () {
                        var r = _ccTableOrig.apply(this, arguments);
                        try { clockInPatchCcTable(); } catch (e) {}
                        return r;
                    };
                    wrappedTbl._ciWrapped = true;
                    global.ccTable = wrappedTbl;
                }
            } catch (e) {}
            /* Wrap updateDashboard: re-render the Clock-In view when
               the dashboard data changes underneath it. */
            try {
                if (typeof updateDashboard === 'function' && !updateDashboard._ciWrapped) {
                    _updateDashboardOrig = updateDashboard;
                    var wrappedUd = function () {
                        var r = _updateDashboardOrig.apply(this, arguments);
                        try { if (clockInViewOn) clockInRender(); } catch (e) {}
                        return r;
                    };
                    wrappedUd._ciWrapped = true;
                    global.updateDashboard = wrappedUd;
                }
            } catch (e) {}
            /* Role: detect now, and again whenever sign-in changes. */
            clockInDetectRole();
            try {
                if (typeof firebase !== 'undefined' && firebase.auth) {
                    firebase.auth().onAuthStateChanged(function () { clockInDetectRole(); });
                }
            } catch (e) {}
            /* Restore the stored view (ccInit already ran). */
            try { if (localStorage.getItem('eih_view') === 'clockin') clockInApplyMode(true); } catch (e) {}
        } catch (e) { /* never break page load */ }
    }

    /* Expose the glue entry points the page's inline handlers call. */
    global.clockInApplyMode = clockInApplyMode;
    global.clockInIsOn = clockInIsOn;
    global.clockInRender = clockInRender;
    global.clockInRenderRegister = clockInRenderRegister;
    global.clockInRenderGhost = clockInRenderGhost;
    global.clockInDoClockIn = clockInDoClockIn;
    global.clockInUpdatePreview = clockInUpdatePreview;
    global.clockInPreviewDebounced = clockInPreviewDebounced;
    global.clockInUndoClockIn = clockInUndoClockIn;
    global.clockInVerify = clockInVerify;
    global.clockInVerifyFromTable = clockInVerifyFromTable;
    global.clockInToggleSupSection = clockInToggleSupSection;
    global.clockInToggleAbsent = clockInToggleAbsent;
    global.clockInDeleteRecord = clockInDeleteRecord;
    global.clockInSetStartDate = clockInSetStartDate;
    global.clockInReviewFlag = clockInReviewFlag;
    global.clockInSetView = clockInSetView;
    global.clockInSetViewDate = clockInSetViewDate;
    global.clockInSetViewEnd = clockInSetViewEnd;
    global.clockInSetFilter = clockInSetFilter;
    global.clockInExportXlsx = clockInExportXlsx;
    global.clockInExportHtml = clockInExportHtml;
    global.clockInStatusCellHtml = clockInStatusCellHtml;
    global.clockInRemarkHtml = clockInRemarkHtml;
    global.clockInPatchCcTable = clockInPatchCcTable;
    global.clockInPersistDay = clockInPersistDay;
    global.clockInPersistReviewsForDates = clockInPersistReviewsForDates;
    global.clockInLoadDates = clockInLoadDates;
    global.clockInLoadViewDashboards = clockInLoadViewDashboards;
    global.clockInLoadSupervisorNames = clockInLoadSupervisorNames;
    global.eihSupervisorKeys = clockInSupervisorKeys;
    global.clockInMarkDatesLoaded = clockInMarkDatesLoaded;
    global.clockInDatesLoaded = clockInDatesLoaded;
    global.clockInMappingPeople = clockInMappingPeople;
    global.clockInScanAllDates = clockInScanAllDates;
    global.clockInJumpToDate = clockInJumpToDate;
    global.clockInStampDate = clockInStampDate;
    global.clockInRefresh = clockInRefresh;
    global.clockInDetectRole = clockInDetectRole;
    global.clockInLoadSupervisors = clockInLoadSupervisors;
    global.clockInGrantSupervisor = clockInGrantSupervisor;
    global.clockInRevokeSupervisor = clockInRevokeSupervisor;
    global.clockInGrantSupervisorByInput = clockInGrantSupervisorByInput;
    global.clockInInit = clockInInit;
    /* Test seam: current role / view state. */
    Object.defineProperty(global, 'eihClockInRole', { get: function () { return clockInRole; }, set: function (v) { clockInRole = v; }, configurable: true });
    Object.defineProperty(global, 'eihClockInViewOn', { get: function () { return clockInViewOn; }, configurable: true });
    /* Test seam: seed the view's saved-dashboard cache directly
       (lets tests put a date's dashboard in place without an async
       fetch; the loader path itself is covered by the v18.7
       tests). */
    global.clockInSeedViewDashboard = function (dk, dash) { try { clockInViewDash[dk] = dash || null; } catch (e) {} };
    /* Test seam: seed the two supervisor sources directly
       (granted-supervisor list + enumerator-record supervisor
       names), so tests can prove the roster exclusion without a
       Firestore read. */
    global.clockInSeedSupervisors = function (list, names) { try { clockInSupervisorList = list || []; clockInEnumeratorSupervisors = names || []; } catch (e) {} };

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', clockInInit);
        else clockInInit();
    }
})(typeof window !== 'undefined' ? window : globalThis);
