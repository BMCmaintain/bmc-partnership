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
    ['find-a-tender', 'nepo-open', 'pagabo-framework'].includes(source.id) && /^\d{6}-\d{4}$/.test(release.id || '') ? `https://www.find-tender.service.gov.uk/Notice/${release.id}` : '',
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

async function collectPackages(url) {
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
  const lookback = source.type === 'nepo-via-find-a-tender' ? 30 : 7;
  const from = new Date(now.getTime() - lookback * 86400000).toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);
  let objects;
  if (['contracts-finder', 'find-a-tender', 'nepo-via-find-a-tender'].includes(source.type)) {
    const url = new URL(source.url);
    if (source.type === 'contracts-finder') {
      url.search = new URLSearchParams({ publishedFrom: from, publishedTo: today, stages: 'tender', limit: '100' });
    } else {
      url.search = new URLSearchParams({ updatedFrom: from + 'T00:00:00', updatedTo: today + 'T23:59:59', stages: 'tender', limit: '100' });
    }
    objects = await collectPackages(url);
    if (source.type === 'nepo-via-find-a-tender') objects = objects.filter(isOnNepoOpen);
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
    if (source.type === 'watched-framework') n.watchedFramework = true;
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
for (const { source, tenders, status } of results) {
  all.push(...tenders);
  sourceStatus.push({ id: source.id, name: source.name, status, checkedAt: now.toISOString() });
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
for (const t of all.map(scoreTender)) {
  const key = t.url || `${t.source}|${t.title}|${t.buyer}`;
  const previous = seen.get(key);
  if (!previous || (!t.stale && t.watchedFramework && !previous.watchedFramework) ||
      (!t.stale && previous.stale) ||
      (Boolean(t.stale) === Boolean(previous.stale) && !previous.watchedFramework && (t.score > previous.score ||
      (t.score === previous.score && t.sourceId === 'nepo-open')))) seen.set(key, t);
}

const tenders = [...seen.values()]
  .filter(t => t.watchedFramework || t.score >= (config.minimumScore ?? 45))
  .filter(t => t.watchedFramework || !config.minimumValue || !t.value || t.value >= config.minimumValue)
  .sort((a, b) => Number(Boolean(b.watchedFramework)) - Number(Boolean(a.watchedFramework)) || b.score - a.score || String(a.deadline).localeCompare(String(b.deadline)));

const output = { generatedAt: now.toISOString(), partial: failedSources.size > 0, count: tenders.length, sourceStatus, tenders };
await fs.mkdir(path.join(ROOT, 'data'), { recursive: true });
await fs.writeFile(outputPath, JSON.stringify(output, null, 2) + '\n');
console.log(`BMC Tender Watch: ${tenders.length} relevant opportunities retained from ${all.length} candidate notices.`);
