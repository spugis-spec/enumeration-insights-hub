import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { toast } from "sonner";
import { Lock, MessageCircle, Unlock } from "lucide-react";
import { addRow, patchMany, removeMany, updateRow } from "@/lib/field/db";
import { teamMatches, usePairTeams } from "@/lib/field/pairings";
import { completeDts } from "@/lib/field/complete";
import { findStaleDts } from "@/lib/field/stale";
import { auth } from "@/lib/field/firebase";
import { activeAllocs, DT_STATUSES, feederStats, fmtDate, isPrivateDt, openDtsByEnumerator, useRefresh, waLink, type DT, type Model, SELF_ASSIGNED_REASON, LEFT_ONGOING_REASON, ALLOCATION_REASONS, type Capturer } from "@/lib/field/data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { FeederName, Section, Stat, selectCls } from "./common";
import { shortFeederName } from "@/lib/field/feederNames";
import { useConfirm } from "./ConfirmDialog";
import { DtCheckDialog } from "./DtCheckDialog";
import { DtFileCheckDialog } from "./DtFileCheckDialog";
import { DtAppearedDialog } from "./DtAppearedDialog";
import { DtExportDialog } from "./DtExportDialog";
import { buildKml, dtKey, loadDtCoords, loadLookupCoords, ownCoords, type UnassignedRow } from "@/lib/dtCoords";
import {
  clearCloudDefault,
  clearLocalDefault,
  firstFeederWithOpenWork,
  loadCloudDefault,
  readLocalDefault,
  saveCloudDefault,
  saveLocalDefault,
  type FeederDefault,
} from "@/lib/field/feederDefault";

export function AllocationTab({ m, isAdmin = false }: { m: Model; isAdmin?: boolean }) {
  const refresh = useRefresh();
  const navigate = useNavigate();
  const { ask, dialog } = useConfirm();
  const [feederId, setFeederId] = useState<string>(m.feeders[0]?.feeder_id ?? "");
  const [statusF, setStatusF] = useState("all");
  const [q, setQ] = useState("");
  const [openStaff, setOpenStaff] = useState<string | null>(null);
  const [fq, setFq] = useState("");
  const [allocDt, setAllocDt] = useState<DT | null>(null);
  const [statusDt, setStatusDt] = useState<DT | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  useEffect(() => { setSel(new Set()); }, [feederId]);
  const [checkOpen, setCheckOpen] = useState(false);
  const [fileCheckOpen, setFileCheckOpen] = useState(false);
  const [appearedOpen, setAppearedOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [kmlBusy, setKmlBusy] = useState(false);
  // "Keep as default": this feeder and filter (for example Assigned (Ongoing)) open first, every time.
  // v11: the default is saved in the cloud (users/{uid}.allocDefaultFeeder) as well as this
  // browser's localStorage, so it survives closing the browser, clearing site data, and
  // switching devices. The cloud copy wins when the two disagree; localStorage is the fast
  // first paint and the offline fallback.
  const [def, setDef] = useState<FeederDefault | null>(() => readLocalDefault());
  const [cloudChecked, setCloudChecked] = useState(false);
  /** The saved default is not in the current feeder list — say so, never silently fall back. */
  const [defaultMissing, setDefaultMissing] = useState<FeederDefault | null>(null);
  const appliedDef = useRef(false);
  const userPicked = useRef(false);
  useEffect(() => {
    // Cloud first: read the saved default from the user's profile, then
    // let the initial-pick effect below run (it waits for cloudChecked).
    let cancelled = false;
    void loadCloudDefault().then((cloud) => {
      if (cancelled) return;
      if (cloud) {
        setDef((prev) => {
          if (!prev || prev.feederId !== cloud.feederId || prev.statusF !== cloud.statusF) saveLocalDefault(cloud);
          return cloud;
        });
      }
      setCloudChecked(true);
    });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    // First pick only — never after the user has picked a feeder by hand
    // during this visit, and never before the cloud copy has been checked
    // (otherwise a stale local "no default" would win over the cloud one).
    // Data can arrive in stages, so this runs whenever the feeder list
    // changes until the first pick is made.
    if (!cloudChecked || appliedDef.current || userPicked.current || !m.feeders.length) return;
    if (def) {
      if (m.feederById.has(def.feederId)) {
        appliedDef.current = true;
        setFeederId(def.feederId);
        setStatusF(def.statusF);
      } else {
        // Saved default is not in the current list (renamed / removed /
        // not loaded): keep the saved choice visible with a notice, and
        // do NOT silently open the first feeder in the list.
        appliedDef.current = true;
        setDefaultMissing(def);
      }
      return;
    }
    // No default saved at all: open the first feeder that actually has
    // open work (unassigned or assigned DTs), never a completed /
    // no-work feeder just because it is first in the list.
    const open = firstFeederWithOpenWork(m);
    if (open && open !== feederId) setFeederId(open);
    appliedDef.current = true;
  }, [def, m, cloudChecked, feederId]);
  const isDefault = !!def && def.feederId === feederId;
  /** Every deliberate feeder change goes through here, so the saved default stops applying. */
  function pickFeeder(id: string) { userPicked.current = true; setFeederId(id); }
  async function saveDefault() {
    const d = { feederId, statusF };
    saveLocalDefault(d);
    setDef(d);
    setDefaultMissing(null);
    try {
      await saveCloudDefault(d);
      toast.success("Saved as your default", { description: "This feeder and filter will open first next time — on this device and any other device you sign in on." });
    } catch (e: any) {
      // Local copy still applies on this device; say plainly that the
      // cloud copy did not stick, instead of pretending it did.
      toast.success("Saved as your default on this device", { description: `Could not save it to the cloud (${e?.message ?? "not signed in"}), so it won't follow you to another device yet.` });
    }
  }
  function clearDefault() {
    clearLocalDefault();
    void clearCloudDefault();
    setDef(null);
    setDefaultMissing(null);
    toast.message("Default cleared");
  }

  const feederMatches = useMemo(() => {
    const t = fq.trim().toLowerCase();
    return t ? m.feeders.filter((f) => `${f.feeder_name} ${f.feeder_id} ${f.area ?? ""}`.toLowerCase().includes(t)) : m.feeders;
  }, [m.feeders, fq]);
  // Typing in the feeder search jumps straight to the first matching feeder.
  function searchFeeder(v: string) {
    setFq(v);
    const t = v.trim().toLowerCase();
    if (!t) return;
    const hit = m.feeders.find((f) => `${f.feeder_name} ${f.feeder_id} ${f.area ?? ""}`.toLowerCase().includes(t));
    if (hit) pickFeeder(hit.feeder_id);
  }

  const openByEnum = useMemo(() => openDtsByEnumerator(m), [m]);
  const feeder = m.feederById.get(feederId);
  const stats = feederStats(m, feederId);
  // Ongoing DTs with no captures on any of the last 3 capture dates: probably finished.
  const staleRes = useMemo(() => findStaleDts({ m, feeders: feederId ? [feederId] : null }), [m, feederId]);
  const staleBy = useMemo(() => new Map(staleRes.stale.map((x) => [x.dt.dt_id, x])), [staleRes]);
  const rows = useMemo(() => {
    return m.dts
      .filter((d) => d.feeder_id === feederId)
      .filter((d) => {
        if (statusF === "all") return true;
        if (statusF === "nocapture") return !(m.subsByDt.get(d.dt_id) ?? 0);
        if (statusF === "pending") return d.status === "unassigned";
        if (statusF === "needsauth") return m.pendingAuth.some((a) => a.dt_id === d.dt_id);
        if (statusF === "stale") return staleBy.has(d.dt_id);
        return d.status === statusF;
      })
      .filter((d) => !q || `${d.dt_name} ${d.dt_id}`.toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => (a.status === "unassigned" ? -1 : 1) - (b.status === "unassigned" ? -1 : 1) || (a.dt_name ?? "").localeCompare(b.dt_name ?? ""));
  }, [m, feederId, statusF, q, staleBy]);
  const needAuthCount = new Set(m.pendingAuth.filter((a) => m.dtById.get(a.dt_id)?.feeder_id === feederId).map((a) => a.dt_id)).size;

  async function completeAlloc(dt: DT) {
    const acts = activeAllocs(m, dt.dt_id);
    const today = new Date().toISOString().slice(0, 10);
    try {
      for (const a of acts) await updateRow("allocations", a.id, { status: "completed", completed_on: today });
      await updateRow("dts", dt.id, { status: "completed", updated_at: new Date().toISOString() });
    } catch (e: any) { return toast.error(e.message); }
    toast.success(`${dt.dt_name} marked completed`, {
      description: acts.length ? "Use the WhatsApp button to tell the team they're done." : undefined,
    });
    refresh();
  }

  /** Completes many DTs at once: closes their active allocations and marks the DTs completed. DTs with no holder or capture on record are skipped by completeDts — see the guard there. */
  async function bulkComplete(list: DT[]) {
    if (!list.some((d) => d.status !== "completed")) return toast.message("Those DTs are already completed");
    setBulkBusy(true);
    let res: { completed: number; skipped: number };
    try { res = await completeDts(m, list); } catch (e: any) { setBulkBusy(false); return toast.error(e.message); }
    setSel(new Set());
    setBulkBusy(false);
    toast.success(`${res.completed} DT${res.completed !== 1 ? "s" : ""} marked completed`, {
      description: res.skipped ? `${res.skipped} DT${res.skipped !== 1 ? "s" : ""} skipped — no holder or capture on record, so they were left as they were.` : undefined,
    });
    refresh();
  }

  /** KML of this feeder's unassigned DTs. A DT's own coordinates (from the Field Manager lookup
   * file) win; the DT Lookup / device coordinates fill the rest — the same order as the GIS Map. */
  async function exportKmlUnassigned() {
    if (!feeder) return;
    setKmlBusy(true);
    try {
      const coords = await loadDtCoords();
      (await loadLookupCoords()).forEach((v, k) => coords.set(k, v)); // the DT Lookup wins over the device file
      const rows: UnassignedRow[] = m.dts
        .filter((d) => d.feeder_id === feederId && d.status === "unassigned")
        .map((d) => {
          const c = ownCoords(d) ?? coords.get(dtKey(d.dt_id));
          return { dt_id: d.dt_id, dt_name: d.dt_name ?? "", feeder_id: d.feeder_id, feeder_name: feeder.feeder_name, lat: c?.lat ?? null, lng: c?.lng ?? null };
        });
      const withCoords = rows.filter((r) => r.lat != null).length;
      if (!rows.length) return toast.message(`No unassigned DTs on ${feeder.feeder_name}`);
      if (!withCoords) return toast.error("No unassigned DT on this feeder has coordinates yet", { description: "Add LONGITUDE/LATITUDE columns to the Feeder & DT lookup file (Field Manager → Data Uploads), upload it, then try again." });
      const blob = new Blob([buildKml(rows)], { type: "application/vnd.google-earth.kml+xml" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = `Unassigned_DTs_${feederId}.kml`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success(`KML exported: ${withCoords.toLocaleString()} unassigned DT${withCoords === 1 ? "" : "s"} with coordinates on ${feeder.feeder_name}`);
    } catch (e: any) {
      toast.error(e?.message ?? String(e));
    } finally { setKmlBusy(false); }
  }

  const askBulkComplete = (list: DT[]) => {
    const n = list.filter((d) => d.status !== "completed").length;
    if (!n) return toast.message("Those DTs are already completed");
    ask({
      title: `Mark ${n} DT${n > 1 ? "s" : ""} as completed?`,
      body: <p>Their allocations will be closed and the DTs marked <b>Completed</b>.</p>,
      confirmLabel: `Yes, complete ${n}`,
      onConfirm: () => bulkComplete(list),
    });
  };

  /** Changes a status straight from the table. Statuses that need more information open the matching dialog. */
  function changeStatus(d: DT, to: string) {
    if (to === d.status) return;
    const acts = activeAllocs(m, d.dt_id);
    if (to === "completed") return void completeAlloc(d);
    if (to === "unassigned") {
      if (acts.length) return ask({ title: "Unassign this DT?", danger: true, body: <p><b>{d.dt_name || d.dt_id}</b> will be removed from its enumerators and go back to <b>Not assigned</b>.</p>, confirmLabel: "Yes, unassign", onConfirm: () => unassign(d) });
      return void updateRow("dts", d.id, { status: "unassigned", updated_at: new Date().toISOString() }).then(refresh, (e) => toast.error(e.message));
    }
    if (to === "assigned") {
      if (acts.length) return void updateRow("dts", d.id, { status: "assigned", updated_at: new Date().toISOString() }).then(refresh, (e) => toast.error(e.message));
      return setAllocDt(d); // assigned needs someone to assign it to
    }
    setStatusDt({ ...d, status: to }); // problematic / access denied: ask for the reason
  }

  /** Self-assigned DTs (a staff member captured on a DT nobody had assigned on the app) wait here for a yes or no. */
  async function authorize(list: DT[]) {
    const ids = new Set(list.map((d) => d.dt_id));
    const pend = m.pendingAuth.filter((a) => ids.has(a.dt_id));
    if (!pend.length) return toast.message("Nothing to authorize there");
    setBulkBusy(true);
    try {
      await patchMany("allocations", pend.map((a) => ({ id: a.id, patch: { authorized: true } })));
      // captures flagged only for being self-assigned are fine now
      const who = new Set(pend.map((a) => `${a.dt_id}|${(m.enumById.get(a.enumerator_id)?.username ?? "").trim().toLowerCase()}`));
      const clear = m.capture_issues.filter((i) => ALLOCATION_REASONS.includes(i.reason) && who.has(`${i.dt_id}|${(i.username ?? "").trim().toLowerCase()}`)).map((i) => i.id);
      if (clear.length) await removeMany("capture_issues", clear);
    } catch (e: any) { setBulkBusy(false); return toast.error(e.message); }
    setSel(new Set());
    setBulkBusy(false);
    toast.success(`${pend.length} self-assigned allocation${pend.length > 1 ? "s" : ""} authorized`);
    refresh();
  }

  async function rejectSelf(d: DT) {
    const pend = m.pendingAuth.filter((a) => a.dt_id === d.dt_id);
    if (!pend.length) return;
    setBulkBusy(true);
    try {
      await patchMany("allocations", pend.map((a) => ({ id: a.id, patch: { status: "cancelled", authorized: false } })));
      const left = activeAllocs(m, d.dt_id).filter((a) => !pend.some((p) => p.id === a.id));
      if (!left.length) await updateRow("dts", d.id, { status: "unassigned", updated_at: new Date().toISOString() });
      const who = new Set(pend.map((a) => (m.enumById.get(a.enumerator_id)?.username ?? "").trim().toLowerCase()));
      const flagged = m.capture_issues.filter((i) => (i.reason === SELF_ASSIGNED_REASON || i.reason === LEFT_ONGOING_REASON) && i.dt_id === d.dt_id && who.has((i.username ?? "").trim().toLowerCase()));
      // Only admins may edit flagged captures; for anyone else the allocation change above still stands.
      if (flagged.length) await patchMany("capture_issues", flagged.map((i) => ({ id: i.id, patch: { reason: "DT not allocated to anyone" } }))).catch(() => 0);
    } catch (e: any) { setBulkBusy(false); return toast.error(e.message); }
    setBulkBusy(false);
    toast.success("Self-assignment rejected. The DT is back to not assigned and the captures stay flagged.");
    refresh();
  }

  const askReject = (d: DT) =>
    ask({
      title: "Reject this self-assignment?",
      danger: true,
      body: <p>The self-assigned allocation on <b>{d.dt_name || d.dt_id}</b> is cancelled and the DT goes back to <b>Not assigned</b>. The captures stay on record and flagged.</p>,
      confirmLabel: "Yes, reject",
      onConfirm: () => rejectSelf(d),
    });

  const authControls = (d: DT) => {
    if (!m.pendingAuth.some((a) => a.dt_id === d.dt_id)) return null;
    return (
      <div className="mt-1 flex flex-wrap items-center gap-1">
        <span className="rounded bg-warning/25 px-1.5 py-0.5 text-[10px] font-bold uppercase">Self-assigned · needs authorization</span>
        <Button size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={bulkBusy} onClick={() => void authorize([d])}>Authorize</Button>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs text-destructive" disabled={bulkBusy} onClick={() => askReject(d)}>Reject</Button>
      </div>
    );
  };

  const staleTag = (dtId: string) => {
    const x = staleBy.get(dtId);
    if (!x) return null;
    return (
      <div className="mt-1">
        <span className="rounded bg-warning/25 px-1.5 py-0.5 text-[10px] font-bold uppercase" title="Ongoing, but no captures on the most recent capture dates">
          ⏱ Not seen {x.lastCapture ? `since ${new Date(x.lastCapture + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" })}` : "in captures"}: complete?
        </span>
      </div>
    );
  };

  const statusSelect = (d: DT) => (
    <select
      aria-label={`Status of ${d.dt_name || d.dt_id}`}
      value={d.status}
      onChange={(e) => changeStatus(d, e.target.value)}
      className={"h-7 rounded border px-1 text-xs font-extrabold uppercase " + (d.status === "unassigned" ? "border-destructive text-destructive" : d.status === "assigned" ? "border-success text-success" : d.status === "completed" ? "border-primary text-primary" : "border-warning")}
    >
      {DT_STATUSES.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
    </select>
  );

  const toggleSel = (id: string) => setSel((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const selected = m.dts.filter((d) => sel.has(d.dt_id));

  async function unassign(dt: DT) {
    for (const a of activeAllocs(m, dt.dt_id)) await updateRow("allocations", a.id, { status: "cancelled" });
    await updateRow("dts", dt.id, { status: "unassigned", updated_at: new Date().toISOString() });
    toast.success("Allocation removed");
    refresh();
  }

  async function toggleLock() {
    if (!feeder) return;
    const lock = !feeder.locked;
    const msg = lock
      ? `Lock ${feeder.feeder_name}?\n\nFrom now on, any uploaded capture on this feeder for a DT that is not allocated to that enumerator is flagged under Capture Alerts.`
      : `Unlock ${feeder.feeder_name}?\n\nCaptures on this feeder will no longer be flagged for missing allocations.`;
    ask({ title: lock ? "Lock this feeder?" : "Unlock this feeder?", body: <p className="whitespace-pre-line">{msg}</p>, confirmLabel: lock ? "Lock" : "Unlock", onConfirm: async () => {
      try { await updateRow("feeders", feeder.id, { locked: lock }); } catch (e: any) { return toast.error(e.message); }
      toast.success(lock ? "Feeder locked" : "Feeder unlocked");
      refresh();
    } });
  }

  /** The buttons for one DT (shared by the phone cards and the desktop table). */
  function actions(d: DT) {
    const acts = activeAllocs(m, d.dt_id);
    const names = acts.map((a) => m.enumById.get(a.enumerator_id)).filter(Boolean);
    return (<>
                        <Button size="sm" onClick={() => setAllocDt(d)}>{d.status === "unassigned" ? "Allocate" : "Re-allocate"}</Button>
                        {d.status === "assigned" && <Button size="sm" variant="outline" onClick={() => ask({ title: "Mark as completed?", body: <p><b>{d.dt_name || d.dt_id}</b> will be marked completed and its allocation closed.</p>, confirmLabel: "Yes, mark completed", onConfirm: () => completeAlloc(d) })}>✓ Complete</Button>}
                        {d.status === "completed" && names[0]?.phone && (
                          <a className="inline-flex h-8 items-center gap-1 rounded-md border px-2 text-xs" target="_blank" rel="noreferrer"
                            href={waLink(names[0].phone, `Hello ${names[0].full_name || names[0].username}, DT ${d.dt_name} (${d.dt_id}) is marked COMPLETED. Well done — await your next allocation.`)}>
                            <MessageCircle className="h-3 w-3" /> Notify
                          </a>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => setStatusDt(d)}>Status</Button>
                        {acts.length > 0 && <Button size="sm" variant="ghost" className="text-destructive" onClick={() => ask({ title: "Unassign this DT?", danger: true, body: <><p><b>{d.dt_name || d.dt_id}</b> will be removed from {acts.map((a) => m.enumById.get(a.enumerator_id)?.full_name || m.enumById.get(a.enumerator_id)?.username || "an enumerator").join(", ")} and go back to <b>Not assigned</b>.</p></>, confirmLabel: "Yes, unassign", onConfirm: () => unassign(d) })}>Unassign</Button>}
</>);
  }

  /** Jump to a DT: opens its feeder and filters the list down to it. */
  function goToDt(d: DT) {
    pickFeeder(d.feeder_id); setFq(""); setStatusF("all"); setQ(d.dt_id);
    window.scrollTo({ top: 0, behavior: "smooth" });
    toast.message(`Showing ${d.dt_name || d.dt_id}`, { description: "Clear the DT search box to see all DTs again." });
  }

  /** A staff name that opens a list of the other DTs they still hold. */
  function staffName({ enumId, dtId }: { enumId: string; dtId: string }) {
    const k = `${enumId}|${dtId}`;
    const open = openStaff === k;
    const setOpen = (f: (v: boolean) => boolean) => setOpenStaff(f(open) ? k : null);
    const e = m.enumById.get(enumId);
    const o = otherOpen(enumId, dtId);
    const name = e?.full_name || e?.username || "?";
    if (!o.length) return <div className="font-semibold">{name}</div>;
    return (
      <div className="font-semibold">
        <button type="button" onClick={() => setOpen((v) => !v)} className="flex items-center gap-1 text-left underline decoration-dotted underline-offset-2">
          {name} <span className="rounded bg-warning/20 px-1 text-[11px] font-bold no-underline">⚠ {o.length} other open DT{o.length > 1 ? "s" : ""} {open ? "▲" : "▼"}</span>
        </button>
        {open && (
          <ul className="mt-1 max-h-56 overflow-y-auto rounded border bg-background text-xs font-normal">
            <li className="sticky top-0 border-b bg-background px-2 py-1">
              <button type="button" disabled={bulkBusy} className="w-full rounded border border-success px-2 py-1 font-bold text-success hover:bg-success/10" onClick={() => askBulkComplete(o)}>
                ✓ Mark all {o.length} other DT{o.length > 1 ? "s" : ""} as complete
              </button>
            </li>
            {o.map((x) => (
              <li key={x.dt_id} className="flex items-center gap-1 border-b px-2 py-1 last:border-0">
                <button type="button" className="flex-1 text-left hover:underline" onClick={() => goToDt(x)}>
                  {x.dt_name || x.dt_id} <span className="text-muted-foreground">· <FeederName name={m.feederById.get(x.feeder_id)?.feeder_name ?? x.feeder_id} /></span>
                </button>
                <button type="button" title="Mark completed" className="rounded border px-1.5 py-0.5 font-bold text-success hover:bg-success/10"
                  onClick={() => ask({ title: "Mark as completed?", body: <p><b>{x.dt_name || x.dt_id}</b> will be marked completed and its allocation closed.</p>, confirmLabel: "Yes, mark completed", onConfirm: () => completeAlloc(x) })}>✓</button>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  /** "Also on DT X" warnings for staff who still hold another DT that isn't completed. */
  function otherOpen(enumId: string, dtId: string) {
    return (openByEnum.get(enumId) ?? []).filter((x) => x.dt_id !== dtId);
  }

  if (!m.feeders.length) return <Section title="DT Allocation"><p className="text-muted-foreground">Upload the feeder lookup first.</p></Section>;

  return (
    <div className="grid gap-4 md:gap-6 xl:grid-cols-[1fr_300px]">
      <div className="space-y-4">
        <Section title="Select feeder">
          <div className="space-y-4">
            <div className="space-y-2">
              <div className="text-xs font-bold uppercase tracking-wide text-muted-foreground">1 · Feeder</div>
              <div className="flex flex-wrap gap-2">
                <Input className="h-11 w-full sm:w-56" placeholder="Search feeder name or ID" value={fq} onChange={(e) => searchFeeder(e.target.value)} />
                <select className={selectCls + " h-11 w-full font-bold sm:w-auto sm:min-w-72"} value={feederId} onChange={(e) => pickFeeder(e.target.value)}>
              {!feederMatches.some((f) => f.feeder_id === feederId) && feeder && <option value={feederId} title={feeder.feeder_name}>{shortFeederName(feeder.feeder_name)} ({feeder.feeder_id})</option>}
              {feederMatches.map((f) => {
                const s = feederStats(m, f.feeder_id);
                return <option key={f.feeder_id} value={f.feeder_id} title={f.feeder_name}>{def?.feederId === f.feeder_id ? "📌 " : ""}{f.locked ? "🔒 " : ""}{shortFeederName(f.feeder_name)} ({f.feeder_id}) · {s.unassigned} not assigned</option>;
              })}
            </select>
                {fq.trim() && <span className="self-center text-xs text-muted-foreground">{feederMatches.length} feeder{feederMatches.length === 1 ? "" : "s"} match</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant={isDefault ? "default" : "outline"} className="h-11" onClick={isDefault ? clearDefault : saveDefault}>
                  {isDefault ? "📌 Default saved · tap to clear" : "📌 Keep this feeder + filter as my default"}
                </Button>
                {def && !isDefault && <span className="text-xs text-muted-foreground">Opens on: <FeederName name={m.feederById.get(def.feederId)?.feeder_name ?? def.feederId} /></span>}
              </div>
              {defaultMissing && (
                <p className="rounded-md bg-warning/15 p-2 text-xs font-bold">
                  ⚠ Your default feeder (<FeederName name={m.feederById.get(defaultMissing.feederId)?.feeder_name ?? defaultMissing.feederId} />) is not in the current list — pick another feeder above, then use “📌 Keep this feeder + filter as my default” to save it as the new default.
                </p>
              )}
            </div>
            <div className="space-y-2">
              <div className="text-xs font-bold uppercase tracking-wide text-muted-foreground">2 · Show</div>
              <div className="-mx-1 overflow-x-auto px-1 pb-1">
                <div className="inline-flex overflow-hidden rounded-md border text-sm font-bold whitespace-nowrap" role="group" aria-label="Assigned or not assigned">
              {([["all", "All", stats.total], ["assigned", "Assigned (Ongoing)", stats.assigned], ["pending", "Not assigned", stats.unassigned], ...(needAuthCount ? [["needsauth", "Needs authorization", needAuthCount] as const] : []), ...(staleRes.stale.length ? [["stale", "Not seen 3 dates", staleRes.stale.length] as const] : [])] as const).map(([v, label, n]) => (
                <button key={v} type="button" onClick={() => setStatusF(v)} className={"min-h-11 px-3 " + (statusF === v ? "bg-foreground text-background" : "hover:bg-muted")}>{label} <span className="opacity-70">{n}</span></button>
              ))}
            </div>

              </div>
              <select className={selectCls + " h-11 w-full sm:w-auto"} value={statusF} onChange={(e) => setStatusF(e.target.value)}>
              <option value="all">All DTs</option>
              <option value="pending">Pending allocation</option>
              <option value="nocapture">No capture yet</option>
              {DT_STATUSES.filter((s) => s.value !== "unassigned").map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
            </div>
            <div className="space-y-2">
              <div className="text-xs font-bold uppercase tracking-wide text-muted-foreground">3 · Find DTs and act</div>
              <div className="flex flex-wrap gap-2">
                <Input className="h-11 w-full sm:w-56" placeholder="Search DT name or ID" value={q} onChange={(e) => setQ(e.target.value)} />
                <Button variant="outline" className="h-11" onClick={() => setSel(new Set(m.dts.filter((d) => d.feeder_id === feederId && d.status === "assigned").map((d) => d.dt_id)))} disabled={!stats.assigned}>
              Select all assigned ({stats.assigned})
            </Button>
                <Button className="h-11" onClick={() => setCheckOpen(true)}>🔎 Check DTs by date</Button>
                <Button variant="outline" className="h-11" onClick={() => setFileCheckOpen(true)}>📁 Check DTs against a file</Button>
                <Button variant="outline" className="h-11" onClick={() => setAppearedOpen(true)}>📍 Find unassigned DTs in a file</Button>
                <Button variant="outline" className="h-11" onClick={() => void navigate({ to: "/map", search: { view: "unassigned", feeder: feeder?.feeder_name ?? "" } })}>🗺 Show unassigned on map</Button>
                <Button variant="outline" className="h-11" disabled={kmlBusy || !stats.unassigned} onClick={() => void exportKmlUnassigned()}>{kmlBusy ? "Preparing…" : "🌍 Export KML (unassigned)"}</Button>
                {isAdmin && feeder && (
              <Button variant="outline" className="h-11" onClick={() => setExportOpen(true)}>📊 Export to Excel</Button>
            )}
                {isAdmin && feeder && (
              <Button variant={feeder.locked ? "default" : "outline"} className="h-11" onClick={toggleLock}>
                {feeder.locked ? <><Lock /> Locked: unlock</> : <><Unlock /> Lock feeder</>}
              </Button>
            )}
              </div>
            </div>
          </div>
          {feeder?.locked && <p className="mt-2 rounded bg-warning/20 p-2 text-xs font-bold">🔒 Locked: captures on DTs not allocated to the enumerator are flagged under Capture Alerts.</p>}
          {feeder && <p className="mt-2 text-xs text-muted-foreground">Area: {feeder.area ?? "—"} · Type: {feeder.feeder_type ?? "—"} · Start date: {fmtDate(feeder.start_date)}</p>}
        </Section>

        {staleRes.stale.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning bg-warning/10 p-3 text-sm">
            <span className="font-bold">⏱ {staleRes.stale.length} ongoing DT{staleRes.stale.length > 1 ? "s" : ""} did not show up in the last {staleRes.days.length} capture dates ({staleRes.days.map((d) => new Date(d + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" })).join(", ")}).</span>
            <span className="text-muted-foreground">If they are finished, mark them complete. DTs captured on any of those dates, including today, stay ongoing.</span>
            <Button size="sm" variant="outline" onClick={() => setStatusF("stale")}>Review them</Button>
            <Button size="sm" disabled={bulkBusy} onClick={() => askBulkComplete(staleRes.stale.map((x) => x.dt))}>Mark all {staleRes.stale.length} as complete</Button>
          </div>
        )}

        {selected.length > 0 && (
          <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-lg border bg-card p-3 shadow">
            <span className="text-sm font-bold">{selected.length} DT{selected.length > 1 ? "s" : ""} selected</span>
            <Button size="sm" disabled={bulkBusy} onClick={() => askBulkComplete(selected)}>{bulkBusy ? "Saving…" : `✓ Mark ${selected.length} as complete`}</Button>
            {selected.some((d) => m.pendingAuth.some((a) => a.dt_id === d.dt_id)) && (
              <Button size="sm" variant="outline" disabled={bulkBusy} onClick={() => void authorize(selected)}>Authorize self-assigned ({selected.filter((d) => m.pendingAuth.some((a) => a.dt_id === d.dt_id)).length})</Button>
            )}
            <Button size="sm" variant="outline" onClick={() => setSel(new Set(rows.map((d) => d.dt_id)))}>Select all {rows.length} shown</Button>
            <Button size="sm" variant="ghost" onClick={() => setSel(new Set())}>Clear</Button>
          </div>
        )}

        {/* Phone view: one card per DT with big buttons */}
        <div className="space-y-2 md:hidden">
          {rows.map((d) => {
            const acts = activeAllocs(m, d.dt_id);
            const caps = m.subsByDt.get(d.dt_id) ?? 0;
            const last = (m.allocsByDt.get(d.dt_id) ?? []).slice(-1)[0];
            return (
              <div key={d.dt_id} className={"rounded-lg border bg-card p-3 shadow-sm " + (d.status === "unassigned" ? "border-l-4 border-l-destructive" : d.status === "assigned" ? "border-l-4 border-l-success" : "")}>
                <div className="flex items-start justify-between gap-2">
                  <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" aria-label={`Select ${d.dt_name || d.dt_id}`} checked={sel.has(d.dt_id)} onChange={() => toggleSel(d.dt_id)} />
                  <div className="min-w-0 flex-1">
                    <div className={"truncate font-extrabold " + (d.status === "unassigned" ? "text-destructive" : d.status === "assigned" ? "text-success" : "")}>{d.dt_name || "(no name)"}</div>
                    <div className="text-xs text-muted-foreground">{d.dt_id} · {d.dt_type}{isPrivateDt(d) ? " · private" : ""}</div>
                    <CapturerChips caps={m.capturersByDt.get(d.dt_id) ?? []} />
                    {authControls(d)}
                    {staleTag(d.dt_id)}
                  </div>
                  {statusSelect(d)}
                </div>
                {d.status_note && <div className="mt-1 text-xs italic text-warning-foreground">{d.status_note}</div>}
                <div className="mt-2 space-y-1 text-sm">
                  {acts.length ? acts.map((a) => { return (
                    <div key={a.id}>{staffName({ enumId: a.enumerator_id, dtId: d.dt_id })}</div>
                  ); }) : <span className="text-muted-foreground">No one assigned</span>}
                </div>
                <div className="mt-1 flex justify-between text-xs text-muted-foreground">
                  <span>{last ? `From ${fmtDate(last.allocated_on)}${last.due_date ? ` · due ${fmtDate(last.due_date)}` : ""}${last.last_worked_on ? ` · worked ${fmtDate(last.last_worked_on)}` : ""}` : ""}</span>
                  <span className={caps ? "font-bold text-foreground" : "font-bold text-destructive"}>{caps} captures</span>
                </div>
                <div className="mt-3 flex flex-wrap gap-2 [&>*]:min-h-10 [&>*]:flex-1">{actions(d)}</div>
              </div>
            );
          })}
          {!rows.length && <p className="rounded-lg border bg-card p-6 text-center text-muted-foreground">No DTs match.</p>}
        </div>

        <div className="hidden overflow-x-auto rounded-lg border bg-card shadow-sm md:block">
          <table className="w-full text-sm">
            <thead className="bg-muted text-left text-xs uppercase text-muted-foreground">
              <tr><th className="p-3"><input type="checkbox" aria-label="Select all shown" checked={!!rows.length && rows.every((d) => sel.has(d.dt_id))} onChange={(e) => setSel(e.target.checked ? new Set(rows.map((d) => d.dt_id)) : new Set())} /></th><th>DT</th><th>Status</th><th>Enumerators</th><th>Allocated</th><th>Captures</th><th className="text-right pr-3">Actions</th></tr>
            </thead>
            <tbody>
              {rows.map((d) => {
                const acts = activeAllocs(m, d.dt_id);
                const last = (m.allocsByDt.get(d.dt_id) ?? []).slice(-1)[0];
                const caps = m.subsByDt.get(d.dt_id) ?? 0;
                const names = acts.map((a) => m.enumById.get(a.enumerator_id)).filter(Boolean);
                return (
                  <tr key={d.dt_id} className={"border-t " + (d.status === "unassigned" ? "bg-destructive/5" : d.status === "assigned" ? "bg-success/5" : "")}>
                    <td className="p-3"><input type="checkbox" aria-label={`Select ${d.dt_name || d.dt_id}`} checked={sel.has(d.dt_id)} onChange={() => toggleSel(d.dt_id)} /></td>
                    <td className="p-1">
                      <div className={"font-extrabold " + (d.status === "unassigned" ? "text-destructive" : d.status === "assigned" ? "text-success" : "")}>{d.dt_name || "(no name)"}</div>
                      <div className="text-xs text-muted-foreground">{d.dt_id} · {d.dt_type}</div>
                      {d.status_note && <div className="text-xs italic text-warning-foreground">{d.status_note}</div>}
                      <CapturerChips caps={m.capturersByDt.get(d.dt_id) ?? []} />
                      {authControls(d)}
                      {staleTag(d.dt_id)}
                    </td>
                    <td>{statusSelect(d)}</td>
                    <td className="text-xs">
                      {names.length ? names.map((e) => <div key={e!.id}>{staffName({ enumId: e!.id, dtId: d.dt_id })}</div>) : "—"}
                    </td>
                    <td className="text-xs">{last ? <>{fmtDate(last.allocated_on)}{last.last_worked_on && <div className="font-semibold text-success">worked {fmtDate(last.last_worked_on)}</div>}{last.due_date && <div className="text-muted-foreground">due {fmtDate(last.due_date)}</div>}{last.completed_on && <div className="text-muted-foreground">done {fmtDate(last.completed_on)}</div>}</> : "—"}</td>
                    <td className={"font-bold " + (caps ? "" : "text-destructive")}>{caps}</td>
                    <td className="pr-3"><div className="flex flex-wrap justify-end gap-1">{actions(d)}</div></td>
                  </tr>
                );
              })}
              {!rows.length && <tr><td colSpan={7} className="p-6 text-center text-muted-foreground">No DTs match.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <aside className="order-first grid grid-cols-2 gap-3 self-start xl:order-none xl:sticky xl:top-4 xl:block xl:space-y-3 [&>*:first-child]:col-span-2">
        <div className="rounded-lg bg-sidebar p-4 text-sidebar-foreground">
          <div className="text-xs uppercase tracking-wider text-sidebar-foreground/70"><FeederName name={feeder?.feeder_name} /></div>
          <div className="mt-2 grid grid-cols-2 gap-3 text-center">
            <div><div className="font-display text-5xl font-extrabold text-success">{stats.assigned}</div><div className="text-xs font-bold uppercase">Assigned</div><div className="text-[11px] font-semibold opacity-80">(Ongoing)</div></div>
            <div><div className="font-display text-5xl font-extrabold text-destructive">{stats.unassigned}</div><div className="text-xs font-bold uppercase">Not assigned</div></div>
          </div>
          <div className="mt-3 h-3 overflow-hidden rounded-full bg-sidebar-accent flex">
            <div className="bg-success" style={{ width: `${stats.total ? (stats.assigned / stats.total) * 100 : 0}%` }} />
            <div className="bg-chart-3 opacity-80" style={{ width: `${stats.total ? (stats.completed / stats.total) * 100 : 0}%`, background: "var(--accent)" }} />
          </div>
        </div>
        <Stat label="Total DTs" value={stats.total} />
        <Stat label="Completed" value={stats.completed} tone="accent" />
        <Stat label="Problematic" value={stats.problematic} tone="warning" />
        <Stat label="Access denied" value={stats.access_denied} tone="warning" />
        <Stat label="No capture yet" value={stats.noCapture} tone="danger" sub={`${stats.captures} captures on this feeder`} />
      </aside>

      {allocDt && <AllocateDialog m={m} dt={allocDt} openByEnum={openByEnum} onClose={() => setAllocDt(null)} />}
      {statusDt && <StatusDialog dt={statusDt} onClose={() => setStatusDt(null)} />}
      <DtCheckDialog m={m} feederId={feederId} open={checkOpen} onOpenChange={setCheckOpen} onComplete={bulkComplete} busy={bulkBusy} />
      <DtFileCheckDialog m={m} feederId={feederId} open={fileCheckOpen} onOpenChange={setFileCheckOpen} onComplete={bulkComplete} busy={bulkBusy} />
      <DtAppearedDialog m={m} feederId={feederId} open={appearedOpen} onOpenChange={setAppearedOpen} onSaved={() => refresh()} />
      <DtExportDialog m={m} feederId={feederId} open={exportOpen} onOpenChange={setExportOpen} />
      {dialog}
    </div>
  );
}

function AllocateDialog({ m, dt, openByEnum, onClose }: { m: Model; dt: DT; openByEnum: Map<string, DT[]>; onClose: () => void }) {
  const busyOn = (id: string) => (openByEnum.get(id) ?? []).filter((x) => x.dt_id !== dt.dt_id);
  const refresh = useRefresh();
  const [picked, setPicked] = useState<string[]>(activeAllocs(m, dt.dt_id).map((a) => a.enumerator_id));
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [due, setDue] = useState("");
  const [notes, setNotes] = useState("");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  // Team allocation is the default: it follows the Dashboard's Team Pairing Configuration.
  const [mode, setMode] = useState<"team" | "individual">("team");
  const pairs = usePairTeams(m.enumerators);
  const teamList = pairs.teams.filter((t) => teamMatches(t, q));
  const list = m.enumerators.filter((e) => e.active !== false && (!q || `${e.full_name} ${e.username} ${e.supervisor}`.toLowerCase().includes(q.toLowerCase())));

  async function save() {
    if (!picked.length) return toast.error("Pick at least one enumerator");
    // One open DT per person at a time. Private DTs are the exception, after confirming.
    const already = new Set(activeAllocs(m, dt.dt_id).map((a) => a.enumerator_id));
    const clash = picked.filter((id) => !already.has(id) && busyOn(id).length > 0);
    if (clash.length) {
      const lines = clash.map((id) => { const e = m.enumById.get(id); return `• ${e?.full_name || e?.username}: ${busyOn(id).map((x) => x.dt_name || x.dt_id).join(", ")}`; }).join("\n");
      if (!isPrivateDt(dt)) {
        return toast.error("Already on a DT that isn't completed", { description: `${lines.replace(/\n/g, "; ")}. Mark that DT completed first. Only private DTs can be given on top of another.` });
      }
      if (!window.confirm(`This is a PRIVATE DT.\n\nThese staff are still on a DT that isn't completed:\n${lines}\n\nAllocate more than 1 DT to them at the same time?`)) return;
    }
    setBusy(true);
    const uid = auth().currentUser?.uid ?? null;
    try {
    for (const a of activeAllocs(m, dt.dt_id)) {
      if (!picked.includes(a.enumerator_id)) await updateRow("allocations", a.id, { status: "cancelled" });
    }
    const existing = new Set(activeAllocs(m, dt.dt_id).map((a) => a.enumerator_id));
    const rows = picked.filter((id) => !existing.has(id)).map((id) => ({ dt_id: dt.dt_id, enumerator_id: id, allocated_on: date, due_date: due || null, notes: notes || null, allocated_by: uid, status: "active", completed_on: null }));
    for (const r of rows) await addRow("allocations", r);
    await updateRow("dts", dt.id, { status: "assigned", status_note: null, updated_at: new Date().toISOString() });
    } catch (e: any) { setBusy(false); return toast.error(e.message); }
    toast.success(`${dt.dt_name} assigned to ${picked.length} enumerator(s)`);
    setBusy(false);
    refresh();
    onClose();
  }

  const feeder = m.feederById.get(dt.feeder_id);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92vh] max-w-lg overflow-y-auto">
        <DialogHeader><DialogTitle>Allocate {dt.dt_name}{isPrivateDt(dt) ? " (private)" : ""}</DialogTitle></DialogHeader>
        {!isPrivateDt(dt) && <p className="text-xs text-muted-foreground">Staff marked "On …" still have a DT that isn&apos;t completed. Only private DTs can be given to them on top.</p>}
        <div className="space-y-3 text-sm">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label>Allocation date<Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
            <label>Due date (optional)<Input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
          </div>
          <div className="inline-flex overflow-hidden rounded-md border text-sm font-bold" role="group" aria-label="Allocation type">
            {([["team", "Team allocation"], ["individual", "Individual allocation"]] as const).map(([v, label]) => (
              <button key={v} type="button" onClick={() => setMode(v)} className={"px-3 py-1.5 " + (mode === v ? "bg-foreground text-background" : "hover:bg-muted")}>{label}</button>
            ))}
          </div>
          <Input placeholder={mode === "team" ? "Search team name or any member's name" : "Search enumerators"} value={q} onChange={(e) => setQ(e.target.value)} />
          {mode === "team" && (
            <div className="max-h-60 overflow-y-auto rounded border">
              {teamList.map((t) => {
                const ids = t.members.map((x) => x.enumeratorId).filter((x): x is string => !!x);
                const all = ids.length > 0 && ids.every((id) => picked.includes(id));
                const some = ids.some((id) => picked.includes(id));
                return (
                  <label key={t.key} className={"flex items-start gap-2 border-b px-3 py-2 last:border-0 " + (ids.length ? "cursor-pointer hover:bg-muted" : "opacity-60")}>
                    <input
                      type="checkbox" className="mt-1" disabled={!ids.length} checked={all}
                      ref={(el) => { if (el) el.indeterminate = some && !all; }}
                      onChange={(ev) => setPicked(ev.target.checked ? [...new Set([...picked, ...ids])] : picked.filter((x) => !ids.includes(x)))}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold">{t.name}</span>
                      {t.members.map((mm) => (
                        <span key={mm.group + mm.username} className="block text-xs">
                          {mm.name} <span className="text-muted-foreground">· {mm.group.toUpperCase()} @{mm.username}</span>
                          {!mm.enumeratorId && <span className="ml-1 font-bold text-warning"> not on staff list, can&apos;t be allocated</span>}
                          {mm.enumeratorId && busyOn(mm.enumeratorId).length > 0 && <span className="ml-1 rounded bg-warning/20 px-1 font-bold">On {busyOn(mm.enumeratorId).map((x) => x.dt_name || x.dt_id).join(", ")}</span>}
                        </span>
                      ))}
                    </span>
                  </label>
                );
              })}
              {pairs.loading && <p className="p-3 text-muted-foreground">Loading the Dashboard's team pairings…</p>}
              {!pairs.loading && !teamList.length && (
                <p className="p-3 text-muted-foreground">
                  {pairs.failed ? "Couldn't read the Dashboard's team pairings." : pairs.teams.length ? "No team matches that search." : "No team pairings are saved in the Dashboard yet (Enumerator Mapping > Team Pairing Configuration, then save)."}{" "}
                  <button type="button" className="font-bold underline" onClick={() => setMode("individual")}>Use individual allocation</button>
                </p>
              )}
            </div>
          )}
          {mode === "individual" && <div className="max-h-60 overflow-y-auto rounded border">
            {list.map((e) => (
              <label key={e.id} className="flex cursor-pointer items-center gap-2 border-b px-3 py-2 last:border-0 hover:bg-muted">
                <input type="checkbox" checked={picked.includes(e.id)} onChange={(ev) => setPicked(ev.target.checked ? [...picked, e.id] : picked.filter((x) => x !== e.id))} />
                <span className="font-semibold">{e.full_name || e.username}</span>
                <span className="text-xs text-muted-foreground">@{e.username}{e.supervisor ? ` · ${e.supervisor}` : ""}</span>
                {busyOn(e.id).length > 0 && <span className="ml-auto rounded bg-warning/20 px-1.5 py-0.5 text-[11px] font-bold">On {busyOn(e.id).map((x) => x.dt_name || x.dt_id).join(", ")}</span>}
              </label>
            ))}
            {!list.length && <p className="p-3 text-muted-foreground">No enumerators. Admin must upload the staff list.</p>}
          </div>}
          {picked.length > 0 && (
            <p className="text-xs text-muted-foreground">
              <b>Selected ({picked.length}):</b> {picked.map((id) => m.enumById.get(id)?.full_name || m.enumById.get(id)?.username || id).join(", ")}
            </p>
          )}
          <Input placeholder="Notes (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} />
          {picked.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {picked.map((id) => {
                const e = m.enumById.get(id);
                if (!e?.phone) return null;
                return (
                  <a key={id} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded border px-2 py-1 text-xs"
                    href={waLink(e.phone, `Hello ${e.full_name || e.username}, you have been allocated DT ${dt.dt_name} (${dt.dt_id}) on feeder ${feeder?.feeder_name} from ${date}${due ? `, due ${due}` : ""}. Capture ONLY this DT.`)}>
                    <MessageCircle className="h-3 w-3" /> Notify {e.full_name || e.username}
                  </a>
                );
              })}
            </div>
          )}
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save} disabled={busy}>Save allocation</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function StatusDialog({ dt, onClose }: { dt: DT; onClose: () => void }) {
  const refresh = useRefresh();
  const [status, setStatus] = useState(dt.status);
  const [note, setNote] = useState(dt.status_note ?? "");
  async function save() {
    try { await updateRow("dts", dt.id, { status, status_note: note || null, updated_at: new Date().toISOString() }); }
    catch (e: any) { return toast.error(e.message); }
    toast.success("Status updated");
    refresh();
    onClose();
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader><DialogTitle>Status: {dt.dt_name}</DialogTitle></DialogHeader>
        <select className={selectCls + " w-full"} value={status} onChange={(e) => setStatus(e.target.value)}>
          {DT_STATUSES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <Input placeholder="Reason / details (e.g. gate locked, owner refused)" value={note} onChange={(e) => setNote(e.target.value)} />
        <DialogFooter><Button variant="outline" onClick={onClose}>Cancel</Button><Button onClick={save}>Update</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Everyone who captured on this DT, kept even after they leave the project. Each kind looks different on purpose. */
function CapturerChips({ caps }: { caps: Capturer[] }) {
  if (!caps.length) return null;
  const cls = (c: Capturer) =>
    c.selfAssigned ? "border-warning bg-warning/20"
    : c.kind === "supervisor" ? "border-primary text-primary"
    : c.kind === "left" ? "border-dashed border-muted-foreground/60 text-muted-foreground"
    : c.kind === "unknown" ? "border-destructive text-destructive"
    : "border-border bg-muted";
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1" aria-label="Captured by">
      <span className="text-[10px] uppercase tracking-wide text-muted-foreground">Captured by</span>
      {caps.map((c) => (
        <span
          key={c.username}
          data-kind={c.kind}
          title={[c.sources.join(" + "), c.first && `first ${c.first.slice(0, 10)}`, c.last && `last ${c.last.slice(0, 10)}`].filter(Boolean).join(" · ")}
          className={"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] " + cls(c)}
        >
          <span className={c.kind === "left" ? "line-through" : ""}>{c.username}</span>
          {c.count > 0 && <span className="font-bold">×{c.count}</span>}
          {c.label && <span className="font-bold">· {c.label}</span>}
          {c.selfAssigned && <span className="font-bold">· self-assigned</span>}
        </span>
      ))}
    </div>
  );
}
