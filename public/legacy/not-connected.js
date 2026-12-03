/* ============================================================
   Not Connected split — December 2026 rule (legacy dashboard)
   ------------------------------------------------------------
   Pure helpers shared by public/legacy/index.html and its vitest
   suite (src/test/notConnected.test.ts). No DOM, no Firebase.

   THE RULE
   - Effective from 2026-12-01. For dashboard dates before that,
     every Customer Enumeration row counts in Cust exactly as
     before (no split, no approval needed).
   - For dates >= 2026-12-01, per person per date:
       Cust (base)  = rows whose connection_status is anything
                      EXCEPT "Not Connected" (Direct, Indirect,
                      blank, or any other value).
       Not Conn.    = rows whose connection_status is exactly
                      "Not Connected" (case-insensitive, trimmed).
   - Effective Cust = base + APPROVED Not Connected for that
     person and date. Unapproved Not Connected never counts in
     Cust, Total, or Status %.
   - An approval is keyed by username + dashboard date and stores
     the COUNT approved on that date, so later uploads that add
     more Not Connected rows for the same date stay pending.

   STORAGE (legacy page, same model as remarksData/customStatus)
   - In memory: plain object `notConnApprovals`, key
     "<username>::<YYYY-MM-DD>" -> approved count.
   - In a saved dashboard record (dashboards/{dateKey}):
     `notConnApprovals` is an ARRAY of {u, d, n} records
     (array, not an object, so any username characters are safe
     as Firebase keys). Serialized with approvalsToRecords(),
     restored with approvalsFromRecords().
   ============================================================ */
(function (global) {
    'use strict';

    var NOT_CONN_CUTOFF = '2026-12-01';
    var NOT_CONN_PENDING_REMARK = 'Not Connected pending review and approval by supervisor';

    /** True only for the exact value "Not Connected" (case-insensitive, trimmed). */
    function isNotConnected(value) {
        return String(value == null ? '' : value).trim().toLowerCase() === 'not connected';
    }

    /** True only for the exact value "Direct" (case-insensitive, trimmed). */
    function isDirect(value) {
        return String(value == null ? '' : value).trim().toLowerCase() === 'direct';
    }

    /** True only for the exact value "Indirect" (case-insensitive, trimmed). */
    function isIndirect(value) {
        return String(value == null ? '' : value).trim().toLowerCase() === 'indirect';
    }

    /** The split applies to this dashboard date (YYYY-MM-DD) on/after the cutoff. */
    function isSplitDate(dateKey) {
        return typeof dateKey === 'string' && dateKey >= NOT_CONN_CUTOFF;
    }

    /** In-memory approvals key: "<username>::<YYYY-MM-DD>" (username lowercased). */
    function approvalKey(username, dateKey) {
        return String(username || '').trim().toLowerCase() + '::' + dateKey;
    }

    /**
     * Count Customer Enumeration rows, splitting Not Connected from the
     * rest, per username per date.
     *   rows: parsed sheet rows (objects).
     *   opts: { timeCol, userCol, connCol, startDateKey, endDateKey,
     *           toDateKey } — toDateKey(cellValue) => 'YYYY-MM-DD' or ''.
     * Returns { totals, daily } where each value is { base, notConn, direct, indirect }:
     *   base     = Direct / Indirect / blank / other rows (plus ALL rows
     *              on dates before the cutoff),
     *   notConn  = "Not Connected" rows on/after the cutoff only,
     *   direct   = "Direct" rows (display breakdown of the base; counted
     *              on every date, including before the cutoff),
     *   indirect = "Indirect" rows (same). Blank / other rows are in base
     *              only — they are never counted as Direct or Indirect.
     * Rows outside [startDateKey, endDateKey] or without a username or
     * a parseable date are ignored — same as processDataSheet.
     */
    function splitCustRows(rows, opts) {
        var totals = new Map();
        var daily = new Map();
        if (!rows || !Array.isArray(rows) || !opts) return { totals: totals, daily: daily };
        rows.forEach(function (row) {
            var username = String(row[opts.userCol] == null ? '' : row[opts.userCol]).trim().toLowerCase();
            if (!username) return;
            var dk = opts.toDateKey ? opts.toDateKey(row[opts.timeCol]) : '';
            if (!dk) return;
            if (dk < opts.startDateKey || dk > opts.endDateKey) return;
            var conn = row[opts.connCol];
            var notConn = isSplitDate(dk) && isNotConnected(conn);
            var direct = !notConn && isDirect(conn);
            var indirect = !notConn && isIndirect(conn);
            var t = totals.get(username);
            if (!t) { t = { base: 0, notConn: 0, direct: 0, indirect: 0 }; totals.set(username, t); }
            if (notConn) t.notConn++; else { t.base++; if (direct) t.direct++; if (indirect) t.indirect++; }
            var dm = daily.get(username);
            if (!dm) { dm = new Map(); daily.set(username, dm); }
            var d = dm.get(dk);
            if (!d) { d = { base: 0, notConn: 0, direct: 0, indirect: 0 }; dm.set(dk, d); }
            if (notConn) d.notConn++; else { d.base++; if (direct) d.direct++; if (indirect) d.indirect++; }
        });
        return { totals: totals, daily: daily };
    }

    /**
     * Derive one person's effective Cust fields from their base count,
     * their per-date Not Connected counts, and the approvals map.
     *   username, custBase, notConnByDate: { 'YYYY-MM-DD': count },
     *   approvals: plain object keyed by approvalKey() -> approved count.
     * Returns { cust, custBase, notConnTotal, notConnApproved, notConn }:
     *   cust          = custBase + approved (the number that feeds
     *                     Total and Status %),
     *   notConn       = PENDING Not Connected (shown in the "Not Conn."
     *                     column and drives the pending remark),
     *   notConnApproved / notConnTotal for display and audit.
     * An approval never approves more than that date actually has.
     */
    function deriveCustFields(username, custBase, notConnByDate, approvals) {
        var base = Number(custBase) || 0;
        var totalNotConn = 0, approved = 0;
        var byDate = notConnByDate || {};
        Object.keys(byDate).forEach(function (dk) {
            var n = Number(byDate[dk]) || 0;
            if (n <= 0) return;
            totalNotConn += n;
            var a = Number((approvals || {})[approvalKey(username, dk)]) || 0;
            approved += Math.max(0, Math.min(a, n));
        });
        return {
            cust: base + approved,
            custBase: base,
            notConnTotal: totalNotConn,
            notConnApproved: approved,
            notConn: totalNotConn - approved
        };
    }

    /** Remark shown while a person still has unapproved Not Connected rows. */
    function pendingRemarkText(pendingCount) {
        return (Number(pendingCount) || 0) > 0 ? NOT_CONN_PENDING_REMARK : '';
    }

    /** In-memory approvals object -> Firebase-safe array of {u, d, n} records. */
    function approvalsToRecords(map) {
        var out = [];
        Object.keys(map || {}).sort().forEach(function (k) {
            var n = Number(map[k]) || 0;
            if (n <= 0) return;
            var i = k.lastIndexOf('::');
            if (i < 0) return;
            out.push({ u: k.slice(0, i), d: k.slice(i + 2), n: n });
        });
        return out;
    }

    /** Firebase records (array, or Firebase's numeric-key object form) -> approvals object. */
    function approvalsFromRecords(records) {
        var map = {};
        if (!records) return map;
        var list = Array.isArray(records) ? records : Object.keys(records).sort().map(function (k) { return records[k]; });
        list.forEach(function (rec) {
            if (!rec || typeof rec !== 'object') return;
            var u = String(rec.u || '').trim().toLowerCase();
            var d = String(rec.d || '');
            var n = Number(rec.n) || 0;
            if (!u || !d || n <= 0) return;
            map[approvalKey(u, d)] = n;
        });
        return map;
    }

    var api = {
        NOT_CONN_CUTOFF: NOT_CONN_CUTOFF,
        NOT_CONN_PENDING_REMARK: NOT_CONN_PENDING_REMARK,
        isNotConnected: isNotConnected,
        isDirect: isDirect,
        isIndirect: isIndirect,
        isSplitDate: isSplitDate,
        approvalKey: approvalKey,
        splitCustRows: splitCustRows,
        deriveCustFields: deriveCustFields,
        pendingRemarkText: pendingRemarkText,
        approvalsToRecords: approvalsToRecords,
        approvalsFromRecords: approvalsFromRecords
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    global.EihNotConn = api;
})(typeof window !== 'undefined' ? window : globalThis);
