import { createServer } from 'node:http';
import pg from 'pg';
import { workerConfig } from './config.mjs';
import { OVERLAP_MS, changesSync, fullSync } from './sync.mjs';
const settings = workerConfig(process.env);

const key = process.env.BMS_INTERNAL_SERVICE_KEY;
if (!key || key.length < 32) throw new Error('BMS_INTERNAL_SERVICE_KEY is required');
const pool = new pg.Pool({
  connectionString: settings.databaseUrl,
  max: settings.max,
  connectionTimeoutMillis: 1900,
});
pool.on('error',()=>console.error('Projection database connection closed'));
let lastSuccess=0;

const roots = {
  booking: process.env.BOOKING_API_URL || 'http://127.0.0.1:3021',
  dispatch: process.env.DISPATCH_API_URL || 'http://127.0.0.1:3022',
  completion: process.env.COMPLETION_API_URL || 'http://127.0.0.1:3023',
};

/** A BMS service's internal API: GET, or POST with a JSON body. */
async function source(service, path, body) {
  const response = await fetch(new URL(path, roots[service]), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-bms-service-key': key, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`${path.split('?')[0]} returned ${response.status}`);
  return response.json();
}

// Spec bms/0037: a full run on start and once an hour; in between, only what changed since the last run.
const fullEvery = Math.max(60_000, Number(process.env.PROJECTION_FULL_SYNC_MS) || 3_600_000);
let cursor = null;
let lastFull = 0;

export async function projectOnce({ full = false } = {}) {
  const started = new Date();
  const runFull = full || !cursor || started.getTime() - lastFull >= fullEvery;
  let result;
  try {
    result = runFull ? await fullSync(source, pool) : await changesSync(source, pool, new Date(cursor.getTime() - OVERLAP_MS));
  } catch (error) {
    // The next run is a full one, as the projection always was: nothing is missed, and it keeps
    // working even if the services' "changed since" routes aren't deployed yet.
    cursor = null;
    throw error;
  }
  cursor = started;
  if (runFull) lastFull = started.getTime();
  return result;
}

if (process.argv[1]?.endsWith('worker.mjs')) {
  const once = process.argv.includes('--once');
  const run = async () => {
    try { const result=await projectOnce({ full: once });lastSuccess=Date.now();console.log(JSON.stringify({ status: 'ok', ...result })); }
    catch (error) { const code=/^[0-9A-Z]{5}$/.test(error?.code??'')?error.code:'UPSTREAM_OR_DATABASE';console.error('Analytics projection failed ('+code+')'); if (once) process.exitCode = 1; }
  };
  if (!once) createServer((_req,res)=>{const ok=lastSuccess>0 && Date.now()-lastSuccess<Math.max(30000,3*Number(process.env.PROJECTION_INTERVAL_MS??10000));res.writeHead(ok?200:503,{'content-type':'application/json'});res.end(JSON.stringify({status:ok?'ok':'unavailable'}));}).listen(Number(process.env.PORT??3024),'0.0.0.0');
  await run();
  if (!once) {
    const interval = Math.max(1000, Number(process.env.PROJECTION_INTERVAL_MS) || 10000);
    const repeat = async () => { await run(); setTimeout(repeat, interval); };
    setTimeout(repeat, interval);
  } else await pool.end();
}
