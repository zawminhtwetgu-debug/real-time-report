// server.js
// Real-time WO Dashboard — Express + SSE server with Partner BI enrichment
// Run with: node server.js
// Dashboard at: http://localhost:3000

const express = require('express');
const path = require('path');
const fs = require('fs');
const XLSX = require('xlsx');
const { login } = require('./auth');
const { validateToken, getWoList } = require('./wo-client');
const db = require('./db');
const basicAuth = require('express-basic-auth');
require('dotenv').config();

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
const REFRESH_INTERVAL_MS = parseInt(process.env.REFRESH_INTERVAL || '60000', 10); // 1 min

// ── CORS for cloud deployments (Render, tunnels) ─────────────────────────
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Site Assign Mapping (XLSX) ──────────────────────────────────────────
let siteMapping = new Map(); // stationCode → { partner, township, vmy, zone, teamName, contact }
let vmyToPartner = new Map(); // vmYCode (lowercase) → partner

function loadMapping() {
  const filePath = path.join(__dirname, 'Site Assign Mapping.xlsx');
  try {
    const wb = XLSX.readFile(filePath);
    const ws = wb.Sheets[wb.SheetNames[0]];
    const data = XLSX.utils.sheet_to_json(ws, { defval: '' });
    for (const row of data) {
      const siteCode = String(row['Site Code'] || '').trim();
      if (siteCode) {
        const partner = String(row['Partner'] || '').trim();
        const vmy = String(row['VMY'] || '').trim();
        siteMapping.set(siteCode, {
          partner,
          township: String(row['Township'] || '').trim(),
          vmy,
          gnocAssign: String(row['GNOC Assign'] || '').trim(),
          controller: String(row['Controller'] || '').trim(),
          zone: String(row['Zone'] || '').trim(),
          teamName: String(row['Team Name'] || '').trim(),
          contact: String(row['Contact'] || '').trim(),
        });
        // Also index by VMY code (lowercase) → partner
        if (vmy) {
          vmyToPartner.set(vmy.toLowerCase(), partner);
        }
      }
    }
    console.log(`[mapping] Loaded ${siteMapping.size} site codes + ${vmyToPartner.size} VMY codes from XLSX`);
  } catch (err) {
    console.error('[mapping] Failed to load XLSX:', err.message);
  }
}

loadMapping();

// ── KPI DAX & Ticket Status ────────────────────────────────────────────
function computeKPI(remainTime) {
  if (remainTime == null || remainTime === '') return 'Unknown';
  const rt = Number(remainTime);
  if (isNaN(rt)) return 'Unknown';
  if (rt <= -240) return 'Over 10 Days';
  if (rt <= -168) return 'Over 7 Days';
  if (rt <= -120) return 'Over 5 Days';
  if (rt <= -72) return 'Over 3 Days';
  if (rt <= -48) return 'Over 2 Days';
  if (rt < 0) return 'Over 1 Day';
  return 'Indue';
}

function computeTicketStatus(statusName) {
  const s = (statusName || '').toLowerCase();
  if (s.includes('reject')) return 'Rejected';
  if (s === 'close' || s === 'closed ft' || s.includes('close')) return 'Completed';
  return 'Pending'; // FT completed, FT assigned, FT Inprocessing, Wait CD receive, CD received all → Pending
}

function enrichRecord(r) {
  const stationCode = (r.stationCode || '').trim();
  const mapping = siteMapping.get(stationCode) || {};

  // Compute remainTime from endTime if the API didn't provide it
  let remainTime = r.remainTime;
  if (remainTime == null && r.endTime) {
    const end = new Date(r.endTime);
    const now = new Date();
    remainTime = (end - now) / (1000 * 60 * 60);
  }

  // Resolve Partner: 1st by siteCode, then by ftName → VMY mapping
  let partner = mapping.partner || '';
  if (!partner) {
    const ftName = (r.ftName || '').trim().toLowerCase();
    partner = vmyToPartner.get(ftName) || 'Unknown';
  }

  const enriched = {
    ...r,
    partner,
    township: mapping.township || '',
    teamName: mapping.teamName || '',
    remainTime,
    kpi: computeKPI(remainTime),
    ticketStatus: computeTicketStatus(r.statusName),
  };
  delete enriched.zone;
  return enriched;
}

// ── In-memory state ──────────────────────────────────────────────────────
let state = {
  records: [],
  total: 0,
  lastUpdated: null,
  isRefreshing: false,
  error: null,
  refreshCount: 0,
};

// ── SSE (Server-Sent Events) clients ─────────────────────────────────────
const sseClients = new Set();

function broadcast(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(msg);
    } catch {
      sseClients.delete(client);
    }
  }
}

// ── Summary helpers ──────────────────────────────────────────────────────
// Myanmar timezone conversion helper: extract local date from ISO "2026-07-22T18:26:18.000+0000"
function toMyanmarDateStr(isoStr) {
  const m = isoStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  const utcMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const localMs = utcMs + 6.5 * 60 * 60 * 1000; // UTC+6:30
  const d = new Date(localMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
function getTodayStr() {
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
function getYesterdayStr() {
  const pad = (n) => String(n).padStart(2, '0');
  const y = new Date();
  y.setDate(y.getDate() - 1);
  return `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;
}
function getCurrentMonthStr() {
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
}
function getPrevMonthStr() {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

function getClosedCounts(records) {
  const todayStr = getTodayStr();
  const yesterdayStr = getYesterdayStr();
  const currMonthStr = getCurrentMonthStr();
  const prevMonthStr = getPrevMonthStr();
  let closedToday = 0, closedYesterday = 0, closedThisMonth = 0, closedPrevMonth = 0;
  for (const r of records) {
    if (r.statusName !== 'Close' && r.statusName !== 'FT completed') continue;
    const d = r.finishTime || r.createDate;
    if (!d) continue;
    const localDateStr = toMyanmarDateStr(d);
    if (!localDateStr) continue;
    if (localDateStr === todayStr) closedToday++;
    else if (localDateStr === yesterdayStr) closedYesterday++;
    // Month counting
    const monthPrefix = localDateStr.slice(0, 7);
    if (monthPrefix === currMonthStr) closedThisMonth++;
    else if (monthPrefix === prevMonthStr) closedPrevMonth++;
  }
  return { closedToday, closedYesterday, closedThisMonth, closedPrevMonth };
}

function getSummary(records) {
  const byStatus = {};
  const byPriority = {};
  const byType = {};
  const byKpi = {};
  const bySystem = {};
  const byPartner = {};
  const byTicketStatus = {};

  for (const r of records) {
    const s = r.statusName || 'Unknown';
    byStatus[s] = (byStatus[s] || 0) + 1;

    const p = r.priorityName || 'Unknown';
    byPriority[p] = (byPriority[p] || 0) + 1;

    const t = r.woTypeName || r.woType || 'Unknown';
    byType[t] = (byType[t] || 0) + 1;

    const k = r.kpi || 'Unknown';
    byKpi[k] = (byKpi[k] || 0) + 1;

    const sys = r.woSystem || 'Unknown';
    bySystem[sys] = (bySystem[sys] || 0) + 1;

    const partner = r.partner || 'Unknown';
    byPartner[partner] = (byPartner[partner] || 0) + 1;

    const ts = r.ticketStatus || 'Unknown';
    byTicketStatus[ts] = (byTicketStatus[ts] || 0) + 1;
  }

  const { closedToday, closedYesterday } = getClosedCounts(records);
  return { byStatus, byPriority, byType, byKpi, bySystem, byPartner, byTicketStatus, closedToday, closedYesterday };
}

function getUniqueStatuses(records) {
  const set = new Set();
  for (const r of records) {
    if (r.statusName) set.add(r.statusName);
  }
  return [...set].sort();
}

// ── Frequency Table (Partner × KPI) ─────────────────────────────────────
function getFrequencyTable(records) {
  const freq = {}; // { partner: { kpi: count, total: count } }
  const kpiLabels = new Set();
  const todayStr = getTodayStr();
  const yesterdayStr = getYesterdayStr();

  for (const r of records) {
    const partner = r.partner || 'Unknown';
    const kpi = r.kpi || 'Unknown';
    if (!freq[partner]) freq[partner] = {};
    freq[partner][kpi] = (freq[partner][kpi] || 0) + 1;
    freq[partner]._total = (freq[partner]._total || 0) + 1;
    kpiLabels.add(kpi);

    // Count closed today/yesterday per partner using finishTime (Myanmar TZ)
    if ((r.statusName === 'Close' || r.statusName === 'FT completed') && r.finishTime && r.finishTime !== '') {
      const d = r.finishTime;
      if (d) {
        const localDateStr = toMyanmarDateStr(d);
        if (localDateStr === todayStr) freq[partner]._closedToday = (freq[partner]._closedToday || 0) + 1;
        else if (localDateStr === yesterdayStr) freq[partner]._closedYesterday = (freq[partner]._closedYesterday || 0) + 1;
      }
    }
  }

  const sortedPartners = Object.keys(freq).sort((a, b) => (freq[b]._total || 0) - (freq[a]._total || 0));
  const sortedKpis = [...kpiLabels].sort((a, b) => {
    // Custom sort: Indue first, then Over 1 Day, Over 2 Days, etc.
    const order = ['Indue', 'Over 1 Day', 'Over 2 Days', 'Over 3 Days', 'Over 5 Days', 'Over 7 Days', 'Over 10 Days', 'Unknown'];
    return order.indexOf(a) - order.indexOf(b);
  });

  return { partners: sortedPartners, kpis: sortedKpis, data: freq };
}

// ── Township × KPI Data ──────────────────────────────────────────────────
function getTownshipKpiData(records, filterByRecords) {
  const freq = {}; // { township: { kpi: count, _total: count } }
  const kpiLabels = new Set();
  const townLabels = new Set();
  const todayStr = getTodayStr();
  const yesterdayStr = getYesterdayStr();

  // If filterByRecords is provided, only consider townships present in filtered data
  let allowedTowns = null;
  let hasUnknownTownship = false;
  if (filterByRecords) {
    allowedTowns = new Set();
    for (const r of filterByRecords) {
      if (r.township) allowedTowns.add(r.township);
      else hasUnknownTownship = true;
    }
    if (hasUnknownTownship) allowedTowns.add('Unknown');
  }

  for (const r of records) {
    const town = r.township || 'Unknown';
    if (allowedTowns && !allowedTowns.has(town)) continue;
    const kpi = r.kpi || 'Unknown';
    if (!freq[town]) freq[town] = {};
    freq[town][kpi] = (freq[town][kpi] || 0) + 1;
    freq[town]._total = (freq[town]._total || 0) + 1;
    kpiLabels.add(kpi);
    townLabels.add(town);

    // Count closed today/yesterday per township using finishTime (Myanmar TZ)
    if ((r.statusName === 'Close' || r.statusName === 'FT completed') && r.finishTime && r.finishTime !== '') {
      const d = r.finishTime;
      if (d) {
        const localDateStr = toMyanmarDateStr(d);
        if (localDateStr === todayStr) freq[town]._closedToday = (freq[town]._closedToday || 0) + 1;
        else if (localDateStr === yesterdayStr) freq[town]._closedYesterday = (freq[town]._closedYesterday || 0) + 1;
      }
    }
  }

  // When computing overall data (filterByRecords is set), only keep closed counts — not KPI totals
  // This ensures the Township table's "Total" column reflects filtered data only
  if (filterByRecords) {
    for (const town of Object.keys(freq)) {
      const closedToday = freq[town]._closedToday || 0;
      const closedYesterday = freq[town]._closedYesterday || 0;
      // Clear everything, keep only closed counts
      for (const key of Object.keys(freq[town])) {
        if (key !== '_closedToday' && key !== '_closedYesterday') delete freq[town][key];
      }
      freq[town]._closedToday = closedToday;
      freq[town]._closedYesterday = closedYesterday;
    }
  }

  const sortedKpis = [...kpiLabels].sort((a, b) => {
    const order = ['Indue', 'Over 1 Day', 'Over 2 Days', 'Over 3 Days', 'Over 5 Days', 'Over 7 Days', 'Over 10 Days', 'Unknown'];
    return order.indexOf(a) - order.indexOf(b);
  });

  // Sort townships by total descending, take top 15
  const sortedTowns = [...townLabels].sort((a, b) => (freq[b]._total || 0) - (freq[a]._total || 0));

  return { townships: sortedTowns, kpis: sortedKpis, data: freq };
}

// ── Township × Ticket Status Data ──────────────────────────────────────────
function getTownshipTicketData(records) {
  const freq = {}; // { township: { ticketStatus: count, _total: count } }
  const tsLabels = new Set();
  const townLabels = new Set();

  for (const r of records) {
    const town = r.township || 'Unknown';
    const ts = r.ticketStatus || 'Unknown';
    if (!freq[town]) freq[town] = {};
    freq[town][ts] = (freq[town][ts] || 0) + 1;
    freq[town]._total = (freq[town]._total || 0) + 1;
    tsLabels.add(ts);
    townLabels.add(town);
  }

  const sortedTs = [...tsLabels].sort();
  const sortedTowns = [...townLabels].sort((a, b) => (freq[b]._total || 0) - (freq[a]._total || 0));

  return { townships: sortedTowns, ticketStatuses: sortedTs, data: freq };
}

function getTopSites(records) {
  const freq = {};
  for (const r of records) {
    const site = r.stationCode || 'Unknown';
    freq[site] = (freq[site] || 0) + 1;
  }
  const sorted = Object.entries(freq)
    .map(([site_id, cnt]) => ({ site_id, cnt }))
    .sort((a, b) => b.cnt - a.cnt);
  return sorted.slice(0, 200);
}

function getTopTeams(records) {
  const freq = {};
  for (const r of records) {
    const team = r.teamName || 'Unknown';
    freq[team] = (freq[team] || 0) + 1;
  }
  const sorted = Object.entries(freq)
    .map(([team_name, cnt]) => ({ team_name, cnt }))
    .sort((a, b) => b.cnt - a.cnt);
  return sorted.slice(0, 200);
}

// ── Data refresh ─────────────────────────────────────────────────────────
async function refreshData() {
  if (state.isRefreshing) {
    console.log('[refresh] Already in progress, skipping.');
    return;
  }

  state.isRefreshing = true;
  state.error = null;
  broadcast({ type: 'refreshing', isRefreshing: true });

  try {
    console.log('[refresh] === Login ===');
    const { ticket, client } = await login();
    console.log('[refresh] Ticket:', ticket);

    console.log('[refresh] === Validate token ===');
    const { data: tokenInfo, authHeader } = await validateToken(client, ticket);

    const userId =
      tokenInfo?.userId ||
      tokenInfo?.data?.userId ||
      tokenInfo?.user?.id ||
      process.env.MBCCS_USER_ID;

    if (!userId) {
      throw new Error(
        'Could not determine userId from token response or .env (MBCCS_USER_ID).'
      );
    }

    console.log(`[refresh] === Fetch WO records (2-batch) ===`);

    const pageSize = 500;
    let allRecords = [];

    // ── Batch A: Pending only (SPM system only) ─────────────────────────
    console.log('[fetch] Batch A: statusSearchWeb=-1 + woSystem=SPM → filter Pending...');
    let page = 1;
    let tempRecords = [];
    while (true) {
      const data = await getWoList(client, {
        ticket, userId, authHeader, page, pageSize,
        overrides: { statusSearchWeb: '-1', woSystem: 'SPM' },
      });
      if (!data?.data?.length) break;
      tempRecords = tempRecords.concat(data.data);
      if (data.data.length < pageSize) break;
      page++;
    }
    console.log(`[fetch] Batch A raw: ${tempRecords.length} records`);

    // Filter to Pending only
    for (const r of tempRecords) {
      const ts = computeTicketStatus(r.statusName);
      if (ts === 'Pending') {
        allRecords.push(enrichRecord(r));
      }
    }
    console.log(`[fetch] Batch A done: ${allRecords.length} pending records`);

    // ── Batch B: Completed Today & Yesterday (SPM system only) ─────────
    const now = new Date();
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const yesterdayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
    const tomorrowStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

    console.log('[fetch] Batch B: completeTimeFrom=yesterday 00:00 UTC → tomorrow 00:00 UTC (SPM only)...');
    page = 1;
    while (true) {
      const data = await getWoList(client, {
        ticket, userId, authHeader, page, pageSize,
        overrides: {
          completeTimeFrom: yesterdayStart.toISOString(),
          completeTimeTo: tomorrowStart.toISOString(),
          woSystem: 'SPM',
        },
      });
      if (!data?.data?.length) break;
      allRecords = allRecords.concat(data.data.map(enrichRecord));
      if (data.data.length < pageSize) break;
      page++;
    }
    console.log(`[fetch] Batch B done: ${allRecords.length} total records`);

    // ── Save A+B to SQLite first (free memory before C) ──
    db.upsertRecords(allRecords);
    allRecords = []; // free memory
    console.log(`[upsert] A+B saved: ${db.countRecords()} records in DB`);

    // ── Batch C: Previous month closed records (one-time, weekly chunks) ──
    const historicalFlagPath = path.join(__dirname, 'historical_data_fetched.flag');
    if (!fs.existsSync(historicalFlagPath)) {
      console.log(`[fetch] Batch C: fetching records by createDate (startTime) range, filtering Close locally...`);

      // Use startTime (createDate) range to match source system's "Create Time" filter
      // Range: May 31 → July 31 to capture records created in June regardless of close time
      const rangeStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      rangeStart.setUTCDate(rangeStart.getUTCDate() - 1); // May 31 UTC
      const rangeEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)); // July 31
      let chunkStart = new Date(rangeStart);
      let totalClosed = 0;
      while (chunkStart < rangeEnd) {
        const chunkEnd = new Date(Math.min(chunkStart.getTime() + 7 * 24 * 60 * 60 * 1000, rangeEnd.getTime()));
        console.log(`[fetch] Batch C chunk: startTime ${chunkStart.toISOString().slice(0,10)} → ${chunkEnd.toISOString().slice(0,10)}`);
        page = 1;
        const chunkRecords = [];
        while (true) {
          const data = await getWoList(client, {
            ticket, userId, authHeader, page, pageSize,
            overrides: {
              startTimeFrom: chunkStart.toISOString(),
              startTimeTo: chunkEnd.toISOString(),
              woSystem: 'SPM',
            },
          });
          if (!data?.data?.length) break;
          const enriched = data.data.map(enrichRecord);
          for (const r of enriched) {
            if (r.statusName === 'Close' || r.statusName === 'FT completed') {
              chunkRecords.push(r);
            }
          }
          if (data.data.length < pageSize) break;
          page++;
        }
        if (chunkRecords.length > 0) {
          db.upsertRecords(chunkRecords);
          totalClosed += chunkRecords.length;
          console.log(`[fetch] Chunk done: ${chunkRecords.length} closed records (total so far: ${totalClosed})`);
        }
        chunkStart = chunkEnd;
      }
      fs.writeFileSync(historicalFlagPath, new Date().toISOString());
      console.log(`[fetch] Batch C done: ${totalClosed} closed records added (flag saved)`);
    }

    // Reload from SQLite — all records (not just Pending) so frequency tables
    // can correctly compute closed today/yesterday counts
    state.records = db.getAllRecords();
    state.total = state.records.length;
    state.lastUpdated = new Date().toISOString();
    state.refreshCount++;

    broadcast({
      type: 'update',
      total: state.total,
      lastUpdated: state.lastUpdated,
      refreshCount: state.refreshCount,
      summary: getSummary(state.records),
      statuses: getUniqueStatuses(state.records),
    });

    console.log(`[refresh] ✓ Retrieved ${state.total} records`);
  } catch (err) {
    state.error = err.message;
    console.error('[refresh] ✗', err.message);
    broadcast({ type: 'error', message: err.message });
  } finally {
    state.isRefreshing = false;
    broadcast({ type: 'refreshing', isRefreshing: false });
  }
}

// ── Routes ───────────────────────────────────────────────────────────────

/* SSE stream — clients connect here for live push */
app.get('/api/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  // Push current snapshot immediately
  res.write(
    `data: ${JSON.stringify({
      type: 'init',
      total: state.total,
      lastUpdated: state.lastUpdated,
      summary: getSummary(state.records),
      statuses: getUniqueStatuses(state.records),
      error: state.error,
      isRefreshing: state.isRefreshing,
    })}\n\n`
  );

  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

/* REST: paginated WO records with enriched columns & filters */
app.get('/api/wo', (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const pageSize = Math.min(100000, Math.max(10, parseInt(req.query.pageSize) || 50));
  const search = (req.query.search || '').trim().toLowerCase();
  const status = (req.query.status || '').trim();
  const partner = (req.query.partner || '').trim();
  const woSystem = (req.query.woSystem || '').trim();
  const kpi = (req.query.kpi || '').trim();
  const ticketStatus = (req.query.ticketStatus || '').trim();
  const closedDate = (req.query.closedDate || '').trim();
  const site = (req.query.site || '').trim();
  const township = (req.query.township || '').trim();

  let filtered = state.records;

  if (search) {
    filtered = filtered.filter(
      (r) =>
        (r.woCode || '').toLowerCase().includes(search) ||
        (r.woContent || '').toLowerCase().includes(search) ||
        (r.accountIsdn || '').toLowerCase().includes(search) ||
        (r.ftName || '').toLowerCase().includes(search) ||
        (r.ftComment || '').toLowerCase().includes(search) ||
        (r.partner || '').toLowerCase().includes(search) ||
        (r.statusName || '').toLowerCase().includes(search) ||
        (r.kpi || '').toLowerCase().includes(search) ||
        (r.ticketStatus || '').toLowerCase().includes(search) ||
        (r.woSystem || '').toLowerCase().includes(search) ||
        (r.township || '').toLowerCase().includes(search) ||
        (r.teamName || '').toLowerCase().includes(search) ||
        (r.stationCode || '').toLowerCase().includes(search) ||
        (r.priorityName || '').toLowerCase().includes(search) ||
        (r.createDate || '').toLowerCase().includes(search)
    );
  }
  if (status) {
    filtered = filtered.filter((r) => (r.statusName || '') === status);
  }
  if (partner) {
    const partners = partner.split(',').filter(Boolean);
    filtered = filtered.filter((r) => partners.includes(r.partner || ''));
  }
  if (woSystem) {
    const systems = woSystem.split(',').filter(Boolean);
    filtered = filtered.filter((r) => systems.includes(r.woSystem || ''));
  }
  if (kpi) {
    const kpis = kpi.split(',').filter(Boolean);
    filtered = filtered.filter((r) => kpis.includes(r.kpi || ''));
  }
  if (ticketStatus) {
    const statuses = ticketStatus.split(',').filter(Boolean);
    filtered = filtered.filter((r) => statuses.includes(r.ticketStatus || ''));
  }
  if (closedDate) {
    const today = new Date();
    const targetDate = closedDate === 'today'
      ? today.toISOString().slice(0, 10)
      : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).toISOString().slice(0, 10);
    filtered = filtered.filter((r) => {
      if (r.statusName !== 'Close' && r.statusName !== 'FT completed') return false;
      const d = r.createDate;
      return d && d.startsWith(targetDate);
    });
  }
  if (site) {
    const sites = site.split(',').filter(Boolean);
    filtered = filtered.filter((r) => sites.includes(r.stationCode || ''));
  }
  if (township) {
    const townships = township.split(',').filter(Boolean);
    filtered = filtered.filter((r) => townships.includes(r.township || ''));
  }

  const total = filtered.length;
  const totalPages = Math.ceil(total / pageSize) || 1;
  const start = (page - 1) * pageSize;
  const data = filtered.slice(start, start + pageSize);

  res.json({
    total,
    page,
    pageSize,
    totalPages,
    data,
    lastUpdated: state.lastUpdated,
  });
});

/* REST: dashboard aggregated data (summary, frequency table) */
app.get('/api/dashboard', (req, res) => {
  const partner = (req.query.partner || '').trim();
  const woSystem = (req.query.woSystem || '').trim();
  const kpi = (req.query.kpi || '').trim();
  const ticketStatus = (req.query.ticketStatus || '').trim();
  const closedDate = (req.query.closedDate || '').trim();
  const site = (req.query.site || '').trim();
  const township = (req.query.township || '').trim();
  const search = (req.query.search || '').trim().toLowerCase();

  let filtered = state.records;
  // partnerFiltered is only for closed cards — only partner & search filters affect it
  let partnerFiltered = state.records;

  if (partner) {
    const partners = partner.split(',').filter(Boolean);
    const pf = (r) => partners.includes(r.partner || '');
    filtered = filtered.filter(pf);
    partnerFiltered = partnerFiltered.filter(pf);
  }
  if (woSystem) {
    const systems = woSystem.split(',').filter(Boolean);
    filtered = filtered.filter((r) => systems.includes(r.woSystem || ''));
  }
  if (kpi) {
    const kpis = kpi.split(',').filter(Boolean);
    filtered = filtered.filter((r) => kpis.includes(r.kpi || ''));
  }
  if (ticketStatus) {
    const statuses = ticketStatus.split(',').filter(Boolean);
    filtered = filtered.filter((r) => statuses.includes(r.ticketStatus || ''));
  }
  if (closedDate) {
    const today = new Date();
    const targetDate = closedDate === 'today'
      ? today.toISOString().slice(0, 10)
      : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).toISOString().slice(0, 10);
    filtered = filtered.filter((r) => {
      if (r.statusName !== 'Close' && r.statusName !== 'FT completed') return false;
      const d = r.createDate;
      return d && d.startsWith(targetDate);
    });
  }
  if (site) {
    const sites = site.split(',').filter(Boolean);
    filtered = filtered.filter((r) => sites.includes(r.stationCode || ''));
  }
  if (township) {
    const townships = township.split(',').filter(Boolean);
    filtered = filtered.filter((r) => townships.includes(r.township || ''));
  }
  if (search) {
    const lc = (s) => (s || '').toLowerCase();
    filtered = filtered.filter((r) =>
      lc(r.woCode).includes(search) ||
      lc(r.woContent).includes(search) ||
      lc(r.accountIsdn).includes(search) ||
      lc(r.ftName).includes(search) ||
      lc(r.ftComment).includes(search) ||
      lc(r.partner).includes(search) ||
      lc(r.statusName).includes(search) ||
      lc(r.kpi).includes(search) ||
      lc(r.ticketStatus).includes(search) ||
      lc(r.woSystem).includes(search) ||
      lc(r.township).includes(search) ||
      lc(r.teamName).includes(search) ||
      lc(r.stationCode).includes(search) ||
      lc(r.priorityName).includes(search) ||
      lc(r.createDate).includes(search)
    );
    // Also apply search to partnerFiltered so closed cards reflect search
    partnerFiltered = partnerFiltered.filter((r) =>
      lc(r.woCode).includes(search) ||
      lc(r.woContent).includes(search) ||
      lc(r.accountIsdn).includes(search) ||
      lc(r.ftName).includes(search) ||
      lc(r.ftComment).includes(search) ||
      lc(r.partner).includes(search) ||
      lc(r.statusName).includes(search) ||
      lc(r.kpi).includes(search) ||
      lc(r.ticketStatus).includes(search) ||
      lc(r.woSystem).includes(search) ||
      lc(r.township).includes(search) ||
      lc(r.teamName).includes(search) ||
      lc(r.stationCode).includes(search) ||
      lc(r.priorityName).includes(search) ||
      lc(r.createDate).includes(search)
    );
  }

  // pendingFiltered for cards — only Pending ticket status
  let pendingFiltered = filtered.filter(r => r.ticketStatus === 'Pending');

  // Build unique lists for filter dropdowns from all records (unfiltered)
  const allSites = [...new Set(state.records.map(r => r.stationCode).filter(Boolean))].sort();
  const allTownships = [...new Set(state.records.map(r => r.township).filter(Boolean))].sort();

  res.json({
    total: filtered.length,
    lastUpdated: state.lastUpdated,
    refreshCount: state.refreshCount,
    summary: getSummary(filtered), // for filter options (all statuses)
    cardSummary: getSummary(pendingFiltered), // cards only show Pending
    pendingSummary: getSummary(pendingFiltered), // for charts (Pending only)
    // Closed counts from in-memory filtered data (reflects ALL filters including search)
    filteredClosed: getClosedCounts(filtered),
    overallClosed: db.getClosedCountsSQL(),
    overallFrequency: getFrequencyTable(filtered), // for CT/CY from all records
    // overall township closed counts: only for townships present in filtered data
    overallTownshipKpi: getTownshipKpiData(filtered, pendingFiltered), // CT/CY from all records, limited to pending townships
    statuses: getUniqueStatuses(filtered),
    allSites,
    allTownships,
    frequency: getFrequencyTable(pendingFiltered),  // Pending only
    townshipKpi: getTownshipKpiData(pendingFiltered), // Pending only
    townshipTicket: getTownshipTicketData(pendingFiltered),
    topSites: getTopSites(pendingFiltered),
    topTeams: getTopTeams(pendingFiltered),
    error: state.error,
    isRefreshing: state.isRefreshing,
  });
});

/* REST: daily closed comparison (prev vs curr month, cumulative) */
app.get('/api/daily-comparison', (req, res) => {
  const partner = req.query.partner || '';
  const search = req.query.search || '';
  const partners = partner ? partner.split(',').filter(Boolean) : [];

  let records = state.records; // use in-memory filtered records

  // Apply filters (same as dashboard)
  if (partners.length) {
    records = records.filter(r => partners.includes(r.partner));
  }
  if (search) {
    const q = search.toLowerCase();
    records = records.filter(r =>
      (r.woCode && r.woCode.toLowerCase().includes(q)) ||
      (r.woContent && r.woContent.toLowerCase().includes(q)) ||
      (r.partner && r.partner.toLowerCase().includes(q)) ||
      (r.siteName && r.siteName.toLowerCase().includes(q)) ||
      (r.township && r.township.toLowerCase().includes(q))
    );
  }

  // Only closed records
  const closedRecords = records.filter(r =>
    r.statusName === 'Close' || r.statusName === 'FT completed'
  );

  const todayStr = getTodayStr();
  const currMonth = todayStr.slice(0, 7);
  const [cy, cm] = currMonth.split('-').map(Number);
  const prevMonth = cm === 1 ? (cy-1) + '-12' : cy + '-' + String(cm-1).padStart(2, '0');
  const daysInPrev = new Date(cy, cm - 1, 0).getDate();
  const daysInCurr = new Date(cy, cm, 0).getDate();
  const maxDays = Math.max(daysInPrev, daysInCurr);
  const todayDay = parseInt(todayStr.slice(8, 10), 10);

  // Count by finishTime (Myanmar TZ) — consistent with closed cards
  const prevCounts = {};
  const currCounts = {};
  for (let d = 1; d <= daysInPrev; d++) prevCounts[String(d).padStart(2,'0')] = 0;
  for (let d = 1; d <= daysInCurr; d++) currCounts[String(d).padStart(2,'0')] = 0;

  for (const r of closedRecords) {
    const d = r.finishTime || r.createDate;
    if (!d) continue;
    const localDate = toMyanmarDateStr(d);
    if (!localDate) continue;
    const day = localDate.slice(8, 10);
    const monthKey = localDate.slice(0, 7);
    if (monthKey === prevMonth && prevCounts[day] !== undefined) prevCounts[day]++;
    if (monthKey === currMonth && currCounts[day] !== undefined) currCounts[day]++;
  }

  // Build cumulative series
  const days = [];
  const prevCumulative = [];
  const currCumulative = [];
  let cumPrev = 0, cumCurr = 0;
  for (let d = 1; d <= maxDays; d++) {
    const key = String(d).padStart(2, '0');
    days.push(key);
    cumPrev += (prevCounts[key] || 0);
    if (d <= todayDay) cumCurr += (currCounts[key] || 0);
    prevCumulative.push(cumPrev);
    currCumulative.push(cumCurr);
  }

  res.json({ prevMonth, currMonth, days, prevCumulative, currCumulative });
});

/* REST: daily open/close counts (bar chart) */
app.get('/api/daily-open-close', (req, res) => {
  const partner = req.query.partner || '';
  const search = req.query.search || '';
  const partners = partner ? partner.split(',').filter(Boolean) : [];
  let records = state.records;

  if (partners.length) {
    records = records.filter(r => partners.includes(r.partner));
  }
  if (search) {
    const q = search.toLowerCase();
    records = records.filter(r =>
      (r.woCode && r.woCode.toLowerCase().includes(q)) ||
      (r.woContent && r.woContent.toLowerCase().includes(q)) ||
      (r.partner && r.partner.toLowerCase().includes(q)) ||
      (r.siteName && r.siteName.toLowerCase().includes(q)) ||
      (r.township && r.township.toLowerCase().includes(q))
    );
  }

  // Build current month date strings (1st → today, Myanmar TZ)
  const todayStr = getTodayStr(); // YYYY-MM-DD
  const currMonth = todayStr.slice(0, 7); // YYYY-MM
  const todayDay = parseInt(todayStr.slice(8, 10), 10);
  const [cy, cm] = currMonth.split('-').map(Number);
  const daysInMonth = new Date(cy, cm, 0).getDate();
  const days = [];
  const openMap = {};
  const closeMap = {};

  for (let d = 1; d <= todayDay; d++) {
    const dateStr = currMonth + '-' + String(d).padStart(2, '0');
    days.push(dateStr);
    openMap[dateStr] = 0;
    closeMap[dateStr] = 0;
  }

  for (const r of records) {
    const cd = toMyanmarDateStr(r.createDate);
    if (cd && openMap[cd] !== undefined) openMap[cd]++;
    if (r.statusName !== 'Close' && r.statusName !== 'FT completed') continue;
    const fd = toMyanmarDateStr(r.finishTime);
    if (fd && closeMap[fd] !== undefined) closeMap[fd]++;
  }

  res.json({
    days,
    openCounts: days.map(day => openMap[day]),
    closeCounts: days.map(day => closeMap[day]),
  });
});

/* REST: summary stats */
app.get('/api/stats', (req, res) => {
  res.json({
    total: state.total,
    lastUpdated: state.lastUpdated,
    refreshCount: state.refreshCount,
    summary: getSummary(state.records),
    statuses: getUniqueStatuses(state.records),
    error: state.error,
    isRefreshing: state.isRefreshing,
  });
});

/* POST: trigger a manual refresh */
app.post('/api/refresh', (_req, res) => {
  res.json({ status: 'triggered' });
  refreshData().catch((e) => console.error('[manual-refresh]', e.message));
});

/* ── Authentication ──────────────────────────────────────────────────── */
// Precedence: AUTH env var (JSON format) > individual AUTH_USER/AUTH_PASS env > hardcoded defaults
let AUTH_USERS = {
  'admin': 'admin123',
  'kyawthulin': 'ktl123',
  'soemoeaung': 'sma123',
  'naymyo': 'naymyo123',
  'CDC': 'cdc123'
};
if (process.env.AUTH_USER && process.env.AUTH_PASS) {
  AUTH_USERS = { [process.env.AUTH_USER]: process.env.AUTH_PASS };
}
try {
  if (process.env.AUTH_JSON) {
    AUTH_USERS = JSON.parse(process.env.AUTH_JSON);
  }
} catch {}
app.use(basicAuth({
  users: AUTH_USERS,
  challenge: true,
  realm: 'CNOC Dashboard',
  unauthorizedResponse: 'Access denied. Valid credentials required.'
}));

/* Serve static dashboard — no cache to force fresh load */
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// ── Startup ──────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('┌────────────────────────────────────────────────────────┐');
  console.log(`│  WO Dashboard (BI Enabled)  http://localhost:${PORT}  │`);
  console.log(`│  Auto-refresh every ${(REFRESH_INTERVAL_MS / 1000).toFixed(0)}s                 │`);
  console.log(`│  Mapping: ${siteMapping.size} site codes loaded              │`);
  console.log('└────────────────────────────────────────────────────────┘');

  // Load from SQLite first (instant if data exists)
  const existingCount = db.countRecords();
  if (existingCount > 0) {
    state.records = db.getAllRecords();
    state.total = state.records.length;
    state.lastUpdated = new Date().toISOString();
    state.refreshCount = 1;
    console.log(`[startup] Loaded ${state.total} records (closed counts from SQLite)`);
    broadcast({
      type: 'init',
      total: state.total,
      lastUpdated: state.lastUpdated,
      refreshCount: state.refreshCount,
      summary: getSummary(state.records),
      statuses: getUniqueStatuses(state.records),
    });
  } else {
    console.log('[startup] SQLite empty, will pull from API');
  }

  // Background refresh — always run to get latest data
  setTimeout(() => {
    refreshData().catch((e) => console.error('[startup] Initial load failed:', e.message));
  }, 1000);
  setInterval(refreshData, REFRESH_INTERVAL_MS);
});
