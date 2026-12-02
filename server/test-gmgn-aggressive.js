import initCycleTLS from 'cycletls';

const TEST_ADDRESSES = [
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyEXTt1', // USDC
  'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', // BONK
  '9WzDXwBbmkg8vTbNXuo1GzZVJk7BKp9g8w6N1pSgTJw', // algo
  'So11111111111111111111111111111111111111112', // SOL
];

const ENDPOINTS = [
  { name: 'FOMO', tag: 'event_fomo', min_amount_usd: 500 },
  { name: 'KOL', tag: 'kol', min_amount_usd: null },
  { name: 'PUMP', tag: 'event_pumpfun', min_amount_usd: 500 },
  { name: 'AXIOM', tag: 'event_axiom', min_amount_usd: 500 },
];

async function main() {
  const client = await initCycleTLS();
  let totalOk = 0;
  let totalFail = 0;
  let failAt = null;
  
  console.log('Probando sin pausa entre tokens...\n');
  
  for (let i = 0; i < 30; i++) {
    const addr = TEST_ADDRESSES[i % TEST_ADDRESSES.length];
    const start = Date.now();
    
    const promises = ENDPOINTS.map(async (ep) => {
      try {
        let url = `https://gmgn.ai/vas/api/v1/agged_token_trades/sol/${addr}?period=30s&tag=${ep.tag}&limit=100`;
        if (ep.min_amount_usd) url += `&min_amount_usd=${ep.min_amount_usd}`;
        
        const resp = await client(url, {
          client: 'chrome131',
          headers: {
            'Accept': 'application/json, text/plain, */*',
            'Referer': 'https://gmgn.ai/',
            'Origin': 'https://gmgn.ai',
          },
        }, 'GET');
        
        return { ep: ep.name, status: resp.status, ok: resp.status === 200 };
      } catch (err) {
        return { ep: ep.name, status: 'ERROR', ok: false };
      }
    });
    
    const results = await Promise.all(promises);
    const allOk = results.every(r => r.ok);
    
    if (allOk) {
      totalOk++;
      if (i < 5 || i % 10 === 0) console.log(`Token ${i+1}: ${results.map(r => r.ep[0]+':'+(r.ok?'O':'F')).join('')} OK (${Date.now()-start}ms)`);
    } else {
      totalFail++;
      if (!failAt) failAt = i + 1;
      console.log(`Token ${i+1}: ${results.map(r => r.ep[0]+':'+(r.ok?'O':'F')).join('')} FAIL (${Date.now()-start}ms)`);
      if (totalFail >= 3) break;
    }
    
    // Pausa mínima de 100ms
    await new Promise(r => setTimeout(r, 100));
  }
  
  console.log(`\nResultado: ${totalOk} OK, ${totalFail} FAIL`);
  if (failAt) console.log('Primer fallo en token #:', failAt);
  
  process.exit(0);
}

main().catch(err => {
  console.error('Error fatal:', err.message);
  process.exit(1);
});
