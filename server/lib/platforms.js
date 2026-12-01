// 平台规则：网址的主机名等于某个 host、或以「.host」结尾，就算这个平台（见 PROTOCOL.md）。
// 中心第一次启动时写入下面这份默认的，之后以后台改过的为准，通过 /api/v1/config 发给各台桥接。
'use strict';

const DEFAULT_PLATFORMS = [
  { id: 'shein', name: 'SHEIN', hosts: ['shein.com', 'sheincorp.cn', 'sheincorp.com', 'geiwohuo.com'] }, // geiwohuo.com：卖家后台 sso.geiwohuo.com
  { id: 'temu', name: 'Temu', hosts: ['temu.com', 'kuajingmaihuo.com'] },
  { id: '1688', name: '1688', hosts: ['1688.com'] },
  { id: 'taobao', name: '淘宝/天猫', hosts: ['taobao.com', 'tmall.com'] },
  { id: 'pinduoduo', name: '拼多多', hosts: ['pinduoduo.com', 'yangkeduo.com'] },
  { id: 'aliexpress', name: '速卖通', hosts: ['aliexpress.com', 'aliexpress.us'] },
  { id: 'amazon', name: '亚马逊', hosts: ['amazon.com', 'amazon.co.uk', 'amazon.de', 'amazon.co.jp', 'amazon.ca', 'amazon.fr', 'amazon.it', 'amazon.es'] },
  { id: 'tiktok', name: 'TikTok', hosts: ['tiktok.com', 'tiktokshop.com', 'tiktokglobalshop.com'] },
  { id: 'shopee', name: 'Shopee', hosts: ['shopee.cn', 'shopee.com'] },
  { id: 'lazada', name: 'Lazada', hosts: ['lazada.com'] },
  { id: 'ozon', name: 'Ozon', hosts: ['ozon.ru'] },
  { id: 'walmart', name: '沃尔玛', hosts: ['walmart.com'] },
  { id: 'ebay', name: 'eBay', hosts: ['ebay.com'] },
];

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HOST_RE = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*$/;

// 后台填进来的规则：查格式、去空格、host 统一小写并去掉开头的点（有人会写成 .shein.com）。
// 不对就抛错，错误文字直接给管理员看，所以要说清是第几条哪里不对
function validatePlatforms(list) {
  if (!Array.isArray(list)) throw new Error('平台规则要是一个 JSON 列表：[{ "id": …, "name": …, "hosts": […] }, …]');
  if (list.length > 200) throw new Error('平台规则最多 200 条');
  const ids = new Set();
  const names = new Set();
  return list.map((p, i) => {
    const at = `第 ${i + 1} 条`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${at}不是 { id, name, hosts } 这样的对象`);
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!ID_RE.test(id)) throw new Error(`${at}的 id 要是小写字母、数字、下划线、横线（最多 32 个字），比如 "shein"`);
    if (ids.has(id)) throw new Error(`${at}的 id「${id}」和前面的重复了`);
    ids.add(id);
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name || name.length > 64) throw new Error(`${at}（${id}）的 name 要填，最多 64 个字`);
    if (names.has(name.toLowerCase())) throw new Error(`${at}的名字「${name}」和前面的重复了`);
    names.add(name.toLowerCase());
    if (!Array.isArray(p.hosts) || !p.hosts.length) throw new Error(`${at}（${id}）的 hosts 要是不空的列表，比如 ["shein.com"]`);
    if (p.hosts.length > 100) throw new Error(`${at}（${id}）的 hosts 最多 100 个`);
    const hosts = [];
    for (const h of p.hosts) {
      const host = typeof h === 'string' ? h.trim().toLowerCase().replace(/^\.+/, '') : '';
      if (!HOST_RE.test(host) || host.length > 253) throw new Error(`${at}（${id}）的 host「${String(h).slice(0, 80)}」不是主机名，只写域名，比如 "shein.com"，不要带 https:// 和路径`);
      if (!hosts.includes(host)) hosts.push(host);
    }
    return { id, name, hosts };
  }).map((p, i, all) => {
    // 不同平台的域名不能互相覆盖（一样，或者一个是另一个的子域名）：排在前面的会把后面的认走
    for (const h of p.hosts) {
      for (const q of all.slice(0, i)) {
        const x = q.hosts.find((g) => h === g || h.endsWith('.' + g) || g.endsWith('.' + h));
        if (x) throw new Error(`第 ${i + 1} 条（${p.id}）的 ${h} 和「${q.name}」的 ${x} 重叠了：一个网址只能认成一个平台`);
      }
    }
    return p;
  });
}

// hosts 里认得出这个主机名的那个（一样，或者它是子域名）
const coveredBy = (host, hosts) => hosts.find((h) => host === h || host.endsWith('.' + h));

// 网址属于哪个平台的 id，认不出是 ''。和扩展 lib/platforms.js 的 platformOf 一样认：排在前面的规则先认
function platformOf(url, rules) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
  if (!host) return '';
  const hit = rules.find((p) => coveredBy(host, p.hosts));
  return hit ? hit.id : '';
}

// ---- 按域名加、改、删平台（MCP 工具用；后台页面 public/app.js 里有同样的一份）。出错抛 Error，文字直接给人看 ----

// 一段文字拆成一个个域名：先按空白、中文的逗号顿号分号拆；像网址的（带 / 或 :）不再按英文逗号分号拆，网址参数里常有逗号
function splitHosts(text) {
  const out = [];
  // 逗号分号后面紧跟着 xxx:// 的，是两个网址连在一起，先拆开
  for (const piece of String(text).split(/[\s，、；]+|[,;]+(?=[a-z][a-z0-9+.-]*:\/\/)/i)) {
    if (!piece) continue;
    if (/[/:]/.test(piece)) out.push(piece.replace(/[,;]+$/, ''));
    else out.push(...piece.split(/[,;]+/));
  }
  return out;
}
// 填进来的域名：列表，或者一段文字（逗号、顿号、空格、换行隔开）；粘的网址只取主机名；去掉开头的点和 www.（子域名本来就算）
function parseHosts(input) {
  if (input != null && typeof input !== 'string' && !Array.isArray(input)) throw new Error('域名要写成文字');
  const parts = Array.isArray(input) ? input.map(String) : splitHosts(input == null ? '' : input);
  const out = [];
  for (const raw of parts) {
    if (!raw.trim()) continue;
    let host = raw.trim().toLowerCase();
    if (/[/:?#]/.test(host)) {
      try { host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(host) ? host : `http://${host}`).hostname; } catch (e) { host = ''; }
    }
    host = host.replace(/^\.+/, '').replace(/^www\./, '');
    if (!HOST_RE.test(host) || !host.includes('.') || host.length > 253) throw new Error(`「${raw.slice(0, 80)}」不是域名，填 mabangerp.com 这样的，或者直接给网址`);
    if (!out.includes(host)) out.push(host);
  }
  if (!out.length) throw new Error('域名要填');
  return out;
}
// 这些域名和别的平台冲不冲突：已经被它认走（一样，或者是它的子域名），或者反过来会把它的子域名抢走（排在前面的规则先认）
function checkHosts(hosts, list, exceptId) {
  for (const host of hosts) {
    for (const p of list) {
      if (p.id === exceptId) continue;
      const x = coveredBy(host, p.hosts);
      if (x) throw new Error(x === host ? `${host} 已经在「${p.name}」里了` : `${host} 已经会被「${p.name}」的 ${x} 认走了`);
      const sub = p.hosts.find((h) => h.endsWith('.' + host));
      if (sub) throw new Error(`${host} 会把「${p.name}」的 ${sub} 也认走：先从「${p.name}」里去掉它，或者换个更具体的域名`);
    }
  }
}
// 新平台的 id：名字是英文就用名字，不然用第一个域名的主体（mabangerp.com → mabangerp），重了加 -2、-3
function newPlatformId(name, host, list) {
  const labels = host.split('.');
  let main = labels.length > 1 ? labels[labels.length - 2] : labels[0];
  if (labels.length > 2 && ['com', 'net', 'org', 'co', 'gov', 'edu', 'ac'].includes(main)) main = labels[labels.length - 3];
  const fromName = name.toLowerCase().trim().replace(/\s+/g, '-');
  let base = (/^[a-z0-9][a-z0-9_-]*$/.test(fromName) ? fromName : main.replace(/[^a-z0-9_-]/g, '')).slice(0, 28) || 'p';
  if (!/^[a-z0-9]/.test(base)) base = `p${base}`.slice(0, 28);
  let id = base;
  for (let i = 2; list.some((p) => p.id === id); i++) id = `${base}-${i}`;
  return id;
}
// 按 id 或名字找平台
function findPlatform(list, ref) {
  if (typeof ref !== 'string') throw new Error('平台要写成文字（id 或名字）');
  const s = ref.trim();
  const p = list.find((x) => x.id === s) || list.find((x) => x.name.toLowerCase() === s.toLowerCase());
  if (!p) throw new Error(`没有平台「${s}」（填平台的 id 或名字）`);
  return p;
}
// 加平台；同名的已经有了，就把域名加到它下面。返回 { platforms, message }
function addPlatform(list, name, hostsInput) {
  if (name != null && typeof name !== 'string') throw new Error('平台名称要写成文字');
  const nm = String(name == null ? '' : name).trim();
  if (!nm || nm.length > 64) throw new Error('平台名称要填，最多 64 个字');
  const hosts = parseHosts(hostsInput);
  const same = list.find((p) => p.name.toLowerCase() === nm.toLowerCase());
  if (same) {
    const more = hosts.filter((h) => !coveredBy(h, same.hosts));
    if (!more.length) throw new Error(`「${same.name}」已经有这些域名了`);
    checkHosts(more, list, same.id);
    return { platforms: list.map((p) => (p === same ? { ...p, hosts: [...p.hosts, ...more] } : p)), message: `「${same.name}」已经有了，把 ${more.join('、')} 加到它下面` };
  }
  checkHosts(hosts, list);
  return { platforms: [...list, { id: newPlatformId(nm, hosts[0], list), name: nm, hosts }], message: `已添加平台「${nm}」` };
}
// 改平台：改名、加域名、去掉域名（域名去光了就是删平台，要用 deletePlatform）
function updatePlatform(list, ref, { name, addHosts, removeHosts } = {}) {
  const p = findPlatform(list, ref);
  const next = { ...p, hosts: [...p.hosts] };
  const done = [];
  if (name != null && typeof name !== 'string') throw new Error('平台名称要写成文字');
  if (name != null && String(name).trim() && String(name).trim() !== p.name) {
    const nm = String(name).trim();
    if (nm.length > 64) throw new Error('平台名称最多 64 个字');
    if (list.some((x) => x !== p && x.name.toLowerCase() === nm.toLowerCase())) throw new Error(`已经有叫「${nm}」的平台了`);
    next.name = nm;
    done.push(`改名为「${nm}」`);
  }
  if (removeHosts != null && removeHosts !== '' && !(Array.isArray(removeHosts) && !removeHosts.length)) {
    // 去掉的按原样比（不去 www.、不要求带点）：整份规则里存过的 www.a.com、内网主机名也删得掉
    if (typeof removeHosts !== 'string' && !Array.isArray(removeHosts)) throw new Error('要去掉的域名要写成文字');
    const gone = [...new Set((Array.isArray(removeHosts) ? removeHosts.map(String) : splitHosts(removeHosts)).map((h) => h.trim().toLowerCase()).filter(Boolean))];
    if (!gone.length) throw new Error('要去掉的域名是空的');
    const missing = gone.filter((h) => !next.hosts.includes(h));
    if (missing.length) throw new Error(`「${p.name}」里没有 ${missing.join('、')}`);
    next.hosts = next.hosts.filter((h) => !gone.includes(h));
    done.push(`去掉了 ${gone.join('、')}`);
  }
  if (addHosts != null && addHosts !== '' && !(Array.isArray(addHosts) && !addHosts.length)) {
    const want = parseHosts(addHosts);
    const more = want.filter((h) => !coveredBy(h, next.hosts));
    checkHosts(more, list, p.id);
    next.hosts.push(...more);
    if (more.length) done.push(`加上了 ${more.join('、')}`);
    else if (!done.length) throw new Error(`${want.join('、')} 已经算在「${p.name}」里了`);
  }
  if (!next.hosts.length) throw new Error(`「${p.name}」的域名不能去光；不要这个平台就删掉它`);
  if (!done.length) throw new Error('没有要改的：给 name、add_hosts 或 remove_hosts');
  return { platforms: list.map((x) => (x === p ? next : x)), message: `「${p.name}」${done.join('，')}` };
}
function deletePlatform(list, ref) {
  const p = findPlatform(list, ref);
  return { platforms: list.filter((x) => x !== p), message: `已删除平台「${p.name}」（已经认成它的记录不变）` };
}

module.exports = { DEFAULT_PLATFORMS, validatePlatforms, platformOf, parseHosts, addPlatform, updatePlatform, deletePlatform };
