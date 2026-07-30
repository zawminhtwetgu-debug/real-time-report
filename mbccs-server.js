// mbccs-server.js - MBCCS New Installation Dashboard (Port 3001)
const express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const basicAuth = require('express-basic-auth');

const PORT = parseInt(process.env.PORT || '3001', 10);
const PYTHON_SCRIPT = path.join(__dirname, 'mbccs_download.py');
const DB_PATH = path.join(__dirname, 'mbccs_tasks.db');
const REFRESH_INTERVAL_MS = 10 * 60 * 1000; // 10 min

// State
let state = {
  records: [],
  total: 0,
  inProgress: 0,
  closed: 0,
  lastUpdated: null,
  lastRefreshTime: null,
  refreshCount: 0,
  refreshing: false,
};

// SQLite helpers
let db;

function openDb() {
  try {
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA journal_mode=WAL');
    return true;
  } catch {
    db = null;
    return false;
  }
}

function queryAll(sql, params = []) {
  if (!db) return [];
  try {
    const stmt = db.prepare(sql);
    return stmt.all(...params);
  } catch {
    return [];
  }
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows[0] || null;
}

function loadState() {
  if (!openDb()) {
    console.log('[mbccs] No SQLite DB found, waiting for refresh...');
    return;
  }
  const rows = queryAll("SELECT * FROM tasks ORDER BY id");
  const total = queryAll("SELECT COUNT(*) as cnt FROM tasks")[0]?.cnt || 0;
  const ip = queryAll("SELECT COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Progress%'")[0]?.cnt || 0;
  const cl = queryAll("SELECT COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Closed%'")[0]?.cnt || 0;

  state.records = rows;
  state.total = total;
  state.inProgress = ip;
  state.closed = cl;
  state.lastUpdated = new Date().toISOString();
  state.lastRefreshTime = Date.now();
  console.log(`[mbccs] Loaded ${total} records (IP: ${ip}, Closed: ${cl})`);
}

// Python refresh
function runPythonRefresh() {
  if (state.refreshing) {
    console.log('[mbccs] Refresh already in progress, skipping');
    return;
  }
  state.refreshing = true;
  console.log(`[mbccs] Running Python downloader...`);

  const proc = spawn('python', [PYTHON_SCRIPT], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (d) => { stdout += d.toString(); });
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  proc.on('close', (code) => {
    state.refreshing = false;
    if (code !== 0) {
      console.error(`[mbccs] Python exited code ${code}: ${stderr.slice(0, 200)}`);
      return;
    }
    // Print Python output
    for (const line of stdout.split('\n').filter(Boolean)) {
      console.log(`[mbccs-py] ${line}`);
    }
    // Reload state from SQLite
    loadState();
    state.refreshCount++;
    console.log(`[mbccs] Refresh #${state.refreshCount} complete. Total: ${state.total}`);
  });
}

// Express app
const app = express();
app.use(express.json());

// ── CORS for cloud deployments ─────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Serve MBCCS dashboard
let MBCCS_AUTH_USERS = {
  'admin': 'admin123',
  'kyawthulin': 'ktl123',
  'soemoeaung': 'sma123',
  'naymyo': 'naymyo123'
};
if (process.env.AUTH_USER && process.env.AUTH_PASS) {
  MBCCS_AUTH_USERS = { [process.env.AUTH_USER]: process.env.AUTH_PASS };
}
try {
  if (process.env.AUTH_JSON) {
    MBCCS_AUTH_USERS = JSON.parse(process.env.AUTH_JSON);
  }
} catch {}
app.use(basicAuth({
  users: MBCCS_AUTH_USERS,
  challenge: true,
  realm: 'MBCCS Dashboard',
  unauthorizedResponse: 'Access denied. Valid credentials required.'
}));

app.use(express.static(path.join(__dirname, 'public', 'mbccs'), {
  setHeaders: (res, fp) => {
    if (fp.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store');
    }
  },
}));

// ── Filter helper ──────────────────────────────────────────────────────────
function buildFilter(req) {
  const clauses = [];
  const params = [];
  const s = (req.query.status || '').trim();
  if (s) { clauses.push('task_status LIKE ?'); params.push(`%${s}%`); }
  const p = (req.query.partner || '').trim();
  if (p) { clauses.push('partner = ?'); params.push(p); }
  const t = (req.query.township || '').trim();
  if (t) { clauses.push('township = ?'); params.push(t); }
  const q = (req.query.search || '').trim();
  if (q) {
    clauses.push('(customer_name LIKE ? OR customer_account LIKE ? OR customer_phone LIKE ? OR task_name LIKE ? OR partner LIKE ? OR site_id LIKE ? OR township LIKE ? OR technical_unit LIKE ? OR technical_staff LIKE ? OR serial LIKE ?)');
    const w = `%${q}%`;
    params.push(w, w, w, w, w, w, w, w, w, w);
  }
  return { where: clauses.length ? 'AND ' + clauses.join(' AND ') : '', params };
}

// GET /api/mbccs/stats
app.get('/api/mbccs/stats', (req, res) => {
  if (!openDb()) {
    return res.json({ total: 0, inProgress: 0, closed: 0, lastUpdated: null });
  }

  const { where, params } = buildFilter(req);

  const total = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE 1=1 ${where}`, params)?.cnt || 0;
  const inProgress = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Progress%' ${where}`, params)?.cnt || 0;
  const closed = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Closed%' ${where}`, params)?.cnt || 0;

  // Myanmar TZ (UTC+6:30)
  const now = new Date();
  const myanmarOffset = 6.5 * 60 * 60 * 1000;
  const mmNow = new Date(now.getTime() + myanmarOffset);
  const todayStr = mmNow.toISOString().slice(0, 10);
  const yesterday = new Date(mmNow.getTime() - 24 * 60 * 60 * 1000);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);
  const tomorrow = new Date(mmNow.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowStr = tomorrow.toISOString().slice(0, 10);
  const curMonth = todayStr.slice(0, 7);
  const prevDate = new Date(mmNow.getFullYear(), mmNow.getMonth() - 1, 1);
  const prevMonth = prevDate.toISOString().slice(0, 7);

  const closedToday = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? ${where}`, [todayStr, tomorrowStr, ...params])?.cnt || 0;
  const closedYesterday = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? ${where}`, [yesterdayStr, todayStr, ...params])?.cnt || 0;
  const closedCurMonth = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? ${where}`, [curMonth + '-01', tomorrowStr, ...params])?.cnt || 0;
  const closedPrevMonth = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? ${where}`, [prevMonth + '-01', curMonth + '-01', ...params])?.cnt || 0;

  // In-progress task name counts for cards
  const ipTasks = queryAll(
    `SELECT task_name, COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Progress%' ${where} GROUP BY task_name ORDER BY cnt DESC`, params
  );

  res.json({
    total,
    inProgress,
    closed,
    closedToday,
    closedYesterday,
    closedCurMonth,
    closedPrevMonth,
    ipTasks,
    lastUpdated: state.lastUpdated,
    refreshCount: state.refreshCount,
    lastRefreshTime: state.lastRefreshTime,
  });
});

// GET /api/mbccs/summary
app.get('/api/mbccs/summary', (req, res) => {
  if (!db) return res.json({ error: 'No data', records: [], total: 0 });

  const { where, params } = buildFilter(req);

  // Task type group breakdown
  const byTaskType = queryAll(
    `SELECT task_type_group, COUNT(*) as cnt FROM tasks WHERE 1=1 ${where} GROUP BY task_type_group ORDER BY cnt DESC`, params
  );

  // Technical unit breakdown
  const byUnit = queryAll(
    `SELECT technical_unit, COUNT(*) as cnt FROM tasks WHERE technical_unit != '' ${where} GROUP BY technical_unit ORDER BY cnt DESC`, params
  );

  // Task name breakdown (for Connecting Fixed BroadBand sub-types)
  const byTaskName = queryAll(
    `SELECT task_name, COUNT(*) as cnt FROM tasks WHERE task_type_group LIKE '%Fixed BroadBand%' ${where} GROUP BY task_name ORDER BY cnt DESC`, params
  );

  // Status breakdown
  const byStatus = queryAll(
    `SELECT task_status, COUNT(*) as cnt FROM tasks WHERE 1=1 ${where} GROUP BY task_status ORDER BY cnt DESC`, params
  );

  // Partner breakdown
  const byPartner = queryAll(
    `SELECT partner, COUNT(*) as cnt FROM tasks WHERE partner != '' ${where} GROUP BY partner ORDER BY cnt DESC`, params
  );

  // Site ID breakdown (ALL sites, Progress only)
  const bySite = queryAll(
    `SELECT site_id, COUNT(*) as cnt FROM tasks WHERE site_id != '' AND task_status LIKE '%Progress%' ${where} GROUP BY site_id ORDER BY cnt DESC`, params
  );

  // Branch
  const byBranch = queryAll(
    `SELECT branch, COUNT(*) as cnt FROM tasks WHERE branch != '' ${where} GROUP BY branch ORDER BY cnt DESC`, params
  );

  // Sale staff
  const bySaleStaff = queryAll(
    `SELECT sale_staff_name, COUNT(*) as cnt FROM tasks WHERE sale_staff_name != '' ${where} GROUP BY sale_staff_name ORDER BY cnt DESC LIMIT 50`, params
  );

  // Township breakdown (Progress only)
  const byTownship = queryAll(
    `SELECT township, COUNT(*) as cnt FROM tasks WHERE township != '' AND task_status LIKE '%Progress%' ${where} GROUP BY township ORDER BY cnt DESC`, params
  );

  // Team breakdown (Progress only)
  const byTeam = queryAll(
    `SELECT team_name, COUNT(*) as cnt FROM tasks WHERE team_name != '' AND task_status LIKE '%Progress%' ${where} GROUP BY team_name ORDER BY cnt DESC LIMIT 200`, params
  );

  // In Progress task name counts (for custom cards)
  const byIPTaskName = queryAll(
    `SELECT task_name, COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Progress%' ${where} GROUP BY task_name ORDER BY cnt DESC`, params
  );

  const total = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE 1=1 ${where}`, params)?.cnt || 0;
  const inProgress = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Progress%' ${where}`, params)?.cnt || 0;
  const closed = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Closed%' ${where}`, params)?.cnt || 0;

  // Closed month counts (by create_task_date)
  const now = new Date();
  const mmTzNow = new Date(now.getTime() + 6.5 * 60 * 60 * 1000);
  const currMonth = mmTzNow.getUTCFullYear() + '-' + String(mmTzNow.getUTCMonth() + 1).padStart(2, '0');
  let pm = mmTzNow.getUTCMonth();
  let py = mmTzNow.getUTCFullYear();
  if (pm === 0) { pm = 12; py--; }
  const prevMonth = py + '-' + String(pm).padStart(2, '0');

  const closeWhere = `task_name = 'Finish Task' AND serial IS NOT NULL AND serial != '' AND finished_task_date IS NOT NULL AND finished_task_date != ''`;
  const closedCurMonth = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE ${closeWhere} AND finished_task_date LIKE ? ${where.replace('1=1','')}`, [currMonth + '-%', ...params])?.cnt || 0;
  const closedPrevMonth = queryOne(`SELECT COUNT(*) as cnt FROM tasks WHERE ${closeWhere} AND finished_task_date LIKE ? ${where.replace('1=1','')}`, [prevMonth + '-%', ...params])?.cnt || 0;

  // In Progress KPI by time difference
  const byProgressKPI = queryAll(
    `SELECT 
      CASE 
        WHEN julianday('now') - julianday(create_task_date) <= 1 THEN 'Induce 24 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 2 THEN 'Overdue 24 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 3 THEN 'Overdue 48 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 4 THEN 'Overdue 72 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 5 THEN 'Overdue 96 Hr'
        ELSE 'Overdue Morethan 96 Hr'
      END as kpi,
      COUNT(*) as cnt
    FROM tasks WHERE task_status LIKE '%Progress%' ${where}
    GROUP BY kpi ORDER BY 
      CASE kpi
        WHEN 'Induce 24 Hr' THEN 1
        WHEN 'Overdue 24 Hr' THEN 2
        WHEN 'Overdue 48 Hr' THEN 3
        WHEN 'Overdue 72 Hr' THEN 4
        WHEN 'Overdue 96 Hr' THEN 5
        WHEN 'Overdue Morethan 96 Hr' THEN 6
        ELSE 7
      END`, params
  );

  res.json({
    total,
    inProgress,
    closed,
    lastUpdated: state.lastUpdated,
    byTaskType,
    byTaskName,
    byUnit,
    byStatus,
    byPartner,
    bySite,
    byBranch,
    bySaleStaff,
    byTownship,
    byTeam,
    byIPTaskName,
    byProgressKPI,
    closedCurMonth,
    closedPrevMonth,
  });
});

// GET /api/mbccs/partner-kpi — Partner × KPI cross-table with closed counts
app.get('/api/mbccs/partner-kpi', (req, res) => {
  if (!db) return res.json({ partners: [], kpis: [], data: {} });

  const { where, params } = buildFilter(req);

  // Progress KPI by partner
  const progressRows = queryAll(
    `SELECT partner,
      CASE 
        WHEN julianday('now') - julianday(create_task_date) <= 1 THEN 'Induce 24 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 2 THEN 'Overdue 24 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 3 THEN 'Overdue 48 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 4 THEN 'Overdue 72 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 5 THEN 'Overdue 96 Hr'
        ELSE 'Overdue Morethan 96 Hr'
      END as kpi,
      COUNT(*) as cnt
    FROM tasks WHERE task_status LIKE '%Progress%' AND partner != '' ${where}
    GROUP BY partner, kpi ORDER BY partner, kpi`, params
  );

  // Myanmar TZ for closed date ranges
  const now = new Date();
  const myanmarOffset = 6.5 * 60 * 60 * 1000;
  const mmNow = new Date(now.getTime() + myanmarOffset);
  const todayStr = mmNow.toISOString().slice(0, 10);
  const yesterday = new Date(mmNow.getTime() - 24 * 60 * 60 * 1000);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);
  const tomorrow = new Date(mmNow.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowStr = tomorrow.toISOString().slice(0, 10);

  // Closed Today by partner
  const closedTodayRows = queryAll(
    `SELECT partner, COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? AND partner != '' ${where} GROUP BY partner`,
    [todayStr, tomorrowStr, ...params]
  );

  // Closed Yesterday by partner
  const closedYesterdayRows = queryAll(
    `SELECT partner, COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? AND partner != '' ${where} GROUP BY partner`,
    [yesterdayStr, todayStr, ...params]
  );

  // Build data structure
  const kpiOrder = ['Induce 24 Hr', 'Overdue 24 Hr', 'Overdue 48 Hr', 'Overdue 72 Hr', 'Overdue 96 Hr', 'Overdue Morethan 96 Hr'];
  const partnerSet = new Set();
  const data = {};

  progressRows.forEach(r => {
    if (!data[r.partner]) data[r.partner] = {};
    data[r.partner][r.kpi] = r.cnt;
    partnerSet.add(r.partner);
  });

  closedTodayRows.forEach(r => {
    if (!data[r.partner]) data[r.partner] = {};
    data[r.partner]._closedToday = r.cnt;
    partnerSet.add(r.partner);
  });

  closedYesterdayRows.forEach(r => {
    if (!data[r.partner]) data[r.partner] = {};
    data[r.partner]._closedYesterday = r.cnt;
    partnerSet.add(r.partner);
  });

  // Total per partner (Progress)
  const totalRows = queryAll(
    `SELECT partner, COUNT(*) as cnt FROM tasks WHERE task_status LIKE '%Progress%' AND partner != '' ${where} GROUP BY partner ORDER BY partner`, params
  );
  totalRows.forEach(r => {
    if (!data[r.partner]) data[r.partner] = {};
    data[r.partner]._total = r.cnt;
    partnerSet.add(r.partner);
  });

  const partners = [...partnerSet].sort();
  res.json({ partners, kpis: kpiOrder, data, closedTodayRows, closedYesterdayRows });
});

// GET /api/mbccs/township-kpi — Township × KPI cross-table with closed counts
app.get('/api/mbccs/township-kpi', (req, res) => {
  if (!db) return res.json({ townships: [], kpis: [], data: {} });

  const { where, params } = buildFilter(req);

  // Progress KPI by township
  const progressRows = queryAll(
    `SELECT township,
      CASE 
        WHEN julianday('now') - julianday(create_task_date) <= 1 THEN 'Induce 24 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 2 THEN 'Overdue 24 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 3 THEN 'Overdue 48 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 4 THEN 'Overdue 72 Hr'
        WHEN julianday('now') - julianday(create_task_date) <= 5 THEN 'Overdue 96 Hr'
        ELSE 'Overdue Morethan 96 Hr'
      END as kpi,
      COUNT(*) as cnt
    FROM tasks WHERE task_status LIKE '%Progress%' AND township != '' ${where}
    GROUP BY township, kpi ORDER BY township, kpi`, params
  );

  // Myanmar TZ for closed date ranges
  const now = new Date();
  const myanmarOffset = 6.5 * 60 * 60 * 1000;
  const mmNow = new Date(now.getTime() + myanmarOffset);
  const todayStr = mmNow.toISOString().slice(0, 10);
  const yesterday = new Date(mmNow.getTime() - 24 * 60 * 60 * 1000);
  const yesterdayStr = yesterday.toISOString().slice(0, 10);
  const tomorrow = new Date(mmNow.getTime() + 24 * 60 * 60 * 1000);
  const tomorrowStr = tomorrow.toISOString().slice(0, 10);

  // Closed Today by township
  const closedTodayRows = queryAll(
    `SELECT township, COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? AND township != '' ${where} GROUP BY township`,
    [todayStr, tomorrowStr, ...params]
  );

  // Closed Yesterday by township
  const closedYesterdayRows = queryAll(
    `SELECT township, COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? AND township != '' ${where} GROUP BY township`,
    [yesterdayStr, todayStr, ...params]
  );

  const kpiOrder = ['Induce 24 Hr', 'Overdue 24 Hr', 'Overdue 48 Hr', 'Overdue 72 Hr', 'Overdue 96 Hr', 'Overdue Morethan 96 Hr'];
  const townships = new Set();
  const kpis = new Set();
  const data = {};

  for (const r of progressRows) {
    if (!r.township) continue;
    townships.add(r.township);
    kpis.add(r.kpi);
    if (!data[r.township]) data[r.township] = {};
    data[r.township][r.kpi] = (data[r.township][r.kpi] || 0) + r.cnt;
    data[r.township]._total = (data[r.township]._total || 0) + r.cnt;
  }

  for (const r of closedTodayRows) {
    if (!r.township) continue;
    if (!data[r.township]) data[r.township] = {};
    data[r.township]._closedToday = (data[r.township]._closedToday || 0) + r.cnt;
  }

  for (const r of closedYesterdayRows) {
    if (!r.township) continue;
    if (!data[r.township]) data[r.township] = {};
    data[r.township]._closedYesterday = (data[r.township]._closedYesterday || 0) + r.cnt;
  }

  // Total closed today/yesterday (including records without township)
  const closedTodayTotal = queryOne(
    `SELECT COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? ${where}`,
    [...params, todayStr, tomorrowStr]
  )?.cnt || 0;
  const closedYesterdayTotal = queryOne(
    `SELECT COUNT(*) as cnt FROM tasks WHERE report_type='Closed' AND finished_task_date >= ? AND finished_task_date < ? ${where}`,
    [...params, yesterdayStr, todayStr]
  )?.cnt || 0;

  const sortedTownships = [...townships].sort((a, b) => (data[b]._total || 0) - (data[a]._total || 0));
  const sortedKpis = kpiOrder.filter(k => kpis.has(k));

  res.json({ townships: sortedTownships, kpis: sortedKpis, data, closedTodayTotal, closedYesterdayTotal });
});

// GET /api/mbccs/tasks?status=&unit=&search=&page=&pageSize=
app.get('/api/mbccs/tasks', (req, res) => {
  if (!db) return res.json({ records: [], total: 0, page: 1, pageSize: 50 });

  let where = ['1=1'];
  let params = [];

  const status = (req.query.status || '').trim();
  if (status) {
    where.push('task_status LIKE ?');
    params.push(`%${status}%`);
  }

  const unit = (req.query.unit || '').trim();
  if (unit) {
    where.push('technical_unit = ?');
    params.push(unit);
  }

  const reportType = (req.query.report_type || '').trim();
  if (reportType) {
    where.push('report_type = ?');
    params.push(reportType);
  }

  const partner = (req.query.partner || '').trim();
  if (partner) {
    where.push('partner = ?');
    params.push(partner);
  }

  const township = (req.query.township || '').trim();
  if (township) {
    where.push('township = ?');
    params.push(township);
  }

  const search = (req.query.search || '').trim();
  if (search) {
    where.push('(customer_name LIKE ? OR customer_account LIKE ? OR customer_phone LIKE ? OR task_name LIKE ? OR partner LIKE ? OR site_id LIKE ? OR township LIKE ? OR technical_unit LIKE ? OR technical_staff LIKE ? OR serial LIKE ?)');
    const s = `%${search}%`;
    params.push(s, s, s, s, s, s, s, s, s, s);
  }

  const page = Math.max(1, parseInt(req.query.page) || 1);
  const pageSize = Math.min(100000, Math.max(10, parseInt(req.query.pageSize) || 50));
  const offset = (page - 1) * pageSize;

  const countSql = `SELECT COUNT(*) as cnt FROM tasks WHERE ${where.join(' AND ')}`;
  const total = queryAll(countSql, params)[0]?.cnt || 0;

  const dataSql = `SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`;
  const records = queryAll(dataSql, [...params, pageSize, offset]);

  res.json({ records, total, page, pageSize, totalPages: Math.ceil(total / pageSize) });
});

// POST /api/mbccs/refresh - trigger Python refresh
app.post('/api/mbccs/refresh', (_req, res) => {
  if (state.refreshing) {
    return res.json({ status: 'already_running', message: 'Refresh in progress' });
  }
  runPythonRefresh();
  res.json({ status: 'started', message: 'Refresh started' });
});

// GET /api/mbccs/townships - distinct townships for filter
app.get('/api/mbccs/townships', (_req, res) => {
  if (!db) return res.json([]);
  const rows = queryAll("SELECT DISTINCT township FROM tasks WHERE township != '' ORDER BY township");
  res.json(rows.map(r => r.township));
});

// GET /api/mbccs/daily-comparison — daily cumulative closed (prev month vs curr month)
app.get('/api/mbccs/daily-comparison', (req, res) => {
  if (!db) return res.json({ prevMonth: '', currMonth: '', days: [], prevCumulative: [], currCumulative: [] });
  const partner = (req.query.partner || '').trim();
  const today = new Date();
  const mmTz = new Date(today.getTime() + 6.5 * 60 * 60 * 1000);
  const currMonth = mmTz.getUTCFullYear() + '-' + String(mmTz.getUTCMonth() + 1).padStart(2, '0');
  let m = mmTz.getUTCMonth();
  let y = mmTz.getUTCFullYear();
  if (m === 0) { m = 12; y--; }
  const prevMonth = y + '-' + String(m).padStart(2, '0');

  const [cy, cm] = currMonth.split('-').map(Number);
  const [py, pm] = prevMonth.split('-').map(Number);
  const daysInCurr = new Date(cy, cm, 0).getDate();
  const daysInPrev = new Date(py, pm, 0).getDate();
  const maxDays = Math.max(daysInCurr, daysInPrev);

  // Start from the month before prevMonth to capture TZ boundary records
  let startMonth = m === 1 ? (y-1) + '-12' : y + '-' + String(m-1).padStart(2,'0');
  let sql = `SELECT finished_task_date FROM tasks WHERE task_name = 'Finish Task' AND serial IS NOT NULL AND serial != '' AND finished_task_date IS NOT NULL AND finished_task_date != '' AND finished_task_date >= ?`;
  let params = [startMonth + '-01'];
  if (partner) {
    sql += ` AND partner = ?`;
    params.push(partner);
  }

  const rows = queryAll(sql, params);
  const prevCounts = {}; const currCounts = {};
  for (let d = 1; d <= daysInPrev; d++) { prevCounts[String(d).padStart(2,'0')] = 0; }
  for (let d = 1; d <= daysInCurr; d++) { currCounts[String(d).padStart(2,'0')] = 0; }

  for (const r of rows) {
    if (!r.finished_task_date) continue;
    const day = r.finished_task_date.slice(8, 10);
    const monthKey = r.finished_task_date.slice(0, 7);
    if (monthKey === prevMonth && prevCounts[day] !== undefined) prevCounts[day]++;
    if (monthKey === currMonth && currCounts[day] !== undefined) currCounts[day]++;
  }

  // Today's date in Myanmar TZ - current month only shows up to today
  const todayStr = mmTz.getUTCFullYear() + '-' + String(mmTz.getUTCMonth() + 1).padStart(2, '0') + '-' + String(mmTz.getUTCDate()).padStart(2, '0');
  const todayDay = parseInt(todayStr.slice(8, 10), 10);
  const todayMonth = todayStr.slice(0, 7);
  const currMonthMaxDay = (todayMonth === currMonth) ? todayDay : daysInCurr;

  const days = []; const prevCumulative = []; const currCumulative = [];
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
  res.json({ prevMonth, currMonth, days, prevCumulative, currCumulative });
});

// GET /api/mbccs/daily-open-close — daily open vs close counts (bar chart, current month)
app.get('/api/mbccs/daily-open-close', (req, res) => {
  if (!db) return res.json({ days: [], openCounts: [], closeCounts: [] });
  const partner = (req.query.partner || '').trim();

  const today = new Date();
  const mmTz = new Date(today.getTime() + 6.5 * 60 * 60 * 1000);
  const currMonth = mmTz.getUTCFullYear() + '-' + String(mmTz.getUTCMonth() + 1).padStart(2, '0');
  const todayDay = mmTz.getUTCDate();
  const [cy, cm] = currMonth.split('-').map(Number);
  const daysInMonth = new Date(cy, cm, 0).getDate();

  const days = [];
  for (let d = 1; d <= todayDay; d++) {
    days.push(currMonth + '-' + String(d).padStart(2, '0'));
  }

  // Fetch all tasks for the current month
  let openSql = `SELECT create_task_date FROM tasks WHERE create_task_date >= ? AND create_task_date <= ?`;
  let closeSql = `SELECT finished_task_date FROM tasks WHERE task_name = 'Finish Task' AND serial IS NOT NULL AND serial != '' AND finished_task_date >= ? AND finished_task_date <= ?`;
  const openParams = [currMonth + '-01', currMonth + '-' + String(daysInMonth).padStart(2, '0')];
  const closeParams = [currMonth + '-01', currMonth + '-' + String(daysInMonth).padStart(2, '0')];

  if (partner) {
    openSql += ` AND partner = ?`;
    closeSql += ` AND partner = ?`;
    openParams.push(partner);
    closeParams.push(partner);
  }

  const openRows = queryAll(openSql, openParams);
  const closeRows = queryAll(closeSql, closeParams);

  // Count by day
  const openMap = {};
  const closeMap = {};
  for (const d of days) { openMap[d] = 0; closeMap[d] = 0; }

  for (const r of openRows) {
    const dateKey = (r.create_task_date || '').slice(0, 10);
    if (dateKey && openMap[dateKey] !== undefined) openMap[dateKey]++;
  }
  for (const r of closeRows) {
    const dateKey = (r.finished_task_date || '').slice(0, 10);
    if (dateKey && closeMap[dateKey] !== undefined) closeMap[dateKey]++;
  }

  res.json({
    days,
    openCounts: days.map(d => openMap[d] || 0),
    closeCounts: days.map(d => closeMap[d] || 0),
  });
});

// Startup
console.log('========================================================');
console.log('  MBCCS Dashboard     http://localhost:' + PORT);
console.log('  Refresh every ' + (REFRESH_INTERVAL_MS / 1000 / 60) + ' min');
console.log('========================================================');

loadState();

// Auto-refresh on timer
setInterval(runPythonRefresh, REFRESH_INTERVAL_MS);

// Initial refresh after 5s (if DB empty or old)
if (state.total === 0) {
  setTimeout(runPythonRefresh, 5000);
}

app.listen(PORT, () => {
  console.log(`[mbccs] Server ready on port ${PORT}`);
});
