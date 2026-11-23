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
const ICONS_ROOT = join(UI_ROOT, "icons")
const THIS_FILE = fileURLToPath(import.meta.url)

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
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

// quotas.json 兜底：它只有 used，没有 remaining，但足够算百分比。
function fileQuotas() {
  const raw = readJsonSafe(join(configDir(), "quotas.json"), {})
  const out = []
  for (const rec of Object.values(raw)) {
    const q = rec?.quota
    if (!q || !Array.isArray(q.windows)) continue
    out.push({
      provider: q.provider,
      name: q.name,
      plan: q.plan,
      icon: q.icon,
      user: q.user,
      windows: q.windows.map((w) => ({
        ...w,
        remaining: typeof w.remaining === "number" ? w.remaining : Math.max(0, 100 - Number(w.used || 0)),
      })),
    })
  }
  return out
}

// 网关的 Quota 结构不带 icon（那是 GUI 侧的字段），但快照 quotas.json 里有。
// 快照是网关自己存的同一份数据，按 provider|user 对上就把 icon 补进记录。
function snapshotIconMap() {
  const raw = readJsonSafe(join(configDir(), "quotas.json"), {})
  const map = {}
  for (const rec of Object.values(raw)) {
    const q = rec?.quota
    if (q?.provider && q?.icon) map[`${q.provider}|${q.user || ""}`] = String(q.icon)
  }
  return map
}

function withSnapshotIcons(quotaRecords) {
  const map = snapshotIconMap()
  if (!Object.keys(map).length) return quotaRecords
  for (const r of quotaRecords || []) {
    if (r && !r.icon) {
      const hit = map[`${r.provider}|${r.user || ""}`]
      if (hit) r.icon = hit
    }
  }
  return quotaRecords
}

// ---- 图标解析 ---------------------------------------------------------------

// 用户自传图标的文件名（与 magpie 的 provider.IconFile 同一规则）：内容哈希 + 扩展名。
const USER_ICON_NAME = /^[0-9a-f]{16}\.(png|jpg|jpeg|gif|webp|ico|svg)$/

// 一个 icon 名的 {src, mono}：内置名指向本服务的静态文件；file: 前缀读
// magpie 配置目录的 icons/ 文件夹（服务端现读，data URL）。找不到返回 null。
async function resolveIcon(name) {
  const n = String(name || "")
  if (!n || n === "generic") return null
  if (n.startsWith("file:")) {
    const file = n.slice(5)
    if (!USER_ICON_NAME.test(file)) return null
    const data = await readFile(join(configDir(), "icons", file)).catch(() => null)
    if (!data) return null
    const ext = extname(file).toLowerCase().slice(1)
    const ctype = { svg: "image/svg+xml", png: "image/png", ico: "image/x-icon", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[ext] || "application/octet-stream"
    return { src: `data:${ctype};base64,${data.toString("base64")}`, mono: false }
  }
  if (/[:/\\]/.test(n)) return null
  for (const ext of [".svg", ".png"]) {
    const data = await readFile(join(ICONS_ROOT, n + ext)).catch(() => null)
    if (!data) continue
    // 单色 SVG（非 -color 后缀）页面用 mask 以文字色绘制，跟 magpie 一样
    return { src: `icons/${n}${ext}`, mono: ext === ".svg" && !n.endsWith("-color") }
  }
  return null
}

// 批量解析报告里出现的所有 icon 名：{ 名: {src, mono} }，找不到的缺席。
async function resolveIcons(quotaRecords) {
  const names = [...new Set((quotaRecords || []).map((r) => r?.icon).filter(Boolean))]
  const entries = await Promise.all(names.map(async (n) => [n, await resolveIcon(n)]))
  return Object.fromEntries(entries.filter(([, v]) => v))
}

// ---- 报告缓存 ---------------------------------------------------------------

export function createEngine(pinStore = null) {
  const dir = configDir()
  let cache = null
  let building = null
  let lastBuild = 0
  let lastPinRev = pinStore ? pinStore.rev : 0
  const MAX_AGE = 30 * 1000

  async function build(force) {
    const pinRev = pinStore ? pinStore.rev : 0
    if (!force && cache && Date.now() - lastBuild < MAX_AGE && pinRev === lastPinRev) return cache
    if (building) return building
    building = (async () => {
      let quotaRecords
      let source = "gateway"
      let sourceError = ""
      try {
        quotaRecords = withSnapshotIcons(await gatewayQuotas())
      } catch (e) {
        quotaRecords = fileQuotas()
        source = "file"
        sourceError = String(e?.message || e)
      }
      const history = readJsonSafe(join(configDir(), "quota-history.json"), {})
      const report = buildExpiryReport({
        quotaRecords,
        history,
        now: Date.now(),
        pins: pinStore ? pinStore.list : [],
      })
      report.icons = await resolveIcons(quotaRecords)
      report.source = source
      report.sourceError = sourceError
      cache = report
      lastBuild = Date.now()
      lastPinRev = pinRev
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
  const engine = createEngine(pinStore)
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
        return send(res, 404, { error: "not found" })
      }

      // 内置供应商图标：ui/icons/<name>.svg|.png，名字只认这个形态
      if (pathname.startsWith("/icons/")) {
        const name = pathname.slice(7)
        if (!/^[A-Za-z0-9_-]+\.(svg|png)$/.test(name)) return send(res, 403, { error: "forbidden" }, undefined, false)
        const file = join(ICONS_ROOT, name)
        if (!file.startsWith(ICONS_ROOT)) return send(res, 403, { error: "forbidden" }, undefined, false)
        const data = await readFile(file).catch(() => null)
        if (!data) return send(res, 404, "not found", "text/plain; charset=utf-8", false)
        const type = MIME[extname(file).toLowerCase()] || "application/octet-stream"
        res.writeHead(200, { "content-type": type, "cache-control": "max-age=86400", "x-content-type-options": "nosniff" })
        return res.end(data)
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
