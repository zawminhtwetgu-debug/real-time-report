// index.js
// Run with: node index.js
//
// Flow: CAS login -> validate ticket -> fetch WO list -> export to Excel

require('dotenv').config();
const XLSX = require('xlsx');
const path = require('path');
const { login } = require('./auth');
const { validateToken, getAllWoRecords } = require('./wo-client');

async function main() {
  console.log('1) Logging in via Mytel Passport (CAS)...');
  const { ticket, client } = await login();
  console.log('   -> Got ticket:', ticket);

  console.log('2) Validating token...');
  const { data: tokenInfo, authHeader } = await validateToken(client, ticket);
  console.log('   -> validateTokenVsa response:', JSON.stringify(tokenInfo).slice(0, 300));

  // TODO: Confirm the real field name for userId by checking the
  // validateTokenVsa response body (Network tab -> Preview) in DevTools.
  // Falling back to .env value if it's not present in the response.
  const userId =
    tokenInfo?.userId ||
    tokenInfo?.data?.userId ||
    tokenInfo?.user?.id ||
    process.env.MBCCS_USER_ID;

  if (!userId) {
    throw new Error(
      'Could not determine userId. Add MBCCS_USER_ID=379160 (your own id, ' +
      'seen in the earlier payload capture) to .env as a temporary fallback.'
    );
  }
  console.log('   -> userId:', userId);

  console.log('3) Fetching Work Order records...');
  const records = await getAllWoRecords(client, {
    ticket,
    userId,
    authHeader,
    pageSize: 100,
    // Example filter overrides - adjust as needed:
    // overrides: { statusSearchWeb: '1', woTypeId: 3 }
  });
  console.log(`   -> Retrieved ${records.length} records`);

  if (records.length === 0) {
    console.log('No records returned - check the filter payload / date range in wo-client.js');
    return;
  }

  console.log('4) Exporting to Excel...');
  const ws = XLSX.utils.json_to_sheet(records);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'WO Report');

  const outDir = path.join(__dirname, 'output');
  require('fs').mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `WO_Report_${new Date().toISOString().slice(0, 10)}.xlsx`);
  XLSX.writeFile(wb, outPath);

  console.log('Done! Saved to:', outPath);
}

main().catch((err) => {
  console.error('ERROR:', err.message);
  process.exit(1);
});
