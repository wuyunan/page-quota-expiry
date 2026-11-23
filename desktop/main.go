// 积分到期 — 独立窗口版。
// 双击直接开一个 WebView2 窗口，页面内嵌（ui/ + report.mjs），宿主只提供数据：
//   优先问网关 GET /v1/magpie/quotas?kept=1（MAGPIE_ADDR 可覆盖，8s 超时）；
//   网关不应答时兜底读配置目录的 quotas.json + quota-history.json。
// 无端口、无后台服务，窗口关闭进程即退出。见 DESIGN.md。
package main

import (
	"embed"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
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
	iconFS embed.FS
)

// userIconName 与 magpie 的 provider.IconFile 同一规则：内容哈希 + 扩展名。
var userIconName = regexp.MustCompile(`^[0-9a-f]{16}\.(png|jpg|jpeg|gif|webp|ico|svg)$`)

var iconType = map[string]string{
	"svg": "image/svg+xml", "png": "image/png", "ico": "image/x-icon",
	"jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp", "gif": "image/gif",
}

// dataURLOf 把字节编码成 data URL；未知类型退回 octet-stream。
func dataURLOf(name string, b []byte) string {
	ct := "application/octet-stream"
	if t, ok := iconType[strings.ToLower(filepath.Ext(name))[1:]]; ok {
		ct = t
	}
	return "data:" + ct + ";base64," + base64.StdEncoding.EncodeToString(b)
}

// resolveIcon 解析一个 icon 名为 {src, mono}：file: 前缀读 magpie 配置目录的
// icons/ 文件夹；内置名查 exe 里嵌入的 assets/icons（svg 且非 -color 结尾是单色）。
func resolveIcon(name string) map[string]any {
	n := strings.TrimSpace(name)
	if n == "" || n == "generic" {
		return nil
	}
	if own, ok := strings.CutPrefix(n, "file:"); ok {
		if !userIconName.MatchString(own) {
			return nil
		}
		b, err := os.ReadFile(filepath.Join(configDir(), "icons", own))
		if err != nil || len(b) > 256<<10 {
			return nil
		}
		return map[string]any{"src": dataURLOf(own, b), "mono": false}
	}
	if strings.ContainsAny(n, ":/\\") {
		return nil
	}
	for _, ext := range []string{".svg", ".png"} {
		b, err := fs.ReadFile(iconFS, "assets/icons/"+n+ext)
		if err != nil || len(b) > 256<<10 {
			continue
		}
		return map[string]any{
			"src":  dataURLOf(n+ext, b),
			"mono": ext == ".svg" && !strings.HasSuffix(n, "-color"),
		}
	}
	return nil
}

// resolveIcons 批量解析 quotaRecords 里出现的所有 icon 名。
func resolveIcons(quotaRecords json.RawMessage) map[string]any {
	var recs []struct {
		Icon string `json:"icon"`
	}
	if json.Unmarshal(quotaRecords, &recs) != nil {
		return map[string]any{}
	}
	seen := map[string]bool{}
	out := map[string]any{}
	for _, r := range recs {
		if r.Icon == "" || seen[r.Icon] {
			continue
		}
		seen[r.Icon] = true
		if ic := resolveIcon(r.Icon); ic != nil {
			out[r.Icon] = ic
		}
	}
	return out
}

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
	for _, rec := range records {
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
		out = append(out, map[string]any{
			"provider": q["provider"],
			"name":     q["name"],
			"plan":     q["plan"],
			"icon":     q["icon"],
			"user":     q["user"],
			"windows":  windows,
		})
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

// 网关的 Quota 结构不带 icon（那是 GUI 侧的字段），但快照 quotas.json 里有。
// 按 provider|user 对上就把 icon 补进记录，与服务版 withSnapshotIcons 同一规则。
func withSnapshotIcons(quotas json.RawMessage) json.RawMessage {
	var recs []map[string]any
	if json.Unmarshal(quotas, &recs) != nil || len(recs) == 0 {
		return quotas
	}
	var snap map[string]struct {
		Quota struct {
			Provider string `json:"provider"`
			Icon     string `json:"icon"`
			User     string `json:"user"`
		} `json:"quota"`
	}
	if json.Unmarshal(readJSONFile(filepath.Join(configDir(), "quotas.json")), &snap) != nil {
		return quotas
	}
	icons := map[string]string{}
	for _, rec := range snap {
		if rec.Quota.Provider != "" && rec.Quota.Icon != "" {
			icons[rec.Quota.Provider+"|"+rec.Quota.User] = rec.Quota.Icon
		}
	}
	changed := false
	for _, r := range recs {
		if r["icon"] != nil {
			continue
		}
		p, _ := r["provider"].(string)
		u, _ := r["user"].(string)
		if hit, ok := icons[p+"|"+u]; ok {
			r["icon"] = hit
			changed = true
		}
	}
	if !changed {
		return quotas
	}
	out, err := json.Marshal(recs)
	if err != nil {
		return quotas
	}
	return out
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
	quotas = withSnapshotIcons(quotas)
	history := readJSONFile(filepath.Join(configDir(), "quota-history.json"))
	if history == nil {
		history = json.RawMessage("{}")
	}
	payload, err := json.Marshal(map[string]any{
		"quotaRecords": quotas,
		"history":      history,
		"icons":        resolveIcons(quotas),
		"source":       source,
		"sourceError":  sourceError,
	})
	if err != nil {
		return map[string]any{"quotaRecords": []any{}, "history": map[string]any{}, "source": "file", "sourceError": err.Error()}, nil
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
	// 预热：窗口画出来的同时就在拉数据，首次渲染不必等。
	go func() {
		_, _ = getData(false)
	}()

	w.SetHtml(pageHTML())
	w.Run()
}
