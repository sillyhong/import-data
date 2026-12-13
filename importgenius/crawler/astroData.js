const cheerio = require('cheerio');
const { normalizeEntryId } = require('../shipmentIdentity');

function changed(message) {
  return Object.assign(new Error(message), { code: 'IMPORTGENIUS_PAGE_DATA_INVALID' });
}

function parseDate(value) {
  const match = String(value || '').trim().match(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/);
  if (!match) throw changed('ImportGenius 日期格式异常，已停止采集。');
  const result = `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  if (Number.isNaN(Date.parse(result)) || new Date(`${result}T00:00:00Z`).toISOString().slice(0, 10) !== result) {
    throw changed('ImportGenius 日期无效，已停止采集。');
  }
  return result;
}

function parseAstroImporters(html, country = 'usa') {
  const market = String(country || 'usa').toLowerCase();
  if (!/^[a-z]+$/.test(market)) throw changed('ImportGenius 国家代码无效，已停止采集。');
  const importerPrefix = market === 'usa' ? '/importers/' : `/${market}/importers/`;
  const supplierPrefix = market === 'usa' ? '/suppliers/' : `/${market}/suppliers/`;
  const $ = cheerio.load(html);
  const section = $('#latest-importers');
  if (section.length !== 1) throw changed('未找到新版 ImportGenius 最新进口商列表。');
  const cards = section.find('article.card').toArray();
  if (!cards.length) throw changed('新版 ImportGenius 列表为空或结构发生变化。');
  return cards.map(element => {
    const card = $(element);
    const link = card.find('h3.company-name a').first();
    const url = link.attr('href') || '';
    const companySlug = url.startsWith(importerPrefix) ? url.slice(importerPrefix.length) : '';
    const company = link.text().trim();
    const count = card.find('.company-stats-total-shipments .company-stats-value').first().text().trim().replace(/,/g, '');
    if (!companySlug || /[/?#]/.test(companySlug) || !company || !/^\d+$/.test(count)) {
      throw changed('新版 ImportGenius 公司列表字段不完整，已停止采集。');
    }
    const suppliers = card.find('a').toArray().map(e => {
      const href = $(e).attr('href') || '';
      const slug = href.startsWith(supplierPrefix) ? href.slice(supplierPrefix.length) : '';
      if (!slug || /[/?#]/.test(slug)) return null;
      return { name: $(e).text().trim(), landingPageUrl: href.slice(1) };
    }).filter(item => item?.name);
    return {
      company, url: url.slice(1),
      contactInfo: card.find('.company-location').first().text().trim() || null,
      totalShipments: Number(count),
      mostRecentDate: parseDate(card.find('.company-latest-shipment .shipment-value').first().text()),
      shippers: { items: suppliers },
    };
  });
}

// Astro serializes props as tagged tuples. Only the JSON-compatible types used
// by this component are accepted; no remote JavaScript is executed.
function decodeAstro(value) {
  if (!Array.isArray(value) || value.length < 1) throw changed('Astro 数据格式异常。');
  if (value[0] === 0) {
    const data = value[1];
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      return Object.fromEntries(Object.entries(data).map(([key, item]) => [key, decodeAstro(item)]));
    }
    return data;
  }
  if (value[0] === 1 && Array.isArray(value[1])) return value[1].map(decodeAstro);
  throw changed('Astro 数据包含不支持的类型。');
}

function parseAstroShipments(html, expectedUrl, country = 'usa') {
  const market = String(country || 'usa').toLowerCase();
  if (!/^[a-z]+$/.test(market)) throw changed('ImportGenius 国家代码无效，已停止采集。');
  const supplierPrefix = market === 'usa' ? '/suppliers/' : `/${market}/suppliers/`;
  const $ = cheerio.load(html);
  const islands = $('astro-island').toArray().filter(element => {
    try { return JSON.parse($(element).attr('opts') || '{}').name === 'CompanyProfileCard'; } catch (_) { return false; }
  });
  if (islands.length !== 1) throw changed('未找到新版 ImportGenius 公司详情。');
  let props;
  try {
    const serialized = JSON.parse($(islands[0]).attr('props') || '{}');
    props = Object.fromEntries(['profileId', 'shipments', 'totalShipments'].map(key => [key, decodeAstro(serialized[key])]));
  } catch (error) { throw changed(`新版 ImportGenius 详情数据格式异常：${error.message}`); }
  const slug = new URL(expectedUrl, 'https://www.importgenius.cn').pathname.split('/').filter(Boolean).pop();
  if (props.profileId !== slug || !Array.isArray(props.shipments) || !Number.isFinite(props.totalShipments)) {
    throw changed('新版 ImportGenius 公司详情与请求不匹配。');
  }
  const table = $('#shipments table');
  const rows = table.find('tbody tr').toArray();
  if (table.length !== 1 || rows.length !== props.shipments.length || (!rows.length && props.totalShipments > 0)) {
    throw changed('新版 ImportGenius 提单未公开显示或表格结构变化，未写入 checkpoint。');
  }
  return props.shipments.map((shipment, index) => {
    const cells = $(rows[index]).find('td');
    const visibleBill = cells.eq(1).text().trim();
    const payloadBill = String(shipment?.billOfLading || '').trim();
    if (cells.length < 8 || !shipment || (visibleBill && payloadBill && visibleBill !== payloadBill)) {
      throw changed('新版 ImportGenius 提单数据与公开表格不一致。');
    }
    const entryId = normalizeEntryId(shipment.entryId);
    if (!visibleBill && entryId === null) throw changed('公开表格未显示提单号，且公开记录没有可用编号；未写入 checkpoint。');
    const description = cells.eq(2).text().trim();
    const arrivalDate = parseDate(cells.eq(4).text());
    const payloadDate = String(shipment.arrivalDate || '').slice(0, 10);
    const normalizeText = value => String(value || '').replace(/\s+/g, ' ').trim();
    if ((payloadDate && payloadDate !== arrivalDate) ||
        (shipment.product && description && normalizeText(shipment.product) !== normalizeText(description))) {
      throw changed('新版 ImportGenius 提单数据与公开表格不一致。');
    }
    const quantity = cells.eq(7).text().trim().match(/^([\d,.]+)\s*(.*)$/);
    const weight = cells.eq(6).text().trim().match(/^([\d,.]+)/);
    const shipperLink = cells.eq(3).find('a').toArray().map(element => $(element).attr('href') || '')
      .find(href => {
        const slug = href.startsWith(supplierPrefix) ? href.slice(supplierPrefix.length) : '';
        return slug && !/[/?#]/.test(slug);
      });
    const shipper = cells.eq(3).text().trim();
    return {
      sourceCoverage: 'public-preview',
      ...(entryId !== null ? { EntryId: entryId } : {}),
      ...(visibleBill ? { BillOfLading: visibleBill } : {}),
      ArrivalDate: arrivalDate,
      ProductDescription: description ? [description] : [],
      Shipper: shipper ? { name: shipper, ...(shipperLink ? { link: shipperLink.slice(1) } : {}) } : undefined,
      CountryOfOrigin: cells.eq(5).text().trim() || undefined,
      GrossWeightKgs: weight ? Number(weight[1].replace(/,/g, '')) : undefined,
      Quantity: quantity ? Number(quantity[1].replace(/,/g, '')) : undefined,
      QuantityUnit: quantity ? quantity[2] : undefined,
    };
  });
}

module.exports = { parseAstroImporters, parseAstroShipments };
