// mcp-server.js — MCP server for WO Dashboard SQLite
// Exposes tools: query_wo_sql, get_dashboard_data
// Protocol: MCP stdio transport (JSON-RPC)
//
// Register in ~/.hermes/config.yaml:
//   mcp_servers:
//     wodb:
//       command: "node"
//       args: ["C:\\Users\\User\\Desktop\\Real Time Report - Copy\\mcp-server.js"]
//       timeout: 30

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, 'data.db');

let db;
function getDB() {
  if (!db) {
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA query_only = ON');
  }
  return db;
}

// ── Tool implementations ────────────────────────────────────────────────

function queryWoSql(sql) {
  const trimmed = sql.trim().toLowerCase();
  if (!trimmed.startsWith('select') && !trimmed.startsWith('pragma') && !trimmed.startsWith('with')) {
    return { error: 'Only SELECT/PRAGMA/WITH queries allowed (read-only)' };
  }
  try {
    const stmt = getDB().prepare(sql);
    const rows = stmt.all();
    return { rows, count: rows.length };
  } catch (e) {
    return { error: e.message };
  }
}

function getTables() {
  try {
    const rows = getDB().prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    return { tables: rows.map(r => r.name) };
  } catch (e) {
    return { error: e.message };
  }
}

function getSchema(table) {
  try {
    const rows = getDB().prepare(`PRAGMA table_info(${table})`).all();
    return { columns: rows };
  } catch (e) {
    return { error: e.message };
  }
}

function getDashboardData(filters) {
  try {
    const rows = getDB().prepare('SELECT _data FROM work_orders').all();
    const records = rows.map(r => JSON.parse(r._data));

    // Reuse the aggregation logic from server.js (inline here for independence)
    const today = new Date();
    const todayStr = toMyanmarDateStr(today);
    const yesterday = new Date(today.getTime() - 86400000);
    const yesterdayStr = toMyanmarDateStr(yesterday);

    // Filter if partner specified
    let filtered = records;
    if (filters && filters.partner) {
      const partners = filters.partner.split(',').filter(Boolean);
      filtered = records.filter(r => partners.includes(r.partner || ''));
    }

    // Summary
    const byStatus = {};
    const byKpi = {};
    const byTicketStatus = {};
    for (const r of records) {
      byStatus[r.statusName || 'Unknown'] = (byStatus[r.statusName || 'Unknown'] || 0) + 1;
      byKpi[r.kpi || 'Unknown'] = (byKpi[r.kpi || 'Unknown'] || 0) + 1;
      byTicketStatus[r.ticketStatus || 'Unknown'] = (byTicketStatus[r.ticketStatus || 'Unknown'] || 0) + 1;
    }

    // Closed counts
    let closedToday = 0, closedYesterday = 0;
    for (const r of records) {
      if (r.statusName === 'Close' || r.statusName === 'FT completed') {
        const d = r.finishTime || r.createDate;
        const ds = toMyanmarDateStr(d);
        if (ds === todayStr) closedToday++;
        else if (ds === yesterdayStr) closedYesterday++;
      }
    }

    let filteredClosedToday = 0, filteredClosedYesterday = 0;
    for (const r of filtered) {
      if (r.statusName === 'Close' || r.statusName === 'FT completed') {
        const d = r.finishTime || r.createDate;
        const ds = toMyanmarDateStr(d);
        if (ds === todayStr) filteredClosedToday++;
        else if (ds === yesterdayStr) filteredClosedYesterday++;
      }
    }

    // Partner × KPI
    const freq = {};
    const partnerClosedToday = {};
    const partnerClosedYesterday = {};
    for (const r of records) {
      const p = r.partner || 'Unknown';
      const k = r.kpi || 'Unknown';
      const key = `${p}|${k}`;
      freq[key] = (freq[key] || 0) + 1;
      if (r.statusName === 'Close' || r.statusName === 'FT completed') {
        const d = r.finishTime || r.createDate;
        const ds = toMyanmarDateStr(d);
        if (ds === todayStr) partnerClosedToday[key] = (partnerClosedToday[key] || 0) + 1;
        else if (ds === yesterdayStr) partnerClosedYesterday[key] = (partnerClosedYesterday[key] || 0) + 1;
      }
    }

    return {
      total: records.length,
      summary: { byStatus, byKpi, byTicketStatus },
      closed: {
        overall: { closedToday, closedYesterday },
        filtered: { closedToday: filteredClosedToday, closedYesterday: filteredClosedYesterday },
      },
    };
  } catch (e) {
    return { error: e.message };
  }
}

function toMyanmarDateStr(isoStr) {
  if (!isoStr) return null;
  const m = isoStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  // Myanmar is UTC+6:30
  const d = new Date(isoStr);
  const myanmarOffset = 6.5 * 60;
  const local = new Date(d.getTime() + myanmarOffset * 60000);
  return local.toISOString().slice(0, 10);
}

// ── MCP Protocol ────────────────────────────────────────────────────────

const tools = [
  {
    name: 'query_wo_sql',
    description: 'Execute read-only SQL query on the WO dashboard database. Tables: work_orders (columns: woCode, statusName, ticketStatus, partner, township, teamName, kpi, remainTime, finishTime, createDate, lastUpdateTime, completedTime, woSystem, woType, priorityName, ftName, stationCode, endTime, siteName, address, phone, woContent, accountIsdn, _data). Use _data as JSON for full record access. Only SELECT/PRAGMA/WITH allowed.',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string', description: 'SELECT/PRAQMA/WITH SQL query (read-only)' },
      },
      required: ['sql'],
    },
  },
  {
    name: 'get_tables',
    description: 'List all tables in the WO dashboard database.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_schema',
    description: 'Get column info for a table.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string', description: 'Table name (e.g. work_orders)' },
      },
      required: ['table'],
    },
  },
  {
    name: 'get_dashboard_data',
    description: 'Get dashboard summary data: totals, closed counts, KPI breakdowns. Optional partner filter.',
    inputSchema: {
      type: 'object',
      properties: {
        partner: { type: 'string', description: 'Optional: filter by partner name (comma-separated for multiple)' },
      },
    },
  },
];

let messageId = 0;

function send(id, result, isError) {
  const msg = isError
    ? { jsonrpc: '2.0', id, error: { code: -32603, message: String(result) } }
    : { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

// Send log messages to stderr (won't interfere with MCP stdio protocol)
function log(...args) {
  process.stderr.write('[mcp] ' + args.join(' ') + '\n');
}

process.stdin.setEncoding('utf8');
let buffer = '';

process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop(); // keep incomplete line

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      handleMessage(msg);
    } catch (e) {
      log('Parse error:', e.message, '- line:', line.slice(0, 100));
    }
  }
});

function handleMessage(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'wo-dashboard-mcp', version: '1.0.0' },
    });
    return;
  }

  if (method === 'notifications/initialized') {
    return; // no response needed
  }

  if (method === 'tools/list') {
    send(id, { tools });
    return;
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = params || {};
    log('Tool call:', name, JSON.stringify(args || {}));

    try {
      let result;
      switch (name) {
        case 'query_wo_sql':
          result = queryWoSql(args?.sql || '');
          break;
        case 'get_tables':
          result = getTables();
          break;
        case 'get_schema':
          result = getSchema(args?.table || 'work_orders');
          break;
        case 'get_dashboard_data':
          result = getDashboardData(args || {});
          break;
        default:
          send(id, { content: [{ type: 'text', text: `Unknown tool: ${name}` }] }, true);
          return;
      }
      send(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    } catch (e) {
      log('Tool error:', e.message);
      send(id, { content: [{ type: 'text', text: `Error: ${e.message}` }] }, true);
    }
    return;
  }

  if (method === 'ping') {
    send(id, {});
    return;
  }

  log('Unknown method:', method);
}

log(`MCP server started. DB: ${DB_PATH}`);
log(`Records in DB: ${fs.existsSync(DB_PATH) ? getDB().prepare('SELECT COUNT(*) as c FROM work_orders').get().c : 0}`);
