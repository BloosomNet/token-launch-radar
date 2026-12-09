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

function verifyWrittenBoard(boardPath: string, snapshot: ReturnType<typeof parseSnapshot>): boolean {
  const raw = readFileSync(boardPath, 'utf8');
  const parsed = JSON.parse(raw) as { rows?: unknown };
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rows) ? parsed.rows : null;

  const results: Array<{ name: string; pass: boolean; detail: string }> = [];
  const check = (name: string, pass: boolean, detail: string): void => {
    results.push({ name, pass, detail });
  };

  if (rows === null) {
    check('row_count_bounds', false, 'board.json has no rows array');
  } else {
    check('row_count_bounds', rows.length >= 100 && rows.length <= 4000, `${rows.length} rows in [100, 4000]`);

    const snapMap = new Map(snapshot.protocols.map((p) => [p.slug, p]));
    const seenSlugs = new Set<string>();
    const badSlugs: string[] = [];
    for (const r of rows as Array<Record<string, unknown>>) {
      const slug = r?.slug;
      const proto = typeof slug === 'string' ? snapMap.get(slug) : undefined;
      if (
        typeof slug !== 'string' ||
        slug.length < 1 ||
        slug.length > 128 ||
        /\s/.test(slug) ||
        seenSlugs.has(slug) ||
        proto === undefined ||
        proto.gecko_id !== null ||
        proto.symbol !== null ||
        proto.mcap_usd !== null
      ) {
        badSlugs.push(String(slug));
      } else {
        seenSlugs.add(slug);
      }
    }
    check('unique_slugs', badSlugs.length === 0, badSlugs.length === 0 ? `${seenSlugs.size} unique pre-token snapshot slugs` : `invalid slugs: ${badSlugs.slice(0, 5).join(', ')}`);

    const missingWl = snapshot.watchlist.filter((s) => !seenSlugs.has(s));
    check('watchlist_coverage', missingWl.length === 0, `${snapshot.watchlist.length - missingWl.length}/${snapshot.watchlist.length} covered`);

    const ranks = (rows as Array<Record<string, unknown>>).map((r) => r?.rank);
    const validRankNums = ranks.every((rk) => typeof rk === 'number' && Number.isSafeInteger(rk) && rk >= 1 && rk <= rows.length);
    const uniqueRankCount = new Set(ranks).size;
    check('ranks_1_to_n', validRankNums && uniqueRankCount === rows.length, `exact 1..${rows.length} (${uniqueRankCount} unique)`);

    const byRank = [...(rows as Array<Record<string, unknown>>)].sort((a, b) => Number(a.rank) - Number(b.rank));
    let monoOk = true;
    let monoDetail = 'non-increasing and non-constant';
    for (let i = 0; i < byRank.length; i++) {
      const v = byRank[i]?.implied_value_usd;
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 100_000_000_000_000) {
        monoOk = false;
        monoDetail = `invalid implied_value_usd at rank ${String(byRank[i]?.rank)}`;
        break;
      }
      if (i > 0 && v > (byRank[i - 1]!.implied_value_usd as number)) {
        monoOk = false;
        monoDetail = `value increased from rank ${String(byRank[i - 1]?.rank)} to ${String(byRank[i]?.rank)}`;
        break;
      }
    }
    if (monoOk && byRank.length >= 2 && byRank[0]!.implied_value_usd === byRank[byRank.length - 1]!.implied_value_usd) {
      monoOk = false;
      monoDetail = 'all implied_value_usd values are equal';
    }
    check('implied_value_monotonic', monoOk, monoDetail);

    let bandOk = true;
    let bandDetail = 'band_low <= implied <= band_high on every row';
    for (const r of rows as Array<Record<string, unknown>>) {
      const lo = r?.implied_low_usd;
      const mid = r?.implied_value_usd;
      const hi = r?.implied_high_usd;
      if (
        typeof lo !== 'number' || typeof mid !== 'number' || typeof hi !== 'number' ||
        !Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 1 || lo > mid || hi < mid
      ) {
        bandOk = false;
        bandDetail = `band does not bracket implied_value_usd on ${String(r?.slug)}`;
        break;
      }
    }
    check('confidence_band_brackets', bandOk, bandDetail);

    let stepsOk = true;
    let stepsDetail = 'all rows have 3..12 steps of 20..600 trimmed chars';
    for (const r of rows as Array<Record<string, unknown>>) {
      if (typeof r?.name !== 'string' || r.name.trim().length === 0) {
        stepsOk = false;
        stepsDetail = `empty name on ${String(r?.slug)}`;
        break;
      }
      const steps = r?.farm_steps;
      if (!Array.isArray(steps) || steps.length < 3 || steps.length > 12) {
        stepsOk = false;
        stepsDetail = `${String(r?.slug)} has ${Array.isArray(steps) ? steps.length : 'non-array'} farm_steps`;
        break;
      }
      for (const s of steps) {
        if (typeof s !== 'string' || s.trim().length < 20 || s.trim().length > 600) {
          stepsOk = false;
          stepsDetail = `${String(r?.slug)} has invalid farm step length`;
          break;
        }
      }
      if (!stepsOk) break;
    }
    check('farm_steps_bounds', stepsOk, stepsDetail);
  }

  let allPassed = true;
  for (const r of results) {
    if (!r.pass) allPassed = false;
    process.stdout.write(`${r.pass ? 'PASS' : 'FAIL'} ${r.name}: ${r.detail}\n`);
  }
  return allPassed;
}

function main(): void {
  const verifyMode = process.argv.includes('--verify');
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

  if (verifyMode) {
    const ok = verifyWrittenBoard(join(outDir, 'board.json'), snapshot);
    if (!ok) process.exit(1);
  }
}

main();
