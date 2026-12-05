import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { statusLabel } from "@/lib/field/data";
import { shortFeederName } from "@/lib/field/feederNames";

/**
 * Display-only feeder name: the short form (part after "33KV") with the
 * full name one hover away via the title tooltip. The full name is never
 * changed — this only affects what is rendered.
 */
export function FeederName({ name, className }: { name: string | null | undefined; className?: string }) {
  const full = (name ?? "").trim();
  return (
    <span title={full || undefined} className={className}>
      {shortFeederName(full)}
    </span>
  );
}

export function Stat({ label, value, tone = "default", sub }: { label: string; value: number | string; tone?: "default" | "success" | "danger" | "warning" | "accent"; sub?: string }) {
  const toneCls = {
    default: "border-l-primary",
    success: "border-l-success text-success",
    danger: "border-l-destructive text-destructive",
    warning: "border-l-warning",
    accent: "border-l-accent",
  }[tone];
  return (
    <div className={cn("rounded-lg border border-l-4 bg-card p-4 shadow-sm", toneCls)}>
      <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{label}</div>
      <div className="font-display text-4xl font-extrabold leading-none mt-1">{value}</div>
      {sub && <div className="mt-1 text-xs text-muted-foreground">{sub}</div>}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const cls: Record<string, string> = {
    unassigned: "bg-destructive text-destructive-foreground",
    assigned: "bg-success text-success-foreground",
    completed: "bg-primary text-primary-foreground",
    problematic: "bg-warning text-warning-foreground",
    access_denied: "bg-foreground text-background",
  };
  return (
    <span className={cn("inline-block rounded px-2 py-0.5 text-xs font-extrabold uppercase tracking-wide", cls[status] ?? "bg-muted")}>
      {status === "unassigned" ? "Not assigned" : statusLabel(status)}
    </span>
  );
}

export function Section({
  title,
  children,
  actions,
  collapsible,
}: {
  title: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
  /**
   * When set, the title becomes a toggle: collapsed hides the body and
   * shows `summary` instead, so a long section can sit quietly on the
   * page until it is needed. Callers own the collapsed state (e.g.
   * localStorage) — Section only renders it.
   */
  collapsible?: { collapsed: boolean; onToggle: () => void; summary?: React.ReactNode };
}) {
  return (
    <section className="rounded-lg border bg-card p-4 shadow-sm">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        {collapsible ? (
          <button
            type="button"
            onClick={collapsible.onToggle}
            aria-expanded={!collapsible.collapsed}
            aria-label={collapsible.collapsed ? `Expand ${title}` : `Collapse ${title}`}
            className="flex min-w-0 items-center gap-1 text-left"
          >
            <ChevronDown
              className={cn("h-5 w-5 shrink-0 transition-transform", collapsible.collapsed && "-rotate-90")}
              aria-hidden
            />
            <h2 className="font-display text-xl font-bold uppercase tracking-wide">{title}</h2>
          </button>
        ) : (
          <h2 className="font-display text-xl font-bold uppercase tracking-wide">{title}</h2>
        )}
        {actions}
      </div>
      {collapsible?.collapsed ? (
        collapsible.summary ? (
          <p className="text-sm text-muted-foreground">{collapsible.summary}</p>
        ) : null
      ) : (
        children
      )}
    </section>
  );
}

export const selectCls = "h-9 rounded-md border border-input bg-background px-2 text-sm";
