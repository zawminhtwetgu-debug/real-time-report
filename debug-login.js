// debug-login.js
// Run: node debug-login.js
// This just does the GET request to the login page and saves everything
// we get back, so we can see why the `lt` field wasn't found.

const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const fs = require('fs');
require('dotenv').config();

const CAS_BASE_URL = process.env.CAS_BASE_URL;
const APP_CODE = process.env.APP_CODE;
const SERVICE_URL = process.env.SERVICE_URL;
const LOGIN_URL = `${CAS_BASE_URL}/passportv3/login?appCode=${APP_CODE}&service=${encodeURIComponent(SERVICE_URL)}`;

async function main() {
  console.log('Requesting:', LOGIN_URL);

  const jar = new CookieJar();
  const client = wrapper(axios.create({
    jar,
    withCredentials: true,
    maxRedirects: 5,
    validateStatus: () => true,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  }));

  console.log('\n--- Attempt 1: plain GET (no Referer/Origin) ---');
  const res1 = await client.get(LOGIN_URL);
  console.log('Status code:', res1.status);
  console.log('Response headers:', JSON.stringify(res1.headers, null, 2));

  console.log('\n--- Attempt 2: GET with Referer/Origin set to the web app ---');
  const res2 = await client.get(LOGIN_URL, {
    headers: {
      'Referer': `${process.env.WEB_APP_URL || 'http://10.201.242.35:8888/'}`,
      'Origin': `${(process.env.WEB_APP_URL || 'http://10.201.242.35:8888').replace(/\/$/, '')}`,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  console.log('Status code:', res2.status);
  console.log('Response headers:', JSON.stringify(res2.headers, null, 2));
  console.log('Content length:', (res2.data || '').length);

  const finalRes = res2.status === 200 ? res2 : res1;
  console.log('\nCookies in jar:', await jar.getCookieString(LOGIN_URL));

  fs.writeFileSync('debug-login-response.html', typeof finalRes.data === 'string' ? finalRes.data : JSON.stringify(finalRes.data, null, 2));
  console.log('\nFull response body (from the successful/last attempt) saved to debug-login-response.html');

  // Quick sanity checks
  const body = typeof finalRes.data === 'string' ? finalRes.data : '';
  console.log('\nContains "lt" hidden field:', body.includes('name="lt"'));
  console.log('Contains "username" field:', body.includes('name="username"'));
  console.log('Contains word "login" (case-insensitive):', /login/i.test(body));
}

main().catch((err) => {
  console.error('ERROR:', err.message);
});
