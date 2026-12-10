// ---- Google Drive 連線：登入、選檔、讀寫（網頁版的登入與存檔流程在 cloud.js） ----
// 權限只用 drive.file：只能存取這個程式建立的檔案，或使用者在選檔視窗親自選的檔案。
// 誰看得到由 Google Drive 的分享名單決定；登入憑證只放在記憶體，關掉網頁就消失。
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE_KEY = "project_mgmt_drive";        // 記住雲端檔案 { fileId, modifiedTime }
const DRIVE_FILE_NAME = "專案進度.json";
const DRIVE_API = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_FIELDS = "id,name,modifiedTime,trashed,ownedByMe,capabilities(canEdit),permissions(emailAddress,role)";

let driveToken = null;      // { value, expires }
let driveBusy = "";         // 進行中的說明文字；空字串 = 沒有在忙
let driveLibs = null;
let driveCancelSignIn = null;   // 等待 Google 登入視窗時才有值：呼叫就放棄這次登入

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

// prompt："select_account" 讓使用者選帳號；空字串＝已授權過就不再詢問
async function driveSignIn(prompt = "", hint = "") {
  if (driveToken && driveToken.expires > Date.now()) return driveToken.value;
  await driveLoadLibs();
  // 登入視窗可能被擋在後面，或關掉後沒有回報：顯示提示與取消鍵，不要讓按鈕一直卡住
  let waiting = true;
  const done = () => { waiting = false; driveCancelSignIn = null; render(); };
  const signIn = new Promise((resolve, reject) => {
    driveCancelSignIn = () => reject(DRIVE_CANCELLED);
    render();
    google.accounts.oauth2.initTokenClient({
      client_id: DRIVE_CONFIG.clientId,
      scope: DRIVE_SCOPE,
      prompt,
      ...(hint ? { login_hint: hint } : {}),
      callback: r => {
        if (!waiting) return;   // 已按取消，忽略晚到的回應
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
  return signIn.finally(done);
}

async function driveFetch(url, options = {}) {
  const token = await driveSignIn();
  let res;
  try {
    res = await fetch(url, { ...options, cache: "no-store", signal: AbortSignal.timeout(60000), headers: { ...options.headers, Authorization: `Bearer ${token}` } });
  } catch (e) { throw driveError(e.name === "TimeoutError" ? "Google Drive 超過 1 分鐘沒有回應，請檢查網路後再試。" : "連不到 Google Drive，請檢查網路後再試。"); }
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

// ---- 選檔視窗 ----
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
// ---- 畫面 ----
function driveTime(iso) {
  const d = new Date(iso), z = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${z(d.getHours())}:${z(d.getMinutes())}`;
}
function driveBusyLabel() { return driveCancelSignIn ? "等待 Google 登入…" : driveBusy; }
function driveWaitingHint() {
  if (!driveCancelSignIn) return "";
  return `<div class="flex flex-wrap items-center gap-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800">
    <span>請在跳出的 Google 視窗完成登入。沒看到視窗的話，可能被擋在後面，請看工作列；或按取消後再試一次。</span>
    <button data-action="drive-cancel" class="border border-amber-300 bg-white rounded-lg px-3 py-1 hover:bg-amber-100">取消</button></div>`;
}
const DRIVE_ACTIONS = {
  "drive-cancel": () => { if (driveCancelSignIn) driveCancelSignIn(); },
  "drive-copy-link": () => {
    const link = driveShareLink(driveState().fileId);
    const manual = () => appPrompt("請複製這個連結傳給同事：", link);
    if (!navigator.clipboard) { manual(); return; }
    navigator.clipboard.writeText(link).then(() => alert(`已複製，可以貼給同事：\n${link}`), manual);
  },
};
// 先載入 Google 程式，按按鈕時登入視窗才不會被瀏覽器當成廣告擋掉
if (driveReady()) driveLoadLibs().catch(() => { /* 按按鈕時會再試並顯示原因 */ });
