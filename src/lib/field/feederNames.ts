/**
 * Display-only shortening of feeder names (v13).
 *
 * Feeder names from the lookup / GISCloud data are long, e.g.
 * "132KV CENTRAL AREA TS_33KV FDR 5_PL_PL". Only the part after "33KV"
 * is shown on screen — the stored feeder_name, feeder_id and every
 * key/lookup (including feederCompletionStatus, keyed by feeder name)
 * keep the FULL name. This helper is render-time only: it never writes
 * back to data, so it can never corrupt a key.
 *
 * Rule: take the part after the LAST occurrence of "33KV", trimmed.
 * If the name has no "33KV", or nothing is left after it, the full
 * name is returned unchanged.
 */
export function shortFeederName(name: string | null | undefined): string {
  const full = (name ?? "").trim();
  if (!full) return "";
  const idx = full.lastIndexOf("33KV");
  if (idx === -1) return full;
  const rest = full.slice(idx + "33KV".length).trim();
  return rest ? rest : full;
}
