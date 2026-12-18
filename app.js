// ---- 全域狀態 ----
let db = loadDB();
let view = { page: "home", projectId: null, tab: "items" };
let navHistory = [];

function navigateTo(patch) {
  const merged = { ...view, ...patch };
  if (!Object.keys(merged).every(k => merged[k] === view[k])) navHistory.push({ ...view });
  Object.assign(view, patch);
  render();
}
function goBack() {
  if (!navHistory.length) return;
  view = navHistory.pop();
  render();
}
// 只有管理者能存檔；業務帳號就算觸發了修改也不會寫入
// 網頁版的權限由 cloud.js 逐一專案檢查，沒有權限的修改不會存到雲端
function commit() { if (!cloud && !canEdit()) { render(); return; } db.viewerCopy = false; recordChanges(); saveDB(db); render(); }

// 使用者輸入的文字一律跳脫，避免被當成 HTML
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function currentProject() { return db.projects.find(p => p.id === view.projectId); }
function currentItem() { return currentProject()?.items.find(i => i.id === view.itemId); }

// ---- 馬達列 / PCB 列 ----
function isEscRow(it) { return it.part === "esc"; }
function modelRows(p) { return p.items.filter(it => !isEscRow(it)); }          // 每個型號一筆（馬達列）
function escRowOf(p, it) { return p.items.find(x => isEscRow(x) && x.parentId === it.id); }
function parentOf(p, it) { return isEscRow(it) ? p.items.find(x => x.id === it.parentId) || it : it; }
// 型號共用資料（規格、配置、數量、交期）記在馬達列
function itemInfo(p, it) { return parentOf(p, it); }
function itemName(it) { return isEscRow(it) ? `${it.model} PCB` : it.model; }
// ---- 再次送樣步驟（第 2 次送樣起）----
// 每一列的步驟 = 首次送樣步驟 p.steps ＋ 第 2 次起每次送樣的「設計變更、樣品測試…」（範本 p.repeatSteps × 該次輪數）
const CN_NUM = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];
function deliveryShort(k) { return `${CN_NUM[k] || k}次`; }
function repeatCount(it, k) { const c = (it.repeatRounds || {})[k]; return c === undefined ? 1 : c; }
function deliveryOrdinal(k) { return `第${CN_NUM[k] || k}次`; }
function repeatColumns(p, k, m) {
  const out = [];
  for (let j = 1; j <= m; j++) p.repeatSteps.forEach(t => out.push({
    id: repeatStepId(k, j, t.id), name: `${deliveryOrdinal(k - 1)}送樣後${t.name}${j > 1 ? j : ""}`, phase: t.phase, esc: false, cycle: null, repeat: { k, j, tpl: t.id },
  }));
  // 這一次送樣的樣品交付（不分輪，一次送樣一個）
  if (m > 0) out.push({ id: repeatDeliverId(k), name: `${deliveryOrdinal(k)}樣品交付`, phase: "deliver", esc: false, cycle: null, repeat: { k, j: 1, deliver: true } });
  return out;
}
function rowSteps(p, it) {
  const out = [...p.steps];
  for (let k = 2; k <= deliveryNo(parentOf(p, it)); k++) out.push(...repeatColumns(p, k, repeatCount(it, k)));
  return out;
}
// 同一組表格（同樣是第 no 次送樣）的欄位：每次送樣取這組裡最多的輪數
function groupColumns(p, rows, no) {
  const out = [...p.steps];
  for (let k = 2; k <= no; k++) out.push(...repeatColumns(p, k, Math.max(0, ...rows.map(it => repeatCount(it, k)))));
  return out;
}
function rowHasStep(p, it, s) { return !s.repeat || (s.repeat.k <= deliveryNo(parentOf(p, it)) && s.repeat.j <= repeatCount(it, s.repeat.k)); }
// 「設計變更」類的範本步驟（階段＝設計規劃）：馬達或 PCB 這次不用改時設為不適用，樣品測試照做
function isChangeTpl(t) { return t.phase === "design"; }
// 調整第 k 次送樣的輪數；馬達與 PCB 一起送樣，所以 PCB 列的輪數一律跟著馬達列
function setRepeatCount(p, it, k, n) {
  const motor = parentOf(p, it);
  [motor, escRowOf(p, motor)].filter(Boolean).forEach(row => {
    row.repeatRounds = row.repeatRounds || {};
    const old = row.repeatRounds[k] ?? 0;   // 還沒開始這一次送樣 = 0 輪（不能用預設值，否則新步驟不會寫入狀態）
    for (let j = n + 1; j <= old; j++) p.repeatSteps.forEach(t => { const id = repeatStepId(k, j, t.id); delete row.statuses[id]; if (row.schedule) delete row.schedule[id]; dropOwners(row, x => x === id); });
    // 新增的輪：設計變更沿用這一次第 1 輪的選擇（第 1 輪不用改，之後加的輪也預設不適用）
    for (let j = Math.max(old, 0) + 1; j <= n; j++) p.repeatSteps.forEach(t => {
      const first = row.statuses[repeatStepId(k, 1, t.id)];
      row.statuses[repeatStepId(k, j, t.id)] = j > 1 && isChangeTpl(t) && first === "不適用" ? "不適用" : "待處理";
    });
    row.repeatRounds[k] = n;
    if (n > 0 && !row.statuses[repeatDeliverId(k)]) row.statuses[repeatDeliverId(k)] = "待處理";
  });
  // 新增的輪：設計變更部位沿用第 1 輪
  for (let j = 2; j <= n; j++) p.repeatSteps.filter(isChangeTpl).forEach(t => {
    const first = (motor.changeParts || {})[repeatStepId(k, 1, t.id)], id = repeatStepId(k, j, t.id);
    if (first && !(motor.changeParts || {})[id]) motor.changeParts[id] = [...first];
  });
}
function changeRepeatCount(p, it, k, n) {
  if (n < 1) return;
  const lost = [];
  const rows = [parentOf(p, it), escRowOf(p, parentOf(p, it))].filter(Boolean);
  for (let j = n + 1; j <= repeatCount(it, k); j++) if (rows.some(row => p.repeatSteps.some(t => ["進行中", "已完成"].includes(row.statuses[repeatStepId(k, j, t.id)])))) lost.push(j);
  const run = () => { setRepeatCount(p, it, k, n); commit(); };
  if (lost.length) appConfirm(`型號 ${it.model} 第 ${k} 次送樣的第 ${lost.join("、")} 輪已有進度，確定改成 ${n} 輪？\n被移除那幾輪的狀態和排程日期會清除（馬達與 PCB 一起）。`, run, { danger: true, okLabel: "確定修改" });
  else run();
}
// 馬達與 PCB 一起交付：交付階段的步驟（狀態、日期）兩列同步
function partnerRow(p, it) { return isEscRow(it) ? p.items.find(x => x.id === it.parentId) : escRowOf(p, it); }
function isDeliverStep(p, it, stepId) { const s = rowSteps(p, it).find(x => x.id === stepId); return !!s && s.phase === "deliver"; }
function stepList(p, key) { return key === "repeat" ? p.repeatSteps : p.steps; }
function rowHasProgress(it) { return Object.values(it.statuses).some(v => v === "進行中" || v === "已完成"); }
// 步驟的「適用部件」改變後（PCB 勾選、階段改成交付…），把受影響的格子改成不適用 / 待處理
function reapplyStep(p, s, before) {
  p.items.forEach(it => {
    const now = stepAppliesToRow(p, it, s);
    if (before[it.id] !== now) it.statuses[s.id] = now ? "待處理" : "不適用";
  });
}
// 這一列要不要做這個步驟：PCB 列看 PCB 步驟＋測試＋交付；主列看型號勾了哪些項目
function stepAppliesToRow(p, it, s) {
  if (isEscRow(it)) return stepAppliesToPart(s, "esc");
  const mod = stepModule(s);
  if (!mod) return true;
  if (!configList(it.config).includes(mod)) return false;
  return mod !== "PCB" || !needsPcbRow(p, it.config);
}
function rowSnapshot(p, it) { return Object.fromEntries(p.steps.map(s => [s.id, stepAppliesToRow(p, it, s)])); }
function stepRowsSnapshot(p, s) { return Object.fromEntries(p.items.map(it => [it.id, stepAppliesToRow(p, it, s)])); }
// 主列的名稱：勾了哪些項目（PCB 另外一列時不算）
function rowLabel(p, it) {
  if (isEscRow(it)) return "PCB";
  const l = configList(it.config).filter(m => m !== "PCB" || !needsPcbRow(p, it.config));
  return l.join("＋") || "主體";
}
// 依配置建立或移除 PCB 列，並把主列適用的步驟改成待處理、不適用的改成不適用
// before = 改配置前每個步驟適不適用（新型號不用給，全部重新設定）
function syncEscRow(p, it, before) {
  p.steps.forEach(s => {
    const now = stepAppliesToRow(p, it, s);
    if (!before || before[s.id] !== now) it.statuses[s.id] = now && !(s.cycle && s.cycle.round >= 2) ? "待處理" : "不適用";
  });
  const child = escRowOf(p, it);
  if (needsPcbRow(p, it.config)) {
    if (!child) p.items.splice(p.items.indexOf(it) + 1, 0, newEscRow(it, defaultStatuses(p.steps, "esc")));
    else child.model = it.model;
  } else if (child) p.items = p.items.filter(x => x !== child);
}

// ---- 日期工具（甘特圖用，日期一律存成 YYYY-MM-DD） ----
const DAY_MS = 86400000;
function isoToDay(iso) { const [y, m, d] = iso.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY_MS); }
function dayToISO(day) { return new Date(day * DAY_MS).toISOString().slice(0, 10); }
function shortDate(iso) { const [, m, d] = iso.split("-"); return `${+m}/${+d}`; }
// ---- 步驟負責人 ----
// 存在 it.owners[步驟id]（子步驟用「步驟id~子步驟id」）；子步驟沒填就沿用所屬步驟的負責人
function stepOwner(it, id) { return (it.owners || {})[id] || ""; }
function effectiveOwner(it, id) { return stepOwner(it, id) || (id.includes("~") ? stepOwner(it, id.split("~")[0]) : ""); }
function setStepOwner(it, id, name) {
  it.owners = it.owners || {};
  if (name) it.owners[id] = name; else delete it.owners[id];
}
function dropOwners(it, match) { if (it.owners) Object.keys(it.owners).filter(match).forEach(id => delete it.owners[id]); }
// 輸入時的建議名單：這個專案已填過的負責人
function projectOwners(p) { return [...new Set(p.items.flatMap(it => Object.values(it.owners || {})))].sort((a, b) => a.localeCompare(b, "zh-Hant")); }
// 負責人下拉選單：這個專案填過的名字排前面，再來是其他專案的；最後一項可以輸入新名字
const OWNER_NEW = " +";   // 名字會去掉前後空白，不會和這個值重複
function ownerSelect(p, it, id, stepName, cls) {
  const cur = stepOwner(it, id), inherited = id.includes("~") ? stepOwner(it, id.split("~")[0]) : "";
  const here = projectOwners(p), others = [...new Set(db.projects.filter(x => x !== p).flatMap(projectOwners))].filter(n => !here.includes(n));
  const team = (cloud ? cloudPeople().map(x => x.name) : []).filter(n => !here.includes(n) && !others.includes(n));   // 同事名單裡的名字
  const opt = n => `<option value="${esc(n)}" ${n === cur ? "selected" : ""}>${esc(n)}</option>`;
  return `<select data-change="owner" data-step="${id}" aria-label="${esc(stepName)} 負責人" title="${esc(cur || (inherited ? `沒填，沿用步驟負責人：${inherited}` : "選擇負責人"))}" class="${cls} ${cur ? "" : "text-slate-400"}">
    <option value="">${inherited ? `沿用：${esc(inherited)}` : "未指定"}</option>
    <option value="${OWNER_NEW}">＋ 輸入新名字…</option>
    ${here.length ? `<optgroup label="這個專案">${here.map(opt).join("")}</optgroup>` : ""}
    ${others.length ? `<optgroup label="其他專案">${others.map(opt).join("")}</optgroup>` : ""}
    ${team.length ? `<optgroup label="同事名單">${team.map(opt).join("")}</optgroup>` : ""}
  </select>`;
}
function stepSchedule(item, stepId) { return (item.schedule || {})[stepId] || {}; }
// 排程開始日到了：「待處理」自動改成「進行中」。
// 記住是依哪個開始日轉的（it.autoStarted），之後手動改回待處理不會再被轉；改了開始日則重新判斷
// ---- 子步驟 ----
// 子步驟的狀態與日期存在 it.statuses / it.schedule["步驟id~子步驟id"]；
// 有子步驟的步驟，狀態與日期由子步驟彙總（全部完成＝已完成、有開始＝進行中、全部不適用＝不適用）
function subKey(s, sub) { return `${s.id}~${sub.id}`; }
function stepSubs(it, s) { return s.subs && s.subs.length && !s.repeat && (stepAppliesToPart(s, isEscRow(it) ? "esc" : "motor") || (s.esc && !isEscRow(it) && it.statuses[s.id] !== "不適用")) ? s.subs : []; }
function rollupStatus(vals) {
  const app = vals.filter(v => v !== "不適用");
  if (!app.length) return "不適用";
  if (app.every(v => v === "已完成")) return "已完成";
  if (app.some(v => v === "進行中" || v === "已完成")) return "進行中";
  return "待處理";
}
// 要追蹤的 id：有子步驟的步驟換成它的子步驟
function trackIds(p, it) {
  return rowSteps(p, it).flatMap(s => { const subs = stepSubs(it, s); return subs.length ? subs.map(sub => subKey(s, sub)) : [s.id]; });
}
function syncSubSteps(p, it) {
  let changed = false;
  p.steps.forEach(s => {
    const subs = stepSubs(it, s);
    if (!subs.length) return;
    const parent = it.statuses[s.id] || "待處理";
    subs.forEach((sub, i) => {
      const k = subKey(s, sub);
      if (it.statuses[k]) return;
      // 新加的子步驟：沿用步驟原本的狀態（進行中 → 第一個子步驟進行中）
      it.statuses[k] = parent === "已完成" || parent === "不適用" ? parent : parent === "進行中" && i === 0 ? "進行中" : "待處理";
      changed = true;
    });
    const st = rollupStatus(subs.map(sub => it.statuses[subKey(s, sub)]));
    if (it.statuses[s.id] !== st) { it.statuses[s.id] = st; changed = true; }
    const ds = subs.map(sub => stepSchedule(it, subKey(s, sub)));
    const starts = ds.map(d => d.start).filter(Boolean).sort(), ends = ds.map(d => d.end).filter(Boolean).sort();
    if (starts.length || ends.length) {
      const nv = {};
      if (starts.length) nv.start = starts[0];
      if (ends.length) nv.end = ends[ends.length - 1];
      it.schedule = it.schedule || {};
      if (JSON.stringify(it.schedule[s.id] || {}) !== JSON.stringify(nv)) { it.schedule[s.id] = nv; changed = true; }
    }
  });
  return changed;
}
function autoStartSteps() {
  const today = todayISO();
  let changed = false;
  db.projects.forEach(p => p.items.forEach(it => {
    if (syncSubSteps(p, it)) changed = true;
    trackIds(p, it).forEach(id => {
      const { start } = stepSchedule(it, id);
      if (!start || start > today) return;
      it.autoStarted = it.autoStarted || {};
      if (it.autoStarted[id] === start) return;
      it.autoStarted[id] = start;
      if ((it.statuses[id] || "待處理") === "待處理") it.statuses[id] = "進行中";
      changed = true;
    });
    if (syncSubSteps(p, it)) changed = true;
  }));
  if (changed) saveDB(db);
  return changed;
}
// 逾期：有填結束日、已過今天、狀態不是已完成／不適用（回傳逾期天數，0 = 沒逾期）
function stepOverdueDays(it, s) {
  const subs = stepSubs(it, s);
  if (subs.length) return Math.max(0, ...subs.map(sub => stepOverdueDays(it, { id: subKey(s, sub) })));
  const st = it.statuses[s.id] || "待處理";
  if (st === "已完成" || st === "不適用") return 0;
  const { end } = stepSchedule(it, s.id);
  if (!end) return 0;
  const d = isoToDay(todayISO()) - isoToDay(end);
  return d > 0 ? d : 0;
}
function itemOverdueSteps(p, it) {
  return rowSteps(p, it).flatMap(s => {
    const subs = stepSubs(it, s);
    const list = subs.length ? subs.map(sub => ({ id: subKey(s, sub), name: `${s.name}・${sub.name}` })) : [{ id: s.id, name: s.name }];
    return list.map(x => ({ s: x, days: stepOverdueDays(it, x), end: stepSchedule(it, x.id).end }));
  }).filter(r => r.days > 0);
}
// 預計交期已過但還沒全部完成（PCB 列看馬達的交期）
function itemDueOverdueDays(p, it) {
  const iso = parseDueDate(itemInfo(p, it).due);
  if (!iso || itemProgress(p, it) >= 1) return 0;
  const d = isoToDay(todayISO()) - isoToDay(iso);
  return d > 0 ? d : 0;
}
function pct(n) { return (Math.round(n * 1000) / 10).toFixed(1) + "%"; }

// ---- 進度計算 ----
// 完成度 = 已完成步驟 ÷ 適用步驟（「不適用」不計入；「進行中」算未完成），與原本試算表算法相同
function applicableSteps(project, item) { return rowSteps(project, item).filter(s => item.statuses[s.id] !== "不適用"); }
function itemProgress(project, item) {
  const steps = applicableSteps(project, item);
  if (!steps.length) return 0;
  return steps.filter(s => item.statuses[s.id] === "已完成").length / steps.length;
}
// 目前階段：第一個還沒完成的適用步驟屬於哪個階段；全部完成就是 done
function itemPhase(project, item) {
  const next = applicableSteps(project, item).find(s => item.statuses[s.id] !== "已完成");
  return next ? next.phase : "done";
}
const PHASE_STAGE_LABEL = { design: "設計規劃中", build: "樣品製作中", test: "測試驗證中", deliver: "樣品交付中", done: "全部完成" };
function itemStageLabel(project, item) { return item.stage || PHASE_STAGE_LABEL[itemPhase(project, item)]; }
function itemNextStep(project, item) {
  const next = applicableSteps(project, item).find(s => item.statuses[s.id] !== "已完成");
  if (!next) return "";
  const sub = stepSubs(item, next).find(x => !["已完成", "不適用"].includes(item.statuses[subKey(next, x)]));
  return sub ? `${next.name}・${sub.name}（${item.statuses[subKey(next, sub)]}）` : `${next.name}（${item.statuses[next.id]}）`;
}
function projectProgress(project) {
  if (!project.items.length) return 0;
  return project.items.reduce((s, it) => s + itemProgress(project, it), 0) / project.items.length;
}
function projectQty(project) { return modelRows(project).reduce((s, it) => s + (Number(it.qty) || 0), 0); }
function phaseCounts(project) {
  const counts = { design: 0, build: 0, test: 0, deliver: 0, done: 0 };
  project.items.forEach(it => counts[itemPhase(project, it)]++);
  return counts;
}

// ---- 顏色 ----
const STEP_STATUS_CLASS = {
  "待處理": "bg-slate-100 text-slate-600",
  "進行中": "bg-blue-100 text-blue-700 font-medium",
  "已完成": "bg-emerald-500 text-white font-medium",
  "不適用": "bg-gray-200 text-gray-400",
};
const PHASE_CLASS = { design: "bg-sky-100 text-sky-700", build: "bg-amber-100 text-amber-700", test: "bg-indigo-100 text-indigo-700", deliver: "bg-teal-100 text-teal-700", done: "bg-emerald-500 text-white" };
function progressBar(ratio, height = "h-2") {
  const color = ratio >= 1 ? "bg-emerald-500" : ratio >= 0.5 ? "bg-blue-500" : ratio > 0 ? "bg-amber-400" : "bg-slate-300";
  return `<div class="w-full bg-slate-200 rounded-full ${height} overflow-hidden"><div class="${color} ${height} rounded-full" style="width:${Math.min(100, ratio * 100)}%"></div></div>`;
}

// ---- 渲染入口（保留捲動位置，改狀態時畫面不會跳回最上面） ----
function render() {
  autoStartSteps();
  changeSnapshot();
  if (!currentUser()) { document.getElementById("app").innerHTML = renderLogin(); return; }
  if (cloud && view.page === "accounts" && !cloud.owner) view = { page: "home", projectId: null, tab: "items" };
  if (isSales() && !["home", "project", "item", "help"].includes(view.page)) view = { page: "home", projectId: null, tab: "items" };
  const main = document.querySelector("main");
  const mainTop = main ? main.scrollTop : 0;
  const lefts = [...document.querySelectorAll("[data-keep-scroll]")].map(el => [el.dataset.keepScroll, el.scrollLeft]);
  if ((view.page === "project" || view.page === "item") && !currentProject()) view = { page: "home", projectId: null, tab: "items" };
  if (view.page === "item" && !currentItem()) view = { page: "project", projectId: view.projectId, tab: "items" };
  document.getElementById("app").innerHTML = renderLayout();
  const newMain = document.querySelector("main");
  if (newMain) newMain.scrollTop = mainTop;
  lefts.forEach(([k, v]) => { const el = document.querySelector(`[data-keep-scroll="${k}"]`); if (el) el.scrollLeft = v; });
}

// 選單項目：固定寬的圖示欄 + 展開後才出現的文字
const NAV_ICON = "w-14 shrink-0 text-center";
// 選單是否固定展開（個人偏好，存在這台電腦的瀏覽器）
const NAV_PIN_KEY = "project_mgmt_nav_pinned";
let navPinned = false;
try { navPinned = localStorage.getItem(NAV_PIN_KEY) === "1"; } catch (e) { /* 無法讀取就用預設收合 */ }
function setNavPinned(v) {
  navPinned = v;
  try { localStorage.setItem(NAV_PIN_KEY, v ? "1" : "0"); } catch (e) { /* 存不了也不影響使用 */ }
  render();
}
let NAV_LABEL = "";
function navLabelClass() {
  return `min-w-0 flex-1 pr-3 whitespace-nowrap transition-opacity duration-150 ${navPinned ? "" : "opacity-0 group-hover:opacity-100"}`;
}
function navItem(icon, label, attrs, active) {
  return `<button ${attrs} class="w-full flex items-center py-2 text-left hover:bg-slate-700 ${active ? "bg-slate-700 border-l-2 border-sky-400" : "border-l-2 border-transparent"}">
    <span class="${NAV_ICON} -ml-0.5">${icon}</span><span class="${NAV_LABEL}">${label}</span></button>`;
}
function renderLayout() {
  NAV_LABEL = navLabelClass();
  return `
  <div class="h-screen flex overflow-hidden">
    <!-- 收合式選單：平常只顯示圖示，滑鼠移過去才展開（浮在內容上方，不會擠壓右邊） -->
    <div class="${navPinned ? "w-56" : "w-14"} shrink-0 relative transition-[width] duration-200">
      <aside class="group absolute inset-y-0 left-0 z-40 ${navPinned ? "w-56" : "w-14 hover:w-56 hover:shadow-2xl"} transition-[width] duration-200 bg-slate-800 text-slate-100 flex flex-col overflow-x-hidden overflow-y-auto">
        <div class="flex items-center h-14 border-b border-slate-700 shrink-0">
          <span class="${NAV_ICON} text-lg">📋</span>
          <div class="${NAV_LABEL}"><div class="font-bold text-base">專案管理系統</div><div class="text-xs text-slate-400">專案建立與進度追蹤</div></div>
        </div>
        <nav class="flex-1 py-2 space-y-1 text-sm">
          ${navItem("🏠", "專案總覽", `data-action="nav" data-page="home"`, view.page === "home")}
          <div class="h-5 flex items-center"><span class="${NAV_LABEL} pl-4 text-xs text-slate-400">專案</span></div>
          ${db.projects.map(p => navItem("📁", `<div class="truncate">${esc(p.name)}</div><div class="text-xs text-slate-400">${pct(projectProgress(p))}</div>`,
            `data-action="open-project" data-id="${p.id}" title="${esc(p.name)}（${pct(projectProgress(p))}）"`, (view.page === "project" || view.page === "item") && view.projectId === p.id)).join("")
            || `<p class="${NAV_LABEL} pl-4 text-xs text-slate-500">尚無專案</p>`}
          ${canCreateProject() ? navItem("＋", `<span class="text-slate-300">新增專案</span>`, `data-action="new-project" title="新增專案"`, false) : ""}
          <div class="border-t border-slate-700 my-2 mx-2"></div>
          ${(cloud ? cloud.owner || managesAny() : canEdit()) ? navItem("💾", "資料備份", `data-action="nav" data-page="backup" title="資料備份"`, view.page === "backup") : ""}
          ${canAddProject() ? navItem(cloud ? "👥" : "🔐", cloud ? "專案負責人" : "登入設定", `data-action="nav" data-page="accounts" title="${cloud ? "專案負責人" : "登入設定"}"`, view.page === "accounts") : ""}
          ${navItem("📖", "操作說明", `data-action="nav" data-page="help" title="操作說明"`, view.page === "help")}
        </nav>
        <div class="border-t border-slate-700 py-2 shrink-0 text-sm">
          <div class="flex items-center py-1.5" title="${esc(currentUser().name)}（${ROLE_LABEL[currentUser().role]}）">
            <span class="${NAV_ICON} -ml-0.5">${isSales() ? "💼" : "👤"}</span>
            <div class="${NAV_LABEL}"><div class="truncate">${esc(currentUser().name)}</div><div class="text-xs text-slate-400">${ROLE_LABEL[currentUser().role]}</div></div>
          </div>
          ${navItem("🚪", "登出", `data-action="logout" title="登出"`, false)}
          ${navItem(navPinned ? "📌" : "📍", navPinned ? "取消固定（改回收合）" : "固定展開選單", `data-action="toggle-nav-pin" title="${navPinned ? "取消固定，選單改回收合" : "固定展開選單"}"`, false)}
        </div>
      </aside>
    </div>
    <main class="flex-1 min-w-0 p-3 sm:p-5 overflow-auto">
      <div class="flex items-center justify-between mb-4 gap-4">
        <button data-action="back" class="border rounded-xl px-3 py-2 text-sm text-slate-600 hover:bg-slate-100 ${navHistory.length ? "" : "invisible"}">← 上一頁</button>
        <h2 class="text-lg font-bold text-slate-800 truncate">${esc(pageTitle())}</h2>
      </div>
      ${cloud ? `<div class="flex flex-wrap items-center gap-2 mb-4"><div id="cloud-status">${cloudStatusHTML()}</div>${isSales() ? cloudReadonlyNote() : ""}</div>` : isSales() ? `<div class="text-xs text-teal-700 bg-teal-50 border border-teal-100 rounded-lg px-3 py-1.5 mb-4 inline-block">💼 業務檢視（唯讀）：資料由工程更新，這裡只能查看。</div>` : ""}
      ${renderPage()}
    </main>
  </div>`;
}

function pageTitle() {
  if (view.page === "project") return currentProject()?.name || "";
  if (view.page === "item") return `${currentProject()?.name || ""}　›　型號 ${currentItem() ? itemName(currentItem()) : ""}`;
  return { home: isSales() ? "樣品進度總覽" : "專案總覽", backup: "資料備份與還原", help: "操作說明", accounts: cloud ? "專案負責人" : "登入設定" }[view.page] || "";
}
function renderPage() {
  if (isSales()) {
    switch (view.page) {
      case "project": return renderSalesProject();
      case "item": return renderSalesItem();
      case "help": return renderSalesHelp();
      default: return renderSalesHome();
    }
  }
  switch (view.page) {
    case "accounts": return renderAccounts();
    case "project": return renderProject();
    case "item": return renderItemDetail();
    case "backup": return renderBackup();
    case "help": return renderHelp();
    default: return renderHome();
  }
}

// ---- 專案總覽 ----
function renderHome() {
  const all = db.projects;
  const avg = all.length ? all.reduce((s, p) => s + projectProgress(p), 0) / all.length : 0;
  return `
  <div class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
    ${statCard("專案數", `${all.length} 個`)}
    ${statCard("追蹤型號", `${all.reduce((s, p) => s + modelRows(p).length, 0)} 款`)}
    ${statCard("需求總量", `${all.reduce((s, p) => s + projectQty(p), 0)} pcs`)}
    ${statCard("平均完成度", pct(avg))}
  </div>
  <div class="flex justify-end mb-4 ${canCreateProject() ? "" : "hidden"}">
    <button data-action="new-project" class="bg-slate-800 text-white rounded-xl px-4 py-2 text-sm font-medium hover:bg-slate-700">➕ 新增專案</button>
  </div>
  <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
    ${all.map(p => {
      const ratio = projectProgress(p);
      const counts = phaseCounts(p);
      return `
      <div class="bg-white rounded-xl shadow-sm p-5 hover:shadow-md transition cursor-pointer" data-action="open-project" data-id="${p.id}">
        <div class="flex items-start justify-between gap-3">
          <div class="min-w-0">
            <h3 class="font-semibold text-slate-800 truncate">${esc(p.name)}</h3>
            ${cloud ? `<span class="inline-block mt-1 px-2 py-0.5 rounded-full text-[11px] ${managesProject(p) ? "bg-emerald-100 text-emerald-700" : "bg-slate-100 text-slate-500"}">${managesProject(p) ? "✏ 你負責" : "👀 只能查看"}</span>` : ""}
            <p class="text-xs text-slate-500 mt-1 line-clamp-2">${esc(p.description) || "（無說明）"}</p>
          </div>
          <span class="text-2xl font-bold text-slate-700 shrink-0">${pct(ratio)}</span>
        </div>
        <div class="mt-3">${progressBar(ratio, "h-2.5")}</div>
        <div class="flex flex-wrap gap-1.5 mt-3 text-xs">
          ${PHASES.map(ph => counts[ph.key] ? `<span class="px-2 py-0.5 rounded-full ${PHASE_CLASS[ph.key]}">${ph.label} ${counts[ph.key]}</span>` : "").join("")}
          ${counts.done ? `<span class="px-2 py-0.5 rounded-full ${PHASE_CLASS.done}">完成 ${counts.done}</span>` : ""}
        </div>
        <div class="text-xs text-slate-500 mt-3">${modelRows(p).length} 款（${p.items.length} 列進度）· ${projectQty(p)} pcs · ${p.steps.length} 個步驟</div>
      </div>`;
    }).join("") || `<div class="bg-white rounded-xl p-8 text-center text-slate-400 text-sm col-span-full">尚無專案，按「新增專案」開始，或到「資料備份」匯入備份檔。</div>`}
  </div>`;
}
function statCard(label, value, sub = "") {
  return `<div class="bg-white rounded-xl shadow-sm p-2 sm:p-4 text-center">
    <div class="text-xs text-slate-500">${label}</div>
    <div class="text-lg sm:text-2xl font-bold text-slate-800 mt-1">${value}</div>
    ${sub ? `<div class="text-xs text-slate-400 mt-0.5">${sub}</div>` : ""}
  </div>`;
}

// ---- 專案頁 ----
function renderProject() {
  const p = currentProject();
  const counts = phaseCounts(p);
  const escCount = p.items.filter(isEscRow).length;
  const tabs = [["items", "📊 進度主表"], ["steps", "⚙ 步驟設定"]];
  return `
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4 flex flex-wrap items-center justify-between gap-3">
    <div class="text-sm text-slate-600">
      ${esc(p.description) || "（無說明）"}
      ${p.baseDate ? `<span class="text-slate-400 ml-2">｜專案基準日：${esc(p.baseDate)}</span>` : ""}
    </div>
    <div class="flex flex-wrap gap-2">
      <button data-action="edit-project" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">✏ 編輯專案</button>
      <button data-action="export-csv" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">⬇ 匯出 CSV</button>
      <button data-action="delete-project" ${canAddProject() ? "" : "hidden"} class="border border-rose-200 text-rose-600 rounded-lg px-3 py-1.5 text-sm hover:bg-rose-50">🗑 刪除專案</button>
    </div>
  </div>
  <div class="grid grid-cols-2 min-[360px]:grid-cols-3 xl:grid-cols-6 gap-2 sm:gap-3 mb-4">
    ${statCard("樣品需求總量", `${projectQty(p)} pcs`, `${modelRows(p).length} 款`)}
    ${statCard("設計規劃階段", `${counts.design} 項`)}
    ${statCard("樣品製作階段", `${counts.build} 項`)}
    ${statCard("測試驗證階段", `${counts.test} 項`)}
    ${statCard("交付中 / 已完成", `${counts.deliver} / ${counts.done} 項`)}
    <div class="bg-white rounded-xl shadow-sm p-2 sm:p-4 text-center">
      <div class="text-xs text-slate-500">全案平均完成度</div>
      <div class="text-lg sm:text-2xl font-bold text-slate-800 mt-1">${pct(projectProgress(p))}</div>
      <div class="mt-2">${progressBar(projectProgress(p))}</div>
    </div>
  </div>
  ${view.tab === "steps" ? "" : renderChangeLog(p)}
  <p class="text-xs text-slate-500 mb-3 ${phoneGantt() ? "hidden" : ""}">階段統計以「列」計算：馬達與 PCB 各算一項${escCount ? `（含 PCB 的型號 ${escCount} 款）` : ""}；全案平均完成度 = 所有列完成度的平均。</p>
  <div class="flex gap-1 border-b mb-4">
    ${tabs.map(([k, label]) => `<button data-action="tab" data-tab="${k}" class="px-4 py-2 text-sm -mb-px border-b-2 ${view.tab === k ? "border-slate-800 font-semibold text-slate-800" : "border-transparent text-slate-500 hover:text-slate-700"}">${label}</button>`).join("")}
  </div>
  ${view.tab === "steps" ? renderSteps(p) : renderItems(p)}`;
}

function projectOverdueList(p) {
  const list = [];
  p.items.forEach(it => {
    const name = `${it.model}${isEscRow(it) ? " PCB" : ""}`;
    itemOverdueSteps(p, it).forEach(r => list.push({ it, name, what: r.s.name, owner: effectiveOwner(it, r.s.id), end: r.end, days: r.days }));
    if (!isEscRow(it)) { const d = itemDueOverdueDays(p, it); if (d) list.push({ it, name, what: "預計交期", end: parseDueDate(itemInfo(p, it).due), days: d, due: true }); }
  });
  return list.sort((a, b) => b.days - a.days);
}
function renderOverdue(p) {
  const list = projectOverdueList(p);
  if (!list.length) return "";
  const few = phoneGantt() && list.length > 4;   // 手機先列最久的 3 項，主表才不會被推到很下面
  const shown = few && !overdueAll ? list.slice(0, 3) : list;
  return `
  <div class="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 mb-4">
    <div class="font-semibold text-rose-700 text-sm mb-2">⚠ 逾期項目（${list.length}）</div>
    <div class="flex flex-wrap gap-2">
      ${shown.map(r => `<button data-action="open-item" data-id="${r.it.id}" class="text-left bg-white border border-rose-200 rounded-lg px-3 py-1.5 text-xs hover:bg-rose-100" title="查看明細與甘特圖">
        <span class="font-bold text-slate-800">${esc(r.name)}</span>
        <span class="text-slate-600">・${esc(r.what)}</span>
        <span class="text-slate-400">（${r.due ? "交期" : "預計完成"} ${shortDate(r.end)}）</span>
        <span class="text-rose-600 font-semibold">逾期 ${r.days} 天</span>${r.owner ? `
        <span class="text-slate-600">👤 ${esc(r.owner)}</span>` : ""}
      </button>`).join("")}
      ${few ? `<button data-action="overdue-all" class="w-full py-2 text-sm font-medium text-rose-700">${overdueAll ? "收合 ▴" : `顯示全部 ${list.length} 項 ▾`}</button>` : ""}
    </div>
  </div>`;
}
function renderItems(p) {
  const groups = deliveryGroups(p);
  return `
  ${renderOverdue(p)}
  <div class="flex justify-between items-center gap-3 mb-3">
    <p class="text-xs text-slate-500">${phoneGantt() ? "點型號展開，可以直接改步驟狀態。" : `直接點表格中的狀態即可修改；點型號可查看明細與甘特圖。有 PCB 的型號分成馬達、PCB 兩列，各自追蹤測試驗證；第 2 次以上送樣的型號另外列成一組表格。完成度 = 已完成 ÷ 適用步驟（「不適用」不計）。`}</p>
    <div class="flex gap-2 shrink-0">
      <button data-action="add-item" class="bg-slate-800 text-white rounded-lg px-3 py-1.5 text-sm hover:bg-slate-700">➕ 新增型號</button>
    </div>
  </div>
  ${groups.length ? groups.map(g => `
  ${groups.length > 1 || g.no > 1 ? `<h3 class="flex items-center gap-2 font-semibold text-slate-700 mt-5 mb-2">
    <span class="px-2 py-0.5 rounded-full text-xs ${g.no > 1 ? "bg-orange-100 text-orange-700" : "bg-slate-200 text-slate-700"}">第 ${g.no} 次送樣</span>
    <span class="text-sm">${g.no > 1 ? "客戶反饋後再次送樣的型號" : "首次送樣的型號"}</span>
    <span class="text-xs font-normal text-slate-400">${g.rows.filter(it => !isEscRow(it)).length} 款</span></h3>` : ""}
  ${itemsTable(p, g.rows, g.no)}`).join("") : itemsTable(p, [], 1)}`;
}
// 依「目前第幾次送樣」分組；PCB 列跟著自己的馬達列
function deliveryGroups(p) {
  const map = new Map();
  p.items.forEach(it => {
    const no = deliveryNo(parentOf(p, it));
    if (!map.has(no)) map.set(no, []);
    map.get(no).push(it);
  });
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([no, rows]) => ({ no, rows }));
}
function itemsTable(p, rows, key) {
  if (phoneGantt()) return phoneItems(p, rows, key);
  const th = "px-2 py-2 font-medium whitespace-nowrap";
  const models = rows.filter(it => !isEscRow(it));
  const steps = key > 1 ? groupColumns(p, rows, key) : p.steps;
  const totals = steps.map(s => {
    const vals = rows.filter(it => rowHasStep(p, it, s)).map(it => it.statuses[s.id]);
    const done = vals.filter(v => v === "已完成").length;
    const applicable = vals.filter(v => v !== "不適用").length;
    return applicable ? `${done} / ${applicable} 完成` : "不適用";
  });
  return `
  <div class="bg-white rounded-xl shadow-sm overflow-x-auto" data-keep-scroll="items-${key}">
    <table class="text-sm w-full">
      <thead class="bg-slate-700 text-white text-xs">
        <tr>
          <th class="${th} sticky-col bg-slate-700">型號</th>
          <th class="${th}">部件</th>
          <th class="${th}">數量</th>
          <th class="${th}">預計交期</th>
          ${steps.map(s => `<th class="px-2 py-2 font-medium whitespace-normal break-words leading-tight min-w-[6rem] max-w-[7rem] ${s.repeat ? "bg-orange-800/60" : s.esc ? "bg-fuchsia-900/40" : ""}" title="${s.repeat ? `第 ${s.repeat.k} 次送樣` : esc(PHASES.find(x => x.key === s.phase)?.label || "")}">${esc(s.name)}</th>`).join("")}
          <th class="${th} min-w-[120px]">完成度</th>
          <th class="${th}">目前階段</th>
          <th class="${th} min-w-[240px]">詳細備註</th>
          <th class="${th}"></th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(it => {
          const ratio = itemProgress(p, it);
          const escRow = isEscRow(it), info = itemInfo(p, it);
          return `
          <tr class="${escRow ? "border-b bg-violet-50/40 hover:bg-violet-50" : `hover:bg-slate-50 ${escRowOf(p, it) ? "border-b border-dashed" : "border-b"}`}">
            <td class="px-2 py-2 font-bold text-center sticky-col ${escRow ? "bg-violet-50" : "bg-white"}">${escRow
              ? `<button data-action="open-item" data-id="${it.id}" class="text-violet-700 hover:underline text-xs whitespace-nowrap" title="查看 PCB 明細與甘特圖"><span class="text-slate-400">↳</span> ${esc(it.model)} PCB</button>`
              : `<button data-action="open-item" data-id="${it.id}" class="text-blue-700 hover:underline" title="查看明細與甘特圖">${esc(it.model)}</button>`}${itemOverdueSteps(p, it).length
              ? `<div class="mt-0.5"><span class="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-rose-100 text-rose-700 whitespace-nowrap" title="${esc(itemOverdueSteps(p, it).map(r => `${r.s.name}（逾期 ${r.days} 天）`).join("、"))}">⚠ ${itemOverdueSteps(p, it).length} 項逾期</span></div>` : ""}</td>
            <td class="px-2 py-2 text-center whitespace-nowrap"><span class="px-2 py-0.5 rounded-full text-xs ${escRow ? "bg-violet-100 text-violet-700" : "bg-slate-100 text-slate-600"}">${esc(rowLabel(p, it))}</span></td>
            <td class="px-2 py-2 text-right ${escRow ? "text-slate-400" : ""}">${esc(info.qty)}</td>
            <td class="px-2 py-2 text-center whitespace-nowrap ${escRow ? "text-slate-400" : itemDueOverdueDays(p, it) ? "text-rose-600 font-semibold" : ""}">${esc(info.due)}${!escRow && itemDueOverdueDays(p, it) ? `<div class="text-[10px]">逾期 ${itemDueOverdueDays(p, it)} 天</div>` : ""}</td>
            ${steps.map(s => {
              if (!rowHasStep(p, it, s)) return `<td class="px-1 py-1 text-center text-slate-300 text-xs">—</td>`;
              const v = it.statuses[s.id] || "待處理";
              const late = stepOverdueDays(it, s);
              const subs = stepSubs(it, s);
              const owner = stepOwner(it, s.id);
              const ownerTag = owner ? `<div class="w-20 text-[10px] text-slate-500 text-center leading-tight mt-0.5 truncate" title="負責人：${esc(owner)}">👤 ${esc(owner)}</div>` : "";
              if (subs.length) {
                const sv = subs.map(sub => it.statuses[subKey(s, sub)] || "待處理");
                return `<td class="px-1 py-1 ${late ? "bg-rose-50" : ""}" title="${esc(subs.map((sub, i) => `${sub.name}：${sv[i]}`).join("\n"))}${late ? `\n已逾期 ${late} 天` : ""}\n（由子步驟彙總，點一下到型號頁修改）">
                  <button data-action="open-item" data-id="${it.id}" class="block w-20 rounded px-1 py-1 text-xs text-center ${STEP_STATUS_CLASS[v]} ${late ? "ring-2 ring-rose-500" : ""}">${v}</button>
                  <div class="text-[10px] text-slate-500 text-center leading-tight mt-0.5">子步驟 ${sv.filter(x => x === "已完成").length}/${sv.filter(x => x !== "不適用").length}</div>
                  ${late ? `<div class="text-[10px] text-rose-600 font-semibold text-center leading-tight">逾期 ${late} 天</div>` : ""}${ownerTag}</td>`;
              }
              return `<td class="px-1 py-1 ${late ? "bg-rose-50" : ""}" ${late ? `title="預計 ${stepSchedule(it, s.id).end} 完成，已逾期 ${late} 天"` : ""}><select data-change="status" data-item="${it.id}" data-step="${s.id}" class="status-select w-20 rounded px-1 py-1 text-xs ${STEP_STATUS_CLASS[v]} ${late ? "ring-2 ring-rose-500" : ""}">${STEP_STATUSES.map(o => `<option ${o === v ? "selected" : ""}>${o}</option>`).join("")}</select>${late ? `<div class="text-[10px] text-rose-600 font-semibold text-center leading-tight mt-0.5">逾期 ${late} 天</div>` : ""}${ownerTag}</td>`;
            }).join("")}
            <td class="px-2 py-2"><div class="text-xs font-semibold text-right mb-1">${pct(ratio)}</div>${progressBar(ratio)}</td>
            <td class="px-2 py-2 whitespace-nowrap">
              <span class="px-2 py-0.5 rounded-full text-xs ${PHASE_CLASS[itemPhase(p, it)]}">${esc(itemStageLabel(p, it))}</span>
              ${itemNextStep(p, it) ? `<div class="text-[11px] text-slate-400 mt-1">下一步：${esc(itemNextStep(p, it))}</div>` : ""}
            </td>
            <td class="px-2 py-2 text-xs text-slate-600">${esc(it.note)}</td>
            <td class="px-2 py-2 whitespace-nowrap">
              <button data-action="edit-item" data-id="${it.id}" class="text-slate-400 hover:text-blue-600 px-1" title="編輯">✏</button>
              ${escRow ? `<span class="inline-block w-6"></span>` : `<button data-action="delete-item" data-id="${it.id}" class="text-slate-400 hover:text-rose-600 px-1" title="刪除">🗑</button>`}
            </td>
          </tr>`;
        }).join("") || `<tr><td colspan="${steps.length + 8}" class="text-center text-slate-400 py-8">尚無型號，按「新增型號」開始</td></tr>`}
      </tbody>
      ${rows.length ? `
      <tfoot class="bg-slate-100 text-xs font-semibold">
        <tr>
          <td class="px-2 py-2 text-center sticky-col bg-slate-100">合計</td>
          <td class="px-2 py-2 text-center whitespace-nowrap">共 ${models.length} 款（${rows.filter(isEscRow).length} 款含 PCB）</td>
          <td class="px-2 py-2 text-right">${models.reduce((n, it) => n + (Number(it.qty) || 0), 0)}</td>
          <td></td>
          ${totals.map(t => `<td class="px-1 py-2 text-center whitespace-nowrap text-slate-600">${t}</td>`).join("")}
          <td class="px-2 py-2 text-right">${pct(rows.reduce((n, it) => n + itemProgress(p, it), 0) / rows.length)}</td>
          <td colspan="3"></td>
        </tr>
      </tfoot>` : ""}
    </table>
  </div>`;
}

// ---- 測試輪次（設計變更＋樣品測試，每款可以有不同次數） ----
function cycleSteps(p) { return p.steps.filter(s => s.cycle); }
function maxRound(p) { return Math.max(-1, ...cycleSteps(p).map(s => s.cycle.round)); }
function roundSteps(p, r) { return p.steps.filter(s => s.cycle && s.cycle.round === r); }
// 這一款目前用到第幾輪（該輪有任一步驟不是「不適用」）；-1 表示沒有測試步驟
function itemLastRound(p, it) {
  return Math.max(-1, ...cycleSteps(p).filter(s => it.statuses[s.id] !== "不適用").map(s => s.cycle.round));
}
function roundLabel(r) { return r < 0 ? "無測試" : r === 0 ? "T0" : `T${r}（設計變更 ${r} 次）`; }
// 測試驗證次數 = T0 起算的樣品測試次數，例如 2 次 = T0、T1
function itemTestCount(p, it) { return itemLastRound(p, it) + 1; }
function testCountLabel(n) { return n <= 0 ? "無" : `${n} 次（${Array.from({ length: n }, (_, i) => "T" + i).join("、")}）`; }
// 把某一款的測試驗證次數調成 n（最少 1 次 = 只有 T0）
function setItemTestCount(p, it, n) {
  n = Math.max(1, n);
  while (itemTestCount(p, it) < n) addRoundToItem(p, it);
  while (itemTestCount(p, it) > n) removeLastRoundFromItem(p, it);
}
// 減少到 n 次時，會被移除的輪次裡已有進度的輪次
function roundsWithProgress(p, it, n) {
  const out = [];
  for (let r = itemLastRound(p, it); r >= Math.max(1, n); r--) {
    if (roundSteps(p, r).some(s => ["進行中", "已完成"].includes(it.statuses[s.id]))) out.push(r);
  }
  return out;
}
function changeTestCount(p, it, n) {
  const lost = roundsWithProgress(p, it, n);
  const run = () => { setItemTestCount(p, it, n); commit(); };
  if (lost.length) appConfirm(`${itemName(it)} 的 ${lost.map(r => "T" + r).join("、")} 已有進度，確定把測試驗證次數改成 ${n} 次？\n被移除輪次的狀態和排程日期會清除。`, run, { danger: true, okLabel: "確定修改" });
  else run();
}

// 在專案新增下一輪的欄位，放在最後一個測試步驟之後；所有型號預設「不適用」，只有需要的型號才改成待處理
function createRound(p) {
  const r = Math.max(1, maxRound(p) + 1);
  const newSteps = ["change", "test"].map(kind => ({ id: uid("st"), name: cycleStepName(r, kind), phase: "test", esc: false, cycle: { round: r, kind } }));
  const lastCycle = p.steps.reduce((idx, s, i) => (s.cycle ? i : idx), -1);
  const firstDeliver = p.steps.findIndex(s => s.phase === "deliver");
  const at = lastCycle >= 0 ? lastCycle + 1 : firstDeliver >= 0 ? firstDeliver : p.steps.length;
  p.steps.splice(at, 0, ...newSteps);
  p.items.forEach(it => newSteps.forEach(s => { it.statuses[s.id] = "不適用"; }));
  return r;
}
// 這一款加一輪：用下一個輪次（專案還沒有這一輪就自動建立欄位）
function addRoundToItem(p, it) {
  const v = p;
  const r = Math.max(1, itemLastRound(v, it) + 1);
  while (maxRound(v) < r) createRound(v);
  roundSteps(v, r).forEach(s => { it.statuses[s.id] = "待處理"; });
  return r;
}
// 這一款移除最後一輪：改回不適用；第 2 輪以後的欄位若已沒有任何型號使用，就把欄位一起移除
function removeLastRoundFromItem(p, it) {
  const v = p;
  const r = itemLastRound(v, it);
  roundSteps(v, r).forEach(s => {
    it.statuses[s.id] = "不適用";
    if (it.schedule) delete it.schedule[s.id];
    dropOwners(it, x => x === s.id);
  });
  cleanupRounds(v);
}
// 第 2 輪以後的欄位若這一組已沒有任何型號使用，就把欄位移除（p 為步驟組）
function cleanupRounds(p) {
  for (let top = maxRound(p); top >= 2; top--) {
    const steps = roundSteps(p, top);
    if (p.items.some(x => steps.some(s => x.statuses[s.id] !== "不適用"))) break;
    const ids = new Set(steps.map(s => s.id));
    p.steps = p.steps.filter(s => !ids.has(s.id));
    p.items.forEach(x => ids.forEach(id => { delete x.statuses[id]; if (x.schedule) delete x.schedule[id]; dropOwners(x, o => o === id); }));
  }
}

function renderSteps(p) {
  return `
  <div class="max-w-3xl space-y-4">
    <p class="text-xs text-slate-500">步驟就是進度主表的欄位。「首次送樣步驟」是每個型號第 1 次送樣要跑的流程；客戶反饋後再次送樣時，會在後面接上「再次送樣步驟」（預設：設計變更、樣品測試），每次送樣可以跑幾輪在型號頁調整。「階段」決定每一款目前算在哪個階段；「所屬項目」決定哪些型號要做這個步驟：選「共用」每個型號都做，選某個項目則只有配置勾了該項目的型號要做（PCB 步驟在有 PCB 列的型號由 PCB 列做）。</p>
    ${renderStepList(p, "first")}
    ${renderStepList(p, "repeat")}
    <p class="text-xs text-slate-400">首次送樣（廠內測試）的測試輪次 = 一組「TN設計變更」＋「TN樣品測試」；每個型號的測試驗證次數請到型號頁調整。</p>
  </div>`;
}
function renderStepList(p, key) {
  const steps = stepList(p, key);
  const repeat = key === "repeat";
  const used = repeat ? modelRows(p).filter(it => deliveryNo(it) > 1).length : modelRows(p).length;
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 ${repeat ? "border-t-4 border-orange-300" : ""}">
    <div class="flex flex-wrap items-baseline justify-between gap-2 mb-2">
      <h3 class="font-semibold text-slate-800">${repeat ? "🔁 再次送樣步驟（第 2 次送樣起，每一輪）" : "① 首次送樣步驟（第 1 次送樣）"}</h3>
      <span class="text-xs text-slate-500">目前 ${used} 款${repeat ? "在再次送樣" : "使用"}</span>
    </div>
    ${repeat ? `<p class="text-xs text-slate-500 mb-3">每次再次送樣會接在首次送樣步驟後面，欄位名稱會標上第幾次，順序是「第一次樣品交付 → 第一次送樣後設計變更 → 第一次送樣後樣品測試 → 第二次樣品交付」，以此類推；同一次送樣跑第 2 輪時會變成「第一次送樣後設計變更2」。</p>` : ""}
    <table class="text-sm w-full">
      <thead class="text-xs text-slate-500 border-b"><tr><th class="text-left py-2">順序</th><th class="text-left">步驟名稱</th><th class="text-left">階段</th><th class="text-left">${repeat ? "" : "所屬項目"}</th><th></th></tr></thead>
      <tbody>
        ${steps.map((s, i) => `
          <tr class="border-b">
            <td class="py-2 text-slate-400 w-12">${i + 1}</td>
            <td class="py-2 font-medium">${esc(s.name)}${s.cycle ? `<span class="ml-2 px-1.5 py-0.5 rounded text-[10px] bg-indigo-50 text-indigo-600">測試第 ${s.cycle.round} 輪</span>` : ""}
              ${repeat || s.cycle ? "" : `<div class="flex flex-wrap items-center gap-1 mt-1 font-normal">
                ${(s.subs || []).map((sub, j) => `<span class="inline-flex items-center gap-0.5 bg-slate-100 rounded px-1.5 py-0.5 text-xs text-slate-600">
                  ${j ? `<button data-action="move-sub" data-step="${s.id}" data-id="${sub.id}" class="text-slate-400 hover:text-slate-700" title="往前移">◂</button>` : ""}
                  ${j ? `<button data-action="toggle-sub-parallel" data-step="${s.id}" data-id="${sub.id}" class="${sub.parallel ? "text-blue-600 font-bold" : "text-slate-300 hover:text-slate-600"}" title="${sub.parallel ? "與前一項同時進行（點一下改成依序）" : "依序進行（點一下改成與前一項同時）"}">∥</button>` : ""}
                  <button data-action="rename-sub" data-step="${s.id}" data-id="${sub.id}" class="hover:text-blue-600" title="改名">${j + 1}. ${esc(sub.name)}</button>
                  <button data-action="delete-sub" data-step="${s.id}" data-id="${sub.id}" class="text-slate-400 hover:text-rose-600 ml-0.5" title="刪除子步驟">✕</button></span>`).join("")}
                <button data-action="add-sub" data-step="${s.id}" class="text-xs text-slate-400 hover:text-blue-600 px-1">＋子步驟</button>
              </div>`}</td>
            <td class="py-2"><select data-change="step-phase" data-set="${key}" data-id="${s.id}" class="border rounded px-2 py-1 text-xs">${PHASES.map(ph => `<option value="${ph.key}" ${ph.key === s.phase ? "selected" : ""}>${ph.label}</option>`).join("")}</select></td>
            <td class="py-2">${repeat ? "" : `<select data-change="step-module" data-set="${key}" data-id="${s.id}" class="border rounded px-2 py-1 text-xs">${[["", "共用"], ...CONFIG_OPTIONS.map(o => [o, o])].map(([val, label]) => `<option value="${val}" ${stepModule(s) === val ? "selected" : ""}>${label}</option>`).join("")}</select>`}</td>
            <td class="py-2 text-right whitespace-nowrap">
              <button data-action="move-step" data-set="${key}" data-id="${s.id}" data-dir="-1" class="text-slate-400 hover:text-slate-700 px-1 ${i === 0 ? "invisible" : ""}">▲</button>
              <button data-action="move-step" data-set="${key}" data-id="${s.id}" data-dir="1" class="text-slate-400 hover:text-slate-700 px-1 ${i === steps.length - 1 ? "invisible" : ""}">▼</button>
              <button data-action="rename-step" data-set="${key}" data-id="${s.id}" class="text-slate-400 hover:text-blue-600 px-1">✏</button>
              <button data-action="delete-step" data-set="${key}" data-id="${s.id}" class="text-slate-400 hover:text-rose-600 px-1">🗑</button>
            </td>
          </tr>`).join("") || `<tr><td colspan="5" class="text-center text-slate-400 py-6">尚無步驟</td></tr>`}
      </tbody>
    </table>
    <div class="flex gap-2 mt-4">
      <button data-action="add-step" data-set="${key}" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">➕ 新增${repeat ? "再次送樣" : "首次送樣"}步驟</button>
    </div>
  </div>`;
}

// ---- 型號明細＋甘特圖 ----
const GANTT_DAY_W = 24;     // 每一天的寬度（px）
const GANTT_ROW_H = 58;     // 每一列的高度（px），左右兩邊共用以便對齊
const GANTT_BAR_CLASS = { "已完成": "bg-emerald-500", "進行中": "bg-blue-500", "待處理": "bg-slate-400" };

// 交期若是明確日期（2026-12-15 或 2026/12/15）就畫在甘特圖上；「2026/12月中」這類文字不畫
function parseDueDate(text) {
  const m = String(text || "").trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "";
}

function renderItemDetail() {
  const p = currentProject();
  const it = currentItem();
  const ratio = itemProgress(p, it);
  // 有子步驟的步驟即使整個不適用也列出來，才能改回子步驟
  const steps = rowSteps(p, it).filter(s => it.statuses[s.id] !== "不適用" || stepSubs(it, s).length);
  const hidden = rowSteps(p, it).length - steps.length;
  const today = isoToDay(todayISO());
  const info = itemInfo(p, it);
  const dno = deliveryNo(info);
  const escRow = isEscRow(it), escChild = escRow ? null : escRowOf(p, it);
  const dueISO = parseDueDate(info.due);
  const dueDay = dueISO ? isoToDay(dueISO) : null;

  const sched = steps.map(s => {
    const { start, end } = stepSchedule(it, s.id);
    return { s, status: it.statuses[s.id], start, end, sd: start ? isoToDay(start) : null, ed: end ? isoToDay(end) : null };
  });
  // 子步驟接在步驟下面一列一列顯示
  const rows = [];
  sched.forEach(r => {
    const subs = stepSubs(it, r.s);
    r.hasSubs = subs.length > 0;
    rows.push(r);
    subs.forEach(sub => {
      const id = subKey(r.s, sub), { start, end } = stepSchedule(it, id);
      rows.push({ s: { id, name: sub.name }, sub: true, parallel: !!sub.parallel && sub !== subs[0], status: it.statuses[id] || "待處理", start, end, sd: start ? isoToDay(start) : null, ed: end ? isoToDay(end) : null });
    });
  });
  const placed = rows.filter(r => r.sd !== null && r.ed !== null);
  const overdue = placed.filter(r => !r.hasSubs && !["已完成", "不適用"].includes(r.status) && r.ed < today);

  // 時間軸範圍：所有排程＋交期；今天在範圍附近（前後 14 天內）也一併納入
  let min, max;
  if (placed.length) {
    min = Math.min(...placed.map(r => r.sd));
    max = Math.max(...placed.map(r => r.ed));
    if (dueDay !== null) { min = Math.min(min, dueDay); max = Math.max(max, dueDay); }
    if (today >= min - 14 && today <= max + 14) { min = Math.min(min, today); max = Math.max(max, today); }
    min -= 2; max += 2;
  } else {
    min = today - 2; max = today + 27;
  }
  const total = max - min + 1;
  const width = total * GANTT_DAY_W;
  const x = day => (day - min) * GANTT_DAY_W;

  // 表頭：月份列＋日期列（週末淡灰）
  const days = Array.from({ length: total }, (_, i) => min + i);
  const months = [];
  days.forEach(d => {
    const iso = dayToISO(d);
    const key = iso.slice(0, 7);
    if (!months.length || months[months.length - 1].key !== key) months.push({ key, start: d, count: 0 });
    months[months.length - 1].count++;
  });
  const isWeekend = d => [0, 6].includes(new Date(d * DAY_MS).getUTCDay());
  const gridBg = `background-image: repeating-linear-gradient(to right, transparent 0 ${GANTT_DAY_W - 1}px, #e2e8f0 ${GANTT_DAY_W - 1}px ${GANTT_DAY_W}px);`;
  const weekendShade = days.map(d => isWeekend(d) ? `<div class="absolute top-0 bottom-0 bg-slate-50" style="left:${x(d)}px;width:${GANTT_DAY_W}px"></div>` : "").join("");
  const markers = `
    ${today >= min && today <= max ? `<div class="absolute top-0 bottom-0 w-0.5 bg-rose-500 z-10" style="left:${x(today) + GANTT_DAY_W / 2}px"></div>` : ""}
    ${dueDay !== null && dueDay >= min && dueDay <= max ? `<div class="absolute top-0 bottom-0 border-l-2 border-dashed border-amber-500 z-10" style="left:${x(dueDay) + GANTT_DAY_W / 2}px"></div>` : ""}`;

  const ownerInput = r => ownerSelect(p, it, r.s.id, r.s.name, "border rounded px-1 py-1 text-xs w-24 bg-white");
  const leftRows = rows.map(r => r.hasSubs ? `
    <div class="flex items-center gap-2 px-3 border-b bg-slate-50" style="height:${GANTT_ROW_H}px">
      <div class="w-28 text-sm font-semibold break-words leading-tight max-h-full overflow-hidden" title="${esc(r.s.name)}（狀態與日期由子步驟彙總）">▾ ${esc(r.s.name)}</div>
      <span class="w-20 rounded px-1 py-1 text-xs text-center ${STEP_STATUS_CLASS[r.status]}" title="由子步驟彙總">${esc(r.status)}</span>
      ${ownerInput(r)}
      <div class="text-xs text-slate-500 w-32 leading-5">${r.start ? `${r.start}<br>${r.end || ""}` : "排子步驟日期"}</div>
      <span class="w-9 text-right text-xs text-slate-500">${r.sd !== null && r.ed !== null ? `${r.ed - r.sd + 1} 天` : ""}</span>
    </div>` : `
    <div class="flex items-center gap-2 px-3 border-b" style="height:${GANTT_ROW_H}px">
      <div class="w-28 text-sm ${r.sub ? "text-slate-600 pl-3" : "font-medium"} break-words leading-tight max-h-full overflow-hidden" title="${esc(r.s.name)}${r.parallel ? "（與前一項同時進行）" : ""}">${r.sub ? (r.parallel ? "∥ " : "└ ") : ""}${esc(r.s.name)}</div>
      <select data-change="status" data-item="${it.id}" data-step="${r.s.id}" class="status-select w-20 rounded px-1 py-1 text-xs ${STEP_STATUS_CLASS[r.status]}">${STEP_STATUSES.map(o => `<option ${o === r.status ? "selected" : ""}>${o}</option>`).join("")}</select>
      ${ownerInput(r)}
      <div class="flex flex-col gap-0.5">
        <input type="date" data-change="sched" data-step="${r.s.id}" data-field="start" value="${esc(r.start || "")}" title="開始日期" class="border rounded px-1 py-0 text-xs w-32 h-6">
        <input type="date" data-change="sched" data-step="${r.s.id}" data-field="end" value="${esc(r.end || "")}" title="結束日期" class="border rounded px-1 py-0 text-xs w-32 h-6">
      </div>
      <span class="w-9 text-right text-xs text-slate-500">${r.sd !== null && r.ed !== null ? `${r.ed - r.sd + 1} 天` : ""}</span>
    </div>`).join("");

  const rightRows = rows.map(r => {
    let bar = "";
    if (r.sd !== null && r.ed !== null) {
      const late = !r.hasSubs && !["已完成", "不適用"].includes(r.status) && r.ed < today;
      const w = (r.ed - r.sd + 1) * GANTT_DAY_W;
      bar = `<div class="absolute ${r.hasSubs ? "top-5 bottom-5 opacity-60" : "top-2.5 bottom-2.5"} rounded ${late ? "bg-rose-500" : GANTT_BAR_CLASS[r.status]} text-white text-[11px] px-1.5 flex items-center overflow-hidden whitespace-nowrap shadow-sm z-[5]"
        style="left:${x(r.sd)}px;width:${w}px" title="${esc(r.s.name)}：${r.start} ~ ${r.end}（${esc(r.status)}${late ? "，已逾期" : ""}）${effectiveOwner(it, r.s.id) ? `，負責人 ${esc(effectiveOwner(it, r.s.id))}` : ""}">${w >= 70 ? `${shortDate(r.start)}–${shortDate(r.end)}` : ""}</div>`;
    }
    return `<div class="relative border-b ${r.hasSubs ? "bg-slate-50/60" : ""}" style="height:${GANTT_ROW_H}px">${bar}</div>`;
  }).join("");

  // 手機版：點開步驟後的修改欄位（字級 16px，iPhone 點欄位時才不會自動放大畫面）
  const phone = phoneGantt();
  const phoneFields = r => {
    const field = (label, html, wide) => `<label class="block min-w-0 ${wide ? "col-span-2 sm:col-span-1" : ""}"><span class="text-xs text-slate-500">${label}</span>${html}</label>`;
    const cls = "block w-full min-w-0 h-11 border rounded-lg px-2 text-base bg-white";
    return `<div class="grid grid-cols-2 gap-2">
      ${r.hasSubs ? `<p class="text-xs text-slate-500 col-span-full">狀態與日期由下面的子步驟彙總，請修改子步驟。</p>` : `
      ${field("開始日期", `<input type="date" data-change="sched" data-step="${r.s.id}" data-field="start" value="${esc(r.start || "")}" class="${cls}">`, true)}
      ${field("結束日期", `<input type="date" data-change="sched" data-step="${r.s.id}" data-field="end" value="${esc(r.end || "")}" class="${cls}">`, true)}
      ${field("狀態", `<select data-change="status" data-item="${it.id}" data-step="${r.s.id}" class="${cls}">${STEP_STATUSES.map(o => `<option ${o === r.status ? "selected" : ""}>${o}</option>`).join("")}</select>`)}`}
      ${field("負責人", ownerSelect(p, it, r.s.id, r.s.name, cls))}
    </div>`;
  };
  const phoneRows = () => rows.map(r => ({ key: `${it.id}|${r.s.id}`, name: r.s.name, sub: r.sub, parallel: r.parallel, group: r.hasSubs, status: r.status, start: r.start, end: r.end, owner: effectiveOwner(it, r.s.id), extra: phoneFields(r) }));

  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <div class="flex flex-wrap items-start justify-between gap-4">
      <div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-2xl font-bold text-slate-800">${esc(it.model)}</span>
          <span class="px-2 py-0.5 rounded-full text-xs ${escRow ? "bg-violet-100 text-violet-700" : "bg-slate-100 text-slate-600"}">${esc(rowLabel(p, it))}</span>
          <span class="px-2 py-0.5 rounded-full text-xs bg-slate-50 text-slate-500 border">${esc(info.config)}</span>
          <span class="px-2 py-0.5 rounded-full text-xs bg-orange-100 text-orange-700">第 ${deliveryNo(info)} 次送樣</span>
          <span class="px-2 py-0.5 rounded-full text-xs ${PHASE_CLASS[itemPhase(p, it)]}">${esc(itemStageLabel(p, it))}</span>
        </div>
        <div class="text-sm text-slate-600 mt-1"><span class="text-slate-400">規格 / 對標產品：</span>${esc(info.spec) || "—"}</div>
        <div class="text-xs text-slate-500 mt-2">樣品數量 ${esc(info.qty)} pcs ｜ 預計交期 ${esc(info.due) || "—"}${itemNextStep(p, it) ? ` ｜ 下一步：${esc(itemNextStep(p, it))}` : ""}</div>
      </div>
      <div class="flex gap-2">
        ${escRow ? `<button data-action="open-item" data-id="${info.id}" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">⚙ 查看${esc(rowLabel(p, info))}進度</button>`
          : escChild ? `<button data-action="open-item" data-id="${escChild.id}" class="border border-violet-200 text-violet-700 rounded-lg px-3 py-1.5 text-sm hover:bg-violet-50">🔌 查看 PCB 進度</button>` : ""}
        <button data-action="export-item-csv" data-id="${it.id}" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">⬇ 匯出 CSV</button>
        <button data-action="edit-item" data-id="${it.id}" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">✏ ${escRow ? "編輯 PCB" : "編輯型號"}</button>
        ${escRow ? "" : `<button data-action="delete-item" data-id="${it.id}" class="border border-rose-200 text-rose-600 rounded-lg px-3 py-1.5 text-sm hover:bg-rose-50">🗑 刪除</button>`}
      </div>
    </div>
    <div class="flex items-center gap-3 mt-4">
      <div class="flex-1">${progressBar(ratio, "h-3")}</div>
      <span class="text-lg font-bold text-slate-700">${pct(ratio)}</span>
    </div>
    ${it.note ? `<p class="text-sm text-slate-600 mt-3 bg-slate-50 rounded-lg p-3">${esc(it.note)}</p>` : ""}
    <div class="flex flex-wrap items-center gap-3 mt-4 pt-4 border-t">
      ${dno > 1 ? `
      <span class="text-sm text-slate-600">🔁 第 ${dno} 次送樣${escRow ? "（PCB，輪數跟馬達一起）" : escChild ? "（馬達＋PCB 一起）" : ""}：設計變更＋樣品測試</span>
      ${escRow ? `<span class="px-3 py-1 text-sm font-bold text-slate-800 border rounded-lg">${repeatCount(it, dno)} 次</span>` : `
      <div class="flex items-center border rounded-lg overflow-hidden">
        <button data-action="item-remove-round" class="px-3 py-1 text-sm hover:bg-slate-100 disabled:text-slate-300 disabled:hover:bg-white" ${repeatCount(it, dno) <= 1 ? "disabled" : ""} title="減少一輪">－</button>
        <button data-action="item-set-rounds" class="px-3 py-1 text-sm font-bold text-slate-800 border-x min-w-[3rem] text-center hover:bg-slate-100" title="點一下直接輸入輪數">${repeatCount(it, dno)} 次</button>
        <button data-action="item-add-round" class="px-3 py-1 text-sm hover:bg-slate-100" title="再加一輪設計變更＋樣品測試">＋</button>
      </div>`}
      <span class="text-xs text-slate-500">${repeatColumns(p, dno, repeatCount(it, dno)).map(s => `${esc(s.name)}${it.statuses[s.id] === "不適用" ? "（不用）" : ""}`).join(" → ") || "這一次不用做"}</span>
      <span class="text-xs text-slate-400">｜首次送樣測試 ${itemTestCount(p, it)} 次</span>` : `
      <span class="text-sm text-slate-600">🧪 ${escRow ? "PCB " : ""}測試驗證次數</span>
      <div class="flex items-center border rounded-lg overflow-hidden">
        <button data-action="item-remove-round" class="px-3 py-1 text-sm hover:bg-slate-100 disabled:text-slate-300 disabled:hover:bg-white" ${itemTestCount(p, it) <= 1 ? "disabled" : ""} title="減少一次（移除最後一輪設計變更＋樣品測試）">－</button>
        <button data-action="item-set-rounds" class="px-3 py-1 text-sm font-bold text-slate-800 border-x min-w-[3rem] text-center hover:bg-slate-100" title="點一下直接輸入次數">${itemTestCount(p, it)} 次</button>
        <button data-action="item-add-round" class="px-3 py-1 text-sm hover:bg-slate-100" title="增加一次（設計變更＋樣品測試）">＋</button>
      </div>
      <span class="text-xs text-slate-500">${Array.from({ length: Math.max(0, itemTestCount(p, it)) }, (_, i) => `${i === 0 ? "" : `${cycleStepName(i, "change")} → `}T${i}${testResultChip(roundResult(it, `T${i}`), "ml-0.5 !px-1.5 !text-[11px]")}`).join(" → ") || "無"}</span>`}
    </div>
  </div>
  ${renderChangePartsCard(p, it)}
  ${escRow ? "" : renderParamsCard(it)}

  <div class="bg-white rounded-xl shadow-sm ${phone ? "p-3" : "p-5"}">
    <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
      <div>
        <h3 class="font-semibold text-slate-800">甘特圖</h3>
        <p class="text-xs text-slate-500 mt-0.5">
          ${placed.length ? `排程 ${dayToISO(Math.min(...placed.map(r => r.sd)))} ～ ${dayToISO(Math.max(...placed.map(r => r.ed)))}，已排 ${placed.filter(r => !r.hasSubs).length} / ${rows.filter(r => !r.hasSubs).length} 個步驟` : "尚未排程：填入各步驟的開始／結束日期，或按「快速排程」一次排好"}
          ${overdue.length ? `<span class="text-rose-600 font-medium ml-2">⚠ ${overdue.length} 個步驟已逾期</span>` : ""}
          ${hidden ? `<span class="text-slate-400 ml-2">（已隱藏 ${hidden} 個不適用步驟）</span>` : ""}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-3">
        <div class="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-500">
          <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-emerald-500 inline-block"></i>已完成</span>
          <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-blue-500 inline-block"></i>進行中</span>
          <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-slate-400 inline-block"></i>待處理</span>
          <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-rose-500 inline-block"></i>逾期</span>
          <span class="flex items-center gap-1"><i class="w-0.5 h-3 bg-rose-500 inline-block"></i>今天</span>
          ${dueISO ? `<span class="flex items-center gap-1"><i class="h-3 border-l-2 border-dashed border-amber-500 inline-block"></i>交期</span>` : ""}
        </div>
        <button data-action="auto-schedule" class="bg-slate-800 text-white rounded-lg px-3 py-1.5 text-sm hover:bg-slate-700">⚡ 快速排程</button>
      </div>
    </div>
    ${steps.length && phone ? renderPhoneGantt(phoneRows(), { dueDay, text: { todo: "待處理", late: "逾期" } }) : steps.length ? `
    <div class="flex border rounded-lg overflow-hidden">
      <div class="shrink-0 border-r bg-white">
        <div class="flex items-end px-3 pb-1 text-xs text-slate-500 border-b bg-slate-50" style="height:48px">
          <span class="w-28">步驟</span><span class="w-20 ml-2">狀態</span><span class="w-24 ml-2">負責人</span><span class="ml-2">開始 / 結束</span>
        </div>
        ${leftRows}
      </div>
      <div class="overflow-x-auto flex-1" data-keep-scroll="gantt">
        <div style="width:${width}px">
          <div class="border-b bg-slate-50 text-[11px] text-slate-500" style="height:48px">
            <div class="flex h-6 border-b">${months.map(m => `<div class="border-r px-1 font-medium truncate" style="width:${m.count * GANTT_DAY_W}px">${m.key.replace("-", "/")}</div>`).join("")}</div>
            <div class="flex h-6">${days.map(d => `<div class="text-center leading-6 ${d === today ? "bg-rose-500 text-white font-bold rounded" : isWeekend(d) ? "text-slate-300" : ""}" style="width:${GANTT_DAY_W}px">${+dayToISO(d).slice(8)}</div>`).join("")}</div>
          </div>
          <div class="relative" style="${gridBg}">
            ${weekendShade}
            ${markers}
            ${rightRows}
          </div>
        </div>
      </div>
    </div>` : `<p class="text-sm text-slate-400 py-6 text-center">這個型號沒有適用的步驟</p>`}
  </div>
  ${escRow ? "" : renderDeliveries(p, it)}
  ${renderPerfRecords(p, it)}`;
}

// ---- 交付與客戶反饋（送樣次數） ----
// 每個型號（馬達列）有「目前第幾次送樣」；交付後記錄客戶反饋，需要修改就開始下一次送樣：
// 勾選要重做的步驟改回待處理、測試次數回到 T0／T1，上一次的進度快照存在該次交付記錄裡。
const DELIVERY_RESULTS = ["等待客戶反饋", "需修改（再次送樣）", "客戶確認通過"];
const DELIVERY_RESULT_CLASS = { "等待客戶反饋": "bg-amber-100 text-amber-700", "需修改（再次送樣）": "bg-rose-100 text-rose-700", "客戶確認通過": "bg-emerald-100 text-emerald-700" };
function deliveryNo(it) { return it.deliveryNo || 1; }
function deliveryOf(it, no) { return (it.deliveries || []).find(d => d.no === no); }
function snapshotRow(p, row) {
  const steps = rowSteps(p, row);
  return {
    statuses: Object.fromEntries(steps.map(s => [s.id, row.statuses[s.id]])),
    schedule: JSON.parse(JSON.stringify(Object.fromEntries(steps.filter(s => (row.schedule || {})[s.id]).map(s => [s.id, row.schedule[s.id]])))),
    names: Object.fromEntries(steps.map(s => [s.id, s.name])),
  };
}
function snapshotSummary(snap) {
  if (!snap) return "";
  const vals = Object.entries(snap.statuses).filter(([, v]) => v !== "不適用");
  const done = vals.filter(([, v]) => v === "已完成").length;
  const tests = vals.map(([id]) => snap.names[id] || "").filter(n => /^T\d+\s*樣品測試$/.test(n)).map(n => n.match(/^T\d+/)[0]);
  return `完成 ${done} / ${vals.length} 個步驟${tests.length ? `，測試 ${tests.join("、")}` : ""}`;
}
function renderDeliveries(p, it) {
  const no = deliveryNo(it);
  const list = [...(it.deliveries || [])].sort((a, b) => b.no - a.no);
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mt-4">
    <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
      <div>
        <h3 class="font-semibold text-slate-800">📦 交付與客戶反饋 <span class="ml-1 px-2 py-0.5 rounded-full text-xs bg-orange-100 text-orange-700 font-medium">目前：第 ${no} 次送樣</span></h3>
        <p class="text-xs text-slate-500 mt-0.5">交付後記錄客戶反饋；客戶要求修改時按「開始第 ${no + 1} 次送樣」，會在原本步驟後面接上「${repeatColumns(p, no + 1, 1).map(s => s.name).join("、")}」（馬達與 PCB 各自一組，甘特圖都會顯示）。</p>
      </div>
      <div class="flex gap-2">
        <button data-action="add-delivery" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">＋ 記錄交付／反饋</button>
        ${no > 1 ? `<button data-action="cancel-delivery" class="border border-rose-200 text-rose-600 rounded-lg px-3 py-1.5 text-sm hover:bg-rose-50" title="刪除第 ${no} 次送樣的所有步驟，回到第 ${no - 1} 次">↩ 刪除第 ${no} 次送樣</button>` : ""}
        <button data-action="next-delivery" class="bg-orange-600 text-white rounded-lg px-3 py-1.5 text-sm hover:bg-orange-500">🔁 開始第 ${no + 1} 次送樣</button>
      </div>
    </div>
    ${list.length ? `<ol class="relative border-l-2 border-orange-200 ml-2 space-y-4">${list.map(d => `
      <li class="ml-5">
        <span class="absolute -left-[9px] w-4 h-4 rounded-full ${d.no === no ? "bg-orange-500" : "bg-orange-200"} border-2 border-white"></span>
        <div class="border rounded-lg p-3 ${d.no === no ? "border-orange-200 bg-orange-50/40" : ""}">
          <div class="flex flex-wrap items-start justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-semibold text-slate-800">第 ${d.no} 次交付</span>
              <span class="px-2 py-0.5 rounded-full text-xs ${DELIVERY_RESULT_CLASS[d.result] || "bg-slate-100 text-slate-600"}">${esc(d.result)}</span>
              <span class="text-xs text-slate-500">${esc(d.date) || "日期未填"}${d.qty ? ` ｜ ${esc(d.qty)} pcs` : ""}</span>
            </div>
            <div class="flex gap-1">
              <button data-action="edit-delivery" data-id="${d.id}" class="border rounded px-2 py-1 text-xs hover:bg-white">✏ 編輯</button>
              <button data-action="delete-delivery" data-id="${d.id}" class="border border-rose-200 text-rose-600 rounded px-2 py-1 text-xs hover:bg-rose-50">🗑</button>
            </div>
          </div>
          ${d.content ? `<div class="text-sm text-slate-700 mt-2"><span class="text-xs text-slate-400">交付內容：</span>${esc(d.content)}</div>` : ""}
          ${d.feedback ? `<div class="text-sm text-slate-700 mt-1 whitespace-pre-line"><span class="text-xs text-slate-400">客戶反饋：</span>${esc(d.feedback)}</div>` : ""}
          ${d.requests ? `<div class="text-sm text-rose-700 mt-1 whitespace-pre-line"><span class="text-xs text-slate-400">要求修改：</span>${esc(d.requests)}</div>` : ""}
          ${d.history ? `<div class="text-xs text-slate-500 mt-2 pt-2 border-t">📋 當時進度（馬達）：${snapshotSummary(d.history.motor)}${d.history.esc ? `；PCB：${snapshotSummary(d.history.esc)}` : ""}</div>` : ""}
        </div>
      </li>`).join("")}</ol>` : `<p class="text-sm text-slate-400 py-4 text-center">尚無交付記錄。樣品交付後按「記錄交付／反饋」。</p>`}
  </div>`;
}
function deliveryForm(p, it, d) {
  const no = deliveryNo(it);
  openForm({
    title: d ? `編輯第 ${d.no} 次交付：型號 ${it.model}` : `記錄交付與客戶反饋：型號 ${it.model}`,
    okLabel: d ? "儲存" : "記錄",
    fields: [
      { key: "no", label: "第幾次送樣", type: "select", options: Array.from({ length: no }, (_, i) => [String(i + 1), `第 ${i + 1} 次`]), value: String(d ? d.no : no) },
      { key: "date", label: "交付日期", type: "date", value: d ? d.date : todayISO() },
      { key: "qty", label: "交付數量 (pcs)", type: "number", value: d ? d.qty : (it.qty ?? "") },
      { key: "result", label: "客戶反饋結果", type: "select", options: DELIVERY_RESULTS, value: d ? d.result : DELIVERY_RESULTS[0] },
      { key: "content", label: "交付內容 / 版本說明", value: d?.content, full: true, placeholder: "例如 第一版樣品：14T、15x5.0in 螺旋槳" },
      { key: "feedback", label: "客戶反饋", type: "textarea", value: d?.feedback, full: true, placeholder: "例如 性能沒有問題" },
      { key: "requests", label: "客戶要求修改", type: "textarea", value: d?.requests, full: true, placeholder: "例如 調整外觀尺寸、更換線材" },
    ],
    onSave: v => {
      const n = Number(v.no);
      if (deliveryOf(it, n) && deliveryOf(it, n) !== d) return `第 ${n} 次交付已經有記錄，請直接編輯那一筆`;
      const data = { no: n, date: v.date, qty: v.qty, result: v.result, content: v.content, feedback: v.feedback, requests: v.requests };
      if (d) Object.assign(d, data);
      else {
        (it.deliveries = it.deliveries || []).push({ id: uid("dl"), ...data });
        // 記錄這一次的交付時，交付步驟一併標成已完成
        [it, escRowOf(p, it)].filter(Boolean).forEach(row => rowSteps(p, row).filter(s => s.phase === "deliver" && (s.repeat ? s.repeat.k === n : n === 1) && row.statuses[s.id] !== "不適用").forEach(s => { row.statuses[s.id] = "已完成"; }));
      }
      commit();
      if (!d && n === no && v.result === DELIVERY_RESULTS[1]) appConfirm(`客戶要求修改，要現在開始第 ${no + 1} 次送樣嗎？`, () => nextDeliveryForm(p, it), { okLabel: "開始下一次送樣" });
    },
  });
}
// 刪除最新一次送樣（第 k 次）：馬達與 PCB 的第 k 次步驟、狀態、日期、輪數與第 k 次交付記錄一起刪除，回到第 k-1 次
function cancelDelivery(p, it) {
  const k = deliveryNo(it);
  if (k <= 1) return;
  const rows = [it, escRowOf(p, it)].filter(Boolean);
  const prefix = `rp${k}.`;
  const done = rows.reduce((n, row) => n + Object.keys(row.statuses).filter(id => id.startsWith(prefix) && ["進行中", "已完成"].includes(row.statuses[id])).length, 0);
  const rec = deliveryOf(it, k);
  const perf = (it.perfRecords || []).filter(r => r.delivery === k).length;
  appConfirm(`確定刪除型號 ${it.model} 的第 ${k} 次送樣？\n` +
    `• 第 ${k} 次的 ${repeatCount(it, k)} 輪「${p.repeatSteps.map(t => t.name).join("＋")}」${rows.length > 1 ? "（馬達與 PCB）" : ""}全部刪除${done ? `，其中 ${done} 個步驟已有進度` : ""}\n` +
    `${rec ? `• 第 ${k} 次交付記錄一併刪除\n` : ""}` +
    `${perf ? `• ${perf} 筆測試記錄標為第 ${k} 次送樣，會保留但改成不指定送樣次數\n` : ""}` +
    `刪除後回到第 ${k - 1} 次送樣，無法復原。`, () => {
    rows.forEach(row => {
      Object.keys(row.statuses).filter(id => id.startsWith(prefix)).forEach(id => delete row.statuses[id]);
      if (row.schedule) Object.keys(row.schedule).filter(id => id.startsWith(prefix)).forEach(id => delete row.schedule[id]);
      if (row.autoStarted) Object.keys(row.autoStarted).filter(id => id.startsWith(prefix)).forEach(id => delete row.autoStarted[id]);
      dropOwners(row, id => id.startsWith(prefix));
      if (row.repeatRounds) delete row.repeatRounds[k];
    });
    it.deliveries = (it.deliveries || []).filter(d => d.no !== k);
    if (it.changeParts) Object.keys(it.changeParts).filter(id => id.startsWith(prefix)).forEach(id => delete it.changeParts[id]);
    const prev = deliveryOf(it, k - 1);
    if (prev) delete prev.history;   // 開始第 k 次時拍的快照，取消後不再需要
    (it.perfRecords || []).forEach(r => { if (r.delivery === k) r.delivery = null; });
    it.deliveryNo = k - 1;
    commit();
  }, { danger: true, okLabel: `刪除第 ${k} 次送樣` });
}
function nextDeliveryForm(p, it) {
  const no = deliveryNo(it), k = no + 1;
  if (!deliveryOf(it, no)) { alert(`請先按「記錄交付／反饋」記下第 ${no} 次交付與客戶反饋，再開始第 ${k} 次送樣。`); return; }
  if (!p.repeatSteps.length) { alert("「再次送樣步驟」目前是空的，請先到專案頁「⚙ 步驟設定」新增步驟（例如 設計變更、樣品測試）。"); return; }
  const esc0 = escRowOf(p, it);
  const d = deliveryOf(it, no);
  const names = repeatColumns(p, k, 1).map(s => s.name).join("、");
  openForm({
    title: `開始第 ${k} 次送樣：型號 ${it.model}`,
    okLabel: `開始第 ${k} 次送樣`,
    fields: [
      { key: "rounds", label: `這次要跑幾輪（每輪 = ${p.repeatSteps.map(t => t.name).join("＋")}${esc0 ? "；馬達與 PCB 一起" : ""}）`, type: "number", value: 1 },
      { key: "change", label: `這次需要設計變更的部分（可複選；都不勾 = 不做「${p.repeatSteps.filter(isChangeTpl).map(t => t.name).join("、") || "設計變更"}」，樣品測試照做）`, type: "checkboxes", full: true,
        options: changePartOptions(it).map(x => [x, x]), value: ["機構"] },
      { key: "info", label: `會在原本步驟後面新增：${names}…${d.requests ? `｜客戶要求：${d.requests.replace(/\s+/g, " ")}` : ""}`, type: "hidden-note", full: true },
    ],
    onSave: this_onSave,
  });
  function this_onSave(v) {
      const n = Number(v.rounds);
      if (!(Number.isInteger(n) && n >= 1 && n <= 20)) return "輪數必須是 1～20 的整數";
      if (n >= 4 && !v._confirmed) {
        setTimeout(() => appConfirm(`第 ${k} 次送樣要跑 ${n} 輪？\n會新增 ${n * p.repeatSteps.length} 個步驟（${p.repeatSteps.map(t => t.name).join("＋")} × ${n}）。`, () => this_onSave({ ...v, _confirmed: true }), { okLabel: `確定 ${n} 輪` }), 0);
        return;
      }
      d.history = { motor: snapshotRow(p, it), esc: esc0 ? snapshotRow(p, esc0) : null };
      it.deliveryNo = k;
      setRepeatCount(p, it, k, n);   // 馬達與 PCB 一起
      repeatColumns(p, k, n).filter(s => isChangeStep(p, s)).forEach(s => applyChangeParts(p, it, s, v.change));
      commit();
  }
}

// ---- 設計變更部位（機構／PCB硬體／韌體，可複選） ----
// 記在馬達列 it.changeParts[設計變更步驟id] = ["機構", "韌體"]。
// 有 PCB 列時：機構 → 主體列的設計變更要做；PCB硬體或韌體 → PCB 列的設計變更要做；沒勾的那一列改成不適用。
// 沒有 PCB 列時：任一部位有勾，主體列的設計變更就要做。
const CHANGE_PARTS = ["機構", "PCB硬體", "韌體"];
function isChangeStep(p, s) {
  if (s.cycle) return s.cycle.kind === "change";
  if (s.repeat) { const t = p.repeatSteps.find(x => x.id === s.repeat.tpl); return !!t && isChangeTpl(t); }
  return false;
}
function changePartsOf(m, id) { return (m.changeParts || {})[id]; }
// 同一輪的樣品測試步驟 id
function pairedTestIds(p, s) {
  if (s.cycle) return p.steps.filter(x => x.cycle && x.cycle.kind === "test" && x.cycle.round === s.cycle.round).map(x => x.id);
  return p.repeatSteps.filter(t => !isChangeTpl(t)).map(t => repeatStepId(s.repeat.k, s.repeat.j, t.id));
}
function changeRowsOf(p, m) { return [m, escRowOf(p, m)].filter(Boolean); }
// 可以選的部位：配置有 PCB 才有 PCB硬體、韌體；純馬達（或沒有 PCB 的型號）只有機構
function changePartOptions(m) { return configList(m.config).includes("PCB") ? CHANGE_PARTS : ["機構"]; }
function changeNeeds(p, m, row, parts) {
  if (!escRowOf(p, m)) return parts.length > 0;
  return isEscRow(row) ? parts.some(x => x !== "機構") : parts.includes("機構");
}
// 這個型號目前用得到的設計變更步驟：已指定部位，或這一輪（設計變更或樣品測試）有任一列在做
function activeChangeSteps(p, m) {
  const rows = changeRowsOf(p, m);
  return rowSteps(p, m).filter(s => isChangeStep(p, s)).filter(s => changePartsOf(m, s.id) ||
    rows.some(r => rowHasStep(p, r, s) && [s.id, ...pairedTestIds(p, s)].some(id => r.statuses[id] && r.statuses[id] !== "不適用")));
}
function changeStepLabel(s) { return s.cycle ? `${s.name}（T${s.cycle.round - 1} 之後）` : s.name; }
// 改部位後會變成不適用、但已有進度的列
function changePartsLoss(p, m, s, parts) {
  return changeRowsOf(p, m).filter(r => rowHasStep(p, r, s) && !changeNeeds(p, m, r, parts) && ["進行中", "已完成"].includes(r.statuses[s.id])).map(r => rowLabel(p, r));
}
function applyChangeParts(p, m, s, parts) {
  m.changeParts = m.changeParts || {};
  m.changeParts[s.id] = [...parts];
  changeRowsOf(p, m).forEach(row => {
    if (!rowHasStep(p, row, s)) return;
    if (changeNeeds(p, m, row, parts)) {
      if (s.cycle && itemTestCount(p, row) < s.cycle.round + 1) setItemTestCount(p, row, s.cycle.round + 1);   // 這一輪還沒開：連同樣品測試一起加
      if (row.statuses[s.id] === "不適用") row.statuses[s.id] = "待處理";
    } else row.statuses[s.id] = "不適用";
  });
}
function setChangeParts(p, m, s, parts) {
  const lost = changePartsLoss(p, m, s, parts);
  const run = () => { applyChangeParts(p, m, s, parts); commit(); };
  if (lost.length) appConfirm(`「${s.name}」的 ${lost.join("、")} 已有進度，改了以後會變成不適用，確定嗎？`, run, { danger: true, okLabel: "確定修改" });
  else run();
}
// 測試未通過後：選這次要設計變更的部位（下一輪設計變更＋樣品測試沒開的話會自動加上）
function changePartsAfterTest(p, it, round, result) {
  const m = parentOf(p, it), r = Number(round.slice(1));
  openForm({
    title: `${itemName(it)} ${round} ${result}：需要設計變更嗎？`,
    okLabel: "設定",
    cancelLabel: "不需要",
    fields: [
      { key: "parts", label: `勾選要設計變更的部分${changePartOptions(m).length > 1 ? "（可複選）" : ""}，會設定「${cycleStepName(r + 1, "change")}」與 T${r + 1} 樣品測試`, type: "checkboxes", full: true, options: changePartOptions(m).map(x => [x, x]), value: [] },
    ],
    onSave: v => {
      if (!v.parts.length) return;
      while (maxRound(p) < r + 1) createRound(p);
      const s = roundSteps(p, r + 1).find(x => x.cycle.kind === "change");
      if (s) setChangeParts(p, m, s, v.parts);
    },
  });
}
function changePartsText(m, s) { const parts = changePartsOf(m, s.id); return parts ? parts.join("、") || "不需要" : ""; }
function renderChangePartsCard(p, it) {
  const m = parentOf(p, it), steps = activeChangeSteps(p, m), rows = changeRowsOf(p, m);
  if (!steps.length) return "";
  const edit = canEdit();
  return `
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <h3 class="font-semibold text-slate-800 text-sm">🔧 設計變更部位</h3>
    <p class="text-xs text-slate-500 mt-0.5">交付後或測試後需要設計變更時，勾選要改的部分（可複選）。${escRowOf(p, m) ? "機構 → 主體列要做設計變更；PCB硬體、韌體 → PCB 列要做；沒勾的那一列改成不適用。" : "都不勾 = 這一輪不用設計變更。"}</p>
    <div class="divide-y mt-2">
      ${steps.map(s => {
        const parts = changePartsOf(m, s.id);
        return `<div class="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
          <div class="w-48 text-sm font-medium text-slate-700">${esc(changeStepLabel(s))}</div>
          <div class="flex flex-wrap gap-3">${changePartOptions(m).map(x => edit
            ? `<label class="flex items-center gap-1 text-sm cursor-pointer"><input type="checkbox" data-change="change-part" data-step="${s.id}" data-part="${x}" ${parts && parts.includes(x) ? "checked" : ""}> ${x}</label>`
            : `<span class="text-sm ${parts && parts.includes(x) ? "text-slate-800 font-medium" : "text-slate-300"}">${parts && parts.includes(x) ? "☑" : "☐"} ${x}</span>`).join("")}</div>
          <div class="text-xs text-slate-500">${parts ? "" : "尚未指定｜"}${rows.filter(r => rowHasStep(p, r, s)).map(r => `${esc(rowLabel(p, r))}：${esc(r.statuses[s.id] || "待處理")}`).join("　")}</div>
        </div>`;
      }).join("")}
    </div>
  </div>`;
}

// ---- 產品參數（馬達列） ----
const MOTOR_PARAMS = [
  { key: "slots", label: "槽數", placeholder: "例如 12" },
  { key: "poles", label: "極數", placeholder: "例如 14" },
  { key: "turns", label: "匝數", placeholder: "例如 14T" },
  { key: "kv", label: "KV 值", placeholder: "例如 740" },
  { key: "voltage", label: "電壓 (V)", placeholder: "例如 6S / 22.2" },
];
function renderParamsCard(it) {
  const pr = it.params || {};
  const filled = MOTOR_PARAMS.some(f => pr[f.key]);
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <div class="flex items-center justify-between mb-3">
      <h3 class="font-semibold text-slate-800">⚙ 產品參數</h3>
      <button data-action="edit-params" class="border rounded-lg px-3 py-1 text-sm hover:bg-slate-100">✏ 編輯參數</button>
    </div>
    ${filled || pr.other ? `
    <div class="grid grid-cols-2 sm:grid-cols-5 gap-3">
      ${MOTOR_PARAMS.map(f => `<div class="bg-slate-50 rounded-lg px-3 py-2"><div class="text-xs text-slate-500">${f.label}</div><div class="text-lg font-semibold text-slate-800">${esc(pr[f.key]) || `<span class="text-slate-300">—</span>`}</div></div>`).join("")}
    </div>
    ${pr.slots && pr.poles ? `<p class="text-xs text-slate-500 mt-2">槽極配置：${esc(pr.slots)}N${esc(pr.poles)}P</p>` : ""}
    ${pr.other ? `<p class="text-sm text-slate-600 mt-2 whitespace-pre-line">${esc(pr.other)}</p>` : ""}`
    : `<p class="text-sm text-slate-400">尚未填寫，按「編輯參數」記錄槽數、極數、匝數、KV 值與電壓。</p>`}
  </div>`;
}
function paramsForm(it) {
  const pr = it.params || {};
  openForm({
    title: `產品參數：型號 ${it.model}`,
    fields: [
      ...MOTOR_PARAMS.map(f => ({ ...f, value: pr[f.key] })),
      { key: "other", label: "其他參數 / 備註", type: "textarea", value: pr.other, full: true, placeholder: "例如 線徑、定子尺寸、重量…" },
    ],
    onSave: v => { it.params = v; commit(); },
  });
}

// ---- 送樣測試記錄（拉力測試數據） ----
const PERF_COLS = [
  { label: "油門", unit: "%" }, { label: "電壓", unit: "V" }, { label: "電流", unit: "A" }, { label: "轉速", unit: "RPM" },
  { label: "拉力", unit: "KG" }, { label: "扭矩", unit: "N.M" }, { label: "馬達輸出功率", unit: "W" }, { label: "系統輸出功率", unit: "W" },
  { label: "效率", unit: "%" }, { label: "螺旋槳力效", unit: "G/W" }, { label: "系統力效", unit: "G/W" },
];
// 解析從 Excel / Google 試算表複製的表格（Tab 分隔；儲存格內換行會被加上雙引號）
function parseTSV(text) {
  const rows = [];
  let row = [], cell = "", q = false, start = true;
  const src = String(text || "").replace(/\r\n?/g, "\n");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"' && start) { q = true; start = false; }
    else if (c === "\t") { row.push(cell); cell = ""; start = true; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; start = true; }
    else { cell += c; start = false; }
  }
  row.push(cell); rows.push(row);
  return rows.map(r => r.map(x => x.replace(/\s*\n\s*/g, " ").trim())).filter(r => r.some(x => x));
}
// 每列 14 欄 = 匝數、螺旋槳、電調 + 11 欄數據；只有 11 欄就當成純數據。含「油門」的標題列自動略過
function parsePerfTable(text) {
  const meta = { turns: "", prop: "", esc: "" };
  const rows = [];
  parseTSV(text).forEach(r => {
    if (r.some(x => x.includes("油門") || x.includes("RPM"))) return;
    if (r.length < PERF_COLS.length) return;
    const extra = r.length - PERF_COLS.length;
    const head = r.slice(0, Math.min(extra, 3));
    ["turns", "prop", "esc"].forEach((k, i) => { if (!meta[k] && head[i]) meta[k] = head[i]; });
    rows.push(r.slice(extra, extra + PERF_COLS.length));
  });
  return { meta, rows };
}
function perfSummary(rows) {
  const best = idx => rows.reduce((b, r) => { const n = parseFloat(r[idx]); return Number.isFinite(n) && (!b || n > b.n) ? { n, r } : b; }, null);
  const out = [];
  const t = best(4), a = best(2), w = best(7);
  if (t) out.push(`最大拉力 ${t.r[4]} kg（油門 ${t.r[0]}）`);
  if (a) out.push(`最大電流 ${a.r[2]} A`);
  if (w) out.push(`最大系統功率 ${w.r[7]} W`);
  return out;
}
// 測試結果（rec.kind = "general"）：對應 T0、T1…，記錄結果與任意欄位的數據（第一列是欄位名稱）；沒有 kind 的是拉力測試
const TEST_RESULTS = [
  ["通過", "bg-emerald-100 text-emerald-700"], ["有條件通過", "bg-amber-100 text-amber-700"],
  ["未通過", "bg-rose-100 text-rose-700"], ["待判定", "bg-slate-100 text-slate-600"],
];
function isGeneralPerf(rec) { return rec.kind === "general"; }
// 甘特圖連結上顯示的重點：測試結果顯示結果，拉力測試顯示最大拉力等
function perfSummaryOf(rec) { return isGeneralPerf(rec) ? (rec.result ? [`結果：${rec.result}`] : []) : perfSummary(rec.rows || []); }
function testResultChip(result, extra = "") {
  if (!result) return "";
  const cls = (TEST_RESULTS.find(r => r[0] === result) || TEST_RESULTS[3])[1];
  return `<span class="px-2 py-0.5 rounded-full text-xs font-medium ${cls} ${extra}">${esc(result)}</span>`;
}
// 某一輪（T0、T1…）最新的測試結果；只看首次送樣（或沒指定送樣次數）的記錄
function roundResult(it, round) {
  const recs = (it.perfRecords || []).filter(r => isGeneralPerf(r) && r.round === round && (!r.delivery || r.delivery === 1));
  return recs.sort((a, b) => String(a.date || "").localeCompare(String(b.date || ""))).pop()?.result || "";
}
function perfHeadHTML(rec) {
  if (isGeneralPerf(rec)) return `<tr>${(rec.cols || []).map(c => `<th class="px-2 py-1.5 font-medium whitespace-nowrap text-left">${esc(c)}</th>`).join("")}</tr>`;
  return `<tr>${PERF_COLS.map(c => `<th class="px-2 py-1.5 font-medium whitespace-nowrap text-right">${c.label}<div class="text-[10px] text-slate-300 font-normal">(${c.unit})</div></th>`).join("")}</tr>`;
}
function perfCellHTML(v) {
  const num = /^[-+]?[\d,]*\.?\d+%?$/.test(String(v ?? "").trim());
  return `<td class="px-2 py-1 whitespace-nowrap ${num ? "text-right tabular-nums" : "text-left"}">${esc(v)}</td>`;
}
// 標題下面的一行：拉力測試是匝數／螺旋槳／電調；測試結果是結果標籤
function perfMetaHTML(rec) {
  if (isGeneralPerf(rec)) return rec.result ? `<div class="mt-1.5">${testResultChip(rec.result)}</div>` : "";
  return `<div class="text-xs text-slate-600 mt-1">匝數 <b>${esc(rec.turns) || "—"}</b> ｜ 螺旋槳 <b>${esc(rec.prop) || "—"}</b> ｜ 電調 <b>${esc(rec.esc) || "—"}</b></div>`;
}
// Excel 合併的儲存格複製過來只有第一格有值、下面是空白：最左邊這種欄位（例如匝數、螺旋槳、電調）畫成合併儲存格。
// 回傳 span[列][欄]：>0 = 往下合併幾列，0 = 被上面合併掉不畫，undefined = 一般儲存格
function perfMergeSpans(rows) {
  const span = rows.map(() => []);
  const width = Math.max(0, ...rows.map(r => r.length));
  let prevStarts = null;   // 前一欄每一段的起點：這一欄的合併不能跨過前一欄的分段
  for (let j = 0; j < width; j++) {
    const col = rows.map(r => String(r[j] ?? "").trim());
    if (!col[0] || !col.some(v => !v)) break;   // 第一格空白、或整欄都有值 → 不是合併欄，後面也不合併
    const starts = col.map((v, i) => i === 0 || !!v || (prevStarts && prevStarts[i]));
    for (let i = 0; i < rows.length; i++) {
      if (!starts[i]) { span[i][j] = 0; continue; }
      let n = 1;
      while (i + n < rows.length && !starts[i + n]) n++;
      span[i][j] = n;
    }
    prevStarts = starts;
  }
  return span;
}
function perfTableHTML(rec) {
  if (!(rec.rows || []).length) return "";
  const span = isGeneralPerf(rec) ? perfMergeSpans(rec.rows) : rec.rows.map(() => []);
  const cellAt = (r, i, j) => {
    const s = span[i][j];
    if (s === 0) return "";
    const td = perfCellHTML(r[j]);
    return s > 1 ? td.replace("<td class=\"", `<td rowspan="${s}" class="align-middle bg-white border-r `) : td;
  };
  return `<div class="overflow-x-auto">
        <table class="text-xs w-full">
          <thead class="bg-slate-700 text-white">${perfHeadHTML(rec)}</thead>
          <tbody>${rec.rows.map((r, i) => `<tr class="border-b last:border-0 hover:bg-slate-50">${r.map((v, j) => cellAt(r, i, j)).join("")}</tr>`).join("")}</tbody>
        </table>
      </div>`;
}
function renderPerfRecords(p, it) {
  const recs = it.perfRecords || [], escRow = isEscRow(it);
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mt-4">
    <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
      <div>
        <h3 class="font-semibold text-slate-800">📈 ${escRow ? "PCB " : ""}測試結果與記錄</h3>
        <p class="text-xs text-slate-500 mt-0.5">記錄 T0、T1…每次測試的結果；測試數據可以從 Excel 複製整張表貼上，欄位不限。${escRow ? "" : "馬達的拉力測試表用「拉力測試數據」，會自動算出最大拉力。"}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button data-action="add-test-result" class="bg-slate-800 text-white rounded-lg px-3 py-1.5 text-sm hover:bg-slate-700">➕ 記錄測試結果</button>
        ${escRow ? "" : `<button data-action="add-perf" class="border rounded-lg px-3 py-1.5 text-sm hover:bg-slate-100">➕ 拉力測試數據</button>`}
      </div>
    </div>
    ${recs.length ? recs.map(rec => `
    <div class="border rounded-lg mb-4 last:mb-0">
      <div class="flex flex-wrap items-start justify-between gap-2 px-4 py-3 bg-slate-50 border-b rounded-t-lg">
        <div>
          <div class="font-semibold text-slate-800">${esc(rec.title)}
            ${rec.delivery ? `<span class="ml-1 px-2 py-0.5 rounded-full text-xs bg-orange-100 text-orange-700">第 ${rec.delivery} 次送樣</span>` : ""}
            ${rec.round ? `<span class="ml-1 px-2 py-0.5 rounded-full text-xs bg-indigo-100 text-indigo-700">${esc(rec.round)}</span>` : ""}
            ${rec.date ? `<span class="ml-1 text-xs font-normal text-slate-500">${esc(rec.date)}</span>` : ""}</div>
          ${perfMetaHTML(rec)}
          ${!isGeneralPerf(rec) && perfSummary(rec.rows).length ? `<div class="text-xs text-emerald-700 mt-1">${perfSummary(rec.rows).map(esc).join(" ｜ ")}</div>` : ""}
        </div>
        <div class="flex gap-1">
          <button data-action="edit-perf" data-id="${rec.id}" class="border rounded px-2 py-1 text-xs hover:bg-white">✏ 編輯</button>
          <button data-action="delete-perf" data-id="${rec.id}" class="border border-rose-200 text-rose-600 rounded px-2 py-1 text-xs hover:bg-rose-50">🗑 刪除</button>
        </div>
      </div>
      ${perfTableHTML(rec)}
      ${rec.note ? `<p class="text-xs text-slate-600 px-4 py-2 ${(rec.rows || []).length ? "border-t" : ""} whitespace-pre-line">${esc(rec.note)}</p>` : ""}
    </div>`).join("") : `<p class="text-sm text-slate-400 py-4 text-center">尚無測試記錄</p>`}
  </div>`;
}
// 測試結果的表單：對應哪一次測試、結果、日期、數據（可不填）與說明
function testResultForm(p, it, rec) {
  const rounds = Array.from({ length: Math.max(1, itemTestCount(p, it)) }, (_, i) => `T${i}`);
  const firstOpen = rounds.find(r => !roundResult(it, r)) || rounds[rounds.length - 1];
  openForm({
    title: rec ? `編輯測試結果：${rec.title}` : `記錄測試結果：${itemName(it)}`,
    okLabel: rec ? "儲存" : "新增",
    fields: [
      { key: "round", label: "對應測試", type: "select", options: [...rounds.map(r => [r, r]), ["", "（其他測試）"]], value: rec ? rec.round || "" : firstOpen },
      { key: "result", label: "測試結果", type: "select", options: TEST_RESULTS.map(r => [r[0], r[0]]), value: rec?.result ?? "通過" },
      { key: "date", label: "測試日期", type: "date", value: rec?.date ?? todayISO() },
      { key: "delivery", label: "第幾次送樣", type: "select", options: [["", "（不指定）"], ...Array.from({ length: deliveryNo(parentOf(p, it)) }, (_, i) => [String(i + 1), `第 ${i + 1} 次`])], value: rec ? String(rec.delivery || "") : String(deliveryNo(parentOf(p, it))) },
      { key: "title", label: "名稱（留空 = 對應測試＋測試結果，例如「T0 測試結果」）", value: rec?.title, full: true },
      { key: "table", label: "測試數據（可不填）：從 Excel 選取表格複製後貼上，第一列當作欄位名稱，欄位不限", type: "textarea", rows: 8, mono: true, full: true,
        value: rec && (rec.rows || []).length ? [rec.cols, ...rec.rows].map(r => r.join("\t")).join("\n") : "" },
      { key: "note", label: "測試說明 / 問題與對策", type: "textarea", rows: 4, value: rec?.note, full: true },
    ],
    onSave: v => {
      const grid = parseTSV(v.table);
      if (grid.length === 1) return "測試數據只有一列：第一列是欄位名稱，下面至少要有一列數據";
      const width = Math.max(0, ...grid.map(r => r.length));
      const cols = grid.length ? Array.from({ length: width }, (_, i) => grid[0][i] || `欄${i + 1}`) : [];
      const rows = grid.slice(1).map(r => Array.from({ length: width }, (_, i) => r[i] ?? ""));
      if (!v.table.trim() && !v.note) return "請貼上測試數據，或填寫測試說明";
      const data = {
        kind: "general", title: v.title || `${v.round || "其他"} 測試結果`, round: v.round, result: v.result, date: v.date,
        delivery: v.delivery ? Number(v.delivery) : null, cols, rows, note: v.note,
      };
      const failed = !rec && /^T\d+$/.test(v.round) && ["未通過", "有條件通過"].includes(v.result);
      if (rec) Object.assign(rec, data);
      else (it.perfRecords = it.perfRecords || []).push({ id: uid("pf"), ...data });
      commit();
      if (failed) changePartsAfterTest(p, it, v.round, v.result);
    },
  });
}
function perfForm(p, it, rec) {
  if (rec && isGeneralPerf(rec)) return testResultForm(p, it, rec);
  const rounds = Array.from({ length: Math.max(0, itemTestCount(p, it)) }, (_, i) => `T${i}`);
  openForm({
    title: rec ? `編輯測試記錄：${rec.title}` : `新增測試記錄：型號 ${it.model}`,
    okLabel: rec ? "儲存" : "新增",
    fields: [
      { key: "title", label: "名稱", value: rec?.title ?? `第 ${(it.perfRecords || []).length + 1} 次送樣`, required: true },
      { key: "date", label: "測試日期", type: "date", value: rec?.date ?? todayISO() },
      { key: "delivery", label: "第幾次送樣", type: "select", options: [["", "（不指定）"], ...Array.from({ length: deliveryNo(it) }, (_, i) => [String(i + 1), `第 ${i + 1} 次`])], value: rec ? String(rec.delivery || "") : String(deliveryNo(it)) },
      { key: "round", label: "對應測試", type: "select", options: [["", "（不指定）"], ...rounds.map(r => [r, r])], value: rec?.round ?? "" },
      { key: "turns", label: "匝數", value: rec?.turns ?? (it.params?.turns || ""), placeholder: "留空會從貼上的表格帶入" },
      { key: "prop", label: "螺旋槳", value: rec?.prop, placeholder: "例如 15x5.0in" },
      { key: "esc", label: "電調", value: rec?.esc, placeholder: "例如 4 in 1 80A" },
      { key: "table", label: `測試數據：從 Excel 選取表格（可含標題列）複製後貼上。欄位順序：${PERF_COLS.map(c => c.label).join("、")}（前面有匝數／螺旋槳／電調欄也可以）`,
        type: "textarea", rows: 12, mono: true, full: true, required: true, value: rec ? rec.rows.map(r => r.join("\t")).join("\n") : "" },
      { key: "note", label: "備註", type: "textarea", value: rec?.note, full: true },
    ],
    onSave: v => {
      const { meta, rows } = parsePerfTable(v.table);
      if (!rows.length) return `讀不到測試數據：每一列至少要有 ${PERF_COLS.length} 欄（${PERF_COLS.map(c => c.label).join("、")}），請從 Excel 直接複製貼上`;
      const data = {
        title: v.title, date: v.date, round: v.round, delivery: v.delivery ? Number(v.delivery) : null, note: v.note, rows,
        turns: v.turns || meta.turns, prop: v.prop || meta.prop, esc: v.esc || meta.esc,
      };
      if (rec) Object.assign(rec, data);
      else (it.perfRecords = it.perfRecords || []).push({ id: uid("pf"), ...data });
      commit();
    },
  });
}

function setStepSchedule(it, stepId, field, value) {
  it.schedule = it.schedule || {};
  const cur = { ...(it.schedule[stepId] || {}) };
  cur[field] = value || "";
  // 只填開始日時，結束日先設成同一天；開始日晚於結束日時，結束日跟著往後移
  if (field === "start" && cur.start && (!cur.end || cur.end < cur.start)) cur.end = cur.start;
  if (field === "end" && cur.end && cur.start && cur.end < cur.start) return "結束日期不能早於開始日期";
  if (field === "end" && cur.end && !cur.start) cur.start = cur.end;
  if (!cur.start && !cur.end) delete it.schedule[stepId];
  else it.schedule[stepId] = cur;
  return "";
}

function autoScheduleForm(p, it) {
  openForm({
    title: `快速排程：${itemName(it)}`,
    okLabel: "排程",
    fields: [
      { key: "start", label: "第一個步驟開始日", type: "date", value: todayISO(), required: true },
      { key: "days", label: "每個步驟天數", type: "number", value: 5, required: true },
      { key: "mode", label: "範圍", type: "select", options: [["missing", "只排尚未排程的步驟（已排的保留）"], ["all", "全部重新排程（覆蓋已排的日期）"]], value: "missing", full: true },
    ],
    onSave: v => {
      const days = Math.floor(Number(v.days));
      if (!(days >= 1 && days <= 365)) return "每個步驟天數須為 1～365";
      it.schedule = it.schedule || {};
      // 依步驟順序接續排下去；保留模式下，遇到已排的步驟就從它的結束日隔天接著排
      let cursor = isoToDay(v.start);
      // 有子步驟的步驟改排子步驟（步驟本身的日期由子步驟彙總）；標成「同時」的子步驟跟前一個排同一段日期
      const tasks = applicableSteps(p, it).flatMap(s => {
        const subs = stepSubs(it, s).filter(sub => it.statuses[subKey(s, sub)] !== "不適用");
        return subs.length ? subs.map((sub, i) => ({ id: subKey(s, sub), parallel: i > 0 && !!sub.parallel })) : [{ id: s.id }];
      });
      let prev = null;
      tasks.forEach(t => {
        const cur = it.schedule[t.id];
        if (v.mode === "missing" && cur?.start && cur?.end) { cursor = Math.max(cursor, isoToDay(cur.end) + 1); prev = cur; return; }
        if (t.parallel && prev) { it.schedule[t.id] = { start: prev.start, end: prev.end }; cursor = Math.max(cursor, isoToDay(prev.end) + 1); return; }
        prev = { start: dayToISO(cursor), end: dayToISO(cursor + days - 1) };
        it.schedule[t.id] = { ...prev };
        cursor += days;
      });
      commit();
    },
  });
}

// ---- 資料備份 ----
function renderBackup() {
  if (cloud) return renderCloudBackup();
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 max-w-2xl space-y-4">
    <p class="text-sm text-slate-600">資料存在這台電腦的瀏覽器裡，換電腦不會自動同步。先「匯出備份」存成 JSON 檔（Chrome / Edge 會讓你選擇儲存位置與檔名），帶到另一台電腦後用「匯入還原」讀取即可。</p>
    <div class="flex flex-wrap gap-2">
      <button data-action="export-backup" class="border rounded-lg px-4 py-2 text-sm hover:bg-slate-100">⬇ 匯出備份</button>
      <label class="border rounded-lg px-4 py-2 text-sm hover:bg-slate-100 cursor-pointer">⬆ 匯入還原<input type="file" accept=".json,application/json" data-change="import-backup" class="hidden"></label>
    </div>
    <p class="text-xs text-slate-400">匯入還原會取代目前所有專案資料。</p>
    <div class="border-t pt-4">
      <h3 class="font-semibold text-slate-800 text-sm">📤 分享進度給同事</h3>
      <p class="text-sm text-slate-600 mt-1">按「匯出備份」存成 JSON 檔，用 Email / LINE 傳給同事。同事打開網頁版、按「一般登入」，再按「📂 載入進度檔」選這個檔案，就會看到和你一樣的進度（同事只能查看）。進度更新後重新匯出、再傳一次即可。</p>
    </div>
  </div>`;
}

function renderHelp() {
  const li = (t) => `<li class="ml-5 list-disc">${t}</li>`;
  return `
  <div class="bg-white rounded-xl shadow-sm p-6 max-w-3xl text-sm text-slate-700 space-y-4">
    <section><h3 class="font-semibold mb-1">0. 登入與權限</h3><ul>${cloudMode() ? `${li("用 Google 帳號登入。專案負責人可以修改自己負責的專案，其他專案只能查看。")}${li("修改會自動存到 Google Drive，上方會顯示「已儲存」；網頁開著時每 30 秒檢查一次別人的更新。")}${li("Google 登入 1 小時後會過期，上方出現提示時按「重新登入」就會繼續存檔，沒存到的修改不會消失。")}${li("系統管理員（雲端檔案的擁有者）在左側「👥 專案負責人」指定負責人，也只有管理員能新增和刪除專案。")}` : `${li("打開程式會看到兩個按鈕：「一般登入」不用密碼，只能查看，看到的是簡化過的業務版畫面（目前狀態、產品規格、甘特圖、測試結果、送樣與客戶反饋）；「管理員登入」要輸入密碼（預設 123456），可以修改所有資料。")}${li("到左側「🔐 登入設定」修改管理員密碼。")}${li("登入狀態在關掉瀏覽器後自動登出；共用電腦時用完請按左下角「登出」。")}${li("密碼存在這台電腦的瀏覽器裡（備份檔會一起帶出），用來區分誰能修改，不是嚴格的資安保護。")}`}</ul></section>
    <section><h3 class="font-semibold mb-1">1. 建立專案</h3><ul>${li("左側或總覽頁按「新增專案」，輸入名稱並勾選要做哪些項目（馬達、減速系統、PCB、機構設計，可自行組合，例如無人機＝馬達＋PCB、機器人關節＝馬達＋減速系統＋PCB），系統會把各項目的步驟接起來，最後加上 T0、設計變更、T1 與交付；也可以改選生產管理、一般專案或空白範本。")}${li("之後可在專案頁「⚙ 步驟設定」新增、改名、刪除、調整順序。")}</ul></section>
    <section><h3 class="font-semibold mb-1">2. 新增型號並更新進度</h3><ul>${li("在「📊 進度主表」按「新增型號」，填型號、規格、配置、數量與交期。")}${li("用手機看時，每個型號是一張卡片：色塊是每個步驟的狀態，點一下展開就能改。")}${li("直接點表格裡的狀態（待處理 / 進行中 / 已完成 / 不適用）即可修改，完成度與目前階段會自動更新。")}${li("配置需求可以複選（馬達、減速系統、PCB、機構設計），預設是建立專案時勾的項目；沒勾的項目，它的步驟會設為不適用。PCB 和其他項目一起勾時，表格會多一列 PCB：主列追蹤其他項目的步驟，PCB 列追蹤 PCB 步驟；兩列都有自己的測試驗證（T0、設計變更、T1…）與交付。每個步驟屬於哪個項目，可以在「⚙ 步驟設定」的「所屬項目」修改。")}${li("PCB 列的規格、數量、交期跟著馬達列；取消勾選 PCB 會移除 PCB 列（已有進度會先確認）。")}${li("「目前階段」預設自動判斷；若想寫自訂文字（例如：樣品已首交 / 客戶驗證），在編輯型號時填入。")}</ul></section>
    <section><h3 class="font-semibold mb-1">3. 型號明細與甘特圖</h3><ul>${li("在進度主表點型號名稱，進入該型號的明細頁。")}${li("每個步驟可填開始／結束日期，右側甘特圖即時顯示；按「快速排程」可依步驟順序一次排好（指定開始日與每步驟天數）。")}${li("用手機看時，甘特圖會縮放到螢幕寬度，不用左右捲動；點步驟可以展開修改日期、狀態和負責人，按「近期 5 週」只看前 1 週到後 4 週和逾期的步驟。")}${li("每個步驟和子步驟都可以選「負責人」，名單是所有專案填過的名字，沒有的話選「＋ 輸入新名字…」；子步驟沒填就沿用所屬步驟的負責人。主表、逾期清單、CSV 和一般登入的甘特圖都會顯示。")}${li("紅色直線為今天；交期若填成明確日期（例如 2026-12-15），會以橘色虛線標示；未完成且已過結束日的步驟以紅色顯示為逾期。")}${li("步驟可以有子步驟（例如馬達的樣品製作：磁鐵採購、矽鋼片採購、機構加工、定子繞線、定子焊接；PCB樣品製作：外殼製作、打版、料件採購、電路焊接），在「步驟設定」按「＋子步驟」新增、點名稱改名、✕ 刪除；按 ∥ 可設為「與前一項同時進行」（例如矽鋼片採購與磁鐵採購），快速排程會給同一段日期。有子步驟的步驟在型號頁逐項填狀態與日期，步驟本身的狀態與日期自動彙總；主表顯示彙總狀態與子步驟完成數。")}${li("步驟排了開始日期後，到了那一天狀態會自動從「待處理」改成「進行中」（每天打開程式或操作時檢查）；若之後手動改回待處理，不會再被自動改，除非重新修改開始日期。")}${li("進度主表上方會列出所有逾期項目（步驟已過預計完成日、或預計交期已過仍未完成），點一下可進入該型號；表格中逾期的步驟會加紅框並標示逾期天數。")}</ul></section>
    <section><h3 class="font-semibold mb-1">4. 測試驗證次數（每款可以不同）</h3><ul>${li("預設 2 次 = T0、T1；每多一次 = 多一組「設計變更N」＋「TN樣品測試」。")}${li("馬達與 PCB 的測試次數分開計算。")}${li("在進度主表點型號（或 PCB 列）進入型號頁，用「測試驗證次數」旁的 －／＋ 調整，或在型號頁按「編輯型號」直接填次數；其他型號多出的欄位顯示「不適用」，完成度不受影響。")}${li("減少次數時若該輪已有進度會先確認；沒有任何型號使用的輪次欄位會自動移除。")}</ul></section>
    <section><h3 class="font-semibold mb-1">4-1. 交付與客戶反饋（多次送樣）</h3><ul>${li("樣品交付後，在馬達型號頁「📦 交付與客戶反饋」按「記錄交付／反饋」，填交付日期、數量、交付內容、客戶反饋與要求修改；交付步驟會自動標成已完成。")}${li("客戶要求修改時按「🔁 開始下一次送樣」，會在原本步驟後面接上「再次送樣步驟」（預設：設計變更、樣品測試），欄位名稱標上第幾次，例如第一次樣品交付後接「第一次送樣後設計變更」「第一次送樣後樣品測試」「第二次樣品交付」；預設跑 1 輪，可在型號頁用 －／＋ 增加。")}${li("馬達與 PCB 一起交付、一起再次送樣：交付步驟的狀態與日期兩列同步，再次送樣的輪數也一起；開始送樣時勾選這次哪個部件需要設計變更，沒勾的那一列設計變更設為不適用，樣品測試照做。")}${li("甘特圖與第 2 次以上的表格會顯示所有做過的步驟（首次送樣的步驟＋每次再次送樣的步驟）。再次送樣步驟可在專案頁「⚙ 步驟設定」修改。")}${li("進度主表的型號下方會標示「第 N 次送樣」；送樣測試記錄也可以標記屬於第幾次送樣。")}</ul></section>
    <section><h3 class="font-semibold mb-1">4-2. 產品參數與送樣測試記錄</h3><ul>${li("馬達型號頁的「⚙ 產品參數」可記錄槽數、極數、匝數、KV 值、電壓與其他參數。")}${li("「📈 測試結果與記錄」按「記錄測試結果」，選對應的測試（T0、T1…）和結果（通過／有條件通過／未通過／待判定），測試數據可以從 Excel 複製任何表格貼上（第一列當欄位名稱），也可以只寫說明；結果會顯示在型號頁「測試驗證次數」旁邊。PCB 列也可以記錄自己的測試結果。")}${li("馬達的拉力測試表按「拉力測試數據」，在 Excel 選取整張拉力測試表（可含標題列、匝數／螺旋槳／電調欄）複製後貼上，系統會自動拆成油門、電壓、電流、轉速、拉力、扭矩、功率、效率、力效各欄，並算出最大拉力、最大電流與最大功率。")}${li("每筆記錄可指定對應的測試（T0、T1…），之後可編輯或刪除。")}</ul></section>
    <section><h3 class="font-semibold mb-1">5. 進度計算方式</h3><ul>${li("每款完成度 = 已完成步驟數 ÷ 適用步驟數（不適用不計入，進行中算未完成）。")}${li("全案平均完成度 = 各列（馬達列、PCB 列）完成度的平均。")}${li("目前階段 = 第一個尚未完成步驟所屬的階段（設計規劃 / 樣品製作 / 測試驗證 / 樣品交付）。")}</ul></section>
    <section><h3 class="font-semibold mb-1">6. 備份</h3><ul>${li("到「💾 資料備份」匯出 JSON 備份或匯入還原；專案頁可匯出進度主表 CSV（可用 Excel / Google 試算表開啟）。")}</ul></section>
  </div>`;
}

// ---- 表單對話框（新增 / 編輯用） ----
function openForm({ title, fields, okLabel = "儲存", cancelLabel = "取消", onSave }) {
  const overlay = document.createElement("div");
  overlay.className = "app-dialog fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40";
  const input = f => {
    const base = "w-full border rounded-lg px-3 py-2 text-sm";
    const v = esc(f.value ?? "");
    if (f.type === "select") return `<select name="${f.key}" class="${base}">${f.options.map(o => {
      const [val, label] = Array.isArray(o) ? o : [o, o];
      return `<option value="${esc(val)}" ${String(val) === String(f.value) ? "selected" : ""}>${esc(label)}</option>`;
    }).join("")}</select>`;
    if (f.type === "checkboxes") return `<div class="grid grid-cols-2 gap-2 mt-2">${f.options.map(([val, label]) => `
      <label class="flex items-center gap-2 border rounded-lg px-3 py-2 text-sm hover:bg-slate-50 cursor-pointer">
        <input type="checkbox" name="${f.key}" value="${esc(val)}" ${(f.value || []).includes(val) ? "checked" : ""}>${esc(label)}
      </label>`).join("")}</div>`;
    if (f.type === "hidden-note") return `<input type="hidden" name="${f.key}" value="">`;
    if (f.type === "textarea") return `<textarea name="${f.key}" rows="${f.rows || 3}" class="${base} ${f.mono ? "font-mono text-xs whitespace-pre" : ""}" placeholder="${esc(f.placeholder || "")}">${v}</textarea>`;
    return `<input name="${f.key}" type="${f.type || "text"}" value="${v}" class="${base}" placeholder="${esc(f.placeholder || "")}">`;
  };
  overlay.innerHTML = `
    <form class="bg-white rounded-xl shadow-xl w-full max-w-2xl p-5 max-h-[90vh] overflow-y-auto">
      <h3 class="font-semibold text-slate-800 mb-4">${esc(title)}</h3>
      <div class="grid grid-cols-2 gap-3">
        ${fields.map(f => {
          const tag = f.type === "checkboxes" ? "div" : "label";   // 勾選清單內已有 label，外層不能再包 label
          return `<${tag} class="block ${f.full ? "col-span-2" : ""}"><span class="text-xs text-slate-500">${esc(f.label)}${f.required ? " *" : ""}</span>${input(f)}</${tag}>`;
        }).join("")}
      </div>
      <p class="form-error text-rose-600 text-xs mt-3 hidden"></p>
      <div class="flex justify-end gap-2 mt-5">
        <button type="button" class="cancel border rounded-lg px-4 py-2 text-sm hover:bg-slate-100">${esc(cancelLabel)}</button>
        <button type="submit" class="rounded-lg px-4 py-2 text-sm font-medium text-white bg-slate-800 hover:bg-slate-700">${esc(okLabel)}</button>
      </div>
    </form>`;
  const form = overlay.querySelector("form");
  const close = () => overlay.remove();
  overlay.querySelector(".cancel").onclick = close;
  overlay.addEventListener("keydown", e => { if (e.key === "Escape" && !e.isComposing) close(); });
  form.onsubmit = e => {
    e.preventDefault();
    const values = Object.fromEntries(fields.map(f => [f.key, f.type === "checkboxes"
      ? [...form.querySelectorAll(`input[name="${f.key}"]:checked`)].map(x => x.value)
      : String(form.elements[f.key].value).trim()]));
    const missing = fields.find(f => f.required && (Array.isArray(values[f.key]) ? !values[f.key].length : !values[f.key]));
    const err = missing ? `請填寫「${missing.label}」` : onSave(values);
    if (err) { const el = form.querySelector(".form-error"); el.textContent = err; el.classList.remove("hidden"); return; }
    close();
  };
  document.body.appendChild(overlay);
  form.querySelector("input, select, textarea")?.focus();
}

// ---- 動作 ----
function projectForm(p) {
  const isNew = !p;
  const fields = [
    { key: "name", label: "專案名稱", value: p?.name, required: true, full: true },
    { key: "description", label: "專案說明", type: "textarea", value: p?.description, full: true },
    { key: "baseDate", label: "專案基準日", type: "date", value: p?.baseDate || todayISO() },
  ];
  if (isNew) fields.push(
    { key: "modules", label: "要做哪些項目（可自行組合；無人機＝馬達＋PCB，機器人關節＝馬達＋減速系統＋PCB）", type: "checkboxes", options: CONFIG_OPTIONS.map(o => [o, `${o}（${MODULE_STEPS[o].length} 步）`]), value: ["馬達", "PCB"], full: true },
    { key: "template", label: "步驟範本", type: "select", options: [["modules", "依勾選的項目組合（另加 T0、設計變更、T1、交付）"], ...Object.entries(STEP_TEMPLATES).map(([k, t]) => [k, t.label])], value: "modules", full: true });
  openForm({
    title: isNew ? "新增專案" : "編輯專案",
    okLabel: isNew ? "建立專案" : "儲存",
    fields,
    onSave: v => {
      if (isNew) {
        const combo = v.template === "modules";
        if (combo && !v.modules.length) return "請至少勾選一個項目，或改選其他步驟範本";
        const np = { id: uid("p"), name: v.name, description: v.description, baseDate: v.baseDate, createdAt: todayISO(), steps: combo ? stepsFromModules(v.modules) : stepsFromTemplate(v.template), items: [] };
        if (combo) np.modules = configList(configText(v.modules));   // 新增型號時預設勾這些
        np.repeatSteps = defaultRepeatSteps();
        db.projects.push(np);
        if (cloud) cloud.accessDraft[np.id] = [cloud.email];   // 先由建立的人負責，之後可以改
        saveDB(db);
        navigateTo({ page: "project", projectId: np.id, tab: "items" });
      } else {
        Object.assign(p, { name: v.name, description: v.description, baseDate: v.baseDate });
        commit();
      }
    },
  });
}

// PCB 列只能編輯自己的備註、階段與測試次數；型號資料（規格、數量、交期）跟著馬達列
function escRowForm(p, it) {
  openForm({
    title: `編輯 ${itemName(it)}`,
    fields: [
      ...(view.page === "item" && cycleSteps(p).length ? [{ key: "tests", label: "PCB 測試驗證次數（2 = T0、T1）", type: "number", value: itemTestCount(p, it) }] : []),
      { key: "stage", label: "目前階段（留空 = 自動判斷）", value: it.stage, placeholder: itemStageLabel(p, { ...it, stage: "" }) },
      { key: "note", label: "PCB 備註", type: "textarea", value: it.note, full: true },
    ],
    onSave: v => {
      const tests = v.tests === undefined ? null : Number(v.tests);
      if (tests !== null && !(Number.isInteger(tests) && tests >= 1 && tests <= 20)) return "測試驗證次數必須是 1～20 的整數";
      Object.assign(it, { stage: v.stage, note: v.note });
      commit();
      if (tests !== null && tests !== itemTestCount(p, it)) changeTestCount(p, it, tests);
    },
  });
}

function itemForm(p, it) {
  if (it && isEscRow(it)) return escRowForm(p, it);
  openForm({
    title: it ? `編輯型號 ${it.model}` : "新增型號",
    fields: [
      { key: "model", label: "型號", value: it?.model, required: true },
      { key: "spec", label: "規格 / 對標產品", value: it?.spec },
      { key: "config", label: "配置需求（可複選；沒勾的項目步驟會設為不適用，PCB 和其他項目一起勾時會多一列 PCB）", type: "checkboxes", options: CONFIG_OPTIONS.map(o => [o, o]), value: it ? configList(it.config) : (p.modules || ["馬達"]), required: true, full: true },
      { key: "qty", label: "樣品數量 (pcs)", type: "number", value: it?.qty ?? "" },
      { key: "due", label: "預計交期", value: it?.due, placeholder: "例如 2026/12月中 或 2026-12-15" },
      ...(view.page === "item" && it && cycleSteps(p).length ? [{ key: "tests", label: "測試驗證次數（2 = T0、T1）", type: "number", value: it ? itemTestCount(p, it) : 2 }] : []),
      { key: "stage", label: "目前階段（留空 = 自動判斷）", value: it?.stage, placeholder: it ? itemStageLabel(p, { ...it, stage: "" }) : "自動" },
      { key: "note", label: "詳細備註", type: "textarea", value: it?.note, full: true },
    ],
    onSave: v => {
      const qty = v.qty === "" ? 0 : Number(v.qty);
      if (!Number.isFinite(qty) || qty < 0) return "數量必須是 0 以上的數字";
      if (modelRows(p).some(x => x !== it && x.model === v.model)) return `型號 ${v.model} 已存在`;
      const tests = v.tests === undefined ? null : Number(v.tests);
      delete v.tests;
      if (tests !== null && !(Number.isInteger(tests) && tests >= 1 && tests <= 20)) return "測試驗證次數必須是 1～20 的整數";
      // 新型號預設只有基本測試輪次（T0、第 1 輪），之後加開的輪次預設不適用
      const target = it || { id: uid("it"), part: "motor", statuses: defaultStatuses(p.steps, "motor") };
      const newConfig = configText(v.config);
      const before = it ? rowSnapshot(p, it) : null, oldConfig = it?.config;
      Object.assign(target, { ...v, qty, config: newConfig });
      // 改配置會讓已有進度的步驟變成不適用、或刪除已有進度的 PCB 列 → 先確認
      const busy = x => ["進行中", "已完成"].includes(x);
      const lost = it ? p.steps.filter(s => before[s.id] && !stepAppliesToRow(p, it, s) && busy(it.statuses[s.id])) : [];
      const child = it && escRowOf(p, it);
      const dropRow = child && !needsPcbRow(p, newConfig) && rowHasProgress(child);
      if (lost.length || dropRow) {
        target.config = oldConfig;
        commit();
        appConfirm(`型號 ${target.model} 改配置後：\n${lost.length ? `• ${lost.map(s => s.name).join("、")} 已有進度，會改成不適用\n` : ""}${dropRow ? "• PCB 列已有進度，會刪除 PCB 列的所有進度與排程\n" : ""}確定修改？`, () => {
          target.config = newConfig; syncEscRow(p, target, before); commit();
        }, { danger: true, okLabel: "確定修改" });
      } else {
        if (!it) p.items.push(target);
        syncEscRow(p, target, before);
        commit();
      }
      if (tests !== null && tests !== itemTestCount(p, target)) changeTestCount(p, target, tests);
    },
  });
}

function moveInArray(arr, id, dir) {
  const i = arr.findIndex(x => x.id === id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j], arr[i]];
}

// 儲存檔案：Chrome / Edge 會跳出「另存新檔」視窗讓使用者選位置；其他瀏覽器改用一般下載
async function downloadFile(name, content, type) {
  const blob = new Blob([content], { type });
  if (window.showSaveFilePicker) {
    const ext = name.slice(name.lastIndexOf("."));
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: ext === ".json" ? "JSON 備份檔" : "CSV 檔", accept: { [type.split(";")[0]]: [ext] } }],
      });
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      alert(`已儲存：${handle.name}`);
      return;
    } catch (e) {
      if (e.name === "AbortError") return;   // 使用者按了取消
      // 其他錯誤（例如瀏覽器不允許）就改用一般下載
    }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function ownerSummary(p, it) {
  return rowSteps(p, it).flatMap(s => [[s.id, s.name], ...stepSubs(it, s).map(sub => [subKey(s, sub), `${s.name}・${sub.name}`])])
    .filter(([id]) => stepOwner(it, id) && it.statuses[id] !== "不適用").map(([id, name]) => `${name}：${stepOwner(it, id)}`).join("；");
}
// ---- CSV ----
// 頁面上看得到的資訊都放進 CSV：專案摘要、進度主表（含逾期、下一步、設計變更部位、測試結果、交付反饋）、逾期項目、每日異動
const csvCell = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
function csvText(rows) { return "\ufeff" + rows.map(r => r.map(csvCell).join(",")).join("\r\n"); }
function csvStepCell(p, it, s) {
  if (!rowHasStep(p, it, s) || it.statuses[s.id] === "不適用") return "";   // 不適用的步驟不寫
  const v = it.statuses[s.id] || "待處理", subs = stepSubs(it, s), late = stepOverdueDays(it, s);
  const sv = subs.map(sub => it.statuses[subKey(s, sub)] || "待處理");
  return [v, subs.length ? `子步驟 ${sv.filter(x => x === "已完成").length}/${sv.filter(x => x !== "不適用").length}` : "", late ? `逾期 ${late} 天` : ""].filter(Boolean).join(" ");
}
function testResultsText(it) {
  return (it.perfRecords || []).map(r => isGeneralPerf(r) ? `${r.round || "其他"} ${r.result || ""}`.trim() : `拉力測試 ${r.title || ""}`.trim()).join("；");
}
function deliveryText(d) {
  return d ? [`第${d.no}次 ${d.date || ""} ${d.result || ""}`.replace(/\s+/g, " ").trim(), d.content && `交付內容：${d.content}`, d.feedback && `客戶反饋：${d.feedback}`, d.requests && `要求修改：${d.requests}`].filter(Boolean).join("；") : "";
}
function changePartsSummary(p, m) { return activeChangeSteps(p, m).map(s => `${changeStepLabel(s)}：${changePartsText(m, s) || "未指定"}`).join("；"); }
function changeLogRows(p) {
  const log = p.changeLog || [];
  const days = [...new Set(log.map(e => e.t.slice(0, 10)))].sort().reverse();
  return days.flatMap(d => groupDayLog(log.filter(e => e.t.startsWith(d))).map(e => [d, e.t.slice(11), logWho(e), e.text]));
}
function exportProjectCSV(p) {
  const counts = phaseCounts(p);
  // 每個型號都不適用（或沒有）的步驟，整欄不列
  const csvCols = groupColumns(p, p.items, Math.max(1, ...p.items.map(it => deliveryNo(parentOf(p, it))))).filter(s => p.items.some(it => csvStepCell(p, it, s)));
  const head = ["型號", "部件", "送樣次數", "規格 / 對標產品", "配置需求", "樣品數量 (pcs)", "預計交期", "交期逾期天數", "預計完成", "目前狀態", ...csvCols.map(s => s.name),
    "完成度", "目前總體階段", "下一步", "逾期步驟", "設計變更部位", "測試結果", "最新交付 / 客戶反饋", "步驟負責人", "詳細備註"];
  const rows = p.items.map(it => {
    const i = itemInfo(p, it), main = !isEscRow(it);
    return [it.model, rowLabel(p, it), `第${deliveryNo(i)}次`, i.spec, i.config, i.qty, i.due, main ? itemDueOverdueDays(p, it) || "" : "",
      main ? salesSchedule(p, i).finish : "", main ? salesStatus(p, i).text : "",
      ...csvCols.map(s => csvStepCell(p, it, s)),
      pct(itemProgress(p, it)), itemStageLabel(p, it), itemNextStep(p, it), itemOverdueSteps(p, it).map(r => `${r.s.name}（${r.days} 天）`).join("；"),
      main ? changePartsSummary(p, i) : "", testResultsText(it), main ? deliveryText(deliveryOf(i, deliveryNo(i)) || [...(i.deliveries || [])].sort((a, b) => b.no - a.no)[0]) : "",
      ownerSummary(p, it), it.note];
  });
  const out = [
    ["專案", p.name], ["專案說明", p.description], ["專案基準日", p.baseDate], ["匯出日期", todayISO()],
    ["樣品需求總量", `${projectQty(p)} pcs`, `${modelRows(p).length} 款`],
    ["設計規劃階段", `${counts.design} 項`], ["樣品製作階段", `${counts.build} 項`], ["測試驗證階段", `${counts.test} 項`],
    ["交付中 / 已完成", `${counts.deliver} / ${counts.done} 項`], ["全案平均完成度", pct(projectProgress(p))],
    [], ["進度主表"], head, ...rows,
  ];
  const late = projectOverdueList(p);
  if (late.length) out.push([], [`逾期項目（${late.length}）`], ["型號", "項目", "預計完成", "逾期天數", "負責人"], ...late.map(x => [x.name, x.what, x.end, x.days, x.owner || ""]));
  const log = changeLogRows(p);
  if (log.length) out.push([], ["每日異動"], ["日期", "時間", "修改人", "內容"], ...log);
  downloadFile(`${p.name}_進度_${todayISO()}.csv`, csvText(out), "text/csv;charset=utf-8");
}

// 單一型號的 CSV：型號資料、產品參數、每個步驟（含子步驟）、設計變更部位、交付與客戶反饋、測試結果與數據；有 PCB 列一起匯出
function exportItemCSV(p, it) {
  const m = parentOf(p, it), rows = [m, escRowOf(p, m)].filter(Boolean);
  const phase = s => PHASES.find(x => x.key === s.phase)?.label || "";
  const days = (a, b) => a && b ? isoToDay(b) - isoToDay(a) + 1 : "";
  const pr = m.params || {};
  const sc = salesSchedule(p, m);
  const out = [
    ["專案", p.name], ["型號", m.model], ["規格 / 對標產品", m.spec], ["配置需求", m.config], ["樣品數量 (pcs)", m.qty], ["預計交期", m.due],
    ["交期逾期天數", itemDueOverdueDays(p, m) || ""], ["預計完成", sc.finish], ["時程", sc.health ? sc.health.text : ""], ["目前狀態", salesStatus(p, m).text],
    ["目前送樣", `第${deliveryNo(m)}次`],
    ...rows.flatMap(r => [
      [`${rowLabel(p, r)} 完成度`, `${pct(itemProgress(p, r))}（${itemStageLabel(p, r)}）`],
      [`${rowLabel(p, r)} 下一步`, itemNextStep(p, r)],
      [`${rowLabel(p, r)} 測試驗證次數`, deliveryNo(m) > 1 ? `第${deliveryNo(m)}次送樣 ${repeatCount(r, deliveryNo(m))} 輪；首次送樣測試 ${itemTestCount(p, r)} 次` : `${itemTestCount(p, r)} 次`],
    ]),
    ["詳細備註", m.note], ["匯出日期", todayISO()],
  ];
  if (MOTOR_PARAMS.some(f => pr[f.key]) || pr.other) out.push([], ["產品參數"], ...MOTOR_PARAMS.map(f => [f.label, pr[f.key] || ""]), ...(pr.other ? [["其他", pr.other]] : []));
  out.push([], ["步驟"], ["部件", "階段", "步驟", "子步驟", "狀態", "負責人", "開始日期", "結束日期", "天數", "逾期天數", "設計變更部位"]);
  rows.forEach(r => rowSteps(p, r).filter(s => rowHasStep(p, r, s)).forEach(s => {
    const subs = stepSubs(r, s);
    if (r.statuses[s.id] === "不適用") return;   // 不適用的步驟不寫
    const { start, end } = stepSchedule(r, s.id), late = stepOverdueDays(r, s);
    out.push([rowLabel(p, r), phase(s), s.name, "", r.statuses[s.id] || "待處理", effectiveOwner(r, s.id), start, end, days(start, end), late || "", isChangeStep(p, s) ? changePartsText(m, s) : ""]);
    subs.forEach(sub => {
      const id = subKey(s, sub), sc2 = stepSchedule(r, id), l = stepOverdueDays(r, { id });
      if (r.statuses[id] === "不適用") return;
      out.push([rowLabel(p, r), phase(s), s.name, sub.name, r.statuses[id] || "待處理", effectiveOwner(r, id), sc2.start, sc2.end, days(sc2.start, sc2.end), l || "", ""]);
    });
  }));
  const dl = [...(m.deliveries || [])].sort((a, b) => a.no - b.no);
  if (dl.length) {
    out.push([], ["交付與客戶反饋"], ["次數", "交付日期", "交付數量 (pcs)", "客戶反饋結果", "交付內容", "客戶反饋", "要求修改", "當時進度"]);
    dl.forEach(d => out.push([`第${d.no}次`, d.date, d.qty, d.result, d.content, d.feedback, d.requests,
      d.history ? `${rowLabel(p, m)}：${snapshotSummary(d.history.motor)}${d.history.esc ? `；PCB：${snapshotSummary(d.history.esc)}` : ""}` : ""]));
  }
  // 測試結果：先列一張總表，再逐筆附上測試數據（合併的儲存格在 CSV 裡保持空白）
  const recs = rows.flatMap(r => (r.perfRecords || []).map(rec => ({ r, rec })));
  if (recs.length) {
    out.push([], ["測試結果"], ["部件", "對應測試", "名稱", "測試結果", "測試日期", "送樣次數", "說明"]);
    recs.forEach(({ r, rec }) => out.push([rowLabel(p, r), rec.round || "", rec.title, isGeneralPerf(rec) ? rec.result || "" : "拉力測試", rec.date || "", rec.delivery ? `第${rec.delivery}次` : "", rec.note || ""]));
    recs.forEach(({ r, rec }) => {
      if (!(rec.rows || []).length) return;
      out.push([], [`測試數據：${rowLabel(p, r)} ${rec.round || ""} ${rec.title}`.replace(/\s+/g, " ")]);
      if (!isGeneralPerf(rec)) out.push(["匝數", rec.turns || "", "螺旋槳", rec.prop || "", "電調", rec.esc || ""]);
      out.push(isGeneralPerf(rec) ? rec.cols : PERF_COLS.map(c => `${c.label} (${c.unit})`), ...rec.rows);
    });
  }
  downloadFile(`${p.name}_${m.model}_進度_${todayISO()}.csv`, csvText(out), "text/csv;charset=utf-8");
}

const ACTIONS = {
  nav: el => navigateTo({ page: el.dataset.page }),
  "toggle-nav-pin": () => setNavPinned(!navPinned),
  back: () => goBack(),
  "open-project": el => navigateTo({ page: "project", projectId: el.dataset.id, tab: view.projectId === el.dataset.id ? view.tab : "items" }),
  tab: el => { view.tab = el.dataset.tab; render(); },
  "new-project": () => projectForm(null),
  "edit-project": () => projectForm(currentProject()),
  "delete-project": () => {
    const p = currentProject();
    appConfirm(`確定刪除專案「${p.name}」？\n所有型號與進度都會一併刪除（建議先匯出備份）。`, () => {
      db.projects = db.projects.filter(x => x !== p);
      navHistory = [];
      view = { page: "home", projectId: null, tab: "items" };
      commit();
    }, { danger: true, okLabel: "刪除" });
  },
  "export-csv": () => exportProjectCSV(currentProject()),
  "export-item-csv": el => { const p = currentProject(); exportItemCSV(p, p.items.find(i => i.id === el.dataset.id)); },
  "add-item": () => itemForm(currentProject(), null),
  "edit-item": el => { const p = currentProject(); itemForm(p, p.items.find(i => i.id === el.dataset.id)); },
  "delete-item": el => {
    const p = currentProject();
    const it = p.items.find(i => i.id === el.dataset.id);
    const child = escRowOf(p, it);
    appConfirm(`確定刪除型號 ${it.model}？${child ? "\n它的 PCB 列也會一併刪除。" : ""}`, () => {
      const gone = new Set([it.id, child?.id]);
      p.items = p.items.filter(i => !gone.has(i.id));
      if (view.page === "item") { navHistory = navHistory.filter(v => !gone.has(v.itemId)); view = { page: "project", projectId: p.id, tab: "items" }; }
      commit();
    }, { danger: true, okLabel: "刪除" });
  },
  "open-item": el => navigateTo({ page: "item", itemId: el.dataset.id }),
  "auto-schedule": () => autoScheduleForm(currentProject(), currentItem()),
  "edit-params": () => paramsForm(currentItem()),
  "add-delivery": () => deliveryForm(currentProject(), currentItem(), null),
  "edit-delivery": el => { const it = currentItem(); deliveryForm(currentProject(), it, (it.deliveries || []).find(d => d.id === el.dataset.id)); },
  "delete-delivery": el => {
    const it = currentItem();
    const d = (it.deliveries || []).find(x => x.id === el.dataset.id);
    appConfirm(`確定刪除第 ${d.no} 次交付記錄？${d.history ? "\n（當時的進度快照也會一起刪除；目前的送樣次數不變）" : ""}`, () => { it.deliveries = it.deliveries.filter(x => x !== d); commit(); }, { danger: true, okLabel: "刪除" });
  },
  "next-delivery": () => nextDeliveryForm(currentProject(), currentItem()),
  "cancel-delivery": () => cancelDelivery(currentProject(), currentItem()),
  "add-perf": () => perfForm(currentProject(), currentItem(), null),
  "add-test-result": () => testResultForm(currentProject(), currentItem(), null),
  "edit-perf": el => { const it = currentItem(); perfForm(currentProject(), it, (it.perfRecords || []).find(r => r.id === el.dataset.id)); },
  "delete-perf": el => {
    const it = currentItem();
    const rec = (it.perfRecords || []).find(r => r.id === el.dataset.id);
    appConfirm(`確定刪除測試記錄「${rec.title}」？`, () => { it.perfRecords = it.perfRecords.filter(r => r !== rec); commit(); }, { danger: true, okLabel: "刪除" });
  },
  "item-add-round": () => {
    const p = currentProject(), it = currentItem(), dno = deliveryNo(parentOf(p, it));
    if (dno > 1) changeRepeatCount(p, it, dno, repeatCount(it, dno) + 1); else changeTestCount(p, it, itemTestCount(p, it) + 1);
  },
  "item-set-rounds": () => {
    const p = currentProject(), it = currentItem(), dno = deliveryNo(parentOf(p, it));
    const cur = dno > 1 ? repeatCount(it, dno) : itemTestCount(p, it);
    appPrompt(dno > 1 ? `第 ${dno} 次送樣要跑幾輪（每輪 = ${p.repeatSteps.map(t => t.name).join("＋")}）` : "首次送樣測試驗證次數", String(cur), val => {
      const n = Number(String(val ?? "").trim());
      if (!Number.isInteger(n) || n < 1 || n > 20) { alert("請輸入 1～20 的整數"); return; }
      if (n === cur) return;
      if (dno > 1) changeRepeatCount(p, it, dno, n); else changeTestCount(p, it, n);
    });
  },
  "item-remove-round": () => {
    const p = currentProject(), it = currentItem(), dno = deliveryNo(parentOf(p, it));
    if (dno > 1) changeRepeatCount(p, it, dno, repeatCount(it, dno) - 1); else changeTestCount(p, it, itemTestCount(p, it) - 1);
  },
  "add-step": el => {
    const p = currentProject(), key = el.dataset.set;
    appPrompt(key === "repeat" ? "新增再次送樣步驟（每一輪都會做）：步驟名稱" : "新增首次送樣步驟：步驟名稱", "", name => {
      name = (name || "").trim();
      if (!name) return;
      if (key === "repeat") {
        const t = { id: uid("rs"), name, phase: "test", esc: false, cycle: null };
        p.repeatSteps.push(t);
        // 已在再次送樣的型號，每一輪都補上這個步驟
        p.items.forEach(it => { for (let k = 2; k <= deliveryNo(parentOf(p, it)); k++) for (let j = 1; j <= repeatCount(it, k); j++) it.statuses[repeatStepId(k, j, t.id)] = "待處理"; });
      } else {
        const s = { id: uid("st"), name, phase: "test", esc: false, cycle: null };
        p.steps.push(s);
        p.items.forEach(it => { it.statuses[s.id] = stepAppliesToRow(p, it, s) ? "待處理" : "不適用"; });
      }
      commit();
    });
  },
  "rename-step": el => {
    const s = stepList(currentProject(), el.dataset.set).find(x => x.id === el.dataset.id);
    appPrompt("步驟名稱", s.name, name => { name = (name || "").trim(); if (name) { s.name = name; commit(); } });
  },
  "delete-step": el => {
    const p = currentProject(), key = el.dataset.set;
    const s = stepList(p, key).find(x => x.id === el.dataset.id);
    appConfirm(`確定刪除${key === "repeat" ? "再次送樣" : "首次送樣"}步驟「${s.name}」？\n所有型號在這個步驟的狀態都會刪除，完成度會重新計算。`, () => {
      const match = key === "repeat" ? id => id.startsWith("rp") && id.endsWith("." + s.id) : id => id === s.id || id.startsWith(s.id + "~");
      if (key === "repeat") p.repeatSteps = p.repeatSteps.filter(x => x !== s);
      else p.steps = p.steps.filter(x => x !== s);
      p.items.forEach(it => {
        Object.keys(it.statuses).filter(match).forEach(id => delete it.statuses[id]);
        if (it.schedule) Object.keys(it.schedule).filter(match).forEach(id => delete it.schedule[id]);
        dropOwners(it, match);
      });
      commit();
    }, { danger: true, okLabel: "刪除" });
  },
  "add-sub": el => {
    const s = currentProject().steps.find(x => x.id === el.dataset.step);
    appPrompt(`在「${s.name}」底下新增子步驟：名稱`, "", name => {
      name = (name || "").trim(); if (!name) return;
      (s.subs = s.subs || []).push({ id: uid("ss"), name });
      commit();
    });
  },
  "rename-sub": el => {
    const sub = currentProject().steps.find(x => x.id === el.dataset.step).subs.find(x => x.id === el.dataset.id);
    appPrompt("子步驟名稱", sub.name, name => { name = (name || "").trim(); if (name) { sub.name = name; commit(); } });
  },
  "toggle-sub-parallel": el => {
    const sub = currentProject().steps.find(x => x.id === el.dataset.step).subs.find(x => x.id === el.dataset.id);
    sub.parallel = !sub.parallel;
    commit();
  },
  "move-sub": el => { moveInArray(currentProject().steps.find(x => x.id === el.dataset.step).subs, el.dataset.id, -1); commit(); },
  "delete-sub": el => {
    const p = currentProject(), s = p.steps.find(x => x.id === el.dataset.step), sub = s.subs.find(x => x.id === el.dataset.id);
    appConfirm(`確定刪除「${s.name}」的子步驟「${sub.name}」？\n所有型號在這個子步驟的狀態和日期都會刪除。`, () => {
      s.subs = s.subs.filter(x => x !== sub);
      const k = subKey(s, sub);
      p.items.forEach(it => { delete it.statuses[k]; if (it.schedule) delete it.schedule[k]; if (it.autoStarted) delete it.autoStarted[k]; dropOwners(it, id => id === k); });
      commit();
    }, { danger: true, okLabel: "刪除" });
  },
  "move-step": el => { moveInArray(stepList(currentProject(), el.dataset.set), el.dataset.id, Number(el.dataset.dir)); commit(); },
  "export-backup": () => {
    db.exportedAt = new Date().toISOString();   // 同事載入後看得到這份進度是什麼時候匯出的
    saveDB(db);
    downloadFile(`專案管理備份_${todayISO()}.json`, JSON.stringify(db, null, 2), "application/json");
  },
};

const CHANGES = {
  "change-part": el => {
    const p = currentProject(), m = parentOf(p, currentItem());
    const s = rowSteps(p, m).find(x => x.id === el.dataset.step);
    if (!s) return;
    const cur = changePartsOf(m, s.id) || [];
    const parts = changePartOptions(m).filter(x => x === el.dataset.part ? el.checked : cur.includes(x));
    if (changePartsLoss(p, m, s, parts).length) el.checked = !el.checked;   // 先還原勾選，確認後才改
    setChangeParts(p, m, s, parts);
  },
  // 只存檔、不重畫整頁，才能用 Tab 鍵一路往下填
  owner: el => {
    const it = currentItem(), id = el.dataset.step;
    const save = name => {
      setStepOwner(it, id, name);
      commit();
      if (!phoneGantt()) document.querySelector(`select[data-change="owner"][data-step="${CSS.escape(id)}"]`)?.focus();   // 電腦上可以繼續用鍵盤
    };
    if (el.value !== OWNER_NEW) { save(el.value); return; }
    el.value = stepOwner(it, id);   // 取消輸入時維持原本的負責人
    appPrompt("輸入負責人的名字：", "", v => { if (v.trim() && currentItem() === it) save(v.trim()); });
  },
  status: el => {
    const p = currentProject();
    const it = p.items.find(i => i.id === el.dataset.item);
    it.statuses[el.dataset.step] = el.value;
    // 交付步驟：馬達與 PCB 一起交付，另一列同步
    const other = partnerRow(p, it);
    if (other && isDeliverStep(p, it, el.dataset.step) && other.statuses[el.dataset.step] !== undefined) other.statuses[el.dataset.step] = el.value;
    commit();
  },
  sched: el => {
    const p = currentProject(), it = currentItem();
    const err = setStepSchedule(it, el.dataset.step, el.dataset.field, el.value);
    if (err) { alert(err); render(); return; }
    const other = partnerRow(p, it);
    if (other && isDeliverStep(p, it, el.dataset.step)) {
      other.schedule = other.schedule || {};
      if (it.schedule && it.schedule[el.dataset.step]) other.schedule[el.dataset.step] = { ...it.schedule[el.dataset.step] };
      else delete other.schedule[el.dataset.step];
    }
    commit();
  },
  "step-phase": el => {
    const p = currentProject();
    const s = stepList(p, el.dataset.set).find(x => x.id === el.dataset.id);
    const before = stepRowsSnapshot(p, s);
    s.phase = el.value;
    if (el.dataset.set !== "repeat") reapplyStep(p, s, before);   // 交付步驟馬達與 PCB 都要做
    commit();
  },
  "step-module": el => {
    const p = currentProject();
    const s = p.steps.find(x => x.id === el.dataset.id);
    const before = stepRowsSnapshot(p, s);
    s.esc = el.value === "PCB";
    if (el.value) s.module = el.value; else delete s.module;
    // 沒勾這個項目的型號改為不適用；PCB 步驟在有 PCB 列的型號改由 PCB 列做
    reapplyStep(p, s, before);
    commit();
  },
  "import-backup": el => {
    const file = el.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      let data;
      try { data = JSON.parse(reader.result); } catch (e) { alert("檔案不是有效的 JSON 備份"); return; }
      if (!data || !Array.isArray(data.projects)) { alert("這不是專案管理系統的備份檔"); return; }
      if (cloud) { cloudImport(data); return; }
      appConfirm(`備份內有 ${data.projects.length} 個專案。\n匯入後會取代目前所有資料，確定要匯入？`, () => {
        data.projects.forEach(normalizeProject);
        // 舊備份沒有帳號：沿用目前的帳號，避免匯入後無法登入
        if (!Array.isArray(data.users) || !data.users.length) data.users = db.users;
        ensureUsers(data);
        if (!data.users.some(u => u.id === sessionUserId)) data.users.push(currentUser());
        db = data;
        driveMarkStale();
        navHistory = [];
        view = { page: "home", projectId: null, tab: "items" };
        commit();
      }, { danger: true, okLabel: "匯入並取代" });
    };
    reader.readAsText(file);
    el.value = "";
  },
};

// 事件委派：畫面每次重畫都不必重新綁定
document.addEventListener("click", e => {
  const el = e.target.closest("[data-action]");
  if (!el || !document.getElementById("app").contains(el)) return;
  if (cloudMode() ? !cloudActionAllowed(el.dataset.action) : !canEdit() && !SALES_ALLOWED.has(el.dataset.action)) return;   // 業務 / 未登入：只能瀏覽
  const fn = ACTIONS[el.dataset.action];
  if (fn) { e.stopPropagation(); fn(el); }
});
document.addEventListener("change", e => {
  const el = e.target.closest("[data-change]");
  if (!el || !(cloudMode() ? cloudActionAllowed(el.dataset.change) : canEdit())) return;
  const fn = CHANGES[el.dataset.change];
  if (fn && !waitForDatePick(el, fn)) fn(el);
});

Object.assign(ACTIONS, AUTH_ACTIONS, SALES_ACTIONS_MAP, DRIVE_ACTIONS, CLOUD_ACTIONS, GANTT_ACTIONS, ITEMS_PHONE_ACTIONS, CHANGELOG_ACTIONS);
render();
// 滑鼠滾輪停在已選取的數字欄位上會偷偷改數字（例如輪數 1 變 10）→ 先取消選取
document.addEventListener("wheel", e => { const el = document.activeElement; if (el && el.type === "number" && e.target === el) el.blur(); }, { passive: true });
// 程式開著跨過午夜：切回視窗時再檢查一次
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && autoStartSteps()) render(); });
