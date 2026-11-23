// 桌面版引导：宿主（Go）通过 window.host 提供原始数据，报告在页面本地用
// report.mjs 的 buildExpiryReport 构建，再交给 app.js 的渲染管线。
// 与插件服务版共用同一份 report.mjs 与 app.js，口径完全一致。
window.__buildReport = async (force) => {
  const raw = await window.host(force === true);
  let pins = [];
  try { pins = (await window.hostPins()) || []; } catch {}
  const report = buildExpiryReport({
    quotaRecords: raw.quotaRecords || [],
    history: raw.history || {},
    now: Date.now(),
    pins,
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
