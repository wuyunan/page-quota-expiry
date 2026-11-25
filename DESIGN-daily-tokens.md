# 设计：账号行显示模型每日 token 上限用量

2026-11-25 · 待审核

## 背景

workbuddy 等供应商给每个账号设了每日 token 上限（窗口如 `deepseek-v4.1-flash tokens (est.)`，
`limit: 200000000`，每天按 `resetsAt` 重置）。用量跑满 100% 后该账号被 24h 限制卡住，
但插件账号行上看不出来，只有展开详情才能看到。

gateway 数据齐全：`amount`（已用 tokens）、`limit`、`used`（%）、`resetsAt`。

## 方案

### 数据（lib/report.mjs）

每个账号加 `dailyTokens` 字段，从窗口里挑 token 型（名字或单位含 token、limit > 0）
且带 `used`/`remaining` 的；多个模型窗口取**已用百分比最高**的那个（卡住的是它）：

```js
dailyTokens: { used: 78.79, limit: 200000000, amount: 157584920,
               resetsAt: "...", window: "deepseek-v4.1-flash tokens (est.)" }
```

只做展示，不进"今日已用"、不影响到期/将损失（单位是 tokens，不是积分）。

### 展示（ui/app.js + style.css）——已定：加一列，柱状条 + 百分比

表头在"今日已用"后加一列"日 tokens"（8 列）：

- 迷你进度条（约 60px）+ 百分比数字，右对齐
- ≥90%：橙色；≥100%（或 remaining ≤ 0.1）：红色，显示"满"，表示已被 24h 限制卡住
- 悬停 title 显示完整信息：`157,584,920 / 200,000,000 tokens · 15:19 重置`

没有 token 窗口或没有用量数据的账号显示 "—"（跟签到一样，不装假数据）。

窗口按免费模型各自生成（`deepseek-v4.1-flash tokens (est.)`、`glm-xxx tokens`…），
多个模型窗口时取已用百分比最高的那个——被 24h 限制卡住的就是它。

## 测试

- token 窗口 used 78% → dailyTokens.used = 78.79
- 多个 token 窗口取 used 最高
- 无 token 窗口 → dailyTokens = null
- used ≥ 100 → 标"满"（前端按值渲染，报告只出数据）
