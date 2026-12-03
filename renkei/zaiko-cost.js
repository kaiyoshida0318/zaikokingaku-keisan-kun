/*!
 * zaiko-cost.js  v1
 * 在庫金額計算くんの「商品ごとの在庫数・原価・在庫金額」を、ほかのツール（ADcheck / Ycheck など）から読むための部品。
 *
 * - ほかのライブラリは不要。この中身を <script> にそのまま貼れば動く（1ファイルの index.html に入れられる）。
 * - 読むにはキー（在庫金額計算くんと同じキー）が1回必要。入れたあとはそのブラウザに覚えさせるので、次からは不要。
 *   ADcheck と Ycheck は同じドメインなので、どちらかで1回入れれば両方で使える。
 * - 覚える場所は IndexedDB（localStorage は容量がいっぱいになりやすいので使わない）。
 * - 在庫金額計算くんのログインとは別に持つので、こちらで出入りしても在庫金額計算くんのログインには影響しない。
 *
 * 使い方：
 *   const zaiko = createZaikoCost({ supabaseUrl: "https://xxxx.supabase.co", anonKey: "...", loginEmail: "..." });
 *   if (!(await zaiko.isSignedIn())) await zaiko.signIn(キー);   // キーが違えば例外
 *   const data = await zaiko.load();                              // 10分以内に読んだものがあればそれを返す
 *   const item = data.find("sika04");                             // 商品コードで引く。大文字・小文字、前後の空白は気にしなくてよい
 *   if (item) console.log(item.latest_cost, item.avg_cost, item.qty, item.value_jpy, item.rep_code);
 *   const group = data.findGroup("sika");                         // 代表商品コードで引く（型番違いをまとめたもの）
 *   if (group) console.log(group.latest_cost, group.avg_cost, group.qty, group.value_jpy, group.codes);
 *
 * 返るデータの形は「在庫金額計算くん_データ連携.md」を参照。
 */
(function (root) {
  "use strict";

  var DB_NAME = "zaiko-cost-link";
  var STORE = "kv";
  var SESSION_KEY = "session";
  var DATA_KEY = "data";
  var LOCK_NAME = "zaiko-cost-link:refresh";
  var DEFAULT_MAX_AGE_MS = 10 * 60 * 1000;
  /** 期限のこれだけ前になったら、先にログインを更新する（秒） */
  var REFRESH_MARGIN_SEC = 60;

  /** キーの入れ直しが必要なとき（未入力・期限切れ・キーが変わった）に投げる。e.needsKey === true */
  function ZaikoCostAuthError(message) {
    var e = new Error(message || "キーを入力してください。");
    e.name = "ZaikoCostAuthError";
    e.needsKey = true;
    return e;
  }

  // ---------- 保存（IndexedDB。使えなければ、この画面の間だけメモリに持つ） ----------
  var memory = {};
  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    var opening = new Promise(function (resolve, reject) {
      try {
        if (typeof indexedDB === "undefined") return reject(new Error("no indexedDB"));
        var req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = function () {
          if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
        };
        req.onsuccess = function () {
          var db = req.result;
          db.onversionchange = function () { db.close(); dbPromise = null; };
          db.onclose = function () { dbPromise = null; };
          resolve(db);
        };
        req.onerror = function () { reject(req.error || new Error("indexedDB open failed")); };
        req.onblocked = function () { reject(new Error("indexedDB blocked")); };
      } catch (err) { reject(err); }
    });
    dbPromise = opening;
    opening.catch(function () { if (dbPromise === opening) dbPromise = null; });
    return opening;
  }

  function idb(mode, run) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = db.transaction(STORE, mode);
          var req = run(tx.objectStore(STORE));
          tx.oncomplete = function () { resolve(req.result); };
          tx.onerror = function () { reject(tx.error || req.error || new Error("indexedDB failed")); };
          tx.onabort = function () { reject(tx.error || new Error("indexedDB aborted")); };
        } catch (err) { reject(err); }
      });
    });
  }

  function kvGet(key) {
    return idb("readonly", function (s) { return s.get(key); }).then(
      function (v) { return v === undefined ? null : v; },
      function () { return Object.prototype.hasOwnProperty.call(memory, key) ? memory[key] : null; }
    );
  }
  function kvSet(key, value) {
    return idb("readwrite", function (s) { return s.put(value, key); }).then(
      function () { delete memory[key]; },
      function () { memory[key] = value; }
    );
  }
  function kvDel(key) {
    delete memory[key];
    return idb("readwrite", function (s) { return s.delete(key); }).then(function () {}, function () {});
  }

  /** 同じブラウザで ADcheck と Ycheck を同時に開いていても、ログインの更新が重ならないようにする */
  function withLock(fn) {
    try {
      if (typeof navigator !== "undefined" && navigator.locks && navigator.locks.request) {
        return navigator.locks.request(LOCK_NAME, fn);
      }
    } catch (err) { /* そのまま実行 */ }
    return Promise.resolve().then(fn);
  }

  function nowSec() { return Math.floor(Date.now() / 1000); }

  // ---------- 本体 ----------
  function createZaikoCost(config) {
    config = config || {};
    var url = String(config.supabaseUrl || "").trim().replace(/\/+$/, "");
    var anonKey = String(config.anonKey || "").trim();
    var loginEmail = String(config.loginEmail || "").trim();
    var doFetch = config.fetch || (typeof fetch !== "undefined" ? fetch.bind(root) : null);
    if (!url || !anonKey || !loginEmail) throw new Error("createZaikoCost: supabaseUrl / anonKey / loginEmail を設定してください。");
    if (!doFetch) throw new Error("createZaikoCost: fetch が使えません。");

    function authPost(path, body, token) {
      return doFetch(url + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: anonKey,
          Authorization: "Bearer " + (token || anonKey),
        },
        body: JSON.stringify(body || {}),
      });
    }

    function toSession(json) {
      if (!json || !json.access_token || !json.refresh_token) throw new Error("ログインの応答が正しくありません。");
      return {
        access_token: json.access_token,
        refresh_token: json.refresh_token,
        expires_at: Number(json.expires_at) || nowSec() + (Number(json.expires_in) || 3600),
      };
    }

    function readError(res) {
      return res.text().then(function (text) {
        try {
          var j = JSON.parse(text);
          return String(j.msg || j.message || j.error_description || j.error || text);
        } catch (err) { return text || "HTTP " + res.status; }
      }, function () { return "HTTP " + res.status; });
    }

    /** キーを入れる。合っていればこのブラウザに覚える。違えば「キーが違います。」の例外 */
    function signIn(key) {
      key = String(key == null ? "" : key);
      if (!key) return Promise.reject(ZaikoCostAuthError("キーを入力してください。"));
      return authPost("/auth/v1/token?grant_type=password", { email: loginEmail, password: key }).then(function (res) {
        if (res.ok) return res.json().then(function (json) { return kvSet(SESSION_KEY, toSession(json)); });
        return readError(res).then(function (message) {
          if (res.status === 400 || res.status === 401) {
            throw ZaikoCostAuthError(/invalid login credentials/i.test(message) ? "キーが違います。" : message);
          }
          throw new Error(message);
        });
      });
    }

    /** このブラウザにキーを覚えているか（期限が切れていても true。そのときは load が自動で更新する） */
    function isSignedIn() {
      return kvGet(SESSION_KEY).then(function (s) { return !!(s && s.refresh_token); });
    }

    /** このブラウザから、覚えたキーと読んだデータを消す */
    function signOut() {
      return kvGet(SESSION_KEY).then(function (s) {
        var done = function () { return Promise.all([kvDel(SESSION_KEY), kvDel(DATA_KEY)]).then(function () {}); };
        if (!s || !s.access_token) return done();
        return authPost("/auth/v1/logout?scope=local", {}, s.access_token).then(done, done);
      });
    }

    function refresh(force) {
      return withLock(function () {
        return kvGet(SESSION_KEY).then(function (s) {
          if (!s || !s.refresh_token) throw ZaikoCostAuthError();
          // 待っている間に別のタブが更新していれば、それを使う
          if (!force && s.expires_at - nowSec() > REFRESH_MARGIN_SEC) return s.access_token;
          return authPost("/auth/v1/token?grant_type=refresh_token", { refresh_token: s.refresh_token }).then(function (res) {
            if (res.ok) {
              return res.json().then(function (json) {
                var next = toSession(json);
                return kvSet(SESSION_KEY, next).then(function () { return next.access_token; });
              });
            }
            return readError(res).then(function (message) {
              if (res.status === 400 || res.status === 401 || res.status === 403) {
                // 覚えていたログインがもう使えない（長く使っていない・キーが変わった）
                return kvDel(SESSION_KEY).then(function () {
                  throw ZaikoCostAuthError("キーをもう一度入力してください。");
                });
              }
              throw new Error(message);
            });
          });
        });
      });
    }

    function getToken() {
      return kvGet(SESSION_KEY).then(function (s) {
        if (!s || !s.refresh_token) throw ZaikoCostAuthError();
        if (s.access_token && s.expires_at - nowSec() > REFRESH_MARGIN_SEC) return s.access_token;
        return refresh(false);
      });
    }

    function callExport(token, options) {
      return doFetch(url + "/rest/v1/rpc/cost_export", {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: anonKey, Authorization: "Bearer " + token },
        body: JSON.stringify({
          p_only_in_stock: !!options.onlyInStock,
          p_snapshot_days: options.snapshotDays == null ? 400 : Number(options.snapshotDays),
        }),
      });
    }

    function normCode(code) { return String(code == null ? "" : code).trim().toLowerCase(); }

    /** 読んだデータに、商品コード・代表商品コードから引くための find / findGroup を付ける */
    function decorate(payload, meta) {
      var byCode = new Map();
      var items = (payload && payload.items) || [];
      for (var i = 0; i < items.length; i++) byCode.set(normCode(items[i].code_lc || items[i].code), items[i]);
      var out = {};
      for (var k in payload) if (Object.prototype.hasOwnProperty.call(payload, k)) out[k] = payload[k];
      var byRep = new Map();
      var groups = (payload && payload.groups) || [];
      for (var g = 0; g < groups.length; g++) byRep.set(normCode(groups[g].rep_code), groups[g]);
      out.items = items;
      out.groups = groups;
      out.byCode = byCode;
      out.byRep = byRep;
      /** 商品コードで引く。なければ null */
      out.find = function (code) { return byCode.get(normCode(code)) || null; };
      /** 代表商品コードで引く。なければ null */
      out.findGroup = function (repCode) { return byRep.get(normCode(repCode)) || null; };
      /** 商品コードから、その商品が入っている代表商品を引く。なければ null */
      out.findGroupOf = function (code) {
        var item = byCode.get(normCode(code));
        return item ? byRep.get(normCode(item.rep_code)) || null : null;
      };
      out.fetchedAt = meta.fetchedAt;      // このブラウザが読んだ日時（ISO）
      out.fromCache = !!meta.fromCache;    // 前に読んだものを返した
      out.stale = !!meta.stale;            // 読み直しに失敗したので、前に読んだものを返した
      return out;
    }

    /**
     * データを読む。
     *   options.force        true = 前に読んだものを使わず、必ず読み直す
     *   options.maxAgeMs     前に読んだものを使う時間（初期値10分）
     *   options.onlyInStock  true = 在庫がある商品だけ
     *   options.snapshotDays 日々の記録を何日分付けるか（初期値400、0 = 付けない）
     * キーが必要なときは e.needsKey === true の例外。
     */
    function load(options) {
      options = options || {};
      var maxAge = options.maxAgeMs == null ? (config.cacheMaxAgeMs == null ? DEFAULT_MAX_AGE_MS : config.cacheMaxAgeMs) : options.maxAgeMs;
      var variant = (options.onlyInStock ? "1" : "0") + ":" + (options.snapshotDays == null ? 400 : Number(options.snapshotDays));

      return kvGet(DATA_KEY).then(function (cached) {
        var usable = cached && cached.variant === variant && cached.payload ? cached : null;
        if (usable && !options.force && Date.now() - Date.parse(usable.fetchedAt) < maxAge) {
          // キーを消したあとに前のデータが出ないよう、覚えているときだけ返す
          return isSignedIn().then(function (ok) {
            if (!ok) throw ZaikoCostAuthError();
            return decorate(usable.payload, { fetchedAt: usable.fetchedAt, fromCache: true });
          });
        }

        var run = function (token) { return callExport(token, options); };
        return getToken()
          .then(function (token) {
            return run(token).then(function (res) {
              if (res.status !== 401) return res;
              // ログインの期限が切れていたら、更新して1回だけやり直す
              return refresh(true).then(run);
            });
          })
          .then(function (res) {
            if (res.ok) return res.json();
            return readError(res).then(function (message) {
              if (res.status === 401 || res.status === 403) throw ZaikoCostAuthError("キーをもう一度入力してください。");
              if (res.status === 404 || /cost_export|PGRST202/i.test(message)) {
                throw new Error("Supabase に cost_export がありません。在庫金額計算くんの supabase/zaiko_kingaku.sql を SQL Editor で実行してください。");
              }
              throw new Error(message);
            });
          })
          .then(function (payload) {
            if (!payload || !Array.isArray(payload.items)) throw new Error("在庫金額計算くんの応答が正しくありません。");
            var fetchedAt = new Date().toISOString();
            return kvSet(DATA_KEY, { variant: variant, fetchedAt: fetchedAt, payload: payload }).then(function () {
              return decorate(payload, { fetchedAt: fetchedAt });
            });
          })
          .catch(function (err) {
            // 通信できないだけなら、前に読んだものを「古いかもしれない」印を付けて返す
            if (usable && !(err && err.needsKey)) {
              return decorate(usable.payload, { fetchedAt: usable.fetchedAt, fromCache: true, stale: true });
            }
            throw err;
          });
      });
    }

    return { signIn: signIn, signOut: signOut, isSignedIn: isSignedIn, load: load };
  }

  root.createZaikoCost = createZaikoCost;
  if (typeof module !== "undefined" && module.exports) module.exports = { createZaikoCost: createZaikoCost };
})(typeof window !== "undefined" ? window : globalThis);
