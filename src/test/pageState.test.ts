import { describe, expect, it } from "vitest";
import {
  isDownloadStepVisible,
  isExportDialogOpen,
  isInMap,
  isLayerSelected,
  selectedLayerName,
  waitForDownloadAlreadyStarted,
} from "../../server/giscloud/pageState.mjs";

/** Minimal fake Playwright page: only the API the state-aware helpers use. */
function fakeLoc(opts: { count?: number; visible?: boolean; attrs?: Record<string, string | null>; text?: string } = {}) {
  const { count = 1, visible = true, attrs = {}, text = "" } = opts;
  return {
    first() {
      return this;
    },
    count: async () => count,
    isVisible: async () => visible,
    getAttribute: async (name: string) => attrs[name] ?? null,
    textContent: async () => text,
    click: async () => {},
  };
}

type FakeState = {
  treeitem?: { count?: number; attrs?: Record<string, string | null> };
  link?: { count?: number; visible?: boolean };
  dialog?: boolean;
  step2?: boolean;
  inMap?: boolean;
  selectedText?: string | null;
  download?: unknown;
};

function fakePage(state: FakeState = {}) {
  return {
    getByRole: (role: string) => {
      if (role === "treeitem") return fakeLoc(state.treeitem ?? { count: 0 });
      if (role === "link") return fakeLoc(state.link ?? { count: 0, visible: false });
      return fakeLoc({ count: 0 });
    },
    getByText: (pattern: unknown) => {
      const s = String(pattern);
      if (s.includes("1. Select output format")) return fakeLoc({ count: state.dialog ? 1 : 0, visible: !!state.dialog });
      if (s.includes("2. Download file")) return fakeLoc({ count: state.step2 ? 1 : 0, visible: !!state.step2 });
      if (/Layer List/i.test(s)) return fakeLoc({ count: state.inMap ? 1 : 0, visible: !!state.inMap });
      return fakeLoc({ count: 0 });
    },
    locator: (sel: string) => {
      if (sel.includes("aria-selected")) {
        return fakeLoc({ count: state.selectedText ? 1 : 0, text: state.selectedText ?? "" });
      }
      return fakeLoc({ count: 0 });
    },
    waitForEvent: async (event: string) => {
      if (event === "download" && state.download) return state.download;
      throw new Error("timeout");
    },
  };
}

describe("state-aware pickup helpers (v12 — click ahead in the visible browser)", () => {
  it("isLayerSelected: true when the treeitem is aria-selected, false when it is not, false when the layer is absent", async () => {
    expect(await isLayerSelected(fakePage({ treeitem: { attrs: { "aria-selected": "true" } } }) as never, "LT Pole")).toBe(true);
    expect(await isLayerSelected(fakePage({ treeitem: { attrs: { "aria-selected": "false" } } }) as never, "LT Pole")).toBe(false);
    expect(await isLayerSelected(fakePage({ treeitem: { attrs: {} } }) as never, "LT Pole")).toBe(false);
    expect(await isLayerSelected(fakePage({ treeitem: { count: 0 } }) as never, "LT Pole")).toBe(false);
  });

  it("isLayerSelected: a 'selected' class counts too", async () => {
    expect(await isLayerSelected(fakePage({ treeitem: { attrs: { class: "layer-item selected" } } }) as never, "LT Pole")).toBe(true);
  });

  it("selectedLayerName reads the selected layer, or null when nothing is selected", async () => {
    expect(await selectedLayerName(fakePage({ selectedText: "LT Pole" }) as never)).toBe("LT Pole");
    expect(await selectedLayerName(fakePage({ selectedText: null }) as never)).toBeNull();
  });

  it("isExportDialogOpen follows the step-1 heading", async () => {
    expect(await isExportDialogOpen(fakePage({ dialog: true }) as never)).toBe(true);
    expect(await isExportDialogOpen(fakePage({ dialog: false }) as never)).toBe(false);
  });

  it("isDownloadStepVisible follows step 2 or a -csv.zip link", async () => {
    expect(await isDownloadStepVisible(fakePage({ step2: true }) as never)).toBe(true);
    expect(await isDownloadStepVisible(fakePage({ step2: false, link: { count: 1, visible: true } }) as never)).toBe(true);
    expect(await isDownloadStepVisible(fakePage({ step2: false, link: { count: 0, visible: false } }) as never)).toBe(false);
  });

  it("isInMap follows the Layer List panel", async () => {
    expect(await isInMap(fakePage({ inMap: true }) as never)).toBe(true);
    expect(await isInMap(fakePage({ inMap: false }) as never)).toBe(false);
  });

  it("waitForDownloadAlreadyStarted returns an already-started download, or null", async () => {
    const dl = { suggestedFilename: "lt_pole-csv.zip" };
    expect(await waitForDownloadAlreadyStarted(fakePage({ download: dl }) as never, 100)).toBe(dl);
    expect(await waitForDownloadAlreadyStarted(fakePage({}) as never, 10)).toBeNull();
  });
});
