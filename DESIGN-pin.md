# 设计：供应商置顶

状态：已实施并验证（2026-11-23）；多个置顶按置顶先后排序。
（曾一并实施的供应商图标经用户确认后撤除——显示效果不对，代码已完全移除，只保留置顶。）
日期：2026-11-23

## 1. 现状排序规则

- `lib/report.mjs`：账号行按**最近到期时间升序**；没有到期时间的按 key（provider|user）排表尾。
- `ui/app.js`：把账号按供应商分组渲染，组顺序 = 组内最早到期的先后；组可折叠。
- "最近到期"摘要卡固定取全表第一行，不受置顶影响（它是真实最近到期）。

## 2. 交互

- 每个供应商组头（`group-head`）右侧加图钉按钮：点击切换置顶；已置顶时高亮。
- 置顶的供应商组排在所有未置顶组之前，多个置顶按置顶先后排序；组内账号仍按到期时间。
- 置顶仅影响展示顺序，不改任何数值/摘要。

## 3. 持久化

| 运行形态 | 存储 | 接口 |
| --- | --- | --- |
| 插件服务（magpie 窗口内） | `<magpie 配置目录>/quota-expiry-pins.json` | `GET /api/pins` 取、`POST /api/pins {pins:[...]}` 存（沿用页面口令校验）；`/api/report` 响应附带 `pins` |
| 桌面 exe | `%LocalAppData%\magpie-expiry\pins.json` | Go 侧新增绑定 `host.getPins()` / `host.setPins(keys)` |

pins 是供应商 id 数组（如 `["workbuddy"]`），空数组时行为与现在完全一致。

## 4. 实现要点

1. `lib/report.mjs`：`buildExpiryReport({ pins })` 在最终排序处把置顶供应商的行整体提到最前（组内顺序不变），返回体加 `pins`。
2. `lib/server.mjs`：两个新路由 + 读写 json（原子写，失败不影响报告）。
3. `ui/app.js`：组头图钉按钮、点击调 `POST /api/pins` 或 `host.setPins`，成功后本地重渲染。
4. `desktop/main.go`：Bind 增加 getPins/setPins；`desktop/boot.js` 把 pins 传给报告构建。

## 5. 验证清单

1. 单测：pins 排序（置顶组在前后值不变、多个置顶按序、空 pins 与旧行为一致）。
2. 服务模式实测：置顶 workbuddy → 刷新后仍在最前；重启插件宿主后仍保留；取消置顶恢复原顺序。
3. 桌面 exe 实测：置顶后重开窗口保留。
4. 现有 12 个测试全过。

## 6. 改动范围

`lib/report.mjs`、`lib/server.mjs`、`ui/app.js`、`ui/style.css`（图钉样式）、`desktop/main.go`、`desktop/boot.js`、`test/report.test.mjs`。
