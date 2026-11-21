# 设计：今日已用口径修复（适配新版 magpie）

状态：已实施并验证（2026-11-21；测试 11/11，实测 workbuddy|华 null→28.69 credits，exe 已重建）
日期：2026-11-21

## 1. 背景

magpie 更新多个版本后（本地仓库落后 150 提交已同步，`5a67457dc`），插件页"今日已用"数据不对：大部分账号显示为空，有发放活动的账号即使当天真实有用量也算不出来。

## 2. 根因（已用真实数据验证）

新版 magpie 的额度数据语义有两处关键变化（`internal/provider/wallet_spend.go`、`quota_history.go`）：

1. **`spent/spentSince` 只出现在 wallet 型窗口**（Balance 窗口，magpie 自己逐次读数算差额）。meter 分支（插件优先用的）因此只对 autoclaw、codar 等少数账号生效，其余全部落空。
2. **history 兜底分支的算法过时**：旧逻辑取"当天首点 left − 末点 left"的下降 × limit。但新版数据里窗口 left 会因**积分发放上涨**（如 workbuddy|华 今天 94.07 → 95.79，发放大于用量），净差为正 → 算不出 → 显示空。实际当天有下降也有上涨（先用了 0.6% 又发了更多），旧算法归零。
3. 次要问题：跨窗口取"最大 credits"时未区分单位，token 型窗口（如 deepseek tokens est.）可能压过积分窗口。

## 3. 方案

只改 `lib/report.mjs` 的 `todayUsedOf`（history 分支），meter 分支保持优先不动：

1. **改用 magpie 自己的 wallet_spend 口径**：遍历当天点位（≥ 当地 0 点），相邻两点——
   - left 下降 → 计入 spent；
   - left 上涨 → 视为发放，忽略；
   - `resetsAt` 或 `start` 变化 → 窗口新周期，跳过该次比较（重置跳变不算用量）；
   - credits = Σ(falls%) × limit / 100。
2. **单位感知选窗**：在候选窗口中优先选 unit 匹配账号主货币（credits/积分/点）或名字含 credits 的窗口，token 型窗口不参与"最大"竞争。
3. **UI 不动**：todayUsed 返回结构不变（credits/window/unit/source），`source` 仍标 `history`，tooltip 文案沿用。

## 4. 兼容性

- 旧版 magpie 数据（无发放、净下降）下，新算法与旧算法结果一致（Σfalls = 首末差）。
- 无 history 或无 limit 窗口的账号仍返回 null，页面显示"—"，不装假数据（维持原设计原则）。

## 5. 验证清单

1. 单测：构造"今天先降后涨"（发放掩盖用量）的 history，旧算法得 null、新算法得正值；纯下降场景新旧一致；跨 reset 场景不把重置跳变计为用量。
2. 现有测试 `node --test test/*.test.mjs` 全过。
3. 实测：workbuddy|华（今天净涨但实际有用量）应显示 ≈0.60%×limit 的值而非空；autoclaw meter 口径不变；页面刷新后汇总与逐账号数值合理。
4. 桌面 exe 同一份 report.mjs，重建后一并生效。

## 6. 改动范围

- `lib/report.mjs`：`todayUsedOf` 内 history 分支重写（约 30 行）+ 新增单位筛选辅助函数。
- `test/report.test.mjs`：新增 3 个用例。
- 其他文件不动。
