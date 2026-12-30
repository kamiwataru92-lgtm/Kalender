// Kalender AIエージェント連携（画面側）
//
// Muse などのAIエージェントに渡す「連携キー」を、api/agent/[action].js で発行・無効化する。
// エージェントが追加した予定・やることは、クラウド同期でそのまま画面に届く（表示は index.html 側）。
// サーバーは AI献立提案と同じ Vercel（ai-config.js の URL）を使う。

const K = window.Kalender;
const box = document.getElementById("agentBox");
const statusText = document.getElementById("agentStatus");
const buttons = document.getElementById("agentButtons");
const newKeyBox = document.getElementById("agentNewKey");
const keyInput = document.getElementById("agentKeyValue");
const promptInput = document.getElementById("agentPrompt");

let keyEndpoint = null;
let openapiUrl = null;
let busy = false;

function setStatus(text) {
  statusText.textContent = text;
}

function button(label, className, onClick) {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = label;
  if (className) el.className = className;
  el.addEventListener("click", onClick);
  return el;
}

function formatTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function musePrompt(openapiUrl) {
  return [
    "Kalender（私の予定・やること管理アプリ）のカスタムコネクタを作ってください。",
    `APIの説明（OpenAPI）：${openapiUrl}`,
    "認証は Bearer トークンです。連携キーは安全な入力欄で渡します。",
    "",
    "コネクタができたら、毎朝7時ごろに次のことをしてください。",
    "1. Kalender の summary で、今入っている予定・やること・時間割を確認する",
    "2. Gmail と大学のポータルで、新しい連絡を確認する",
    "3. 試験・補講・説明会など日時が決まっているものは events に追加する",
    "4. レポート・課題・申し込み・支払いなど締切があるものは、締切の日付で todos に追加する（text の先頭に【締切 23:59】のように時刻を書く）",
    "5. 休講・中止・締切の変更があれば、同じ externalId で更新・削除する",
    "6. externalId（メールIDなど）を必ず付けて、二重に登録しない",
    "7. 何を追加・変更したかを短く報告する。迷うものは追加せずに私に聞く"
  ].join("\n");
}

async function callKey(method) {
  const token = await K.getIdToken();
  if (!token) throw Object.assign(new Error("login"), { code: "login" });
  const response = await fetch(keyEndpoint, {
    method,
    headers: { Authorization: `Bearer ${token}` }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || "error"), { status: response.status });
  return data;
}

function showError(error) {
  console.error(error);
  if (error.code === "login") {
    setStatus("Googleでログインすると使えます。");
  } else if (error.status === 503) {
    setStatus("サーバーの準備がまだです（AGENT_SETUP.md の手順で設定してください）。");
  } else if (error.status) {
    setStatus(`うまくいきませんでした：${error.message}`);
  } else {
    setStatus("通信できませんでした。ネットにつながっているか確認してください。");
  }
}

function renderState(info) {
  buttons.replaceChildren();

  if (!info.exists) {
    setStatus("まだ連携していません。");
    buttons.append(button("連携キーを発行", "primary", issueKey));
    return;
  }

  const used = info.lastUsedAt ? `最後に使われたのは ${formatTime(info.lastUsedAt)}` : "まだ使われていません";
  setStatus(`✅ 連携中（キーの最後の4文字：${info.hint}）。${used}。`);
  buttons.append(
    button("キーを作り直す", "", () => {
      if (confirm("新しいキーを発行します。今のキーは使えなくなるので、Museにも新しいキーを入れ直してください。")) issueKey();
    }),
    button("連携をやめる", "danger", revokeKey)
  );
}

async function load() {
  if (!keyEndpoint || busy) return;
  newKeyBox.classList.add("hidden");
  buttons.replaceChildren();

  if (!K.isLoggedIn) return; // ログインの仕組みの準備待ち（kalender-auth で呼び直す）
  if (!K.isLoggedIn()) {
    setStatus("Googleでログインすると使えます。");
    return;
  }

  busy = true;
  setStatus("確認中…");
  try {
    renderState(await callKey("GET"));
  } catch (error) {
    showError(error);
  } finally {
    busy = false;
  }
}

async function issueKey() {
  if (busy) return;
  busy = true;
  setStatus("発行中…");
  try {
    const data = await callKey("POST");
    renderState({ exists: true, hint: data.hint, lastUsedAt: null });
    keyInput.value = data.key;
    promptInput.value = musePrompt(openapiUrl);
    newKeyBox.classList.remove("hidden");
  } catch (error) {
    showError(error);
  } finally {
    busy = false;
  }
}

async function revokeKey() {
  if (busy) return;
  if (!confirm("連携をやめますか？\nMuseはKalenderに書き込めなくなります（追加済みの予定・やることは残ります）。")) return;
  busy = true;
  setStatus("無効にしています…");
  try {
    renderState(await callKey("DELETE"));
    newKeyBox.classList.add("hidden");
    keyInput.value = "";
  } catch (error) {
    showError(error);
  } finally {
    busy = false;
  }
}

async function copy(input, buttonEl) {
  try {
    await navigator.clipboard.writeText(input.value);
  } catch (error) {
    input.select();
    document.execCommand("copy");
  }
  const label = buttonEl.textContent;
  buttonEl.textContent = "コピーしました";
  setTimeout(() => {
    buttonEl.textContent = label;
  }, 1500);
}

async function start() {
  if (!K || !box) return;

  let aiEndpoint = null;
  try {
    ({ aiEndpoint } = await import("./ai-config.js"));
  } catch (error) {
    return;
  }
  if (!aiEndpoint) return; // サーバー未設定なら欄ごと出さない

  keyEndpoint = new URL("agent/key", aiEndpoint).toString();
  openapiUrl = new URL("agent/openapi", aiEndpoint).toString();
  box.classList.remove("hidden");

  document.getElementById("agentCopyKey").addEventListener("click", event => copy(keyInput, event.currentTarget));
  document.getElementById("agentCopyPrompt").addEventListener("click", event => copy(promptInput, event.currentTarget));

  window.addEventListener("kalender-auth", () => {
    keyInput.value = "";
    load();
  });

  if (K.isLoggedIn) {
    load();
  } else {
    setStatus("Googleでログインすると使えます。");
  }
}

start();
