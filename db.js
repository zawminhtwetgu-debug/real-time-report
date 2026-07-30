// db.js — SQLite persistence using built-in node:sqlite
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

let db;

function getDB() {
  if (!db) {
    db = new DatabaseSync(path.join(__dirname, 'data.db'));
    db.exec('PRAGMA journal_mode = WAL');
    initSchema();
  }
  return db;
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_orders (
      woCode TEXT PRIMARY KEY,
      statusName TEXT,
      ticketStatus TEXT,
      partner TEXT,
      township TEXT,
      teamName TEXT,
      kpi TEXT,
      remainTime REAL,
      finishTime TEXT,
      createDate TEXT,
      lastUpdateTime TEXT,
      completedTime TEXT,
      woSystem TEXT,
      woType TEXT,
      priorityName TEXT,
      ftName TEXT,
      stationCode TEXT,
      endTime TEXT,
      siteName TEXT,
      address TEXT,
      phone TEXT,
      woContent TEXT,
      accountIsdn TEXT,
      ftComment TEXT,
      _data JSON NOT NULL
    )
  `);

  // Indexes for common filter columns
  const indexes = [
    'idx_wo_partner ON work_orders(partner)',
    'idx_wo_township ON work_orders(township)',
    'idx_wo_kpi ON work_orders(kpi)',
    'idx_wo_statusName ON work_orders(statusName)',
    'idx_wo_ticketStatus ON work_orders(ticketStatus)',
    'idx_wo_woSystem ON work_orders(woSystem)',
    'idx_wo_finishTime ON work_orders(finishTime)',
    'idx_wo_createDate ON work_orders(createDate)',
    'idx_wo_ftName ON work_orders(ftName)',
  ];
  for (const idx of indexes) {
    db.exec(`CREATE INDEX IF NOT EXISTS ${idx}`);
  }

  // Migration: add ftComment column if it doesn't exist (for existing DBs)
  try { db.exec(`ALTER TABLE work_orders ADD COLUMN ftComment TEXT`); } catch {}
}

function extractFields(r) {
  return {
    woCode: r.woCode || '',
    statusName: r.statusName || '',
    ticketStatus: r.ticketStatus || '',
    partner: r.partner || '',
    township: r.township || '',
    teamName: r.teamName || '',
    kpi: r.kpi || '',
    remainTime: r.remainTime != null ? r.remainTime : null,
    finishTime: r.finishTime || '',
    createDate: r.createDate || '',
    lastUpdateTime: r.lastUpdateTime || '',
    completedTime: r.completedTime || '',
    woSystem: r.woSystem || '',
    woType: (r.woTypeName || r.woType || '').toString(),
    priorityName: r.priorityName || '',
    ftName: r.ftName || '',
    stationCode: r.stationCode || '',
    endTime: r.endTime || '',
    siteName: r.siteName || '',
    address: r.address || '',
    phone: r.phone || '',
    woContent: r.woContent || '',
    accountIsdn: r.accountIsdn || '',
    ftComment: r.ftComment || '',
  };
}

function upsertRecords(records) {
  const _db = getDB();
  const cols = [
    'woCode', 'statusName', 'ticketStatus', 'partner', 'township',
    'teamName', 'kpi', 'remainTime', 'finishTime', 'createDate',
    'lastUpdateTime', 'completedTime', 'woSystem', 'woType',
    'priorityName', 'ftName', 'stationCode', 'endTime',
    'siteName', 'address', 'phone', 'woContent', 'accountIsdn', 'ftComment', '_data',
  ];
  const placeholders = cols.map(() => '?').join(',');
  const updateSet = cols.map((c) => `${c} = excluded.${c}`).join(', ');

  const sql = `INSERT INTO work_orders (${cols.join(',')})
    VALUES (${placeholders})
    ON CONFLICT(woCode) DO UPDATE SET ${updateSet}`;

  const stmt = _db.prepare(sql);
  for (const r of records) {
    const f = extractFields(r);
    const vals = cols.map((c) => {
      if (c === '_data') return JSON.stringify(r);
      return f[c] != null ? f[c] : null;
    });
    stmt.run(...vals);
  }
  return records.length;
}

function getAllRecords() {
  const rows = getDB().prepare(
    `SELECT woCode, statusName, ticketStatus, partner, township, teamName, kpi, remainTime, finishTime, createDate, lastUpdateTime, completedTime, woSystem, woType, priorityName, ftName, stationCode, endTime, siteName, address, phone, woContent, accountIsdn, ftComment FROM work_orders`
  ).all();
  return rows.map((r) => ({ ...r }));
}

function countRecords() {
  const row = getDB().prepare('SELECT COUNT(*) as cnt FROM work_orders').get();
  return row.cnt;
}

function getRecordsByFilter(filters) {
  // filters: { partner, woSystem, kpi, ticketStatus, closedDate, search }
  const clauses = [];
  const params = [];

  if (filters.partner) {
    const partners = filters.partner.split(',').filter(Boolean);
    clauses.push(`partner IN (${partners.map(() => '?').join(',')})`);
    params.push(...partners);
  }
  if (filters.woSystem) {
    const systems = filters.woSystem.split(',').filter(Boolean);
    clauses.push(`woSystem IN (${systems.map(() => '?').join(',')})`);
    params.push(...systems);
  }
  if (filters.kpi) {
    const kpis = filters.kpi.split(',').filter(Boolean);
    clauses.push(`kpi IN (${kpis.map(() => '?').join(',')})`);
    params.push(...kpis);
  }
  if (filters.ticketStatus) {
    const statuses = filters.ticketStatus.split(',').filter(Boolean);
    clauses.push(`ticketStatus IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
  }
  if (filters.closedDate) {
    const today = new Date();
    const targetDate = filters.closedDate === 'today'
      ? today.toISOString().slice(0, 10)
      : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).toISOString().slice(0, 10);
    clauses.push("(finishTime != '' AND finishTime LIKE ?)");
    params.push(targetDate + '%');
  }
  if (filters.search) {
    const s = `%${filters.search.toLowerCase()}%`;
    clauses.push('(LOWER(woCode) LIKE ? OR LOWER(woContent) LIKE ? OR LOWER(siteName) LIKE ? OR LOWER(address) LIKE ? OR LOWER(phone) LIKE ? OR LOWER(ftName) LIKE ?)');
    params.push(s, s, s, s, s, s);
  }

  let sql = 'SELECT _data FROM work_orders';
  if (clauses.length > 0) {
    sql += ' WHERE ' + clauses.join(' AND ');
  }

  const rows = getDB().prepare(sql).all(...params);
  return rows.map((r) => JSON.parse(r._data));
}

function getPartnerFilteredRecords(partner) {
  if (!partner) return getAllRecords();
  const partners = partner.split(',').filter(Boolean);
  const placeholders = partners.map(() => '?').join(',');
  const rows = getDB().prepare(`SELECT _data FROM work_orders WHERE partner IN (${placeholders})`).all(...partners);
  return rows.map((r) => JSON.parse(r._data));
}

/** Return only Pending records (ticketStatus = 'Pending') — lightweight */
function getPendingRecords() {
  const rows = getDB().prepare("SELECT _data FROM work_orders WHERE ticketStatus = 'Pending'").all();
  return rows.map((r) => JSON.parse(r._data));
}

/**
 * Compute closed counts from SQLite directly (no in-memory iteration).
 * Monthly period uses createDate (to match source system's "Create Time" filter).
 * Daily today/yesterday uses finishTime (actual close time).
 */
function getClosedCountsSQL() {
  const todayStr = getTodayStr();
  const yesterdayStr = getYesterdayStr();
  const currMonthStr = getCurrentMonthStr();
  const prevMonthStr = getPrevMonthStr();

  // finishTime is stored in UTC; Myanmar TZ conversion done via helper
  const rows = getDB().prepare(
    "SELECT createDate, finishTime FROM work_orders WHERE (statusName = 'Close' OR statusName = 'FT completed') AND finishTime IS NOT NULL AND finishTime != ''"
  ).all();

  let closedToday = 0, closedYesterday = 0, closedThisMonth = 0, closedPrevMonth = 0;
  for (const r of rows) {
    // ALL time periods use finishTime (Myanmar TZ)
    if (r.finishTime) {
      const ftStr = toMyanmarDateStr(r.finishTime);
      if (ftStr) {
        // Daily
        if (ftStr === todayStr) closedToday++;
        else if (ftStr === yesterdayStr) closedYesterday++;
        // Monthly
        const monthPrefix = ftStr.slice(0, 7);
        if (monthPrefix === currMonthStr) closedThisMonth++;
        else if (monthPrefix === prevMonthStr) closedPrevMonth++;
      }
    }
  }
  return { closedToday, closedYesterday, closedThisMonth, closedPrevMonth };
}

/** Get closed counts filtered by partner(s) from SQLite directly */
function getClosedCountsSQL_filtered(partners) {
  const todayStr = getTodayStr();
  const yesterdayStr = getYesterdayStr();
  const currMonthStr = getCurrentMonthStr();
  const prevMonthStr = getPrevMonthStr();

  if (!partners || !partners.length) return getClosedCountsSQL();
  const placeholders = partners.map(() => '?').join(',');
  const rows = getDB().prepare(
    `SELECT createDate, finishTime FROM work_orders WHERE (statusName = 'Close' OR statusName = 'FT completed') AND finishTime IS NOT NULL AND finishTime != '' AND partner IN (${placeholders})`
  ).all(...partners);

  let closedToday = 0, closedYesterday = 0, closedThisMonth = 0, closedPrevMonth = 0;
  for (const r of rows) {
    // ALL time periods use finishTime (Myanmar TZ)
    if (r.finishTime) {
      const ftStr = toMyanmarDateStr(r.finishTime);
      if (ftStr) {
        // Daily
        if (ftStr === todayStr) closedToday++;
        else if (ftStr === yesterdayStr) closedYesterday++;
        // Monthly
        const monthPrefix = ftStr.slice(0, 7);
        if (monthPrefix === currMonthStr) closedThisMonth++;
        else if (monthPrefix === prevMonthStr) closedPrevMonth++;
      }
    }
  }
  return { closedToday, closedYesterday, closedThisMonth, closedPrevMonth };
}

// Helper: Myanmar date string helpers (shared with server.js logic)
function toMyanmarDateStr(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return '';
  const mm = new Date(d.getTime() + 6.5 * 60 * 60 * 1000);
  const y = mm.getUTCFullYear();
  const m = String(mm.getUTCMonth() + 1).padStart(2, '0');
  const day = String(mm.getUTCDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}
function getTodayStr() {
  const now = new Date();
  const mm = new Date(now.getTime() + 6.5 * 60 * 60 * 1000);
  return mm.getUTCFullYear() + '-' + String(mm.getUTCMonth()+1).padStart(2,'0') + '-' + String(mm.getUTCDate()).padStart(2,'0');
}
function getYesterdayStr() {
  const now = new Date(Date.now() - 86400000);
  const mm = new Date(now.getTime() + 6.5 * 60 * 60 * 1000);
  return mm.getUTCFullYear() + '-' + String(mm.getUTCMonth()+1).padStart(2,'0') + '-' + String(mm.getUTCDate()).padStart(2,'0');
}
function getCurrentMonthStr() {
  const now = new Date();
  const mm = new Date(now.getTime() + 6.5 * 60 * 60 * 1000);
  return mm.getUTCFullYear() + '-' + String(mm.getUTCMonth()+1).padStart(2,'0');
}
function getPrevMonthStr() {
  const now = new Date();
  let m = now.getMonth() + 1 - 1; // previous
  let y = now.getFullYear();
  if (m === 0) { m = 12; y--; }
  return y + '-' + String(m).padStart(2,'0');
}

/** Get daily closed comparison data (current month vs previous month, cumulative)
 *  Current month only shows data up to today's date (Myanmar TZ)
 */
function getDailyComparison(partners) {
  const currMonth = getCurrentMonthStr();  // e.g. '2026-07'
  const prevMonth = getPrevMonthStr();     // e.g. '2026-06'

  // Determine number of days in each month
  const [cy, cm] = currMonth.split('-').map(Number);
  const [py, pm] = prevMonth.split('-').map(Number);
  const daysInCurr = new Date(cy, cm, 0).getDate();
  const daysInPrev = new Date(py, pm, 0).getDate();
  const maxDays = Math.max(daysInCurr, daysInPrev);

  // Today's date in Myanmar TZ - current month only shows up to today
  const todayStr = getTodayStr();  // Myanmar TZ
  const todayDay = parseInt(todayStr.slice(8, 10), 10);
  const todayMonth = todayStr.slice(0, 7);
  const currMonthMaxDay = (todayMonth === currMonth) ? todayDay : daysInCurr;

  // Build WHERE clause with wide enough range to capture date-boundary records
  // (e.g. May 31 18:30 UTC = June 1 MMT — start from previous month to catch these)
  const [y, m] = prevMonth.split('-').map(Number);
  const startMonth = m === 1 ? (y-1) + '-12' : y + '-' + String(m-1).padStart(2,'0');
  let sql = `SELECT createDate FROM work_orders WHERE (statusName = 'Close' OR statusName = 'FT completed') AND finishTime IS NOT NULL AND finishTime != '' AND createDate >= ?`;
  const params = [startMonth + '-01'];

  if (partners && partners.length) {
    const placeholders = partners.map(() => '?').join(',');
    sql += ` AND partner IN (${placeholders})`;
    params.push(...partners);
  }

  const rows = getDB().prepare(sql).all(...params);

  // Count by date (Myanmar TZ)
  const prevCounts = {};
  const currCounts = {};
  for (let d = 1; d <= daysInPrev; d++) {
    const key = String(d).padStart(2, '0');
    prevCounts[key] = 0;
  }
  for (let d = 1; d <= daysInCurr; d++) {
    const key = String(d).padStart(2, '0');
    currCounts[key] = 0;
  }

  for (const r of rows) {
    if (!r.createDate) continue;
    const cd = toMyanmarDateStr(r.createDate);
    if (!cd) continue;
    const day = cd.slice(8, 10);
    const monthKey = cd.slice(0, 7);
    if (monthKey === prevMonth && prevCounts[day] !== undefined) prevCounts[day]++;
    if (monthKey === currMonth && currCounts[day] !== undefined) currCounts[day]++;
  }

  // Convert to cumulative - current month only up to today
  const days = [];
  const prevCumulative = [];
  const currCumulative = [];
  let cumPrev = 0, cumCurr = 0;
  for (let d = 1; d <= maxDays; d++) {
    const key = String(d).padStart(2, '0');
    days.push(key);
    cumPrev += (prevCounts[key] || 0);
    // Only add current month data up to today's date
    if (d <= currMonthMaxDay) {
      cumCurr += (currCounts[key] || 0);
    }
    prevCumulative.push(cumPrev);
    currCumulative.push(cumCurr);
  }

  return {
    prevMonth,
    currMonth,
    days,
    prevCumulative,
    currCumulative,
  };
}

module.exports = {
  getDB,
  initSchema,
  upsertRecords,
  getAllRecords,
  countRecords,
  getRecordsByFilter,
  getPartnerFilteredRecords,
  getPendingRecords,
  getClosedCountsSQL,
  getClosedCountsSQL_filtered,
  getDailyComparison,
};
