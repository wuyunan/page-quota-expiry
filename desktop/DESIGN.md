# 积分到期独立窗口 exe — 设计方案

状态：已实施（2026-11-19）；实测体积 6.3MB（全剥离调试信息）；已带图标与崩溃重试
日期：2026-11-19

## 8. 图标（2026-11-19 补充）

- `src/genicon.go`（`//go:build ignore`）：按 `page/icon.svg` 的设计程序化重绘（深底圆角 + 珊瑚色时钟，4 倍超采样），产出多尺寸 `icon.ico`（256/48/32/16，PNG 条目）。重跑：`cd desktop/src && go run genicon.go`。
- `go-winres simply`（goproxy.cn 安装）把 `icon.ico` 编成 `rsrc_windows_amd64.syso`，`go build` 自动拾取；图标资源 ID 为 1（go-winres 的 APP 别名）。
- `WindowOptions.IconId: 1`：标题栏与任务栏图标接同一资源。
- 完整重生成命令见 `build.mjs` 内注释。

## 9. WebView2 初始化崩溃兜底（2026-11-19 补充）

jchv/go-webview2 的控制器完成回调在 `controller` 为 nil 时直接解引用崩溃。上一实例刚关闭、其 WebView2 浏览器进程仍占用用户数据目录时可复现。宿主侧 `newWebView` recover 后等 1.5s 重试，最多 3 次；3 次失败弹窗提示（含运行时下载链接）。已验证：正常启动、快速关闭立即重开、再次启动三轮均无 panic。

## 1. 目标

把 page-quota-expiry 的"积分到期"视图打包成一个**双击直接开窗口**的 exe：

- 不装后台服务、不常驻进程：窗口开着就有数据，关窗即退出；
- 体积小：目标 **< 6MB**（不含 WebView2 运行时，系统自带）；
- 零安装依赖：目标机不需要 Node、不需要 magpie 之外装任何东西。

## 2. 技术选型

| 方案 | 体积 | 结论 |
| --- | --- | --- |
| Electron / pkg(Node+窗口) | 40–100MB | 否，体积不达标 |
| Tauri | 3–8MB | 可行但引入 Rust 工具链，构建重 |
| **Go + jchv/go-webview2** | **3–5MB** | **选定**。本机 Go 1.25.7 可用，WebView2 用系统 Evergreen 运行时 |

宿主只做两件事：开一个 WebView2 窗口 + 提供一份数据。UI、报告逻辑、渲染全部复用现有文件，**不复制、不改语义**。

## 3. 架构与数据流

```
quota-expiry.exe (Go, ~3MB)
 ├─ WebView2 窗口（加载嵌入的 ui/index.html）
 ├─ go:embed  ui/*  +  lib/report.mjs
 └─ Bind: window.host.getData(force)
      ├─ 优先 GET {MAGPIE_ADDR|127.0.0.1:3425}/v1/magpie/quotas?kept=1（8s 超时）
      └─ 兜底读 {MAGPIE_CONFIG_DIR|~/.config/magpie}/quotas.json + quota-history.json
```

页面侧（`boot.js`，仅 exe 模式注入）：

1. 检测 `window.host`（原生绑定）存在 → 走本地构建；
2. 调 `host.getData(force)` 拿原始数据（quotaRecords/history/source）；
3. 用嵌入的 `lib/report.mjs` 的 `buildExpiryReport` 现场构建报告对象；
4. 喂给 `ui/app.js` 现有渲染管线（分组、badge、倒计时、行展开原样保留）。

`ui/app.js` 的唯一改动：`load()` 开头加一个分支——`window.host` 存在时不走 `/api/report` fetch、不要求口令，改调 `host.getData()` + 本地 `buildExpiryReport`。插件版（服务模式）行为完全不变，同一份文件双端共用。

刷新节奏沿用 app.js 已有逻辑：30s 本地重算倒计时、5min 拉新数据、focus/visibilitychange 立即刷新。

## 4. 目录与构建

```
packages/page-quota-expiry/desktop/
  ├─ DESIGN.md          ← 本文档
  ├─ build.mjs          ← 构建入口（产物 release/quota-expiry.exe）
  ├─ src/               ← Go 包目录：源码 + 编译输入（go:embed/.syso 硬约束）
  │   ├─ go.mod         ← module quota-expiry-desktop; go 1.25
  │   ├─ main.go        ← 窗口、embed、Bind、getData
  │   ├─ boot.js        ← exe 模式页面引导（本地构建报告）
  │   ├─ genicon.go     ← 图标程序生成（go:build ignore）
  │   ├─ icon.ico       ← 图标源
  │   └─ assets/        ← build.mjs 从插件包拷入的共享文件（go:embed 目标）
  └─ release/           ← 最终可执行文件（与源码分离；可重建，已 gitignore）
构建：cd desktop && node build.mjs（等价于 cd src && go build ... -o ../release/quota-expiry.exe .）
```

- `-H windowsgui`：双击无黑窗；
- embed 通过 `//go:embed all:ui all:lib` 相对引用上层文件（go.mod 不允许 embed 上级目录 → 构建前由脚本把 `ui/`、`lib/`、`page/` 拷入 `desktop/embedded/`，或用 `go:generate`；文档定稿时选定其一，倾向 build 脚本拷贝，直观可控）；
- 窗口标题"积分到期"，尺寸 960×640，可缩放；主题跟随 `ui/style.css` 的 dark/light，默认 dark。

## 5. 配置约定（全部环境变量可选）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MAGPIE_ADDR` | `127.0.0.1:3425` | 网关地址 |
| `MAGPIE_CONFIG_DIR` | `~/.config/magpie` | 兜底快照目录（Windows 同路径） |

magpie 在运行时数据来自网关实时快照；magpie 关着时数据退化为 quotas.json 最后一次快照（页面已有 `noteFile` 提示文案）。

## 6. 运行前提与边界

- **WebView2 运行时**：Win11 与装有 Edge 的 Win10 自带；缺失时 exe 弹出提示并给出下载链接，不崩溃。
- exe 是**只读查看器**：不发任何厂商请求、不写 magpie 配置目录，与插件的安全边界一致。
- 多开无害：无端口、无锁，两个窗口各自读数。

## 7. 验证清单

1. `go build` 通过，产物体积 < 6MB；
2. magpie 运行中：窗口显示真实账号数据，与插件页报告一致（同一份 buildExpiryReport）；
3. magpie 关闭：退回 file 兜底，note 行出现"网关没有应答"提示；
4. `MAGPIE_CONFIG_DIR` 指向别的目录时数据随之切换；
5. 窗口关闭进程即退出（无残留）；连续开关 5 次无异常；
6. 插件回归：magpie 窗口里的"积分到期"页仍走服务模式，行为不变。
