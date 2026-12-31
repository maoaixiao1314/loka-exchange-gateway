// Asks the configured model to explain each company's latest risk report. Run it inside the engine's container.
// It reads and prints only. Each company costs one model request.
const base = `http://127.0.0.1:${process.env.PORT || 8080}/v1/markets`;
const headers = { Authorization: `Bearer ${process.env.POOL_ENGINE_OPERATOR_KEY}`, 'X-Actor-Id': 'risk-explain', 'Content-Type': 'application/json' };
async function call(path, body) {
  const res = await fetch(base + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
  const data = await res.json();
  if (!res.ok) throw new Error(data.code || `HTTP ${res.status}`);
  return data;
}
const only = process.argv[2];
try {
  const markets = (await call('')).markets.filter((m) => !only || m.name === only);
  if (!markets.length) throw new Error('No such company.');
  for (const m of markets) {
    const [latest] = (await call(`/${m.id}/risk-reports`)).reports;
    if (!latest) { console.log(`\n${m.name}: no report yet.`); continue; }
    const r = await call(`/${m.id}/risk-explain`, { day: latest.day });
    console.log(`\n${m.name} | ${r.day} | ${r.model}\n${r.commentary}`);
  }
} catch (err) {
  console.error(`Failed: ${err.message}`);
  process.exitCode = 1;
}
