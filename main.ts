// Token Launch Radar entrypoint (Node 22+, standard library only).
// Reads the sealed snapshot, evaluates pre-token protocols via lib/model.ts,
// writes board.json + data.js, copies dashboard/ and screenshots/ to the output
// directory, and emits dossier.json via vendor/makefun-board.ts.

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRadar, dataScript, parseSnapshot, verifyBoardGate } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const REPO_ROOT = fileURLToPath(new URL('.', import.meta.url));
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const VALID_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readFlag(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(`--${flag}`);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1]!;
  }
  const eqPrefix = `--${flag}=`;
  const eqArg = process.argv.find((arg) => arg.startsWith(eqPrefix));
  return eqArg === undefined ? fallback : eqArg.slice(eqPrefix.length);
}

function copyTree(srcDir: string, dstDir: string): string[] {
  if (!existsSync(srcDir)) return [];
  mkdirSync(dstDir, { recursive: true });
  const copied: string[] = [];
  const entries = readdirSync(srcDir).sort(byCodeUnit);
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const srcPath = join(srcDir, name);
    const dstPath = join(dstDir, name);
    const st = statSync(srcPath);
    if (st.isDirectory()) {
      for (const nested of copyTree(srcPath, dstPath)) {
        copied.push(`${name}/${nested}`);
      }
    } else if (st.isFile()) {
      copyFileSync(srcPath, dstPath);
      copied.push(name);
    }
  }
  return copied;
}

function main(): void {
  const inputArg = readFlag('input', '/input');
  const snapshotPath = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
  if (!existsSync(snapshotPath)) {
    process.stderr.write(`token-radar: snapshot not found at ${snapshotPath}\n`);
    process.exit(2);
  }

  const outDir = readFlag('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');
  const rawSnapshot = readFileSync(snapshotPath, 'utf8');
  const snapshot = parseSnapshot(rawSnapshot);
  const { board, radar } = buildRadar(snapshot);

  const gateError = verifyBoardGate(board, snapshot);
  if (gateError !== null) {
    process.stderr.write(`token-radar: board failed gate validation: ${gateError}\n`);
    process.exit(1);
  }

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
  writeFileSync(join(outDir, 'data.js'), dataScript(radar));

  const dashFiles = copyTree(join(REPO_ROOT, 'dashboard'), join(outDir, 'dashboard'));
  const shotFiles = copyTree(join(REPO_ROOT, 'screenshots'), join(outDir, 'screenshots'));

  let dossierWritten = false;
  if (shotFiles.length > 0) {
    for (const name of shotFiles) {
      if (!VALID_NAME.test(name)) {
        process.stderr.write(`token-radar: invalid screenshot filename "${name}"\n`);
        process.exit(1);
      }
    }
    const dossierBytes = buildDossier(outDir, {
      text_max_bytes: TEXT_MAX_BYTES,
      screenshots: SCREENSHOT_CAPS,
      dashboard: DASHBOARD_CAPS,
    });
    writeFileSync(join(outDir, 'dossier.json'), dossierBytes);
    dossierWritten = true;
  } else {
    process.stderr.write('token-radar: screenshots/ is empty; skipped dossier.json until screenshots are generated\n');
  }

  process.stdout.write(
    `token-radar: scanned=${snapshot.protocols.length} watchlist=${snapshot.watchlist.length} board=${board.length} early=${radar.early_size} live=${radar.live_token_total}\n` +
      `token-radar: wrote board.json, data.js, dashboard (${dashFiles.length} files), screenshots (${shotFiles.length} files)${dossierWritten ? ', dossier.json' : ''}\n`,
  );
}

main();
