// ---- 手機版進度主表 ----
// 每個型號（馬達、ESC 各一張）一張卡：完成度、目前階段、下一步、每個步驟的狀態色塊；點一下展開，直接改狀態
const itemsOpen = new Set();   // 展開中的型號
let overdueAll = false;        // 逾期清單是否全部列出
const STEP_BLOCK_CLASS = { "已完成": "bg-emerald-500", "進行中": "bg-blue-500", "待處理": "bg-slate-200" };

function phoneItemCard(p, it, steps) {
  const open = itemsOpen.has(it.id), escRow = isEscRow(it), info = itemInfo(p, it);
  const ratio = itemProgress(p, it), late = itemOverdueSteps(p, it).length, dueLate = escRow ? 0 : itemDueOverdueDays(p, it);
  const mine = steps.filter(s => rowHasStep(p, it, s)).map(s => ({ s, v: it.statuses[s.id] || "待處理", late: stepOverdueDays(it, s), subs: stepSubs(it, s) }));
  const used = mine.filter(r => r.v !== "不適用"), unused = mine.filter(r => r.v === "不適用");
  const next = itemNextStep(p, it);

  const stepRow = r => {
    const owner = stepOwner(it, r.s.id);
    const sv = r.subs.map(sub => it.statuses[subKey(r.s, sub)] || "待處理");
    const notes = [
      r.subs.length ? `子步驟 ${sv.filter(x => x === "已完成").length}/${sv.filter(x => x !== "不適用").length}` : "",
      r.late ? `<span class="text-rose-600 font-semibold">逾期 ${r.late} 天</span>` : "",
      owner ? `👤 ${esc(owner)}` : "",
    ].filter(Boolean).join("・");
    const box = `shrink-0 w-24 h-10 rounded-lg px-1 text-base text-center ${STEP_STATUS_CLASS[r.v]} ${r.late ? "ring-2 ring-rose-500" : ""}`;
    return `
    <div class="flex items-center gap-2 py-1.5 border-b last:border-b-0">
      <div class="flex-1 min-w-0"><div class="text-sm text-slate-800 break-words leading-5">${esc(r.s.name)}</div>${notes ? `<div class="text-xs text-slate-500 break-words">${notes}</div>` : ""}</div>
      ${r.subs.length
        ? `<button data-action="open-item" data-id="${it.id}" class="${box}" aria-label="${esc(r.s.name)}：${r.v}，到型號頁修改子步驟">${r.v} ›</button>`
        : `<select data-change="status" data-item="${it.id}" data-step="${r.s.id}" aria-label="${esc(r.s.name)} 狀態" class="status-select ${box}">${STEP_STATUSES.map(o => `<option ${o === r.v ? "selected" : ""}>${o}</option>`).join("")}</select>`}
    </div>`;
  };

  return `
  <div class="bg-white rounded-xl shadow-sm ${escRow ? "ml-3 border-l-4 border-violet-300" : ""}" data-item-card="${it.id}">
    <button data-action="items-open" data-id="${it.id}" aria-expanded="${open}" class="block w-full text-left p-3">
      <span class="flex items-start gap-2 leading-7">
        <span class="flex-1 min-w-0 flex flex-wrap items-center gap-x-2">
        <span class="max-w-full break-words text-lg font-bold ${escRow ? "text-violet-700" : "text-slate-800"}">${esc(it.model)}</span>
        <span class="shrink-0 px-2 py-0.5 rounded-full text-xs leading-4 ${escRow ? "bg-violet-100 text-violet-700" : "bg-slate-100 text-slate-600"}">${escRow ? "ESC" : "馬達"}</span>
        ${late ? `<span class="shrink-0 px-1.5 py-0.5 rounded-full text-xs leading-4 font-semibold bg-rose-100 text-rose-700">⚠ ${late} 項逾期</span>` : ""}
        </span>
        <span class="shrink-0 font-bold text-slate-700">${pct(ratio)}</span>
        <span class="shrink-0 text-slate-400 text-xs">${open ? "▴" : "▾"}</span>
      </span>
      <span class="flex gap-px mt-2 h-2.5 rounded overflow-hidden" aria-hidden="true">${used.map(r => `<i class="flex-1 ${r.late ? "bg-rose-500" : STEP_BLOCK_CLASS[r.v]}"></i>`).join("")}</span>
      <span class="block mt-2"><span class="px-2 py-0.5 rounded-full text-xs ${PHASE_CLASS[itemPhase(p, it)]}">${esc(itemStageLabel(p, it))}</span></span>
      ${next ? `<span class="block mt-1.5 text-sm text-slate-600 break-words">下一步：${esc(next)}</span>` : ""}
      ${escRow ? "" : `<span class="block mt-1 text-xs text-slate-500">數量 ${esc(info.qty) || "—"} pcs・交期 <span class="${dueLate ? "text-rose-600 font-semibold" : ""}">${esc(info.due) || "—"}${dueLate ? `（逾期 ${dueLate} 天）` : ""}</span></span>`}
    </button>
    ${open ? `<div class="px-3 pb-2 border-t">
      ${used.map(stepRow).join("")}
      ${unused.length ? `<details class="py-2 text-sm text-slate-500"><summary class="py-1">不適用的步驟（${unused.length}）</summary>${unused.map(stepRow).join("")}</details>` : ""}
      ${it.note ? `<p class="text-sm text-slate-600 bg-slate-50 rounded-lg p-2 my-2 break-words">${esc(it.note)}</p>` : ""}
    </div>` : ""}
    <div class="flex border-t text-sm">
      <button data-action="open-item" data-id="${it.id}" class="flex-1 py-2.5 text-blue-700 font-medium">📅 明細與甘特圖</button>
      <button data-action="edit-item" data-id="${it.id}" class="px-4 py-2.5 border-l text-slate-600" aria-label="編輯 ${esc(it.model)}">✏ 編輯</button>
    </div>
  </div>`;
}
function phoneItems(p, rows, key) {
  const steps = key > 1 ? groupColumns(p, rows, key) : p.steps;
  if (!rows.length) return `<p class="bg-white rounded-xl text-sm text-slate-400 text-center py-8">尚無型號，按「新增型號」開始</p>`;
  return `<div class="space-y-3">${rows.map(it => phoneItemCard(p, it, steps)).join("")}</div>`;
}

const ITEMS_PHONE_ACTIONS = {
  "items-open": el => { const id = el.dataset.id; if (!itemsOpen.delete(id)) itemsOpen.add(id); render(); },
  "overdue-all": () => { overdueAll = !overdueAll; render(); },
};
