// Test Myanmar timezone conversion
function toMyanmarDateStr(isoStr) {
  const m = isoStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  const utcMs = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const localMs = utcMs + 6.5 * 60 * 60 * 1000;
  const d = new Date(localMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// July 23 2026, 17:30 UTC = July 24 00:00 Myanmar (boundary)
const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const y = new Date(); y.setDate(y.getDate() - 1);
const yesterdayStr = `${y.getFullYear()}-${pad(y.getMonth() + 1)}-${pad(y.getDate())}`;

console.log('NOW:', now.toISOString());
console.log('todayStr:', todayStr);
console.log('yesterdayStr:', yesterdayStr);

// Test a record with finishTime
const testDates = [
  '2026-07-22T18:00:00.000+0000',
  '2026-07-23T00:00:00.000+0000',
  '2026-07-23T12:00:00.000+0000',
  '2026-07-23T17:29:59.000+0000',
  '2026-07-23T17:30:00.000+0000',
  '2026-07-24T00:00:00.000+0000',
  '2026-07-24T03:00:00.000+0000',
];
console.log('\nTest conversions:');
for (const d of testDates) {
  const mm = toMyanmarDateStr(d);
  const isToday = mm === todayStr ? '← TODAY' : mm === yesterdayStr ? '← YESTERDAY' : '';
  console.log(`  ${d} → Myanmar ${mm} ${isToday}`);
}