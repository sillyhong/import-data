const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const readline = require('readline');
const zlib = require('zlib');
const configuration = require('../../config/environment');
const database = require('../../importgenius/database/db');
const dbipEnrichment = require('./dbip-enrichment');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const SCHEMA_PATH = path.join(PROJECT_ROOT, 'importgenius/database/migrations/003_website_analytics.sql');
const MAX_BYTES_PER_READ = 1024 * 1024;
const MAX_EVENTS_PER_WRITE = 500;
const APP_ROUTES = new Set(['tradesns', 'detail', 'importgenius', 'importyeti', 'tasks', 'robot-tasks', 'task-logs', 'scheduler-logs', 'analytics']);
const SITE_ROUTES = new Set(['about', 'about-us', 'contact', 'products', 'product', 'portfolio', 'catalog', 'services', 'company', 'news', 'privacy', 'terms', 'home', 'faq', 'support']);
const MULTI_LABEL_SUFFIXES = new Set(['co.uk', 'org.uk', 'com.cn', 'net.cn', 'org.cn', 'com.au', 'co.jp', 'co.kr', 'com.sg', 'co.nz', 'co.in']);
const SITE_HOSTS = new Set(['xyglassaccessories.com', 'www.xyglassaccessories.com']);
const SITE_LOCALES = new Set(['zh', 'en', 'spanish', 'arabic']);
const COMBINED_LINE_PATTERN = /^(\S+)\s+\S+\s+\S+\s+\[[^\]]+\]\s+"\S+\s+\S+\s+HTTP\/[^"]+"\s+\d{3}\s+\S+\s+"[^"]*"\s+"[^"]*"(?:\s+"([^"]*)")?\s*$/;
let schemaPromise;
let watcher;
let debounceTimer;
let watcherRetryTimer;
let lockRetryTimer;
let failureRetryTimer;
let ingestionPromise;
let ingestionAgain = false;
let queuedMode = 'live';
let queuedStrict = false;
let missingLogWarned = false;
let watcherErrorWarned = false;
let hostFormatWarned = false;
let lastIngestionError = '';
let initialCatchupComplete = false;

function getAccessLogPath(environment = configuration.getTaskEnvironment()) {
  const configured = String(configuration.getDataSourceOption(
    'importgenius', 'IMPORTGENIUS_ANALYTICS_ACCESS_LOG', '', environment
  ) || '').trim();
  if (!configured) return '';
  return path.isAbsolute(configured) ? path.normalize(configured) : path.resolve(PROJECT_ROOT, configured);
}

async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const sql = await fs.promises.readFile(SCHEMA_PATH, 'utf8');
      const statements = sql.split(/;\s*(?:\r?\n|$)/).map(statement => statement.trim()).filter(Boolean);
      const connection = await database.getPool().getConnection();
      try {
        for (const statement of statements) await connection.query(statement);
        const secret = crypto.randomBytes(32).toString('hex');
        await connection.execute(
          'INSERT IGNORE INTO website_analytics_secrets (secret_name, secret_value) VALUES (?, ?)',
          ['visitor_hash', secret]
        );
        const [rows] = await connection.execute(
          'SELECT secret_value FROM website_analytics_secrets WHERE secret_name = ?', ['visitor_hash']
        );
        if (!rows[0] || !/^[a-f0-9]{64}$/.test(rows[0].secret_value)) {
          throw new Error('Website analytics visitor hash secret is unavailable.');
        }
        return rows[0].secret_value;
      } finally {
        connection.release();
      }
    })().catch(error => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

async function isHistoryImportComplete() {
  const [rows] = await database.getPool().execute(
    'SELECT state_value FROM website_analytics_state WHERE state_key = ?', ['history_import_complete']
  );
  return rows[0]?.state_value === 'complete';
}

async function isLiveCollectionStarted() {
  const [rows] = await database.getPool().execute(
    'SELECT state_value FROM website_analytics_state WHERE state_key = ?', ['live_collection_started']
  );
  return rows[0]?.state_value === 'complete';
}

async function markHistoryImportComplete() {
  await database.getPool().execute(
    `INSERT INTO website_analytics_state (state_key, state_value) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)`,
    ['history_import_complete', 'complete']
  );
}

async function markLiveCollectionStarted() {
  await database.getPool().execute(
    `INSERT INTO website_analytics_state (state_key, state_value) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE state_value = VALUES(state_value)`,
    ['live_collection_started', 'complete']
  );
}

async function acquireIngestionLock(strict) {
  const connection = await database.getPool().getConnection();
  try {
    const [rows] = await connection.execute('SELECT GET_LOCK(?, 0) AS acquired', ['website_analytics_ingestion']);
    if (Number(rows[0]?.acquired) === 1) return connection;
    if (strict) throw new Error('Another website analytics ingestion is already running.');
    connection.release();
    return null;
  } catch (error) {
    connection.release();
    throw error;
  }
}

async function releaseIngestionLock(connection) {
  if (!connection) return;
  try { await connection.execute('SELECT RELEASE_LOCK(?)', ['website_analytics_ingestion']); } finally { connection.release(); }
}

function scheduleFailureRetry() {
  if (failureRetryTimer) return;
  failureRetryTimer = setTimeout(() => {
    failureRetryTimer = null;
    scheduleIngestion(0);
  }, 15_000);
  failureRetryTimer.unref?.();
}

function parseNginxTime(value) {
  const match = String(value || '').match(/^(\d{2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-]\d{4})$/);
  if (!match) return null;
  const months = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
  const [, day, monthName, year, hour, minute, second, zone] = match;
  const month = months[monthName];
  if (!month) return null;
  const timestamp = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${zone.slice(0, 3)}:${zone.slice(3)}`);
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}

function parsePagePath(value) {
  const pathname = String(value || '').trim();
  if (pathname.length > 255 || !pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\') || /[\u0000-\u001f\u007f?#]/.test(pathname)) return '';
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') || '/' : '/';
  const segments = normalized.split('/').filter(Boolean);
  if (!segments.length) return '/';
  if (segments[0].toLowerCase() === 'app') {
    if (segments.length === 1) return '/app';
    const route = segments[1].toLowerCase();
    return APP_ROUTES.has(route) ? `/app/${route}` : '/app/other';
  }
  const first = segments[0].toLowerCase();
  if (SITE_LOCALES.has(first)) {
    if (segments.length === 1) return `/${first}`;
    const slug = segments[1].toLowerCase();
    return SITE_ROUTES.has(slug) ? `/${first}/${slug}` : `/${first}/other`;
  }
  return SITE_ROUTES.has(first) ? `/${first}` : '/other';
}

function isAppPath(pathname) {
  return pathname === '/app' || pathname.startsWith('/app/');
}

function normalizeSiteHost(value) {
  try {
    return new URL(`http://${String(value || '').trim()}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch (_) {
    return '';
  }
}

function isPageDocumentPath(pathname) {
  if (!pathname || pathname === '/analytics/page-view' || pathname === '/api/analytics/page-view') return false;
  if (/^\/(?:api|agent-socket|sockjs-node|metrics|wp-admin|wp-includes|phpmyadmin|adminer)(?:\/|$)/i.test(pathname)) return false;
  if (/^\/_next(?:\/|$)/i.test(pathname)) return false;
  if (/^\/(?:\.well-known|\.git|\.svn|\.hg)(?:\/|$)/i.test(pathname)) return false;
  if (/(?:^|\/)\.(?:env|git|svn|hg)(?:\/|$)/i.test(pathname)) return false;
  if (/\.(?:avif|bmp|css|csv|eot|gif|ico|jpe?g|js|json|map|mjs|pdf|php\d*|png|svg|txt|webmanifest|webp|woff2?|ttf|xml|zip|sql|bak|old|conf|log)$/i.test(pathname)) return false;
  return true;
}

function classifyDevice(userAgent) {
  const value = String(userAgent || '').toLowerCase();
  if (/bot|crawler|spider|headless|slurp|preview|facebookexternalhit|lighthouse/.test(value)) return '';
  if (/ipad|tablet|kindle|silk/.test(value)) return 'tablet';
  if (/mobile|iphone|ipod|android/.test(value)) return 'mobile';
  return value ? 'desktop' : 'unknown';
}

function referrerDomain(value) {
  if (!value || value === '-') return '';
  try {
    const normalized = String(value).includes('://') ? value : `https://${value}`;
    const host = new URL(normalized).hostname.toLowerCase().replace(/^www\./, '');
    if (net.isIP(host) || host === 'xyglassaccessories.com') return '';
    const labels = host.split('.');
    if (labels.length < 2) return '';
    const lastTwo = labels.slice(-2).join('.');
    const registrable = MULTI_LABEL_SUFFIXES.has(lastTwo) && labels.length >= 3
      ? labels.slice(-3).join('.')
      : lastTwo;
    if (registrable === 'xyglassaccessories.com') return '';
    return registrable.slice(0, 253);
  } catch (_) {
    return '';
  }
}

function ipv6Words(value) {
  const address = String(value || '').toLowerCase();
  if (net.isIP(address) !== 6) return null;
  const compressed = address.includes('::');
  const parts = compressed ? address.split('::') : [address];
  if (parts.length > 2) return null;
  const parseGroups = part => {
    if (!part) return [];
    const words = [];
    for (const group of part.split(':')) {
      if (group.includes('.')) {
        const octets = group.split('.').map(Number);
        if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return null;
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else words.push(Number.parseInt(group, 16));
    }
    return words;
  };
  const left = parseGroups(parts[0]);
  const right = compressed ? parseGroups(parts[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (compressed ? missing < 1 : missing !== 0) return null;
  return compressed ? [...left, ...Array(missing).fill(0), ...right] : left;
}

function mappedIpv4Address(words) {
  if (!words || words.slice(0, 5).some(word => word !== 0) || words[5] !== 0xffff) return '';
  return [words[6] >> 8, words[6] & 0xff, words[7] >> 8, words[7] & 0xff].join('.');
}

function isLoopbackAddress(value) {
  const version = net.isIP(value);
  if (version === 4) return Number(value.split('.', 1)[0]) === 127;
  if (version !== 6) return false;
  const words = ipv6Words(value);
  if (!words) return false;
  if (words.slice(0, 7).every(word => word === 0) && words[7] === 1) return true;
  const mappedAddress = mappedIpv4Address(words);
  return Boolean(mappedAddress && isLoopbackAddress(mappedAddress));
}

function normalizeClientAddress(value) {
  const version = net.isIP(value);
  if (version === 4) return value;
  if (version === 6) return mappedIpv4Address(ipv6Words(value)) || value.toLowerCase();
  return '';
}

function parseCombinedLine(line, { mode = 'live' } = {}) {
  const match = String(line || '').match(/^(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"(GET)\s+(\S+)\s+HTTP\/[^\"]+"\s+(\d{3})\s+\S+\s+"([^\"]*)"\s+"([^\"]*)"(?:\s+"([^\"]*)")?\s*$/);
  if (!match) return null;
  const [, clientAddress, rawTime, , requestTarget, rawStatus, referrer, userAgent, loggedHost] = match;
  if (loggedHost === undefined) {
    if (mode === 'live') return null;
  } else if (!SITE_HOSTS.has(normalizeSiteHost(loggedHost))) {
    return null;
  }
  const status = Number(rawStatus);
  let request;
  try { request = new URL(requestTarget, 'http://nginx.local'); } catch (_) { return null; }
  if (request.origin !== 'http://nginx.local') return null;
  const isPageViewBeacon = ['/analytics/page-view', '/api/analytics/page-view'].includes(request.pathname);
  if (isPageViewBeacon) {
    if (mode === 'history' || status < 200 || status >= 300) return null;
  } else {
    const documentStatus = (status >= 200 && status < 300) || status === 304;
    if (!documentStatus || !isPageDocumentPath(request.pathname)) return null;
  }
  const pagePath = parsePagePath(isPageViewBeacon ? request.searchParams.get('path') : request.pathname);
  const source = isPageViewBeacon ? request.searchParams.get('referrer') || referrer : referrer;
  const device = classifyDevice(userAgent);
  const occurredAt = parseNginxTime(rawTime);
  if (!pagePath || !occurredAt || !device) return null;
  const ip = normalizeClientAddress(clientAddress);
  if (isLoopbackAddress(ip)) return null;
  return {
    occurredAt,
    ip: net.isIP(ip) ? ip : '',
    pagePath,
    referrerDomain: referrerDomain(source),
    deviceType: device,
    responseStatus: status,
  };
}

function combinedLogHasHostField(line) {
  const match = String(line || '').match(COMBINED_LINE_PATTERN);
  return Boolean(match && match[2] !== undefined);
}

async function activeLogHasHostField(filePath) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.size) return { present: true, hasRecords: false, hasHost: false };
    const length = Math.min(stat.size, MAX_BYTES_PER_READ);
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
    const content = buffer.subarray(0, bytesRead);
    let end = content.length;
    if (content[end - 1] === 0x0a) end -= 1;
    else {
      const incompleteLineStart = content.lastIndexOf(0x0a, end - 1);
      if (incompleteLineStart < 0) return { present: true, hasRecords: false, hasHost: false };
      end = incompleteLineStart;
    }
    const lineStart = content.lastIndexOf(0x0a, end - 1) + 1;
    const line = content.subarray(lineStart, end).toString('utf8').replace(/\r$/, '');
    return { present: true, hasRecords: Boolean(line), hasHost: combinedLogHasHostField(line) };
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, hasRecords: false, hasHost: false };
    throw error;
  } finally {
    await handle?.close();
  }
}

async function listLogFiles(configuredPath) {
  const directory = path.dirname(configuredPath);
  const baseName = path.basename(configuredPath);
  const names = await fs.promises.readdir(directory);
  const candidates = names.filter(name => name === baseName || name.startsWith(`${baseName}.`) || name.startsWith(`${baseName}-`));
  const files = [];
  for (const name of candidates) {
    const filePath = path.join(directory, name);
    try {
      const info = await fs.promises.lstat(filePath);
      if (!info.isFile()) continue;
      files.push({ path: filePath, compressed: name.endsWith('.gz'), modifiedAt: info.mtimeMs });
    } catch (error) {
      if (!['ENOENT', 'EACCES'].includes(error.code)) throw error;
    }
  }
  return files.sort((left, right) => left.modifiedAt - right.modifiedAt || left.path.localeCompare(right.path));
}

function createLogStream(filePath, compressed) {
  const source = fs.createReadStream(filePath);
  if (!compressed) return { source, input: source };
  const input = zlib.createGunzip();
  source.on('error', error => input.destroy(error));
  source.pipe(input);
  return { source, input };
}

async function validateCombinedLogFiles(files) {
  let nonEmptyFiles = 0;
  for (const file of files) {
    const stat = await fs.promises.stat(file.path);
    if (!stat.size) continue;
    nonEmptyFiles += 1;
    const { source, input } = createLogStream(file.path, file.compressed);
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    let foundRecord = false;
    let streamError = null;
    const onInputError = error => {
      streamError = error;
      lines.close();
    };
    input.on('error', onInputError);
    try {
      for await (const line of lines) {
        if (COMBINED_LINE_PATTERN.test(line)) foundRecord = true;
      }
      if (streamError) throw streamError;
    } finally {
      input.off('error', onInputError);
      lines.close();
      source.destroy();
      if (input !== source) input.destroy();
    }
    if (!foundRecord) throw new Error(`Nginx access log is not combined format: ${path.basename(file.path)}`);
  }
  return nonEmptyFiles > 0;
}

function collectNewVisitorHashes(visitors, existingHashes) {
  const existing = new Set((existingHashes || []).map(hash => Buffer.isBuffer(hash) ? hash.toString('hex') : String(hash)));
  const newVisitors = new Map();
  for (const visitor of visitors || []) {
    const hash = visitor?.[0];
    if (Buffer.isBuffer(hash) && hash.length === 32 && !existing.has(hash.toString('hex'))) {
      newVisitors.set(hash.toString('hex'), hash);
    }
  }
  return [...newVisitors.values()];
}

async function saveBatch(sourceKey, filePath, nextOffset, generation, complete, sourceFingerprint, contentFingerprint, tailHash, events, { triggerImmediateLookup = false } = {}) {
  let newVisitorHashes = [];
  const connection = await database.getPool().getConnection();
  try {
    await connection.beginTransaction();
    if (events.length) {
      await connection.query(
        `INSERT IGNORE INTO website_analytics_events
           (event_id, occurred_at, visitor_hash, page_path, referrer_domain, device_type, response_status)
         VALUES ?`,
        [events.map(event => event.values)]
      );
      const visitors = events.map(event => event.visitor).filter(Boolean);
      if (visitors.length) {
        if (triggerImmediateLookup) {
          const [existingRows] = await connection.query(
            'SELECT visitor_hash FROM website_analytics_visitors WHERE visitor_hash IN (?) FOR UPDATE',
            [visitors.map(visitor => visitor[0])]
          );
          newVisitorHashes = collectNewVisitorHashes(visitors, existingRows.map(row => row.visitor_hash));
        }
        await connection.query(
          `INSERT INTO website_analytics_visitors (visitor_hash, ip_address, first_seen_at, last_seen_at)
           VALUES ?
           ON DUPLICATE KEY UPDATE ip_address = VALUES(ip_address),
             first_seen_at = LEAST(first_seen_at, VALUES(first_seen_at)),
             last_seen_at = GREATEST(last_seen_at, VALUES(last_seen_at))`,
          [visitors]
        );
      }
    }
    await connection.execute(
      `INSERT INTO website_analytics_cursors (source_key, source_path, byte_offset, generation, complete, source_fingerprint, content_fingerprint, tail_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE source_path = VALUES(source_path), byte_offset = VALUES(byte_offset), generation = VALUES(generation), complete = VALUES(complete), source_fingerprint = VALUES(source_fingerprint), content_fingerprint = VALUES(content_fingerprint), tail_hash = VALUES(tail_hash)`,
      [sourceKey, filePath, nextOffset, generation, complete ? 1 : 0, sourceFingerprint, contentFingerprint, tailHash]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
  if (newVisitorHashes.length) dbipEnrichment.enqueueImmediate(newVisitorHashes);
}

function eventRow(parsed, secret, sourceFingerprint, lineOffset, rawLine) {
  const visitorHash = parsed.ip ? crypto.createHmac('sha256', secret).update(parsed.ip).digest() : null;
  const eventId = crypto.createHmac('sha256', secret)
    .update(sourceFingerprint)
    .update(':')
    .update(String(lineOffset))
    .update('\0')
    .update(rawLine)
    .digest();
  const occurredAt = parsed.occurredAt.toISOString().slice(0, 19).replace('T', ' ');
  return {
    values: [eventId, occurredAt, visitorHash, parsed.pagePath, parsed.referrerDomain, parsed.deviceType, parsed.responseStatus],
    visitor: visitorHash ? [visitorHash, parsed.ip, occurredAt, occurredAt] : null,
  };
}

function cursorKeyForMode(sourceKey, mode) {
  if (mode === 'history') return `history:${sourceKey}`;
  if (mode === 'visitor_backfill') return `visitor-backfill:${sourceKey}`;
  return sourceKey;
}

async function readCursor(sourceKey) {
  const [rows] = await database.getPool().execute(
    'SELECT byte_offset, generation, complete, source_fingerprint, content_fingerprint, tail_hash FROM website_analytics_cursors WHERE source_key = ?', [sourceKey]
  );
  const offset = rows.length ? Number(rows[0].byte_offset) : 0;
  const generation = rows.length ? Number(rows[0].generation) : 0;
  return {
    offset: Number.isSafeInteger(offset) && offset >= 0 ? offset : 0,
    generation: Number.isSafeInteger(generation) && generation >= 0 ? generation : 0,
    complete: Number(rows[0]?.complete || 0) === 1,
    sourceFingerprint: rows[0]?.source_fingerprint || '',
    contentFingerprint: rows[0]?.content_fingerprint || '',
    tailHash: rows[0]?.tail_hash || '',
  };
}

async function readTailBuffer(handle, endOffset) {
  if (!endOffset) return Buffer.alloc(0);
  const length = Math.min(256, endOffset);
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buffer, 0, length, endOffset - length);
  return buffer.subarray(0, bytesRead);
}

function hashTailBuffer(buffer, secret) {
  return buffer.length ? crypto.createHmac('sha256', secret).update(buffer).digest('hex') : '';
}

function tailWindow(previousTail, appendedBytes) {
  const combined = previousTail.length ? Buffer.concat([previousTail, appendedBytes]) : appendedBytes;
  return combined.subarray(Math.max(0, combined.length - 256));
}

async function verifyFileRange(handle, startOffset, expected) {
  if (!expected.length) return;
  const current = Buffer.allocUnsafe(expected.length);
  let bytesRead = 0;
  while (bytesRead < expected.length) {
    const result = await handle.read(current, bytesRead, expected.length - bytesRead, startOffset + bytesRead);
    if (!result.bytesRead) break;
    bytesRead += result.bytesRead;
  }
  if (bytesRead !== expected.length || !current.equals(expected)) {
    throw new Error('Nginx access log changed while its cursor was being saved; ingestion will retry.');
  }
}

async function firstLine(handle, fileSize) {
  if (!fileSize) return Buffer.alloc(0);
  const chunks = [];
  let offset = 0;
  while (offset < fileSize) {
    const length = Math.min(65_536, fileSize - offset, MAX_BYTES_PER_READ - offset);
    if (length <= 0) throw new Error('Nginx access log contains a line larger than the supported 1 MiB limit.');
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    if (!bytesRead) break;
    const data = buffer.subarray(0, bytesRead);
    const newline = data.indexOf(0x0a);
    if (newline >= 0) {
      chunks.push(data.subarray(0, newline));
      return Buffer.concat(chunks);
    }
    chunks.push(data);
    offset += bytesRead;
  }
  return Buffer.concat(chunks);
}

async function ingestPlainFile(filePath, secret, mode) {
  const handle = await fs.promises.open(filePath, 'r');
  const triggerImmediateLookup = mode === 'live' && initialCatchupComplete && filePath === getAccessLogPath();
  let eventCount = 0;
  let caughtUp = true;
  try {
    const stat = await handle.stat();
    const sourceKey = cursorKeyForMode(`${stat.dev}:${stat.ino}`, mode);
    const cursor = await readCursor(sourceKey);
    let { offset, generation } = cursor;
    const fingerprintLine = await firstLine(handle, stat.size);
    const sourceFingerprint = crypto.createHmac('sha256', secret).update(fingerprintLine).digest('hex');
    let previousTail = Buffer.alloc(0);
    if (offset > stat.size) {
      offset = 0;
      generation += 1;
    } else if (cursor.sourceFingerprint && cursor.sourceFingerprint !== sourceFingerprint) {
      offset = 0;
      generation += 1;
    } else if (offset && cursor.tailHash) {
      previousTail = await readTailBuffer(handle, offset);
      if (hashTailBuffer(previousTail, secret) !== cursor.tailHash) {
        offset = 0;
        generation += 1;
        previousTail = Buffer.alloc(0);
      }
    }
    while (offset < stat.size) {
      const chunkStartOffset = offset;
      const readLength = Math.min(MAX_BYTES_PER_READ, stat.size - chunkStartOffset);
      const buffer = Buffer.allocUnsafe(readLength);
      const { bytesRead } = await handle.read(buffer, 0, readLength, chunkStartOffset);
      const data = buffer.subarray(0, bytesRead);
      const lastNewline = data.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        caughtUp = false;
        if (bytesRead === readLength && stat.size - chunkStartOffset > MAX_BYTES_PER_READ) {
          throw new Error('Nginx access log contains a line larger than the supported 1 MiB limit.');
        }
        break;
      }
      const consumedLength = lastNewline + 1;
      const events = [];
      let lineStart = 0;
      let absoluteOffset = chunkStartOffset;
      let lineCount = 0;
      let savedChunkPosition = 0;
      while (lineStart < consumedLength) {
        const newline = data.indexOf(0x0a, lineStart);
        if (newline < 0 || newline >= consumedLength) break;
        const rawLine = data.subarray(lineStart, newline);
        const line = rawLine.toString('utf8').replace(/\r$/, '');
        const parsed = parseCombinedLine(line, { mode });
        if (parsed) events.push(eventRow(parsed, secret, sourceFingerprint, absoluteOffset, rawLine));
        absoluteOffset += newline - lineStart + 1;
        lineStart = newline + 1;
        lineCount += 1;
        if (events.length >= MAX_EVENTS_PER_WRITE || lineCount >= MAX_EVENTS_PER_WRITE * 4) {
          const nextOffset = chunkStartOffset + lineStart;
          const consumed = data.subarray(savedChunkPosition, lineStart);
          await verifyFileRange(handle, chunkStartOffset + savedChunkPosition, consumed);
          const nextTail = tailWindow(previousTail, consumed);
          const tailHash = hashTailBuffer(nextTail, secret);
          await saveBatch(sourceKey, filePath, nextOffset, generation, false, sourceFingerprint, '', tailHash, events, { triggerImmediateLookup });
          eventCount += events.length;
          offset = nextOffset;
          previousTail = nextTail;
          savedChunkPosition = lineStart;
          events.length = 0;
          lineCount = 0;
        }
      }
      const nextOffset = chunkStartOffset + consumedLength;
      const consumed = data.subarray(savedChunkPosition, consumedLength);
      await verifyFileRange(handle, chunkStartOffset + savedChunkPosition, consumed);
      const nextTail = tailWindow(previousTail, consumed);
      const tailHash = hashTailBuffer(nextTail, secret);
      await saveBatch(sourceKey, filePath, nextOffset, generation, false, sourceFingerprint, '', tailHash, events, { triggerImmediateLookup });
      eventCount += events.length;
      offset = nextOffset;
      previousTail = nextTail;
      if (!bytesRead) break;
    }
    const finalHandleStat = await handle.stat();
    let currentPathStat;
    try { currentPathStat = await fs.promises.stat(filePath); } catch (_) { currentPathStat = null; }
    if (finalHandleStat.size !== stat.size || !currentPathStat || currentPathStat.dev !== stat.dev || currentPathStat.ino !== stat.ino) {
      caughtUp = false;
    }
  } finally {
    await handle.close();
  }
  return { events: eventCount, caughtUp };
}

function gzipContentFingerprint(stat, secret) {
  const identity = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs].join(':');
  return crypto.createHmac('sha256', secret).update(identity).digest('hex');
}

async function ingestGzipFile(filePath, secret, mode) {
  const stat = await fs.promises.stat(filePath);
  const sourceKey = cursorKeyForMode(`gzip:${stat.dev}:${stat.ino}`, mode);
  const cursor = await readCursor(sourceKey);
  const contentFingerprint = gzipContentFingerprint(stat, secret);
  if (cursor.complete && cursor.contentFingerprint === contentFingerprint) return { events: 0, caughtUp: true };
  let resumeOffset = cursor.offset;
  let generation = cursor.generation;
  if (cursor.contentFingerprint && cursor.contentFingerprint !== contentFingerprint || cursor.complete) {
    resumeOffset = 0;
    generation += 1;
  }
  let uncompressedOffset = 0;
  let eventCount = 0;
  let linesSinceWrite = 0;
  let events = [];
  let sourceFingerprint = '';
  const { source, input } = createLogStream(filePath, true);
  try {
    let pending = Buffer.alloc(0);
    const processLine = async (lineBuffer, hasNewline) => {
      const lineOffset = uncompressedOffset;
      uncompressedOffset += lineBuffer.length + (hasNewline ? 1 : 0);
      if (!sourceFingerprint) sourceFingerprint = crypto.createHmac('sha256', secret).update(lineBuffer).digest('hex');
      if (lineOffset >= resumeOffset) {
        const line = lineBuffer.toString('utf8').replace(/\r$/, '');
        const parsed = parseCombinedLine(line, { mode });
        if (parsed) events.push(eventRow(parsed, secret, sourceFingerprint, lineOffset, lineBuffer));
        linesSinceWrite += 1;
        if (events.length >= MAX_EVENTS_PER_WRITE || linesSinceWrite >= MAX_EVENTS_PER_WRITE * 4) {
          await saveBatch(sourceKey, filePath, uncompressedOffset, generation, false, sourceFingerprint, contentFingerprint, '', events);
          eventCount += events.length;
          events = [];
          linesSinceWrite = 0;
        }
      }
    };
    for await (const chunk of input) {
      let start = 0;
      let newline = chunk.indexOf(0x0a, start);
      while (newline >= 0) {
        const segment = chunk.subarray(start, newline);
        const lineBuffer = pending.length ? Buffer.concat([pending, segment]) : segment;
        await processLine(lineBuffer, true);
        pending = Buffer.alloc(0);
        start = newline + 1;
        newline = chunk.indexOf(0x0a, start);
      }
      if (start < chunk.length) {
        const remainder = chunk.subarray(start);
        pending = pending.length ? Buffer.concat([pending, remainder]) : Buffer.from(remainder);
      }
    }
    if (pending.length) await processLine(pending, false);
    const finalStat = await fs.promises.stat(filePath);
    if (gzipContentFingerprint(finalStat, secret) !== contentFingerprint) {
      throw new Error('Compressed Nginx access log changed while its cursor was being saved; ingestion will retry.');
    }
    await saveBatch(sourceKey, filePath, uncompressedOffset, generation, true, sourceFingerprint, contentFingerprint, '', events);
    eventCount += events.length;
  } finally {
    source.destroy();
    input.destroy();
  }
  return { events: eventCount, caughtUp: true };
}

async function performIngestion(mode, { strict = false } = {}) {
  let configuredPath;
  try { configuredPath = getAccessLogPath(); } catch (error) {
    if (strict) throw error;
    lastIngestionError = 'configuration';
    console.error('[web-analytics] access log configuration is unavailable:', error.message);
    return 0;
  }
  if (!configuredPath) {
    if (strict) throw new Error('IMPORTGENIUS_ANALYTICS_ACCESS_LOG is not configured.');
    lastIngestionError = 'configuration';
    return 0;
  }
  let totalEvents = 0;
  let lockConnection;
  let processingMode = mode;
  try {
    lockConnection = await acquireIngestionLock(strict);
    if (!lockConnection) {
      lastIngestionError = 'busy';
      if (!lockRetryTimer) {
        lockRetryTimer = setTimeout(() => {
          lockRetryTimer = null;
          scheduleIngestion(0);
        }, 1000);
        lockRetryTimer.unref?.();
      }
      return 0;
    }
    const secret = await ensureSchema();
    const historyComplete = await isHistoryImportComplete();
    if (strict && mode === 'history' && historyComplete) {
      throw new Error('Historical analytics import has already been completed; this command is intentionally one-time.');
    }
    if (!strict) processingMode = 'live';
    const files = await listLogFiles(configuredPath);
    if (!files.length) {
      if (!missingLogWarned) {
        console.warn('[web-analytics] configured Nginx access log is not present yet.');
        missingLogWarned = true;
      }
      if (strict) throw new Error('No matching Nginx access log files were found.');
      lastIngestionError = 'missing_log';
      return 0;
    }
    if (strict && !await validateCombinedLogFiles(files)) {
      throw new Error('All matching Nginx access log files are empty.');
    }
    missingLogWarned = false;
    if (processingMode === 'live') {
      const activeLog = await activeLogHasHostField(configuredPath);
      if (!activeLog.present) {
        lastIngestionError = 'missing_log';
        initialCatchupComplete = false;
        return 0;
      }
      if (!activeLog.hasRecords) {
        lastIngestionError = 'waiting_for_first_log';
        initialCatchupComplete = false;
        return 0;
      }
      if (!activeLog.hasHost) {
        lastIngestionError = 'missing_host';
        initialCatchupComplete = false;
        if (!hostFormatWarned) {
          console.warn('[web-analytics] live Nginx access log has no Host field; add $http_host to its log_format.');
          hostFormatWarned = true;
        }
        return 0;
      }
      hostFormatWarned = false;
    }
    for (const file of files) {
      const result = file.compressed
        ? await ingestGzipFile(file.path, secret, processingMode)
        : await ingestPlainFile(file.path, secret, processingMode);
      totalEvents += result.events;
      if (!result.caughtUp) throw new Error(`Nginx access log changed during ingestion or has an incomplete line: ${path.basename(file.path)}`);
    }
    if (strict && mode === 'history') await markHistoryImportComplete();
    else if (mode === 'live') await markLiveCollectionStarted();
    lastIngestionError = '';
    initialCatchupComplete = true;
  } catch (error) {
    lastIngestionError = strict ? 'history_import_failed' : 'ingestion_failed';
    if (strict) throw error;
    if (error.code === 'ENOENT' && !missingLogWarned) {
      console.warn('[web-analytics] configured Nginx access log directory is unavailable.');
      missingLogWarned = true;
    } else if (error.code !== 'ENOENT') {
      console.error('[web-analytics] access log ingestion failed:', error.message);
    }
    scheduleFailureRetry();
  } finally {
    try { await releaseIngestionLock(lockConnection); } catch (error) {
      console.error('[web-analytics] unable to release ingestion lock:', error.message);
    }
    if (totalEvents) console.info(`[web-analytics] ingested ${totalEvents} page views from Nginx access logs.`);
  }
  return totalEvents;
}

async function ingestConfiguredLog({ mode = 'live', strict = false } = {}) {
  if (ingestionPromise) {
    ingestionAgain = true;
    if (mode !== 'live') queuedMode = mode;
    if (strict) queuedStrict = true;
    return ingestionPromise;
  }
  queuedMode = mode;
  queuedStrict = strict;
  ingestionPromise = (async () => {
    let totalEvents = 0;
    do {
      ingestionAgain = false;
      const currentMode = queuedMode;
      const currentStrict = queuedStrict;
      queuedMode = 'live';
      queuedStrict = false;
      totalEvents += await performIngestion(currentMode, { strict: currentStrict });
      if (ingestionAgain && !currentStrict && !queuedStrict) queuedMode = 'live';
    } while (ingestionAgain);
    return totalEvents;
  })().finally(() => { ingestionPromise = null; });
  return ingestionPromise;
}

function isMatchingLogName(name, baseName) {
  return name === baseName || name.startsWith(`${baseName}.`) || name.startsWith(`${baseName}-`);
}

function scheduleIngestion(delayMs = 500) {
  if (debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void ensureSchema()
      .then(() => {
        dbipEnrichment.start();
        return ingestConfiguredLog({ mode: 'live' });
      })
      .catch(error => {
        lastIngestionError = 'state_check_failed';
        console.error('[web-analytics] unable to check collector state:', error.message);
        scheduleFailureRetry();
      });
  }, delayMs);
  debounceTimer.unref?.();
}

function scheduleWatcherRetry() {
  if (watcherRetryTimer) return;
  watcherRetryTimer = setTimeout(() => {
    watcherRetryTimer = null;
    startCollector();
  }, 30_000);
  watcherRetryTimer.unref?.();
}

function startCollector() {
  if (watcher) return { enabled: true };
  let configuredPath;
  try { configuredPath = getAccessLogPath(); } catch (error) {
    console.warn('[web-analytics] collector not started:', error.message);
    return { enabled: false };
  }
  if (!configuredPath) return { enabled: false };
  initialCatchupComplete = false;
  try {
    const activeWatcher = fs.watch(path.dirname(configuredPath), { persistent: false }, (_eventType, fileName) => {
      if (fileName && !isMatchingLogName(String(fileName), path.basename(configuredPath))) return;
      scheduleIngestion();
    });
    watcher = activeWatcher;
    activeWatcher.on('error', error => {
      activeWatcher.close();
      if (watcher === activeWatcher) watcher = null;
      if (!watcherErrorWarned) {
        console.warn('[web-analytics] Nginx log directory watcher stopped:', error.message);
        watcherErrorWarned = true;
      }
      lastIngestionError = 'watcher_error';
      scheduleWatcherRetry();
    });
    watcherErrorWarned = false;
  } catch (error) {
    lastIngestionError = 'watcher_error';
    console.error('[web-analytics] unable to watch Nginx log directory:', error.message);
    scheduleWatcherRetry();
    return { enabled: false };
  }
  void ensureSchema()
    .then(() => {
      dbipEnrichment.start();
      return ingestConfiguredLog({ mode: 'live' });
    })
    .catch(error => {
      lastIngestionError = 'initial_catchup_failed';
      console.error('[web-analytics] initial access log catch-up failed:', error.message);
      scheduleFailureRetry();
    });
  return { enabled: true };
}

function stopCollector() {
  dbipEnrichment.stop();
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  if (watcherRetryTimer) clearTimeout(watcherRetryTimer);
  watcherRetryTimer = null;
  if (lockRetryTimer) clearTimeout(lockRetryTimer);
  lockRetryTimer = null;
  if (failureRetryTimer) clearTimeout(failureRetryTimer);
  failureRetryTimer = null;
  if (watcher) watcher.close();
  watcher = null;
}

async function importHistory() {
  return ingestConfiguredLog({ mode: 'history', strict: true });
}

async function backfillVisitorIps() {
  return ingestConfiguredLog({ mode: 'visitor_backfill', strict: true });
}

function localDateUtcBounds(from, to) {
  const fromDate = new Date(`${from}T00:00:00+08:00`);
  const toDate = new Date(`${to}T00:00:00+08:00`);
  toDate.setUTCDate(toDate.getUTCDate() + 1);
  const sql = date => date.toISOString().slice(0, 19).replace('T', ' ');
  return [sql(fromDate), sql(toDate)];
}

function paginationClause(page, pageSize) {
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new Error('Analytics pagination values must be positive safe integers.');
  }
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset)) throw new Error('Analytics pagination offset is out of range.');
  return `LIMIT ${pageSize} OFFSET ${offset}`;
}

async function getSummary(from, to) {
  await ensureSchema();
  const pool = database.getPool();
  const [fromSql, toSql] = localDateUtcBounds(from, to);
  const where = 'occurred_at >= ? AND occurred_at < ?';
  const [totals] = await pool.execute(
    `SELECT COUNT(*) AS pv, COUNT(DISTINCT visitor_hash) AS uv
     FROM website_analytics_events WHERE ${where}`,
    [fromSql, toSql]
  );
  const [daily] = await pool.execute(
    `SELECT DATE(DATE_ADD(occurred_at, INTERVAL 8 HOUR)) AS day,
            COUNT(*) AS pv, COUNT(DISTINCT visitor_hash) AS uv
     FROM website_analytics_events WHERE ${where}
     GROUP BY DATE(DATE_ADD(occurred_at, INTERVAL 8 HOUR)) ORDER BY day`,
    [fromSql, toSql]
  );
  const [pages] = await pool.execute(
    `SELECT page_path AS path, COUNT(*) AS pv, COUNT(DISTINCT visitor_hash) AS uv
     FROM website_analytics_events WHERE ${where}
     GROUP BY page_path ORDER BY pv DESC, path LIMIT 20`,
    [fromSql, toSql]
  );
  const [referrers] = await pool.execute(
    `SELECT referrer_domain AS domain, COUNT(*) AS pv
     FROM website_analytics_events WHERE ${where}
     GROUP BY referrer_domain ORDER BY pv DESC, domain LIMIT 12`,
    [fromSql, toSql]
  );
  const [devices] = await pool.execute(
    `SELECT device_type AS device, COUNT(*) AS pv
     FROM website_analytics_events WHERE ${where}
     GROUP BY device_type ORDER BY pv DESC, device`,
    [fromSql, toSql]
  );
  const [countries] = await pool.execute(
    `SELECT COALESCE(v.country_code, '') AS code,
            COALESCE(v.country_name, IF(v.geo_status = 'unavailable', '未知', '待查询')) AS country,
            COUNT(*) AS pv, COUNT(DISTINCT e.visitor_hash) AS uv
     FROM website_analytics_events e
     LEFT JOIN website_analytics_visitors v ON v.visitor_hash = e.visitor_hash
     WHERE e.${where}
     GROUP BY v.country_code, v.country_name, v.geo_status
     ORDER BY pv DESC, country LIMIT 20`,
    [fromSql, toSql]
  );
  const [cities] = await pool.execute(
    `SELECT COALESCE(v.country_code, '') AS countryCode,
            COALESCE(v.country_name, IF(v.geo_status = 'unavailable', '未知', '待查询')) AS country,
            COALESCE(v.region_name, '') AS region,
            COALESCE(v.city_name, IF(v.geo_status = 'unavailable', '未知', '待查询')) AS city,
            COUNT(*) AS pv, COUNT(DISTINCT e.visitor_hash) AS uv
     FROM website_analytics_events e
     LEFT JOIN website_analytics_visitors v ON v.visitor_hash = e.visitor_hash
     WHERE e.${where}
     GROUP BY v.country_code, v.country_name, v.region_name, v.city_name, v.geo_status
     ORDER BY pv DESC, country, region, city LIMIT 30`,
    [fromSql, toSql]
  );
  const [collector] = await pool.execute('SELECT MAX(updated_at) AS last_ingest_at FROM website_analytics_cursors');
  const configuredPath = getAccessLogPath();
  let logReadable = false;
  if (configuredPath) {
    try { await fs.promises.access(configuredPath, fs.constants.R_OK); logReadable = true; } catch (_) { logReadable = false; }
  }
  const historyComplete = await isHistoryImportComplete();
  const liveStarted = await isLiveCollectionStarted();
  const geoLookup = await dbipEnrichment.getStatus();
  return {
    from,
    to,
    totals: { pv: Number(totals[0]?.pv || 0), uv: Number(totals[0]?.uv || 0) },
    daily: daily.map(row => ({ date: String(row.day).slice(0, 10), pv: Number(row.pv), uv: Number(row.uv) })),
    pages: pages.map(row => ({ path: row.path, pv: Number(row.pv), uv: Number(row.uv) })),
    referrers: referrers.map(row => ({ domain: row.domain || '直接访问', pv: Number(row.pv) })),
    devices: devices.map(row => ({ device: row.device, pv: Number(row.pv) })),
    countries: countries.map(row => ({ code: row.code, country: row.country, pv: Number(row.pv), uv: Number(row.uv) })),
    cities: cities.map(row => ({
      countryCode: row.countryCode,
      country: row.country,
      region: row.region,
      city: row.city,
      pv: Number(row.pv),
      uv: Number(row.uv),
    })),
    geoLookup,
    collector: {
      configured: Boolean(configuredPath),
      watching: Boolean(watcher),
      logReadable,
      historyComplete,
      liveStarted,
      healthy: Boolean(watcher && logReadable && initialCatchupComplete && !lastIngestionError),
      lastError: lastIngestionError,
      lastIngestAt: collector[0]?.last_ingest_at || null,
    },
  };
}

async function getPagePaths(from, to, search = '', page = 1, pageSize = 20) {
  await ensureSchema();
  const pool = database.getPool();
  const [fromSql, toSql] = localDateUtcBounds(from, to);
  const conditions = ['occurred_at >= ?', 'occurred_at < ?'];
  const params = [fromSql, toSql];
  if (search) {
    conditions.push('LOCATE(?, page_path) > 0');
    params.push(search);
  }
  const where = conditions.join(' AND ');
  const [totalRows] = await pool.execute(
    `SELECT COUNT(DISTINCT BINARY page_path) AS total FROM website_analytics_events WHERE ${where}`,
    params
  );
  const [rows] = await pool.execute(
    `SELECT MIN(page_path) AS path, COUNT(*) AS pv, COUNT(DISTINCT visitor_hash) AS uv
     FROM website_analytics_events WHERE ${where}
     GROUP BY BINARY page_path ORDER BY pv DESC, path
     ${paginationClause(page, pageSize)}`,
    params
  );
  return {
    from,
    to,
    search,
    page,
    pageSize,
    total: Number(totalRows[0]?.total || 0),
    items: rows.map(row => ({ path: row.path, pv: Number(row.pv), uv: Number(row.uv) })),
  };
}

async function getPagePathSources(from, to, pagePath, options = {}) {
  await ensureSchema();
  const pool = database.getPool();
  const [fromSql, toSql] = localDateUtcBounds(from, to);
  const { referrerPage = 1, referrerPageSize = 20, geoPage = 1, geoPageSize = 20 } = options;
  const referrerPagination = paginationClause(referrerPage, referrerPageSize);
  const geoPagination = paginationClause(geoPage, geoPageSize);
  const eventWhere = 'occurred_at >= ? AND occurred_at < ? AND BINARY page_path = BINARY ?';
  const eventParams = [fromSql, toSql, pagePath];

  const [referrerTotals, geoTotals] = await Promise.all([
    pool.execute(
      `SELECT COUNT(*) AS total FROM (
         SELECT referrer_domain FROM website_analytics_events WHERE ${eventWhere}
         GROUP BY referrer_domain
       ) AS referrer_groups`,
      eventParams
    ),
    pool.execute(
      `SELECT COUNT(*) AS total FROM (
         SELECT v.country_code, v.country_name, COALESCE(NULLIF(v.region_name, ''), '') AS region_name,
                COALESCE(NULLIF(v.city_name, ''), '城市未知') AS city_name
         FROM website_analytics_events e
         INNER JOIN website_analytics_visitors v ON v.visitor_hash = e.visitor_hash
         WHERE e.${eventWhere}
           AND v.geo_status = 'resolved'
           AND v.country_code IS NOT NULL
           AND v.country_name IS NOT NULL
         GROUP BY v.country_code, v.country_name, COALESCE(NULLIF(v.region_name, ''), ''),
                  COALESCE(NULLIF(v.city_name, ''), '城市未知')
       ) AS geo_groups`,
      eventParams
    ),
  ]);

  const [referrerRows, geoRows] = await Promise.all([
    pool.execute(
      `SELECT referrer_domain AS domain,
              COUNT(*) AS pv, COUNT(DISTINCT visitor_hash) AS uv
       FROM website_analytics_events WHERE ${eventWhere}
       GROUP BY referrer_domain ORDER BY pv DESC, domain
       ${referrerPagination}`,
      eventParams
    ),
    pool.execute(
      `SELECT v.country_code AS countryCode, v.country_name AS country,
              COALESCE(NULLIF(v.region_name, ''), '') AS region,
              COALESCE(NULLIF(v.city_name, ''), '城市未知') AS city,
              COUNT(*) AS pv, COUNT(DISTINCT e.visitor_hash) AS uv
       FROM website_analytics_events e
       INNER JOIN website_analytics_visitors v ON v.visitor_hash = e.visitor_hash
       WHERE e.${eventWhere}
         AND v.geo_status = 'resolved'
         AND v.country_code IS NOT NULL
         AND v.country_name IS NOT NULL
       GROUP BY v.country_code, v.country_name, COALESCE(NULLIF(v.region_name, ''), ''),
                COALESCE(NULLIF(v.city_name, ''), '城市未知')
       ORDER BY pv DESC, country, region, city
       ${geoPagination}`,
      eventParams
    ),
  ]);

  return {
    from,
    to,
    path: pagePath,
    referrers: {
      page: referrerPage,
      pageSize: referrerPageSize,
      total: Number(referrerTotals[0][0]?.total || 0),
      items: referrerRows[0].map(row => ({ domain: row.domain || '', pv: Number(row.pv), uv: Number(row.uv) })),
    },
    geographies: {
      page: geoPage,
      pageSize: geoPageSize,
      total: Number(geoTotals[0][0]?.total || 0),
      items: geoRows[0].map(row => ({
        countryCode: row.countryCode,
        country: row.country,
        region: row.region,
        city: row.city,
        pv: Number(row.pv),
        uv: Number(row.uv),
      })),
    },
  };
}

async function getIpSummary(from, to, page = 1, pageSize = 20) {
  await ensureSchema();
  const pool = database.getPool();
  const [fromSql, toSql] = localDateUtcBounds(from, to);
  const where = 'e.occurred_at >= ? AND e.occurred_at < ? AND e.visitor_hash IS NOT NULL';
  const [totalRows] = await pool.execute(
    'SELECT COUNT(DISTINCT e.visitor_hash) AS total FROM website_analytics_events e WHERE ' + where,
    [fromSql, toSql]
  );
  const [rows] = await pool.execute(
    `SELECT HEX(e.visitor_hash) AS visitorKey, v.ip_address AS ip,
            v.country_code AS countryCode, v.country_name AS country,
            v.region_name AS region, v.city_name AS city,
            COALESCE(v.geo_status, 'pending') AS geoStatus,
            COUNT(*) AS pv, MAX(e.occurred_at) AS lastVisit
     FROM website_analytics_events e
     LEFT JOIN website_analytics_visitors v ON v.visitor_hash = e.visitor_hash
     WHERE ${where}
     GROUP BY e.visitor_hash, v.ip_address, v.country_code, v.country_name,
              v.region_name, v.city_name, v.geo_status
     ORDER BY pv DESC, lastVisit DESC, ip
     ${paginationClause(page, pageSize)}`,
    [fromSql, toSql]
  );
  return {
    from,
    to,
    page,
    pageSize,
    total: Number(totalRows[0]?.total || 0),
    items: rows.map(row => ({
      visitorKey: row.visitorKey,
      ip: row.ip || '',
      countryCode: row.countryCode || '',
      country: row.country || '',
      region: row.region || '',
      city: row.city || '',
      geoStatus: row.geoStatus,
      pv: Number(row.pv),
      lastVisit: row.lastVisit,
    })),
  };
}

async function lookupGeoIpNow(visitorKey) {
  await ensureSchema();
  return dbipEnrichment.lookupNow(visitorKey);
}

module.exports = {
  getAccessLogPath,
  parseCombinedLine,
  parseNginxTime,
  collectNewVisitorHashes,
  validateCombinedLogFiles,
  combinedLogHasHostField,
  activeLogHasHostField,
  ensureSchema,
  startCollector,
  stopCollector,
  importHistory,
  backfillVisitorIps,
  getSummary,
  getPagePaths,
  getPagePathSources,
  getIpSummary,
  lookupGeoIpNow,
};
