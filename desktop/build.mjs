// 打包桌面版：把插件包里与服务版共享的文件拷进 assets/，再交给 Go 编译成单 exe。
// 用法：node build.mjs（产物 desktop/quota-expiry.exe，无控制台窗口）。
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const assets = join(here, "assets");

rmSync(assets, { recursive: true, force: true });
mkdirSync(assets, { recursive: true });
const files = [
  ["ui/index.html", "index.html"],
  ["ui/style.css", "style.css"],
  ["ui/app.js", "app.js"],
  ["lib/report.mjs", "report.mjs"],
];
for (const [src, dst] of files) {
  cpSync(join(pkg, src), join(assets, dst));
}
// 内置供应商图标：整个目录拷入，Go 侧 go:embed 后按名字取 data URL。
cpSync(join(pkg, "ui", "icons"), join(assets, "icons"), { recursive: true });
console.log("copied", files.length, "files + icons/ into assets/");

// 图标资源（rsrc_windows_amd64.syso）已被 go build 自动拾取。
// 改图标后重新生成：go run genicon.go && go-winres simply --arch amd64 --manifest gui --icon icon.ico --product-name "Quota Expiry" --product-version 0.1.0 --file-version 0.1.0 --file-description "积分到期 — magpie 额度快照查看器" --copyright "MIT"

execSync("go build -trimpath -ldflags \"-s -w -H windowsgui\" -o quota-expiry.exe .", {
  cwd: here,
  stdio: "inherit",
  env: { ...process.env, GOTOOLCHAIN: "local" },
});
console.log("built:", join(here, "quota-expiry.exe"));
