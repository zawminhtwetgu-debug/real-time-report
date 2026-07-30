const http = require('http');
http.get('http://localhost:3000/api/dashboard', (res) => {
  let body = '';
  res.on('data', (c) => body += c);
  res.on('end', () => {
    const j = JSON.parse(body);
    console.log('total:', j.total);
    console.log('statuses:', JSON.stringify(j.summary.byStatus));
    console.log('frequency partners:', j.frequency.partners.length);
    console.log('VCM _closedToday:', j.frequency.data.VCM?._closedToday);
    console.log('VCM _closedYesterday:', j.frequency.data.VCM?._closedYesterday);
    console.log('filteredClosed:', JSON.stringify(j.filteredClosed));
    const tk = j.townshipKpi;
    console.log('Hlaingtharya _closedToday:', tk.data['Hlaingtharya']?._closedToday);
    console.log('Hlaingtharya _closedYesterday:', tk.data['Hlaingtharya']?._closedYesterday);
  });
});
