import initCycleTLS from 'cycletls';

const TEST_ADDRESS = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

const ENDPOINTS = [
  { name: 'FOMO', tag: 'event_fomo', min_amount_usd: 500 },
  { name: 'KOL', tag: 'kol', min_amount_usd: null },
  { name: 'PUMP', tag: 'event_pumpfun', min_amount_usd: 500 },
  { name: 'AXIOM', tag: 'event_axiom', min_amount_usd: 500 },
];

async function testSingleToken() {
  console.log('=== Test 1: Llamar los 4 endpoints para UN token ===');
  const client = await initCycleTLS();
  
  const results = {};
  const start = Date.now();
  
  for (const ep of ENDPOINTS) {
    try {
      let url = `https://gmgn.ai/vas/api/v1/agged_token_trades/sol/${TEST_ADDRESS}?period=30s&tag=${ep.tag}&limit=100`;
      if (ep.min_amount_usd) url += `&min_amount_usd=${ep.min_amount_usd}`;
      
      const resp = await client(url, {
        client: 'chrome131',
        headers: {
          'Accept': 'application/json, text/plain, */*',
          'Referer': 'https://gmgn.ai/',
          'Origin': 'https://gmgn.ai',
        },
      }, 'GET');
      
      const ok = resp.status === 200;
      let count = 0;
      if (ok) {
        let data = resp.data;
        if (typeof data === 'string') data = JSON.parse(data);
        if (Buffer.isBuffer(data)) data = JSON.parse(data.toString('utf8'));
        if (data.code === 0 && data.data?.trades) {
          const unique = new Set();
          for (const group of data.data.trades) {
            for (const trade of (group.trades || [])) {
              if (ep.name === 'KOL') {
                if (trade.buy_count > 0 && trade.name) unique.add(trade.wallet_address);
              } else {
                if (trade.buy_count > 0 && trade.buy_usd_amount) unique.add(trade.wallet_address);
              }
            }
          }
          count = unique.size;
        }
      }
      results[ep.name] = { status: resp.status, ok, count, error: ok ? null : 'HTTP ' + resp.status };
    } catch (err) {
      results[ep.name] = { status: 'ERROR', ok: false, count: 0, error: err.message };
    }
  }
  
  console.log('Tiempo total:', Date.now() - start, 'ms');
  console.log('Resultados:', JSON.stringify(results, null, 2));
  
  const allOk = Object.values(results).every(r => r.ok);
  console.log('Todos OK:', allOk);
  return allOk;
}

async function testMultipleTokens(tokenCount = 5) {
  console.log(`\n=== Test 2: Llamar 4 endpoints para ${tokenCount} tokens ===\n`);
  const client = await initCycleTLS();
  
  const tokens = [TEST_ADDRESS]; // reusamos el mismo para test rápido
  // Si quieres más direcciones reales, agrégalas aquí
  
  const start = Date.now();
  let successCount = 0;
  let errorCount = 0;
  
  for (let i = 0; i < tokenCount; i++) {
    const addr = tokens[i % tokens.length];
    console.log(`\nToken ${i+1}/${tokenCount}: ${addr.slice(0,8)}...`);
    
    // Llamar los 4 endpoints en paralelo para este token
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
        return { ep: ep.name, status: 'ERROR', ok: false, error: err.message };
      }
    });
    
    const results = await Promise.all(promises);
    const allOk = results.every(r => r.ok);
    if (allOk) successCount++;
    else errorCount++;
    
    console.log(`  ${results.map(r => r.ep + ':' + (r.ok ? 'OK' : 'FAIL')).join(', ')}`);
    
    // Pequeña pausa entre tokens para no saturar
    await new Promise(r => setTimeout(r, 500));
  }
  
  console.log(`\nResultado: ${successCount}/${tokenCount} tokens exitosos, ${errorCount} con errores`);
  console.log('Tiempo total:', Date.now() - start, 'ms');
}

async function main() {
  const test1 = await testSingleToken();
  if (test1) {
    await testMultipleTokens(5);
  } else {
    console.log('\nTest 1 falló, no se continúa con Test 2');
  }
  process.exit(0);
}

main().catch(err => {
  console.error('Error fatal:', err.message);
  process.exit(1);
});
