// 页面逻辑：读 api/report，渲染每个账号最近一笔积分的到期视图。
// 倒计时每 30 秒用本地时间重算，不重新拉数据。
const query = new URLSearchParams(location.search);
const theme = query.get("theme");
if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;

const KEY = document.querySelector('meta[name="magpie-expiry-key"]')?.content || "";
const expanded = new Set();
const collapsedGroups = new Set();
// 供应商 tab：空串=全部；其余为 provider id。选中项随 prefs.json 持久化。
let activeProvider = "";
// tab 最多露两行，其余折进「更多」；展开状态只在本次会话内有效。
let lastGroups = [];
let tabsExpanded = false;
// 行密度：单行藏倒计时下方的小字（到期时刻 / tokens 重置），行更矮。
// 正式存储是宿主的 prefs.json（桌面版 LocalAppData，插件版 magpie 配置目录）；
// localStorage 只是浏览器直开时的即时兜底（WebView2 里可能直接抛错）。
let singleLine = false;
const singleForced = query.get("single") === "1"; // ?single=1 只固定本次视图，不写盘
try { singleLine = localStorage.getItem("qe-single-line") === "1"; } catch {}
if (singleForced) singleLine = true;

const words = {
  en: {
    heading: "Quota expiry",
    sub: "Each account's soonest credit expiry, what it would lose and what remains — spend those first",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    oneLine: "Single",
    twoLines: "Double",
    allProviders: "All",
    tabsMore: (n) => `More (${n})`,
    tabsLess: "Less",
    connecting: "Connecting to the service…",
    nearest: "Nearest expiry",
    todayUsed: "Used today",
    tokensCol: "Day tokens",
    tokensFull: "full",
    subDay: "day",
    subLeft: "left",
    checkinDone: "Checked in",
    checkinUndone: "Not checked in",
    horizon: (n) => `Expiring in ${n} days`,
    accountsCount: (n) => `${n} ${n === 1 ? "account" : "accounts"}`,
    packsCount: (n) => `${n} ${n === 1 ? "pack" : "packs"}`,
    loss: (n) => `Would be lost in ${n} days`,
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
  },
  zh: {
    heading: "积分到期",
    sub: "每个账号最近一笔积分什么时候到期、会损失多少、还剩多少——先把快过期的用掉",
    refresh: "刷新",
    refreshing: "刷新中…",
    oneLine: "单行",
    twoLines: "双行",
    allProviders: "全部",
    tabsMore: (n) => `更多 ${n} 个`,
    tabsLess: "收起",
    connecting: "正在连接服务…",
    nearest: "最近到期",
    todayUsed: "今日已用",
    tokensCol: "日 tokens",
    tokensFull: "满",
    subDay: "日",
    subLeft: "余",
    checkinDone: "今日已签",
    checkinUndone: "今日未签",
    horizon: (n) => `${n} 天内到期`,
    accountsCount: (n) => `${n} 个账号`,
    packsCount: (n) => `${n} 笔积分`,
    loss: (n) => `${n} 天内将损失`,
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
  },
};

const lang = String(query.get("lang") || navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
const t = words[lang];
const locale = lang === "zh" ? "zh-CN" : "en-US";

const $ = (id) => document.getElementById(id);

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
  $("subheading").textContent = t.sub;
  $("refresh").textContent = t.refresh;
  applyDensity();
  $("th-account").textContent = t.account;
  $("th-todayused").textContent = t.todayUsed;
  $("th-tokens").textContent = t.tokensCol;
  $("th-total").textContent = t.totalLeft;
  $("th-runsout").textContent = t.runsout;
  $("th-countdown").textContent = t.countdown;
  document.title = t.heading;
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
}

let report = null;
// 宿主重启后旧页面手里的口令会失效。沙盒 iframe（opaque origin）里 sessionStorage
// 一访问就抛 SecurityError，所以用内存标记：location.replace 换来的新文档会把它清零，
// 每个文档生命周期只自愈一次，避免两次 401 就死循环。
let reloading401 = false;

// 本地重排：置顶供应商的账号提到最前（按置顶先后），其余保持原序；
// 与 report.mjs 的 pins 排序同一规则，置顶切换后不重新拉数据就能看到新顺序。
function applyPins(rep, pins) {
  const idx = new Map((pins || []).map((p, i) => [String(p), i]));
  const pinned = [];
  const rest = [];
  for (const a of rep.accounts || []) (idx.has(a.provider) ? pinned : rest).push(a);
  pinned.sort((x, y) => idx.get(x.provider) - idx.get(y.provider));
  rep.accounts = [...pinned, ...rest];
  rep.pins = [...(pins || [])];
}

// 保存置顶：桌面版走宿主绑定，服务版走 /api/pins（带页面口令）。失败时保留本地顺序但下次加载会回来。
async function savePinsToHost(keys) {
  if (window.__setPins) return window.__setPins(keys);
  const init = { method: "POST", headers: { "x-magpie-expiry-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ pins: keys }) };
  let res;
  try {
    res = await fetch("api/pins", init);
    if (res.status === 404) res = await fetch("/api/pins", init);
  } catch {
    res = await fetch("/api/pins", init);
  }
  if (!res.ok) throw new Error("HTTP " + res.status);
}

async function togglePin(provider) {
  const cur = (report && report.pins) || [];
  const next = cur.includes(provider) ? cur.filter((p) => p !== provider) : [...cur, provider];
  try {
    await savePinsToHost(next);
  } catch (e) {
    $("stamp").textContent = t.failed(String(e.message || e));
    return;
  }
  if (report) applyPins(report, next);
  render();
}

const PIN_SVG = 'M9 2.5 13.5 7l-2 .5-2.7 2.7c.2 1.2-.2 2.4-1.1 3.3L4.9 10.7 1.5 14l.7.7 3.3-3.4-2.8-2.8c.9-.9 2.1-1.3 3.3-1.1L8.4 4.7Z';
function pinButton(provider, pinned) {
  const svgNS = "http://www.w3.org/2000/svg";
  const box = document.createElement("span");
  box.className = "pin-btn" + (pinned ? " pinned" : "");
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 14 14");
  const path = document.createElementNS(svgNS, "path");
  path.setAttribute("d", PIN_SVG);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.2");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  box.appendChild(svg);
  box.title = pinned ? t.unpin : t.pin;
  box.addEventListener("click", (ev) => {
    ev.stopPropagation();
    togglePin(provider);
  });
  return box;
}

// 供应商 tab：全部 + 每个供应商（带账号数）。选中项持久化到 prefs.json。
function renderTabs(groups) {
  const nav = $("provider-tabs");
  const more = $("tab-more");
  nav.innerHTML = "";
  nav.hidden = groups.length < 2;
  if (nav.hidden) {
    more.hidden = true;
    activeProvider = "";
    return;
  }
  lastGroups = groups;
  if (activeProvider && !groups.some((g) => g.provider === activeProvider)) activeProvider = "";
  const items = [
    { id: "", label: t.allProviders, count: groups.reduce((n, g) => n + g.accounts.length, 0) },
    ...groups.map((g) => ({ id: g.provider, label: g.providerName || g.provider, count: g.accounts.length })),
  ];
  for (const it of items) {
    const b = el("button", "tab" + (it.id === activeProvider ? " on" : ""));
    b.type = "button";
    b.appendChild(el("span", null, it.label));
    b.appendChild(el("span", "tab-count", String(it.count)));
    b.addEventListener("click", () => {
      if (activeProvider === it.id) return;
      activeProvider = it.id;
      savePrefs();
      render();
    });
    nav.appendChild(b);
  }

  // 供应商多时最多露两行：超出的折进下面那个「更多 N 个」，点开再收
  const chips = [...nav.children];
  const chipH = chips[0] ? chips[0].offsetHeight : 0;
  const gap = parseFloat(getComputedStyle(nav).rowGap) || 0;
  const twoRows = chipH * 2 + gap;
  // offsetTop 是相对 offsetParent 的绝对值，减掉首行位置才是折叠线内的偏移
  const firstTop = chips.length ? chips[0].offsetTop : 0;
  const hiddenCount = chips.filter((c) => c.offsetTop - firstTop + c.offsetHeight > twoRows + 1).length;
  if (!hiddenCount) tabsExpanded = false;
  nav.style.maxHeight = tabsExpanded ? "none" : twoRows + "px";
  nav.classList.toggle("open", tabsExpanded);
  more.hidden = hiddenCount === 0;
  more.textContent = tabsExpanded ? t.tabsLess : t.tabsMore(hiddenCount);
}

$("tab-more").addEventListener("click", () => {
  tabsExpanded = !tabsExpanded;
  if (lastGroups.length) renderTabs(lastGroups);
});

let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (lastGroups.length) renderTabs(lastGroups); }, 120);
});

function render(now = Date.now()) {
  if (!report) return;
  const s = report.summary || {};
  const nearestIn = expiresMsOf(s.nearest, now);
  const nearestValue = $("nearest");
  nearestValue.textContent = fmtCountdown(nearestIn);
  nearestValue.className = "stat-value" + (badgeClass(nearestIn) === "urgent" ? " urgent" : badgeClass(nearestIn) === "soon" ? " warn" : "");
  $("nearest-note").textContent = s.nearest ? `${s.nearest.window}` : "";
  const horizonDays = report.horizonDays || 7;
  $("label-nearest").textContent = t.nearest;
  $("label-horizon").textContent = t.horizon(horizonDays);
  $("label-loss").textContent = t.loss(horizonDays);
  $("horizon").textContent = t.accountsCount(s.accountsInHorizon ?? 0);
  $("horizon-note").textContent = t.packsCount(s.windowsInHorizon ?? 0);
  const lossValue = $("loss");
  const loss = s.runsOutInHorizon || 0;
  lossValue.textContent = fmtAmount(loss);
  lossValue.className = "stat-value" + (loss > 0 ? " warn" : "");

  $("stamp").textContent = t.updated(new Date(report.generatedAt).toLocaleTimeString(locale, { hour12: false }));

  const tbody = $("rows");
  tbody.innerHTML = "";
  const accounts = report.accounts || [];
  const empty = $("empty");
  empty.hidden = accounts.length > 0;
  if (!accounts.length) empty.textContent = t.empty;

  // 按供应商分组：accounts 已按到期时间升序，组的先后即组内最早到期的先后。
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

  renderTabs(groups);

  for (const group of groups) {
    if (activeProvider && group.provider !== activeProvider) continue;
    // 组头按列排布：各段落进与明细行相同的列，左右对齐跟着表走
    const groupRow = el("tr", "group-row");
    if ((report.pins || []).includes(group.provider)) groupRow.classList.add("pinned");
    const headName = el("td", "group-cell-name");
    const headInner = el("div", "group-head");
    headInner.appendChild(el("span", "group-caret", collapsedGroups.has(group.provider) ? "▸" : "▾"));
    headInner.appendChild(el("span", "group-name", group.providerName || group.provider));
    headName.appendChild(headInner);
    groupRow.appendChild(headName);

    const first = group.accounts.find((a) => a.soonest) || null;

    const todaySum = group.accounts.reduce(
      (s, a) => s + (a.todayUsed && Number.isFinite(a.todayUsed.credits) ? a.todayUsed.credits : 0),
      0,
    );
    const todayCell = el("td", "num col-today");
    if (todaySum > 0) todayCell.textContent = fmtAmount(todaySum);
    else { todayCell.textContent = "—"; todayCell.classList.add("muted"); }
    groupRow.appendChild(todayCell);

    groupRow.appendChild(el("td", "num col-tokens")); // 日 tokens：组级无单一含义，留空

    // 总剩余：同单位才算合计，混单位（credits / tokens）就不硬加，留 —
    const totals = group.accounts.map((a) => a.total).filter(Boolean);
    const groupUnit = totals.length && totals.every((x) => x.unit === totals[0].unit) ? totals[0].unit : "";
    const totalCell = el("td", "num col-total");
    if (groupUnit) {
      totalCell.appendChild(el("span", "total-num", Math.round(totals.reduce((s, x) => s + x.remaining, 0)).toLocaleString(locale)));
    } else {
      totalCell.textContent = "—";
      totalCell.classList.add("muted");
    }
    groupRow.appendChild(totalCell);

    const lossCell = el("td", "num col-loss");
    if (first && first.soonest.runsOut != null) lossCell.textContent = fmtAmount(first.soonest.runsOut);
    else { lossCell.textContent = "—"; lossCell.classList.add("muted"); }
    groupRow.appendChild(lossCell);

    const cdCell = el("td", "num col-cd");
    const cdInner = el("div", "group-cd");
    if (first) cdInner.appendChild(el("span", "badge " + badgeClass(expiresMsOf(first.soonest, now)), fmtCountdown(expiresMsOf(first.soonest, now))));
    cdInner.appendChild(pinButton(group.provider, (report.pins || []).includes(group.provider)));
    cdCell.appendChild(cdInner);
    groupRow.appendChild(cdCell);

    groupRow.addEventListener("click", () => {
      if (collapsedGroups.has(group.provider)) collapsedGroups.delete(group.provider);
      else collapsedGroups.add(group.provider);
      render(now);
    });
    if (!activeProvider) tbody.appendChild(groupRow);

    if (!activeProvider && collapsedGroups.has(group.provider)) continue;

    for (const acc of group.accounts) {
    const row = el("tr", "model-row");
    if (!acc.soonest) row.classList.add("muted-row");

    const cell = el("td", "col-model");
    const ident = identityOf(acc);
    const name = el("div", "account");
    const dot = el("span", "dot " + (acc.soonest ? "ok" : "none"));
    name.appendChild(dot);
    const primary = el("span", "nm", shortenId(ident.id));
    name.appendChild(primary);
    cell.appendChild(name);

    const status = el("div", "account-status");
    if (acc.checkin) {
      status.appendChild(el("span", "chip" + (acc.checkin.done ? " ok" : ""), acc.checkin.done ? t.checkinDone : t.checkinUndone));
    }
    if (status.childNodes.length) cell.appendChild(status);

    if (ident.name) cell.appendChild(el("div", "account-sub", shortenId(ident.name)));

    // 窄窗（≤560px）才显示的一行小字：把被隐藏的列（日 tokens、总剩余）压进账号格。
    // 将损失有独立列，这里不再重复；剩余百分比已去掉（没有决策价值）。
    const sub = el("div", "row-sub");
    if (acc.dailyTokens) {
      const full = Math.round(acc.dailyTokens.used) >= 100;
      sub.appendChild(el("span", full ? "rs-full" : null, `${t.subDay} ${full ? t.tokensFull : Math.round(acc.dailyTokens.used) + "%"}`));
    }
    if (sub.childNodes.length) cell.appendChild(sub);
    row.appendChild(cell);

    const usedToday = el("td", "num col-today");
    if (acc.todayUsed && Number.isFinite(acc.todayUsed.credits)) {
      const unit = acc.todayUsed.unit ? " " + acc.todayUsed.unit : "";
      usedToday.appendChild(el("span", "total-num", fmtAmount(acc.todayUsed.credits)));
      if (unit) usedToday.appendChild(el("span", "total-unit", unit));
      if (acc.todayUsed.source === "history") usedToday.title = "≈（按额度读数历史估算）";
    } else {
      usedToday.textContent = "—";
      usedToday.classList.add("muted");
    }
    row.appendChild(usedToday);

    // 每日 token 上限：迷你进度条 + 百分比，跑满表示被 24h 限制卡住（99.95% 以上按满算）
    const tokensCell = el("td", "num col-tokens");
    const dt = acc.dailyTokens;
    if (dt) {
      const full = Math.round(dt.used) >= 100;
      const meter = el("div", "meter" + (full ? " full" : dt.used >= 90 ? " near" : ""));
      meter.style.setProperty("--w", Math.min(100, dt.used) + "%");
      meter.appendChild(el("div", "meter-fill"));
      tokensCell.appendChild(meter);
      tokensCell.appendChild(el("span", "meter-pct", full ? t.tokensFull : Math.round(dt.used) + "%"));
      // 接近满/已满才显示重置时刻：什么时候解除 24h 限制
      if ((full || dt.used >= 90) && dt.resetsAt) {
        tokensCell.appendChild(el("div", "cd-abs", `${fmtShortTime(dt.resetsAt)} ${lang === "zh" ? "重置" : "reset"}`));
      }
      const reset = dt.resetsAt ? fmtTime(dt.resetsAt) : "";
      tokensCell.title = `${dt.window}\n${(dt.amount ?? 0).toLocaleString(locale)} / ${dt.limit != null ? dt.limit.toLocaleString(locale) : "?"} tokens${reset ? " · " + reset + " " + (lang === "zh" ? "重置" : "reset") : ""}`;
    } else {
      tokensCell.textContent = t.none;
      tokensCell.classList.add("muted");
    }
    row.appendChild(tokensCell);

    const total = el("td", "num col-total");
    if (acc.total) {
      total.appendChild(el("span", "total-num", fmtAmount(acc.total.remaining)));
    } else {
      total.textContent = t.none;
    }
    row.appendChild(total);

    const runsOut = el("td", "num col-loss", acc.soonest && acc.soonest.runsOut != null ? fmtAmount(acc.soonest.runsOut) : t.none);
    row.appendChild(runsOut);

    const ms = expiresMsOf(acc.soonest, now);
    const cd = el("td", "num col-cd");
    if (ms != null) {
      // 窗口名不再单独占一列，放进倒计时 badge 的悬停提示
      const badge = el("span", "badge " + badgeClass(ms), fmtCountdown(ms));
      if (acc.soonest.window) badge.title = acc.soonest.window;
      cd.appendChild(badge);
      const abs = el("div", "cd-abs", fmtShortTime(acc.soonest.expiresAt));
      cd.appendChild(abs);
    } else {
      cd.textContent = t.none;
    }
    row.appendChild(cd);

    row.addEventListener("click", () => {
      if (expanded.has(acc.key)) expanded.delete(acc.key);
      else expanded.add(acc.key);
      render(now);
    });
    tbody.appendChild(row);

    if (!expanded.has(acc.key)) continue;

    const detailRow = el("tr", "detail-row");
    const detailCell = el("td");
    detailCell.colSpan = 6;
    const box = el("div", "detail");
    const table = el("table");
    const head = el("thead");
    const headRow = el("tr");
    headRow.appendChild(el("th", null, t.detailWindow));
    headRow.appendChild(el("th", "num", t.detailLeft));
    headRow.appendChild(el("th", "num", t.detailRemaining));
    headRow.appendChild(el("th", "num", t.detailReset));
    headRow.appendChild(el("th", "num", t.detailExpiry));
    headRow.appendChild(el("th", "num", t.detailRunsOut));
    head.appendChild(headRow);
    table.appendChild(head);
    const body = el("tbody");
    for (const w of acc.windows || []) {
      const detail = el("tr");
      detail.appendChild(el("td", null, w.name));
      // 额度口径与 magpie 面板一致：显示剩余（limit - 已用）/ 总额，而不是已用 / 总额
      const left = w.limit != null && w.amount != null ? Math.max(0, w.limit - w.amount) : null;
      const allowance = left != null ? `${fmtAmount(left)} / ${fmtAmount(w.limit)}` : (w.display || t.none);
      detail.appendChild(el("td", "num", allowance));
      detail.appendChild(el("td", "num", w.remaining != null ? Number(w.remaining).toFixed(0) + "%" : t.none));
      detail.appendChild(el("td", "num", w.resetsAt ? fmtTime(w.resetsAt) : t.none));
      const exp = el("td", "num" + (w.overdue ? " over" : ""), w.runsOutAt ? fmtTime(w.runsOutAt) + (w.overdue ? ` (${t.overdue})` : "") : t.none);
      detail.appendChild(exp);
      detail.appendChild(el("td", "num", w.runsOut != null ? fmtAmount(w.runsOut) : t.none));
      body.appendChild(detail);
    }
    table.appendChild(body);
    box.appendChild(table);
    detailCell.appendChild(box);
    detailRow.appendChild(detailCell);
    tbody.appendChild(detailRow);
    }
  }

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
  if (singleForced) return;
  try {
    if (window.__getPrefs) {
      const p = await window.__getPrefs();
      if (p && typeof p.single === "boolean") { singleLine = p.single; applyDensity(); }
      if (p && typeof p.provider === "string") activeProvider = p.provider;
      if (report) render();
      return;
    }
    const headers = { "x-magpie-expiry-key": KEY };
    let res = await fetch("api/prefs", { headers });
    if (res.status === 404) res = await fetch("/api/prefs", { headers });
    if (!res.ok) return;
    const p = await res.json();
    if (typeof p.single === "boolean") { singleLine = p.single; applyDensity(); }
    if (typeof p.provider === "string") activeProvider = p.provider;
    if (report) render();
  } catch {}
}
// 存宿主偏好；localStorage 顺带写一份，浏览器直开也能记住。
async function savePrefs() {
  try { localStorage.setItem("qe-single-line", singleLine ? "1" : "0"); } catch {}
  try {
    if (window.__setPrefs) return await window.__setPrefs(singleLine, activeProvider);
    const init = { method: "POST", headers: { "x-magpie-expiry-key": KEY, "content-type": "application/json" }, body: JSON.stringify({ single: singleLine, provider: activeProvider }) };
    let res = await fetch("api/prefs", init);
    if (res.status === 404) res = await fetch("/api/prefs", init);
  } catch {}
}
// 单行/双行切换：单行藏小字，行更矮；记住选择。分段控件，当前项高亮。
function applyDensity() {
  document.querySelector(".table-wrap").classList.toggle("single", singleLine);
  for (const b of $("density").querySelectorAll("button")) {
    const isSingle = b.dataset.mode === "single";
    b.textContent = isSingle ? t.oneLine : t.twoLines;
    b.classList.toggle("on", isSingle === singleLine);
  }
}
$("density").addEventListener("click", (ev) => {
  const mode = ev.target.closest("button")?.dataset.mode;
  if (!mode) return;
  const next = mode === "single";
  if (next === singleLine) return;
  singleLine = next;
  if (!singleForced) savePrefs();
  applyDensity();
});
applyDensity();
loadPrefsFromHost();
$("refresh").addEventListener("click", () => load(true));
load(false);
// 每 30 秒用本地时间重算倒计时（不动数据）；每 5 分钟拉一次新数据。
setInterval(() => render(), 30000);
setInterval(() => load(false), 300000);
// 切回这个页签时立刻重算并拉一次，避免看到切走之前的旧表。
window.addEventListener("focus", () => { render(); load(false); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { render(); load(false); }
});
