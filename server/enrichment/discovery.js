'use strict';

const LEGAL = new Set(['inc', 'incorporated', 'llc', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company', 'pvt', 'private', 'plc', 'llp', 'the']);
const DIRECTORY = /(^|\.)(?:linkedin\.com|facebook\.com|instagram\.com|tiktok\.com|bloomberg\.com|zoominfo\.com|apollo\.io|importgenius\.com|importyeti\.com|panjiva\.com|volza\.com|dnb\.com|opencorporates\.com|wikipedia\.org|yelp\.com|tradeindia\.com|indiamart\.com|alibaba\.com|justdial\.com|kompass\.com|yellowpages\.com|chamberofcommerce\.com|made-in-china\.com|trademo\.com|trademo\.com|seair\.co\.in|tendata\.com|exportgenius\.in|52wmb\.com|zauba\.com)$/i;
const COUNTRY_NAMES = { canada: 'CA', usa: 'US', 'united states': 'US', 'united states of america': 'US', india: 'IN', china: 'CN', 'united kingdom': 'GB', england: 'GB', australia: 'AU', germany: 'DE', france: 'FR', mexico: 'MX', singapore: 'SG', malaysia: 'MY', vietnam: 'VN', thailand: 'TH', indonesia: 'ID', brazil: 'BR', 'south africa': 'ZA', 'new zealand': 'NZ' };

function normalized(value) { return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, ' ').trim(); }
function tokens(value) { return normalized(value).split(/\s+/).filter((word) => word.length > 1 && !LEGAL.has(word)); }
function unique(values) { return [...new Set(values)]; }
function cleanInput(value, max = 180) { return String(value || '').replace(/["\r\n<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }

function buildQueries(source = {}) {
  const name = cleanInput(source.company_raw);
  if (!name) return [];
  const address = cleanInput(source.address_raw, 180).split(/\s+/).slice(-12).join(' ').slice(-75).trim();
  const country = cleanInput(source.source_country, 40);
  return unique([
    name,
    country && `${name} ${country} contact`,
    `"${name}" official website`,
    address && `${name} ${address}`,
    `${name} contact address`,
  ].filter(Boolean));
}

function oneEdit(a, b) {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff = [];
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) diff.push(i);
    return diff.length === 1 || diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
  }
  const shorter = a.length < b.length ? a : b;
  const longer = a.length < b.length ? b : a;
  for (let i = 0; i < longer.length; i += 1) if (longer.slice(0, i) + longer.slice(i + 1) === shorter) return true;
  return false;
}

function nameOverlap(name, haystack) {
  const needles = unique(tokens(name));
  const found = unique(tokens(haystack));
  if (!needles.length) return 0;
  return needles.filter((needle) => found.some((word) => oneEdit(needle, word))).length / needles.length;
}

function rankCandidates(source = {}, searchResults = []) {
  const items = searchResults.flatMap((item) => item && Array.isArray(item.results) ? item.results : [item]).filter(Boolean);
  const ranked = new Map();
  for (const item of items) {
    let url;
    try { url = new URL(item.url); } catch { continue; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    const combined = `${item.title || ''} ${item.snippet || ''}`;
    const ratio = nameOverlap(source.company_raw, combined);
    const compactName = tokens(source.company_raw).join('');
    const compactHost = normalized(host.split('.').slice(0, -1).join(' ')).replace(/ /g, '');
    const domainMatch = !!compactName && (compactHost.includes(compactName) || compactName.includes(compactHost) && compactHost.length >= 5);
    const reasons = [];
    let score = 0;
    if (ratio > 0) { score += ratio * 55; reasons.push(`company_name_overlap:${ratio.toFixed(2)}`); }
    if (domainMatch) { score += 20; reasons.push('domain_name_similarity'); }
    if (/official|contact|about|home/i.test(combined)) { score += 5; reasons.push('site_page_signal'); }
    const address = tokens(source.address_raw);
    const matches = unique(address.filter((token) => normalized(combined).split(' ').includes(token)));
    if (matches.length >= 2) { score += Math.min(20, matches.length * 4); reasons.push(`address_tokens:${matches.length}`); }
    if (DIRECTORY.test(host) || /(?:supplier|business|company|trade) directory|business listings|trade association|member directory|chamber of commerce/i.test(combined)) continue;
    if (/\.(?:pdf|xls|xlsx|docx?)$/i.test(url.pathname)) { score -= 10; reasons.push('document_result'); }
    url.hash = '';
    const result = { url: url.href, score: Math.max(0, Math.min(100, Math.round(score))), reasons };
    if (result.score > 0 && (ratio >= 0.5 || domainMatch) && (!ranked.has(result.url) || ranked.get(result.url).score < result.score)) ranked.set(result.url, result);
  }
  // Keep the strongest landing page per host. Several search hits from one site
  // must not consume all of the pipeline's bounded company-domain candidates.
  const seenHosts = new Set();
  return [...ranked.values()].sort((a, b) => b.score - a.score || a.url.localeCompare(b.url)).filter(candidate => {
    const host = new URL(candidate.url).hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    if (seenHosts.has(host)) return false;
    seenHosts.add(host);
    return true;
  });
}

function countryIn(text) {
  const haystack = ` ${normalized(text)} `;
  for (const [name, code] of Object.entries(COUNTRY_NAMES).sort((a, b) => b[0].length - a[0].length)) {
    if (haystack.includes(` ${name} `)) return code;
  }
  return undefined;
}

function matchCompany(source = {}, extractedPages = []) {
  if (!extractedPages.length) return { status: 'unresolved', score: 0, reasons: ['no_readable_pages'] };
  const allText = extractedPages.map((page) => `${page.title || ''}\n${page.text || ''}`).join('\n');
  const nameRatio = nameOverlap(source.company_raw, allText);
  const reasons = [`company_name_overlap:${nameRatio.toFixed(2)}`];
  const addressTokens = unique(tokens(source.address_raw).filter((token) => token.length >= 3 && !['street', 'road', 'avenue', 'suite', 'floor', 'building', 'industrial', 'state', 'district', 'usa'].includes(token)));
  const pageTokens = new Set(normalized(allText).split(' '));
  const matched = addressTokens.filter((token) => pageTokens.has(token));
  const numberMatched = matched.some((token) => /^\d/.test(token));
  const meaningfulMatched = matched.filter((token) => !/^\d/.test(token) && !Object.hasOwn(COUNTRY_NAMES, token));
  const addressStrong = matched.length >= 3 && meaningfulMatched.length >= 1 && (numberMatched || meaningfulMatched.length >= 3);
  reasons.push(`address_tokens:${matched.length}`);
  let score = Math.round(nameRatio * 60 + Math.min(30, matched.length * 6));
  const titles = extractedPages.map((page) => page.title || '').join(' ');
  if (nameOverlap(source.company_raw, titles) >= 0.75) { score += 10; reasons.push('company_in_page_title'); }
  let status = nameRatio >= 0.66 ? 'candidate' : 'unresolved';
  if (nameRatio >= 0.75 && addressStrong && score >= 85) { status = 'confirmed'; reasons.push('name_and_address_cross_checked'); }
  // Source-country labels can describe a trade source, so country is resolved from page/address evidence.
  const sourceCountry = countryIn(source.address_raw || '');
  const observedCountry = countryIn(allText);
  if (sourceCountry && observedCountry && sourceCountry !== observedCountry) {
    status = status === 'unresolved' ? status : 'candidate';
    reasons.push('country_evidence_conflict');
  }
  const result = { status, score: Math.max(0, Math.min(100, score)), reasons };
  if (nameRatio >= 0.75) result.matched_source_name = cleanInput(source.company_raw);
  if (sourceCountry && observedCountry === sourceCountry) result.resolved_country = sourceCountry;
  return result;
}

function chooseLinks(baseUrl, extractedPages = [], limit = 5) {
  let base;
  try { base = new URL(baseUrl); } catch { return []; }
  const baseHost = base.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  const ranked = new Map();
  for (const page of extractedPages) for (const link of page.links || []) {
    let url;
    try { url = new URL(link, page.url || baseUrl); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || DIRECTORY.test(url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, ''))) continue;
    let path;
    try { path = decodeURIComponent(url.pathname).toLowerCase(); } catch { continue; }
    if (/\.(?:png|jpe?g|gif|svg|webp|css|js|zip|pdf)$/i.test(path)) continue;
    let relevance = /procurement|purchasing|sourcing|buyers?|supply[-_]?chain/.test(path) ? 55 : /contact|kontakt|联系我们/.test(path) ? 50 : /team|leadership|management|people|staff|团队/.test(path) ? 45 : /locations?|offices?|branch(?:es)?/.test(path) ? 42 : /about|company|corporate|关于/.test(path) ? 40 : /group|brands?|subsidiar|affiliat/.test(path) ? 30 : 0;
    if (!relevance) continue;
    const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    if (host === baseHost) relevance += 50;
    else if (host.endsWith(`.${baseHost}`)) relevance += 35;
    else relevance -= 10;
    url.hash = '';
    if (url.href === base.href) continue;
    if (!ranked.has(url.href) || ranked.get(url.href) < relevance) ranked.set(url.href, relevance);
  }
  return [...ranked.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, Math.max(0, Number(limit) || 0)).map(([url]) => url);
}

module.exports = { buildQueries, rankCandidates, matchCompany, chooseLinks };
