import { describe, expect, it, vi, beforeEach } from "vitest";

const firestore = vi.hoisted(() => ({
  doc: vi.fn((database: unknown, col: string, id: string) => ({ database, col, id })),
  getDoc: vi.fn(),
  setDoc: vi.fn(async () => {}),
  deleteField: vi.fn(() => "DELETE_FIELD"),
}));
vi.mock("firebase/firestore", () => firestore);

const fb = vi.hoisted(() => ({
  currentUser: { uid: "user-1" } as { uid: string } | null,
  auth: () => ({
    authStateReady: async () => {},
    get currentUser() {
      return fb.currentUser;
    },
  }),
  db: () => ({}),
}));
vi.mock("@/lib/field/firebase", () => fb);

import {
  ALLOC_DEFAULT_KEY,
  clearCloudDefault,
  clearLocalDefault,
  firstFeederWithOpenWork,
  loadCloudDefault,
  readLocalDefault,
  resolveDefault,
  saveCloudDefault,
  saveLocalDefault,
  type FeederDefault,
} from "@/lib/field/feederDefault";
import type { Model } from "@/lib/field/data";

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  fb.currentUser = { uid: "user-1" };
});

describe("resolveDefault (v11)", () => {
  it("the cloud copy wins when both exist; localStorage is the fallback", () => {
    const local: FeederDefault = { feederId: "F1", statusF: "all" };
    const cloud: FeederDefault = { feederId: "F2", statusF: "assigned" };
    expect(resolveDefault(local, cloud)).toEqual(cloud);
    expect(resolveDefault(local, null)).toEqual(local);
    expect(resolveDefault(null, cloud)).toEqual(cloud);
    expect(resolveDefault(null, null)).toBeNull();
  });
});

describe("local default (v11)", () => {
  it("round-trips through the same localStorage key the old code used", () => {
    expect(readLocalDefault()).toBeNull();
    saveLocalDefault({ feederId: "509201", statusF: "assigned" });
    expect(window.localStorage.getItem(ALLOC_DEFAULT_KEY)).toBe(
      JSON.stringify({ feederId: "509201", statusF: "assigned" }),
    );
    expect(readLocalDefault()).toEqual({ feederId: "509201", statusF: "assigned" });
    clearLocalDefault();
    expect(readLocalDefault()).toBeNull();
  });
  it("ignores a saved value that is not a feeder default", () => {
    window.localStorage.setItem(ALLOC_DEFAULT_KEY, JSON.stringify({ feederId: 123 }));
    expect(readLocalDefault()).toBeNull();
  });
});

describe("cloud default (v11)", () => {
  it("reads the saved default from the user's own users/{uid} document", async () => {
    firestore.getDoc.mockResolvedValue({
      data: () => ({ allocDefaultFeeder: { feederId: "509201", statusF: "assigned" } }),
    });
    expect(await loadCloudDefault()).toEqual({ feederId: "509201", statusF: "assigned" });
    expect(firestore.doc).toHaveBeenCalledWith({}, "users", "user-1");
  });
  it("returns null when nothing is saved, or the saved value is malformed", async () => {
    firestore.getDoc.mockResolvedValue({ data: () => ({}) });
    expect(await loadCloudDefault()).toBeNull();
    firestore.getDoc.mockResolvedValue({ data: () => ({ allocDefaultFeeder: { feederId: "" } }) });
    expect(await loadCloudDefault()).toBeNull();
  });
  it("returns null (never throws) when there is no signed-in user", async () => {
    fb.currentUser = null;
    expect(await loadCloudDefault()).toBeNull();
    expect(firestore.getDoc).not.toHaveBeenCalled();
  });
  it("saves with a merge, so the rest of the profile is untouched", async () => {
    await saveCloudDefault({ feederId: "509201", statusF: "assigned" });
    expect(firestore.setDoc).toHaveBeenCalledWith(
      { database: {}, col: "users", id: "user-1" },
      { allocDefaultFeeder: { feederId: "509201", statusF: "assigned" } },
      { merge: true },
    );
  });
  it("refuses to save to the cloud with no signed-in user, so the caller can say so", async () => {
    fb.currentUser = null;
    await expect(saveCloudDefault({ feederId: "509201", statusF: "assigned" })).rejects.toThrow(/not signed in/);
  });
  it("clearing removes only the default field, and never throws", async () => {
    await clearCloudDefault();
    expect(firestore.setDoc).toHaveBeenCalledWith(
      { database: {}, col: "users", id: "user-1" },
      { allocDefaultFeeder: "DELETE_FIELD" },
      { merge: true },
    );
    firestore.setDoc.mockRejectedValueOnce(new Error("offline"));
    await expect(clearCloudDefault()).resolves.toBeUndefined();
  });
});

describe("firstFeederWithOpenWork (v11)", () => {
  const model = (dts: { feeder_id: string; status: string }[]): Model =>
    ({
      feeders: [
        { feeder_id: "F1", feeder_name: "Finished feeder" },
        { feeder_id: "F2", feeder_name: "Open feeder" },
        { feeder_id: "F3", feeder_name: "Empty feeder" },
      ],
      dts: dts.map((d, i) => ({ ...d, dt_id: `D${i + 1}` })),
      subsByDt: new Map(),
    }) as unknown as Model;

  it("skips a completed / no-work feeder and picks the first one with unassigned or assigned DTs", () => {
    expect(
      firstFeederWithOpenWork(
        model([
          { feeder_id: "F1", status: "completed" },
          { feeder_id: "F2", status: "unassigned" },
          { feeder_id: "F2", status: "assigned" },
        ]),
      ),
    ).toBe("F2");
  });
  it("returns null when no feeder has open work", () => {
    expect(
      firstFeederWithOpenWork(model([{ feeder_id: "F1", status: "completed" }])),
    ).toBeNull();
    expect(firstFeederWithOpenWork(model([]))).toBeNull();
  });
});

describe("firestore rules (v11)", () => {
  it("let a user update only their own allocDefaultFeeder on their own profile", async () => {
    const { readFileSync } = await import("node:fs");
    const rules = readFileSync("firebase/firestore.rules", "utf8");
    expect(rules).toContain("allocDefaultFeeder");
    expect(rules).toContain('affectedKeys().hasOnly(["allocDefaultFeeder"])');
  });
});
