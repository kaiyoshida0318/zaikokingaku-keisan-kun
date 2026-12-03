/**
 * ログインのセッションを置く場所。
 *
 * localStorage は同じドメイン（<ユーザー名>.github.io）のほかのアプリと合わせて約5MBまでなので、
 * ほかのアプリが使い切っている PC では「exceeded the quota」でキーが通らなくなる。
 * そこで IndexedDB に置く（容量の枠が別で、ずっと大きい）。
 *
 * 保存先は上から順に試す：
 *   1. IndexedDB
 *   2. localStorage（IndexedDB が使えないブラウザ用。今までと同じ場所）
 *   3. メモリ（どちらも使えないとき。画面を閉じる・再読み込みするとキーの入れ直し）
 *
 * 以前のバージョンで localStorage に入ったセッションは、初回に IndexedDB へ移す（キーの入れ直しは不要）。
 */

const DB_NAME = "zaiko-kingaku";
const STORE_NAME = "kv";

const memory = new Map<string, string>();
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    try {
      if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB が使えません。"));
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => {
        const db = request.result;
        // ほかのタブが作り直そうとしたら手放す。次に使うとき開き直す
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("IndexedDB を開けません。"));
      request.onblocked = () => reject(new Error("IndexedDB を開けません。"));
    } catch (err) {
      reject(err);
    }
  });
  dbPromise = opening;
  // 開けなかったら、次に使うときもう一度試す
  opening.catch(() => {
    if (dbPromise === opening) dbPromise = null;
  });
  return opening;
}

async function idb<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise<T>((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, mode);
      const request = run(tx.objectStore(STORE_NAME));
      // 書き込みは、取引が終わって（ディスクに入って）から成功にする
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error ?? request.error ?? new Error("IndexedDB の読み書きに失敗しました。"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB の読み書きに失敗しました。"));
    } catch (err) {
      reject(err);
    }
  });
}

function localGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function localSet(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function localRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

async function getItem(key: string): Promise<string | null> {
  try {
    const value = await idb<unknown>("readonly", (store) => store.get(key));
    if (typeof value === "string") return value;
    // IndexedDB は使えるが空：以前のバージョンが localStorage に入れたセッションがあれば移す
    const legacy = localGet(key);
    if (legacy === null) return null;
    try {
      await idb("readwrite", (store) => store.put(legacy, key));
      localRemove(key);
    } catch {
      // 移せなければ localStorage に残したまま使う
    }
    return legacy;
  } catch {
    // IndexedDB が使えない
    return memory.get(key) ?? localGet(key);
  }
}

async function setItem(key: string, value: string): Promise<void> {
  try {
    await idb("readwrite", (store) => store.put(value, key));
    memory.delete(key);
    localRemove(key);
    return;
  } catch {
    // IndexedDB が使えない
  }
  if (localSet(key, value)) {
    memory.delete(key);
    return;
  }
  // どこにも保存できない：この画面の間だけ覚えておく。古いセッションが残っていると次回それを読んでしまうので消す
  memory.set(key, value);
  localRemove(key);
}

async function removeItem(key: string): Promise<void> {
  memory.delete(key);
  localRemove(key);
  try {
    await idb("readwrite", (store) => store.delete(key));
  } catch {
    // ignore
  }
}

/** Supabase の auth.storage に渡す */
export const authStorage = { getItem, setItem, removeItem };

/** ログアウトのとき、このブラウザに残ったセッションをすべての保存先から消す */
export async function clearAuthStorage(key: string): Promise<void> {
  await removeItem(key);
}
