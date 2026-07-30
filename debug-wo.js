// debug-wo.js
// Run: node debug-wo.js
// Logs in, calls getListDataSearchWeb once, and dumps the FULL raw
// response to a file so we can see the real JSON shape and fix
// wo-client.js's field-name guesses.

require('dotenv').config();
const fs = require('fs');
const { login } = require('./auth');
const { validateToken } = require('./wo-client');

const WO_BASE = process.env.WO_SERVICE_BASE_URL;

async function main() {
  console.log('Logging in...');
  const { ticket, client } = await login();
  console.log('Got ticket:', ticket);

  console.log('Validating token...');
  const url0 = `${WO_BASE}/oauthVsa/validateTokenVsa`;
  const validateRes = await client.post(url0, null, {
    params: { language: 'en_US', utcOffset: 0, ticket },
  });
  console.log('validateTokenVsa status:', validateRes.status);
  console.log('validateTokenVsa response headers:', JSON.stringify(validateRes.headers, null, 2));
  const tokenInfo = validateRes.data;
  const authHeader = validateRes.headers['authorization'];
  console.log('Authorization header from validateTokenVsa:', authHeader);
  const userId = tokenInfo?.userId || tokenInfo?.data?.userId || process.env.MBCCS_USER_ID;
  console.log('userId:', userId);

  const url = `${WO_BASE}/wo-service/Wo/getListDataSearchWeb`;
  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const body = {
    page: 1,
    pageSize: 10,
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
    startTimeFrom: thirtyDaysAgo.toISOString(),
    startTimeTo: now.toISOString(),
    statusSearchWeb: '-1',
    userId,
    woSystem: null,
    woSystemId: '',
    woTypeId: null,
  };

  console.log('\nCalling getListDataSearchWeb...');
  const extraHeaders = { 'Content-Type': 'application/json;charset=UTF-8' };
  if (authHeader) {
    extraHeaders['Authorization'] = authHeader;
    console.log('-> Attaching Authorization header from validateTokenVsa');
  } else if (tokenInfo?.smartOfficeToken) {
    extraHeaders['Authorization'] = tokenInfo.smartOfficeToken;
    console.log('-> Attaching smartOfficeToken as Authorization header');
  } else {
    console.log('-> No auth token found to attach; sending as before (ticket only)');
  }

  const res = await client.post(url, body, {
    params: { language: 'en_US', utcOffset: 0, ticket },
    headers: extraHeaders,
  });

  console.log('Status:', res.status);
  console.log('Response headers:', JSON.stringify(res.headers, null, 2));

  fs.writeFileSync('debug-wo-response.json', JSON.stringify(res.data, null, 2));
  console.log('\nFull response saved to debug-wo-response.json');
  console.log('\n--- Top-level keys in response ---');
  console.log(Object.keys(res.data || {}));
  console.log('\n--- First 1000 chars of response ---');
  console.log(JSON.stringify(res.data).slice(0, 1000));
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  if (err.response) {
    console.error('Response status:', err.response.status);
    console.error('Response data:', JSON.stringify(err.response.data).slice(0, 500));
  }
});
