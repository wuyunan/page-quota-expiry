# DESIGN: page-quota-expiry — 账号积分到期视图

> 状态：待审核（审核通过后实施）
> 模板来源：`packages/page-model-quota`（MIT），架构原样复制，只换数据加工与界面。

## 1. 目标

一个 magpie 页面插件，回答一个问题：**每个账号最近一笔积分什么时候到期、到期会损失多少、该账号还剩多少**，按到期时间升序排列，方便"先把快过期的用掉"。

硬约束：

- **零厂商外联**：不碰任何 Trae/WorkBuddy 等 API，不签到，只读本机数据
- **零主仓改动**：不依赖 magpie 特定版本行为，magpie 更新不影响它
- 不做 token 换算估算（那是 page-model-quota 的事，两者互补）

## 2. 数据源（全部本机）

| 优先级 | 来源 | 内容 |
| --- | --- | --- |
| 1 | 本机网关 `GET /v1/magpie/quotas?kept=1` | 各账号当前窗口快照，带 `remaining` |
| 2 | 配置目录 `quotas.json`（兜底） | 最后一次读取的快照 |

窗口字段（已在本地 `quotas.json` 实测确认存在）：

- `name` — 窗口名（积分余额 / 每日签到 / Total credits…）
- `used` / `remaining` — 使用与剩余百分比
- `resetsAt` — 周期型窗口的重置时间
- **`runsOutAt`** — 该积分包的到期时间（核心字段）
- **`runsOut`** — 到期将损失的积分数量（核心字段）
- `unit` — 单位（积分 / tokens / 次）

读取位置逻辑沿用 page-model-quota 的 `configDir()`：`MAGPIE_CONFIG_DIR` → cwd 探测 → XDG → `~/.config/magpie`。

## 3. 架构（照搬 page-model-quota）

```
magpie 窗口内沙盒页 page/index.html（CSP 禁网）
   │  boot.js 跳转
   ▼
插件宿主本地服务 127.0.0.1:3497（端口可配，避开 3496）
   ├─ GET /api/report  → 到期报表 JSON（30s 缓存 + 请求合并）
   └─ 静态托管 ui/（注入一次性页面口令，API 校验 x-magpie-quota-key）
```

安全模型与模板一致：Host 校验、opaque origin（`Origin: null`）放行、口令只随导航 HTML 注入、timingSafeEqual 比对。

## 4. 核心逻辑（lib/report.mjs，新写）

对每个 `provider|user` 账号：

1. 遍历全部窗口，筛出**有 `runsOutAt` 且未过期**的窗口（到期时间已过的计入"已过期"组）
2. 按 `runsOutAt` 升序取最早一笔为该账号的"最近到期"
3. 每行输出：
   - `provider`、`user`、`window`（窗口名）
   - `expiresAt`（ISO）+ `expiresIn`（毫秒，页面换算"3 天 4 小时"）
   - `runsOut`（将损失积分，可能为空）
   - `remaining`（该窗口剩余 %）、`unit`
   - `overdue`（已过期标记）
4. 全表按 `expiresAt` 升序；无到期时间的账号聚合在"无到期"分组末尾
5. 紧迫度分级（页面着色）：`<24h` 红 / `<72h` 黄 / 其余正常

不做的事：不估算 token、不合并窗口、不碰 usage.jsonl（体积与复杂度都省了，报表天然秒出）。

## 5. 界面（ui/）

一张主表 + 一个折叠明细：

```
供应商/账号            窗口        将损失积分   剩余%   到期倒计时
autoclaw-cn/175****1325 积分余额     10,000      100%    3天3小时  ← 红
workbuddy/wyn@…        credits      79,700      60%     12天      ← 黄
codar/signed in        (无到期记录)              —       —
```

- 默认升序（最紧急在最上）；倒计时列每分钟自动重算（不重新拉数据）
- 行展开显示该账号全部窗口（含 `resetsAt` 周期窗口）
- 顶栏：数据来源标识（gateway/file）、生成时间、手动刷新按钮（仅触发重建本报表，不触发厂商读取）

## 6. 包信息

- 包名：`@magpie-community/page-quota-expiry`（`packages/page-quota-expiry`）
- 宿主服务 id：`magpie-quota-expiry`；默认端口 **3497**（可配 `port` 选项）
- 页面标题：积分到期 / Quota Expiry；`replaces` 不设（新增侧边栏页，不顶替内置页）
- license MIT，engines 同模板

## 7. 实施步骤

1. `cp -r packages/page-model-quota packages/page-quota-expiry` 并改名（package.json / index.mjs / server.mjs 的 service 标识 / BUILD_ID 源文件）
2. 删去 lib/report.mjs 的 token 估算部分，新写第 4 节逻辑
3. 重写 ui/（表格 + 着色 + 倒计时），page/、安全层原样保留
4. 测试：`node --test test/*.test.mjs`，用构造 fixture 验证排序、过期剔除、无 runsOutAt 账号归组、口令与 Host 校验

## 8. 验证标准

- [ ] `npm test` 全绿（fixture：多账号、多窗口、过期窗口、无到期账号）
- [ ] 独立起服 `node serve.mjs` 能读真实 `~/.config/magpie/quotas.json` 出表
- [ ] magpie 内安装后页面可开、数据与 `magpie quota --json` 一致
- [ ] 抓包确认运行期对本机网关外**零请求**（仅 `kept=1` 本机网关读取，无厂商域名）
