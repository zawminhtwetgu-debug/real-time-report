// auth.js
// Handles CAS (Mytel Passport) login flow:
//   1. GET the login page to scrape the dynamic `lt` (login ticket) token
//   2. POST username/password/lt to the same URL
//   3. CAS redirects to the `service` URL with ?ticket=ST-xxxx appended
//   4. We capture that final ticket for use on the WO API

const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const cheerio = require('cheerio');
require('dotenv').config();

const CAS_BASE_URL = process.env.CAS_BASE_URL;
const APP_CODE = process.env.APP_CODE;
const SERVICE_URL = process.env.SERVICE_URL;

const LOGIN_URL = `${CAS_BASE_URL}/passportv3/login?appCode=${APP_CODE}&service=${encodeURIComponent(SERVICE_URL)}`;

/**
 * Creates an axios instance with a shared cookie jar so the session
 * cookie (JSESSIONID) persists between the GET and POST below.
 */
function createSession() {
  const jar = new CookieJar();
  const client = wrapper(axios.create({
    jar,
    withCredentials: true,
    // CAS issues a 302 redirect after successful login; axios follows
    // redirects by default, so the final response.request.res.responseUrl
    // (or response.request._redirectable._currentUrl) will contain ?ticket=...
    maxRedirects: 5,
    validateStatus: () => true, // handle non-2xx ourselves
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
  }));
  return { client, jar };
}

/**
 * Step 1: GET the login page and extract the hidden `lt` token.
 */
async function fetchLoginTicket(client) {
  const res = await client.get(LOGIN_URL);
  const $ = cheerio.load(res.data);
  const lt = $('input[name="lt"]').attr('value');
  const eventId = $('input[name="_eventId"]').attr('value') || 'submit';

  if (!lt) {
    throw new Error(
      'Could not find `lt` hidden field on login page. ' +
      'The login form HTML may have changed - inspect it again in DevTools.'
    );
  }
  return { lt, eventId };
}

/**
 * Step 2: POST credentials + lt token. CAS will redirect (302) to
 * SERVICE_URL?ticket=ST-xxxx on success.
 */
async function submitLogin(client, { lt, eventId }) {
  const username = process.env.MBCCS_USERNAME;
  const password = process.env.MBCCS_PASSWORD;

  if (!username || !password) {
    throw new Error('MBCCS_USERNAME / MBCCS_PASSWORD not set in .env');
  }

  const form = new URLSearchParams({
    username,
    password,
    warn: 'false',
    lt,
    _eventId: eventId,
    submit: 'ĐĂNG NHẬP',
  });

  const res = await client.post(LOGIN_URL, form.toString(), {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Referer': LOGIN_URL,
    },
  });

  // With maxRedirects following automatically, axios stores the final
  // resolved URL here:
  const finalUrl =
    res.request?.res?.responseUrl ||
    res.request?._redirectable?._currentUrl ||
    '';

  const ticketMatch = finalUrl.match(/[?&]ticket=([^&]+)/);

  if (!ticketMatch) {
    // Login likely failed - wrong password, account locked, or CAS
    // returned the login page again with an error message.
    const $ = cheerio.load(res.data);
    const errorMsg = $('.errors, .alert, #msg').first().text().trim();
    throw new Error(
      `Login failed - no ticket returned. Final URL: ${finalUrl}. ` +
      (errorMsg ? `Server message: ${errorMsg}` : 'Check username/password.')
    );
  }

  return decodeURIComponent(ticketMatch[1]);
}

/**
 * Full login flow. Returns { ticket, client } - reuse `client` for
 * subsequent API calls since it carries the session cookie too.
 */
async function login() {
  const { client } = createSession();
  const { lt, eventId } = await fetchLoginTicket(client);
  const ticket = await submitLogin(client, { lt, eventId });
  return { ticket, client };
}

module.exports = { login };
