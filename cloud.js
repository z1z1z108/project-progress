// ---- 網頁版：Google 登入、專案負責人、自動存到 Google Drive ----
// 雲端檔案內容：{ exportedAt, access: { 專案id: [負責人的 Google 帳號] }, creators: [可新增專案的帳號], people: [{ email, name }], projects: [...] }
// people：同事名單（Google 帳號 ↔ 名字），畫面上顯示名字；只存在雲端檔案，不寫在程式裡
// 誰看得到由 Drive 的共用名單決定；誰能改哪個專案由 access 決定，而且要有 Drive 的「編輯者」權限。
// 只有檔案擁有者（系統管理員）能指定負責人、刪除專案；新增專案：管理員＋管理員指定的人（creators），建立的人就是新專案的負責人。
// 每次存檔都先讀雲端最新版，只換掉自己改過的專案，其他負責人的修改不會被蓋掉。
// 名單只存在雲端檔案，不寫在程式裡（程式碼是公開的）。
const CLOUD_DRAFT_KEY = "project_mgmt_cloud_draft";   // 還沒存到雲端的修改；存成功就清掉
const CLOUD_SAVE_DELAY = 1500, CLOUD_VERIFY_DELAY = 3000, CLOUD_POLL = 30000;

let cloud = null;        // 登入後：{ email, name, fileId, owner, canWrite, access, base, ... }
let cloudNotFound = false;
let cloudTimer = null;

function cloudMode() { return driveReady(); }   // 直接點兩下開的單一檔案版不能登入 Google，沿用原本的登入方式
// Gmail 不分大小寫、也不看點號
function emailKey(s) {
  const [name, host = ""] = String(s || "").trim().toLowerCase().split("@");
  return host === "gmail.com" ? `${name.split("+")[0].replace(/\./g, "")}@${host}` : `${name}@${host}`;
}
function inEmails(list, email) { return (list || []).some(x => emailKey(x) === emailKey(email)); }
function projectManagers(id) { return (cloud && (cloud.accessDraft[id] || cloud.access[id])) || []; }
function managesProject(p) { return !!(cloud && p && cloud.canWrite && inEmails(projectManagers(p.id), cloud.email)); }
function managesAny() { return !!cloud && db.projects.some(managesProject); }
function isCloudOwner() { return !!cloud && cloud.owner; }
// 可以新增專案的人（管理員以外，由管理員指定）
function cloudCreators() { return (cloud && (cloud.creatorsDraft || cloud.creators)) || []; }
// 同事名單：用 Google 帳號找名字
function cloudPeople() { return (cloud && (cloud.peopleDraft || cloud.people)) || []; }
function personName(email) { const x = cloudPeople().find(q => emailKey(q.email) === emailKey(email)); return x ? x.name : ""; }
function personLabel(email) { const n = personName(email); return n ? `${n}（${email}）` : email; }
function isCreator() { return !!cloud && (cloud.owner || (cloud.canWrite && inEmails(cloudCreators(), cloud.email))); }
function cloudUser() {
  return cloud && { id: "google", name: personName(cloud.email) || cloud.name || cloud.email, role: cloud.owner ? "owner" : managesAny() ? "manager" : "reader" };
}
// 網頁版每個按鈕的權限
function cloudActionAllowed(name) {
  if (!cloud) return name === "drive-cancel";
  if (SALES_ALLOWED.has(name) || name === "export-backup" || name === "export-csv") return true;
  if (name === "new-project") return isCreator();
  if (name === "cloud-managers" || name === "cloud-creators" || name === "cloud-people") return cloud.owner;
  if (name === "delete-project") return cloud.owner && canEdit();
  if (name === "import-backup") return managesAny();
  return canEdit();
}

// ---- 讀寫 ----
function driveTokenOk() { return !!driveToken && driveToken.expires > Date.now(); }
async function cloudContent(id) {
  const data = parseProgress(await (await driveFetch(`${DRIVE_API}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`)).text());
  if (!data) throw driveError("選到的檔案不是專案管理系統的進度檔。");
  return data;
}
async function cloudWrite(id, data) {
  const body = JSON.stringify({ exportedAt: new Date().toISOString(), access: data.access, creators: data.creators || [], people: data.people || [], projects: data.projects }, null, 2);
  return (await driveFetch(`${DRIVE_UPLOAD}/${encodeURIComponent(id)}?uploadType=media&fields=${DRIVE_FIELDS}&supportsAllDrives=true`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body })).json();
}
async function cloudAccount() {
  return (await (await driveFetch("https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)")).json()).user;
}
function cloudSetMeta(c, meta) {
  c.modifiedTime = meta.modifiedTime;
  c.owner = !!meta.ownedByMe;
  c.canWrite = !!(meta.capabilities && meta.capabilities.canEdit);
  c.permissions = meta.permissions || null;   // 只有能管理共用的人拿得到
}
// 整份換成雲端版本（呼叫前要確定沒有未儲存的修改）
function cloudUse(c, data, meta) {
  cloudSetMeta(c, meta);
  c.access = data.access || {};
  c.accessDraft = {};
  c.creators = data.creators || [];
  c.creatorsDraft = null;
  c.people = data.people || [];
  c.peopleDraft = null;
  c.conflicts = [];
  c.base = Object.fromEntries(data.projects.map(p => [p.id, { rev: p.rev || "", json: JSON.stringify(p) }]));
  db = { projects: data.projects, exportedAt: data.exportedAt || null };
}

// ---- 登入 ----
async function cloudFindFile() {
  let id = driveLinkId() || driveState().fileId || "";
  if (id) {
    try { return await driveMeta(id); } catch (e) { if (!e.noAccess) throw e; }
  } else {
    const q = encodeURIComponent("appProperties has { key='pmProgress' and value='1' } and trashed=false");
    const found = (await (await driveFetch(`${DRIVE_API}?q=${q}&orderBy=modifiedTime desc&pageSize=1&fields=files(${DRIVE_FIELDS})`)).json()).files[0];
    if (found) return found;
  }
  // 第一次：要在 Google 的視窗選一次檔案，程式才有權限讀取
  cloudNotFound = true;
  id = await drivePick(id);
  try { return await driveMeta(id); }
  catch (e) { throw e.noAccess ? driveError("這個 Google 帳號沒有權限看進度檔，請管理員把檔案分享給你登入的帳號。") : e; }
}
async function cloudLogin() {
  driveToken = null;   // 每次登入都重新選帳號
  await driveSignIn("select_account");
  const user = await cloudAccount();
  const meta = await cloudFindFile();
  if (meta.trashed) throw driveError("這個進度檔已經被刪除，請向管理員要新的連結。");
  await cloudOpen(user, meta);
}
async function cloudOpen(user, meta) {
  let data = await cloudContent(meta.id), setup = false;
  // 舊格式（還沒有負責人名單）：由檔案擁有者轉成新格式
  if (!data.access && meta.ownedByMe) {
    const local = loadDB();
    if (local.projects.length && !local.viewerCopy && driveState().fileId === meta.id && JSON.stringify(local.projects) !== JSON.stringify(data.projects)) {
      const useLocal = await new Promise(resolve => openAppDialog({
        message: `這台電腦的資料和雲端（${driveTime(meta.modifiedTime)}）不一樣，要用哪一份繼續？\n\n沒有選的那一份不會再出現在網頁版。`,
        okLabel: "用這台電腦的資料", cancelLabel: "用雲端的資料", onOk: () => resolve(true), onCancel: () => resolve(false),
      }));
      if (useLocal) data.projects = local.projects;
    }
    data.access = {};
    data.projects.forEach(p => { p.rev = p.rev || uid("r"); });
    meta = await cloudWrite(meta.id, data);
    setup = true;
  }
  const c = { email: user.emailAddress, name: user.displayName, fileId: meta.id, status: "saved", message: "" };
  cloud = c;
  cloudNotFound = false;
  setDriveState({ fileId: meta.id, modifiedTime: meta.modifiedTime });
  cloudUse(c, data, meta);
  cloudRestoreDraft(c);
  navHistory = [];
  view = { page: setup || (c.owner && data.projects.some(p => !projectManagers(p.id).length)) ? "accounts" : "home", projectId: null, tab: "items" };
  if (cloudHasChanges()) cloudSchedule();
}
// 登入已過期（Google 每次只給 1 小時）：重新登入同一個帳號後繼續存檔
async function cloudRenew() {
  const c = cloud;
  driveToken = null;
  await driveSignIn("", c.email);
  const user = await cloudAccount();
  if (cloud !== c) return;
  if (emailKey(user.emailAddress) !== emailKey(c.email)) { driveToken = null; throw driveError(`請用原本的帳號 ${c.email} 登入。`); }
  if (cloudHasChanges()) cloudSave();
  else { cloudSetStatus("saved"); cloudRefresh(); }
}
// 建立新的雲端檔案：這台電腦原有的專案會一起放進去
async function cloudCreate() {
  if (!driveTokenOk()) await driveSignIn("select_account");
  const user = await cloudAccount();
  const projects = loadDB().projects;
  await driveAsk(`要在 ${user.emailAddress} 的 Google Drive 建立新的「${DRIVE_FILE_NAME}」嗎？\n${projects.length ? `會放入這台電腦的 ${projects.length} 個專案。` : "會從空白開始。"}\n\n如果你是要看同事分享的進度，請按取消，改用同事傳給你的連結。`, "建立");
  const b = "pm" + Math.random().toString(36).slice(2) + Date.now();
  const info = JSON.stringify({ name: DRIVE_FILE_NAME, mimeType: "application/json", appProperties: { pmProgress: "1" } });
  projects.forEach(p => { p.rev = p.rev || uid("r"); });
  const body = JSON.stringify({ exportedAt: new Date().toISOString(), access: {}, projects }, null, 2);
  const meta = await (await driveFetch(`${DRIVE_UPLOAD}?uploadType=multipart&fields=${DRIVE_FIELDS}`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${b}` },
    body: `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${info}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`,
  })).json();
  await cloudOpen(user, meta);
}
function cloudLogout() {
  const leave = () => {
    clearTimeout(cloudTimer);
    cloud = null;
    driveToken = null;
    document.querySelectorAll(".app-dialog").forEach(x => x.remove());
    db = loadDB();
    navHistory = [];
    view = { page: "home", projectId: null, tab: "items" };
    render();
  };
  if (cloudHasChanges()) appConfirm("還有修改沒存到雲端。\n現在登出的話，修改會留在這台電腦，下次用同一個帳號登入時再存。", leave, { okLabel: "仍要登出" });
  else leave();
}

// ---- 修改與存檔 ----
function projectChanged(p) {
  const b = cloud.base[p.id];
  return b ? managesProject(p) && JSON.stringify(p) !== b.json : cloud.owner || (isCreator() && inEmails(cloud.accessDraft[p.id], cloud.email));
}
function cloudDeletedIds() { return cloud.owner ? Object.keys(cloud.base).filter(id => !db.projects.some(p => p.id === id)) : []; }
function cloudHasChanges() {
  return !!cloud && (db.projects.some(projectChanged) || cloudDeletedIds().length > 0 || Object.keys(cloud.accessDraft).length > 0 || cloud.creatorsDraft !== null || cloud.peopleDraft !== null);
}
// saveDB() 在網頁版會走到這裡
function cloudChanged() {
  if (!cloudHasChanges()) return;
  cloudSaveDraft();
  if (cloud.status !== "conflict" && cloud.status !== "denied") cloudSetStatus("dirty");
  cloudSchedule();
}
function cloudSchedule() { clearTimeout(cloudTimer); cloudTimer = setTimeout(() => cloudSave(), CLOUD_SAVE_DELAY); }
function cloudSaveDraft() {
  const c = cloud;
  try {
    if (!cloudHasChanges()) { localStorage.removeItem(CLOUD_DRAFT_KEY); return; }
    localStorage.setItem(CLOUD_DRAFT_KEY, JSON.stringify({
      email: c.email, fileId: c.fileId, access: c.accessDraft, creators: c.creatorsDraft, people: c.peopleDraft,
      projects: db.projects.filter(projectChanged).map(p => ({ rev: c.base[p.id] ? c.base[p.id].rev : null, project: p })),
    }));
  } catch (e) { /* 存不了草稿：仍會存到雲端，關閉網頁前也會提醒 */ }
}
function cloudRestoreDraft(c) {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(CLOUD_DRAFT_KEY)); } catch (e) { /* 沒有草稿 */ }
  if (!d || d.fileId !== c.fileId || emailKey(d.email) !== emailKey(c.email)) return;
  if (c.owner) { c.accessDraft = d.access || {}; c.creatorsDraft = d.creators || null; c.peopleDraft = d.people || null; }
  else c.accessDraft = Object.fromEntries(Object.entries(d.access || {}).filter(([id]) => !c.base[id]));   // 自己新增、還沒存的專案
  (d.projects || []).forEach(({ rev, project }) => {
    const i = db.projects.findIndex(p => p.id === project.id);
    if (i < 0) { if (rev === null && (c.owner || inEmails(c.accessDraft[project.id], c.email))) db.projects.push(normalizeProject(project)); return; }
    if (!managesProject(project)) return;
    db.projects[i] = normalizeProject(project);
    c.base[project.id] = { rev: rev || "", json: "" };   // 版本和雲端不同時，存檔會發現並詢問
  });
}

async function cloudSave(forceIds = []) {
  const c = cloud;
  if (!c) return;
  clearTimeout(cloudTimer);
  if (c.saving) { c.again = true; return; }
  if (!cloudHasChanges()) { cloudSaveDraft(); cloudSetStatus("saved"); return; }
  if (!driveTokenOk()) { cloudSetStatus("expired"); return; }
  c.saving = true;
  c.again = false;
  cloudSetStatus("saving");
  try {
    const meta = await driveMeta(c.fileId);
    const data = await cloudContent(c.fileId);
    if (cloud !== c) return;
    if (meta.trashed) throw driveError("雲端的進度檔已經被刪除，請聯絡管理員。");
    if (!meta.capabilities?.canEdit) throw driveError("你在 Google Drive 的權限是「檢視者」，不能存檔，請管理員改成「編輯者」。");
    const creatorOk = c.owner || inEmails(data.creators, c.email);
    // 管理員：負責人名單的修改；其他人：只有自己新增的專案（雲端還沒有）可以帶負責人名單
    const draft = c.owner ? { ...c.accessDraft } : Object.fromEntries(Object.entries(c.accessDraft).filter(([id]) => creatorOk && !data.projects.some(x => x.id === id)));
    const access = { ...(data.access || {}), ...draft };
    const creators = c.owner && c.creatorsDraft !== null ? c.creatorsDraft : null;
    if (creators) data.creators = creators;
    const people = c.owner && c.peopleDraft !== null ? c.peopleDraft : null;
    if (people) data.people = people;
    const sent = [], conflicts = [], denied = [];
    db.projects.filter(projectChanged).forEach(p => {
      const b = c.base[p.id], i = data.projects.findIndex(x => x.id === p.id), remote = data.projects[i];
      if (b && (!remote || !inEmails(access[p.id], c.email))) { denied.push(p.name); return; }
      if (!b && !remote && !c.owner && !creatorOk) { denied.push(p.name); return; }   // 已經不能新增專案
      if (remote && (!b || (remote.rev || "") !== b.rev) && !forceIds.includes(p.id)) { conflicts.push(p.id); return; }
      const copy = JSON.parse(JSON.stringify(p));
      copy.rev = uid("r");
      if (remote) data.projects[i] = copy; else data.projects.push(copy);
      sent.push({ id: p.id, copy, prev: remote ? remote.rev || "" : null });
    });
    const removed = cloudDeletedIds().filter(id => {
      const remote = data.projects.find(x => x.id === id);
      if (remote && (remote.rev || "") !== c.base[id].rev) { denied.push(remote.name); return false; }   // 刪除前剛好有人更新
      return true;
    });
    data.projects = data.projects.filter(x => !removed.includes(x.id));
    removed.forEach(id => delete access[id]);
    if (sent.length || removed.length || Object.keys(draft).length || creators || people) {
      const othersChanged = meta.modifiedTime !== c.modifiedTime;
      const saved = await cloudWrite(c.fileId, { access, creators: data.creators, people: data.people, projects: data.projects });
      if (cloud !== c) return;
      c.access = access;
      c.creators = data.creators || [];
      if (creators && c.creatorsDraft === creators) c.creatorsDraft = null;
      c.people = data.people || [];
      if (people && c.peopleDraft === people) c.peopleDraft = null;
      Object.keys(draft).forEach(id => { if (c.accessDraft[id] === draft[id]) delete c.accessDraft[id]; });
      removed.forEach(id => delete c.base[id]);
      sent.forEach(s => {
        c.base[s.id] = { rev: s.copy.rev, json: JSON.stringify(s.copy) };
        const p = db.projects.find(x => x.id === s.id);
        if (p) p.rev = s.copy.rev;   // 存檔途中又改的內容會留著，等下一次存
      });
      c.modifiedTime = othersChanged ? "" : saved.modifiedTime;   // 別人也改過：下次檢查時重新讀取
      c.savedAt = saved.modifiedTime;
      setTimeout(() => cloudVerify(c, sent, draft), CLOUD_VERIFY_DELAY);
    }
    c.conflicts = conflicts;
    cloudSaveDraft();
    if (conflicts.length) cloudSetStatus("conflict");
    else if (denied.length) cloudSetStatus("denied", `「${denied.join("、")}」已被刪除、更新，或你已不是負責人，所以沒有存檔。`);
    else if (cloudHasChanges()) { cloudSetStatus("dirty"); cloudSchedule(); }
    else cloudSetStatus("saved");
  } catch (e) {
    if (cloud !== c) return;
    if (!e.friendly) console.error(e);
    if (!driveTokenOk()) cloudSetStatus("expired");
    else cloudSetStatus("error", e.friendly ? e.message : "發生未預期的錯誤");
  } finally {
    c.saving = false;
    if (cloud === c && c.again && !["conflict", "denied", "expired"].includes(c.status)) cloudSchedule();
  }
}
// 兩位負責人剛好同一秒存檔時，後存的可能蓋掉先存的：隔幾秒確認自己的版本還在，不在就再存一次
async function cloudVerify(c, sent, draft) {
  if (cloud !== c || !driveTokenOk()) return;
  try {
    const data = await cloudContent(c.fileId);
    if (cloud !== c || c.saving) return;
    let lost = false;
    sent.forEach(s => {
      const b = c.base[s.id], remote = data.projects.find(x => x.id === s.id);
      if (!b || b.rev !== s.copy.rev) return;   // 之後又存過新版
      if (!remote && s.prev === null) { delete c.base[s.id]; lost = true; }
      else if (remote && s.prev !== null && (remote.rev || "") === s.prev) { c.base[s.id] = { rev: s.prev, json: "" }; lost = true; }
    });
    Object.keys(draft).forEach(id => {
      if (c.accessDraft[id] || c.access[id] !== draft[id]) return;
      if (data.projects.some(p => p.id === id) && JSON.stringify((data.access || {})[id]) !== JSON.stringify(draft[id])) { c.accessDraft[id] = draft[id]; lost = true; }
    });
    if (lost) { cloudSaveDraft(); cloudSave(); }
  } catch (e) { /* 這次沒確認到，下次存檔或更新時會再比對 */ }
}

// ---- 取得別人的更新 ----
function cloudUserBusy() {
  const el = document.activeElement;
  return !!document.querySelector(".app-dialog") || !!(el && el.matches("#app input, #app textarea, #app select"));
}
async function cloudRefresh(manual = false) {
  const c = cloud;
  if (!c || c.saving || c.refreshing) return;
  if (!driveTokenOk()) { if (c.status !== "conflict" && c.status !== "denied") cloudSetStatus("expired"); return; }
  if (cloudHasChanges()) { if (c.status === "error" || manual) cloudSave(); return; }
  if (!manual && cloudUserBusy()) return;
  c.refreshing = true;
  try {
    const meta = await driveMeta(c.fileId);
    if (cloud !== c) return;
    if (meta.trashed) throw driveError("雲端的進度檔已經被刪除，請聯絡管理員。");
    if (meta.modifiedTime !== c.modifiedTime) {
      const data = await cloudContent(c.fileId);
      if (cloud !== c || c.saving || cloudHasChanges() || (!manual && cloudUserBusy())) return;
      cloudUse(c, data, meta);
    } else cloudSetMeta(c, meta);   // 共用權限可能改過
    c.status = "saved";
    c.message = "";
    changeSnapshot();   // 別人的更新不算在自己的異動裡
    if (manual || !cloudUserBusy()) render(); else cloudSetStatus("saved");
  } catch (e) {
    if (cloud !== c) return;
    if (e.noAccess) { alert("你已經沒有權限看這個進度檔，請聯絡管理員。"); cloud = null; driveToken = null; db = loadDB(); render(); return; }
    cloudSetStatus(driveTokenOk() ? "error" : "expired", e.friendly ? e.message : "更新失敗");
  } finally { c.refreshing = false; }
}
// 放棄自己的修改，改用雲端版本
async function cloudDiscard() {
  const c = cloud, meta = await driveMeta(c.fileId), data = await cloudContent(c.fileId);
  if (cloud !== c) return;
  cloudUse(c, data, meta);
  cloudSaveDraft();
  c.status = "saved";
  c.message = "";
}
setInterval(() => { if (cloud && document.visibilityState === "visible") cloudRefresh(); }, CLOUD_POLL);
document.addEventListener("visibilitychange", () => { if (cloud && document.visibilityState === "visible") cloudRefresh(); });
window.addEventListener("beforeunload", e => { if (cloudHasChanges()) { e.preventDefault(); e.returnValue = ""; } });

// 從備份還原：只還原自己負責、而且目前還在的專案
function cloudImport(data) {
  const mine = data.projects.filter(x => managesProject(db.projects.find(p => p.id === x.id)));
  if (!mine.length) { alert("這個備份裡沒有你負責的專案。"); return; }
  appConfirm(`會用備份取代你負責的專案：\n${mine.map(p => `・${p.name}`).join("\n")}\n\n其他專案不受影響。確定要還原嗎？`, () => {
    db.projects = db.projects.map(p => {
      const x = mine.find(m => m.id === p.id);
      return x ? { ...normalizeProject(x), rev: p.rev } : p;
    });
    commit();
  }, { danger: true, okLabel: "還原" });
}

// ---- 畫面 ----
function cloudSetStatus(status, message = "") {
  cloud.status = status;
  cloud.message = message;
  const el = document.getElementById("cloud-status");   // 只更新這一小塊，不打斷正在輸入的欄位
  if (el) el.innerHTML = cloudStatusHTML();
}
function cloudStatusHTML() {
  const c = cloud;
  const btn = (action, label) => `<button data-action="${action}" class="border bg-white rounded-lg px-2.5 py-0.5 hover:bg-slate-100">${label}</button>`;
  const box = (cls, text, buttons = "") => `<div class="inline-flex flex-wrap items-center gap-2 rounded-lg border px-3 py-1.5 text-xs ${cls}"><span>${text}</span>${buttons}</div>`;
  const calm = "bg-white text-slate-500", warn = "bg-amber-50 border-amber-200 text-amber-800", bad = "bg-rose-50 border-rose-200 text-rose-700";
  switch (c.status) {
    case "dirty": return box(calm, "☁ 等待儲存…");
    case "saving": return box(calm, "☁ 儲存中…");
    case "expired": return box(warn, cloudHasChanges() ? "Google 登入已過期，修改還沒存到雲端。" : "Google 登入已過期，重新登入才會繼續更新。", btn("cloud-renew", "重新登入"));
    case "conflict": return box(bad, `「${esc(db.projects.filter(p => c.conflicts.includes(p.id)).map(p => p.name).join("、"))}」在別的地方也改過，你的修改還沒儲存。`, btn("cloud-keep-mine", "用我的版本") + btn("cloud-discard", "改用雲端版本"));
    case "denied": return box(bad, esc(c.message), btn("cloud-discard", "重新載入雲端版本"));
    case "error": return box(bad, `${cloudHasChanges() ? "還沒存到雲端" : "無法更新"}：${esc(c.message)}`, btn("cloud-refresh", "重試"));
    default: return box(calm, `☁ ${c.savedAt ? `已儲存 ${driveTime(c.savedAt)}` : db.exportedAt ? `雲端版本 ${driveTime(db.exportedAt)}` : "已連到雲端"}`, btn("cloud-refresh", "🔄 更新"));
  }
}
function cloudReadonlyNote() {
  const page = view.page === "project" || view.page === "item";
  const listed = page && currentProject() && inEmails(projectManagers(currentProject().id), cloud.email);
  const text = listed && !cloud.canWrite ? "你是這個專案的負責人，但在 Google Drive 的權限是「檢視者」。請管理員改成「編輯者」，才能修改。"
    : page ? "唯讀：只有這個專案的負責人可以修改。" : "唯讀：你可以查看所有專案。";
  return `<div class="text-xs text-teal-700 bg-teal-50 border border-teal-100 rounded-lg px-3 py-1.5 inline-block">👀 ${text}</div>`;
}
function renderCloudLogin() {
  return `
  <div class="min-h-screen flex items-center justify-center p-4">
    <div class="bg-white rounded-2xl shadow-lg w-full max-w-sm p-7 space-y-4">
      <div class="text-center">
        <div class="text-4xl">📋</div>
        <h1 class="text-xl font-bold text-slate-800 mt-2">專案管理系統</h1>
        <p class="text-xs text-slate-500 mt-1">請用管理員分享的 Google 帳號登入</p>
      </div>
      <button data-login="google" ${driveBusy ? "disabled" : ""} class="w-full bg-slate-800 text-white rounded-xl px-4 py-3 text-sm font-medium hover:bg-slate-700 disabled:opacity-50">${driveBusy ? esc(driveBusyLabel()) : "使用 Google 登入"}</button>
      ${driveWaitingHint()}
      <p class="text-xs text-slate-500 bg-slate-50 rounded-lg p-3 leading-5">專案負責人可以修改自己負責的專案，其他專案只能查看。第一次登入時，請在跳出的視窗選「${DRIVE_FILE_NAME}」。</p>
      ${cloudNotFound && !driveBusy && !driveLinkId() ? `<button data-login="create" class="w-full text-xs text-slate-500 hover:text-slate-700 underline">我是管理員，要建立新的進度檔</button>` : ""}
    </div>
  </div>`;
}
// 系統管理員：指定每個專案的負責人
function renderCloudManagers() {
  const note = email => {
    if (!cloud.permissions) return "";
    const perm = cloud.permissions.find(x => emailKey(x.emailAddress) === emailKey(email));
    if (!perm) return `<span class="text-rose-600">⚠ 還沒在 Google Drive 共用</span>`;
    return ["owner", "writer", "organizer", "fileOrganizer"].includes(perm.role) ? `<span class="text-emerald-700">✓ 可以修改</span>` : `<span class="text-rose-600">⚠ Drive 要改成「編輯者」</span>`;
  };
  return `
  <div class="max-w-2xl space-y-4">
    <div class="bg-white rounded-xl shadow-sm p-5">
      <h3 class="font-semibold text-slate-800">👥 專案負責人</h3>
      <p class="text-xs text-slate-500 mt-1">負責人可以修改自己的專案，其他人只能查看（包括你自己）。只有你能指定負責人和刪除專案。</p>
      <div class="divide-y mt-3">
        ${db.projects.map(p => `
        <div class="flex items-start justify-between gap-3 py-3">
          <div class="min-w-0">
            <div class="font-medium text-slate-800 truncate">${esc(p.name)}</div>
            ${projectManagers(p.id).map(m => `<div class="text-xs text-slate-600 mt-1">${esc(personLabel(m))}　${note(m)}</div>`).join("") || `<div class="text-xs text-amber-700 mt-1">還沒指定，目前沒有人可以修改</div>`}
          </div>
          <button data-action="cloud-managers" data-id="${p.id}" class="shrink-0 border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">設定負責人</button>
        </div>`).join("") || `<p class="text-sm text-slate-400 py-3">還沒有專案</p>`}
      </div>
    </div>
    <div class="bg-white rounded-xl shadow-sm p-5">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 class="font-semibold text-slate-800">📇 同事名單</h3>
          <p class="text-xs text-slate-500 mt-1">把 Google 帳號和名字對起來：畫面左下角、每日異動、負責人名單都會顯示名字，步驟負責人的選單也會列出這些名字。名單只存在雲端進度檔。</p>
          ${cloudPeople().map(x => `<div class="text-xs text-slate-600 mt-1"><b class="text-slate-800">${esc(x.name)}</b>　${esc(x.email)}</div>`).join("") || `<div class="text-xs text-slate-400 mt-2">還沒有名單</div>`}
        </div>
        <button data-action="cloud-people" class="shrink-0 border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">設定</button>
      </div>
    </div>
    <div class="bg-white rounded-xl shadow-sm p-5">
      <div class="flex items-start justify-between gap-3">
        <div class="min-w-0">
          <h3 class="font-semibold text-slate-800">➕ 可以新增專案的人</h3>
          <p class="text-xs text-slate-500 mt-1">除了你以外，這些人也可以新增專案；新增的人會自動成為那個專案的負責人。刪除專案、指定負責人仍然只有你可以。</p>
          ${cloudCreators().map(m => `<div class="text-xs text-slate-600 mt-1">${esc(personLabel(m))}　${note(m)}</div>`).join("") || `<div class="text-xs text-slate-400 mt-2">目前只有你可以新增專案</div>`}
        </div>
        <button data-action="cloud-creators" class="shrink-0 border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">設定</button>
      </div>
    </div>
    <div class="bg-white rounded-xl shadow-sm p-5 text-sm text-slate-600 space-y-3">
      <h3 class="font-semibold text-slate-800">☁ 加入同事</h3>
      <ol class="list-decimal ml-5 space-y-1">
        <li>在 Google Drive 共用「${DRIVE_FILE_NAME}」：負責人選「<b>編輯者</b>」，只要看的人選「<b>檢視者</b>」，一般存取權保持「限制」。</li>
        <li>在 Google Cloud 的「目標對象」把同事加到測試使用者。</li>
        <li>把下面的連結傳給同事。</li>
      </ol>
      <div class="flex flex-wrap gap-2">
        <a href="https://drive.google.com/file/d/${encodeURIComponent(cloud.fileId)}/view" target="_blank" rel="noopener" class="border rounded-lg px-4 py-2 hover:bg-slate-100">👥 打開 Drive 設定共用</a>
        <button data-action="drive-copy-link" class="border rounded-lg px-4 py-2 hover:bg-slate-100">🔗 複製同事專用連結</button>
      </div>
      <p class="text-xs text-slate-400">「編輯者」之間的專案分工由這個系統控制，不是 Google Drive 控制：編輯者若直接改 Drive 上的檔案，還是能動到所有內容，所以只把編輯者給信任的負責人。</p>
    </div>
  </div>`;
}
// 選人的欄位：有同事名單就用勾選，名單外的帳號另外輸入
function cloudPickFields(current, emptyNote) {
  const people = cloudPeople();
  if (!people.length) return [{ key: "emails", label: `Google 帳號（多人用逗號分開；${emptyNote}）`, value: current.join(", "), full: true, placeholder: "name@gmail.com" }];
  const inList = e => people.some(x => emailKey(x.email) === emailKey(e));
  return [
    { key: "picked", label: `從同事名單勾選（可複選；${emptyNote}）`, type: "checkboxes", full: true,
      options: people.map(x => [x.email, `${x.name}（${x.email}）`]), value: people.filter(x => inEmails(current, x.email)).map(x => x.email) },
    { key: "emails", label: "名單以外的 Google 帳號（選填，多人用逗號分開）", value: current.filter(e => !inList(e)).join(", "), full: true, placeholder: "name@gmail.com" },
  ];
}
function cloudPickResult(v) {
  const r = cloudEmailList([...(v.picked || []), v.emails || ""].join(","));
  return r;
}
function cloudManagersForm(p) {
  openForm({
    title: `設定負責人：${p.name}`,
    fields: cloudPickFields(projectManagers(p.id), "都不選 = 沒有人能修改"),
    onSave: v => {
      const r = cloudPickResult(v);
      if (r.error) return r.error;
      const unique = r.list;
      if (cloudHasChanges() && projectChanged(p) && !inEmails(unique, cloud.email)) return "這個專案還有你的修改沒存到雲端，請等儲存完再換負責人";
      cloud.accessDraft[p.id] = unique;
      cloudChanged();
      render();
    },
  });
}
function cloudEmailList(text) {
  const list = text.split(/[\s,，、;；]+/).filter(Boolean);
  const bad = list.find(x => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x));
  if (bad) return { error: `「${bad}」不是有效的 Google 帳號` };
  return { list: list.filter((x, i) => list.findIndex(y => emailKey(y) === emailKey(x)) === i) };
}
// 一行一位：「名字 帳號」或「帳號(名字)」都可以
function cloudPeopleForm() {
  openForm({
    title: "同事名單",
    fields: [{ key: "list", label: "一行一位，名字和 Google 帳號，例如「王小明 name@gmail.com」或「name@gmail.com(王小明)」", type: "textarea", rows: 8, full: true,
      value: cloudPeople().map(x => `${x.name} ${x.email}`).join("\n") }],
    onSave: v => {
      const out = [];
      for (const line of v.list.split(/\n/).map(x => x.trim()).filter(Boolean)) {
        const email = (line.match(/[^\s@()（）,，]+@[^\s@()（）,，]+\.[^\s@()（）,，]+/) || [])[0];
        if (!email) return `「${line}」找不到 Google 帳號`;
        const name = line.replace(email, "").replace(/[()（）,，]/g, " ").trim().split(/\s+/)[0] || "";
        if (!name) return `「${line}」沒有名字`;
        const i = out.findIndex(x => emailKey(x.email) === emailKey(email));
        if (i >= 0) out[i] = { email, name }; else out.push({ email, name });
      }
      cloud.peopleDraft = out;
      cloudChanged();
      render();
    },
  });
}
function cloudCreatorsForm() {
  openForm({
    title: "可以新增專案的人",
    fields: cloudPickFields(cloudCreators(), "都不選 = 只有你可以新增；對方在 Google Drive 要是「編輯者」"),
    onSave: v => {
      const r = cloudPickResult(v);
      if (r.error) return r.error;
      cloud.creatorsDraft = r.list;
      cloudChanged();
      render();
    },
  });
}
function renderCloudBackup() {
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 max-w-2xl space-y-4">
    <p class="text-sm text-slate-600">修改會自動存到 Google Drive。重要的時候可以另外匯出一份備份檔。</p>
    <div class="flex flex-wrap gap-2">
      <button data-action="export-backup" class="border rounded-lg px-4 py-2 text-sm hover:bg-slate-100">⬇ 匯出備份</button>
      ${managesAny() ? `<label class="border rounded-lg px-4 py-2 text-sm hover:bg-slate-100 cursor-pointer">⬆ 從備份還原<input type="file" accept=".json,application/json" data-change="import-backup" class="hidden"></label>` : ""}
    </div>
    <p class="text-xs text-slate-400">還原只會取代你負責的專案，其他專案不受影響。</p>
  </div>`;
}

const CLOUD_ACTIONS = {
  "cloud-refresh": () => cloudRefresh(true),
  "cloud-renew": () => driveRun("登入中…", cloudRenew),
  "cloud-keep-mine": () => appConfirm("用你的版本取代雲端版本？\n別的地方對這個專案的修改會被蓋掉。", () => cloudSave([...cloud.conflicts]), { danger: true, okLabel: "用我的版本" }),
  "cloud-discard": () => appConfirm("改用雲端版本？\n你還沒儲存的修改會消失，無法復原。", () => driveRun("載入中…", cloudDiscard), { danger: true, okLabel: "放棄我的修改" }),
  "cloud-managers": el => cloudManagersForm(db.projects.find(p => p.id === el.dataset.id)),
  "cloud-creators": () => cloudCreatorsForm(),
  "cloud-people": () => cloudPeopleForm(),
};
["cloud-refresh", "cloud-renew", "cloud-keep-mine", "cloud-discard", "drive-copy-link"].forEach(a => SALES_ALLOWED.add(a));
document.addEventListener("click", e => {
  const b = e.target.closest("[data-login]");
  if (!b || cloud || !cloudMode()) return;
  if (b.dataset.login === "google") driveRun("登入中…", cloudLogin);
  if (b.dataset.login === "create") driveRun("處理中…", cloudCreate);
});
