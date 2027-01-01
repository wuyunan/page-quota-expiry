// 积分到期 — 独立窗口版。
// 双击直接开一个 WebView2 窗口，页面内嵌（ui/ + report.mjs），宿主只提供数据：
//   优先问网关 GET /v1/magpie/quotas?kept=1（MAGPIE_ADDR 可覆盖，8s 超时）；
//   网关不应答时兜底读配置目录的 quotas.json + quota-history.json。
// 无端口、无后台服务，窗口关闭进程即退出。见 DESIGN.md。
package main

import (
	"crypto/sha256"
	"embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/jchv/go-webview2"
)

// 共享文件由 build.mjs 从插件包拷入 assets/，boot.js 是桌面版专属引导。
var (
	//go:embed assets/index.html
	indexHTML string
	//go:embed assets/style.css
	styleCSS string
	//go:embed assets/app.js
	appJS string
	//go:embed assets/report.mjs
	reportJS string
	//go:embed boot.js
	bootJS string
	//go:embed assets/icons
	iconsFS embed.FS
)

// pageHTML 把样式与脚本内联进 index.html。报告逻辑、引导、页面脚本按顺序
// 合成一个 module 脚本（module 天然在 DOM 解析后执行，app.js 引导顺序不变）；
// report.mjs 去掉 export 后与 boot.js 同作用域，__buildReport 直接可用。
func pageHTML() string {
	module := "<script type=\"module\">\n" +
		strings.Replace(reportJS, "export function buildExpiryReport", "function buildExpiryReport", 1) +
		"\n" + bootJS + "\n" + appJS + "\n</script>"
	page := strings.Replace(indexHTML,
		`<link rel="stylesheet" href="style.css">`,
		"<style>\n"+styleCSS+"\n</style>", 1)
	return strings.Replace(page, `<script src="app.js"></script>`, module, 1)
}

// ---- 配置：与 lib/server.mjs 的解析规则一致 ---------------------------------

func gatewayBase() string {
	a := os.Getenv("MAGPIE_ADDR")
	if a == "" {
		a = os.Getenv("MAGPIE_GATEWAY")
	}
	if a == "" {
		a = "127.0.0.1:3425"
	}
	if !strings.HasPrefix(a, "http://") && !strings.HasPrefix(a, "https://") {
		a = "http://" + a
	}
	if u, err := url.Parse(a); err == nil && u.Host != "" {
		return u.Scheme + "://" + u.Host
	}
	return "http://127.0.0.1:3425"
}

// 配置目录：显式 MAGPIE_CONFIG_DIR → cwd 探测（便携安装）→ XDG_CONFIG_HOME →
// ~/.config/magpie。Windows 上 magpie 也用 ~/.config/magpie。
func configDir() string {
	if v := os.Getenv("MAGPIE_CONFIG_DIR"); v != "" {
		return v
	}
	if cwd, err := os.Getwd(); err == nil {
		for _, f := range []string{"quotas.json", "usage.jsonl", "plugins.json", "providers.json"} {
			if _, err := os.Stat(filepath.Join(cwd, f)); err == nil {
				return cwd
			}
		}
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" && filepath.IsAbs(xdg) {
		return filepath.Join(xdg, "magpie")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		home = "."
	}
	return filepath.Join(home, ".config", "magpie")
}

// ---- 数据装载 ----------------------------------------------------------------

func readJSONFile(path string) json.RawMessage {
	b, err := os.ReadFile(path)
	if err != nil || !json.Valid(b) {
		return nil
	}
	return json.RawMessage(b)
}

// quotas.json 兜底：只有 used 没有 remaining，补一个百分比（与服务版 fileQuotas 同口径）。
func fileQuotas() []map[string]any {
	out := []map[string]any{}
	raw := readJSONFile(filepath.Join(configDir(), "quotas.json"))
	if raw == nil {
		return out
	}
	var records map[string]map[string]any
	if json.Unmarshal(raw, &records) != nil {
		return out
	}
	for key, rec := range records {
		q, ok := rec["quota"].(map[string]any)
		if !ok {
			continue
		}
		wins, ok := q["windows"].([]any)
		if !ok {
			continue
		}
		windows := []map[string]any{}
		for _, w := range wins {
			wm, ok := w.(map[string]any)
			if !ok {
				continue
			}
			if _, ok := wm["remaining"].(float64); !ok {
				used, _ := wm["used"].(float64)
				rem := 100 - used
				if rem < 0 {
					rem = 0
				}
				wm["remaining"] = rem
			}
			windows = append(windows, wm)
		}
		altUser := ""
		if i := strings.Index(key, "/"); i >= 0 {
			altUser = key[i+1:]
		}
		out = append(out, map[string]any{
			"provider": q["provider"],
			"name":     q["name"],
			"plan":     q["plan"],
			"user":     q["user"],
			"altUser":  altUser,
			"balance":  q["balance"],
			"windows":  windows,
		})
	}
	return out
}

// ---- 供应商图标（与服务版 lib/server.mjs 同口径） ----------------------------

var pngIcons = map[string]bool{
	"aigocode": true, "crush": true, "zcode": true, "alma": true, "hanako": true,
	"cindy": true, "lody": true, "typesafe": true, "atomcode": true, "snow": true,
	"mlx-serve": true, "gpustack": true, "mothx": true, "zoo-code": true,
	"kimi-code-desktop": true, "catpaw": true, "openbot": true, "avibe": true,
	"kun": true, "nowledge-mem": true, "orca": true, "pi-desktop": true,
	"popagent": true, "hindsight": true, "copilot-app": true,
}

var iconMime = map[string]string{
	".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
	".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
}

func safeIconName(s string) bool {
	if s == "" || strings.Contains(s, "..") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' {
			continue
		}
		return false
	}
	return true
}

func iconFileDataURL(file string) string {
	ext := strings.ToLower(filepath.Ext(file))
	mime := iconMime[ext]
	if mime == "" {
		return ""
	}
	b, err := os.ReadFile(file)
	if err != nil || len(b) == 0 {
		return ""
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(b)
}

func providerIconSpecs() map[string]string {
	specs := map[string]string{}
	set := func(id, icon string) {
		if id != "" && icon != "" && icon != "generic" {
			specs[id] = icon
		}
	}
	if raw := readJSONFile(filepath.Join(configDir(), "quotas.json")); raw != nil {
		var records map[string]map[string]any
		if json.Unmarshal(raw, &records) == nil {
			for _, rec := range records {
				q, ok := rec["quota"].(map[string]any)
				if !ok {
					continue
				}
				id, _ := q["provider"].(string)
				ic, _ := q["icon"].(string)
				set(id, ic)
			}
		}
	}
	if raw := readJSONFile(filepath.Join(configDir(), "providers.json")); raw != nil {
		var obj struct {
			Providers []map[string]any `json:"providers"`
		}
		if json.Unmarshal(raw, &obj) == nil {
			for _, x := range obj.Providers {
				id, _ := x["id"].(string)
				ic, _ := x["icon"].(string)
				set(id, ic)
			}
		}
	}
	if raw := readJSONFile(filepath.Join(configDir(), "plugin-providers.json")); raw != nil {
		cache := map[string]string{}
		if craw := readJSONFile(filepath.Join(configDir(), "plugin-icons.json")); craw != nil {
			_ = json.Unmarshal(craw, &cache)
		}
		var list []map[string]any
		if json.Unmarshal(raw, &list) == nil {
			for _, x := range list {
				id, _ := x["id"].(string)
				ic, _ := x["icon"].(string)
				if id == "" || ic == "" {
					continue
				}
				if strings.HasPrefix(ic, "http://") || strings.HasPrefix(ic, "https://") || strings.HasPrefix(ic, "data:") {
					sum := sha256.Sum256([]byte(ic))
					ic = cache[hex.EncodeToString(sum[:])[:32]]
				}
				set(id, ic)
			}
		}
	}
	return specs
}

func getIcons() map[string]any {
	out := map[string]any{}
	for id, spec := range providerIconSpecs() {
		if strings.HasPrefix(spec, "file:") {
			name := strings.TrimPrefix(spec, "file:")
			if !safeIconName(name) {
				continue
			}
			url := iconFileDataURL(filepath.Join(configDir(), "icons", name))
			if url != "" {
				out[id] = map[string]any{"src": url, "mask": false}
			}
			continue
		}
		if !safeIconName(spec) || !safeIconName(spec + ".svg") {
			continue
		}
		ext := ".svg"
		if pngIcons[spec] {
			ext = ".png"
		}
		b, err := iconsFS.ReadFile("assets/icons/" + spec + ext)
		if err != nil || len(b) == 0 {
			continue
		}
		mime := iconMime[ext]
		out[id] = map[string]any{
			"src":  "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(b),
			"mask": !(strings.HasSuffix(spec, "-color") || pngIcons[spec]),
		}
	}
	return out
}

// 账号列表（组内第一个是首选）来自网关 /v1/magpie/accounts；网关不答时退回
// logins.json 的 first 标记，与服务版 gatewayAccounts/fileAccounts 同口径。
func gatewayAccounts() []map[string]any {
	client := &http.Client{Timeout: 8 * time.Second}
	resp, err := client.Get(gatewayBase() + "/v1/magpie/accounts")
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	var envelope struct {
		Data []map[string]any `json:"data"`
	}
	if json.Unmarshal(body, &envelope) != nil {
		return nil
	}
	return envelope.Data
}

func fileAccounts() []map[string]any {
	raw := readJSONFile(filepath.Join(configDir(), "logins.json"))
	if raw == nil {
		return []map[string]any{}
	}
	var logins []map[string]any
	if json.Unmarshal(raw, &logins) != nil {
		return []map[string]any{}
	}
	order := []string{}
	groups := map[string][]map[string]any{}
	for _, l := range logins {
		agent, _ := l["agent"].(string)
		if agent == "" {
			continue
		}
		// 过期/隐藏的旧登录记录不算账号（与 /v1/magpie/accounts 可见账号对齐）
		if _, ok := l["hidden"]; ok {
			continue
		}
		if _, ok := l["lapsed"]; ok {
			continue
		}
		if on, ok := l["on"].(bool); ok && !on {
			continue
		}
		provider := strings.TrimPrefix(agent, "plugin:")
		if _, ok := groups[provider]; !ok {
			order = append(order, provider)
		}
		groups[provider] = append(groups[provider], l)
	}
	out := []map[string]any{}
	for _, provider := range order {
		list := groups[provider]
		firstIdx := -1
		for i, l := range list {
			if b, _ := l["first"].(bool); b {
				firstIdx = i
				break
			}
		}
		emit := func(i int) {
			out = append(out, map[string]any{"provider": provider, "user": list[i]["user"], "pin": ""})
		}
		if firstIdx >= 0 {
			emit(firstIdx)
		}
		for i := range list {
			if i != firstIdx {
				emit(i)
			}
		}
	}
	return out
}

// 网关快照优先，失败退回本地文件。返回值与服务版 gatewayQuotas/fileQuotas 一致。
func loadQuotas() (json.RawMessage, string, string) {
	client := &http.Client{Timeout: 8 * time.Second}
	target := gatewayBase() + "/v1/magpie/quotas?kept=1"
	resp, err := client.Get(target)
	if err != nil {
		raw, _ := json.Marshal(fileQuotas())
		return raw, "file", err.Error()
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if resp.StatusCode != http.StatusOK {
		raw, _ := json.Marshal(fileQuotas())
		return raw, "file", fmt.Sprintf("gateway quota endpoint HTTP %d", resp.StatusCode)
	}
	var envelope struct {
		Data json.RawMessage `json:"data"`
	}
	if json.Unmarshal(body, &envelope) != nil || len(envelope.Data) == 0 {
		raw, _ := json.Marshal(fileQuotas())
		return raw, "file", "gateway response missing data"
	}
	return envelope.Data, "gateway", ""
}

var (
	dataMu    sync.Mutex
	dataCache []byte
	dataAt    time.Time
)

const dataTTL = 30 * time.Second

// getData 是绑定给页面的宿主函数：window.host(force)。缓存 30s，
// 与服务版 /api/report 的 MAX_AGE 一致。
func getData(force bool) (map[string]any, error) {
	dataMu.Lock()
	defer dataMu.Unlock()
	if !force && dataCache != nil && time.Since(dataAt) < dataTTL {
		return decode(dataCache), nil
	}
	quotas, source, sourceError := loadQuotas()
	if source == "file" && len(quotas) == 0 {
		quotas = json.RawMessage("[]")
	}
	history := readJSONFile(filepath.Join(configDir(), "quota-history.json"))
	if history == nil {
		history = json.RawMessage("{}")
	}
	accounts := gatewayAccounts()
	if len(accounts) == 0 {
		accounts = fileAccounts()
	}
	icons := getIcons()
	payload, err := json.Marshal(map[string]any{
		"quotaRecords": quotas,
		"history":      history,
		"accounts":     accounts,
		"icons":        icons,
		"source":       source,
		"sourceError":  sourceError,
	})
	if err != nil {
		return map[string]any{"quotaRecords": []any{}, "history": map[string]any{}, "accounts": []any{}, "source": "file", "sourceError": err.Error()}, nil
	}
	dataCache = payload
	dataAt = time.Now()
	return decode(payload), nil
}

func decode(b []byte) map[string]any {
	var m map[string]any
	if json.Unmarshal(b, &m) != nil || m == nil {
		return map[string]any{"quotaRecords": []any{}, "history": map[string]any{}, "icons": map[string]any{}, "source": "file", "sourceError": "internal cache error"}
	}
	if _, ok := m["icons"]; !ok {
		m["icons"] = map[string]any{}
	}
	return m
}

// ---- 置顶 --------------------------------------------------------------------

// 桌面版的置顶存 LocalAppData\magpie-expiry\pins.json（WebView2 用户数据目录旁），
// 与服务版的 magpie 配置目录各存各的。
func pinsFile(dataPath string) string { return filepath.Join(dataPath, "pins.json") }

func getPins(dataPath string) []string {
	b, err := os.ReadFile(pinsFile(dataPath))
	if err != nil || !json.Valid(b) {
		return []string{}
	}
	var pins []string
	if json.Unmarshal(b, &pins) != nil || pins == nil {
		return []string{}
	}
	return pins
}

func setPins(dataPath string, keys []string) (bool, error) {
	clean := []string{}
	seen := map[string]bool{}
	for _, k := range keys {
		k = strings.TrimSpace(k)
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		clean = append(clean, k)
	}
	if err := os.MkdirAll(dataPath, 0o755); err != nil {
		return false, err
	}
	b, err := json.MarshalIndent(clean, "", "  ")
	if err != nil {
		return false, err
	}
	tmp := pinsFile(dataPath) + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return false, err
	}
	if err := os.Rename(tmp, pinsFile(dataPath)); err != nil {
		return false, err
	}
	return true, nil
}

// ---- 界面偏好（单行/双行） ---------------------------------------------------

// 供应商顺序：order.json 存完整的 provider id 列表（顺序编辑器保存）。
func orderFile(dataPath string) string { return filepath.Join(dataPath, "order.json") }

func getOrder(dataPath string) []string {
	b, err := os.ReadFile(orderFile(dataPath))
	if err != nil || !json.Valid(b) {
		return []string{}
	}
	var order []string
	if json.Unmarshal(b, &order) != nil || order == nil {
		return []string{}
	}
	clean := []string{}
	seen := map[string]bool{}
	for _, p := range order {
		p = strings.TrimSpace(p)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		clean = append(clean, p)
	}
	return clean
}

func setOrder(dataPath string, keys []string) (bool, error) {
	clean := []string{}
	seen := map[string]bool{}
	for _, k := range keys {
		k = strings.TrimSpace(k)
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		clean = append(clean, k)
	}
	if err := os.MkdirAll(dataPath, 0o755); err != nil {
		return false, err
	}
	b, err := json.MarshalIndent(clean, "", "  ")
	if err != nil {
		return false, err
	}
	tmp := orderFile(dataPath) + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return false, err
	}
	if err := os.Rename(tmp, orderFile(dataPath)); err != nil {
		return false, err
	}
	return true, nil
}

// 桌面版的行密度存 LocalAppData\magpie-expiry\prefs.json，与置顶同目录。
func prefsFile(dataPath string) string { return filepath.Join(dataPath, "prefs.json") }

type prefs struct {
	Single   bool   `json:"single"`
	Provider string `json:"provider"`
}

func getPrefs(dataPath string) prefs {
	var p prefs
	b, err := os.ReadFile(prefsFile(dataPath))
	if err != nil || !json.Valid(b) {
		return p
	}
	_ = json.Unmarshal(b, &p)
	return p
}

func setPrefs(dataPath string, single bool, provider string) (bool, error) {
	if err := os.MkdirAll(dataPath, 0o755); err != nil {
		return false, err
	}
	b, err := json.MarshalIndent(prefs{Single: single, Provider: provider}, "", "  ")
	if err != nil {
		return false, err
	}
	tmp := prefsFile(dataPath) + ".tmp"
	if err := os.WriteFile(tmp, append(b, '\n'), 0o644); err != nil {
		return false, err
	}
	if err := os.Rename(tmp, prefsFile(dataPath)); err != nil {
		return false, err
	}
	return true, nil
}

// ---- 最小窗口尺寸 -----------------------------------------------------------

// WM_GETMINMAXINFO 的 lParam 结构：前 4 组各 2 个 LONG，最后一组是最大跟踪尺寸。
type minmaxInfo struct {
	Reserved    [2]int32
	MaxSize     [2]int32
	MaxPosition [2]int32
	MinTrack    [2]int32
	MaxTrack    [2]int32
}

var (
	user32                = syscall.NewLazyDLL("user32.dll")
	procSetWindowLongPtrW = user32.NewProc("SetWindowLongPtrW")
	procCallWindowProcW   = user32.NewProc("CallWindowProcW")
	// 子类化回调必须常驻：被 Go 回收后窗口消息会打到已释放的函数地址。
	keepAliveCallbacks []uintptr
)

const (
	gwlpWndProc     = ^uintptr(3) // GWLP_WNDPROC = -4
	wmGetMinMaxInfo = 0x0024
)

// limitMinSize 给窗口挂一个 WndProc，拦截 WM_GETMINMAXINFO 抬高最小缩放尺寸，
// 其余消息原样转给原窗口过程（WebView2 自己的处理不受影响）。
func limitMinSize(hwnd unsafe.Pointer, minW, minH int32) {
	if hwnd == nil {
		return
	}
	var orig uintptr
	cb := syscall.NewCallback(func(h, msg, wp, lp uintptr) uintptr {
		if msg == wmGetMinMaxInfo && lp != 0 {
			mi := (*minmaxInfo)(unsafe.Pointer(lp))
			if mi.MinTrack[0] < minW {
				mi.MinTrack[0] = minW
			}
			if mi.MinTrack[1] < minH {
				mi.MinTrack[1] = minH
			}
		}
		r, _, _ := procCallWindowProcW.Call(orig, h, msg, wp, lp)
		return r
	})
	keepAliveCallbacks = append(keepAliveCallbacks, cb)
	prev, _, _ := procSetWindowLongPtrW.Call(uintptr(hwnd), gwlpWndProc, cb)
	orig = prev
}

// ---- 窗口 --------------------------------------------------------------------

func alert(title, text string) {
	mb := syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW")
	t, _ := syscall.UTF16PtrFromString(title)
	m, _ := syscall.UTF16PtrFromString(text)
	_, _, _ = mb.Call(0, uintptr(unsafe.Pointer(m)), uintptr(unsafe.Pointer(t)), 0)
}

// newWebView 带重试地创建窗口。上一实例刚关闭时，它的 WebView2 浏览器进程
// 可能仍占用用户数据目录，控制器创建会失败——库的完成回调在 controller 为 nil
// 时会直接解引用崩溃（jchv/go-webview2 已知缺陷），所以这里 recover 后等 1.5s
// 重试，最多 3 次。
func newWebView(debug bool, dataPath string) (w webview2.WebView, err error) {
	for attempt := 1; ; attempt++ {
		w, err = tryNewWebView(debug, dataPath)
		if err == nil {
			return w, nil
		}
		if attempt >= 3 {
			return nil, err
		}
		time.Sleep(1500 * time.Millisecond)
	}
}

func tryNewWebView(debug bool, dataPath string) (w webview2.WebView, err error) {
	defer func() {
		if r := recover(); r != nil {
			w = nil
			err = fmt.Errorf("WebView2 初始化中断：%v", r)
		}
	}()
	w = webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:     debug,
		AutoFocus: true,
		DataPath:  dataPath,
		WindowOptions: webview2.WindowOptions{
			Title:  "积分到期",
			Width:  960,
			Height: 640,
			Center: true,
			IconId: 1, // 资源里的图标（go-winres 的 APP = ID 1），标题栏与任务栏共用
		},
	})
	if w == nil {
		return nil, fmt.Errorf("WebView2 初始化失败")
	}
	return w, nil
}

func main() {
	debug := os.Getenv("MAGPIE_EXPIRY_DEBUG") != ""
	// WebView2 的用户数据目录：不放 exe 旁（避免写只读目录失败）。
	dataPath := filepath.Join(os.Getenv("LocalAppData"), "magpie-expiry")
	_ = os.MkdirAll(dataPath, 0o755)

	w, err := newWebView(debug, dataPath)
	if err != nil {
		alert("积分到期",
			err.Error()+"\n\n"+
				"未检测到 Microsoft Edge WebView2 运行时时请先安装：\n"+
				"https://developer.microsoft.com/microsoft-edge/webview2/")
		return
	}
	defer w.Destroy()

	// 窄到 360×420 以下紧凑布局就没有意义了，拦住继续缩小。
	limitMinSize(w.Window(), 360, 420)

	if err := w.Bind("host", getData); err != nil {
		alert("积分到期", "宿主绑定失败："+err.Error())
		return
	}
	// 置顶：hostPins() 读，hostSetPins(keys) 写。闭包捕获 dataPath。
	if err := w.Bind("hostPins", func() []string { return getPins(dataPath) }); err != nil {
		alert("积分到期", "宿主绑定失败："+err.Error())
		return
	}
	if err := w.Bind("hostSetPins", func(keys []string) (bool, error) { return setPins(dataPath, keys) }); err != nil {
		alert("积分到期", "宿主绑定失败："+err.Error())
		return
	}
	// 供应商顺序：hostOrder() 读，hostSetOrder(keys) 写。
	if err := w.Bind("hostOrder", func() []string { return getOrder(dataPath) }); err != nil {
		alert("积分到期", "宿主绑定失败："+err.Error())
		return
	}
	if err := w.Bind("hostSetOrder", func(keys []string) (bool, error) { return setOrder(dataPath, keys) }); err != nil {
		alert("积分到期", "宿主绑定失败："+err.Error())
		return
	}
	// 行密度：hostPrefs() 读，hostSetPrefs(single) 写。
	if err := w.Bind("hostPrefs", func() prefs { return getPrefs(dataPath) }); err != nil {
		alert("积分到期", "宿主绑定失败："+err.Error())
		return
	}
	if err := w.Bind("hostSetPrefs", func(single bool, provider string) (bool, error) { return setPrefs(dataPath, single, provider) }); err != nil {
		alert("积分到期", "宿主绑定失败："+err.Error())
		return
	}
	// 预热：窗口画出来的同时就在拉数据，首次渲染不必等。
	go func() {
		_, _ = getData(false)
	}()

	w.SetHtml(pageHTML())
	w.Run()
}
