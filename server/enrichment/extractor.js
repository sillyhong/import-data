'use strict';

const cheerio = require('cheerio');
const PUBLIC = 'observed_public';
const ROLE = /\b(?:sales|sourcing|purchas(?:ing|e)|procurement|buyer|supply chain|category|product manager|director|manager|president|owner|founder|co-founder|ceo|cfo|coo|chief|contact person|general manager|account executive|business development|operations)\b/i;
const GENERIC = /^(?:contact(?: us| person)?|about(?: us)?|our team|sales|customer service|support|management|head office|office|enquiries|general enquiries|team|email|phone|telephone|fax)$/i;
const GENERIC_EMAIL = /^(?:info|sales|contact|support|office|hello|admin|service|enquiries|marketing|orders|purchasing|procurement|purchase|sourcing|accounts|reception)@/i;
const FAX = /\b(?:fax|facsimile)\b|传真|傳真/i;

function compact(value) { return String(value || '').replace(/[\t\r ]+/g, ' ').trim(); }

function safeUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch { return null; }
}

function emailValue(value) {
  let text = String(value || '').replace(/^mailto:/i, '').split('?')[0];
  try { text = decodeURIComponent(text); } catch { return null; }
  text = text.trim().toLowerCase();
  return /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(text) ? text : null;
}

function phoneValue(value) {
  let text = String(value || '').replace(/^tel:/i, '').split('?')[0];
  try { text = decodeURIComponent(text); } catch { return null; }
  text = text.trim();
  const digits = text.replace(/\D/g, '');
  if (looksLikeDate(text) || /^(\d)\1+$/.test(digits)) return null;
  return digits.length >= 7 && digits.length <= 20 ? text : null;
}

function looksLikeDate(value) {
  return /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(value) || /^\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}$/.test(value) || /^(?:19|20)\d{6}$/.test(value);
}

function socialPlatform(input) {
  try {
    const url = new URL(input);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const domain = (name) => host === name || host.endsWith(`.${name}`);
    if (/\/(?:sharer(?:\.php)?|share|intent|login|search)(?:\/|\?|$)/i.test(url.pathname)) return null;
    if (domain('facebook.com') || domain('fb.com')) return url.pathname === '/' ? null : 'facebook';
    if (domain('instagram.com')) return url.pathname === '/' ? null : 'instagram';
    if (domain('tiktok.com')) return /^\/@/.test(url.pathname) ? 'tiktok' : null;
    if (domain('linkedin.com')) return /^\/(?:company|in|showcase)\//.test(url.pathname) ? 'linkedin' : null;
    if (domain('wa.me') || domain('whatsapp.com')) return 'whatsapp';
    if (domain('youtube.com') || domain('youtu.be')) return 'youtube';
    if (domain('twitter.com') || domain('x.com')) return url.pathname === '/' ? null : 'x';
  } catch { /* Invalid URL. */ }
  return null;
}

function visibleText($, element) {
  const clone = $(element).clone();
  clone.find('script,style,noscript,template,svg').remove();
  clone.find('[hidden],[aria-hidden="true"]').remove();
  clone.find('[style]').each((_, node) => {
    if (/(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test($(node).attr('style') || '')) $(node).remove();
  });
  clone.find('br').replaceWith('\n');
  clone.find('a').each((_, node) => { $(node).before('\n'); $(node).after('\n'); });
  clone.find('p,div,section,article,li,h1,h2,h3,h4,h5,h6').each((_, node) => $(node).append('\n'));
  return clone.text().split('\n').map(compact).filter(Boolean).join('\n');
}

function isHidden($, node) {
  return $(node).add($(node).parents()).toArray().some((element) => $(element).is('[hidden],[aria-hidden="true"]') || /(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test($(element).attr('style') || ''));
}

function textEmails(text) {
  return [...new Set((String(text).match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []).map(emailValue).filter(Boolean))];
}

function labelledPhones(text) {
  const found = [];
  const lines = String(text).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const labels = /\b(?:telephone|tel|phone|mobile|cell(?:phone)?|whatsapp|call(?:\s+us)?|contact\s+(?:number|no\.?))\b|联系电话|聯繫電話|电话|電話|手机|手機|座机|座機/gi;
    for (const label of line.matchAll(labels)) {
      const prefix = line.slice(0, label.index);
      // Shared phone/fax labels remain ambiguous; never turn fax-only channels into phones.
      if (/(?:fax|facsimile|传真|傳真)\s*(?:\/|&|and|、)\s*$/i.test(prefix)) continue;
      const tail = line.slice(label.index + label[0].length).replace(/^\s*[:：.#-]?\s*/, '');
      const rest = tail || (lines[index + 1] || '').trim();
      const matched = /^(?:\+|00)?(?:\(\d{1,4}\)|\d)[\d() .\-\u00a0]{4,}\d(?:\s*(?:ext(?:ension)?\.?|x|#)\s*\d{1,6})?/i.exec(rest);
      if (!matched) continue;
      const value = matched[0].trim();
      const main = value.replace(/\s*(?:ext(?:ension)?\.?|x|#)\s*\d{1,6}$/i, '').trim();
      const digits = main.replace(/\D/g, '');
      if (digits.length < 7 || digits.length > 15 || /^(\d)\1+$/.test(digits)) continue;
      if (looksLikeDate(main)) continue;
      found.push({ value, context: compact(tail ? line : `${line} ${rest}`).slice(0, 240) });
    }
  }
  return found;
}

function phoneContext($, node) {
  const parent = $(node).parent();
  const parentText = visibleText($, parent[0]);
  if (parent.find('a[href^="tel:"]').length === 1 && parentText.length <= 240) return compact(parentText);
  let previous = node.prev;
  while (previous && !compact($(previous).text())) previous = previous.prev;
  return compact(`${previous ? $(previous).text().slice(-100) : ''} ${$(node).text()}`).slice(0, 240);
}

function phoneKey(value) { return String(value).replace(/\D/g, ''); }

function plausibleName(value) {
  const cleaned = compact(value).replace(/^(?:contact person|name)\s*[:\-]?\s*/i, '');
  const words = cleaned.split(/\s+/);
  if (cleaned.length > 75 || words.length < 2 || words.length > 5 || /[@\d/:|]/.test(cleaned) || ROLE.test(cleaned) || GENERIC.test(cleaned)) return null;
  if (!words.every((word) => /^[\p{L}][\p{L}.'’\-]*$/u.test(word))) return null;
  if (!words.every((word) => /^[\p{Lu}]/u.test(word) || /^(?:de|van|von|da|del|der)$/i.test(word))) return null;
  return cleaned;
}

function cardPerson($, node, sourceUrl) {
  if (isHidden($, node)) return null;
  const text = visibleText($, node);
  if (text.length > 900) return null;
  const lines = text.split('\n').map(compact).filter(Boolean);
  const roles = lines.filter((line) => ROLE.test(line) && line.length <= 160 && !line.includes('@'));
  if (!roles.length) return null;
  const headings = $(node).find('h1,h2,h3,h4,h5,h6,strong,[class*="name"]').toArray();
  const headingNames = [...new Set(headings.map((heading) => plausibleName($(heading).text())).filter(Boolean))];
  const lineNames = [...new Set(lines.map(plausibleName).filter(Boolean))];
  const names = headingNames.length ? headingNames : lineNames;
  if (names.length !== 1) return null;
  const emailList = [...new Set([...$(node).find('a[href^="mailto:"]').toArray().filter((link) => !isHidden($, link)).map((link) => emailValue($(link).attr('href'))).filter(Boolean), ...textEmails(text)])];
  const phoneList = [...new Map([
    ...$(node).find('a[href^="tel:"]').toArray().filter((link) => !isHidden($, link) && !FAX.test(phoneContext($, link))).map((link) => phoneValue($(link).attr('href'))).filter(Boolean),
    ...labelledPhones(text).map((phone) => phone.value),
  ].map((phone) => [phoneKey(phone), phone])).values()];
  // A list container or a general contact section is not an individual card.
  if (emailList.length > 1 || phoneList.length > 2) return null;
  const title = roles.find((role) => !/^contact person\s*[:\-]/i.test(role)) || 'Contact Person';
  const person = { name: names[0], title, source_url: sourceUrl, status: PUBLIC };
  if (emailList.length === 1 && !GENERIC_EMAIL.test(emailList[0])) person.email = emailList[0];
  if (phoneList.length === 1) {
    person.phone = phoneList[0];
    person.phone_type = 'unknown';
    person.phone_ownership_verified = false;
  }
  return person;
}

function extractPage(page = {}) {
  const url = page.final_url || page.url || '';
  const $ = cheerio.load(page.html || '');
  const emails = new Map();
  const phones = new Map();
  const socials = new Map();
  const links = new Set();
  const people = new Map();

  function addSocial(value) {
    const found = safeUrl(value, url);
    const platform = found && socialPlatform(found);
    if (platform) socials.set(found, { platform, url: found, source_url: url, status: PUBLIC });
  }

  function addPhone(value, context, method) {
    if (!value) return;
    const key = phoneKey(value);
    if (!phones.has(key)) phones.set(key, { value, source_url: url, status: PUBLIC,
      type: 'unknown', ownership_verified: false, ...(context ? { context } : {}), extraction_method: method });
  }

  $('a[href]').each((_, node) => {
    if (isHidden($, node)) return;
    const href = String($(node).attr('href') || '').trim();
    if (/^mailto:/i.test(href)) {
      const value = emailValue(href);
      if (value) emails.set(value, { value, source_url: url, status: PUBLIC });
    } else if (/^tel:/i.test(href)) {
      const value = phoneValue(href);
      const context = phoneContext($, node);
      if (!FAX.test(context)) addPhone(value, context, 'tel_link');
    } else {
      const found = safeUrl(href, url);
      if (found && !/\.(?:png|jpe?g|gif|svg|webp|ico|css|js|woff2?|ttf|mp4|zip)(?:\?|$)/i.test(found)) links.add(found);
      addSocial(href);
    }
  });

  function inspectJson(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 12) return;
    if (Array.isArray(value)) return value.forEach((child) => inspectJson(child, depth + 1));
    for (const [key, child] of Object.entries(value)) {
      if (key === 'sameAs') (Array.isArray(child) ? child : [child]).forEach((entry) => typeof entry === 'string' && addSocial(entry));
      else if (key === 'email' && typeof child === 'string') {
        const email = emailValue(child); if (email) emails.set(email, { value: email, source_url: url, status: PUBLIC });
      } else if (key === 'telephone' && typeof child === 'string') {
        const phone = phoneValue(child); if (!FAX.test(String(value.contactType || ''))) addPhone(phone, undefined, 'json_ld');
      }
      if (typeof child === 'object') inspectJson(child, depth + 1);
    }
  }
  $('script[type="application/ld+json"]').each((_, node) => {
    try { inspectJson(JSON.parse($(node).html() || '')); } catch { /* Invalid structured data is ignored. */ }
  });

  const text = visibleText($, $('body')[0] || $.root()[0]);
  for (const value of textEmails(text)) if (!emails.has(value)) emails.set(value, { value, source_url: url, status: PUBLIC, extraction_method: 'visible_text' });
  for (const phone of labelledPhones(text)) addPhone(phone.value, phone.context, 'labelled_visible_text');

  const anchors = $('a[href^="mailto:"],a[href^="tel:"]').toArray();
  for (const node of anchors) {
    let parent = $(node).parent();
    for (let depth = 0; depth < 5 && parent.length && !parent.is('body,html,footer,header'); depth += 1, parent = parent.parent()) {
      const person = cardPerson($, parent[0], url);
      if (person) { people.set(`${person.name.toLowerCase()}|${person.title.toLowerCase()}`, person); break; }
    }
  }
  // Also retain named roles without direct channels; never attach whole-page email/phone to them.
  $('article,li,[class*="person"],[class*="member"],[class*="team-card"],[class*="contact-card"]').each((_, node) => {
    const person = cardPerson($, node, url);
    if (person) people.set(`${person.name.toLowerCase()}|${person.title.toLowerCase()}`, person);
  });
  return { url, title: compact($('title').first().text()), text,
    emails: [...emails.values()], phones: [...phones.values()], socials: [...socials.values()],
    people: [...people.values()], links: [...links] };
}

module.exports = { extractPage };
