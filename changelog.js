// ---- 每日異動 ----
// 每次存檔（commit）時，把專案和上一次畫面上的版本比對，寫成一句句的異動記錄，存在 p.changeLog：
// [{ t: "2026-12-14 10:23", by: "王小明", text: "3906・磁路分析：待處理 → 進行中", item: 型號id, k: 合併用的鍵, p/a/b: 前綴／原值／新值 }]
// 同一天同一個步驟（或欄位）只留最後一筆，顯示當天最早的原值 → 最後的新值
// 專案頁上方的「每日異動」依日期列出。日期到了自動轉「進行中」不算人為異動，不記錄。
const LOG_KEEP_DAYS = 180, LOG_MAX = 3000, LOG_SHOW = 8;
let logBase = {};             // 專案 id → 上一次畫面時的內容（JSON 字串）
const logDayOf = {};          // 專案 id → 正在看哪一天（沒有 = 今天）
const logOpenAll = new Set(); // 「顯示全部」展開中的「專案|日期」

function logStrip(p) {
  return JSON.stringify(p, (k, v) => (k === "changeLog" || k === "rev" || k === "autoStarted" ? undefined : v));
}
// render() 開頭呼叫：記住目前的內容，下次 commit 時拿來比對
function changeSnapshot() {
  logBase = {};
  db.projects.forEach(p => { logBase[p.id] = logStrip(p); });
}
function nowStamp() {
  const d = new Date();
  return `${todayISO()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
// commit() 存檔前呼叫
function recordChanges() {
  const by = currentUser()?.name || "";
  const t = nowStamp();
  db.projects.forEach(p => {
    const base = logBase[p.id];
    if (!base) return;
    const cur = logStrip(p);
    if (cur === base) return;
    const lines = diffProject(JSON.parse(base), JSON.parse(cur), p);
    if (!lines.length) return;
    const cut = isoToDay(todayISO()) - LOG_KEEP_DAYS;
    p.changeLog = (p.changeLog || []).filter(e => isoToDay(e.t.slice(0, 10)) >= cut);
    const day = t.slice(0, 10);
    const em = cloud ? cloud.email : "";
    lines.forEach(l => {
      const e = { t, by, ...(em ? { em } : {}), text: l.text, ...(l.item ? { item: l.item } : {}) };
      if (l.k) {
        // 同一天同一個步驟／欄位只留最後一次；「從…改成…」的「從」保留當天第一次改之前的值，改回原樣就整筆拿掉
        e.k = l.k;
        const i = p.changeLog.findIndex(x => x.k === l.k && x.t.startsWith(day));
        const old = i >= 0 ? p.changeLog.splice(i, 1)[0] : null;
        if (l.p !== undefined) {
          const a = old && old.a !== undefined ? old.a : l.a;
          if (a === l.b) return;
          Object.assign(e, { p: l.p, a, b: l.b, text: `${l.p}${a} → ${l.b}` });
        }
      }
      p.changeLog.push(e);
    });
    if (p.changeLog.length > LOG_MAX) p.changeLog = p.changeLog.slice(-LOG_MAX);
    logBase[p.id] = cur;
  });
}

// 步驟 id（含子步驟「步驟id~子步驟id」、再次送樣步驟）→ 名稱
function stepNameMap(p) {
  const map = {};
  p.items.forEach(it => rowSteps(p, it).forEach(s => {
    map[s.id] = s.name;
    (s.subs || []).forEach(sub => { map[subKey(s, sub)] = `${s.name}・${sub.name}`; });
  }));
  return map;
}
function logDate(d) { return d ? d.replace(/^\d{4}-0?(\d+)-0?(\d+)$/, "$1/$2") : "（空白）"; }
function logRange(sc) { return sc && (sc.start || sc.end) ? `${logDate(sc.start || "")}–${logDate(sc.end || "")}`.replace("（空白）–", "？–").replace("–（空白）", "–？") : "（未排程）"; }
function perfLabel(r) { const t = r.title || "測試結果"; return isGeneralPerf(r) ? `${r.round && !t.startsWith(r.round) ? r.round + " " : ""}${t}` : "拉力測試數據"; }

function diffProject(a, b, live) {
  const out = [];
  const add = (text, item, k) => out.push({ text, item, k });
  const ft = (p, a, b, item, k) => out.push({ text: `${p}${a} → ${b}`, p, a: String(a), b: String(b), item, k });   // 可合併的「a → b」
  // 專案資訊
  const info = [["name", "名稱"], ["description", "說明"], ["baseDate", "基準日"]].filter(([k]) => (a[k] || "") !== (b[k] || "")).map(([, n]) => n);
  if (info.length) add(`修改專案${info.join("、")}`, undefined, "info");
  // 步驟設定
  ["steps", "repeatSteps"].forEach(key => {
    const before = a[key] || [], after = b[key] || [];
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const tag = key === "repeatSteps" ? "再次送樣步驟" : "步驟";
    const added = after.filter(s => !before.some(x => x.id === s.id)), gone = before.filter(s => !after.some(x => x.id === s.id));
    added.forEach(s => add(`新增${tag}「${s.name}」`));
    gone.forEach(s => add(`刪除${tag}「${s.name}」`));
    after.forEach(s => {
      const o = before.find(x => x.id === s.id);
      if (o && o.name !== s.name) add(`${tag}「${o.name}」改名為「${s.name}」`);
    });
    if (!added.length && !gone.length && !after.some(s => { const o = before.find(x => x.id === s.id); return o && o.name !== s.name; })) add(`修改${tag}設定`, undefined, `${key}|set`);
  });
  // 型號
  const names = { ...stepNameMap(a), ...stepNameMap(live) };
  const rowName = (p, it) => isEscRow(it) ? `${(p.items.find(x => x.id === it.parentId) || it).model} PCB` : it.model;
  b.items.filter(it => !isEscRow(it) && !a.items.some(x => x.id === it.id)).forEach(it => add(`新增型號 ${it.model}`, it.id));
  a.items.filter(it => !isEscRow(it) && !b.items.some(x => x.id === it.id)).forEach(it => add(`刪除型號 ${it.model}`));
  b.items.forEach(it => {
    const o = a.items.find(x => x.id === it.id);
    if (!o) return;
    const name = rowName(b, it), link = isEscRow(it) ? it.parentId : it.id;
    const n0 = out.length;
    if (!isEscRow(it)) {
      if (o.model !== it.model) ft("型號改名：", o.model, it.model, link, `${link}|model`);
      [["qty", "數量"], ["due", "預計交期"], ["config", "配置"]].forEach(([k, label]) => {
        if (String(o[k] ?? "") !== String(it[k] ?? "")) ft(`${name}：${label} `, o[k] || "（空白）", it[k] || "（空白）", link, `${link}|${k}`);
      });
      const edited = [["spec", "規格"], ["note", "備註"], ["params", "參數"], ["stage", "目前階段說明"]].filter(([k]) => JSON.stringify(o[k] ?? "") !== JSON.stringify(it[k] ?? "")).map(([, l]) => l);
      if (edited.length) add(`${name}：修改${edited.join("、")}`, link, `${link}|edit`);
      const d0 = o.deliveryNo || 1, d1 = it.deliveryNo || 1;
      if (d1 !== d0) ft(`${name}：送樣 `, `第 ${d0} 次`, `第 ${d1} 次`, link, `${link}|dno`);
      const dl0 = o.deliveries || [], dl1 = it.deliveries || [];
      dl1.forEach(d => {
        const x = dl0.find(y => y.no === d.no);
        if (!x) add(`${name}：新增第 ${d.no} 次交付記錄`, link);
        else if (JSON.stringify({ ...x, history: 0 }) !== JSON.stringify({ ...d, history: 0 })) add(`${name}：修改第 ${d.no} 次交付記錄`, link, `${link}|dl${d.no}`);
      });
      dl0.filter(d => !dl1.some(y => y.no === d.no)).forEach(d => add(`${name}：刪除第 ${d.no} 次交付記錄`, link));
      Object.keys({ ...(o.repeatRounds || {}), ...(it.repeatRounds || {}) }).forEach(k => {
        const r0 = (o.repeatRounds || {})[k], r1 = (it.repeatRounds || {})[k];
        if (r0 !== undefined && r1 !== undefined && r0 !== r1 && +k <= d1) ft(`${name}：第 ${k} 次送樣輪數 `, r0, r1, link, `${link}|rr${k}`);
      });
      const cp0 = o.changeParts || {}, cp1 = it.changeParts || {};
      [...new Set([...Object.keys(cp0), ...Object.keys(cp1)])].filter(k => JSON.stringify(cp0[k] || null) !== JSON.stringify(cp1[k] || null)).forEach(k => {
        const show = v => v ? v.join("、") || "不需要" : "（未指定）";
        ft(`${name}・${names[k] || "設計變更"}：設計變更部位 `, show(cp0[k]), show(cp1[k]), link, `${link}|cp|${k}`);
      });
    }
    // 測試結果
    const pr0 = o.perfRecords || [], pr1 = it.perfRecords || [];
    pr1.forEach(r => {
      const x = pr0.find(y => y.id === r.id);
      if (!x) add(`${name}：新增測試結果「${perfLabel(r)}」${isGeneralPerf(r) && r.result ? `（${r.result}）` : ""}`, link);
      else if (isGeneralPerf(r) && (x.result || "") !== (r.result || "")) ft(`${name}：測試結果「${perfLabel(r)}」`, x.result || "未填", r.result || "未填", link, `perf|${r.id}`);
      else if (JSON.stringify(x) !== JSON.stringify(r)) add(`${name}：修改測試結果「${perfLabel(r)}」`, link, `perfm|${r.id}`);
    });
    pr0.filter(r => !pr1.some(y => y.id === r.id)).forEach(r => add(`${name}：刪除測試結果「${perfLabel(r)}」`, link));
    // 步驟狀態：有子步驟時只記子步驟（步驟本身是彙總出來的）
    const changedKeys = (m0, m1, same) => Object.keys(m1 || {}).filter(k => (m0 || {})[k] !== undefined && !same((m0 || {})[k], m1[k]));
    const leafOnly = keys => keys.filter(k => k.includes("~") || !keys.some(x => x.startsWith(k + "~")));
    const st = leafOnly(changedKeys(o.statuses, it.statuses, (x, y) => x === y)).filter(k => names[k]);
    if (st.length > 5) add(`${name}：${st.length} 個步驟狀態變更（${st.slice(0, 3).map(k => names[k]).join("、")}…）`, link);
    else st.forEach(k => ft(`${name}・${names[k]}：`, o.statuses[k], it.statuses[k], link, `${it.id}|s|${k}`));
    // 排程日期
    const sc0 = o.schedule || {}, sc1 = it.schedule || {};
    const sk = leafOnly([...new Set([...Object.keys(sc0), ...Object.keys(sc1)])].filter(k => JSON.stringify(sc0[k] || {}) !== JSON.stringify(sc1[k] || {}))).filter(k => names[k]);
    if (sk.length > 5) add(`${name}：${sk.length} 個步驟的日期變更`, link);
    else sk.forEach(k => ft(`${name}・${names[k]}：日期 `, logRange(sc0[k]), logRange(sc1[k]), link, `${it.id}|d|${k}`));
    // 負責人
    const ow0 = o.owners || {}, ow1 = it.owners || {};
    const ok = [...new Set([...Object.keys(ow0), ...Object.keys(ow1)])].filter(k => (ow0[k] || "") !== (ow1[k] || "") && names[k]);
    if (ok.length > 5) add(`${name}：${ok.length} 個步驟的負責人變更`, link);
    else ok.forEach(k => ft(`${name}・${names[k]}：負責人 `, ow0[k] || "（無）", ow1[k] || "（無）", link, `${it.id}|o|${k}`));
    // 其他欄位（上面沒列到的）有改才記「修改資料」；新增步驟欄位時各型號自動補上的狀態不算
    const rest = x => JSON.stringify(x, (k, v) => (["statuses", "schedule", "owners", "autoStarted", "repeatRounds", "perfRecords", "deliveries", "changeParts"].includes(k) ? undefined : v));
    if (out.length === n0 && !isEscRow(it) && rest(o) !== rest(it)) add(`${name}：修改資料`, link, `${link}|misc`);
  });
  return out;
}

// ---- 畫面 ----
// 同一天同一個步驟（或同一個型號的資料）合成一列：狀態、日期、負責人…各自取「當天最早的原值 → 最後的新值」，
// 改回原樣的拿掉；時間、修改人取最後一次。舊的記錄沒有 p/a/b，從文字拆出來
function splitLogText(e) {
  const i = e.text.indexOf("：");
  if (i < 0) return null;
  const label = e.text.slice(0, i), rest = e.text.slice(i + 1);
  if (e.p !== undefined) return { label, field: e.p.slice(i + 1).trim(), a: e.a, b: e.b };
  const j = rest.indexOf(" → ");
  if (j < 0) return { label, field: rest, plain: true };
  const left = rest.slice(0, j), sp = left.lastIndexOf(" ");
  return { label, field: sp < 0 ? "" : left.slice(0, sp), a: left.slice(sp + 1), b: rest.slice(j + 3) };
}
// 修改人：有記帳號就用同事名單的名字；舊的記錄只有 Google 顯示名稱，是自己的話也換成名字
function logWho(e) {
  if (!cloud) return e.by;
  return (e.em && personName(e.em)) || (!e.em && e.by === cloud.name && personName(cloud.email)) || e.by;
}
function groupDayLog(entries) {
  const groups = new Map(), rows = [];
  entries.forEach(e => {
    const s = splitLogText(e);
    if (!s) { rows.push({ ...e }); return; }
    let g = groups.get(s.label);
    if (!g) { g = { label: s.label, fields: new Map(), row: null }; groups.set(s.label, g); }
    const f = g.fields.get(s.field);
    if (s.plain) g.fields.set(s.field, { plain: true });
    else g.fields.set(s.field, { a: f && !f.plain ? f.a : s.a, b: s.b });
    if (g.row) rows.splice(rows.indexOf(g.row), 1);   // 移到最後一次修改的位置
    g.row = { t: e.t, by: e.by, em: e.em, item: e.item || (g.row && g.row.item), group: g };
    rows.push(g.row);
  });
  return rows.map(r => {
    if (!r.group) return r;
    const parts = [...r.group.fields.entries()].sort((x, y) => (x[0] === "" ? 0 : 1) - (y[0] === "" ? 0 : 1)).filter(([, v]) => v.plain || v.a !== v.b)   // 狀態放最前面
      .map(([field, v]) => v.plain ? field : `${field ? field + " " : ""}${v.a} → ${v.b}`);
    return parts.length ? { t: r.t, by: r.by, em: r.em, item: r.item, text: `${r.group.label}：${parts.join("；")}` } : null;
  }).filter(Boolean).reverse();
}

const WEEKDAY = "日一二三四五六";
function logDayLabel(day) {
  const d = new Date(day + "T00:00:00");
  const diff = isoToDay(todayISO()) - isoToDay(day);
  return `${logDate(day)}（週${WEEKDAY[d.getDay()]}）${diff === 0 ? " 今天" : diff === 1 ? " 昨天" : ""}`;
}
function renderChangeLog(p) {
  const log = p.changeLog || [];
  const today = todayISO();
  const day = logDayOf[p.id] || today;
  const days = [...new Set(log.map(e => e.t.slice(0, 10)))].sort();
  const prev = [...days].reverse().find(d => d < day), next = days.find(d => d > day && d <= today);
  const list = groupDayLog(log.filter(e => e.t.startsWith(day)));
  const key = `${p.id}|${day}`, all = logOpenAll.has(key);
  const shown = all ? list : list.slice(0, LOG_SHOW);
  const nav = "border rounded-lg px-2.5 py-1 text-sm hover:bg-slate-100 disabled:opacity-30 disabled:hover:bg-transparent";
  const lastDay = days.filter(d => d <= today).pop();
  return `
  <div class="bg-white rounded-xl shadow-sm p-4 mb-4">
    <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
      <div class="font-semibold text-slate-700 text-sm">🕒 每日異動 <span class="font-normal text-slate-400">${list.length ? `${list.length} 筆` : ""}</span></div>
      <div class="flex items-center gap-1">
        <button data-action="log-day" data-day="${prev || ""}" ${prev ? "" : "disabled"} class="${nav}" title="${prev ? `前一個有異動的日子：${logDate(prev)}` : "沒有更早的異動"}">◀</button>
        <span class="text-sm text-slate-700 px-2 min-w-[8.5rem] text-center">${logDayLabel(day)}</span>
        <button data-action="log-day" data-day="${next || ""}" ${next ? "" : "disabled"} class="${nav}" title="${next ? `下一個有異動的日子：${logDate(next)}` : "沒有更新的異動"}">▶</button>
        ${day !== today ? `<button data-action="log-day" data-day="${today}" class="${nav}">今天</button>` : ""}
      </div>
    </div>
    ${list.length ? `<ul class="divide-y text-sm">
      ${shown.map(e => {
        const it = e.item && p.items.find(x => x.id === e.item);
        const text = esc(e.text);
        return `<li class="py-1.5 flex gap-2 sm:gap-3 items-baseline">
          <span class="text-xs text-slate-400 tabular-nums shrink-0">${esc(e.t.slice(11))}</span>
          <span class="text-xs text-slate-500 shrink-0 max-w-[6rem] truncate" title="${esc(logWho(e))}">${esc(logWho(e)) || "—"}</span>
          ${it ? `<button data-action="open-item" data-id="${it.id}" class="text-left text-slate-700 hover:text-blue-700 hover:underline min-w-0 break-words">${text}</button>` : `<span class="text-slate-700 min-w-0 break-words">${text}</span>`}
        </li>`;
      }).join("")}
    </ul>
    ${list.length > LOG_SHOW ? `<button data-action="log-all" data-key="${esc(key)}" class="w-full pt-2 text-sm font-medium text-slate-600 hover:text-slate-800">${all ? "收合 ▴" : `顯示全部 ${list.length} 筆 ▾`}</button>` : ""}`
    : `<p class="text-sm text-slate-400">這天沒有異動${day === today && lastDay ? `，最近一次是 ${logDayLabel(lastDay)}` : ""}${!log.length ? "（從這個版本開始記錄：改狀態、日期、負責人、型號資料、測試結果時會自動記下）" : ""}</p>`}
  </div>`;
}
const CHANGELOG_ACTIONS = {
  "log-day": el => { const p = currentProject(); if (!p || !el.dataset.day) return; logDayOf[p.id] = el.dataset.day; render(); },
  "log-all": el => { const k = el.dataset.key; if (logOpenAll.has(k)) logOpenAll.delete(k); else logOpenAll.add(k); render(); },
};
