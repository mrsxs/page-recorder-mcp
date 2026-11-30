// 平台规则：网址的主机名等于某个 host、或以「.host」结尾，就算这个平台（见 PROTOCOL.md）。
// 中心第一次启动时写入下面这份默认的，之后以后台改过的为准，通过 /api/v1/config 发给各台桥接。
'use strict';

const DEFAULT_PLATFORMS = [
  { id: 'shein', name: 'SHEIN', hosts: ['shein.com', 'sheincorp.cn', 'sheincorp.com'] },
  { id: 'temu', name: 'Temu', hosts: ['temu.com', 'kuajingmaihuo.com'] },
  { id: '1688', name: '1688', hosts: ['1688.com'] },
  { id: 'taobao', name: '淘宝/天猫', hosts: ['taobao.com', 'tmall.com'] },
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
  return list.map((p, i) => {
    const at = `第 ${i + 1} 条`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${at}不是 { id, name, hosts } 这样的对象`);
    const id = typeof p.id === 'string' ? p.id.trim() : '';
    if (!ID_RE.test(id)) throw new Error(`${at}的 id 要是小写字母、数字、下划线、横线（最多 32 个字），比如 "shein"`);
    if (ids.has(id)) throw new Error(`${at}的 id「${id}」和前面的重复了`);
    ids.add(id);
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name || name.length > 64) throw new Error(`${at}（${id}）的 name 要填，最多 64 个字`);
    if (!Array.isArray(p.hosts) || !p.hosts.length) throw new Error(`${at}（${id}）的 hosts 要是不空的列表，比如 ["shein.com"]`);
    if (p.hosts.length > 100) throw new Error(`${at}（${id}）的 hosts 最多 100 个`);
    const hosts = [];
    for (const h of p.hosts) {
      const host = typeof h === 'string' ? h.trim().toLowerCase().replace(/^\.+/, '') : '';
      if (!HOST_RE.test(host) || host.length > 253) throw new Error(`${at}（${id}）的 host「${String(h).slice(0, 80)}」不是主机名，只写域名，比如 "shein.com"，不要带 https:// 和路径`);
      if (!hosts.includes(host)) hosts.push(host);
    }
    return { id, name, hosts };
  });
}

module.exports = { DEFAULT_PLATFORMS, validatePlatforms };
