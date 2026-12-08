/**
 * Minimal in-memory IndexedDB stand-in for tests. jsdom has no IndexedDB,
 * and the analyzer store only uses a small surface: indexedDB.open (with
 * onupgradeneeded), db.transaction().objectStore().get/put/delete, and
 * request onsuccess/onerror. Events fire on a microtask, after handlers are
 * attached — exactly like the real API.
 */

type StoreMap = Map<string, unknown>;

const databases = new Map<string, Map<string, StoreMap>>();

class FakeRequest {
  result: unknown = undefined;
  error: unknown = null;
  onsuccess: ((e: { target: FakeRequest }) => void) | null = null;
  onerror: ((e: { target: FakeRequest }) => void) | null = null;
  onupgradeneeded: ((e: { target: FakeRequest; oldVersion: number }) => void) | null = null;
  onblocked: ((e: { target: FakeRequest }) => void) | null = null;

  _fireSuccess() {
    this.onsuccess?.({ target: this });
  }

  _fireError() {
    this.onerror?.({ target: this });
  }
}

function storeApi(map: StoreMap) {
  return {
    put(value: unknown, key: string) {
      const r = new FakeRequest();
      r.result = key;
      queueMicrotask(() => {
        map.set(key, value);
        r._fireSuccess();
      });
      return r;
    },
    get(key: string) {
      const r = new FakeRequest();
      queueMicrotask(() => {
        r.result = map.has(key) ? map.get(key) : undefined;
        r._fireSuccess();
      });
      return r;
    },
    delete(key: string) {
      const r = new FakeRequest();
      queueMicrotask(() => {
        map.delete(key);
        r._fireSuccess();
      });
      return r;
    },
  };
}

function makeDb(stores: Map<string, StoreMap>) {
  return {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore(n: string) {
      if (!stores.has(n)) stores.set(n, new Map());
    },
    transaction(_names: string | string[], _mode?: string) {
      return {
        objectStore(n: string) {
          let map = stores.get(n);
          if (!map) {
            map = new Map();
            stores.set(n, map);
          }
          return storeApi(map);
        },
      };
    },
    close() {},
  };
}

/** Install the fake as globalThis.indexedDB (clearing any saved databases). */
export function installFakeIndexedDb() {
  databases.clear();
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = {
    open(name: string, _version?: number) {
      const req = new FakeRequest();
      const existed = databases.has(name);
      let stores = databases.get(name);
      if (!stores) {
        stores = new Map();
        databases.set(name, stores);
      }
      req.result = makeDb(stores);
      queueMicrotask(() => {
        if (!existed) req.onupgradeneeded?.({ target: req, oldVersion: 0 });
        req._fireSuccess();
      });
      return req;
    },
  };
}

/** Remove the fake (so the store sees "IndexedDB unavailable"). */
export function uninstallFakeIndexedDb() {
  databases.clear();
  delete (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
}

/** Write a raw value through the fake, bypassing the store module (for malformed-data tests). */
export async function fakeIdbPut(dbName: string, storeName: string, key: string, value: unknown): Promise<void> {
  const factory = (globalThis as unknown as { indexedDB: { open: (n: string, v?: number) => FakeRequest } }).indexedDB;
  const req = factory.open(dbName, 1);
  await new Promise<void>((resolve) => {
    req.onsuccess = () => resolve();
  });
  const tx = (req.result as ReturnType<typeof makeDb>).transaction(storeName, "readwrite");
  const putReq = tx.objectStore(storeName).put(value, key);
  await new Promise<void>((resolve) => {
    putReq.onsuccess = () => resolve();
  });
}
