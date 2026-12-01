// 平台识别：网址属于哪个电商平台。数据上报时按「浏览器 × 平台」分店铺（同一个浏览器里可能登着几个平台的店）。
// 这里是内置的一份；桥接从中心拿到新的规则后存在 reportPlatforms 里，优先用那份（server/PROTOCOL.md「平台规则」）
const PR_PLATFORMS = (() => {
  const DEFAULT_PLATFORMS = [
    { id: 'shein', name: 'SHEIN', hosts: ['shein.com', 'sheincorp.cn', 'sheincorp.com', 'geiwohuo.com'] }, // geiwohuo.com：卖家后台 sso.geiwohuo.com
    { id: 'temu', name: 'Temu', hosts: ['temu.com', 'kuajingmaihuo.com'] },
    { id: '1688', name: '1688', hosts: ['1688.com'] },
    { id: 'taobao', name: '淘宝/天猫', hosts: ['taobao.com', 'tmall.com'] },
    { id: 'pinduoduo', name: '拼多多', hosts: ['pinduoduo.com', 'yangkeduo.com'] },
    { id: 'aliexpress', name: '速卖通', hosts: ['aliexpress.com', 'aliexpress.us'] },
    { id: 'amazon', name: '亚马逊', hosts: ['amazon.com', 'amazon.co.uk', 'amazon.de', 'amazon.co.jp', 'amazon.ca', 'amazon.fr', 'amazon.it', 'amazon.es'] },
    { id: 'tiktok', name: 'TikTok Shop', hosts: ['tiktok.com', 'tiktokshop.com', 'tiktokglobalshop.com'] },
    { id: 'shopee', name: 'Shopee', hosts: ['shopee.cn', 'shopee.com'] },
    { id: 'lazada', name: 'Lazada', hosts: ['lazada.com'] },
    { id: 'ozon', name: 'Ozon', hosts: ['ozon.ru'] },
    { id: 'walmart', name: 'Walmart', hosts: ['walmart.com'] },
    { id: 'ebay', name: 'eBay', hosts: ['ebay.com'] },
  ];
  // 中心下发的规则格式不对就不用，退回内置的
  const usable = (rules) => (Array.isArray(rules) && rules.length && rules.every((p) => p && typeof p.id === 'string' && Array.isArray(p.hosts)) ? rules : DEFAULT_PLATFORMS);
  // 主机名等于某个 host，或者是它的子域名（seller.shein.com），就算这个平台
  function platformOf(url, rules) {
    let host = '';
    try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
    if (!host) return '';
    const hit = usable(rules).find((p) => p.hosts.some((h) => { const x = String(h).toLowerCase(); return host === x || host.endsWith('.' + x); }));
    return hit ? hit.id : '';
  }
  const nameOf = (id, rules) => ((usable(rules).find((p) => p.id === id) || {}).name || id);
  return { DEFAULT_PLATFORMS, platformOf, nameOf, list: usable };
})();
if (typeof module !== 'undefined') module.exports = PR_PLATFORMS;
