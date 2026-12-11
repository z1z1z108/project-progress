// ---- 業務版畫面（唯讀，用業務看得懂的方式呈現） ----
// 一個型號 = 馬達列＋PCB 列合在一起看；只顯示「目前狀態、各階段進度、預計時程、交付與客戶反饋」，不顯示工程細節

function salesRows(p, m) { return [m, escRowOf(p, m)].filter(Boolean); }
function salesProgress(p, m) { const rows = salesRows(p, m); return rows.reduce((s, r) => s + itemProgress(p, r), 0) / rows.length; }

// 這一次送樣的各階段狀態（馬達與 PCB 合併）
// 第 1 次送樣看首次送樣步驟；第 2 次起只看這一次的「設計變更、樣品測試」，交付看有沒有這一次的交付記錄
function salesPhases(p, m) {
  const dno = deliveryNo(m), rows = salesRows(p, m);
  return PHASES.map(ph => {
    let total = 0, done = 0, started = false;
    const ends = [];
    if (dno > 1 && ph.key === "deliver") {
      const d = deliveryOf(m, dno);
      return { ...ph, total: 1, done: d ? 1 : 0, state: d ? "done" : "todo", end: d?.date || "" };
    }
    rows.forEach(r => rowSteps(p, r)
      .filter(s => s.phase === ph.key && r.statuses[s.id] !== "不適用" && (dno > 1 ? s.repeat && s.repeat.k === dno : !s.repeat))
      .forEach(s => {
        total++;
        const st = r.statuses[s.id];
        if (st === "已完成") done++;
        if (st === "進行中" || st === "已完成") started = true;
        const e = stepSchedule(r, s.id).end;
        if (e) ends.push(e);
      }));
    const state = !total ? "skip" : done === total ? "done" : started ? "doing" : "todo";
    return { ...ph, total, done, state, end: ends.sort().pop() || "" };
  }).filter(x => x.state !== "skip");
}
const SALES_PHASE_WORD = { design: "設計中", build: "樣品製作中", test: "樣品測試中", deliver: "準備交付樣品" };
const SALES_PHASE_ICON = { design: "✏️", build: "🔧", test: "🧪", deliver: "🚚" };

// 業務看的狀態：用一句話說明現在在做什麼
function salesStatus(p, m) {
  const dno = deliveryNo(m), d = deliveryOf(m, dno);
  if (d) {
    if (d.result === "客戶確認通過") return { key: "pass", text: "客戶確認通過", icon: "✅", cls: "bg-emerald-100 text-emerald-700" };
    if (d.result === "需修改（再次送樣）") return { key: "revise", text: `客戶要求修改，準備第 ${dno + 1} 次送樣`, icon: "🔁", cls: "bg-rose-100 text-rose-700" };
    return { key: "waiting", text: `第 ${dno} 次樣品已交付，等待客戶回覆`, icon: "📦", cls: "bg-amber-100 text-amber-700" };
  }
  const cur = salesPhases(p, m).find(x => x.state !== "done");
  const pre = dno > 1 ? `第 ${dno} 次送樣・` : "";
  if (!cur) return { key: "dev", text: `${pre}準備交付樣品`, icon: "🚚", cls: PHASE_CLASS.deliver };
  const word = cur.key === "design" && dno > 1 ? "依客戶意見修改設計中" : SALES_PHASE_WORD[cur.key];
  return { key: "dev", text: pre + word, icon: SALES_PHASE_ICON[cur.key], cls: PHASE_CLASS[cur.key] };
}

// 時程：預計完成日（所有排程中最晚的結束日）與是否趕得上交期
function salesSchedule(p, m) {
  const rows = salesRows(p, m);
  const ends = rows.flatMap(r => rowSteps(p, r).filter(s => r.statuses[s.id] !== "不適用").map(s => stepSchedule(r, s.id).end).filter(Boolean)).sort();
  const finish = ends.pop() || "";
  const dueISO = parseDueDate(m.due);
  const lateSteps = rows.reduce((n, r) => n + itemOverdueSteps(p, r).length, 0);
  const dueLate = itemDueOverdueDays(p, m);
  let health = null;
  if (deliveryOf(m, deliveryNo(m))) health = null;
  else if (dueLate) health = { key: "late", text: `已超過交期 ${dueLate} 天`, cls: "bg-rose-100 text-rose-700" };
  else if (lateSteps) health = { key: "late", text: "部分進度落後", cls: "bg-rose-100 text-rose-700" };
  else if (finish && dueISO && finish > dueISO) health = { key: "late", text: "預計會晚於交期", cls: "bg-amber-100 text-amber-700" };
  else if (finish) health = { key: "ok", text: "進度正常", cls: "bg-emerald-50 text-emerald-700" };
  return { finish, health };
}
function salesLastFeedback(m) {
  return [...(m.deliveries || [])].sort((a, b) => b.no - a.no).find(d => d.feedback || d.requests) || null;
}

const SALES_FILTERS = [
  ["all", "全部"], ["dev", "開發中"], ["waiting", "等待客戶回覆"], ["revise", "客戶要求修改"], ["pass", "已確認通過"], ["late", "進度落後"],
];
function salesMatches(p, m, f) {
  if (!f || f === "all") return true;
  if (f === "late") return salesSchedule(p, m).health?.key === "late";
  return salesStatus(p, m).key === f;
}

function salesStatCards(list) {
  const n = k => list.filter(([p, m]) => k === "late" ? salesSchedule(p, m).health?.key === "late" : salesStatus(p, m).key === k).length;
  const f = view.salesFilter || "all";
  return `
  <div class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 mb-5">
    ${SALES_FILTERS.map(([k, label]) => {
      const count = k === "all" ? list.length : n(k);
      const tone = { late: "text-rose-600", revise: "text-rose-600", waiting: "text-amber-600", pass: "text-emerald-600" }[k] || "text-slate-800";
      return `<button data-action="sales-filter" data-filter="${k}" class="bg-white rounded-xl shadow-sm p-3 text-center hover:shadow-md transition ${f === k ? "ring-2 ring-slate-800" : ""}">
        <div class="text-xs text-slate-500">${label}</div>
        <div class="text-2xl font-bold ${count ? tone : "text-slate-300"} mt-0.5">${count}</div>
        <div class="text-[10px] text-slate-400">款</div>
      </button>`;
    }).join("")}
  </div>`;
}

// 小型階段進度條：● 已完成 ◐ 進行中 ○ 未開始
function salesTracker(p, m, big) {
  const phases = salesPhases(p, m);
  const dot = { done: "bg-emerald-500 text-white", doing: "bg-blue-500 text-white ring-4 ring-blue-100", todo: "bg-slate-200 text-slate-400" };
  return `<div class="flex items-start">
    ${phases.map((ph, i) => `
      <div class="flex-1 flex flex-col items-center text-center min-w-0">
        <div class="flex items-center w-full">
          <div class="flex-1 h-0.5 ${i === 0 ? "invisible" : phases[i - 1].state === "done" ? "bg-emerald-400" : "bg-slate-200"}"></div>
          <div class="${big ? "w-9 h-9 text-base" : "w-6 h-6 text-[11px]"} rounded-full flex items-center justify-center shrink-0 ${dot[ph.state]}">${ph.state === "done" ? "✓" : i + 1}</div>
          <div class="flex-1 h-0.5 ${i === phases.length - 1 ? "invisible" : ph.state === "done" ? "bg-emerald-400" : "bg-slate-200"}"></div>
        </div>
        <div class="${big ? "text-sm mt-2" : "text-[11px] mt-1"} ${ph.state === "doing" ? "font-semibold text-blue-700" : ph.state === "done" ? "text-slate-600" : "text-slate-400"} truncate w-full px-1">${ph.label}</div>
        ${big ? `<div class="text-xs mt-0.5 ${ph.state === "doing" ? "text-blue-600" : "text-slate-400"}">${{ done: "已完成", doing: "進行中", todo: "未開始" }[ph.state]}</div>
          <div class="text-[11px] text-slate-400 mt-0.5">${ph.end ? `${ph.state === "done" ? "" : "預計 "}${shortDate(ph.end)}` : "&nbsp;"}</div>` : ""}
      </div>`).join("")}
  </div>`;
}

function salesModelCard(p, m) {
  const st = salesStatus(p, m), sc = salesSchedule(p, m), ratio = salesProgress(p, m);
  const fb = salesLastFeedback(m);
  return `
  <div data-action="sales-open" data-project="${p.id}" data-id="${m.id}" class="bg-white rounded-xl shadow-sm p-4 hover:shadow-md transition cursor-pointer flex flex-col gap-3">
    <div class="flex items-start justify-between gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <span class="text-xl font-bold text-slate-800">${esc(m.model)}</span>
          <span class="text-[11px] px-1.5 py-0.5 rounded border text-slate-500">${esc(m.config || "")}</span>
          ${deliveryNo(m) > 1 ? `<span class="text-[11px] px-1.5 py-0.5 rounded bg-orange-100 text-orange-700">第 ${deliveryNo(m)} 次送樣</span>` : ""}
        </div>
        <div class="text-xs text-slate-500 mt-0.5 truncate">${esc(m.spec) || "&nbsp;"}</div>
      </div>
      <div class="text-right shrink-0">
        <div class="text-2xl font-bold text-slate-700">${Math.round(ratio * 100)}<span class="text-sm">%</span></div>
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-1.5">
      <span class="px-2 py-1 rounded-lg text-xs font-medium ${st.cls}">${st.icon} ${esc(st.text)}</span>
      ${sc.health ? `<span class="px-2 py-1 rounded-lg text-xs ${sc.health.cls}">${esc(sc.health.text)}</span>` : ""}
    </div>
    ${salesTracker(p, m, false)}
    <div class="grid grid-cols-3 gap-2 text-center text-xs bg-slate-50 rounded-lg py-2">
      <div><div class="text-slate-400">樣品數量</div><div class="font-semibold text-slate-700">${esc(m.qty) || "—"} pcs</div></div>
      <div><div class="text-slate-400">客戶交期</div><div class="font-semibold text-slate-700">${esc(m.due) || "—"}</div></div>
      <div><div class="text-slate-400">預計完成</div><div class="font-semibold text-slate-700">${sc.finish ? shortDate(sc.finish) : "尚未排程"}</div></div>
    </div>
    ${fb ? `<div class="text-xs text-slate-600 border-t pt-2"><span class="text-slate-400">第 ${fb.no} 次客戶反饋：</span>${esc([fb.feedback, fb.requests && `要求：${fb.requests}`].filter(Boolean).join("；").replace(/\s+/g, " "))}</div>` : ""}
  </div>`;
}

function salesProjectSection(p, showTitle) {
  const f = view.salesFilter || "all";
  const models = modelRows(p).filter(m => salesMatches(p, m, f));
  return `
  <section class="mb-6">
    ${showTitle ? `<div class="flex items-baseline justify-between gap-3 mb-3">
      <h3 class="font-semibold text-slate-800 text-base">📁 ${esc(p.name)}</h3>
      <span class="text-xs text-slate-500">${modelRows(p).length} 款・整體完成 ${pct(projectProgress(p))}</span>
    </div>` : ""}
    ${models.length ? `<div class="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-3 gap-4">${models.map(m => salesModelCard(p, m)).join("")}</div>`
      : `<p class="text-sm text-slate-400 bg-white rounded-xl p-6 text-center">${f === "all" ? "這個專案還沒有型號" : "沒有符合篩選的型號"}</p>`}
  </section>`;
}

// 載入同事傳來的進度檔（JSON）：只換專案資料，這台電腦的登入設定不變
function salesLoadBar() {
  if (cloudMode()) return "";   // 網頁版登入後就是雲端最新進度
  const when = db.exportedAt ? new Date(db.exportedAt) : null;
  const fmt = d => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `
  <div class="bg-white rounded-xl shadow-sm px-4 py-3 mb-4 flex flex-wrap items-center justify-between gap-3">
    <div class="text-sm text-slate-600">${db.projects.length
      ? `📄 目前顯示的進度${when ? `：<b>${fmt(when)}</b> 匯出` : ""}${db.loadedFile ? `<span class="text-slate-400">（${esc(db.loadedFile)}）</span>` : ""}`
      : `📂 目前沒有資料：請按右邊「載入進度檔」，選擇同事傳給你的 JSON 檔。`}</div>
    <div class="flex flex-wrap gap-2">
    <label class="bg-teal-600 text-white hover:bg-teal-500 rounded-lg px-4 py-2 text-sm font-medium cursor-pointer">📂 載入進度檔<input type="file" accept=".json,application/json" data-change="viewer-import" class="hidden"></label></div>
  </div>`;
}
// 讀取進度檔內容；不是有效的進度檔就回傳 null
function parseProgress(text) {
  try {
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.projects)) return null;
    data.projects.forEach(normalizeProject);
    return data;
  } catch (e) { return null; }
}
// 這台電腦有管理員編輯的資料（不是載入來的副本）時，載入前要先確認
const VIEWER_OVERWRITE_MESSAGE = "這台電腦裡有管理員編輯的專案資料。\n載入進度檔會取代它，沒有備份就無法復原。\n\n確定要取代嗎？";
function viewerWouldOverwrite() { return db.projects.length > 0 && !db.viewerCopy; }
function applyProgress(data, source) {
  db.projects = data.projects;
  db.exportedAt = data.exportedAt || null;
  db.loadedFile = source;
  db.viewerCopy = true;
  saveDB(db);
  navHistory = [];
  view = { page: "home", projectId: null, tab: "items" };
  render();
}
document.addEventListener("change", e => {
  const el = e.target.closest("[data-change=viewer-import]");
  if (!el || !el.files[0]) return;
  const file = el.files[0];
  const reader = new FileReader();
  reader.onload = () => {
    const data = parseProgress(reader.result);
    if (!data) { alert("這不是專案管理系統的進度檔"); return; }
    const apply = () => { applyProgress(data, file.name); driveMarkStale(); alert(`已載入 ${file.name}：${data.projects.length} 個專案`); };
    if (viewerWouldOverwrite()) appConfirm(VIEWER_OVERWRITE_MESSAGE, apply, { danger: true, okLabel: "取代" }); else apply();
  };
  reader.readAsText(file);
  el.value = "";
});

function renderSalesHome() {
  const list = db.projects.flatMap(p => modelRows(p).map(m => [p, m]));
  return `
  ${salesLoadBar()}
  <p class="text-sm text-slate-500 mb-4">各型號樣品的開發進度、預計完成日與客戶反饋。點型號可以看詳細時程。</p>
  ${salesStatCards(list)}
  ${db.projects.map(p => salesProjectSection(p, true)).join("") || `<p class="text-sm text-slate-400 bg-white rounded-xl p-8 text-center">${cloudMode() ? "目前沒有專案" : "目前沒有專案，請先載入進度檔"}</p>`}`;
}
function renderSalesProject() {
  const p = currentProject();
  const list = modelRows(p).map(m => [p, m]);
  return `
  <div class="flex flex-wrap items-start justify-between gap-3 mb-4">
    <p class="text-sm text-slate-500">${esc(p.description || "")}</p>
    <button data-action="export-csv" class="border rounded-lg px-3 py-1.5 text-sm bg-white hover:bg-slate-100 shrink-0">⬇ 匯出 CSV</button>
  </div>
  ${salesStatCards(list)}
  ${salesProjectSection(p, false)}`;
}

function renderSalesItem() {
  const p = currentProject(), m = parentOf(p, currentItem());
  const st = salesStatus(p, m), sc = salesSchedule(p, m), ratio = salesProgress(p, m);
  const esc0 = escRowOf(p, m);
  const deliveries = [...(m.deliveries || [])].sort((a, b) => b.no - a.no);
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <div class="flex flex-wrap items-start justify-between gap-4">
      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-2xl font-bold text-slate-800">${esc(m.model)}</span>
          <span class="text-xs px-2 py-0.5 rounded-full border text-slate-500">${esc(m.config || "")}</span>
          ${deliveryNo(m) > 1 ? `<span class="text-xs px-2 py-0.5 rounded-full bg-orange-100 text-orange-700">第 ${deliveryNo(m)} 次送樣</span>` : ""}
          <button data-action="export-item-csv" data-id="${m.id}" class="border rounded-lg px-2.5 py-1 text-xs bg-white hover:bg-slate-100">⬇ 匯出 CSV</button>
        </div>
        <div class="text-sm text-slate-600 mt-1">${esc(m.spec) || ""}</div>
        <div class="flex flex-wrap items-center gap-2 mt-3">
          <span class="px-3 py-1.5 rounded-lg text-sm font-medium ${st.cls}">${st.icon} ${esc(st.text)}</span>
          ${sc.health ? `<span class="px-3 py-1.5 rounded-lg text-sm ${sc.health.cls}">${esc(sc.health.text)}</span>` : ""}
        </div>
        ${m.stage ? `<p class="text-sm text-slate-600 mt-2"><span class="text-slate-400">目前說明：</span>${esc(m.stage)}</p>` : ""}
      </div>
      <div class="grid grid-cols-3 gap-3 text-center">
        <div class="bg-slate-50 rounded-lg px-4 py-2"><div class="text-xs text-slate-400">樣品數量</div><div class="text-lg font-semibold text-slate-800">${esc(m.qty) || "—"}<span class="text-xs"> pcs</span></div></div>
        <div class="bg-slate-50 rounded-lg px-4 py-2"><div class="text-xs text-slate-400">客戶交期</div><div class="text-lg font-semibold text-slate-800">${esc(m.due) || "—"}</div></div>
        <div class="bg-slate-50 rounded-lg px-4 py-2"><div class="text-xs text-slate-400">預計完成</div><div class="text-lg font-semibold text-slate-800">${sc.finish ? sc.finish.slice(5).replace("-", "/") : "未排程"}</div></div>
      </div>
    </div>
    <div class="flex items-center gap-3 mt-4">
      <div class="flex-1">${progressBar(ratio, "h-3")}</div>
      <span class="text-lg font-bold text-slate-700">${Math.round(ratio * 100)}%</span>
    </div>
    ${esc0 ? `<p class="text-xs text-slate-500 mt-1">${esc(rowLabel(p, m))} ${Math.round(itemProgress(p, m) * 100)}%・PCB ${Math.round(itemProgress(p, esc0) * 100)}%（${esc(rowLabel(p, m))}與 PCB 一起交付）</p>` : ""}
    ${m.note ? `<p class="text-sm text-slate-600 mt-3 bg-slate-50 rounded-lg p-3"><span class="text-slate-400">備註：</span>${esc(m.note)}</p>` : ""}
  </div>

  ${salesSpecsCard(m)}

  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <h3 class="font-semibold text-slate-800 mb-4">🗺 ${deliveryNo(m) > 1 ? `第 ${deliveryNo(m)} 次送樣進度` : "樣品開發進度"}</h3>
    ${salesTracker(p, m, true)}
    <p class="text-xs text-slate-400 mt-4">日期為工程排定的預計完成日；實際日期以工程更新為準。</p>
  </div>

  ${renderSalesGantt(p, m)}

  ${salesPerfCard(m)}

  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <h3 class="font-semibold text-slate-800 mb-3">📦 送樣與客戶反饋</h3>
    ${deliveries.length ? `<ol class="relative border-l-2 border-orange-200 ml-2 space-y-4">${deliveries.map(d => `
      <li class="ml-5">
        <span class="absolute -left-[9px] w-4 h-4 rounded-full ${d.no === deliveryNo(m) ? "bg-orange-500" : "bg-orange-200"} border-2 border-white"></span>
        <div class="flex flex-wrap items-center gap-2">
          <span class="font-semibold text-slate-800">第 ${d.no} 次送樣</span>
          <span class="px-2 py-0.5 rounded-full text-xs ${DELIVERY_RESULT_CLASS[d.result] || "bg-slate-100 text-slate-600"}">${esc(d.result)}</span>
          <span class="text-xs text-slate-500">${esc(d.date) || "日期未填"}${d.qty ? `・${esc(d.qty)} pcs` : ""}</span>
        </div>
        ${d.content ? `<div class="text-sm text-slate-700 mt-1"><span class="text-xs text-slate-400">交付內容：</span>${esc(d.content)}</div>` : ""}
        ${d.feedback ? `<div class="text-sm text-slate-700 mt-1 whitespace-pre-line"><span class="text-xs text-slate-400">客戶反饋：</span>${esc(d.feedback)}</div>` : ""}
        ${d.requests ? `<div class="text-sm text-rose-700 mt-1 whitespace-pre-line"><span class="text-xs text-slate-400">客戶要求修改：</span>${esc(d.requests)}</div>` : ""}
      </li>`).join("")}</ol>` : `<p class="text-sm text-slate-400">還沒有送樣記錄。</p>`}
  </div>

`;
}
// 產品規格（放在型號頁上方）
function salesSpecsCard(m) {
  const pr = m.params || {};
  const filled = MOTOR_PARAMS.some(f => pr[f.key]);
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <h3 class="font-semibold text-slate-800 mb-3">⚙ 產品規格</h3>
    ${filled ? `<div class="grid grid-cols-2 sm:grid-cols-5 gap-3">
      ${MOTOR_PARAMS.map(f => `<div class="bg-slate-50 rounded-lg px-3 py-2"><div class="text-xs text-slate-500">${f.label}</div><div class="text-lg font-semibold text-slate-800">${esc(pr[f.key]) || `<span class="text-slate-300">—</span>`}</div></div>`).join("")}
    </div>
    ${pr.slots && pr.poles ? `<p class="text-xs text-slate-500 mt-2">槽極配置：${esc(pr.slots)}N${esc(pr.poles)}P</p>` : ""}` : `<p class="text-sm text-slate-400">工程尚未填寫產品參數。</p>`}
    ${pr.other ? `<p class="text-sm text-slate-600 mt-2 whitespace-pre-line">${esc(pr.other)}</p>` : ""}
  </div>`;
}
// 測試結果：每筆送樣測試的重點數字＋完整數據表（唯讀）
function salesPerfCard(m) {
  const recs = m.perfRecords || [];
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">
    <h3 class="font-semibold text-slate-800 mb-3">📈 測試結果</h3>
    ${recs.length ? recs.map(rec => `
    <div id="perf-${rec.id}" class="border rounded-lg mb-4 last:mb-0 scroll-mt-4">
      <div class="px-4 py-3 bg-slate-50 border-b rounded-t-lg">
        <div class="font-semibold text-slate-800">${esc(rec.title)}
          ${rec.delivery ? `<span class="ml-1 px-2 py-0.5 rounded-full text-xs bg-orange-100 text-orange-700">第 ${rec.delivery} 次送樣</span>` : ""}
          ${rec.round ? `<span class="ml-1 px-2 py-0.5 rounded-full text-xs bg-indigo-100 text-indigo-700">${esc(rec.round)}</span>` : ""}
          ${rec.date ? `<span class="ml-1 text-xs font-normal text-slate-500">${esc(rec.date)}</span>` : ""}</div>
        <div class="text-xs text-slate-600 mt-1">匝數 <b>${esc(rec.turns) || "—"}</b> ｜ 螺旋槳 <b>${esc(rec.prop) || "—"}</b> ｜ 電調 <b>${esc(rec.esc) || "—"}</b></div>
        ${perfSummary(rec.rows || []).length ? `<div class="flex flex-wrap gap-2 mt-2">${perfSummary(rec.rows).map(t => `<span class="px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 text-xs font-medium">${esc(t)}</span>`).join("")}</div>` : ""}
      </div>
      <div class="overflow-x-auto">
        <table class="text-xs w-full">
          <thead class="bg-slate-700 text-white"><tr>${PERF_COLS.map(c => `<th class="px-2 py-1.5 font-medium whitespace-nowrap text-right">${c.label}<div class="text-[10px] text-slate-300 font-normal">(${c.unit})</div></th>`).join("")}</tr></thead>
          <tbody>${(rec.rows || []).map(r => `<tr class="border-b last:border-0 hover:bg-slate-50">${r.map(v => `<td class="px-2 py-1 text-right tabular-nums whitespace-nowrap">${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody>
        </table>
      </div>
      ${rec.note ? `<p class="text-xs text-slate-600 px-4 py-2 border-t whitespace-pre-line">${esc(rec.note)}</p>` : ""}
    </div>`).join("") : `<p class="text-sm text-slate-400">還沒有測試記錄。</p>`}
  </div>`;
}
// 測試記錄對應到甘特圖的哪個測試步驟：T0/T1… 對首次送樣的測試；第 2 次起對該次送樣最後一個樣品測試
function salesPerfForStep(p, m, s) {
  const recs = m.perfRecords || [];
  if (s.repeat) {
    const last = rowSteps(p, m).filter(x => x.repeat && x.repeat.k === s.repeat.k && x.phase === "test" && m.statuses[x.id] !== "不適用").pop();
    return last && last.id === s.id ? recs.filter(r => r.delivery === s.repeat.k) : [];
  }
  if (!(s.cycle && s.cycle.kind === "test")) return [];
  const first = r => !r.delivery || r.delivery === 1;
  const out = recs.filter(r => first(r) && r.round === `T${s.cycle.round}`);
  // 沒指定對應測試的首次送樣記錄：放在首次送樣最後一個測試步驟
  const lastTest = rowSteps(p, m).filter(x => !x.repeat && x.cycle && x.cycle.kind === "test" && m.statuses[x.id] !== "不適用").pop();
  if (lastTest && lastTest.id === s.id) out.push(...recs.filter(r => first(r) && !r.round));
  return out;
}

function renderSalesHelp() {
  const li = t => `<li class="ml-5 list-disc">${t}</li>`;
  return `
  <div class="bg-white rounded-xl shadow-sm p-6 max-w-3xl text-sm text-slate-700 space-y-4">
    <section><h3 class="font-semibold mb-1">業務版說明</h3><ul>
      ${li(cloudMode() ? "用管理員分享的 Google 帳號登入。只有專案負責人可以修改自己的專案，其他人只能查看。" : "「一般登入」只能查看，不能修改；資料由工程（管理員）更新。")}
      ${li("「專案總覽」列出所有型號；上方的數字卡可以篩選：開發中、等待客戶回覆、客戶要求修改、已確認通過、進度落後。")}
      ${li("每張型號卡片顯示：目前狀態、完成度、四個階段（設計 → 樣品製作 → 測試 → 交付）、樣品數量、客戶交期、預計完成日與最近一次客戶反饋。")}
      ${li("點型號卡片可以看詳細：各階段的預計完成日、甘特圖（工程排定的每個步驟；測試步驟後面會顯示測試結果）、每次送樣的交付內容與客戶反饋、產品規格與測試結果。")}
    </ul></section>
    <section><h3 class="font-semibold mb-1">載入最新進度</h3><ul>
      ${cloudMode() ? li("登入後就是最新進度，網頁開著時每 30 秒會自動檢查一次；也可以按上方的「🔄 更新」。") : `${li("工程會把進度存成 JSON 檔傳給你（Email / LINE）。在「樣品進度總覽」按「📂 載入進度檔」選這個檔案，就會換成最新進度；上方會顯示這份進度的匯出時間。")}
      ${li("資料只存在你這台電腦的瀏覽器；收到新的檔案時再載入一次即可。")}`}
    </ul></section>
    <section><h3 class="font-semibold mb-1">狀態說明</h3><ul>
      ${li("<b>設計中 / 樣品製作中 / 樣品測試中 / 準備交付樣品</b>：樣品開發中，目前做到的階段。")}
      ${li("<b>等待客戶回覆</b>：樣品已交付給客戶，等客戶測試結果。")}
      ${li("<b>客戶要求修改</b>：客戶有修改意見，工程會再做一次送樣（第 2 次、第 3 次…）。")}
      ${li("<b>進度正常 / 預計會晚於交期 / 部分進度落後 / 已超過交期</b>：用工程排定的日期和客戶交期比較。")}
    </ul></section>
    <section><h3 class="font-semibold mb-1">登出</h3><ul>${li("用完請按左下角「登出」；關掉瀏覽器也會自動登出。")}</ul></section>
  </div>`;
}

// ---- 業務版甘特圖（唯讀） ----
// 「階段」：每次送樣的設計、製作、測試、交付各一條（馬達＋PCB 合併）；「詳細步驟」：工程排定的每個步驟
function salesGanttRows(p, m, mode) {
  const rows = salesRows(p, m), dno = deliveryNo(m), out = [];
  const roll = sts => sts.every(x => x === "已完成") ? "已完成" : sts.some(x => x === "進行中" || x === "已完成") ? "進行中" : "待處理";
  if (mode === "detail") {
    rows.forEach(r => {
      const tag = isEscRow(r) ? "PCB・" : (rows.length > 1 ? "馬達・" : "");
      rowSteps(p, r).filter(s => r.statuses[s.id] !== "不適用").forEach(s => {
        const sc = stepSchedule(r, s.id);
        out.push({ key: `${r.id}|${s.id}`, label: tag + s.name, start: sc.start, end: sc.end, status: r.statuses[s.id] || "待處理", owner: stepOwner(r, s.id), group: !!stepSubs(r, s).length, perf: isEscRow(r) ? [] : salesPerfForStep(p, m, s) });
        stepSubs(r, s).forEach(sub => {
          const k = subKey(s, sub), ss = stepSchedule(r, k);
          if (r.statuses[k] !== "不適用") out.push({ key: `${r.id}|${k}`, label: sub.name, sub: true, start: ss.start, end: ss.end, status: r.statuses[k] || "待處理", owner: effectiveOwner(r, k) });
        });
      });
    });
    return out;
  }
  for (let k = 1; k <= dno; k++) {
    if (dno > 1) out.push({ heading: k === 1 ? "第 1 次送樣" : `第 ${k} 次送樣` });
    PHASES.forEach(ph => {
      if (k > 1 && ph.key === "deliver") {
        const d = deliveryOf(m, k);
        if (d && d.date) out.push({ label: "交付客戶", start: d.date, end: d.date, status: "已完成", milestone: true });
        return;
      }
      const list = [];
      rows.forEach(r => rowSteps(p, r).filter(s => s.phase === ph.key && r.statuses[s.id] !== "不適用" && (k > 1 ? s.repeat && s.repeat.k === k : !s.repeat))
        .forEach(s => list.push({ st: r.statuses[s.id] || "待處理", ...stepSchedule(r, s.id) })));
      if (!list.length) return;
      const starts = list.map(x => x.start).filter(Boolean).sort(), ends = list.map(x => x.end).filter(Boolean).sort();
      const label = k > 1 ? ({ design: "設計變更", test: "樣品測試" }[ph.key] || ph.label) : ph.label;
      out.push({ label, start: starts[0], end: ends[ends.length - 1], status: roll(list.map(x => x.st)) });
    });
  }
  return out;
}
function renderSalesGantt(p, m) {
  const mode = "detail";
  const rows = salesGanttRows(p, m, mode);
  const placed = rows.filter(r => r.start && r.end);
  const today = isoToDay(todayISO());
  const dueISO = parseDueDate(m.due), dueDay = dueISO ? isoToDay(dueISO) : null;
  const toggle = `<div class="flex border rounded-lg overflow-hidden text-xs">
    ${[["phase", "階段"], ["detail", "詳細步驟"]].map(([k, l]) => `<button data-action="sales-gantt" data-mode="${k}" class="px-3 py-1 ${mode === k ? "bg-slate-800 text-white" : "hover:bg-slate-100"}">${l}</button>`).join("")}</div>`;
  const head = `<div class="flex flex-wrap items-center justify-between gap-3 mb-3">
    <h3 class="font-semibold text-slate-800">📅 甘特圖（預計時程）</h3>
    <div class="flex flex-wrap items-center gap-3">
      <div class="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-500">
        <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-emerald-500 inline-block"></i>已完成</span>
        <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-blue-500 inline-block"></i>進行中</span>
        <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-slate-400 inline-block"></i>未開始</span>
        <span class="flex items-center gap-1"><i class="w-3 h-3 rounded bg-rose-500 inline-block"></i>落後</span>
        <span class="flex items-center gap-1"><i class="w-0.5 h-3 bg-rose-500 inline-block"></i>今天</span>
        ${dueISO ? `<span class="flex items-center gap-1"><i class="h-3 border-l-2 border-dashed border-amber-500 inline-block"></i>客戶交期</span>` : ""}
      </div>
    </div></div>`;
  if (!placed.length) return `<div class="bg-white rounded-xl shadow-sm p-5 mb-4">${head}<p class="text-sm text-slate-400 py-6 text-center">工程還沒排定日期，排好後這裡會顯示時程。</p></div>`;

  if (phoneGantt()) {
    const perfLinks = r => (r.perf || []).map(rec => `<a href="#perf-${rec.id}" class="block rounded-lg px-3 py-2 mt-1 bg-emerald-50 border border-emerald-200 text-emerald-700 text-sm">📈 ${esc(rec.title)}${perfSummary(rec.rows || []).length ? `：${esc(perfSummary(rec.rows).join("、"))}` : ""}</a>`).join("");
    return `<div class="bg-white rounded-xl shadow-sm p-3 mb-4">${head}
      ${renderPhoneGantt(rows.map(r => ({ ...r, name: r.label, extra: perfLinks(r) })), { dueDay, text: { todo: "未開始", late: "落後" } })}
      <p class="text-xs text-slate-400 mt-1">日期為工程排定的預計時程，實際以工程更新為準。</p>
    </div>`;
  }

  let min = Math.min(...placed.map(r => isoToDay(r.start))), max = Math.max(...placed.map(r => isoToDay(r.end)));
  if (dueDay !== null) { min = Math.min(min, dueDay); max = Math.max(max, dueDay); }
  if (today >= min - 14 && today <= max + 14) { min = Math.min(min, today); max = Math.max(max, today); }
  min -= 2; max += 2;
  const W = GANTT_DAY_W, total = max - min + 1, width = total * W, x = d => (d - min) * W;
  const days = Array.from({ length: total }, (_, i) => min + i);
  const months = [];
  days.forEach(d => { const k = dayToISO(d).slice(0, 7); if (!months.length || months[months.length - 1].k !== k) months.push({ k, start: d, n: 0 }); months[months.length - 1].n++; });
  const weekend = d => [0, 6].includes(new Date(d * DAY_MS).getUTCDay());
  const LW = "w-44";
  const marks = `${today >= min && today <= max ? `<div class="absolute top-0 bottom-0 w-0.5 bg-rose-500 z-10" style="left:${x(today) + W / 2}px"></div>` : ""}
    ${dueDay !== null ? `<div class="absolute top-0 bottom-0 border-l-2 border-dashed border-amber-500 z-10" style="left:${x(dueDay) + W / 2}px"></div>` : ""}`;
  const shade = days.map(d => weekend(d) ? `<div class="absolute top-0 bottom-0 bg-slate-50" style="left:${x(d)}px;width:${W}px"></div>` : "").join("");
  const line = r => {
    if (r.heading) return `<div class="flex border-b bg-orange-50/60"><div class="${LW} shrink-0 sticky left-0 z-20 bg-orange-50 px-3 py-1 text-xs font-semibold text-orange-700">${esc(r.heading)}</div><div style="width:${width}px"></div></div>`;
    let bar = "";
    if (r.start && r.end) {
      const sd = isoToDay(r.start), ed = isoToDay(r.end), w = (ed - sd + 1) * W;
      const late = r.status !== "已完成" && ed < today;
      bar = r.milestone
        ? `<div class="absolute top-1/2 -translate-y-1/2 w-3.5 h-3.5 rotate-45 bg-teal-500 z-[5]" style="left:${x(sd) + W / 2 - 7}px" title="${esc(r.label)}：${r.start}"></div>`
        : `<div class="absolute ${r.group ? "top-3 bottom-3 opacity-60" : "top-2 bottom-2"} rounded ${late ? "bg-rose-500" : GANTT_BAR_CLASS[r.status] || "bg-slate-400"} text-white text-[11px] px-1.5 flex items-center overflow-hidden whitespace-nowrap z-[5]"
            style="left:${x(sd)}px;width:${w}px" title="${esc(r.label)}：${r.start} ~ ${r.end}（${r.status === "待處理" ? "未開始" : r.status}${late ? "，落後" : ""}）">${w >= 80 ? `${shortDate(r.start)}–${shortDate(r.end)}` : ""}</div>`;
    }
    // 有測試記錄的測試步驟：色條後面顯示測試結果，點一下跳到下方完整數據
    if (r.perf && r.perf.length) {
      const at = r.end ? x(isoToDay(r.end)) + W + 6 : 6;
      bar += `<div class="absolute top-1/2 -translate-y-1/2 z-[6] flex gap-1 whitespace-nowrap" style="left:${at}px">${r.perf.map(rec => `<a href="#perf-${rec.id}" class="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] hover:bg-emerald-100" title="${esc(rec.title)}：${esc(perfSummary(rec.rows || []).join("、"))}">📈 ${esc(perfSummary(rec.rows || [])[0] || rec.title)}</a>`).join("")}</div>`;
    }
    return `<div class="flex border-b h-9">
      <div class="${LW} shrink-0 sticky left-0 z-20 bg-white px-3 flex items-center text-sm truncate ${r.sub ? "pl-6 text-slate-500 text-xs" : r.group ? "font-semibold" : ""}" title="${esc(r.label)}"><div class="min-w-0"><div class="truncate leading-tight">${r.sub ? "└ " : ""}${esc(r.label)}</div>${r.owner ? `<div class="truncate text-[10px] leading-tight font-normal text-slate-500" title="負責人：${esc(r.owner)}">👤 ${esc(r.owner)}</div>` : ""}</div>${r.perf && r.perf.length ? `<a href="#perf-${r.perf[0].id}" class="ml-1 text-emerald-600" title="有測試結果，點一下看完整數據">📈</a>` : ""}${!r.start ? `<span class="ml-auto pl-1 shrink-0 text-[10px] text-slate-300">未排程</span>` : ""}</div>
      <div class="relative shrink-0" style="width:${width}px">${bar}</div></div>`;
  };
  return `
  <div class="bg-white rounded-xl shadow-sm p-5 mb-4">${head}
    <div class="border rounded-lg overflow-x-auto" data-keep-scroll="sales-gantt">
      <div class="relative" style="width:calc(11rem + ${width}px)">
        <div class="absolute top-0 bottom-0" style="left:11rem;width:${width}px">${shade}${marks}</div>
        <div class="relative">
          <div class="flex border-b bg-slate-100 text-xs text-slate-600 h-6">
            <div class="${LW} shrink-0 sticky left-0 z-20 bg-slate-100"></div>
            ${months.map(mo => `<div class="shrink-0 border-l border-slate-300 px-1 truncate" style="width:${mo.n * W}px">${mo.k.replace("-", "/")}</div>`).join("")}
          </div>
          <div class="flex border-b text-[10px] text-slate-400 h-5">
            <div class="${LW} shrink-0 sticky left-0 z-20 bg-white"></div>
            ${days.map(d => `<div class="shrink-0 text-center ${d === today ? "text-rose-600 font-bold" : ""}" style="width:${W}px">${new Date(d * DAY_MS).getUTCDate()}</div>`).join("")}
          </div>
          ${rows.map(line).join("")}
        </div>
      </div>
    </div>
    <p class="text-xs text-slate-400 mt-2">日期為工程排定的預計時程，實際以工程更新為準。滑鼠移到色條上可以看日期。</p>
  </div>`;
}

const SALES_ACTIONS_MAP = {
  "sales-gantt": el => { view.salesGantt = el.dataset.mode; render(); },
  "sales-filter": el => { view.salesFilter = el.dataset.filter; render(); },
  "sales-open": el => navigateTo({ page: "item", projectId: el.dataset.project, itemId: el.dataset.id }),
};
// 業務帳號允許的動作：只有瀏覽，沒有任何修改
const SALES_ALLOWED = new Set(["nav", "toggle-nav-pin", "back", "open-project", "open-item", "logout", "sales-filter", "sales-open", "sales-gantt", "drive-cancel", "export-csv", "export-item-csv"]);
