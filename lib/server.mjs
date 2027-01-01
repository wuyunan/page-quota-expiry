// 页面服务：给窗口里的"积分到期"页提供 /api/report，并托管 ui/。
//
// 数据全部来自本机 magpie：
//   当前额度优先问网关 GET /v1/magpie/quotas?kept=1（只读 magpie 自己存的快照，不触发厂商读取）；
//   网关不应答时兜底读配置目录的 quotas.json。
// 窗口里自带 runsOutAt（积分包到期时间）与 runsOut（将损失数量），本服务只做整理与排序。

import { createServer } from "node:http"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { readFile, writeFile, rename } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { join, extname, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"
import os from "node:os"
import { buildExpiryReport } from "./report.mjs"

const here = fileURLToPath(new URL(".", import.meta.url))
const UI_ROOT = join(here, "..", "ui")
const THIS_FILE = fileURLToPath(import.meta.url)

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".json": "application/json; charset=utf-8",
}

// magpie 的配置目录：便携安装时宿主以配置目录为 cwd 启动服务，所以先看 cwd；
// 其次 XDG_CONFIG_HOME，最后 ~/.config/magpie。MAGPIE_CONFIG_DIR 只作显式覆盖。
let CONFIG_OVERRIDE = ""
export function configDir() {
  if (CONFIG_OVERRIDE) return CONFIG_OVERRIDE
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR
  try {
    const cwd = process.cwd()
    for (const f of ["quotas.json", "usage.jsonl", "plugins.json", "providers.json"]) {
      if (existsSync(join(cwd, f))) return cwd
    }
  } catch {}
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg && isAbsolute(xdg)) return join(xdg, "magpie")
  return join(os.homedir(), ".config", "magpie")
}

const gatewayBase = () => {
  let a = process.env.MAGPIE_ADDR || process.env.MAGPIE_GATEWAY || "127.0.0.1:3425"
  if (!/^https?:\/\//i.test(a)) a = "http://" + a
  try {
    return new URL(a).origin
  } catch {
    return "http://127.0.0.1:3425"
  }
}
const GATEWAY = gatewayBase

// ---- 数据装载 ---------------------------------------------------------------

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return fallback
  }
}

async function gatewayQuotas() {
  const res = await fetch(`${GATEWAY()}/v1/magpie/quotas?kept=1`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error("gateway quota endpoint HTTP " + res.status)
  const body = await res.json()
  return body.data ?? []
}

// 账号顺序（组内第一个是首选）来自网关的账号列表；旧版没有该接口或网关不答时，
// 退到 logins.json 的 first 标记。单账号供应商在 report.mjs 里不会标首选。
async function gatewayAccounts() {
  const res = await fetch(`${GATEWAY()}/v1/magpie/accounts`, { signal: AbortSignal.timeout(8000) })
  if (!res.ok) throw new Error("gateway accounts endpoint HTTP " + res.status)
  const body = await res.json()
  return Array.isArray(body.data) ? body.data : []
}

function fileAccounts() {
  const logins = readJsonSafe(join(configDir(), "logins.json"), [])
  if (!Array.isArray(logins)) return []
  const byProvider = new Map()
  for (const l of logins) {
    const agent = String(l?.agent || "")
    if (!agent) continue
    // 过期/隐藏的旧登录记录不算账号（与 /v1/magpie/accounts 可见账号对齐）
    if (l.hidden || l.lapsed || l.on === false) continue
    const provider = agent.startsWith("plugin:") ? agent.slice(7) : agent
    if (!provider) continue
    if (!byProvider.has(provider)) byProvider.set(provider, [])
    byProvider.get(provider).push(l)
  }
  const out = []
  for (const [provider, list] of byProvider) {
    const first = list.find((l) => l && l.first === true)
    const ordered = first ? [first, ...list.filter((l) => l !== first)] : list
    for (const l of ordered) out.push({ provider, user: l?.user || "", pin: "" })
  }
  return out
}

// quotas.json 兜底：它只有 used，没有 remaining，但足够算百分比。
function fileQuotas() {
  const raw = readJsonSafe(join(configDir(), "quotas.json"), {})
  const out = []
  for (const [key, rec] of Object.entries(raw)) {
    const q = rec?.quota
    if (!q || !Array.isArray(q.windows)) continue
    out.push({
      provider: q.provider,
      name: q.name,
      plan: q.plan,
      user: q.user,
      // 网关记录带 alias（如手机号），兜底路径也带上，账号列才能显示"号码 名字"
      alias: q.alias || rec?.alias || "",
      // 快照键的后半段常是账号显示名/UUID（如 raccoon、codar），用来对齐 logins.json 的首选
      altUser: key.includes("/") ? key.slice(key.indexOf("/") + 1) : "",
      // 钱包余额文本（如 "1,200,000 积分 · 2027-01-30 到期"），报告里用来识别真正的余额到期日
      balance: typeof q.balance === "string" ? q.balance : "",
      windows: q.windows.map((w) => ({
        ...w,
        remaining: typeof w.remaining === "number" ? w.remaining : Math.max(0, 100 - Number(w.used || 0)),
      })),
    })
  }
  return out
}

// ---- 供应商图标 -------------------------------------------------------------
// 图标来自 magpie 的供应商配置（quota.icon / providers[].icon）：
//   - "trae" / "workbuddy-color" / "githubcopilot" 这类是 magpie 内置品牌图标；
//   - "file:<hash>.<ext>" 是用户或插件自定义图标，实文件在配置目录 icons/ 下。
// 页面在沙箱框架里（CSP 只放行插件自身路径与 data:），不能直接引用 magpie 的
// /icons/，所以把图标转成 data URL 随报告下发；web 与桌面版共用这一份数据。
const PNG_ICONS = new Set([
  "aigocode", "crush", "zcode", "alma", "hanako", "cindy", "lody", "typesafe",
  "atomcode", "snow", "mlx-serve", "gpustack", "mothx", "zoo-code",
  "kimi-code-desktop", "catpaw", "openbot", "avibe", "kun", "nowledge-mem",
  "orca", "pi-desktop", "popagent", "hindsight", "copilot-app",
])
const ICON_MIME = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
}

function iconDataUrl(file) {
  try {
    if (!existsSync(file)) return ""
    const buf = readFileSync(file)
    if (!buf.length) return ""
    const mime = ICON_MIME[extname(file).toLowerCase()] || "application/octet-stream"
    return "data:" + mime + ";base64," + buf.toString("base64")
  } catch {
    return ""
  }
}

// provider -> icon 名/文件：按 配额快照 → providers.json → 插件定义 的顺序收集，
// 越靠后的来源越新，直接覆盖。
function providerIconSpecs() {
  const specs = new Map()
  const set = (id, icon) => {
    if (id && typeof icon === "string" && icon && icon !== "generic") specs.set(String(id), icon)
  }
  const quotas = readJsonSafe(join(configDir(), "quotas.json"), {})
  for (const rec of Object.values(quotas || {})) set(rec?.quota?.provider, rec?.quota?.icon)
  const pj = readJsonSafe(join(configDir(), "providers.json"), {})
  for (const x of Array.isArray(pj?.providers) ? pj.providers : []) set(x?.id, x?.icon)
  const icons = readJsonSafe(join(configDir(), "plugin-icons.json"), {})
  const plugins = readJsonSafe(join(configDir(), "plugin-providers.json"), [])
  for (const x of Array.isArray(plugins) ? plugins : []) {
    if (!x?.id || !x?.icon) continue
    let spec = String(x.icon)
    if (/^(https?:|data:)/i.test(spec)) {
      const key = createHash("sha256").update(spec).digest("hex").slice(0, 32)
      spec = (icons && icons[key]) || ""
    }
    set(x.id, spec)
  }
  return specs
}

function providerIconFor(provider, specs) {
  const spec = specs.get(provider)
  if (!spec) return null
  if (spec.startsWith("file:")) {
    const name = spec.slice(5)
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes("..")) return null
    const url = iconDataUrl(join(configDir(), "icons", name))
    return url ? { src: url, mask: false } : null
  }
  const name = spec
  if (!/^[A-Za-z0-9-]+$/.test(name)) return null
  const ext = PNG_ICONS.has(name) ? ".png" : ".svg"
  const url = iconDataUrl(join(UI_ROOT, "icons", name + ext))
  if (!url) return null
  const colored = name.endsWith("-color") || PNG_ICONS.has(name)
  return { src: url, mask: !colored }
}

function providerIcons(providers) {
  const specs = providerIconSpecs()
  const out = {}
  for (const p of new Set(providers)) {
    const ic = providerIconFor(p, specs)
    if (ic) out[p] = ic
  }
  return out
}

// ---- 报告缓存 ---------------------------------------------------------------

export function createEngine(pinStore = null, orderStore = null) {
  const dir = configDir()
  let cache = null
  let building = null
  let lastBuild = 0
  let lastPinRev = pinStore ? pinStore.rev : 0
  let lastOrderRev = orderStore ? orderStore.rev : 0
  const MAX_AGE = 30 * 1000

  async function build(force) {
    const pinRev = pinStore ? pinStore.rev : 0
    const orderRev = orderStore ? orderStore.rev : 0
    if (!force && cache && Date.now() - lastBuild < MAX_AGE && pinRev === lastPinRev && orderRev === lastOrderRev) return cache
    if (building) return building
    building = (async () => {
      let quotaRecords
      let source = "gateway"
      let sourceError = ""
      try {
        quotaRecords = await gatewayQuotas()
      } catch (e) {
        quotaRecords = fileQuotas()
        source = "file"
        sourceError = String(e?.message || e)
      }
      let accounts
      try {
        accounts = await gatewayAccounts()
      } catch {
        accounts = fileAccounts()
      }
      const history = readJsonSafe(join(configDir(), "quota-history.json"), {})
      const report = buildExpiryReport({
        quotaRecords,
        history,
        now: Date.now(),
        pins: pinStore ? pinStore.list : [],
        order: orderStore ? orderStore.list : [],
        accounts,
      })
      report.icons = providerIcons(report.accounts.map((a) => a.provider))
      report.source = source
      report.sourceError = sourceError
      cache = report
      lastBuild = Date.now()
      lastPinRev = pinRev
      lastOrderRev = orderRev
      return report
    })().finally(() => { building = null })
    return building
  }

  return { build }
}

// ---- HTTP -------------------------------------------------------------------

const DEFAULT_PORT = 3498
const PKG = (() => {
  try { return JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) } catch { return {} }
})()
const BUILD_ID = createHash("sha1").update(readFileSync(THIS_FILE)).update(String(PKG.version || "")).digest("hex").slice(0, 10)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// port: 页面服务的端口，未给则用 DEFAULT_PORT。configDir: magpie 的配置目录。
export async function startServer({ port, configDir: given } = {}) {
  // magpie 在 input.directory 里给出配置目录，便携安装时比 cwd 探测更可靠。
  CONFIG_OVERRIDE = given && existsSync(join(given, "quotas.json")) ? given : ""

  // 置顶的供应商：存配置目录的 quota-expiry-pins.json，原子写；保存失败只丢内存态，不影响报告。
  const PINS_FILE = () => join(configDir(), "quota-expiry-pins.json")
  const loadPins = () => {
    const raw = readJsonSafe(PINS_FILE(), [])
    return Array.isArray(raw) ? [...new Set(raw.map((p) => String(p || "").trim()).filter(Boolean))] : []
  }
  const pinStore = {
    rev: 0,
    list: loadPins(),
    async save(next) {
      const clean = [...new Set((Array.isArray(next) ? next : []).map((p) => String(p || "").trim()).filter(Boolean))]
      this.list = clean
      this.rev++
      try {
        const tmp = PINS_FILE() + ".tmp"
        await writeFile(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8")
        await rename(tmp, PINS_FILE())
      } catch {}
      return clean
    },
  }
  // 供应商顺序（顺序编辑器拖出来的完整 provider id 列表）：存配置目录的
  // quota-expiry-order.json，原子写；顺序变化要立刻反映到报告，所以计入缓存键。
  const ORDER_FILE = () => join(configDir(), "quota-expiry-order.json")
  const loadOrder = () => {
    const raw = readJsonSafe(ORDER_FILE(), [])
    return Array.isArray(raw) ? [...new Set(raw.map((p) => String(p || "").trim()).filter(Boolean))] : []
  }
  const orderStore = {
    rev: 0,
    list: loadOrder(),
    async save(next) {
      const clean = [...new Set((Array.isArray(next) ? next : []).map((p) => String(p || "").trim()).filter(Boolean))]
      this.list = clean
      this.rev++
      try {
        const tmp = ORDER_FILE() + ".tmp"
        await writeFile(tmp, JSON.stringify(clean, null, 2) + "\n", "utf8")
        await rename(tmp, ORDER_FILE())
      } catch {}
      return clean
    },
  }
  const engine = createEngine(pinStore, orderStore)

  // 界面偏好（单行/双行）：存配置目录的 quota-expiry-prefs.json，原子写。
  const PREFS_FILE = () => join(configDir(), "quota-expiry-prefs.json")
  const loadPrefs = () => {
    const raw = readJsonSafe(PREFS_FILE(), {})
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
  }
  const prefStore = {
    value: loadPrefs(),
    async save(next) {
      const out = { ...this.value, single: !!this.value.single }
      if (next && typeof next.single === "boolean") out.single = next.single
      if (next && typeof next.provider === "string") out.provider = next.provider
      this.value = out
      try {
        const tmp = PREFS_FILE() + ".tmp"
        await writeFile(tmp, JSON.stringify(this.value, null, 2) + "\n", "utf8")
        await rename(tmp, PREFS_FILE())
      } catch {}
      return this.value
    },
  }
  // 页面口令：每次启动重新生成，注入到本实例返回的 HTML，不落盘。
  const KEY = randomBytes(24).toString("base64url")
  let actualPort = 0
  let OWN = new Set()
  let HOSTS = new Set()

  const own = (p) => {
    actualPort = p
    OWN = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`])
    HOSTS = new Set([`127.0.0.1:${p}`, `localhost:${p}`])
  }

  // Host 只认本进程实际监听端口上的 127.0.0.1 和 localhost，挡掉 DNS 重新绑定。
  const hostAllowed = (req) => HOSTS.has(String(req.headers.host || "").toLowerCase())
  // magpie 的插件页面在 sandbox="allow-scripts" 的框架里，导航后仍是 opaque origin，
  // 请求带的 Origin 就是字面量 "null"。允许它，但 API 一律要页面口令；其它来源拒绝。
  const originAllowed = (req) => {
    const o = req.headers.origin
    return o === undefined || o === "null" || OWN.has(o)
  }
  const corsHeaders = (req) => {
    const o = req.headers.origin
    const h = { vary: "Origin" }
    if (o === "null") h["access-control-allow-origin"] = "null"
    else if (o && OWN.has(o)) h["access-control-allow-origin"] = o
    return h
  }
  const send = (res, status, body, type = "application/json; charset=utf-8", withCors = true) => {
    const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      ...(withCors ? corsHeaders(res.req) : {}),
      "x-content-type-options": "nosniff",
    })
    res.end(data)
  }
  const keyOK = (req) => {
    const got = Buffer.from(String(req.headers["x-magpie-expiry-key"] || ""))
    const want = Buffer.from(KEY)
    return got.length === want.length && timingSafeEqual(got, want)
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1:" + (actualPort || DEFAULT_PORT))
    const pathname = url.pathname
    if (process.env.MAGPIE_EXPIRY_DEBUG && pathname.startsWith("/api/")) {
      console.log(`[quota-expiry] ${req.method} ${pathname} host=${req.headers.host || "-"} origin=${req.headers.origin || "-"} key=${req.headers["x-magpie-expiry-key"] ? "yes" : "no"}`)
    }
    if (!hostAllowed(req)) return send(res, 403, { error: "invalid host" }, undefined, false)
    if (!originAllowed(req)) return send(res, 403, { error: "cross-origin reads are not allowed" })
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...corsHeaders(req),
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers": "content-type, x-magpie-expiry-key",
        "access-control-max-age": "86400",
      })
      return res.end()
    }
    try {
      if (pathname === "/api/ping") {
        return send(res, 200, { ok: true, service: "magpie-quota-expiry", build: BUILD_ID, port: actualPort })
      }
      if (pathname.startsWith("/api/")) {
        if (!keyOK(req)) return send(res, 401, { error: "unauthorized: send the x-magpie-expiry-key header" })
        if (pathname === "/api/report") {
          const report = await engine.build(req.method === "POST")
          return send(res, 200, report)
        }
        if (pathname === "/api/pins") {
          if (req.method === "GET") return send(res, 200, { pins: pinStore.list })
          if (req.method === "POST") {
            const body = await new Promise((resolve) => {
              let chunks = ""
              req.on("data", (c) => { chunks += c; if (chunks.length > 1e6) req.destroy() })
              req.on("end", () => resolve(chunks))
              req.on("error", () => resolve("") )
            })
            try {
              const j = JSON.parse(body || "{}")
              const saved = await pinStore.save(Array.isArray(j.pins) ? j.pins : [])
              return send(res, 200, { pins: saved })
            } catch (e) {
              return send(res, 400, { error: String(e?.message || e) })
            }
          }
          return send(res, 405, { error: "method not allowed" })
        }
        if (pathname === "/api/prefs") {
          if (req.method === "GET") {
            return send(res, 200, {
              single: !!prefStore.value.single,
              provider: typeof prefStore.value.provider === "string" ? prefStore.value.provider : "",
            })
          }
          if (req.method === "POST") {
            const body = await new Promise((resolve) => {
              let chunks = ""
              req.on("data", (c) => { chunks += c; if (chunks.length > 1e6) req.destroy() })
              req.on("end", () => resolve(chunks))
              req.on("error", () => resolve("") )
            })
            try {
              const j = JSON.parse(body || "{}")
              const saved = await prefStore.save(j)
              return send(res, 200, {
                single: !!saved.single,
                provider: typeof saved.provider === "string" ? saved.provider : "",
              })
            } catch (e) {
              return send(res, 400, { error: String(e?.message || e) })
            }
          }
          return send(res, 405, { error: "method not allowed" })
        }
        if (pathname === "/api/order") {
          if (req.method === "GET") return send(res, 200, { order: orderStore.list })
          if (req.method === "POST") {
            const body = await new Promise((resolve) => {
              let chunks = ""
              req.on("data", (c) => { chunks += c; if (chunks.length > 1e6) req.destroy() })
              req.on("end", () => resolve(chunks))
              req.on("error", () => resolve("") )
            })
            try {
              const j = JSON.parse(body || "{}")
              const saved = await orderStore.save(Array.isArray(j.order) ? j.order : [])
              return send(res, 200, { order: saved })
            } catch (e) {
              return send(res, 400, { error: String(e?.message || e) })
            }
          }
          return send(res, 405, { error: "method not allowed" })
        }
        return send(res, 404, { error: "not found" })
      }

      // 静态资源
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\//, "")
      const file = join(UI_ROOT, rel)
      if (!file.startsWith(UI_ROOT)) return send(res, 403, { error: "forbidden" }, undefined, false)
      const data = await readFile(file).catch(() => null)
      if (!data) return send(res, 404, "not found", "text/plain; charset=utf-8", false)
      const type = MIME[extname(file).toLowerCase()] || "application/octet-stream"
      if (rel === "index.html") {
        // 只把注入了口令的 HTML 交给"导航"；跨源 fetch 拿不到它，也就拿不到口令。
        const mode = String(req.headers["sec-fetch-mode"] || "")
        if (mode && mode !== "navigate") return send(res, 403, { error: "cross-origin page read not allowed" }, undefined, false)
        const html = data.toString("utf8").replace("<head>", `<head>\n<meta name="magpie-expiry-key" content="${KEY}">`)
        return send(res, 200, html, type, false)
      }
      return send(res, 200, data, type, false)
    } catch (err) {
      if (res.headersSent) { try { res.end() } catch {} return }
      return send(res, 500, { error: String(err?.message || err) })
    }
  })

  // 端口：调用方给的值 → 环境变量 → 默认 3498。页面从同一份 options 读，保证一致。
  const rawWant = port ?? process.env.MAGPIE_QUOTA_EXPIRY_PORT
  let target = DEFAULT_PORT
  if (rawWant !== undefined && rawWant !== null && rawWant !== "" && Number.isFinite(Number(rawWant))) {
    const n = Number(rawWant)
    if (Number.isInteger(n) && n >= 0 && n <= 65535) target = n
  }

  const probe = async (port) => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(800) })
      if (!r.ok) return null
      const j = await r.json()
      return j && j.service === "magpie-quota-expiry" ? j : null
    } catch {
      return null
    }
  }

  const bindOnce = (p) => new Promise((resolve, reject) => {
    const cleanup = () => { server.removeListener("listening", onOk); server.removeListener("error", onErr) }
    const onOk = () => { cleanup(); own(server.address().port); resolve(true) }
    const onErr = (e) => {
      cleanup()
      // 端口被占/无权限 → 交给上层重试；其它错误直接失败
      if (e.code !== "EADDRINUSE" && e.code !== "EACCES") reject(e)
      else resolve(false)
    }
    server.once("listening", onOk)
    server.once("error", onErr)
    server.listen(p, "127.0.0.1")
  })

  // 旧实例（上一个版本或上一个宿主）还占着端口时，先复用它，保证 magpie 能在
  // 它自己的 20 秒加载窗口内成功；同时后台等它退出，再由新实例接管同一个端口。
  const takeover = (p) => {
    ;(async () => {
      for (;;) {
        await sleep(1000)
        try {
          if (await bindOnce(p)) {
            console.log(`[quota-expiry] took over ${p} with build ${BUILD_ID}`)
            return
          }
        } catch (e) {
          console.log(`[quota-expiry] takeover failed: ${e.code || e.message}`)
          return
        }
      }
    })()
  }
  const reused = (p) => ({ port: p, listening: false, reused: true, server, close: async () => { if (server.listening) server.close() } })

  const deadline = Date.now() + 20000
  let foreignSince = 0
  for (;;) {
    if (await bindOnce(target)) break
    const st = await probe(target)
    if (st) {
      if (st.build === BUILD_ID) {
        // 濒死实例也能应答一次；1.5 秒后仍活着才复用
        await sleep(1500)
        const again = await probe(target)
        if (again && again.build === BUILD_ID) {
          own(target)
          console.log(`[quota-expiry] ${target} already served by the same build, reusing it`)
          takeover(target)
          return reused(target)
        }
        continue
      }
      own(target)
      console.log(`[quota-expiry] ${target} is served by build ${st.build}; reusing it until it exits`)
      takeover(target)
      return reused(target)
    }
    // 端口上没有我们的服务：可能是别的程序，短暂重试后直接报错
    if (!foreignSince) foreignSince = Date.now()
    if (Date.now() - foreignSince > 4000) {
      throw new Error(`port ${target} is in use by another program — free it or set the plugin's port option`)
    }
    if (Date.now() >= deadline) {
      throw new Error(`port ${target} is not available — free it or set the plugin's port option`)
    }
    await sleep(150)
  }

  console.log(`[quota-expiry] listening on http://127.0.0.1:${actualPort}`)
  return { port: actualPort, listening: true, reused: false, server, close: async () => { if (server.listening) server.close() } }
}
