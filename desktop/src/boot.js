// 桌面版引导：宿主（Go）通过 window.host 提供原始数据，报告在页面本地用
// report.mjs 的 buildExpiryReport 构建，再交给 app.js 的渲染管线。
// 与插件服务版共用同一份 report.mjs 与 app.js，口径完全一致。
window.__buildReport = async (force) => {
  const raw = await window.host(force === true);
  let pins = [];
  try { pins = (await window.hostPins()) || []; } catch {}
  let order = [];
  try { order = (await window.hostOrder()) || []; } catch {}
  const report = buildExpiryReport({
    quotaRecords: raw.quotaRecords || [],
    history: raw.history || {},
    accounts: raw.accounts || [],
    now: Date.now(),
    pins,
    order,
  });
  report.icons = raw.icons || {};
  report.source = raw.source || "file";
  report.sourceError = raw.sourceError || "";
  return report;
};
// 置顶保存：宿主写 LocalAppData\magpie-expiry\pins.json。
window.__setPins = async (keys) => {
  try {
    await window.hostSetPins(Array.isArray(keys) ? keys : []);
  } catch {}
};
// 供应商顺序：宿主写 LocalAppData\magpie-expiry\order.json。
window.__setOrder = async (keys) => {
  try {
    await window.hostSetOrder(Array.isArray(keys) ? keys : []);
  } catch {}
};
// 行密度：宿主读写 LocalAppData\magpie-expiry\prefs.json。
window.__getPrefs = async () => {
  try {
    const p = await window.hostPrefs();
    return p && typeof p.single === "boolean" ? p : null;
  } catch {
    return null;
  }
};
window.__setPrefs = async (single, provider) => {
  try {
    await window.hostSetPrefs(!!single, String(provider || ""));
  } catch {}
};
