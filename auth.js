// ---- 登入與權限 ----
// 一般登入：不用密碼，只能查看（業務版畫面）；管理員登入：要密碼，可以修改所有資料
// 以上是單一檔案版的登入方式；網頁版改用 Google 登入與專案負責人（cloud.js）
// 注意：密碼存在這台電腦的瀏覽器裡，用來區分誰能修改，不是嚴格的資安保護。
const ROLE_LABEL = { admin: "管理員", sales: "一般使用者（唯讀）", owner: "系統管理員", manager: "專案負責人", reader: "只能查看" };
const SESSION_KEY = "project_mgmt_session";
const DEFAULT_ADMIN_PASSWORD = "123456";
const DEFAULT_USERS = [
  { id: "u-admin", name: "管理員", username: "admin", password: DEFAULT_ADMIN_PASSWORD, role: "admin" },
  { id: "u-sales", name: "一般使用者", username: "viewer", password: "", role: "sales" },
];

// 補齊帳號：一個管理員（預設密碼 123456）＋一個一般登入用的唯讀帳號
function ensureUsers(d) {
  if (!Array.isArray(d.users)) d.users = [];
  if (!d.users.some(u => u.role === "admin")) d.users.unshift({ ...DEFAULT_USERS[0] });
  if (!d.users.some(u => u.role === "sales")) d.users.push({ ...DEFAULT_USERS[1] });
  // 上一版的預設密碼 admin123 改成新的預設 123456
  d.users.forEach(u => { if (u.role === "admin" && u.password === "admin123") u.password = DEFAULT_ADMIN_PASSWORD; });
  return d;
}
function adminUser() { return db.users.find(u => u.role === "admin"); }
function viewerUser() { return db.users.find(u => u.role === "sales"); }

// 登入狀態存在 sessionStorage：關掉瀏覽器就登出，適合多人共用同一台電腦
let sessionUserId = null;
try { sessionUserId = sessionStorage.getItem(SESSION_KEY); } catch (e) { /* 無法讀取就視為未登入 */ }
function currentUser() {
  if (cloudMode()) return cloudUser();
  return (db.users || []).find(u => u.id === sessionUserId) || null;
}
// 網頁版：能不能改要看目前打開的是哪個專案
function onProjectPage() { return view.page === "project" || view.page === "item"; }
function canEdit() { return cloudMode() ? onProjectPage() && managesProject(currentProject()) : currentUser()?.role === "admin"; }
function isSales() {
  if (cloudMode()) return onProjectPage() ? !canEdit() : !isCloudOwner() && !managesAny() && !isCreator();
  return currentUser()?.role === "sales";
}
function canAddProject() { return cloudMode() ? isCloudOwner() : canEdit(); }
// 新增專案：管理員，或管理員指定的人
function canCreateProject() { return cloudMode() ? isCreator() : canEdit(); }
function setSession(id) {
  sessionUserId = id;
  try { id ? sessionStorage.setItem(SESSION_KEY, id) : sessionStorage.removeItem(SESSION_KEY); } catch (e) { /* 存不了就只在這次開啟有效 */ }
}

let loginMode = "choose";   // choose：兩個按鈕；admin：輸入管理員密碼
function renderLogin(error) {
  if (cloudMode()) return renderCloudLogin();
  return `
  <div class="min-h-screen flex items-center justify-center p-4">
    <div class="bg-white rounded-2xl shadow-lg w-full max-w-sm p-7 space-y-4">
      <div class="text-center">
        <div class="text-4xl">📋</div>
        <h1 class="text-xl font-bold text-slate-800 mt-2">專案管理系統</h1>
        <p class="text-xs text-slate-500 mt-1">${loginMode === "admin" ? "管理員登入" : "請選擇登入方式"}</p>
      </div>
      ${loginMode === "admin" ? `
      <form id="login-form" class="space-y-3">
        <label class="block"><span class="text-xs text-slate-500">管理員密碼</span>
          <input name="password" type="password" autocomplete="current-password" class="w-full border rounded-lg px-3 py-2 text-sm mt-1"></label>
        ${error ? `<p class="text-rose-600 text-xs">${esc(error)}</p>` : ""}
        <button type="submit" class="w-full bg-slate-800 text-white rounded-lg py-2 text-sm font-medium hover:bg-slate-700">登入</button>
        <button type="button" data-login="back" class="w-full text-sm text-slate-500 hover:text-slate-700 py-1">← 返回</button>
      </form>` : `
      <button data-login="viewer" class="w-full flex items-center gap-3 border-2 border-teal-200 bg-teal-50 hover:bg-teal-100 rounded-xl px-4 py-3 text-left">
        <span class="text-2xl">👀</span>
        <span><span class="block font-semibold text-teal-800">一般登入</span><span class="block text-xs text-teal-700">不用密碼，只能查看進度</span></span>
      </button>
      <button data-login="admin" class="w-full flex items-center gap-3 border-2 border-slate-200 hover:bg-slate-50 rounded-xl px-4 py-3 text-left">
        <span class="text-2xl">🔐</span>
        <span><span class="block font-semibold text-slate-800">管理員登入</span><span class="block text-xs text-slate-500">需要密碼，可以修改資料</span></span>
      </button>
      ${db.projects.length ? "" : `<p class="text-xs text-slate-500 bg-slate-50 rounded-lg p-3 leading-5">第一次使用？按「一般登入」後，再按「📂 載入進度檔」選擇同事傳給你的 JSON 檔，就能看到最新進度。</p>`}`}
    </div>
  </div>`;
}
function showLogin(error) {
  document.getElementById("app").innerHTML = renderLogin(error);
  document.querySelector("#login-form input[name=password]")?.focus();
}
function enterAs(u) {
  setSession(u.id);
  loginMode = "choose";
  navHistory = [];
  view = { page: "home", projectId: null, tab: "items" };
  render();
}
document.addEventListener("click", e => {
  const b = e.target.closest("[data-login]");
  if (!b || cloudMode() || currentUser()) return;
  const k = b.dataset.login;
  if (k === "viewer") enterAs(viewerUser());
  else { loginMode = k === "admin" ? "admin" : "choose"; showLogin(); }
});
document.addEventListener("submit", e => {
  if (e.target.id !== "login-form") return;
  e.preventDefault();
  const pw = e.target.elements.password.value;
  const u = db.users.find(x => x.role === "admin" && x.password === pw);
  if (u) enterAs(u); else showLogin("密碼錯誤");
});

// ---- 登入設定（管理員）：修改管理員密碼 ----
function renderAccounts() {
  if (cloudMode()) return renderCloudManagers();
  const isDefault = adminUser().password === DEFAULT_ADMIN_PASSWORD;
  return `
  <div class="max-w-xl space-y-4">
    <div class="bg-white rounded-xl shadow-sm p-5">
      <h3 class="font-semibold text-slate-800">🔐 管理員密碼</h3>
      <p class="text-xs text-slate-500 mt-1">登入頁有兩個按鈕：「一般登入」不用密碼、只能查看；「管理員登入」要輸入這個密碼，可以修改所有資料。</p>
      <p class="text-sm mt-3">${isDefault ? `<span class="text-amber-600">⚠ 目前是預設密碼 ${DEFAULT_ADMIN_PASSWORD}，知道的人都能修改資料，建議改掉。</span>` : `<span class="text-emerald-700">✓ 已設定自訂密碼</span>`}</p>
      <button data-action="change-admin-pw" class="mt-3 bg-slate-800 text-white rounded-lg px-4 py-2 text-sm hover:bg-slate-700">修改管理員密碼</button>
    </div>
    <p class="text-xs text-slate-400">密碼存在這台電腦的瀏覽器裡（匯出備份時會一起帶出）。這是用來區分誰能修改的方便功能，不是嚴格的資安保護。忘記密碼時，可以匯入之前的備份檔還原。</p>
  </div>`;
}
const AUTH_ACTIONS = {
  logout: () => { if (cloud) { cloudLogout(); return; } setSession(null); driveToken = null; loginMode = "choose"; navHistory = []; view = { page: "home", projectId: null, tab: "items" }; render(); },
  "change-admin-pw": () => openForm({
    title: "修改管理員密碼",
    okLabel: "儲存",
    fields: [
      { key: "old", label: "目前密碼", type: "password", required: true, full: true },
      { key: "pw", label: "新密碼", type: "password", required: true },
      { key: "pw2", label: "再輸入一次新密碼", type: "password", required: true },
    ],
    onSave: v => {
      const u = currentUser();
      if (v.old !== u.password) return "目前密碼不正確";
      if (v.pw.length < 4) return "新密碼至少 4 個字";
      if (v.pw !== v.pw2) return "兩次輸入的新密碼不一樣";
      u.password = v.pw;
      commit();
      alert("管理員密碼已更新");
    },
  }),
};
