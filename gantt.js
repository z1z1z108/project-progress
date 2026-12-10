// ---- 手機版甘特圖（編輯版與唯讀版共用） ----
// 每個步驟一張卡：上面是名稱與狀態，下面是自動縮放到螢幕寬度的時間條，不用左右捲動；點一下展開詳細或修改
const PHONE_GANTT_QUERY = window.matchMedia("(max-width: 950px)");   // 含橫放的手機與直放的平板
function phoneGantt() { return PHONE_GANTT_QUERY.matches; }
PHONE_GANTT_QUERY.addEventListener("change", () => { if (view.page === "item") render(); });

let ganttRange = "all";       // all：整個時程；near：前 1 週到後 4 週
const ganttOpen = new Set();  // 展開中的步驟
const GANTT_NEAR = { before: 7, after: 28 };

// iPhone 的日期滾輪每轉一格就送出一次 change；等選完離開欄位再存，否則畫面重畫會把滾輪關掉
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
function waitForDatePick(el, save) {
  if (!IS_IOS || el.type !== "date" || document.activeElement !== el) return false;
  el.onblur = () => { el.onblur = null; save(el); };
  return true;
}

// 刻度：時程長用每月 1 號，短用每週一；太擠就跳著標
function ganttTicks(min, max) {
  const all = Array.from({ length: max - min + 1 }, (_, i) => min + i);
  const monthly = all.length > 70;
  const ticks = all.filter(d => monthly ? dayToISO(d).endsWith("-01") : new Date(d * DAY_MS).getUTCDay() === 1);
  const every = Math.ceil(ticks.length / 6);
  return ticks.filter((_, i) => i % every === 0).map(d => {
    const [y, m, day] = dayToISO(d).split("-").map(Number);
    return { d, label: !monthly ? `${m}/${day}` : m === 1 ? `${y}年` : `${m}月` };
  });
}

// rows：{ key, name, sub, parallel, group, heading, milestone, status, start, end, owner, extra }，extra 是展開後的內容（HTML）
// opt：{ dueDay, text: { todo, late } }
function renderPhoneGantt(rows, opt) {
  const today = isoToDay(todayISO()), near = ganttRange === "near";
  const list = rows.map(r => {
    const sd = r.start ? isoToDay(r.start) : null, ed = r.end ? isoToDay(r.end) : null;
    const placed = sd !== null && ed !== null;
    return { ...r, sd, ed, placed, late: placed && !r.group && !["已完成", "不適用"].includes(r.status) && ed < today };
  });
  const placed = list.filter(r => r.placed);
  let min, max;
  if (near || !placed.length) { min = today - GANTT_NEAR.before; max = today + GANTT_NEAR.after; }
  else {
    min = Math.min(...placed.map(r => r.sd)); max = Math.max(...placed.map(r => r.ed));
    if (opt.dueDay !== null) { min = Math.min(min, opt.dueDay); max = Math.max(max, opt.dueDay); }
    if (today >= min - 14 && today <= max + 14) { min = Math.min(min, today); max = Math.max(max, today); }
    min -= 1; max += 1;
  }
  const total = max - min + 1;
  const left = d => +((d - min) / total * 100).toFixed(3);
  const mid = d => left(d + 0.5);
  const inRange = d => d !== null && d >= min && d <= max;

  // 近期：這段時間內的步驟＋逾期的步驟；子步驟有列出來時，所屬步驟也列
  let shown = list;
  if (near) {
    const hit = r => !r.heading && (r.late || ganttOpen.has(r.key) || (r.placed && r.sd <= max && r.ed >= min));
    shown = list.filter((r, i) => {
      if (hit(r)) return true;
      if (!r.group) return false;
      for (let j = i + 1; j < list.length && list[j].sub; j++) if (hit(list[j])) return true;
      return false;
    });
  }

  const ticks = ganttTicks(min, max);
  const lines = ticks.map(t => `<i class="absolute inset-y-0 w-px bg-slate-200" style="left:${left(t.d)}%"></i>`).join("")
    + (inRange(opt.dueDay) ? `<i class="absolute inset-y-0 border-l-2 border-dashed border-amber-500 z-[2]" style="left:${mid(opt.dueDay)}%"></i>` : "");
  const todayLine = inRange(today) ? `<i class="absolute -inset-y-1 w-0.5 -ml-px bg-rose-500 z-[3]" style="left:${mid(today)}%"></i>` : "";

  const card = r => {
    if (r.heading) return `<div class="px-3 py-1.5 text-xs font-semibold text-orange-700 bg-orange-50 border-b">${esc(r.heading)}</div>`;
    const open = ganttOpen.has(r.key);
    const color = r.late ? "bg-rose-500" : GANTT_BAR_CLASS[r.status] || "bg-slate-400";
    const a = r.placed ? Math.max(r.sd, min) : 0, b = r.placed ? Math.min(r.ed, max) : -1;
    const bar = a > b ? "" : r.milestone
      ? `<i class="absolute top-1/2 w-3 h-3 -ml-1.5 -mt-1.5 rotate-45 bg-teal-500 z-[1]" style="left:${mid(a)}%"></i>`
      : `<i class="absolute ${r.group ? "inset-y-1 opacity-60" : "inset-y-0"} rounded-sm ${color} z-[1]" style="left:min(${left(a)}%, calc(100% - 5px));width:${+((b - a + 1) / total * 100).toFixed(3)}%;min-width:5px"></i>`;
    const label = r.status === "待處理" ? opt.text.todo : r.status;
    const chip = r.late ? "bg-rose-100 text-rose-700 font-medium" : STEP_STATUS_CLASS[r.status];
    const days = r.placed ? r.ed - r.sd + 1 : 0;
    return `
    <div class="border-b last:border-b-0 ${open ? "bg-sky-50/60" : r.group ? "bg-slate-50" : ""}" data-gantt-row="${esc(r.key)}">
      <button data-action="gantt-open" data-key="${esc(r.key)}" aria-expanded="${open}" class="block w-full text-left px-3 py-2.5">
        <span class="flex items-start gap-2">
          <span class="flex-1 min-w-0 break-words text-sm leading-5 ${r.sub ? "pl-3 text-slate-600" : r.group ? "font-semibold text-slate-800" : "font-medium text-slate-800"}">${r.sub ? (r.parallel ? "∥ " : "└ ") : ""}${esc(r.name)}</span>
          <span class="shrink-0 rounded px-1.5 text-xs leading-5 ${chip}">${r.late ? `${opt.text.late} ${today - r.ed} 天` : esc(label)}</span>
          <span class="shrink-0 text-slate-400 text-xs leading-5">${open ? "▴" : "▾"}</span>
        </span>
        ${r.placed ? `<span class="block relative h-3.5 mt-1.5 bg-slate-100 rounded-sm" data-gantt-track>${lines}${bar}${todayLine}</span>` : ""}
        <span class="flex justify-between gap-2 ${r.placed ? "mt-1.5" : "mt-0.5"} ${r.sub ? "pl-3" : ""} text-xs text-slate-500">
          <span class="shrink-0">${r.placed ? `${shortDate(r.start)}${days > 1 ? ` – ${shortDate(r.end)}` : ""}（${days} 天）` : "未排程"}</span>
          ${r.owner ? `<span class="truncate">👤 ${esc(r.owner)}</span>` : ""}
        </span>
      </button>
      ${open ? `<div class="px-3 pb-3 text-sm text-slate-600">${r.placed ? `<div class="text-xs text-slate-500 mb-2">${r.start} ～ ${r.end}</div>` : ""}${r.extra || ""}</div>` : ""}
    </div>`;
  };

  const todayPos = Math.min(92, Math.max(8, mid(today)));
  return `
  <div class="flex border rounded-lg overflow-hidden text-sm mb-3">
    ${[["all", "整個時程"], ["near", "近期 5 週"]].map(([k, l]) => `<button data-action="gantt-range" data-range="${k}" aria-pressed="${ganttRange === k}" class="flex-auto px-2 py-2 ${ganttRange === k ? "bg-slate-800 text-white" : "text-slate-600"}">${l}</button>`).join("")}
  </div>
  <div class="border rounded-lg">
    <div class="sticky -top-3 sm:-top-5 z-20 bg-slate-50 border-b rounded-t-lg px-3 text-[11px] text-slate-500" data-gantt-axis>
      <div class="relative h-9">
        ${inRange(today) ? `<span class="absolute top-0.5 -translate-x-1/2 px-1 rounded bg-rose-500 text-white leading-4 whitespace-nowrap" style="left:${todayPos}%">今天</span>` : ""}
        ${ticks.map(t => `<span class="absolute bottom-0 leading-4 whitespace-nowrap ${left(t.d) > 90 ? "-translate-x-full" : ""}" style="left:${left(t.d)}%">${t.label}</span>`).join("")}
      </div>
    </div>
    ${shown.map(card).join("") || `<p class="text-sm text-slate-400 py-6 text-center">這段時間沒有排定的步驟</p>`}
  </div>
  <p class="text-xs text-slate-400 mt-2">${near ? `顯示 ${shown.filter(r => !r.heading).length} / ${list.filter(r => !r.heading).length} 個步驟：前 1 週到後 4 週，以及${opt.text.late}的步驟。` : ""}點步驟可以看詳細${canEdit() ? "和修改" : ""}。</p>`;
}

const GANTT_ACTIONS = {
  "gantt-open": el => { const k = el.dataset.key; if (!ganttOpen.delete(k)) ganttOpen.add(k); render(); },
  "gantt-range": el => { ganttRange = el.dataset.range; render(); },
};
// 只影響自己看到的畫面，唯讀帳號也可以用
Object.keys(GANTT_ACTIONS).forEach(a => SALES_ALLOWED.add(a));
