// Runs wrangler with the CrossTalk version baked in. src/version.ts reads
// package.json at runtime under Node; a Worker has no package.json to read, so
// the version is passed as the same __CROSSTALK_VERSION__ define the standalone
// bundle uses (scripts/bundle.mjs).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8'));
const args = [...process.argv.slice(2), '--define', `__CROSSTALK_VERSION__:${JSON.stringify(pkg.version)}`];
const bin = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const run = spawnSync(process.execPath, [bin, ...args], { stdio: 'inherit', cwd: fileURLToPath(new URL('..', import.meta.url)) });
process.exit(run.status ?? 1);
