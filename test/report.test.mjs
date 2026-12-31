import test from "node:test"
import assert from "node:assert/strict"
import { buildExpiryReport } from "../lib/report.mjs"

const NOW = Date.parse("2026-11-19T12:00:00Z")
const day = (n, h = 0) => new Date(NOW + n * 86400000 + h * 3600000).toISOString()

const rec = (provider, user, windows) => ({ provider, user, windows })

test("soonest expiry per account, sorted ascending, no-expiry at the end", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("late", "b@example.com", [
        { name: "积分余额", runsOutAt: day(10), runsOut: 5000, remaining: 80, unit: "积分" },
      ]),
      rec("soon", "a@example.com", [
        { name: "积分余额", runsOutAt: day(2), runsOut: 10000, remaining: 100, unit: "积分" },
      ]),
      rec("none", "c@example.com", [
        { name: "Total credits", remaining: 40 },
      ]),
    ],
    now: NOW,
  })
  const order = report.accounts.map((a) => a.provider)
  assert.deepEqual(order, ["soon", "late", "none"])
  assert.equal(report.accounts[0].soonest.window, "积分余额")
  assert.equal(report.accounts[0].soonest.runsOut, 10000)
  assert.equal(report.summary.nearest.provider, "soon")
  assert.equal(report.summary.accountsWithoutExpiry, 1)
})

test("earliest of several packs wins; others stay in the detail", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("workbuddy", "w@x.com", [
        { name: "签到积分", runsOutAt: day(1), runsOut: 300, remaining: 100 },
        { name: "月度积分", runsOutAt: day(6), runsOut: 8000, remaining: 50 },
        { name: "赠送积分", runsOutAt: day(3), runsOut: 1000, remaining: 90 },
      ]),
    ],
    now: NOW,
  })
  const acc = report.accounts[0]
  assert.equal(acc.soonest.window, "签到积分")
  assert.equal(acc.expiryCount, 3)
  assert.ok(acc.windows.length === 3)
})

test("overdue packs are excluded from the countdown but flagged", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("trae", "t@x.com", [
        { name: "旧积分", runsOutAt: day(-1), runsOut: 200, remaining: 10 },
        { name: "新积分", runsOutAt: day(4), runsOut: 900, remaining: 70 },
      ]),
    ],
    now: NOW,
  })
  const acc = report.accounts[0]
  assert.equal(acc.soonest.window, "新积分")
  assert.equal(acc.overdueCount, 1)
  assert.equal(acc.windows.find((w) => w.name === "旧积分").overdue, true)
})

test("same-name windows across records are deduped", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("trae", "d@x.com", [
        { name: "积分余额", runsOutAt: day(2), runsOut: 100, remaining: 90 },
      ]),
      rec("trae", "d@x.com", [
        { name: "积分余额", runsOutAt: day(2), runsOut: 100, remaining: 90 },
        { name: "每日签到", remaining: 100 },
      ]),
    ],
    now: NOW,
  })
  const acc = report.accounts[0]
  assert.equal(acc.windows.length, 2)
  assert.equal(acc.expiryCount, 1)
})

test("horizon summary counts accounts, packs and the loss sum", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("a", "a@x.com", [{ name: "p1", runsOutAt: day(2), runsOut: 10000, remaining: 100 }]),
      rec("b", "b@x.com", [
        { name: "p1", runsOutAt: day(5), runsOut: 9000, remaining: 60 },
        { name: "p2", runsOutAt: day(20), runsOut: 5000, remaining: 100 },
      ]),
    ],
    now: NOW,
  })
  assert.equal(report.summary.accountsInHorizon, 2)
  assert.equal(report.summary.windowsInHorizon, 2)
  assert.equal(report.summary.runsOutInHorizon, 19000)
})

test("remaining falls back to 100 - used when the gateway omits it", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("x", "x@x.com", [{ name: "credits", used: 40, runsOutAt: day(1), runsOut: 10 }]),
    ],
    now: NOW,
  })
  assert.equal(report.accounts[0].soonest.remaining, 60)
  assert.equal(report.accounts[0].soonest.expiresIn > 0, true)
})

test("total per account: aggregate window preferred, then balance, then the only limited window", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("workbuddy", "h@x.com", [
        { name: "Credits", limit: 500, amount: 0, remaining: 100 },
        { name: "Extra credits", limit: 5220, amount: 698.06, remaining: 86.6 },
        { name: "Total credits", limit: 5720, amount: 698.06, remaining: 87.8 },
      ]),
      rec("autoclaw-cn", "a@x.com", [
        { name: "每日签到", remaining: 100 },
        { name: "积分余额", remaining: 100, balance: 25767, unit: "积分" },
      ]),
      rec("trae-cn", "t@x.com", [
        { name: "Credits", limit: 3400, amount: 688.85, remaining: 79.7 },
      ]),
      rec("noabs", "n@x.com", [{ name: "credits", remaining: 50 }]),
    ],
    now: NOW,
  })
  const byProv = Object.fromEntries(report.accounts.map((a) => [a.provider, a.total]))
  assert.equal(byProv.workbuddy.window, "Total credits")
  assert.equal(byProv.workbuddy.remaining.toFixed(2), "5021.94")
  assert.equal(byProv["autoclaw-cn"].remaining, 25767)
  assert.equal(byProv["autoclaw-cn"].unit, "积分")
  assert.equal(byProv["trae-cn"].remaining.toFixed(2), "2711.15")
  assert.equal(byProv.noabs ?? undefined, undefined)
})

test("today usage: spent field wins, history drop converts via limit; checkin parsed from text windows", () => {
  const now = NOW // 本地 20:00，当天 
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0)
  const earlier = new Date(midnight.getTime() + 3600000).toISOString()
  const later = new Date(now - 600000).toISOString()
  const report = buildExpiryReport({
    quotaRecords: [
      rec("autoclaw", "a@x.com", [
        { name: "每日签到", remaining: 100, text: true, display: "今日已签 ✓ +200" },
        { name: "积分余额", remaining: 100, balance: 25767, unit: "积分", spent: 120, spentSince: new Date(midnight.getTime() + 60000).toISOString() },
      ]),
      rec("raccoon", "r-1", [
        { name: "Daily pool", remaining: 89.2, limit: 6300, amount: 5621, unit: "credits" },
      ]),
      rec("nope", "n@x.com", [{ name: "每日签到", remaining: 100 }]),
    ],
    history: {
      "raccoon|r-1": {
        "Daily pool": [
          { at: earlier, left: 91.0 },
          { at: later, left: 89.2 },
        ],
      },
    },
    now,
  })
  const byProv = Object.fromEntries(report.accounts.map((a) => [a.provider, a]))
  assert.deepEqual(byProv.autoclaw.todayUsed, { credits: 120, window: "积分余额", unit: "积分", source: "meter" })
  assert.deepEqual(byProv.autoclaw.checkin, { done: true, text: "今日已签 ✓ +200" })
  assert.equal(byProv.raccoon.todayUsed.credits.toFixed(1), "113.4") // (91.0-89.2)% × 6300/100
  assert.equal(byProv.raccoon.todayUsed.source, "history")
  assert.equal(byProv.raccoon.checkin, null)
  assert.equal(byProv.nope.checkin, null)
})

test("today usage: a grant masking today's spend still counts the falls (net rise is not null)", () => {
  const now = NOW
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0)
  const t = (h) => new Date(midnight.getTime() + h * 3600000).toISOString()
  // 今天：用了 0.6% 后又发了 2%（94.07 → 95.79，净涨）。旧算法首末差为正 → null。
  const report = buildExpiryReport({
    quotaRecords: [rec("workbuddy", "hua@x.com", [{ name: "Extra credits", remaining: 95.79, limit: 500, unit: "credits" }])],
    history: {
      "workbuddy|hua@x.com": {
        "Extra credits": [
          { at: t(0.2), left: 94.07 },
          { at: t(1), left: 93.5 },
          { at: t(2), left: 95.5 },
          { at: t(19), left: 95.79 },
        ],
      },
    },
    now,
  })
  const acc = report.accounts[0]
  // falls: 94.07→93.5 (0.57) + 95.5→95.79 rise ignored；只有 0.57% 计入
  assert.equal(acc.todayUsed.credits.toFixed(2), "2.85") // 0.57% × 500/100
  assert.equal(acc.todayUsed.source, "history")
})

test("today usage: a window reset mid-day is not counted as spend", () => {
  const now = NOW
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0)
  const t = (h) => new Date(midnight.getTime() + h * 3600000).toISOString()
  // 周期窗口：清早用剩 20%，中午重置回 100% 再用 5%——重置跳变不算，只计 5%
  const report = buildExpiryReport({
    quotaRecords: [rec("rolling", "r@x.com", [{ name: "5 hours", remaining: 95, limit: 200, unit: "credits" }])],
    history: {
      "rolling|r@x.com": {
        "5 hours": [
          { at: t(2), left: 20, start: t(-3), resetsAt: t(2) },
          { at: t(6), left: 100, start: t(6), resetsAt: t(11) },
          { at: t(8), left: 95, start: t(6), resetsAt: t(11) },
        ],
      },
    },
    now,
  })
  const acc = report.accounts[0]
  assert.equal(acc.todayUsed.credits.toFixed(1), "10.0") // 5% × 200/100
})

test("today usage: token windows do not compete with credit windows on max", () => {
  const now = NOW
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0)
  const t = (h) => new Date(midnight.getTime() + h * 3600000).toISOString()
  const report = buildExpiryReport({
    quotaRecords: [rec("wb", "b@x.com", [
      { name: "deepseek-v4 tokens (est.)", remaining: 80, limit: 100000, unit: "tokens" },
      { name: "Credits", remaining: 90, limit: 500, unit: "credits" },
    ])],
    history: {
      "wb|b@x.com": {
        "deepseek-v4 tokens (est.)": [{ at: t(1), left: 90 }, { at: t(2), left: 80 }],
        Credits: [{ at: t(1), left: 95 }, { at: t(2), left: 90 }],
      },
    },
    now,
  })
  const acc = report.accounts[0]
  assert.equal(acc.todayUsed.window, "Credits")
  assert.equal(acc.todayUsed.unit, "credits")
  assert.equal(acc.todayUsed.credits.toFixed(1), "25.0") // 5% × 500/100，而非 10% × 100000
})

test("today usage: a token-only drop is not credits — it shows as nothing", () => {
  // 真实案例（11-25）：tokens (est.) 窗口 limit 2 亿，今天降 0.07%，
  // 旧逻辑把 0.07% × 2亿/100 = 14 万 tokens 当积分显示成"今日已用 14.0 万"。
  const now = NOW
  const midnight = new Date(now); midnight.setHours(0, 0, 0, 0)
  const t = (h) => new Date(midnight.getTime() + h * 3600000).toISOString()
  const report = buildExpiryReport({
    quotaRecords: [rec("workbuddy", "ff@x.com", [
      { name: "Credits", remaining: 100, limit: 500, unit: "credits" },
      { name: "Extra credits", remaining: 89.59, limit: 4768, amount: 496.22, unit: "credits" },
      { name: "deepseek-v4.1-flash tokens (est.)", remaining: 21.21, limit: 200000000 },
    ])],
    history: {
      "workbuddy|ff@x.com": {
        Credits: [{ at: t(1), left: 100 }, { at: t(2), left: 100 }],
        "Extra credits": [{ at: t(1), left: 89.59 }, { at: t(2), left: 89.59 }],
        "deepseek-v4.1-flash tokens (est.)": [{ at: t(1), left: 21.28 }, { at: t(2), left: 21.21 }],
      },
    },
    now,
  })
  const acc = report.accounts[0]
  // 积分窗口今天没有下降读数 → null；token 降幅（0.07% × 2亿）不换成积分
  assert.equal(acc.todayUsed ?? undefined, undefined)
})

test("total: limit+remaining stands in when amount is omitted (magpie's omitempty on a zero-used window)", () => {
  // 周期初 used=0：magpie 的 Amount 是 omitempty，JSON 里没有 amount，
  // loomy/kiro/modelscope/workbuddy 的窗口长这样——总剩余要用 limit × remaining% 还原
  const report = buildExpiryReport({
    quotaRecords: [
      rec("loomy", "186****1325", [
        { name: "积分合计", used: 0, remaining: 100, limit: 5626, unit: "credits", runsOutAt: day(2), runsOut: 4984 },
        { name: "每日赠送积分", used: 0, remaining: 100, display: "4984 credits", text: true },
      ]),
      rec("workbuddy", "ff@x.com", [
        { name: "Credits", used: 0, remaining: 100, limit: 500, unit: "credits" },
        { name: "Total credits", used: 7.89, remaining: 92.1057620121304, limit: 5276, amount: 416.5, unit: "credits" },
      ]),
      rec("kiro", "k@x.com", [
        { name: "Credits", used: 100, remaining: 0, limit: 50, unit: "credits" }, // 只有 used，无 remaining
      ]),
    ],
    now: NOW,
  })
  const byProv = Object.fromEntries(report.accounts.map((a) => [a.provider, a.total]))
  assert.equal(byProv.loomy.remaining, 5626) // 5626 × 100%
  assert.equal(byProv.loomy.window, "积分合计")
  // 有 amount 的聚合窗口照旧走 limit-amount，且 Total 名字优先
  assert.equal(byProv.workbuddy.remaining.toFixed(2), "4859.50") // 5276 - 416.5
  assert.equal(byProv.workbuddy.window, "Total credits")
  assert.equal(byProv.kiro.remaining, 0) // 50 × (100-100)%
})

test("pins: pinned providers lead in pin order, group-internal order kept, summary unchanged", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("aa", "a@example.com", [{ name: "积分余额", runsOutAt: day(5), runsOut: 100, remaining: 90 }]),
      rec("aa", "a2@example.com", [{ name: "积分余额", runsOutAt: day(6), runsOut: 100, remaining: 80 }]),
      rec("bb", "b@example.com", [{ name: "积分余额", runsOutAt: day(1), runsOut: 100, remaining: 50 }]),
      rec("cc", "c@example.com", [{ name: "Total credits", remaining: 40 }]),
    ],
    pins: ["bb", "cc"],
    now: NOW,
  })
  assert.deepEqual(report.accounts.map((a) => a.provider), ["bb", "cc", "aa", "aa"])
  // 组内相对顺序不变：aa 的两个账号仍按到期时间
  const aa = report.accounts.filter((a) => a.provider === "aa")
  assert.ok(aa[0].soonest.expiresIn < aa[1].soonest.expiresIn)
  assert.deepEqual(report.pins, ["bb", "cc"])
  // 置顶只改展示顺序，不改摘要（最近到期仍是 bb 的 day(1)）
  assert.equal(report.summary.nearest.provider, "bb")
})

test("soonest: base Credits window's resetsAt outranks a later expiring pack, and its loss is not lost", () => {
  // magpie 面板逐笔列到期：版本基础用量 500 到期 11/30（resetsAt），
  // 平台奖励 10 积分到期 12/1（runsOutAt）——最早的是 500。
  const report = buildExpiryReport({
    quotaRecords: [rec("workbuddy", "ff@x.com", [
      { name: "Credits", limit: 500, amount: 31, remaining: 93.74, unit: "credits", resetsAt: day(2) },
      { name: "Extra credits", limit: 4775, amount: 741, remaining: 84.5, unit: "credits", runsOutAt: day(3), runsOut: 10 },
    ])],
    now: NOW,
  })
  const acc = report.accounts[0]
  assert.equal(acc.soonest.window, "Credits")
  assert.equal(acc.soonest.expiresAt, day(2)) // 用 resetsAt 当到期时刻，不再是空
  assert.equal(acc.soonest.remaining, 93.74)
  // 将损失 = 套餐窗口重置清零的剩余量：500 - 31 = 469，不是奖励包的 10
  assert.equal(acc.soonest.runsOut, 469)
})

test("soonest: a reward pack keeps the gateway's runsOut, not limit-minus-used", () => {
  // 奖励池窗口里只有个别笔会过期（网关 runsOut=10），limit-已用 会把没过期的也算了
  const report = buildExpiryReport({
    quotaRecords: [rec("workbuddy", "hh@x.com", [
      { name: "Extra credits", limit: 4775, amount: 741, remaining: 84.5, unit: "credits", runsOutAt: day(3), runsOut: 10 },
    ])],
    now: NOW,
  })
  assert.equal(report.accounts[0].soonest.runsOut, 10)
})

test("soonest: a token window's daily refresh is not an expiry", () => {
  const report = buildExpiryReport({
    quotaRecords: [rec("wb", "t@x.com", [
      { name: "deepseek-v4.1-flash tokens (est.)", limit: 200000000, amount: 124722333, resetsAt: day(0, 1) },
    ])],
    now: NOW,
  })
  assert.equal(report.accounts[0].soonest ?? undefined, undefined)
})

test("wallet balance expiry: 5h/7d reset windows are rate windows, not expiry or loss", () => {
  // 真实 SenseNova Token Plan 形态：余额 1,200,000 积分 2027-01-30 到期；
  // 通用/Flash-Lite 的 5 小时与 7 天积分池只是限速窗口，重置不烧余额。
  const report = buildExpiryReport({
    quotaRecords: [{
      provider: "sensenova-token-plan",
      name: "SenseNova Token Plan",
      plan: "Free",
      user: "varrey",
      balance: "1,200,000 积分 · 2027-01-30 到期",
      windows: [
        { name: "通用积分池 · 5 hours", used: 26.78, remaining: 73.22, resetsAt: "2026-12-30T16:34:59Z", amount: 32135.07, limit: 120000, unit: "credits" },
        { name: "通用积分池 · 7 days", used: 11.85, remaining: 88.15, resetsAt: "2027-01-06T01:34:59Z", amount: 142223.14, limit: 1200000, unit: "credits" },
        { name: "Flash-Lite积分池 · 5 hours", used: 22.71, remaining: 77.29, resetsAt: "2026-12-30T16:34:59Z", amount: 27253.63, limit: 120000, unit: "credits" },
        { name: "Flash-Lite积分池 · 7 days", used: 2.27, remaining: 97.73, resetsAt: "2027-01-06T01:34:59Z", amount: 27253.63, limit: 1200000, unit: "credits" },
      ],
    }],
    now: Date.parse("2026-12-30T16:28:00Z"),
  })
  const acc = report.accounts[0]
  assert.equal(acc.soonest.window, "余额")
  assert.equal(acc.soonest.dateOnly, true)
  assert.equal(acc.soonest.expiresAt, new Date(2027, 0, 30, 23, 59, 59, 999).toISOString())
  assert.equal(acc.soonest.runsOut, 1200000)
  assert.equal(acc.total.window, "余额")
  assert.equal(acc.total.remaining, 1200000)
  assert.equal(acc.total.unit, "credits")
  assert.equal(acc.expiryCount, 1)
  assert.equal(acc.inHorizonCount, 0)
  assert.equal(acc.runsOutInHorizon, 0)
  const rate = acc.windows.filter((w) => w.rate)
  assert.equal(rate.length, 4)
  assert.ok(rate.every((w) => w.expiresAt === null && w.expiresMs === null && w.overdue === false))
  assert.ok(rate.every((w) => w.limit != null && w.amount != null && w.resetsAt))
  // 余额行排在最前，明细里有真实到期日；总额/将损失不再被 7 天限速窗口带偏
  assert.equal(acc.windows[0].name, "余额")
  assert.equal(acc.windows[0].balance, 1200000)
  assert.equal(acc.windows[0].display, "1,200,000 积分 · 2027-01-30 到期")
})

test("wallet balance expiry inside the horizon counts toward loss; a plain balance string does not trigger window mode", () => {
  const d = new Date(NOW + 2 * 86400000)
  const pad = (n) => String(n).padStart(2, "0")
  const text = `1,200 积分 · ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} 到期`
  const report = buildExpiryReport({
    quotaRecords: [{
      provider: "wallet",
      user: "u",
      balance: text,
      windows: [{ name: "5 hours", remaining: 80, resetsAt: day(1), limit: 100, amount: 20, unit: "credits" }],
    }],
    now: NOW,
  })
  const acc = report.accounts[0]
  assert.equal(acc.soonest.window, "余额")
  assert.equal(acc.inHorizonCount, 1)
  assert.equal(acc.runsOutInHorizon, 1200)
  assert.equal(acc.soonest.runsOut, 1200)
  assert.equal(acc.windows.find((w) => w.name === "5 hours").rate, true)

  // 没有「到期」日期的普通余额文本（如 minimax 的 "16000 credits"）不改变旧口径
  const plain = buildExpiryReport({
    quotaRecords: [{
      provider: "plain",
      user: "u",
      balance: "16000 credits",
      windows: [{ name: "Credits", remaining: 80, resetsAt: day(1), limit: 100, amount: 20, unit: "credits" }],
    }],
    now: NOW,
  }).accounts[0]
  assert.equal(plain.soonest.window, "Credits")
  assert.equal(plain.soonest.runsOut, 80)
  assert.equal(plain.windows.filter((w) => w.rate).length, 0)
})

test("daily tokens: highest-used token window wins, non-token windows stay out", () => {
  const report = buildExpiryReport({
    quotaRecords: [
      rec("workbuddy", "dt@x.com", [
        { name: "Credits", limit: 500, amount: 100, remaining: 80, unit: "credits" },
        { name: "deepseek-v4.1-flash tokens (est.)", used: 78.79, remaining: 21.21, amount: 157584920, limit: 200000000, resetsAt: day(0, 20) },
        { name: "glm-5.3-flash tokens", used: 30, remaining: 70, limit: 200000000 },
      ]),
      rec("none", "n@x.com", [{ name: "Credits", limit: 500, amount: 0, remaining: 100, unit: "credits" }]),
    ],
    now: NOW,
  })
  const byProv = Object.fromEntries(report.accounts.map((a) => [a.provider, a]))
  // 多个模型窗口取已用最高的；resetsAt 带出重置时间
  assert.equal(byProv.workbuddy.dailyTokens.used.toFixed(2), "78.79")
  assert.equal(byProv.workbuddy.dailyTokens.window, "deepseek-v4.1-flash tokens (est.)")
  assert.equal(byProv.workbuddy.dailyTokens.limit, 200000000)
  // 没有 token 窗口的账号不装数据
  assert.equal(byProv.none.dailyTokens ?? undefined, undefined)
})

test("daily tokens: used falls back to 100 - remaining when used is omitted", () => {
  const report = buildExpiryReport({
    quotaRecords: [rec("wb", "r@x.com", [
      { name: "deepseek-v4.1-flash tokens", remaining: 0.09, limit: 200000000 },
    ])],
    now: NOW,
  })
  const dt = report.accounts[0].dailyTokens
  assert.equal(dt.used.toFixed(2), "99.91") // 跑满（24h 限制）
  assert.equal(dt.limit, 200000000)
})

test("preferred: first account of every provider is marked (single account too)", () => {
  const accounts = [
    { provider: "workbuddy", user: "133****9691", label: "133", pin: "workbuddy/a" },
    { provider: "workbuddy", user: "176****1424", label: "176", pin: "workbuddy/b" },
    { provider: "raccoon", user: "Raccoon-pu-d9dd", label: "176****1424", pin: "raccoon/a" },
    { provider: "raccoon", user: "Raccoon-pu-b916", label: "186****1325", pin: "raccoon/b" },
    { provider: "trae-cn", user: "用户3318538178", label: "137", pin: "trae-cn/a" },
    { provider: "trae-cn", user: "陛下", label: "176", pin: "trae-cn/b" },
    { provider: "copilot", user: "wuyunan", pin: "copilot/x" },
  ]
  const report = buildExpiryReport({
    quotaRecords: [
      rec("workbuddy", "133****9691", [{ name: "Credits", limit: 500, remaining: 100 }]),
      rec("workbuddy", "176****1424", [{ name: "Credits", limit: 500, remaining: 100 }]),
      // 兜底快照里 raccoon 的 user 是手机号，账号列表里是 UUID + label 手机号
      rec("raccoon", "176****1424", [{ name: "Daily pool", remaining: 100 }]),
      rec("raccoon", "186****1325", [{ name: "Daily pool", remaining: 100 }]),
      // pin 命中优先于 user（网关返回的 user 可能与账号列表显示名不同）
      { provider: "trae-cn", user: "alias-user", pin: "trae-cn/a", windows: [{ name: "Credits", remaining: 100 }] },
      rec("trae-cn", "陛下", [{ name: "Credits", remaining: 100 }]),
      rec("copilot", "wuyunan", [{ name: "Chat requests", remaining: 100 }]),
    ],
    accounts,
    now: NOW,
  })
  const byKey = Object.fromEntries(report.accounts.map((a) => [a.key, a]))
  assert.equal(byKey["workbuddy|133****9691"].preferred, true)
  assert.equal(byKey["workbuddy|176****1424"].preferred, false)
  assert.equal(byKey["raccoon|176****1424"].preferred, true)
  assert.equal(byKey["raccoon|186****1325"].preferred, false)
  assert.equal(byKey["trae-cn|alias-user"].preferred, true)
  assert.equal(byKey["trae-cn|陛下"].preferred, false)
  // 单账号供应商的「使用中」账号同样视为首选
  assert.equal(byKey["copilot|wuyunan"].preferred, true)
})

test("pins: empty or absent pins keep the old order exactly", () => {
  const qrs = [
    rec("late", "b@example.com", [{ name: "积分余额", runsOutAt: day(10), runsOut: 5000, remaining: 80 }]),
    rec("soon", "a@example.com", [{ name: "积分余额", runsOutAt: day(2), runsOut: 10000, remaining: 100 }]),
  ]
  const base = buildExpiryReport({ quotaRecords: qrs, now: NOW })
  const empty = buildExpiryReport({ quotaRecords: qrs, pins: [], now: NOW })
  assert.deepEqual(empty.accounts.map((a) => a.provider), base.accounts.map((a) => a.provider))
  assert.deepEqual(empty.accounts.map((a) => a.provider), ["soon", "late"])
  assert.deepEqual(empty.pins, [])
})

test("order: manual provider order leads, unknown providers keep their relative order; order beats pins", () => {
  const qrs = [
    rec("aa", "a@example.com", [{ name: "积分余额", runsOutAt: day(1), runsOut: 100, remaining: 90 }]),
    rec("bb", "b@example.com", [{ name: "积分余额", runsOutAt: day(2), runsOut: 100, remaining: 50 }]),
    rec("cc", "c@example.com", [{ name: "积分余额", runsOutAt: day(3), runsOut: 100, remaining: 40 }]),
    rec("dd", "d@example.com", [{ name: "积分余额", runsOutAt: day(4), runsOut: 100, remaining: 30 }]),
  ]
  const report = buildExpiryReport({ quotaRecords: qrs, order: ["cc", "dd"], now: NOW })
  assert.deepEqual(report.accounts.map((a) => a.provider), ["cc", "dd", "aa", "bb"])
  // order 覆盖置顶：pins 给了 aa，但 order 里没有 aa，aa 仍在后面按到期序
  const withPins = buildExpiryReport({ quotaRecords: qrs, pins: ["aa"], order: ["cc"], now: NOW })
  assert.deepEqual(withPins.accounts.map((a) => a.provider), ["cc", "aa", "bb", "dd"])
})
