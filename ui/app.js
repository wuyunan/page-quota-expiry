// 页面逻辑：读 api/report，渲染每个账号最近一笔积分的到期视图。
// 倒计时每 30 秒用本地时间重算，不重新拉数据。
const query = new URLSearchParams(location.search);
const theme = query.get("theme");
if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;

const KEY = document.querySelector('meta[name="magpie-expiry-key"]')?.content || "";
const expanded = new Set();
// 供应商下拉筛选：空串=全部；其余为 provider id。选中项随 prefs.json 持久化。
let activeProvider = "";
// 供应商顺序编辑器：null=关闭；打开时保存当时的账号列表快照。
let orderEditor = null;

const words = {
  en: {
    heading: "Quota expiry",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    allProviders: "All",
    providerLabel: "Provider",
    connecting: "Connecting to the service…",
    todayUsed: "Used today",
    tokensCol: "Day tokens",
    tokensFull: "full",
    subToday: "Today",
    subDay: "day",
    subLeft: "left",
    checkinDone: "Checked in",
    checkinUndone: "Not checked in",
    account: "Account",
    totalLeft: "Total left",
    runsout: "Would lose",
    countdown: "Expires in",
    noExpiry: "No expiry on record",
    detailWindow: "Window",
    detailLeft: "Allowance",
    detailRemaining: "Left",
    detailReset: "Resets",
    detailExpiry: "Expires",
    detailRunsOut: "Would lose",
    overdue: "overdue",
    none: "—",
    empty: "No account with an expiring credit pack. Magpie will fill this in the next time a provider reports expiry times.",
    updated: (t) => `Updated ${t}`,
    failed: (m) => `Failed to load: ${m}`,
    noteFile: " Current quota came from the local snapshot; the gateway did not answer.",
    noteSource: "Source: magpie's local quota snapshot via the gateway (/v1/magpie/quotas?kept=1). No vendor is contacted; countdowns are recomputed locally every 30 s.",
    pin: "Pin to top",
    unpin: "Unpin",
    gToday: "Today",
    gTotal: "Left",
    backTop: "Back to top",
    expires: "Expires",
    resetsIn: (d) => `resets in ${d}`,
    resetDue: "resetting",
    balanceWindow: "Balance",
    orderEdit: "Order",
    orderTitle: "Provider order",
    orderHint: "Drag to reorder. Applies to all views.",
    orderSave: "Save",
    orderCancel: "Cancel",
    orderReset: "Reset",
    orderSaved: "Order saved",
  },
  zh: {
    heading: "积分到期",
    refresh: "刷新",
    refreshing: "刷新中…",
    allProviders: "全部",
    providerLabel: "供应商",
    connecting: "正在连接服务…",
    todayUsed: "今日已用",
    tokensCol: "日 tokens",
    tokensFull: "满",
    subToday: "今",
    subDay: "日",
    subLeft: "余",
    checkinDone: "今日已签",
    checkinUndone: "今日未签",
    account: "账号",
    totalLeft: "总剩余",
    runsout: "将损失",
    countdown: "到期倒计时",
    noExpiry: "无到期记录",
    detailWindow: "窗口",
    detailLeft: "额度",
    detailRemaining: "剩余",
    detailReset: "重置",
    detailExpiry: "到期",
    detailRunsOut: "将损失",
    overdue: "已过期",
    none: "—",
    empty: "还没有会到期的积分包。等供应商下次报告到期时间后这里就会有数据。",
    updated: (t) => `更新于 ${t}`,
    failed: (m) => `加载失败：${m}`,
    noteFile: " 当前额度取自本地快照，网关没有应答。",
    noteSource: "数据源：magpie 本机的额度快照（网关 /v1/magpie/quotas?kept=1）。不联系任何厂商；倒计时每 30 秒本地重算。",
    pin: "置顶",
    unpin: "取消置顶",
    gToday: "今日",
    gTotal: "剩余",
    backTop: "回到顶部",
    expires: "到期时间",
    resetsIn: (d) => `${d}后重置`,
    resetDue: "待重置",
    balanceWindow: "余额",
    orderEdit: "顺序",
    orderTitle: "供应商顺序",
    orderHint: "拖动排序，对所有视图生效。",
    orderSave: "保存",
    orderCancel: "取消",
    orderReset: "恢复默认",
    orderSaved: "顺序已保存",
  },
};

const lang = String(query.get("lang") || navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
const t = words[lang];
const locale = lang === "zh" ? "zh-CN" : "en-US";

const $ = (id) => document.getElementById(id);

// 供应商色板：按 provider id 稳定取色（同一供应商永远同一颜色）。
// 色值浅色/深色主题都用这一套（带透明度的写法在两种底色上都可读）。
const PROVIDER_PALETTE = [
  "#38bdf8", "#4ade80", "#a78bfa", "#fb923c", "#2dd4bf",
  "#f472b6", "#facc15", "#60a5fa", "#f87171", "#34d399",
  "#c084fc", "#fbbf24", "#22d3ee", "#e879f9", "#a3e635",
];
function providerColor(provider) {
  const s = String(provider || "");
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PROVIDER_PALETTE[h % PROVIDER_PALETTE.length];
}
const providerCssName = (p) => "pv-" + String(p || "x").replace(/[^a-z0-9_-]+/gi, (c) => c.charCodeAt(0).toString(36));
// 动态供应商色注入：每个供应商一条 --pc / --pc-soft 规则，卡片色条和标签共用。
let styledProviders = "";
function ensureProviderStyles(providers) {
  const sig = [...providers].sort().join("|");
  if (sig === styledProviders) return;
  styledProviders = sig;
  let css = "";
  for (const p of providers) {
    const c = providerColor(p);
    css += "." + providerCssName(p) + " { --pc:" + c + "; --pc-soft:" + c + "24; }\n";
  }
  let styleEl = document.getElementById("provider-colors");
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = "provider-colors";
    document.head.appendChild(styleEl);
  }
  styleEl.textContent = css;
}

function fmtAmount(n) {
  if (!Number.isFinite(n) || n <= 0) return t.none;
  const small = (v) => (Number.isInteger(v) || v >= 100 ? Math.round(v).toLocaleString(locale) : v.toFixed(1));
  if (lang === "zh") {
    if (n >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
    if (n >= 1e4) return (n / 1e4).toFixed(1) + " 万";
    return small(n);
  }
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e4) return (n / 1e3).toFixed(1) + "K";
  return small(n);
}

function fmtCountdown(ms) {
  if (!Number.isFinite(ms)) return t.none;
  if (ms <= 0) return t.overdue;
  const minutes = Math.floor(ms / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days >= 1) return lang === "zh" ? `${days}天${hours}小时` : `${days}d ${hours}h`;
  if (hours >= 1) return lang === "zh" ? `${hours}小时${mins}分` : `${hours}h ${mins}m`;
  return lang === "zh" ? `${mins}分钟` : `${mins}m`;
}

function badgeClass(ms) {
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "over";
  if (ms < 24 * 3600 * 1000) return "urgent";
  if (ms < 72 * 3600 * 1000) return "soon";
  return "later";
}

function fmtTime(ts) {
  if (!ts) return t.none;
  return new Date(ts).toLocaleString(locale, { hour12: false });
}

// 紧凑的到期时刻：同年省略年份，如 "11-19 23:59"；跨年带年份。
function fmtShortTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const hm = d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
  const date = d.toLocaleDateString(locale, {
    year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    month: "numeric",
    day: "numeric",
  });
  return `${date} ${hm}`;
}

// 只有日期没有时刻的到期日（如余额 "2027-01-30 到期"）只显示日期，不编一个时刻
function fmtDateOnly(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(locale, { year: "numeric", month: "numeric", day: "numeric" });
}

// 窗口重置倒计时（5 小时 / 7 天这类限速窗口）
function fmtReset(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return t.resetDue;
  return t.resetsIn(fmtCountdown(ms));
}

// 中文界面把窗口名里的 "5 hours" / "7 days" 顺一下；数据里的原名留给 title
function localWindowName(name) {
  const raw = String(name || "");
  if (lang !== "zh") return raw;
  if (raw === "余额") return t.balanceWindow;
  return raw
    .replace(/·\s*(\d+(?:\.\d+)?)\s*hours?\b/i, "· $1小时")
    .replace(/·\s*(\d+(?:\.\d+)?)\s*days?\b/i, "· $1天");
}

function expiresMsOf(row, now) {
  const at = Date.parse(row?.expiresAt);
  return Number.isFinite(at) ? at - now : null;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

// 账号列固定「号码/邮箱在前，名字在后」。
// 网关的 alias 有时是号码、有时是名字（不同厂商各写各的），不能按字段顺序摆，
// 只能看哪个"像账号"：纯数字/带 + 的号码、含 @ 的邮箱。
function looksLikeId(value) {
  const v = String(value || "").trim();
  if (!v) return false;
  if (v.includes("@")) return true;
  return /^[+\d][\d\s()-]{5,}$/.test(v);
}

function identityOf(acc) {
  const alias = String(acc.alias || "").trim();
  const user = String(acc.user || "").trim();
  if (!alias || !user || alias === user) return { id: alias || user || acc.provider || "", name: "" };
  const aliasIsId = looksLikeId(alias);
  const userIsId = looksLikeId(user);
  if (aliasIsId && !userIsId) return { id: alias, name: user };
  if (userIsId && !aliasIsId) return { id: user, name: alias };
  return { id: alias, name: user };
}

const shortenId = (v) => (String(v).length > 26 ? String(v).slice(0, 12) + "…" + String(v).slice(-8) : String(v));

function labels() {
  $("heading").textContent = t.heading;
  $("refresh").textContent = t.refresh;
  $("provider-filter-label").textContent = t.providerLabel;
  $("order-edit").textContent = t.orderEdit;
  $("to-top").title = t.backTop;
  $("to-top").setAttribute("aria-label", t.backTop);
  document.title = t.heading;
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
}

let report = null;
// 宿主重启后旧页面手里的口令会失效。沙盒 iframe（opaque origin）里 sessionStorage
// 一访问就抛 SecurityError，所以用内存标记：location.replace 换来的新文档会把它清零，
// 每个文档生命周期只自愈一次，避免两次 401 就死循环。
let reloading401 = false;

// 本地应用供应商顺序：order 里的 provider 按给定顺序提前，其余保持原序跟在后面。
// 与 report.mjs 的 order 排序同一规则，保存顺序后不重新拉数据就能看到新排列。
function applyOrder(rep, order) {
  const idx = new Map((order || []).map((p, i) => [String(p), i]));
  if (!idx.size) return;
  const ordered = [];
  const trailing = [];
  for (const a of rep.accounts || []) (idx.has(a.provider) ? ordered : trailing).push(a);
  ordered.sort((x, y) => idx.get(x.provider) - idx.get(y.provider));
  rep.accounts = [...ordered, ...trailing];
}

// 保存供应商顺序：桌面版走宿主绑定，服务版走 /api/order（带页面口令）。
async function saveOrderToHost(keys) {
  if (window.__setOrder) return window.__setOrder(keys);
  const init = { method: "POST", headers: { "x-magpie-expiry-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ order: keys }) };
  let res;
  try {
    res = await fetch("api/order", init);
    if (res.status === 404) res = await fetch("/api/order", init);
  } catch {
    res = await fetch("/api/order", init);
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
}

// PIN_SVG 与 pinButton 已随分组行一起移除；置顶被供应商顺序编辑取代。

// ---- 供应商顺序编辑器 -------------------------------------------------------
// 打开时快照当前供应商顺序（从 report 的分组顺序取，即默认序或已存顺序），
// 拖动只改快照；保存才写盘并应用到 report。
function openOrderEditor() {
  if (!report) return;
  const seen = new Set();
  const items = [];
  for (const a of report.accounts || []) {
    if (seen.has(a.provider)) continue;
    seen.add(a.provider);
    items.push({ provider: a.provider, name: a.providerName || a.provider });
  }
  orderEditor = { items };
  render();
}

function closeOrderEditor() {
  orderEditor = null;
  render();
}

function renderOrderEditor(host, items) {
  host.innerHTML = "";
  const head = el("div", "order-head");
  head.appendChild(el("span", "order-title", t.orderTitle));
  head.appendChild(el("span", "order-hint", t.orderHint));
  const actions = el("div", "order-actions");
  const reset = el("button", "order-btn", t.orderReset);
  reset.type = "button";
  reset.addEventListener("click", async () => {
    try {
      await saveOrderToHost([]);
    } catch {}
    orderEditor = null;
    if (report) {
      // 本地重排回到默认序：重拉一次报告最稳（服务器缓存键含 order rev）。
      load(true);
    }
    render();
  });
  const cancel = el("button", "order-btn", t.orderCancel);
  cancel.type = "button";
  cancel.addEventListener("click", closeOrderEditor);
  const save = el("button", "order-btn primary", t.orderSave);
  save.type = "button";
  save.addEventListener("click", async () => {
    const keys = items.map((it) => it.provider);
    try {
      await saveOrderToHost(keys);
    } catch (e) {
      $("stamp").textContent = t.failed(String(e.message || e));
    }
    orderEditor = null;
    if (report) applyOrder(report, keys);
    render();
    $("stamp").textContent = t.orderSaved;
  });
  actions.appendChild(reset);
  actions.appendChild(cancel);
  actions.appendChild(save);
  head.appendChild(actions);
  host.appendChild(head);

  const list = el("div", "order-list");
  let dragIdx = -1;
  items.forEach((it, i) => {
    const row = el("div", "order-row");
    row.draggable = true;
    row.dataset.i = String(i);
    const c = providerColor(it.provider);
    row.style.setProperty("--pc", c);
    row.appendChild(el("span", "order-grip", "⋮⋮"));
    const chip = el("span", "pchip", it.name);
    chip.style.setProperty("--pc", c);
    row.appendChild(chip);
    row.addEventListener("dragstart", (ev) => {
      dragIdx = i;
      row.classList.add("dragging");
      ev.dataTransfer.effectAllowed = "move";
      try { ev.dataTransfer.setData("text/plain", String(i)); } catch {}
    });
    row.addEventListener("dragend", () => {
      dragIdx = -1;
      row.classList.remove("dragging");
      for (const n of list.children) n.classList.remove("over");
    });
    row.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      if (dragIdx < 0 || dragIdx === i) return;
      row.classList.add("over");
    });
    row.addEventListener("dragleave", () => row.classList.remove("over"));
    row.addEventListener("drop", (ev) => {
      ev.preventDefault();
      if (dragIdx < 0 || dragIdx === i) return;
      const [moved] = items.splice(dragIdx, 1);
      items.splice(i, 0, moved);
      renderOrderEditor(host, items);
    });
    list.appendChild(row);
  });
  host.appendChild(list);
}

// 供应商下拉筛选：全部 + 每个供应商。选中项持久化到 prefs.json。
// 选项内容不变时不重写 <select>，避免页面定时刷新把用户正在展开的下拉菜单合上。
let filterSignature = "";
function renderProviderFilter(groups) {
  const wrap = $("provider-filter-wrap");
  const select = $("provider-filter");
  if (groups.length < 2) {
    wrap.hidden = true;
    activeProvider = "";
    return;
  }
  wrap.hidden = false;
  if (activeProvider && !groups.some((g) => g.provider === activeProvider)) activeProvider = "";
  const items = [
    { id: "", label: t.allProviders },
    ...groups.map((g) => ({ id: g.provider, label: g.providerName || g.provider })),
  ];
  const signature = JSON.stringify(items);
  if (signature !== filterSignature) {
    filterSignature = signature;
    select.replaceChildren(
      ...items.map((it) => {
        const opt = document.createElement("option");
        opt.value = it.id;
        opt.textContent = it.label;
        return opt;
      }),
    );
  }
  select.value = activeProvider;
}

$("provider-filter").addEventListener("change", (ev) => {
  activeProvider = ev.target.value;
  savePrefs();
  render();
});

// 供应商顺序编辑：按钮只有多供应商时可见（和下拉筛选同一条件）。
$("order-edit").addEventListener("click", () => {
  if (orderEditor) closeOrderEditor();
  else openOrderEditor();
});

function renderWindowDetail(acc) {
  const detail = el("div", "detail");
  detail.addEventListener("click", (ev) => ev.stopPropagation());
  const list = el("div", "window-list");
  for (const w of acc.windows || []) {
    const item = el("div", "window-item");
    item.appendChild(el("div", "window-name", w.name || t.detailWindow));
    const fields = el("div", "window-fields");
    const addField = (label, value, cls) => {
      const f = el("div", "wf" + (cls ? " " + cls : ""));
      f.appendChild(el("span", "wf-k", label));
      f.appendChild(el("span", "wf-v", value));
      fields.appendChild(f);
    };
    // 额度口径与 magpie 面板一致：显示剩余（limit - 已用）/ 总额，而不是已用 / 总额；
    // 钱包余额行没有 limit，直接显示余额数量。
    const left = w.balance != null && w.limit == null
      ? w.balance
      : w.limit != null && w.amount != null ? Math.max(0, w.limit - w.amount) : null;
    const leftText = left != null
      ? w.limit != null ? `${fmtAmount(left)} / ${fmtAmount(w.limit)}` : `${fmtAmount(left)}${w.unit ? " " + w.unit : ""}`
      : (w.display || t.none);
    addField(t.detailLeft, leftText);
    addField(t.detailRemaining, w.remaining != null ? Number(w.remaining).toFixed(0) + "%" : t.none);
    const resetMs = w.resetsAt ? Date.parse(w.resetsAt) - Date.now() : null;
    addField(t.detailReset, w.resetsAt ? fmtTime(w.resetsAt) + (resetMs > 0 ? ` · ${fmtReset(resetMs)}` : "") : t.none);
    const expiryAt = w.expiresAt || w.runsOutAt;
    const expiryText = expiryAt ? (w.dateOnly ? fmtDateOnly(expiryAt) : fmtTime(expiryAt)) : t.none;
    addField(t.detailExpiry, expiryText + (w.overdue ? ` (${t.overdue})` : ""), w.overdue ? "over" : "");
    addField(t.detailRunsOut, w.runsOut != null ? fmtAmount(w.runsOut) : t.none);
    item.appendChild(fields);
    list.appendChild(item);
  }
  if (!list.childNodes.length) list.appendChild(el("div", "window-empty", t.none));
  detail.appendChild(list);
  return detail;
}

function renderRateWindows(acc, now) {
  const wins = (acc.windows || []).filter((w) => w.rate);
  if (!wins.length) return null;
  const box = el("div", "rate-windows");
  for (const w of wins) {
    const row = el("div", "rate-row");
    const left = w.limit != null && w.amount != null ? Math.max(0, w.limit - w.amount) : null;
    const parts = [localWindowName(w.name)];
    if (left != null && w.limit != null) parts.push(`${fmtAmount(left)} / ${fmtAmount(w.limit)}${w.unit ? " " + w.unit : ""}`);
    if (w.resetsAt) parts.push(`${t.detailReset} ${fmtTime(w.resetsAt)}`);
    row.title = parts.join(" · ");
    row.appendChild(el("span", "rate-name", localWindowName(w.name)));
    const meta = el("span", "rate-meta");
    const rem = w.remaining != null ? Number(w.remaining) : null;
    if (rem != null && Number.isFinite(rem)) {
      const used = Math.max(0, 100 - rem);
      const meter = el("span", "meter" + (used >= 95 ? " full" : used >= 80 ? " near" : ""));
      const fill = el("span", "meter-fill");
      fill.style.setProperty("--w", Math.max(0, Math.min(100, rem)).toFixed(1) + "%");
      meter.appendChild(fill);
      meta.appendChild(meter);
      const pct = Number.isInteger(rem) ? String(rem) : rem.toFixed(1);
      meta.appendChild(el("span", "meter-pct", pct + "%"));
    }
    if (w.resetsAt) {
      const ms = Date.parse(w.resetsAt) - now;
      meta.appendChild(el("span", "rate-reset", fmtReset(ms)));
    }
    row.appendChild(meta);
    box.appendChild(row);
  }
  return box;
}

function renderCard(acc, now) {
  // 扁平卡片：供应商用左边缘色条 + 彩色小标签区分（不再有分组行）。
  const card = el("article", "card " + providerCssName(acc.provider) + (acc.soonest ? "" : " muted-card"));
  if (expanded.has(acc.key)) card.classList.add("expanded");

  const ident = identityOf(acc);
  // 第一行：供应商图标 + 名称 + 倒计时 badge（账号不在这一行）
  const head = el("div", "card-head");
  const prow = el("span", "picon-row");
  const pic = report.icons && report.icons[acc.provider];
  if (pic && pic.src) {
    if (pic.mask) {
      const m = el("span", "picon mask");
      m.style.setProperty("--ic", 'url("' + pic.src + '")');
      prow.appendChild(m);
    } else {
      const box = el("span", "picon");
      const img = document.createElement("img");
      img.src = pic.src;
      img.alt = "";
      img.draggable = false;
      box.appendChild(img);
      prow.appendChild(box);
    }
  }
  prow.appendChild(el("span", "pname", acc.providerName || acc.provider));
  head.appendChild(prow);

  const ms = expiresMsOf(acc.soonest, now);
  const expiry = el("div", "card-expiry");
  if (ms != null) {
    // 窗口名不单独占一列，放进倒计时 badge 的悬停提示
    const badge = el("span", "badge " + badgeClass(ms), fmtCountdown(ms));
    if (acc.soonest.window) badge.title = acc.soonest.window;
    expiry.appendChild(badge);
  } else {
    expiry.appendChild(el("span", "cd-abs", t.none));
  }
  head.appendChild(expiry);
  card.appendChild(head);

  // 第二行：圆点（绿=首选 / 蓝=普通）+ 账号名，完整占满一行
  const name = el("div", "account");
  name.appendChild(el("span", "dot " + (acc.preferred ? "pref" : "ok")));
  name.appendChild(el("span", "nm", shortenId(ident.id)));
  card.appendChild(name);

  // 第三行：备注/显示名 + 签到标签
  const meta = el("div", "card-meta");
  if (ident.name) meta.appendChild(el("span", "account-sub", shortenId(ident.name)));
  if (acc.checkin) {
    meta.appendChild(el("span", "chip" + (acc.checkin.done ? " ok" : ""), acc.checkin.done ? t.checkinDone : t.checkinUndone));
  }
  if (meta.childNodes.length) card.appendChild(meta);

  const metrics = el("div", "metrics");

  const todayMetric = el("div", "metric");
  todayMetric.appendChild(el("div", "m-label", t.todayUsed));
  if (acc.todayUsed && Number.isFinite(acc.todayUsed.credits) && acc.todayUsed.credits > 0) {
    const unit = acc.todayUsed.unit ? " " + acc.todayUsed.unit : "";
    const value = el("div", "m-value");
    value.appendChild(el("span", "total-num", fmtAmount(acc.todayUsed.credits)));
    if (unit) value.appendChild(el("span", "total-unit", unit));
    if (acc.todayUsed.source === "history") todayMetric.title = "≈（按额度读数历史估算）";
    todayMetric.appendChild(value);
  } else {
    todayMetric.appendChild(el("div", "m-value muted", t.none));
  }
  metrics.appendChild(todayMetric);

  const totalMetric = el("div", "metric");
  totalMetric.appendChild(el("div", "m-label", t.totalLeft));
  if (acc.total) totalMetric.appendChild(el("div", "m-value", fmtAmount(acc.total.remaining)));
  else totalMetric.appendChild(el("div", "m-value muted", t.none));
  metrics.appendChild(totalMetric);

  const lossMetric = el("div", "metric loss");
  lossMetric.appendChild(el("div", "m-label", t.runsout));
  const loss = acc.soonest && acc.soonest.runsOut != null ? fmtAmount(acc.soonest.runsOut) : t.none;
  lossMetric.appendChild(el("div", "m-value" + (loss === t.none ? " muted" : ""), loss));
  metrics.appendChild(lossMetric);

  const expiryMetric = el("div", "metric expiry");
  expiryMetric.appendChild(el("div", "m-label", t.expires));
  if (acc.soonest && acc.soonest.expiresAt) {
    const dateOnly = acc.soonest.dateOnly === true;
    expiryMetric.appendChild(el("div", "m-value", dateOnly ? fmtDateOnly(acc.soonest.expiresAt) : fmtShortTime(acc.soonest.expiresAt)));
    expiryMetric.title = dateOnly ? fmtDateOnly(acc.soonest.expiresAt) : fmtTime(acc.soonest.expiresAt);
  } else {
    expiryMetric.appendChild(el("div", "m-value muted", t.none));
  }
  metrics.appendChild(expiryMetric);

  card.appendChild(metrics);

  // 钱包 + 限速窗口型账号（如 SenseNova Token Plan）：余额和真实到期日在上面的指标里，
  // 5 小时 / 7 天积分池显示成限速条，各自带剩余百分比和重置倒计时。
  const rateBox = renderRateWindows(acc, now);
  if (rateBox) card.appendChild(rateBox);

  if (expanded.has(acc.key)) card.appendChild(renderWindowDetail(acc));

  card.addEventListener("click", () => {
    if (expanded.has(acc.key)) expanded.delete(acc.key);
    else expanded.add(acc.key);
    render(now);
  });
  return card;
}

function render(now = Date.now()) {
  if (!report) return;
  $("stamp").textContent = t.updated(new Date(report.generatedAt).toLocaleTimeString(locale, { hour12: false }));

  const host = $("groups");
  host.innerHTML = "";
  const accounts = report.accounts || [];
  const empty = $("empty");
  empty.hidden = accounts.length > 0;
  if (!accounts.length) empty.textContent = t.empty;

  // 扁平卡片 + 可选的顺序编辑器。编辑中不渲染卡片网格。
  ensureProviderStyles(new Set(accounts.map((a) => a.provider)));

  const editorHost = $("order-editor");
  if (orderEditor) {
    editorHost.hidden = false;
    renderOrderEditor(editorHost, orderEditor.items);
    host.hidden = true;
    return;
  }
  editorHost.hidden = true;
  host.hidden = false;

  // 供应商分组只用于下拉筛选和顺序编辑器的初始顺序。
  const groups = [];
  const byProvider = new Map();
  for (const acc of accounts) {
    const provider = acc.provider || "";
    if (!byProvider.has(provider)) {
      const group = { provider, providerName: acc.providerName || "", accounts: [] };
      byProvider.set(provider, group);
      groups.push(group);
    }
    if (!byProvider.get(provider).providerName && acc.providerName) byProvider.get(provider).providerName = acc.providerName;
    byProvider.get(provider).accounts.push(acc);
  }

  renderProviderFilter(groups);
  $("order-edit").hidden = groups.length < 2;

  // 扁平列表：卡片按当前排序整列铺开，供应商靠色条和标签区分。
  const cards = el("div", "cards");
  for (const acc of accounts) {
    if (activeProvider && acc.provider !== activeProvider) continue;
    cards.appendChild(renderCard(acc, now));
  }
  host.appendChild(cards);

  const note = $("note");
  note.textContent = t.noteSource + (report.source === "file" ? t.noteFile : "");
}

async function load(force, attempt = 0) {
  const button = $("refresh");
  button.disabled = true;
  button.textContent = t.refreshing;
  try {
    // 桌面版（window.__buildReport 由宿主注入）：数据来自 window.host 绑定，
    // 报告用同一份 report.mjs 本地构建，不走 /api/report、不需要口令。
    if (window.__buildReport) {
      report = await window.__buildReport(force === true);
      render();
      return;
    }
    const suffix = force ? "?force=1" : "";
    const init = { method: force ? "POST" : "GET", headers: { "x-magpie-expiry-key": KEY } };
    // 直接访问时两种写法等价；经 magpie 的 service 代理、页面挂在子路径下时，
    // 只有相对路径会带上代理前缀，所以先用相对路径，404 再退回根路径。
    let res;
    try {
      res = await fetch("api/report" + suffix, init);
      if (res.status === 404) res = await fetch("/api/report" + suffix, init);
    } catch {
      res = await fetch("/api/report" + suffix, init);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const error = new Error(body.error || "HTTP " + res.status);
      error.http = true;
      error.status = res.status;
      throw error;
    }
    report = await res.json();
    render();
  } catch (error) {
    // 宿主重启后旧页面手里的口令会失效：换一个地址重新载入，拿新口令。
    if (error.http && error.status === 401) {
      if (!reloading401) {
        reloading401 = true;
        const next = new URL(location.href);
        next.searchParams.set("_r", String(Date.now()));
        location.replace(next.href);
        return;
      }
    }
    // 只有网络错误才重试；HTTP 错误直接显示，避免一直停在"正在连接"。
    if (!error.http && attempt < 20) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (attempt === 0) $("stamp").textContent = t.connecting;
      return load(force, attempt + 1);
    }
    $("stamp").textContent = t.failed(String(error.message || error));
  } finally {
    button.disabled = false;
    button.textContent = t.refresh;
  }
}

labels();
// 读宿主偏好：桌面版走 __getPrefs，插件版走 /api/prefs。
async function loadPrefsFromHost() {
  try {
    if (window.__getPrefs) {
      const p = await window.__getPrefs();
      if (p && typeof p.provider === "string") activeProvider = p.provider;
      if (report) render();
      return;
    }
    const headers = { "x-magpie-expiry-key": KEY };
    let res = await fetch("api/prefs", { headers });
    if (res.status === 404) res = await fetch("/api/prefs", { headers });
    if (!res.ok) return;
    const p = await res.json();
    if (typeof p.provider === "string") activeProvider = p.provider;
    if (report) render();
  } catch {}
}
// 存宿主偏好（供应商筛选）。
async function savePrefs() {
  try {
    if (window.__setPrefs) return await window.__setPrefs(false, activeProvider);
    const init = { method: "POST", headers: { "x-magpie-expiry-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ provider: activeProvider }) };
    let res = await fetch("api/prefs", init);
    if (res.status === 404) res = await fetch("/api/prefs", init);
  } catch {}
}
loadPrefsFromHost();
$("refresh").addEventListener("click", () => load(true));
const toTop = $("to-top");
const syncToTop = () => { toTop.hidden = window.scrollY < 320; };
window.addEventListener("scroll", syncToTop, { passive: true });
toTop.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
syncToTop();
load(false);
// 每 30 秒用本地时间重算倒计时（不动数据）；每 5 分钟拉一次新数据。
setInterval(() => render(), 30000);
setInterval(() => load(false), 300000);
// 切回这个页签时立刻重算并拉一次，避免看到切走之前的旧表。
window.addEventListener("focus", () => { render(); load(false); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { render(); load(false); }
});
