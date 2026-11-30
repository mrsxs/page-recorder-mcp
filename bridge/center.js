// 脚本同步（经中心）：中心发来的脚本列表、录制包整理成弹窗、脚本库要的样子（server/PROTOCOL.md「脚本同步」）。
// 中心是同事共用的，内容按别人给的对待：列表按格式过滤，录制包只拿脚本该有的字段，收进脚本库时扩展再按导入的录制包查一遍
'use strict';

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/; // 脚本库的 id 只收这些（和共享、局域网一样）
const centerText = (x, n) => (typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '');
// 中心发来的列表按格式过滤：脚本 id 存不进脚本库的、不是这个样子的不给弹窗
function centerList(list, mine) {
  const out = [];
  const seen = new Set();
  for (const x of Array.isArray(list) ? list : []) {
    if (out.length >= 5000) break;
    if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !ID_RE.test(x.id) || !Number.isSafeInteger(x.personId)) continue;
    const k = `${x.personId}:${x.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      personId: x.personId, person: centerText(x.person, 60), id: x.id, name: centerText(x.name, 200) || x.id,
      version: centerText(x.version, 128), savedAt: Number.isFinite(x.savedAt) ? x.savedAt : 0,
      platform: centerText(x.platform, 64), store: centerText(x.store, 100), size: Number.isFinite(x.size) ? x.size : 0,
      tooLarge: x.tooLarge === true, shared: x.shared === true,
      ...(mine ? { machine: centerText(x.machine, 100), browser: { label: centerText(x.browser && x.browser.label, 60), instanceId: centerText(x.browser && x.browser.instanceId, 128) } } : {}),
    });
  }
  return out;
}
// 中心存的录制包（PROTOCOL.md「记录」里 script 的 data）换成脚本库的一条；格式不对的不收
function centerItem(script, id) {
  const pkg = script && script.data;
  const it = pkg && pkg.format === 'page-recorder-package' && pkg.item;
  if (!it || typeof it !== 'object' || !it.state || typeof it.state !== 'object' || !Array.isArray(it.events)) throw new Error('中心存的不是录制包，收不了');
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
  return {
    id, name: centerText(it.name, 200) || centerText(pkg.name, 200) || centerText(script.name, 200),
    description: typeof it.description === 'string' ? it.description.slice(0, 4000) : '',
    savedAt: Number.isFinite(script.savedAt) ? script.savedAt : Date.now(),
    state: it.state, events: it.events, apiOverrides: obj(it.apiOverrides), aiDocs: obj(it.aiDocs),
  };
}

module.exports = { centerText, centerList, centerItem };
