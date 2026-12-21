// Local shortcut for the BMS demo (spec bms/0030): run each service's own `npm run seed` in the
// running containers, in the order the suite reseed and the staging jobs use, then project once.
import { assertSeedAllowed } from './seed-guard.mjs';
import { reportSeedFailure, seedError } from './demo-common.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const compose = resolve(workspace, 'docker-compose.bms.yml');
function run(service, args) {
  const env = process.env.SEED_ALLOW ? ['-e', `SEED_ALLOW=${process.env.SEED_ALLOW}`] : [];
  const result = spawnSync('docker', ['compose', '-f', compose, 'exec', '-T', ...env, service, ...args], { cwd: workspace, stdio: 'inherit' });
  if (result.status !== 0) throw seedError('SEED_STEP_FAILED_' + service.toUpperCase().replaceAll('-', '_'));
}
async function main() {
  assertSeedAllowed();
  for (const service of ['bms-booking', 'bms-dispatch', 'bms-completion', 'bms-analytics']) run(service, ['npm', 'run', 'seed', '--silent']);
  // The projection worker catches up by itself; this only makes the reports current right away.
  run('bms-analytics-projection', ['npm', 'run', 'once', '--silent']);
  console.log('BMS demo seed complete. No auth accounts or VMMMS trucks were created.');
}
main().catch(reportSeedFailure);
