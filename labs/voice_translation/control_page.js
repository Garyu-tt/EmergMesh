"use strict";
const $ = id => document.getElementById(id);
let csrf = null, snapshot = null, busy = false;
let stateGeneration = 0, pollController = null, activeCommands = 0;
const cards = new Map();
const names = {incoming: "Входящий звук", outgoing: "Исходящий звук"};
const modes = {Original: "Оригинал", Translated: "Перевод", Muted: "Звук выключен"};
const languages = {ru: "Русский", uk: "Українська", en: "English", auto: "Авто"};
const voiceLabels = {
  baseline: "Используется контрольный голос.", awaiting_consent: "Выберите участника с разрешением на перенос голоса.",
  ready: "Голосовой образец готов. Сходство голоса ещё требует оценки.", revoked: "Разрешение отозвано локально.",
  expired: "Срок разрешения истёк.", recycle_required: "Голосовой обработчик требует перезапуска.",
  backend_unavailable: "Перенос голоса на выбранный язык сейчас недоступен.", denied: "Сервер отклонил разрешение.",
  unknown: "Состояние голоса пока неизвестно."
};
function showMessage(value) { $("message").textContent = value; }
function auth(yes) { $("login-panel").hidden = yes; $("control-panel").hidden = !yes; }
async function request(path, data, externalSignal) {
  const options = {credentials: "same-origin", cache: "no-store"};
  const controller = new AbortController(); options.signal = controller.signal;
  const abort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) abort();
    else externalSignal.addEventListener("abort", abort, {once: true});
  }
  const timer = setTimeout(abort, data === undefined ? 1500 : 3500);
  if (data !== undefined) {
    options.method = "POST";
    options.headers = {"Content-Type": "application/json", "X-EmergMesh-CSRF": csrf || ""};
    options.body = JSON.stringify(data);
  }
  try {
    const response = await fetch("/r02/api/" + path, options);
    if (!response.ok) {
      if (response.status === 401) { csrf = null; snapshot = null; auth(false); }
      const error = new Error("request_failed"); error.status = response.status; throw error;
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", abort);
  }
}
function button(text, action, className = "") {
  const item = document.createElement("button"); item.textContent = text; item.className = className;
  item.addEventListener("click", action); return item;
}
function command(direction, operation, fields) {
  const state = snapshot && snapshot.state;
  if (!state || !state.routes[direction]) throw new Error("no_endpoint");
  return {version: 1, controller_id: state.controller_id, command_id: crypto.randomUUID().replaceAll("-", ""),
    view_id: state.view_id, expected_epoch: state.routes[direction].epoch, direction, operation, ...fields};
}
async function apply(direction, operation, fields, quiet = false) {
  let confirmed = false, counted = false;
  try {
    const intent = command(direction, operation, fields);
    activeCommands++; counted = true; invalidatePoll();
    const result = await request("command", intent);
    if (!result.ok) throw new Error("native_rejected");
    confirmed = true;
    if (!quiet) showMessage(operation === "revoke_voice" ? "Отзыв принят локально. Ожидаю подтверждения сервера." : "Режим принят аудиоклиентом.");
  } catch (error) {
    if (!quiet) showMessage(error.status === 504 || error.status === 503
      ? "Подтверждение не получено: команда могла выполниться. Обновляю состояние."
      : "Команда не подтверждена. Проверьте текущее состояние и повторите действие при необходимости.");
  } finally {
    if (counted) activeCommands--;
    invalidatePoll();
    if (!activeCommands) await refresh(true);
  }
  return confirmed;
}
function createCard(direction) {
  const element = document.createElement("article"); element.className = "route";
  const title = document.createElement("h2"); title.textContent = names[direction];
  const mode = document.createElement("p"); mode.className = "mode";
  const lang = document.createElement("p"); lang.className = "languages";
  const buttons = document.createElement("div"); buttons.className = "buttons";
  const original = button("Оригинал", () => apply(direction, "set_mode", {mode: "Original"}));
  const translated = button("Перевод", () => apply(direction, "set_mode", {mode: "Translated"}));
  const muted = button("Отключить звук", () => apply(direction, "set_mode", {mode: "Muted"}), "stop");
  buttons.append(original, translated, muted);
  const select = document.createElement("select"); select.setAttribute("aria-label", "Участник с разрешением — " + names[direction]);
  const confirmLabel = document.createElement("label"); confirmLabel.className = "confirm";
  const confirm = document.createElement("input"); confirm.type = "checkbox";
  const confirmText = document.createElement("span"); confirmText.textContent = "Участник разрешил перенос голоса; в этом канале говорит только он.";
  confirmLabel.append(confirm, confirmText);
  const actions = document.createElement("div"); actions.className = "buttons";
  const enroll = button("Начать перенос голоса", () => apply(direction, "grant_voice", {speaker_id: select.value, single_speaker_confirmed: confirm.checked}));
  const revoke = button("Отозвать разрешение", () => { confirm.checked = false; apply(direction, "revoke_voice", {speaker_id: select.value}); }, "secondary");
  actions.append(enroll, revoke);
  const voice = document.createElement("p"); voice.className = "voice";
  element.append(title, lang, mode, buttons, select, confirmLabel, actions, voice);
  const card = {element, mode, lang, original, translated, muted, select, confirm, enroll, revoke, voice, participantKey: "", instance: null};
  confirm.addEventListener("change", render); select.addEventListener("change", () => { confirm.checked = false; render(); });
  $("routes").append(element); cards.set(direction, card); return card;
}
function render() {
  if (snapshot && snapshot.fresh && (snapshot._ageAtReceive === undefined ||
      snapshot._ageAtReceive + performance.now() - snapshot._receivedAt > 2000)) snapshot.fresh = false;
  const state = snapshot && snapshot.state, connected = !!(snapshot && snapshot.agent_connected);
  $("connection").textContent = connected ? (snapshot.fresh ? "Аудиоклиент подключён" : "Состояние устарело") : "Нет связи с аудиоклиентом";
  $("status").textContent = connected ? "Управляйте каждым направлением отдельно." : "Запустите локальный аудиоклиент на компьютере.";
  $("mute-all").disabled = !connected;
  for (const [direction, card] of cards) card.element.hidden = !state || !state.routes[direction];
  if (!state) return;
  for (const [direction, row] of Object.entries(state.routes)) {
    const card = cards.get(direction) || createCard(direction); card.element.hidden = false;
    if (card.instance !== state.controller_id) { card.confirm.checked = false; card.instance = state.controller_id; }
    card.mode.textContent = modes[row.mode]; card.lang.textContent = languages[row.source_language] + " → " + languages[row.target_language];
    const key = JSON.stringify(row.permitted_speakers);
    if (key !== card.participantKey) {
      const prior = card.select.value; card.select.replaceChildren(); card.confirm.checked = false;
      for (const id of row.permitted_speakers) { const option = document.createElement("option"); option.value = id; option.textContent = id; card.select.append(option); }
      if (row.permitted_speakers.includes(prior)) card.select.value = prior;
      card.participantKey = key;
    }
    const fresh = connected && snapshot.fresh && !row.closed;
    card.original.disabled = !fresh; card.translated.disabled = !fresh || (row.identity_required && row.voice_state !== "ready");
    card.muted.disabled = !connected; card.enroll.disabled = !fresh || !row.can_enroll || !card.confirm.checked || !card.select.value;
    card.revoke.disabled = !connected || !card.select.value;
    card.voice.textContent = row.voice_state === "enrolling"
      ? "Собираю образец: " + Number(row.enrollment_buffered_seconds || 0).toFixed(1) + " с. Перевод пока молчит."
      : (voiceLabels[row.voice_state] || voiceLabels.unknown);
    if (row.withdrawal_status === "pending_server_ack") card.voice.textContent += " Ожидаю подтверждения отзыва сервером.";
    if (row.withdrawal_status === "server_confirmed_or_reported") card.voice.textContent += " Сервер сообщил об отзыве.";
  }
}
function invalidatePoll() {
  stateGeneration++;
  if (pollController) pollController.abort();
  pollController = null; busy = false;
  if (snapshot) snapshot.fresh = false;
  render();
}
async function refresh(force = false) {
  if (!csrf || activeCommands || (busy && !force)) return;
  if (force) invalidatePoll();
  const generation = stateGeneration, controller = new AbortController();
  const started = performance.now();
  pollController = controller; busy = true;
  try {
    const value = await request("state", undefined, controller.signal);
    if (generation !== stateGeneration || !csrf || activeCommands) return;
    value._receivedAt = performance.now();
    value._ageAtReceive = (value.state_age_ms || 0) + value._receivedAt - started;
    value.fresh = value.fresh && value._ageAtReceive <= 2000;
    snapshot = value; render();
  } catch {
    if (generation === stateGeneration && !activeCommands) { snapshot = null; render(); }
  } finally {
    if (pollController === controller) { busy = false; pollController = null; }
  }
}
$("login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const field = $("access-code"), code = field.value; field.value = "";
  try { const result = await request("login", {access_code: code}); csrf = result.csrf; auth(true); showMessage(""); await refresh(); }
  catch { showMessage("Вход не выполнен. Проверьте код доступа или повторите позже."); }
});
$("mute-all").addEventListener("click", async () => {
  const directions = Object.keys((snapshot && snapshot.state && snapshot.state.routes) || {});
  const results = await Promise.allSettled(directions.map(direction => apply(direction, "set_mode", {mode: "Muted"}, true)));
  const confirmed = directions.length > 0 && results.every(result => result.status === "fulfilled" && result.value === true);
  showMessage(confirmed ? "Отключение всех выбранных каналов принято аудиоклиентом."
    : "Отключение всех каналов не подтверждено. Проверьте состояние или используйте локальную кнопку «Тишина / Esc».");
  await refresh();
});
$("logout").addEventListener("click", async () => {
  try { await request("logout", {}); csrf = null; snapshot = null; auth(false); render(); showMessage("Вы вышли из управления. Режимы звука на компьютере не изменены."); }
  catch { showMessage("Выход не подтверждён. Повторите действие."); }
});
(async () => {
  try { const result = await request("session"); csrf = result.csrf; auth(true); await refresh(); }
  catch { auth(false); $("connection").textContent = "Требуется вход"; }
  setInterval(() => { if (csrf) { render(); refresh(); } }, 700);
})();
