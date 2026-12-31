// 每个账号最近一笔积分的到期视图。
//
// 口径：只看窗口自带的 runsOutAt（该积分包的到期时间）与 runsOut（到期将损失的数量）。
// 不做任何换算估算、不读 usage.jsonl；数据全部来自本机（网关快照或 quotas.json 兜底）。
//
// 每个账号取"未过期窗口里到期最早的一笔"作为它的最近到期行；
// 已过期的窗口不计入倒计时，只在该账号的明细里标注；
// 没有任何到期时间的账号聚到表尾，不参与排序。

const DAY = 24 * 60 * 60 * 1000

// 聚合窗口的名字特征：Total credits / 总积分 / 积分合计 / 余额……
const TOTAL_NAME = /total|总|合计|余额|balance/i

// 一个窗口能给出的绝对剩余：balance 直给；limit - amount；
// amount 缺席时（magpie 的 Amount 是 omitempty，用量为 0 的窗口整个字段不出现）
// 用 limit × remaining%（或 100-used%）还原，口径与 limit-amount 一致。
function absoluteOf(w) {
  if (typeof w.balance === "number") return w.balance
  if (typeof w.limit === "number" && w.limit > 0) {
    if (typeof w.amount === "number") return Math.max(0, w.limit - w.amount)
    if (typeof w.remaining === "number") return (w.limit * w.remaining) / 100
    if (typeof w.used === "number") return (w.limit * (100 - w.used)) / 100
  }
  return null
}

// 每个账号的"总积分剩余"：优先叫得上"总"的聚合窗口；
// 没有就在带绝对值的窗口里取剩余最多的（trae 只报一个 Credits 时取它）。
function totalOf(windows) {
  let best = null
  for (const w of windows) {
    const remaining = absoluteOf(w)
    if (remaining == null) continue
    const named = TOTAL_NAME.test(String(w.name || ""))
    if (!best || (named && !best.named) || (named === best.named && remaining > best.remaining)) {
      best = { window: String(w.name || ""), remaining, limit: w.limit ?? null, unit: String(w.unit || ""), named }
    }
  }
  return best
}

function localMidnight(now) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

// quota-history.json 的键可能与快照里的 user 大小写/别名不完全一致，宽松对齐。
function findHistoryLoose(history, provider, user) {
  if (!history) return null
  const exact = history[`${provider}|${user}`]
  if (exact) return exact
  const target = `${provider}|${String(user || "").toLowerCase()}`
  for (const [k, v] of Object.entries(history)) {
    if (k.toLowerCase() === target) return v
  }
  const u = String(user || "").toLowerCase()
  if (u) {
    for (const [k, v] of Object.entries(history)) {
      const [p, name] = k.split("|")
      if (p !== provider) continue
      const n = String(name || "").toLowerCase()
      if (n && (u.includes(n) || n.includes(u))) return v
    }
  }
  return null
}

// 今日已用：优先窗口自带的 spent（spentSince 是今天才算；新版 magpie 在 wallet 型窗口
// 自己逐次读数算差额，口径见其 wallet_spend.go）；
// 否则用读数历史按同一口径算今天 0 点以来的用量 × limit/100：
// 相邻读数只计下降，上涨是发放（top-up）不算，resetsAt/start 变了是窗口新周期、
// 重置跳变不算用量。窗口净差为正（发放大于用量）时旧的首末差算法会算空，
// 这里逐段累计才与真实用量一致。
function todayUsedOf(group, windows, history, now) {
  const midnight = localMidnight(now)
  for (const w of windows) {
    if (typeof w.spent === "number" && w.spentSince) {
      const since = Date.parse(w.spentSince)
      if (Number.isFinite(since) && since >= midnight) {
        return { credits: w.spent, window: String(w.name || ""), unit: String(w.unit || ""), source: "meter" }
      }
    }
  }
  const hist = findHistoryLoose(history, group.provider, group.user)
  if (!hist) return null
  const isTokenWin = (w) => /token/i.test(String(w.name || "")) || /token/i.test(String(w.unit || ""))
  let best = null
  for (const w of windows) {
    if (!(typeof w.limit === "number" && w.limit > 0)) continue
    // token 窗口不进"今日已用"：它算的是 tokens 不是积分，单位不同没法当积分显示
    // （曾把 0.07% × 2 亿 token 额度显示成"今日已用 14.0 万"积分）。积分窗口今天没降就显示 —。
    if (isTokenWin(w)) continue
    const pts = (hist[w.name] || [])
      .filter((p) => p && p.at)
      .map((p) => ({
        at: Date.parse(p.at),
        left: Number(p.left),
        start: p.start != null ? String(p.start) : "",
        resetsAt: p.resetsAt != null ? String(p.resetsAt) : "",
      }))
      .filter((p) => Number.isFinite(p.at) && Number.isFinite(p.left) && p.at >= midnight)
      .sort((a, b) => a.at - b.at)
    if (pts.length < 2) continue
    let falls = 0
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]
      const b = pts[i]
      const cycled = (b.resetsAt && a.resetsAt && b.resetsAt !== a.resetsAt) || (b.start && a.start && b.start !== a.start)
      if (!cycled && b.left < a.left) falls += a.left - b.left
    }
    if (!(falls > 0)) continue
    const credits = (falls * w.limit) / 100
    if (!best || credits > best.credits) {
      best = { credits, window: String(w.name || ""), unit: String(w.unit || ""), source: "history" }
    }
  }
  return best
}

// 每日 token 上限用量：token 型窗口（名字/单位含 token）里取已用百分比最高的，
// 供账号行的用量条显示——被 24h 限制卡住的就是它。窗口按免费模型各自生成
// （deepseek-v4.1-flash tokens (est.)、glm-xxx tokens…），只做展示，
// 不进"今日已用"、不影响到期/将损失（单位是 tokens，不是积分）。
function dailyTokensOf(windows) {
  let best = null
  for (const w of windows) {
    if (!(/token/i.test(String(w.name || "")) || /token/i.test(String(w.unit || "")))) continue
    const used = w.used != null ? w.used : w.remaining != null ? 100 - w.remaining : null
    if (used == null) continue
    if (!best || used > best.used) {
      best = { used, limit: w.limit, amount: w.amount, resetsAt: w.resetsAt, window: w.name }
    }
  }
  return best
}

// 今日已签到：从 text 类窗口解析（如 autoclaw 的"今日已签 ✓ +200"）。
// 签到状态不在额度快照里的供应商（如 raccoon）返回空，不装假数据。
function checkinOf(windows) {
  for (const w of windows) {
    if (!/签到|checkin/i.test(String(w.name || ""))) continue
    const display = String(w.display || w.text || "")
    if (!display) continue
    return { done: /已签|✓|success/i.test(display), text: display }
  }
  return null
}

function parseAt(value) {
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : null
}

// 两个时间点取较早的那个（都为空则空）
function minTime(a, b) {
  if (a == null) return b
  if (b == null) return a
  return a <= b ? a : b
}

// 同一账号的多条记录可能有同名窗口（网关与快照混发），按窗口名去重，留第一条。
function dedupeWindows(raw) {
  const seen = new Map()
  for (const w of raw) {
    const name = String(w.name || "")
    if (!seen.has(name)) seen.set(name, w)
  }
  return [...seen.values()]
}

// 钱包型余额文本里写明的到期日：如 "1,200,000 积分 · 2027-01-30 到期"。
// 这种账号的额度是「余额 + 限速窗口」（SenseNova 的 5 小时 / 7 天积分池），
// 窗口的 resetsAt 只是限速重置，不会烧掉余额；真正会到期损失的是余额本身。
// 只认带「到期/过期/expire」字样且有日期的余额文本，普通 "16000 credits" 不触发。
function parseBalanceExpiry(text, rawWindows) {
  const s = String(text || "").trim()
  if (!s || !/到期|过期|expir/i.test(s)) return null
  const m = s.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2}))?/)
  if (!m) return null
  const [whole, ys, ms, ds, hs, mins] = m
  const y = Number(ys), mo = Number(ms) - 1, d = Number(ds)
  // 只写日期时按当天结束算（23:59:59），别把当天还没过完的额度算成已过期
  const expiresMs = hs != null
    ? new Date(y, mo, d, Number(hs), Number(mins), 0, 0).getTime()
    : new Date(y, mo, d, 23, 59, 59, 999).getTime()
  if (!Number.isFinite(expiresMs)) return null
  // 数额只从日期前面的那段找，避免把年份当成余额
  const before = s.slice(0, m.index)
  const am = before.match(/([0-9][0-9,]*(?:\.[0-9]+)?)/)
  if (!am) return null
  const remaining = Number(am[1].replace(/,/g, ""))
  if (!(remaining > 0)) return null
  // 单位优先跟窗口一致（credits），窗口没写再退回余额文本里的词（积分）
  const units = rawWindows.map((w) => String(w.unit || "").trim()).filter(Boolean)
  const unit = units[0] || before.slice(am.index + am[0].length).replace(/[·:：\s,，]/g, "") || ""
  return { remaining, unit, expiresMs, dateOnly: hs == null, text: s }
}

// magpie 的 /v1/magpie/accounts 按供应商分组返回账号，组内第一个是当前首选；
// 只有单账号的供应商在 magpie 面板里显示「使用中」，同样按首选账号处理（绿点）。
function preferredEntries(accounts) {
  const byProvider = new Map()
  for (const a of accounts || []) {
    const provider = String(a?.provider || "")
    if (!provider) continue
    if (!byProvider.has(provider)) byProvider.set(provider, [])
    byProvider.get(provider).push(a)
  }
  const out = []
  for (const [provider, list] of byProvider) {
    out.push({ provider, account: list[0] })
  }
  return out
}

const normUser = (v) => String(v ?? "").trim().toLowerCase()

function matchesPreferred(group, preferred) {
  for (const { provider, account } of preferred) {
    if (provider !== group.provider) continue
    const pin = String(account?.pin || "")
    if (pin && group.pins.has(pin)) return true
    const ids = [account?.user, account?.label, account?.alias].map(normUser).filter(Boolean)
    if (!ids.length) continue
    const own = [normUser(group.user), normUser(group.alias), ...[...group.alts].map(normUser)].filter(Boolean)
    if (own.some((v) => ids.includes(v))) return true
  }
  return false
}

export function buildExpiryReport({ quotaRecords, history = {}, now = Date.now(), horizonDays = 7, pins = [], order = [], accounts: accountList = [] } = {}) {
  const horizon = now + horizonDays * DAY
  const preferred = preferredEntries(accountList)
  const grouped = new Map()

  for (const rec of quotaRecords || []) {
    const key = `${rec.provider || ""}|${rec.user || ""}`
    if (!grouped.has(key)) {
      grouped.set(key, {
        key,
      provider: rec.provider || "",
      providerName: rec.name || "",
      user: rec.user || "",
        alias: rec.alias || "",
        plan: rec.plan || "",
        pins: new Set(),
        alts: new Set(),
        raw: [],
        balanceText: "",
      })
    }
    const group = grouped.get(key)
    if (!group.providerName && rec.name) group.providerName = rec.name
    if (!group.alias && rec.alias) group.alias = rec.alias
    if (!group.plan && rec.plan) group.plan = rec.plan
    if (rec.pin) group.pins.add(String(rec.pin))
    if (rec.altUser) group.alts.add(String(rec.altUser))
    if (!group.balanceText && rec.balance) group.balanceText = String(rec.balance)
    for (const w of rec.windows || []) grouped.get(key).raw.push(w)
  }

  const rows = []
  for (const group of grouped.values()) {
    const rawWindows = dedupeWindows(group.raw)
    const wallet = parseBalanceExpiry(group.balanceText, rawWindows)
    const windows = rawWindows.map((w) => {
      const name = String(w.name || "")
      const runsOutAt = parseAt(w.runsOutAt)
      const resetsAt = parseAt(w.resetsAt)
      // 到期待办取"积分过期"和"周期重置"里较早的那个：套餐 Credits 只有
      // resetsAt（如 11/30 23:59），比额外积分的 runsOutAt（12/1）更早，
      // 按 magpie 面板的顺序它该排在最前。token 窗口的每日刷新不算到期。
      const isToken = /token/i.test(name)
      const at = isToken ? runsOutAt : minTime(runsOutAt, resetsAt)
      // 账号余额自带到期日时，只有 resetsAt 的积分窗口是限速窗口（5 小时 / 7 天
      // 积分池）：重置只恢复额度，不烧余额，不算到期、不算损失。
      const rate = !!wallet && resetsAt != null && runsOutAt == null && typeof w.runsOut !== "number" && !isToken
      const expiresMs = rate ? null : at
      return {
        name,
        used: typeof w.used === "number" ? w.used : null,
        remaining:
          typeof w.remaining === "number"
            ? w.remaining
            : typeof w.used === "number"
              ? Math.max(0, 100 - w.used)
              : null,
        unit: String(w.unit || ""),
        resetsAt: w.resetsAt || null,
        runsOutAt: w.runsOutAt || null,
        runsOut: typeof w.runsOut === "number" ? w.runsOut : null,
        limit: typeof w.limit === "number" ? w.limit : null,
        amount: typeof w.amount === "number" ? w.amount : null,
        balance: typeof w.balance === "number" ? w.balance : null,
        display: w.display != null ? String(w.display) : null,
        spent: typeof w.spent === "number" ? w.spent : null,
        spentSince: w.spentSince || null,
        rate,
        dateOnly: false,
        expiresAt: expiresMs != null ? new Date(expiresMs).toISOString() : null,
        expiresMs,
        overdue: expiresMs != null && expiresMs <= now,
      }
    })
    if (wallet) {
      // 钱包余额作为真正的到期行；5h/7d 限速窗口只留在明细和限速条里
      windows.unshift({
        name: "余额",
        used: null,
        remaining: null,
        unit: wallet.unit,
        resetsAt: null,
        runsOutAt: null,
        runsOut: wallet.remaining,
        limit: null,
        amount: null,
        balance: wallet.remaining,
        display: wallet.text,
        spent: null,
        spentSince: null,
        rate: false,
        dateOnly: wallet.dateOnly,
        expiresAt: new Date(wallet.expiresMs).toISOString(),
        expiresMs: wallet.expiresMs,
        overdue: wallet.expiresMs <= now,
      })
    }

    const expiring = windows
      .filter((w) => w.expiresMs != null && !w.overdue)
      .sort((a, b) => a.expiresMs - b.expiresMs)
    const overdue = windows.filter((w) => w.overdue)
    const soonest = expiring[0] || null
    const inHorizon = expiring.filter((w) => w.expiresMs <= horizon)
    // 将损失：套餐窗口（如 Credits 500，只有重置时间）到期重置清零，
    // 没用完的 limit-已用 就是损失；奖励包窗口沿用网关算好的过期合计 runsOut。
    const lossOf = (w) => {
      if (w.runsOut != null) return w.runsOut
      if (w.limit != null && w.amount != null) return Math.max(0, w.limit - w.amount)
      return null
    }
    const runsOutInHorizon = inHorizon.reduce((s, w) => s + (lossOf(w) || 0), 0)

    rows.push({
      key: group.key,
      provider: group.provider,
      providerName: group.providerName,
      user: group.user,
      alias: group.alias,
      plan: group.plan,
      preferred: matchesPreferred(group, preferred),
      soonest: soonest
        ? {
            window: soonest.name,
            expiresAt: soonest.expiresAt,
            expiresIn: soonest.expiresMs - now,
            dateOnly: soonest.dateOnly === true,
            runsOut: lossOf(soonest),
            runsOutUnit: soonest.unit,
            remaining: soonest.remaining,
            used: soonest.used,
          }
        : null,
      balance: wallet ? { text: wallet.text, remaining: wallet.remaining, unit: wallet.unit, expiresAt: new Date(wallet.expiresMs).toISOString(), dateOnly: wallet.dateOnly } : null,
      expiryCount: expiring.length,
      overdueCount: overdue.length,
      inHorizonCount: inHorizon.length,
      runsOutInHorizon,
      total: totalOf(windows),
      checkin: checkinOf(windows),
      todayUsed: todayUsedOf(group, windows, history, now),
      dailyTokens: dailyTokensOf(windows),
      windows,
    })
  }

  // 有到期的按到期时间升序；没有的按名字排到表尾。
  const withExpiry = rows
    .filter((r) => r.soonest)
    .sort((a, b) => a.soonest.expiresIn - b.soonest.expiresIn || a.key.localeCompare(b.key))
  const without = rows
    .filter((r) => !r.soonest)
    .sort((a, b) => a.key.localeCompare(b.key))

  let accounts = [...withExpiry, ...without]

  // 置顶：置顶供应商的行整体提到最前，多个按置顶先后；组内相对顺序不变。
  const pinIndex = new Map((Array.isArray(pins) ? pins : []).map((p, i) => [String(p), i]))
  if (pinIndex.size) {
    const pinned = []
    const rest = []
    for (const r of accounts) (pinIndex.has(r.provider) ? pinned : rest).push(r)
    pinned.sort((a, b) => pinIndex.get(a.provider) - pinIndex.get(b.provider))
    accounts = [...pinned, ...rest]
  }

  // 手动供应商顺序（顺序编辑器保存的完整列表）：order 里的供应商按给定顺序排，
  // 没出现的供应商保持原序跟在后面。order 覆盖置顶：两个都给时以 order 为准。
  const orderIndex = new Map((Array.isArray(order) ? order : []).map((p, i) => [String(p), i]))
  if (orderIndex.size) {
    const ordered = []
    const trailing = []
    for (const r of accounts) (orderIndex.has(r.provider) ? ordered : trailing).push(r)
    ordered.sort((a, b) => orderIndex.get(a.provider) - orderIndex.get(b.provider))
    accounts = [...ordered, ...trailing]
  }

  const head = withExpiry[0] || null
  const nearest = head ? { ...head.soonest, provider: head.provider, user: head.user, key: head.key } : null
  return {
    generatedAt: now,
    horizonDays,
    accountCount: rows.length,
    accounts,
    pins: [...pinIndex.keys()],
    summary: {
      nearest,
      accountsInHorizon: withExpiry.filter((r) => r.soonest.expiresIn <= horizon * 1).length,
      windowsInHorizon: rows.reduce((s, r) => s + r.inHorizonCount, 0),
      runsOutInHorizon: rows.reduce((s, r) => s + r.runsOutInHorizon, 0),
      accountsWithoutExpiry: without.length,
      overdueAccounts: rows.filter((r) => r.overdueCount > 0).length,
    },
  }
}
