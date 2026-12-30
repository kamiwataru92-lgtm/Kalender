// Kalender AIエージェント連携 API（Vercel のサーバーレス関数）
//
// Muse などのAIエージェントが、Gmail や大学のポータルで見つけた予定・課題を
// Kalender に書き込むための入口。
//
//   GET  /api/agent/openapi        … このAPIの説明（OpenAPI）。キー不要
//   GET  /api/agent/summary        … 期間内の予定・やること・時間割を読む
//   POST /api/agent/events         … 予定を追加・更新・削除（externalId で重複を防ぐ）
//   POST /api/agent/todos          … やること（課題の締切など）を追加・更新・削除
//   POST /api/agent/academic       … 学年暦（学期・休みの期間・休講日・授業日・振替）を登録
//
//   GET/POST/DELETE /api/agent/key … 連携キーの確認・発行・無効化（Kalenderの画面から。Googleログインが必要）
//
// 守りの仕組み
//   1. エージェントは「連携キー」（kal_…）でだけ入れる。キーはハッシュにして保存し、本人の画面からいつでも無効にできる
//   2. 連携キーを発行・無効化できるのは、Googleでログインした本人の画面（ALLOWED_ORIGIN）からだけ
//   3. エージェントが変えられるのは「予定」「やること」「学年暦」だけ。自分で入力した項目は書き換え・削除できない
//   4. 1回に送れる数・文字数・保存できる数に上限がある
//
// 必要な環境変数
//   FIREBASE_PROJECT_ID       … api/menu.js と同じ
//   ALLOWED_ORIGIN            … api/menu.js と同じ
//   FIREBASE_SERVICE_ACCOUNT  … Firebase のサービスアカウントの秘密鍵（JSON をそのまま）。AGENT_SETUP.md を参照

import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  MAX_ITEMS_PER_REQUEST,
  MAX_SUMMARY_DAYS,
  EVENTS_KEY,
  TODOS_KEY,
  LESSONS_KEY,
  ACADEMIC_KEY,
  academicSummary,
  addDays,
  applyAcademicItems,
  applyAgentItems,
  buildSummary,
  daysBetween,
  hashKey,
  isDateString,
  isKind,
  looksLikeAgentKey,
  newAgentKey,
  parseAcademic,
  parseList,
  storageKeyOf,
  todayInTokyo
} from "../_agent.js";
import { openApiSpec } from "../_agent-openapi.js";

const GOOGLE_KEYS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

const LAST_USED_INTERVAL_MS = 10 * 60 * 1000;

// ---- 本物の依存先（テストでは差し替える） ----
async function verifyFirebaseUser(req) {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!projectId || !token) return null;

  try {
    const { payload } = await jwtVerify(token, GOOGLE_KEYS, {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId
    });
    return payload.sub ? payload : null;
  } catch (error) {
    return null;
  }
}

let cachedDb = null;
async function getAdminDb() {
  if (cachedDb) return cachedDb;

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) return null;

  let account;
  try {
    account = JSON.parse(raw);
  } catch (error) {
    console.error("FIREBASE_SERVICE_ACCOUNT が JSON として読めません");
    return null;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (projectId && account.project_id !== projectId) {
    console.error("FIREBASE_SERVICE_ACCOUNT のプロジェクトが FIREBASE_PROJECT_ID と違います");
    return null;
  }

  const { initializeApp, cert, getApps } = await import("firebase-admin/app");
  const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
  const app = getApps()[0] || initializeApp({ credential: cert(account) });
  const firestore = getFirestore(app);

  cachedDb = {
    firestore,
    serverTimestamp: () => FieldValue.serverTimestamp()
  };
  return cachedDb;
}

// ---- 共通 ----
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function setBrowserCors(req, res) {
  const allowed = process.env.ALLOWED_ORIGIN || "";
  const origin = req.headers.origin || "";
  if (allowed && origin === allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "600");
}

function agentKeyFrom(req) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) return header.slice(7).trim();
  const alt = req.headers["x-kalender-key"];
  return typeof alt === "string" ? alt.trim() : "";
}

function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch (error) {
      return null;
    }
  }
  return null;
}

function baseUrl(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
  const proto = req.headers["x-forwarded-proto"] || "https";
  return `${proto}://${host}`;
}

export function createHandler({ getDb = getAdminDb, verifyUser = verifyFirebaseUser, now = () => new Date() } = {}) {
  // 連携キー → ユーザーID
  async function userFromAgentKey(db, req) {
    const key = agentKeyFrom(req);
    if (!looksLikeAgentKey(key)) return null;

    const ref = db.firestore.collection("agentKeys").doc(hashKey(key));
    const snap = await ref.get();
    if (!snap.exists) return null;
    const data = snap.data() || {};
    if (typeof data.uid !== "string" || !data.uid) return null;

    // 最後に使った時刻（書き込みを減らすため、ときどきだけ）
    const last = data.lastUsedAt?.toMillis?.() ?? 0;
    if (now().getTime() - last > LAST_USED_INTERVAL_MS) {
      ref.update({ lastUsedAt: db.serverTimestamp() }).catch(() => {});
    }
    return data.uid;
  }

  function userDataRef(db, uid, storageKey) {
    return db.firestore.collection("users").doc(uid).collection("data").doc(storageKey);
  }

  // ---- 連携キーの発行・確認・無効化（Kalenderの画面から） ----
  async function handleKey(req, res, db) {
    setBrowserCors(req, res);
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    const allowed = process.env.ALLOWED_ORIGIN || "";
    if (!allowed || req.headers.origin !== allowed) {
      send(res, 403, { error: "この画面からは使えません" });
      return;
    }

    const user = await verifyUser(req);
    if (!user) {
      send(res, 401, { error: "ログインが必要です" });
      return;
    }

    const uid = user.sub;
    const infoRef = db.firestore.collection("users").doc(uid).collection("agent").doc("key");
    const keysCol = db.firestore.collection("agentKeys");

    // 今のキーを消す（本人のキーのときだけ）
    const revokeCurrent = async () => {
      const info = await infoRef.get();
      const hash = info.exists ? info.data()?.hash : null;
      if (typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) {
        const keyRef = keysCol.doc(hash);
        const keySnap = await keyRef.get();
        if (keySnap.exists && keySnap.data()?.uid === uid) await keyRef.delete();
      }
      if (info.exists) await infoRef.delete();
    };

    if (req.method === "GET") {
      const info = await infoRef.get();
      if (!info.exists) {
        send(res, 200, { exists: false });
        return;
      }
      const keySnap = await keysCol.doc(info.data().hash).get();
      if (!keySnap.exists || keySnap.data()?.uid !== uid) {
        send(res, 200, { exists: false });
        return;
      }
      const toIso = value => (value?.toDate ? value.toDate().toISOString() : null);
      send(res, 200, {
        exists: true,
        hint: info.data().hint || "",
        createdAt: toIso(keySnap.data().createdAt),
        lastUsedAt: toIso(keySnap.data().lastUsedAt)
      });
      return;
    }

    if (req.method === "POST") {
      await revokeCurrent();
      const key = newAgentKey();
      const hash = hashKey(key);
      const hint = key.slice(-4);
      await keysCol.doc(hash).set({ uid, createdAt: db.serverTimestamp() });
      await infoRef.set({ hash, hint, createdAt: db.serverTimestamp() });
      send(res, 200, {
        key,
        hint,
        apiBase: `${baseUrl(req)}/api/agent`,
        openapi: `${baseUrl(req)}/api/agent/openapi`
      });
      return;
    }

    if (req.method === "DELETE") {
      await revokeCurrent();
      send(res, 200, { exists: false });
      return;
    }

    send(res, 405, { error: "使えない方法です" });
  }

  // ---- エージェント用 ----
  async function handleSummary(req, res, db, uid) {
    if (req.method !== "GET") {
      send(res, 405, { error: "GET で呼んでください" });
      return;
    }

    const today = todayInTokyo(now());
    const from = typeof req.query?.from === "string" && req.query.from ? req.query.from : today;
    const to = typeof req.query?.to === "string" && req.query.to ? req.query.to : addDays(from, 14);
    if (!isDateString(from) || !isDateString(to) || to < from) {
      send(res, 400, { error: "from と to は YYYY-MM-DD で、from ≦ to にしてください" });
      return;
    }
    if (daysBetween(from, to) > MAX_SUMMARY_DAYS) {
      send(res, 400, { error: `期間は${MAX_SUMMARY_DAYS}日以内にしてください` });
      return;
    }

    const [eventsSnap, todosSnap, lessonsSnap, academicSnap] = await Promise.all(
      [EVENTS_KEY, TODOS_KEY, LESSONS_KEY, ACADEMIC_KEY].map(key => userDataRef(db, uid, key).get())
    );
    const read = snap => parseList(snap.exists ? snap.data()?.json : null);

    send(res, 200, {
      ...buildSummary(
        { events: read(eventsSnap), todos: read(todosSnap), lessons: read(lessonsSnap) },
        from,
        to,
        today
      ),
      academic: academicSummary(parseAcademic(academicSnap.exists ? academicSnap.data()?.json : null), from, to)
    });
  }

  async function handleItems(req, res, db, uid, kind) {
    if (req.method !== "POST") {
      send(res, 405, { error: "POST で呼んでください" });
      return;
    }

    const body = readBody(req);
    const items = Array.isArray(body) ? body : body?.items;
    if (!Array.isArray(items) || items.length === 0) {
      send(res, 400, { error: "items（配列）に1件以上入れてください" });
      return;
    }
    if (items.length > MAX_ITEMS_PER_REQUEST) {
      send(res, 400, { error: `1回に送れるのは${MAX_ITEMS_PER_REQUEST}件までです` });
      return;
    }

    const ref = userDataRef(db, uid, kind === "academic" ? ACADEMIC_KEY : storageKeyOf(kind));
    const defaultSource = typeof body?.source === "string" ? body.source : "";

    // ほかの端末の保存と混ざらないよう、読み→書きを1つの取引で
    const results = await db.firestore.runTransaction(async tx => {
      const snap = await tx.get(ref);
      const json = snap.exists ? snap.data()?.json : null;
      let outcome;
      let saved;
      if (kind === "academic") {
        outcome = applyAcademicItems(parseAcademic(json), items, defaultSource);
        saved = outcome.academic;
      } else {
        outcome = applyAgentItems(kind, parseList(json), items, defaultSource);
        saved = outcome.list;
      }
      if (outcome.changed) {
        tx.set(ref, { json: JSON.stringify(saved), updatedAt: db.serverTimestamp() });
      }
      return outcome.results;
    });

    const count = status => results.filter(result => result.status === status).length;
    send(res, 200, {
      added: count("added"),
      updated: count("updated"),
      deleted: count("deleted"),
      unchanged: count("unchanged"),
      errors: count("error"),
      results
    });
  }

  return async function handler(req, res) {
    const action = String(req.query?.action || "");

    try {
      if (action === "openapi") {
        res.setHeader("Access-Control-Allow-Origin", "*");
        send(res, 200, openApiSpec(baseUrl(req)));
        return;
      }

      if (!["key", "summary", "events", "todos", "academic"].includes(action)) {
        send(res, 404, { error: "ありません" });
        return;
      }

      const db = await getDb();
      if (!db) {
        if (action === "key") setBrowserCors(req, res);
        send(res, 503, { error: "サーバーの設定（FIREBASE_SERVICE_ACCOUNT）がまだです" });
        return;
      }

      if (action === "key") {
        await handleKey(req, res, db);
        return;
      }

      const uid = await userFromAgentKey(db, req);
      if (!uid) {
        send(res, 401, { error: "連携キーが正しくないか、無効になっています" });
        return;
      }

      if (action === "summary") {
        await handleSummary(req, res, db, uid);
      } else if (isKind(action) || action === "academic") {
        await handleItems(req, res, db, uid, action);
      }
    } catch (error) {
      console.error("agent API error", error);
      send(res, 500, { error: "サーバーでエラーが起きました" });
    }
  };
}

export default createHandler();
