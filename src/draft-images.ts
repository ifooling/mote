// 待上传草稿图片的 IndexedDB 暂存：刷新页面恢复草稿时同步恢复本地 File，避免正文里的 /api/attachments/<id> 裂图 404。
const DB_NAME = "mote-draft-images";
const STORE_NAME = "files";
const DB_VERSION = 1;

export interface StoredDraftImage {
  key: string;
  draftKey: string;
  id: string;
  file: File;
  savedAt: number;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("by_draft", "draftKey", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveDraftImages(draftKey: string, items: { id: string; file: File }[]): Promise<void> {
  if (!draftKey || !items.length) return;
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const now = Date.now();
      for (const item of items) {
        store.put({
          key: `${draftKey}::${item.id}`,
          draftKey,
          id: item.id,
          file: item.file,
          savedAt: now,
        } satisfies StoredDraftImage);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}

export async function loadDraftImages(draftKey: string): Promise<{ id: string; file: File }[]> {
  if (!draftKey) return [];
  const db = await openDb();
  if (!db) return [];
  try {
    return await new Promise<{ id: string; file: File }[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const idx = tx.objectStore(STORE_NAME).index("by_draft");
      const req = idx.getAll(draftKey);
      req.onsuccess = () => {
        const rows = (req.result as StoredDraftImage[] | undefined) ?? [];
        resolve(rows.filter((r) => r?.id && r.file instanceof File).map((r) => ({ id: r.id, file: r.file })));
      };
      req.onerror = () => resolve([]);
    });
  } finally {
    db.close();
  }
}

export async function clearDraftImages(draftKey: string): Promise<void> {
  if (!draftKey) return;
  const db = await openDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.index("by_draft").getAllKeys(draftKey);
      req.onsuccess = () => {
        for (const k of req.result ?? []) store.delete(k);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } finally {
    db.close();
  }
}
