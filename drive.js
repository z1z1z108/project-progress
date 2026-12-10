// ---- Google Drive：管理員上傳進度、同事登入 Google 後載入 ----
// 權限只用 drive.file：只能存取這個程式建立的檔案，或使用者在選檔視窗親自選的檔案。
// 誰看得到由 Google Drive 的分享名單決定；登入憑證只放在記憶體，關掉網頁就消失。
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE_KEY = "project_mgmt_drive";        // 記住雲端檔案 { fileId, modifiedTime }
const DRIVE_FILE_NAME = "專案進度.json";
const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_FIELDS = "id,name,modifiedTime,trashed";

let driveToken = null;      // { value, expires }
let driveBusy = "";         // 進行中的說明文字；空字串 = 沒有在忙
let driveLibs = null;

function driveConfigured() { return !!(DRIVE_CONFIG.clientId && DRIVE_CONFIG.apiKey); }
function driveOnWeb() { return /^https?:$/.test(location.protocol); }   // 直接點兩下開的 HTML 不能登入 Google
function driveReady() { return driveConfigured() && driveOnWeb(); }
function driveState() {
  try { return JSON.parse(localStorage.getItem(DRIVE_KEY)) || {}; } catch (e) { return {}; }
}
function setDriveState(s) {
  try { localStorage.setItem(DRIVE_KEY, JSON.stringify(s)); } catch (e) { /* 存不了就下次再選一次檔案 */ }
}
// 從 JSON 檔載入或匯入後，這台的資料可能比雲端舊：下次上傳前要確認
function driveMarkStale() { const st = driveState(); if (st.fileId) setDriveState({ ...st, stale: true }); }
// 同事專用連結帶的檔案代號：...?drive=檔案代號
function driveLinkId() {
  const id = new URLSearchParams(location.search).get("drive") || "";
  return /^[\w-]{10,}$/.test(id) ? id : "";
}
function driveShareLink(id) { return `${location.origin}${location.pathname}?drive=${encodeURIComponent(id)}`; }

function driveError(message) { const e = new Error(message); e.friendly = true; return e; }
const DRIVE_CANCELLED = new Error("cancelled");

function driveScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(driveError("連不到 Google，請檢查網路，或確認公司網路沒有擋 Google。")); };
    document.head.appendChild(s);
  });
}
function driveLoadLibs() {
  if (window.google?.accounts?.oauth2 && window.google?.picker) return Promise.resolve();
  if (!driveLibs) {
    driveLibs = Promise.all([
      driveScript("https://accounts.google.com/gsi/client"),
      driveScript("https://apis.google.com/js/api.js").then(() => new Promise((resolve, reject) =>
        gapi.load("picker", { callback: resolve, onerror: () => reject(driveError("Google 選檔視窗載入失敗，請重新整理再試。")) }))),
    ]);
    driveLibs.catch(() => { driveLibs = null; });   // 失敗了下次按按鈕再重試
  }
  return driveLibs;
}

async function driveSignIn() {
  if (driveToken && driveToken.expires > Date.now()) return driveToken.value;
  await driveLoadLibs();
  return new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({
      client_id: DRIVE_CONFIG.clientId,
      scope: DRIVE_SCOPE,
      callback: r => {
        if (r.error === "access_denied") return reject(driveError("沒有取得 Google 授權，所以沒有進行任何動作。"));
        if (r.error) return reject(driveError(`Google 登入失敗（${r.error}）`));
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE)) return reject(driveError("登入時請勾選 Google Drive 的存取權限，才能讀寫進度檔。"));
        driveToken = { value: r.access_token, expires: Date.now() + (Number(r.expires_in) - 60) * 1000 };
        resolve(driveToken.value);
      },
      error_callback: e => reject(e.type === "popup_closed" ? DRIVE_CANCELLED
        : driveError(e.type === "popup_failed_to_open" ? "瀏覽器擋住了 Google 登入視窗，請允許這個網站的彈出視窗後再試。" : "Google 登入失敗，請再試一次。")),
    }).requestAccessToken();
  });
}

async function driveFetch(url, options = {}) {
  const token = await driveSignIn();
  let res;
  try {
    res = await fetch(url, { ...options, cache: "no-store", headers: { ...options.headers, Authorization: `Bearer ${token}` } });
  } catch (e) { throw driveError("連不到 Google Drive，請檢查網路後再試。"); }
  if (res.ok) return res;
  let reason = "";
  try { reason = (await res.json()).error?.errors?.[0]?.reason || ""; } catch (e) { /* 沒有詳細原因 */ }
  if (res.status === 401) driveToken = null;
  const err = driveError(
    res.status === 401 ? "Google 登入已過期，請再按一次。"
    : reason === "storageQuotaExceeded" ? "Google Drive 空間已滿，無法上傳。"
    : reason === "accessNotConfigured" ? "Google Cloud 還沒有啟用 Google Drive API。"
    : `Google Drive 發生錯誤（${res.status}${reason ? " " + reason : ""}）`);
  // 沒權限或找不到檔案（不含「API 沒啟用」「用量超過」這類 403）
  err.noAccess = res.status === 404 || (res.status === 403 && ["appNotAuthorizedToFile", "insufficientFilePermissions", "forbidden"].includes(reason));
  throw err;
}
async function driveMeta(id) {
  return (await driveFetch(`${DRIVE_API}/${encodeURIComponent(id)}?fields=${DRIVE_FIELDS}&supportsAllDrives=true`)).json();
}
function driveAsk(message, okLabel, danger = false) {
  return new Promise((resolve, reject) => appConfirm(message, resolve, { okLabel, danger, onCancel: () => reject(DRIVE_CANCELLED) }));
}
async function driveRun(label, job) {
  if (driveBusy) return;
  driveBusy = label;
  render();
  let message = "";
  try { message = await job(); }
  catch (e) {
    if (e !== DRIVE_CANCELLED) {
      if (!e.friendly) console.error(e);
      message = e.friendly ? e.message : "發生未預期的錯誤，請再試一次。";
    }
  }
  driveBusy = "";
  render();
  if (message) alert(message);
}

// ---- 管理員：上傳 ----
// 只上傳專案資料，不包含登入帳號與管理員密碼
function drivePayload(when) { return JSON.stringify({ exportedAt: when, projects: db.projects }, null, 2); }

async function driveUpload() {
  if (!db.projects.length) return "目前沒有專案資料，所以沒有上傳（避免把雲端的進度清空）。";
  const st = driveState();
  let target = null;
  if (st.fileId) {
    try { target = await driveMeta(st.fileId); } catch (e) { if (!e.noAccess) throw e; }
    if (!target || target.trashed) {
      await driveAsk("找不到原本的雲端進度檔：可能已刪除，或這次登入了不同的 Google 帳號。\n\n如果登入錯帳號，請按取消、重新整理網頁後再試。\n建立新檔案的話，要重新分享給同事。", "建立新檔案");
      target = null;
    } else if (target.modifiedTime !== st.modifiedTime) {
      await driveAsk("雲端的進度檔在別的地方更新過（例如另一台電腦）。\n繼續上傳會用這台電腦的資料取代它。", "取代雲端檔案", true);
    } else if (st.stale) {
      await driveAsk(`這台電腦最近從 JSON 檔載入過資料，可能比雲端的版本（${driveTime(target.modifiedTime)}）舊。\n確定要用這台電腦的資料取代雲端檔案嗎？`, "取代雲端檔案", true);
    }
  } else {
    // 換電腦或清過瀏覽器：先找以前上傳的檔案，避免重複建立、同事的連結失效
    const q = encodeURIComponent("appProperties has { key='pmProgress' and value='1' } and trashed=false and 'me' in owners");
    const found = (await (await driveFetch(`${DRIVE_API}?q=${q}&orderBy=modifiedTime desc&pageSize=1&fields=files(${DRIVE_FIELDS})`)).json()).files[0];
    const names = db.projects.map(p => `・${p.name}`).join("\n");
    if (found) {
      await driveAsk(`你的 Google Drive 已經有進度檔（${driveTime(found.modifiedTime)} 更新）。\n要用這台電腦的資料取代它嗎？\n\n${names}`, "取代雲端檔案", true);
      target = found;
    } else await driveAsk(`第一次上傳，會在你的 Google Drive 建立「${DRIVE_FILE_NAME}」：\n\n${names}\n\n建立後只有你看得到，要再設定分享給哪些同事。`, "上傳");
  }
  if (!canEdit()) throw DRIVE_CANCELLED;

  const when = new Date().toISOString();
  const body = drivePayload(when);
  let saved;
  if (target) {
    saved = await (await driveFetch(`${DRIVE_UPLOAD}/${encodeURIComponent(target.id)}?uploadType=media&fields=${DRIVE_FIELDS}&supportsAllDrives=true`,
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body })).json();
  } else {
    const b = "pm" + Math.random().toString(36).slice(2) + Date.now();
    const meta = JSON.stringify({ name: DRIVE_FILE_NAME, mimeType: "application/json", appProperties: { pmProgress: "1" } });
    saved = await (await driveFetch(`${DRIVE_UPLOAD}?uploadType=multipart&fields=${DRIVE_FIELDS}`, {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${b}` },
      body: `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`,
    })).json();
  }
  setDriveState({ fileId: saved.id, modifiedTime: saved.modifiedTime });
  return target ? "已更新雲端進度。同事按「☁ 從 Google Drive 更新」就會看到。" : "已上傳。接著請按「設定分享對象」加入同事的 Google 帳號，再把同事專用連結傳給他們。";
}

// ---- 同事：載入 ----
function drivePick(fileId) {
  return new Promise((resolve, reject) => {
    const view = new google.picker.DocsView(google.picker.ViewId.DOCS);
    view.setMode(google.picker.DocsViewMode.LIST);
    if (fileId) view.setFileIds(fileId); else view.setMimeTypes("application/json");
    new google.picker.PickerBuilder()
      .setAppId(DRIVE_CONFIG.clientId.split("-")[0])     // 用戶端 ID 開頭的數字就是專案編號
      .setDeveloperKey(DRIVE_CONFIG.apiKey)
      .setOAuthToken(driveToken.value)
      .setLocale("zh-TW")
      .setTitle("第一次使用：請選取進度檔")
      .addView(view)
      .setCallback(d => {
        if (d.action === google.picker.Action.PICKED) resolve(d.docs[0].id);
        else if (d.action === google.picker.Action.CANCEL) reject(DRIVE_CANCELLED);
      })
      .build().setVisible(true);
  });
}
async function driveLoad() {
  await driveSignIn();
  let id = driveLinkId() || driveState().fileId;
  let meta = null;
  if (id) { try { meta = await driveMeta(id); } catch (e) { if (!e.noAccess) throw e; } }
  if (!meta) {
    // 第一次：要在 Google 的視窗選一次檔案，程式才有權限讀取
    id = await drivePick(id);
    try { meta = await driveMeta(id); }
    catch (e) { throw e.noAccess ? driveError("這個 Google 帳號沒有權限看進度檔，請管理員把檔案分享給你登入的帳號。") : e; }
  }
  if (meta.trashed) throw driveError("這個進度檔已經被刪除，請向管理員要新的連結。");
  const text = await (await driveFetch(`${DRIVE_API}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`)).text();
  const data = parseProgress(text);
  if (!data) throw driveError("選到的檔案不是專案管理系統的進度檔。");
  if (viewerWouldOverwrite()) await driveAsk(VIEWER_OVERWRITE_MESSAGE, "取代", true);
  applyProgress(data, `Google Drive：${meta.name}`);
  // 管理員上傳時用 modifiedTime 判斷雲端有沒有被別台更新；載入後這台的資料就等於雲端版本
  setDriveState({ fileId: id, modifiedTime: meta.modifiedTime });
  return `已載入最新進度：${data.projects.length} 個專案`;
}

// ---- 畫面 ----
function driveTime(iso) {
  const d = new Date(iso), z = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${z(d.getHours())}:${z(d.getMinutes())}`;
}
function renderDriveAdmin() {
  const st = driveState();
  const body = !driveOnWeb()
    ? `<p class="text-sm text-slate-600">Google Drive 只能在網頁版使用。請在網頁版用「匯入還原」載入資料後再上傳。</p>`
    : !driveConfigured()
    ? `<p class="text-sm text-amber-700">尚未設定 Google 連線。請依照「Google雲端設定步驟.md」取得用戶端 ID 和 API 金鑰，填入 drive-config.js。</p>`
    : `
      <p class="text-sm text-slate-600">把目前的進度上傳到你的 Google Drive（不包含管理員密碼）。只有你分享的 Google 帳號看得到。</p>
      <button data-action="drive-upload" ${driveBusy ? "disabled" : ""} class="bg-teal-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-teal-500 disabled:opacity-50">${driveBusy ? esc(driveBusy) : "☁ 上傳到 Google Drive"}</button>
      ${st.fileId ? `
      <p class="text-xs text-slate-500">雲端版本：${driveTime(st.modifiedTime)}</p>
      <div class="flex flex-wrap gap-2">
        <a href="https://drive.google.com/file/d/${encodeURIComponent(st.fileId)}/view" target="_blank" rel="noopener" class="border rounded-lg px-4 py-2 text-sm hover:bg-slate-100">👥 設定分享對象</a>
        <button data-action="drive-copy-link" class="border rounded-lg px-4 py-2 text-sm hover:bg-slate-100">🔗 複製同事專用連結</button>
      </div>
      <p class="text-xs text-slate-500">分享時請保持「限制」，加入同事的 Google 帳號，權限選「檢視者」。不要改成「知道連結的任何人」。</p>` : ""}`;
  return `<div class="border-t pt-4 space-y-3"><h3 class="font-semibold text-slate-800 text-sm">☁ Google Drive</h3>${body}</div>`;
}
function driveViewerButton() {
  if (!driveReady()) return "";
  return `<button data-action="drive-load" ${driveBusy ? "disabled" : ""} class="bg-teal-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-teal-500 disabled:opacity-50">${driveBusy ? esc(driveBusy) : "☁ 從 Google Drive 更新"}</button>`;
}
const DRIVE_ACTIONS = {
  "drive-upload": () => driveRun("處理中…", driveUpload),
  "drive-load": () => driveRun("載入中…", driveLoad),
  "drive-copy-link": () => {
    const link = driveShareLink(driveState().fileId);
    const manual = () => appPrompt("請複製這個連結傳給同事：", link);
    if (!navigator.clipboard) { manual(); return; }
    navigator.clipboard.writeText(link).then(() => alert(`已複製，可以貼給同事：\n${link}`), manual);
  },
};
// 先載入 Google 程式，按按鈕時登入視窗才不會被瀏覽器當成廣告擋掉
if (driveReady()) driveLoadLibs().catch(() => { /* 按按鈕時會再試並顯示原因 */ });
