// Kalender AIエージェント連携の中身（api/agent/[action].js から使う）
//
// Muse などのAIエージェントが、Gmail や大学のポータルで見つけた予定・課題を
// Kalender に書き込めるようにする。ルートにならないよう、ファイル名は _ で始めている。
//
// データは画面と同じ場所（users/{uid}/data/{保存キー} の json 文字列）を読み書きするので、
// ログイン中の画面にはリアルタイムで反映される。

import { createHash, randomBytes } from "node:crypto";

export const EVENTS_KEY = "kalender-events-v1";
export const TODOS_KEY = "kalender-todos-v1";
export const LESSONS_KEY = "kalender-lessons-v1";

export const MAX_ITEMS_PER_REQUEST = 50;
export const MAX_LIST_LENGTH = 3000;
export const MAX_SUMMARY_DAYS = 120;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---- 連携キー ----
export function newAgentKey() {
  return "kal_" + randomBytes(32).toString("base64url");
}

export function hashKey(key) {
  return createHash("sha256").update(String(key)).digest("hex");
}

export function looksLikeAgentKey(key) {
  return typeof key === "string" && /^kal_[A-Za-z0-9_-]{43}$/.test(key);
}

// ---- 日付 ----
export function isDateString(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

// 日本時間の今日
export function todayInTokyo(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export function addDays(date, days) {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

// ---- 入力のチェック ----
function cleanText(value, max) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  // 改行はメモのみ許し、制御文字は取り除く
  return value.replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "").trim().slice(0, max);
}

function cleanExternalId(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > 200) return null;
  return value.trim();
}

function cleanSource(value) {
  const text = cleanText(value, 20);
  return text === null ? "" : text.replace(/\s+/g, " ");
}

function signature(source, fields) {
  const sorted = Object.keys(fields).sort().map(key => [key, fields[key]]);
  return createHash("sha256").update(JSON.stringify([source, sorted])).digest("hex").slice(0, 16);
}

function nextId(list) {
  return list.reduce((max, item) => Math.max(max, Number(item?.id) || 0), 0) + 1;
}

const KINDS = {
  events: {
    storageKey: EVENTS_KEY,
    // 返り値：{ fields } か { error }
    validate(item) {
      if (!isDateString(item.date)) return { error: "date は YYYY-MM-DD で指定してください" };
      const title = cleanText(item.title, 100);
      if (!title) return { error: "title が必要です（100文字まで）" };
      const time = item.time === undefined || item.time === null ? "" : item.time;
      if (time !== "" && (typeof time !== "string" || !TIME_RE.test(time))) {
        return { error: "time は HH:MM（24時間）で指定してください" };
      }
      const memo = cleanText(item.memo, 300);
      if (memo === null) return { error: "memo は文字列で指定してください" };
      return { fields: { title, date: item.date, time, memo } };
    },
    same(existing, fields) {
      return ["title", "date", "time", "memo"].every(key => (existing[key] ?? "") === fields[key]);
    }
  },
  todos: {
    storageKey: TODOS_KEY,
    validate(item) {
      if (!isDateString(item.date)) return { error: "date は YYYY-MM-DD で指定してください" };
      const text = cleanText(item.text, 100);
      if (!text) return { error: "text が必要です（100文字まで）" };
      const fields = { date: item.date, text };
      if (item.done !== undefined) {
        if (typeof item.done !== "boolean") return { error: "done は true か false で指定してください" };
        fields.done = item.done;
      }
      return { fields };
    },
    same(existing, fields) {
      return Object.keys(fields).every(key => existing[key] === fields[key]);
    }
  }
};

export function isKind(kind) {
  return Object.prototype.hasOwnProperty.call(KINDS, kind);
}

export function storageKeyOf(kind) {
  return KINDS[kind].storageKey;
}

// 今のリストに、エージェントからの項目をまとめて反映する（純粋な関数）
//   - externalId が同じエージェントの項目があれば上書き、なければ追加
//   - delete: true なら、その externalId の項目を消す
//   - 自分で入力した項目（source の無いもの）には触らない
export function applyAgentItems(kind, currentList, items, defaultSource = "") {
  const def = KINDS[kind];
  let list = Array.isArray(currentList) ? currentList.slice() : [];
  const results = [];
  let changed = false;

  items.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      results.push({ index, status: "error", error: "項目はオブジェクトで指定してください" });
      return;
    }

    const externalId = cleanExternalId(raw.externalId);
    if (externalId === null) {
      results.push({ index, status: "error", error: "externalId は200文字までの文字列です" });
      return;
    }

    const position = externalId
      ? list.findIndex(item => item && item.source && item.externalId === externalId)
      : -1;

    if (raw.delete === true) {
      if (!externalId) {
        results.push({ index, status: "error", error: "削除には externalId が必要です" });
      } else if (position === -1) {
        results.push({ index, status: "not_found", externalId });
      } else {
        const [removed] = list.splice(position, 1);
        changed = true;
        results.push({ index, status: "deleted", id: removed.id, externalId });
      }
      return;
    }

    const checked = def.validate(raw);
    if (checked.error) {
      results.push({ index, status: "error", error: checked.error });
      return;
    }

    const source = cleanSource(raw.source) || defaultSource || "AI";

    // エージェントが前回送った内容の指紋。同じなら、ユーザーが画面で直した内容を上書きしない
    const agentSig = signature(source, checked.fields);

    if (position !== -1) {
      const existing = list[position];
      const sameAsLastTime = existing.agentSig
        ? existing.agentSig === agentSig
        : def.same(existing, checked.fields) && existing.source === source;
      if (sameAsLastTime) {
        results.push({ index, status: "unchanged", id: existing.id, externalId });
        return;
      }
      list[position] = { ...existing, ...checked.fields, source, agentSig };
      changed = true;
      results.push({ index, status: "updated", id: existing.id, externalId });
      return;
    }

    if (list.length >= MAX_LIST_LENGTH) {
      results.push({ index, status: "error", error: "保存できる数の上限に達しています" });
      return;
    }

    const added = { id: nextId(list), ...checked.fields, source, agentSig };
    if (kind === "todos" && added.done === undefined) added.done = false;
    if (externalId) added.externalId = externalId;
    list.push(added);
    changed = true;
    results.push({ index, status: "added", id: added.id, ...(externalId ? { externalId } : {}) });
  });

  return { list, results, changed };
}

// 画面に保存されている JSON 文字列を配列に
export function parseList(json) {
  if (typeof json !== "string") return [];
  try {
    const value = JSON.parse(json);
    return Array.isArray(value) ? value : [];
  } catch (error) {
    return [];
  }
}

// 期間内のまとめ（エージェントが「今どうなっているか」を知るため）
export function buildSummary({ events, todos, lessons }, from, to, today) {
  const inRange = item => item && isDateString(item.date) && item.date >= from && item.date <= to;
  const publicFields = (item, keys) => {
    const out = { id: item.id };
    keys.forEach(key => {
      if (item[key] !== undefined && item[key] !== "") out[key] = item[key];
    });
    return out;
  };

  return {
    today,
    timezone: "Asia/Tokyo",
    from,
    to,
    events: events
      .filter(inRange)
      .sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")))
      .map(item => publicFields(item, ["date", "time", "title", "memo", "source", "externalId"])),
    todos: todos
      // 期間内のもの＋期間より前で終わっていないもの
      .filter(item => inRange(item) || (item && !item.done && isDateString(item.date) && item.date < from))
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(item => publicFields(item, ["date", "text", "done", "source", "externalId"])),
    lessons: lessons
      .filter(item => item && item.name)
      .map(item => publicFields(item, ["name", "day", "period"]))
  };
}

// ---- 学年暦（授業期間・休み・振替） ----
export const ACADEMIC_KEY = "kalender-academic-v1";

const WEEKDAYS = ["月曜日", "火曜日", "水曜日", "木曜日", "金曜日", "土曜日", "日曜日"];
const DAY_TYPES = ["休み", "授業日", "振替"];

export function parseAcademic(json) {
  let value = null;
  if (typeof json === "string") {
    try {
      value = JSON.parse(json);
    } catch (error) {
      value = null;
    }
  }
  const academic = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    holidaysOff: academic.holidaysOff !== false,
    terms: Array.isArray(academic.terms) ? academic.terms : [],
    offRanges: Array.isArray(academic.offRanges) ? academic.offRanges : [],
    overrides: Array.isArray(academic.overrides) ? academic.overrides : []
  };
}

function validateRange(item, label) {
  const name = cleanText(item.name, 40);
  if (!name) return { error: `name が必要です（${label}の名前、40文字まで）` };
  if (!isDateString(item.start)) return { error: "start は YYYY-MM-DD で指定してください" };
  const end = item.end === undefined || item.end === null ? "" : item.end;
  if (end !== "" && !isDateString(end)) return { error: "end は YYYY-MM-DD で指定してください" };
  if (end && end < item.start) return { error: "end は start 以降にしてください" };
  if (end && daysBetween(item.start, end) > 400) return { error: "期間は400日以内にしてください" };
  return { fields: { name, start: item.start, end } };
}

const ACADEMIC_KINDS = {
  term: { list: "terms", validate: item => validateRange(item, "学期") },
  off: {
    list: "offRanges",
    validate: item => {
      const checked = validateRange(item, "休み");
      if (checked.fields && !checked.fields.end) checked.fields.end = checked.fields.start;
      return checked;
    }
  },
  day: {
    list: "overrides",
    validate: item => {
      if (!isDateString(item.date)) return { error: "date は YYYY-MM-DD で指定してください" };
      if (!DAY_TYPES.includes(item.dayType)) return { error: "dayType は 休み・授業日・振替 のどれかです" };
      const fields = { date: item.date, type: item.dayType, note: cleanText(item.note, 40) || "" };
      if (item.dayType === "振替") {
        if (!WEEKDAYS.includes(item.as)) return { error: "振替は as に曜日（例：月曜日）を指定してください" };
        fields.as = item.as;
      }
      return { fields };
    }
  }
};

// 学年暦に、エージェントからの項目をまとめて反映する（純粋な関数）
//   type: term（学期）/ off（休みの期間）/ day（休講日・授業日・振替の1日）
//   day は、同じ日付の設定があれば置き換える（1日1つ）
export function applyAcademicItems(current, items, defaultSource = "") {
  const academic = {
    ...current,
    terms: current.terms.slice(),
    offRanges: current.offRanges.slice(),
    overrides: current.overrides.slice()
  };
  const results = [];
  let changed = false;

  items.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      results.push({ index, status: "error", error: "項目はオブジェクトで指定してください" });
      return;
    }
    const kind = ACADEMIC_KINDS[raw.type];
    if (!kind) {
      results.push({ index, status: "error", error: "type は term・off・day のどれかです" });
      return;
    }
    const externalId = cleanExternalId(raw.externalId);
    if (externalId === null) {
      results.push({ index, status: "error", error: "externalId は200文字までの文字列です" });
      return;
    }

    const list = academic[kind.list];
    let position = externalId ? list.findIndex(item => item && item.source && item.externalId === externalId) : -1;

    if (raw.delete === true) {
      if (!externalId) {
        results.push({ index, status: "error", error: "削除には externalId が必要です" });
      } else if (position === -1) {
        results.push({ index, status: "not_found", externalId });
      } else {
        const [removed] = list.splice(position, 1);
        changed = true;
        results.push({ index, status: "deleted", id: removed.id, externalId });
      }
      return;
    }

    const checked = kind.validate(raw);
    if (checked.error) {
      results.push({ index, status: "error", error: checked.error });
      return;
    }

    const source = cleanSource(raw.source) || defaultSource || "AI";
    const agentSig = signature(source, checked.fields);

    // 1日の設定は日付ごとに1つ。本人が決めた日は上書きしない
    if (raw.type === "day" && position === -1) {
      const sameDate = list.findIndex(item => item && item.date === checked.fields.date);
      if (sameDate !== -1) {
        if (!list[sameDate].source) {
          results.push({ index, status: "skipped", error: "この日は本人が設定済みです", id: list[sameDate].id });
          return;
        }
        position = sameDate;
      }
    }

    if (position !== -1) {
      const existing = list[position];
      if (existing.agentSig === agentSig) {
        results.push({ index, status: "unchanged", id: existing.id, externalId });
        return;
      }
      const updated = { id: existing.id, ...checked.fields, source, agentSig };
      if (externalId || existing.externalId) updated.externalId = externalId || existing.externalId;
      list[position] = updated;
      changed = true;
      results.push({ index, status: "updated", id: existing.id, externalId });
      return;
    }

    if (list.length >= 500) {
      results.push({ index, status: "error", error: "保存できる数の上限に達しています" });
      return;
    }

    const added = { id: nextId(list), ...checked.fields, source, agentSig };
    if (externalId) added.externalId = externalId;
    list.push(added);
    changed = true;
    results.push({ index, status: "added", id: added.id, ...(externalId ? { externalId } : {}) });
  });

  return { academic, results, changed };
}

export function academicSummary(academic, from, to) {
  const strip = item => {
    const { agentSig, ...rest } = item;
    return rest;
  };
  return {
    holidaysOff: academic.holidaysOff,
    terms: academic.terms.map(strip),
    offRanges: academic.offRanges.filter(r => r.start <= to && (r.end || r.start) >= from).map(strip),
    overrides: academic.overrides.filter(o => o.date >= from && o.date <= to).map(strip)
  };
}
