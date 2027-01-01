// 打包桌面版：把插件包里与服务版共享的文件拷进 src/assets/，再交给 Go 编译成单 exe。
// 用法：node build.mjs（产物 desktop/release/quota-expiry.exe，无控制台窗口）。
// 源码与编译输入在 src/（go:embed 与 .syso 拾取的硬约束，必须位于 Go 包目录），
// 只有最终可执行文件落到 release/，源码与产物彻底分离。
import { cpSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { execSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // desktop/
const pkg = dirname(here);                            // page-quota-expiry/
const src = join(here, "src");                        // Go 包目录（源码 + 编译输入）
const assets = join(src, "assets");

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
// 供应商品牌图标（内置 149 个 SVG/PNG，见 lib/server.mjs 同口径）
cpSync(join(pkg, "ui", "icons"), join(assets, "icons"), { recursive: true });
console.log("copied", files.length, "files into assets/");

// 图标资源（src/rsrc_windows_amd64.syso）已被 go build 自动拾取。
// 改图标后重新生成：go run genicon.go && go-winres simply --arch amd64 --manifest gui --icon icon.ico --product-name "Quota Expiry" --product-version 0.1.0 --file-version 0.1.0 --file-description "积分到期 — magpie 额度快照查看器" --copyright "MIT"

const release = join(here, "release");
mkdirSync(release, { recursive: true });
// go build 覆盖已存在的 exe 时会把旧文件留成 quota-expiry.exe~（每次构建多一份 6.5MB 备份）。
// 先编译到唯一临时名，再原子改名为目标：既不会留下 .exe~，也不需要删除操作。
const tmpName = `quota-expiry.build-${process.pid}.exe`;
const target = join(release, "quota-expiry.exe");
// 运行中的旧 exe 无法被覆盖，但 Windows 允许给它改名：先腾位再落新文件，
// 这样应用开着时重新构建也不会失败。
try {
  renameSync(target, `${target}.old`);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
execSync(`go build -trimpath -ldflags "-s -w -H windowsgui" -o ../release/${tmpName} .`, {
  cwd: src,
  stdio: "inherit",
  env: { ...process.env, GOTOOLCHAIN: "local" },
});
renameSync(join(release, tmpName), target);
try {
  rmSync(`${target}.old`, { force: true });
} catch {}
console.log("built:", target);
