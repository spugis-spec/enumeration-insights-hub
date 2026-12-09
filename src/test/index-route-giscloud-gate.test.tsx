import { describe, expect, it, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const state = vi.hoisted(() => ({
  role: "admin" as string,
  signedIn: true,
  hangRole: false,
}));
vi.mock("@/lib/field/dataTools", () => ({ logUpload: vi.fn(async () => {}) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("@/lib/field/firebase", () => ({
  auth: () => ({ currentUser: state.signedIn ? { uid: "admin1" } : null }),
  db: () => ({}),
  currentUser: async () => (state.signedIn ? { uid: "admin1", email: "boss@x.com" } : null),
}));
vi.mock("firebase/firestore", () => ({
  doc: vi.fn(),
  getDoc: vi.fn(async () => {
    if (state.hangRole) await new Promise(() => {});
    return { data: () => ({ role: state.role, full_name: "Boss" }) };
  }),
}));

import { Route } from "@/routes/index";

const Index = Route.options.component!;

const mount = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Index />
    </QueryClientProvider>,
  );

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  state.role = "admin";
  state.signedIn = true;
  state.hangRole = false;
  vi.unstubAllGlobals();
});

/** The dashboard iframe is the page itself — it renders for everyone, gate or no gate. */
const expectIframe = () =>
  expect(screen.getByTitle("AEDC GIS Enumeration Performance Report Dashboard")).toBeTruthy();
const expectNoGisCloud = () => {
  expect(screen.queryByText("GISCloud automation — Dashboard Data Upload")).toBeNull();
  expect(screen.queryByText(/Runner online/)).toBeNull();
  expect(screen.queryByText(/How it flows/)).toBeNull();
  expect(document.querySelector("#giscloud-automation")).toBeNull();
};

describe("Index route — GISCloud section is admin-only (v18.2)", () => {
  it("signed out: no GISCloud markup at all, dashboard iframe still renders", async () => {
    state.signedIn = false;
    mount();
    // useRole resolves to null once the query settles; the iframe is there from the first paint.
    await waitFor(() => expect(screen.getByTitle("AEDC GIS Enumeration Performance Report Dashboard")).toBeTruthy());
    expectNoGisCloud();
    expectIframe();
  });

  it("supervisor: no GISCloud markup at all, dashboard iframe still renders", async () => {
    state.role = "supervisor";
    mount();
    await waitFor(() => expect(screen.queryByText("GISCloud automation — Dashboard Data Upload")).toBeNull());
    // Give the role query a moment to settle so this is not a pass-by-loading.
    await new Promise((r) => setTimeout(r, 100));
    expectNoGisCloud();
    expectIframe();
  });

  it("role 'none': no GISCloud markup at all, dashboard iframe still renders", async () => {
    state.role = "none";
    mount();
    await new Promise((r) => setTimeout(r, 100));
    expectNoGisCloud();
    expectIframe();
  });

  it("while the role is still loading: no GISCloud markup at all, dashboard iframe still renders", async () => {
    state.hangRole = true;
    mount();
    // The role query never resolves, so the section must stay hidden.
    await new Promise((r) => setTimeout(r, 200));
    expectNoGisCloud();
    expectIframe();
  });

  it("admin: section, runner status and 'How it flows' all render above the iframe", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).endsWith("/health")) {
          return { ok: true, status: 200, json: async () => ({ playwright: true, version: "v15" }) };
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    try {
      mount();
      // The role query resolves async — the section appears once it does.
      await screen.findByText("GISCloud automation — Dashboard Data Upload", {}, { timeout: 10_000 });
      expect(screen.getByText(/How it flows/)).toBeTruthy();
      expect(document.querySelector("#giscloud-automation")).toBeTruthy();
      expectIframe();
      // Mock mode is on by default, and its header reads "Mock mode — no
      // real login" instead of the runner status — switch it off (as the
      // live-mode tests do) so the runner status shows.
      fireEvent.click(screen.getByRole("button", { name: "Expand GISCloud automation — Dashboard Data Upload" }));
      fireEvent.click(screen.getByLabelText(/Mock \/ Dry-run mode/));
      await waitFor(() => expect(screen.getByText(/Runner online · v15/)).toBeTruthy(), { timeout: 10_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  }, 20_000);
});
