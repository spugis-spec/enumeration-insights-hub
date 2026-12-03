/**
 * State-aware page checks for the GISCloud runner (v12).
 *
 * The runner launches Chromium with headless=false, so Immanuel can see
 * the browser and click in it. Every step below checks the CURRENT state
 * first, so when he clicks ahead the runner picks up from where he is
 * instead of redoing the step or failing:
 *
 *   layer selection  — is the wanted layer already the selected one?
 *   Export Layer     — is the Export dialog already open?
 *   CSV format       — is "2. Download file..." already showing?
 *   download click   — has a download for this layer already started?
 *
 * The helpers only use the Playwright `page` API (getByRole / getByText /
 * locator / waitForEvent), so unit tests can pass a fake page object.
 * Every check is best-effort and returns false when the state cannot be
 * determined — the caller then clicks as it always did, so a page that
 * does not expose the marker behaves exactly like before.
 */

const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function isVisible(loc, timeoutMs) {
  try {
    return (await loc.count()) > 0 && (await loc.isVisible({ timeout: timeoutMs }).catch(() => false));
  } catch {
    return false;
  }
}

/** True when the wanted layer is already the selected/highlighted one in the Layer List. */
export async function isLayerSelected(page, layer) {
  const layerRe = new RegExp(`^${escapeRegExp(layer)}$`);
  for (const make of [
    (p) => p.getByRole("treeitem", { name: layerRe }),
    (p) => p.getByRole("link", { name: layerRe }),
  ]) {
    try {
      const loc = make(page).first();
      if ((await loc.count()) === 0) continue;
      if ((await loc.getAttribute("aria-selected").catch(() => null)) === "true") return true;
      const cls = (await loc.getAttribute("class").catch(() => "")) || "";
      if (/(^|\s)(selected|active|highlighted|current)(\s|$)/i.test(cls)) return true;
      // The layer is there but carries no selected marker — not selected.
      return false;
    } catch {
      /* try the next locator */
    }
  }
  return false;
}

/** Name of the currently selected layer in the Layer List, or null when it cannot be read. */
export async function selectedLayerName(page) {
  for (const make of [
    (p) => p.locator('[role="treeitem"][aria-selected="true"]').first(),
    (p) => p.locator('[aria-selected="true"]').first(),
  ]) {
    try {
      const loc = make(page);
      if ((await loc.count()) === 0) continue;
      const text = ((await loc.textContent().catch(() => null)) ?? "").trim();
      if (text) return text;
    } catch {
      /* try the next locator */
    }
  }
  return null;
}

/** True when the Export dialog's step 1 ("1. Select output format:") is already showing. */
export async function isExportDialogOpen(page) {
  return isVisible(page.getByText("1. Select output format:", { exact: true }).first(), 1500);
}

/** True when step 2 of the Export dialog ("2. Download file...") or a -csv.zip download link is already showing. */
export async function isDownloadStepVisible(page) {
  if (await isVisible(page.getByText("2. Download file...", { exact: true }).first(), 1500)) return true;
  return isVisible(page.getByRole("link", { name: /-csv\.zip/i }).first(), 1500);
}

/** True when the page is inside a map (the Layer List panel is showing). */
export async function isInMap(page) {
  return isVisible(page.getByText(/Layer List/i).first(), 2000);
}

/**
 * Wait briefly for a download that has ALREADY been started (e.g. he
 * clicked the download link himself) — no click, just listen. Returns
 * the Download, or null when nothing started within the timeout.
 */
export async function waitForDownloadAlreadyStarted(page, timeoutMs = 3000) {
  try {
    return await page.waitForEvent("download", { timeout: timeoutMs });
  } catch {
    return null;
  }
}
