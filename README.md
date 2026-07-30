# MBCCS/GNOC WO Auto-Report

Logs into the Mytel Passport (CAS) system, fetches Work Order data from
`wo-service/Wo/getListDataSearchWeb`, and exports it to Excel.

## ⚠️ Important - Run this on your OWN computer, not here

This code was written in a sandbox that has **no network access** to your
office's internal IP (`10.201.242.25`). You must copy this folder to your
work PC (the one that can already reach that address) and run it there.

## Setup (on your work PC)

1. Install Node.js (v18+) if not already installed.
2. Copy this whole `mbccs-scraper` folder to your PC.
3. Open a terminal in that folder and run:
   ```
   npm install
   ```
4. Copy `.env.example` to `.env`:
   ```
   copy .env.example .env
   ```
5. Edit `.env` and fill in your real username/password:
   ```
   MBCCS_USERNAME=your_actual_username
   MBCCS_PASSWORD=your_actual_password
   MBCCS_USER_ID=379160
   ```
   (`MBCCS_USER_ID` is a temporary fallback - see TODO below.)
6. Run it:
   ```
   node index.js
   ```
7. Check `output/WO_Report_<date>.xlsx` for the result.

## Known TODOs before this fully works

The login flow and payload were reverse-engineered from your DevTools
Network tab captures. A few things still need to be confirmed by you,
since I can't reach your internal server from here to test:

1. **userId source** - the WO search payload requires a numeric `userId`
   (379160 in your capture). Right now the code tries to read it from the
   `validateTokenVsa` response automatically; if that fails it falls back
   to `MBCCS_USER_ID` in `.env`. Open DevTools -> click `validateTokenVsa`
   -> **Response/Preview tab** and check whether `userId` (or similar) is
   in the JSON body. Tell me the field name and I'll fix `wo-client.js`.

2. **getListDataSearchWeb response shape** - I don't yet know the exact
   JSON structure of the response (e.g. `{ data: { list: [...] } }` vs
   `{ rows: [...] }`). Click that request in DevTools -> **Preview tab**
   -> expand the response and tell me the top-level key names so I can
   fix `getAllWoRecords()` in `wo-client.js`.

3. **Login error handling** - if login fails (wrong password, OTP
   required, account locked), the CAS server might respond differently
   than assumed. If `node index.js` throws a login error, paste the exact
   message here and I'll adjust `auth.js`.

## File overview

- `auth.js` - CAS login flow (GET login page -> scrape `lt` token -> POST
  credentials -> capture `ticket` from redirect)
- `wo-client.js` - API calls: `validateTokenVsa`, `getListDataSearchWeb`,
  and a pagination helper `getAllWoRecords`
- `index.js` - orchestrates login -> fetch -> Excel export
- `.env` - your credentials (never commit this / never share it)
