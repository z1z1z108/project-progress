// ---- 資料庫（localStorage 模擬後端，與倉管系統相同做法） ----
const STORAGE_KEY = "project_mgmt_db_v1";

// 工程步驟的狀態
const STEP_STATUSES = ["待處理", "進行中", "已完成", "不適用"];
// 步驟所屬階段：用來判斷每一款目前在哪個階段，並統計各階段有幾款
const PHASES = [
  { key: "design", label: "設計規劃" },
  { key: "build", label: "樣品製作" },
  { key: "test", label: "測試驗證" },
  { key: "deliver", label: "樣品交付" },
];
// 配置需求：選「僅馬達」時，標記為 ESC 的步驟自動設為「不適用」
const CONFIG_OPTIONS = ["僅馬達", "馬達 + ESC"];

// 子步驟：步驟底下可以再分幾個小步驟（例如馬達的樣品製作），步驟狀態由子步驟自動彙總
const DEFAULT_BUILD_SUBS = ["磁鐵採購", "||矽鋼片採購", "機構加工", "定子繞線", "定子焊接"];
const DEFAULT_ESC_BUILD_SUBS = ["外殼製作", "打版", "料件採購", "電路焊接"];
// 名稱前加「||」＝與前一個子步驟同時進行（快速排程給同一段日期）
function makeSubs(names) { return names.map(n => n.startsWith("||") ? { id: uid("ss"), name: n.slice(2), parallel: true } : { id: uid("ss"), name: n }); }
// 新增專案時可選的步驟範本
const STEP_TEMPLATES = {
  motor: {
    label: "無刷馬達樣品（馬達＋ESC，13 個步驟）",
    steps: [
      ["繪製3D圖面", "design"], ["磁路分析", "design"], ["繞線分析", "design"],
      ["樣品製作", "build", false, DEFAULT_BUILD_SUBS], ["樣品組裝", "build"],
      ["ESC外殼設計", "design", true], ["ESC電路設計", "design", true], ["ESC樣品製作", "build", true, DEFAULT_ESC_BUILD_SUBS], ["ESC韌體撰寫", "build", true],
      ["T0樣品測試", "test"], ["設計變更", "test"], ["T1樣品測試", "test"],
      ["樣品交付", "deliver"],
    ],
  },
  general: {
    label: "一般專案（規劃→設計→製作→測試→交付）",
    steps: [["需求規劃", "design"], ["設計", "design"], ["製作", "build"], ["測試", "test"], ["交付", "deliver"]],
  },
  blank: { label: "空白（之後自行新增步驟）", steps: [] },
};

function uid(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

function stepsFromTemplate(key) {
  return tagCycleSteps((STEP_TEMPLATES[key] || STEP_TEMPLATES.blank).steps.map(([name, phase, esc, subs]) => ({ id: uid("st"), name, phase, esc: !!esc, ...(subs ? { subs: makeSubs(subs) } : {}) })));
}

// ---- 測試輪次 ----
// 樣品測試與設計變更的次數不固定：T0 是第 0 輪，之後每一輪 = 「設計變更N」＋「TN樣品測試」。
// 步驟上的 cycle = { round, kind: "change" | "test" } 記錄它屬於第幾輪；舊資料依步驟名稱自動補上。
function tagCycleSteps(steps) {
  steps.forEach(s => {
    if (s.cycle !== undefined) return;
    const change = s.name.match(/^設計變更\s*(\d*)$/);
    const test = s.name.match(/^T(\d+)\s*樣品測試$/);
    s.cycle = change ? { round: Number(change[1]) || 1, kind: "change" } : test ? { round: Number(test[1]), kind: "test" } : null;
  });
  return steps;
}
function cycleStepName(round, kind) {
  return kind === "change" ? (round === 1 ? "設計變更" : `設計變更${round}`) : `T${round}樣品測試`;
}
// ---- 馬達列 / ESC 列 ----
// 「馬達 + ESC」的型號拆成兩列：馬達列（part = "motor"）與 ESC 列（part = "esc"，parentId 指向馬達列）。
// 馬達列用一般步驟；ESC 列用標記為 ESC 的步驟；測試驗證（T0、設計變更、T1…）與交付步驟兩列都要做，各自記錄。
function stepAppliesToPart(s, part) {
  if (part === "esc") return !!s.esc || !!s.cycle || s.phase === "deliver";
  return !s.esc;
}
// 新列的預設狀態：不屬於這個部件的步驟為不適用；測試輪次預設只有 T0、T1
function defaultStatuses(steps, part) {
  return Object.fromEntries(steps.map(s => [s.id, !stepAppliesToPart(s, part) || (s.cycle && s.cycle.round >= 2) ? "不適用" : "待處理"]));
}
function newEscRow(parent, statuses, schedule) {
  return { id: uid("it"), part: "esc", parentId: parent.id, model: parent.model, note: "", stage: "", statuses, schedule: schedule || {} };
}
// 舊資料：同一列同時記錄馬達與 ESC 的進度 → 拆出 ESC 列（ESC 步驟移過去，測試與交付步驟複製一份）
function splitEscRows(p) {
  const out = [];
  p.items.forEach(it => {
    if (!it.part) it.part = "motor";
    if (it.part === "esc") return;
    out.push(it);
    let child = p.items.find(x => x.part === "esc" && x.parentId === it.id);
    if (!child && String(it.config || "").includes("ESC")) {
      const statuses = {}, schedule = {};
      p.steps.forEach(s => {
        const sch = (it.schedule || {})[s.id];
        if (s.esc) {
          statuses[s.id] = it.statuses[s.id] || "待處理";
          if (sch) schedule[s.id] = sch;
          it.statuses[s.id] = "不適用";
          if (it.schedule) delete it.schedule[s.id];
        } else if (stepAppliesToPart(s, "esc")) {
          statuses[s.id] = it.statuses[s.id] || "待處理";
          if (sch) schedule[s.id] = { ...sch };
        } else statuses[s.id] = "不適用";
      });
      child = newEscRow(it, statuses, schedule);
    }
    if (child) { child.model = it.model; out.push(child); }
  });
  p.items = out;   // ESC 列一律排在自己的馬達列後面；找不到馬達列的 ESC 列會被捨棄
}
// ---- 再次送樣（第 2 次送樣起）----
// 首次送樣跑完 p.steps；之後每一次送樣在後面接上「再次送樣範本」p.repeatSteps（預設：設計變更、樣品測試），
// 每一次送樣可以跑好幾輪（it.repeatRounds[第幾次送樣] = 輪數，馬達與 ESC 預設各 1 輪；ESC 不用改可設 0）。
// 這些步驟的狀態存在 it.statuses["rp{送樣次數}.{輪}.{範本步驟id}"]，甘特圖與表格可以看到所有做過的步驟。
const DEFAULT_REPEAT_STEPS = [["設計變更", "design"], ["樣品測試", "test"]];
function defaultRepeatSteps() { return DEFAULT_REPEAT_STEPS.map(([name, phase]) => ({ id: uid("rs"), name, phase, esc: false, cycle: null })); }
function repeatStepId(k, j, tplId) { return `rp${k}.${j}.${tplId}`; }
// 補齊資料：舊版的里程碑欄位移除、測試輪次標記補上、ESC 拆列、再次送樣範本（可重複執行）
function normalizeProject(p) {
  delete p.milestones;
  tagCycleSteps(p.steps);
  // 舊資料：馬達的「樣品製作」、ESC 的「ESC樣品製作」補上預設子步驟（只補一次；之後刪光也不會再補）
  p.steps.forEach(s => {
    if (s.subs !== undefined) return;
    if (s.name === "樣品製作" && !s.esc) s.subs = makeSubs(DEFAULT_BUILD_SUBS);
    else if (s.name === "ESC樣品製作" && s.esc) s.subs = makeSubs(DEFAULT_ESC_BUILD_SUBS);
  });
  // 舊資料：馬達樣品製作補上「矽鋼片採購」，放在磁鐵採購後面（只補一次）
  p.steps.forEach(s => {
    if (s.esc || s.name !== "樣品製作" || !Array.isArray(s.subs) || s.siliconAdded) return;
    s.siliconAdded = true;
    if (s.subs.some(x => x.name === "矽鋼片採購")) return;
    const i = s.subs.findIndex(x => x.name === "磁鐵採購");
    s.subs.splice(i + 1, 0, { id: uid("ss"), name: "矽鋼片採購", parallel: i >= 0 });
  });
  // 矽鋼片採購與磁鐵採購同時進行（只設一次，之後可在步驟設定切換）
  p.steps.forEach(s => {
    if (s.esc || s.name !== "樣品製作" || !Array.isArray(s.subs) || s.siliconParallel) return;
    s.siliconParallel = true;
    const i = s.subs.findIndex(x => x.name === "矽鋼片採購");
    if (i > 0 && s.subs[i - 1].name === "磁鐵採購") s.subs[i].parallel = true;
  });
  // 上一版的「整套複製的再次送樣步驟」改成預設範本（設計變更、樣品測試）
  if (!Array.isArray(p.repeatSteps) || p.repeatSteps.some(s => s.copyOf)) p.repeatSteps = defaultRepeatSteps();
  p.repeatSteps.forEach(s => { s.cycle = null; s.esc = false; });
  splitEscRows(p);
  p.items.forEach(it => {
    const parent = it.part === "esc" ? p.items.find(x => x.id === it.parentId) : it;
    const no = (parent && parent.deliveryNo) || 1;
    it.repeatRounds = it.repeatRounds || {};
    for (let k = 2; k <= no; k++) {
      // ESC 與馬達一起送樣：輪數跟著馬達列
      if (it.part === "esc" && parent) it.repeatRounds[k] = (parent.repeatRounds || {})[k] ?? 1;
      if (it.repeatRounds[k] === undefined) it.repeatRounds[k] = 1;
      for (let j = 1; j <= it.repeatRounds[k]; j++) p.repeatSteps.forEach(t => {
        const id = repeatStepId(k, j, t.id);
        if (!it.statuses[id]) it.statuses[id] = "待處理";
      });
    }
  });
  return p;
}

const DEFAULT_DB = { projects: [] };

function loadDB() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.projects)) { parsed.projects.forEach(normalizeProject); return ensureUsers(parsed); }
    }
  } catch (e) { /* 資料損毀或無法讀取時從空白開始（原本的資料不覆蓋） */ return ensureUsers({ projects: [] }); }
  // 第一次打開：空白，請匯入進度檔（程式裡不放任何真實資料，可以安全放到公開網頁）
  const fresh = ensureUsers({ projects: [] });
  saveDB(fresh);
  return fresh;
}

function saveDB(d) {
  if (cloud) { cloudChanged(); return; }   // 網頁版登入後：存到 Google Drive，不動這台電腦原有的資料
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(d)); }
  catch (e) { alert("無法儲存資料到瀏覽器：" + e.message); }
}
