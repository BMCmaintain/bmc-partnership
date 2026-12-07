import fs from 'node:fs/promises';
import path from 'node:path';

import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config.json'), 'utf8'));
const now = new Date();
const cutoff = new Date(now.getTime() + (config.daysAhead || 120) * 86400000);

const clean = v => (v == null ? '' : String(v)).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const lower = v => clean(v).toLowerCase();
const arr = v => Array.isArray(v) ? v : v ? [v] : [];
const first = (...vals) => vals.find(v => v !== undefined && v !== null && String(v).trim() !== '') ?? '';

function walk(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) { for (const x of obj) walk(x, out); return out; }
  out.push(obj);
  for (const v of Object.values(obj)) if (v && typeof v === 'object') walk(v, out);
  return out;
}

function normaliseRelease(release, source) {
  const tender = release.tender || release;
  const buyer = release.buyer || arr(release.parties).find(p => arr(p.roles).includes('buyer')) || {};
  const value = tender.value || release.value || {};
  const period = tender.tenderPeriod || tender.contractPeriod || release.tenderPeriod || {};
  const items = arr(tender.items || release.items);
  const classifications = [tender.mainProcurementCategory, ...items.map(i => i.classification?.description), ...items.flatMap(i => arr(i.additionalClassifications).map(c => c.description))].filter(Boolean);
  const docs = arr(tender.documents || release.documents);
  const url = first(
    (['find-a-tender', 'nepo-open', 'nhs-atamis'].includes(source.id) || source.type === 'watched-framework') && /^\d{6}-\d{4}$/.test(release.id || '') ? `https://www.find-tender.service.gov.uk/Notice/${release.id}` : '',
    tender.documents?.find?.(d => d.url)?.url,
    docs.find(d => d.url)?.url,
    release.uri,
    release.url,
    release.id && source.id === 'contracts-finder' ? `https://www.contractsfinder.service.gov.uk/Notice/${release.id}` : ''
  );
  return {
    id: clean(first(release.ocid, release.id, tender.id, `${source.id}-${Math.random()}`)),
    source: source.name,
    sourceId: source.id,
    title: clean(first(tender.title, release.title, tender.description)).slice(0, 350),
    description: clean(first(tender.description, release.description, items.map(i => i.description).join(' '))).slice(0, 5000),
    buyer: clean(first(buyer.name, release.buyer?.name, tender.procuringEntity?.name)),
    location: clean(items.map(i => first(i.deliveryAddresses?.[0]?.region, i.deliveryLocation?.description, i.deliveryAddress?.region)).filter(Boolean).join(', ')),
    classifications: classifications.map(clean).filter(Boolean),
    value: Number(value.amount || value.value || 0) || 0,
    currency: clean(value.currency || 'GBP'),
    published: clean(first(release.date, release.publishedDate, tender.datePublished)),
    deadline: clean(first(period.endDate, tender.tenderPeriod?.endDate, tender.deadline, release.deadline)),
    url: clean(url)
  };
}

function looksLikeNotice(o) {
  return !!(o && typeof o === 'object' && (o.tender || o.ocid || (o.title && (o.description || o.value || o.buyer))));
}

function scoreTender(t) {
  const hay = lower([t.title, t.description, t.buyer, t.location, ...(t.classifications || [])].join(' '));
  let score = 0;
  const reasons = [];
  const matched = [];
  for (const kw of config.includeKeywords || []) {
    if (hay.includes(kw.toLowerCase())) { score += 7; matched.push(kw); }
  }
  for (const kw of config.priorityKeywords || []) {
    if (hay.includes(kw.toLowerCase())) { score += 12; reasons.push(`Priority match: ${kw}`); }
  }
  for (const kw of config.excludeKeywords || []) {
    if (hay.includes(kw.toLowerCase())) { score -= 35; reasons.push(`Excluded/poor fit: ${kw}`); }
  }
  for (const kw of config.buyerBoostKeywords || []) {
    if (lower(t.buyer).includes(kw.toLowerCase())) score += 4;
  }
  if (t.value >= 25000) score += 5;
  if (t.value >= 100000) score += 5;
  if (t.deadline) {
    const d = new Date(t.deadline);
    if (!Number.isNaN(d.getTime()) && d >= now && d <= cutoff) score += 5;
    if (!Number.isNaN(d.getTime()) && d < now) score -= 100;
  }
  score = Math.max(0, Math.min(100, score));
  const stars = score >= 80 ? 5 : score >= 65 ? 4 : score >= 50 ? 3 : score >= 35 ? 2 : 1;
  return { ...t, score, stars, matchedKeywords: [...new Set(matched)].slice(0, 12), reasons: reasons.slice(0, 8) };
}

async function fetchJson(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': 'BMC-Tender-Watch/1.0', accept: 'application/json' },
        signal: AbortSignal.timeout(20000)
      });
      if (attempt === 0 && [429, 502, 503, 504].includes(res.status)) {
        await res.body?.cancel();
      } else {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      }
    } catch (error) {
      if (attempt > 0 || !(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

const directPortalModules = {
  'yortender-public': { module: './bmc-yor.mjs', exportName: 'collectYortender', hosts: ['yortender.eu-supply.com', 'uk.eu-supply.com'] },
  'the-chest-public': { module: './bmc-chest.mjs', exportName: 'collectChest', hosts: ['procontract.due-north.com', 'www.the-chest.org.uk', 'the-chest.org.uk'] }
};

function readPortal(allowedHosts) {
  return async (value, options = {}) => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !allowedHosts.includes(url.hostname)) throw new Error('Unexpected portal address');
    const response = await fetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(14000),
      headers: { 'user-agent': 'BMC-Tender-Watch/1.0', accept: 'text/html,text/csv,application/json', ...options.headers }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  };
}

function normalisePortalRow(row, source) {
  let url;
  try { url = new URL(row.url); } catch { return null; }
  if (url.protocol !== 'https:' || !directPortalModules[source.type].hosts.includes(url.hostname)) return null;
  return {
    id: clean(row.id), source: source.name, sourceId: source.id,
    title: clean(row.title).slice(0, 350), description: clean(row.description).slice(0, 5000),
    buyer: clean(row.buyer), location: clean(row.location), value: Number(row.value) || 0,
    currency: clean(row.currency || 'GBP'), published: clean(row.published), deadline: clean(row.deadline),
    url: url.href, classifications: arr(row.classifications).map(clean).filter(Boolean)
  };
}

const packageRequests = new Map();
function collectPackages(url) {
  const key = url.href;
  if (!packageRequests.has(key)) packageRequests.set(key, readPackages(url));
  return packageRequests.get(key);
}

async function readPackages(url) {
  const releases = [];
  const origin = url.origin;
  const visited = new Set();
  for (let i = 0; url && i < 20; i++) {
    if (url.origin !== origin || visited.has(url.href)) throw new Error('Invalid pagination link');
    visited.add(url.href);
    const data = await fetchJson(url);
    if (!Array.isArray(data?.releases)) throw new Error('Unexpected OCDS response');
    releases.push(...data.releases);
    url = data.links?.next ? new URL(data.links.next, url) : null;
  }
  if (url) throw new Error('Pagination limit reached');
  return releases;
}

function isOnNepoOpen(release) {
  return /https?:\/\/(?:www\.)?open-uk\.org(?=[\/?#"'\s])/i.test(JSON.stringify(release));
}

function isOpenRelease(release) {
  const tender = release?.tender || release;
  if (/\b(?:consultants?|consultancy)\b/i.test(tender?.title || '')) return false;
  const deadline = Date.parse(tender?.tenderPeriod?.endDate || tender?.deadline || release?.deadline || '');
  return Boolean(tender) && (!tender.status || tender.status === 'active') &&
    Number.isFinite(deadline) && deadline >= now.getTime() && deadline <= cutoff.getTime();
}

async function collect(source) {
  if (!source.enabled) return { source, tenders: [], status: 'disabled' };
  if (Object.hasOwn(directPortalModules, source.type)) {
    const spec = directPortalModules[source.type];
    const parser = (await import(spec.module))[spec.exportName];
    const rows = await parser({ fetchText: readPortal(spec.hosts), url: source.url, now, maxDate: cutoff });
    if (!Array.isArray(rows)) throw new Error('Unexpected portal response');
    const open = rows.map(row => normalisePortalRow(row, source)).filter(row => row?.title && isOpenRelease(row));
    return { source, tenders: open, status: `ok (${rows.length} notices read; ${open.length} open)${rows.partialReason ? ' — partial: ' + rows.partialReason : ''}`, partial: Boolean(rows.partialReason) };
  }
  const lookback = ['nepo-via-find-a-tender', 'atamis-via-find-a-tender'].includes(source.type) ? 30 : 7;
  const from = new Date(now.getTime() - lookback * 86400000).toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);
  let objects;
  if (['contracts-finder', 'find-a-tender', 'nepo-via-find-a-tender', 'atamis-via-find-a-tender'].includes(source.type)) {
    const url = new URL(source.url);
    if (source.type === 'contracts-finder') {
      url.search = new URLSearchParams({ publishedFrom: from, publishedTo: today, stages: 'tender', limit: '100' });
    } else {
      url.search = new URLSearchParams({ updatedFrom: from + 'T00:00:00', updatedTo: today + 'T23:59:59', stages: 'tender', limit: '100' });
    }
    objects = await collectPackages(url);
    if (source.type === 'nepo-via-find-a-tender') objects = objects.filter(isOnNepoOpen);
    if (source.type === 'atamis-via-find-a-tender') {
      const { isAtamisRelease } = await import('./bmc-atamis.mjs');
      objects = objects.filter(isAtamisRelease);
    }
  } else if (source.type === 'watched-framework') {
    const out = await fetchJson(source.url);
    const record = out?.records?.find(record => record.ocid === source.ocid);
    if (!record?.compiledRelease?.tender || !Array.isArray(record.releases)) throw new Error('Unexpected framework record');
    const latestNotice = record.releases
      .filter(r => r.tag?.some(tag => tag === 'tender' || tag === 'tenderUpdate') && /^\d{6}-\d{4}$/.test(r.id || ''))
      .sort((a,b) => Date.parse(b.date) - Date.parse(a.date))[0];
    if (!latestNotice) throw new Error('No published tender notice in framework record');
    objects = [{ ...record.compiledRelease, id: latestNotice.id }];
  } else if (source.type === 'pcs') {
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const data = await fetchJson(`${source.url}?dateFrom=${mm}-${now.getUTCFullYear()}&noticeType=2&outputType=0`);
    if (!data || typeof data !== 'object') throw new Error('Unexpected portal response');
    objects = Array.isArray(data.releases) ? data.releases : walk(data).filter(o => o.tender || (!o.ocid && looksLikeNotice(o)));
  } else if (source.type === 'generic-feed' && source.url) {
    const data = await fetchJson(source.url);
    objects = Array.isArray(data.releases) ? data.releases : walk(data).filter(o => o.tender || (!o.ocid && looksLikeNotice(o)));
  } else {
    return { source, tenders: [], status: 'needs configuration' };
  }

  const noticesRead = objects.length;
  objects = objects.filter(isOpenRelease);
  const unique = new Map();
  for (const o of objects) {
    const n = normaliseRelease(o, source);
    if (source.type === 'watched-framework') {
      n.watchedFramework = true;
      if (source.watchNote) n.description = clean(source.watchNote) + ' ' + n.description;
    }
    if (!n.title) continue;
    const key = `${source.id}|${n.id}|${n.title}`;
    if (!unique.has(key)) unique.set(key, n);
  }
  return { source, tenders: [...unique.values()], status: `ok (${noticesRead} notices read; ${unique.size} open)` };
}

const all = [];
const sourceStatus = [];
const results = await Promise.all((config.sources || []).map(async source => {
  try { return await collect(source); }
  catch (err) { return { source, tenders: [], status: `error: ${err.message}` }; }
}));
for (const { source, tenders, status, partial } of results) {
  all.push(...tenders);
  sourceStatus.push({ id: source.id, name: source.name, status, ...(partial ? { partial: true } : {}), checkedAt: now.toISOString() });
  console.log(`${source.name}: ${status}`);
}
if (!sourceStatus.some(source => source.status.startsWith('ok ('))) {
  throw new Error('No live source completed; existing dashboard data has not been overwritten.');
}
const outputPath = path.join(ROOT, 'data/tenders.json');
let previous = {};
try { previous = JSON.parse(await fs.readFile(outputPath, 'utf8')); }
catch (err) { if (err.code !== 'ENOENT') throw err; }
const failedSources = new Set(sourceStatus.filter(s => s.status.startsWith('error:')).map(s => s.id));
const carried = (previous.tenders || []).filter(t => failedSources.has(t.sourceId) && Date.parse(t.deadline) >= now.getTime());
all.push(...carried.map(t => ({ ...t, stale: true })));

const seen = new Map();
const aliases = new Map();
for (const t of all.map(scoreTender)) {
  const squash = value => lower(value).replace(/[’']/g, '').replace(/[^a-z0-9]+/g,' ').trim();
  const title = squash(t.title).replace(/^(?:dn|c|q)\d+\s+/, '');
  const buyer = squash(t.buyer).replace(/\b(?:borough|city|county|metropolitan)\s+(?=council\b)/g,'');
  const closing = Date.parse(t.deadline);
  const semanticKey = title && buyer && Number.isFinite(closing) ? `${title}|${buyer}|${closing}` : '';
  const key = aliases.get(t.url) || aliases.get(semanticKey) || t.url || semanticKey || `${t.source}|${t.title}|${t.buyer}`;
  if (t.url) aliases.set(t.url, key);
  if (semanticKey) aliases.set(semanticKey, key);
  const previous = seen.get(key);
  if (!previous || (!t.stale && t.watchedFramework && !previous.watchedFramework) ||
      (!t.stale && previous.stale) ||
      (Boolean(t.stale) === Boolean(previous.stale) && !previous.watchedFramework && (t.score > previous.score ||
      (t.score === previous.score && ['nepo-open','yor-tender','nhs-atamis','the-chest'].includes(t.sourceId))))) seen.set(key, t);
}

const tenders = [...seen.values()]
  .filter(t => t.watchedFramework || t.score >= (config.minimumScore ?? 45))
  .filter(t => t.watchedFramework || !config.minimumValue || !t.value || t.value >= config.minimumValue)
  .sort((a, b) => Number(Boolean(b.watchedFramework)) - Number(Boolean(a.watchedFramework)) || b.score - a.score || String(a.deadline).localeCompare(String(b.deadline)));

const output = { generatedAt: now.toISOString(), partial: failedSources.size > 0 || sourceStatus.some(s => s.partial), count: tenders.length, sourceStatus, tenders };
await fs.mkdir(path.join(ROOT, 'data'), { recursive: true });
await fs.writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
console.log(`BMC Tender Watch: ${tenders.length} relevant opportunities retained from ${all.length} candidate notices.`);
