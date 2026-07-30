// wo-client.js
// Wraps the two API calls observed in DevTools:
//   1. validateTokenVsa  - validates the CAS ticket, returns an Authorization
//      header/token and (usually) basic user profile info
//   2. getListDataSearchWeb - the actual Work Order search/list endpoint

require('dotenv').config();

const WO_BASE = process.env.WO_SERVICE_BASE_URL; // e.g. http://10.201.242.25:8060
const LANGUAGE = 'en_US';
const UTC_OFFSET = 0;

/**
 * Validates the ticket and returns whatever the server sends back
 * (response body + any Authorization header). Inspect the real response
 * once in DevTools (Preview tab) to confirm the field name for userId -
 * update `res.data.userId` below if it differs.
 */
async function validateToken(client, ticket) {
  const url = `${WO_BASE}/oauthVsa/validateTokenVsa`;
  const res = await client.post(url, null, {
    params: { language: LANGUAGE, utcOffset: UTC_OFFSET, ticket },
  });

  const authHeader = res.headers['authorization'];
  return { data: res.data, authHeader };
}

/**
 * Fetches one page of Work Orders.
 * `overrides` lets you pass custom filters (date range, status, woCode, etc.)
 * without having to repeat the full default payload every time.
 */
async function getWoList(client, { ticket, userId, authHeader, page = 1, pageSize = 50, overrides = {} }) {
  const url = `${WO_BASE}/wo-service/Wo/getListDataSearchWeb`;

  const now = new Date();
  const prevMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

  const body = {
    page,
    pageSize,
    sortName: null,
    sortType: null,
    woCode: '',
    woContent: '',
    accountIsdn: '',
    cdIdList: [],
    completeTimeFrom: null,
    completeTimeTo: null,
    createPersonName: '',
    createUnitId: null,
    endTimeFrom: null,
    endTimeTo: null,
    ftName: '',
    isApproveExtend: false,
    isApprovoAsset: false,
    isCd: true,
    isContainChildUnit: false,
    isCreated: true,
    isExacSearch: false,
    isFt: true,
    isNeedSupport: false,
    parentName: '',
    planCode: '',
    priorityId: null,
    result: null,
    startDateFrom: null,
    startDateTo: null,
    startTimeFrom: prevMonthStart.toISOString(),
    startTimeTo: now.toISOString(),
    statusSearchWeb: null,
    userId,
    woSystem: null,
    woSystemId: '',
    woTypeId: null,
    ...overrides,
  };

  const headers = { 'Content-Type': 'application/json;charset=UTF-8' };
  if (authHeader) {
    headers['Authorization'] = authHeader;
  }

  const res = await client.post(url, body, {
    params: { language: LANGUAGE, utcOffset: UTC_OFFSET, ticket },
    headers,
    timeout: 180000, // 3 min per request
  });

  return res.data;
}

/**
 * Convenience helper: pages through all results until a page comes back
 * shorter than pageSize (i.e. the last page).
 */
async function getAllWoRecords(client, { ticket, userId, authHeader, pageSize = 100, overrides = {} }) {
  let page = 1;
  let all = [];
  let totalFromApi = 0;

  while (true) {
    console.log(`[fetch] Page ${page} (${all.length} so far)...`);
    const data = await getWoList(client, { ticket, userId, authHeader, page, pageSize, overrides });

    // Real response shape from DevTools: { total, pages, data: [...] }
    if (data?.total !== undefined) totalFromApi = data.total;
    const rows = data?.data || [];
    all = all.concat(rows);

    console.log(`[fetch] Page ${page}: got ${rows.length} rows, total=${totalFromApi}`);

    if (rows.length < pageSize) break;
    page += 1;
  }

  console.log(`[fetch] Done: ${all.length} records total`);
  return all;
}

module.exports = { validateToken, getWoList, getAllWoRecords };
