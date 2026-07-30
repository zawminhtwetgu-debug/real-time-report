const fs = require('fs');
const j = JSON.parse(fs.readFileSync('/c/Users/User/Desktop/Real Time Report - Copy/tmp_dash.json', 'utf8'));
console.log('total:', j.total);
const vcm = j.frequency.data.VCM || {};
console.log('VCM _closedToday:', vcm._closedToday, '_closedYesterday:', vcm._closedYesterday);
const tk = j.townshipKpi;
const h = tk.data['Hlaingtharya'] || {};
console.log('Hlaingtharya _closedToday:', h._closedToday, '_closedYesterday:', h._closedYesterday);
console.log('filteredClosed:', JSON.stringify(j.filteredClosed));
const allPartners = Object.keys(j.frequency.data);
for (const p of allPartners) {
  const r = j.frequency.data[p];
  console.log(p, '_closedToday:', r._closedToday, '_closedYesterday:', r._closedYesterday);
}