#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLandingBuilt } from './lib/bff-server.mjs';
import { bootE2EStack } from './lib/env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const E2E_ROOT = __dirname;
const SMOKE_TEST_PATH = path.join(E2E_ROOT, 'lib', 'infra-smoke.test.mjs');

const FEATURE_IDS = Array.from({ length: 22 }, (_, i) => `F${String(i + 1).padStart(2, '0')}`);

const TIER_CONFIG = Object.freeze({
  1: { label: 'Tier 1 — Feature Coverage', dir: path.join(E2E_ROOT, 'tier1'), minTests: 110, minPerFeature: 5 },
  2: { label: 'Tier 2 — Boundary & Corner Cases', dir: path.join(E2E_ROOT, 'tier2'), minTests: 110, minPerFeature: 5 },
  3: { label: 'Tier 3 — Cross-Feature Combinations', dir: path.join(E2E_ROOT, 'tier3'), minTests: 22, minPerFeature: 0 },
  4: { label: 'Tier 4 — Real-World Scenarios', dir: path.join(E2E_ROOT, 'tier4'), minTests: 11, minPerFeature: 0 },
});
const TOTAL_MIN_TESTS = 253;

function printUsage() {
  console.log(`Usage: node tests/e2e/run.mjs [options]

Options:
  --tier <1|2|3|4|all>   Select tier(s) to run, list, or count (default: all)
  --smoke                Run ONLY tests/e2e/lib/infra-smoke.test.mjs against full E2E stack
  --list                 List discovered tier test files, test IDs, and F01–F22 coverage (no Docker)
  --count                Print structured test counts vs tier/feature thresholds (no Docker)
  --strict               Exit non-zero on --list/--count if any threshold is unmet
  --filter <pattern>     Forward --test-name-pattern=<pattern> to node --test
  --concurrency <n>      Forward --test-concurrency=<n> to node --test
  -h, --help             Show this help message`);
}

function parseArgs(argv) {
  const opts = {
    tier: 'all',
    smoke: false,
    list: false,
    count: false,
    strict: false,
    filter: null,
    concurrency: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--smoke') {
      opts.smoke = true;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--count') {
      opts.count = true;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else if (arg === '--tier') {
      const val = argv[++i];
      if (!val || !['1', '2', '3', '4', 'all'].includes(val)) {
        throw new Error(`Invalid --tier value: ${val || '(missing)'}`);
      }
      opts.tier = val;
    } else if (arg.startsWith('--tier=')) {
      const val = arg.slice('--tier='.length);
      if (!['1', '2', '3', '4', 'all'].includes(val)) {
        throw new Error(`Invalid --tier value: ${val}`);
      }
      opts.tier = val;
    } else if (arg === '--filter') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --filter');
      opts.filter = val;
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice('--filter='.length);
    } else if (arg === '--concurrency') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1) throw new Error(`Invalid --concurrency value`);
      opts.concurrency = val;
    } else if (arg.startsWith('--concurrency=')) {
      const val = Number(arg.slice('--concurrency='.length));
      if (!Number.isInteger(val) || val < 1) throw new Error(`Invalid --concurrency value`);
      opts.concurrency = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function selectedTierNums(tierOpt) {
  return tierOpt === 'all' ? [1, 2, 3, 4] : [Number(tierOpt)];
}

function discoverTierFiles(tierNum) {
  const dir = TIER_CONFIG[tierNum].dir;
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.test.mjs'))
    .map((e) => path.join(dir, e.name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const TIER_TAG_RE = Object.freeze({
  1: /\bT1-F(0[1-9]|1[0-9]|2[0-2])-\d{2,}\b/,
  2: /\bT2-F(0[1-9]|1[0-9]|2[0-2])-\d{2,}\b/,
  3: /\bT3-\d{2,}\b/,
  4: /\bT4-\d{2,}\b/,
});

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'new', 'await', 'yield', 'else', 'of',
]);
const REGEX_PREV_PUNCTS = new Set([
  '(', '[', '{', ',', ';', ':', '=', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>', '=>',
]);

function canStartRegex(prevTok) {
  if (!prevTok) return true;
  if (prevTok.type === 'PUNCT') return REGEX_PREV_PUNCTS.has(prevTok.value);
  if (prevTok.type === 'IDENT') return REGEX_PREV_KEYWORDS.has(prevTok.value);
  return false;
}

function readStringLiteral(src, startIdx, quote) {
  let i = startIdx + 1;
  let out = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      if (i + 1 < src.length) {
        const next = src[i + 1];
        if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else out += next;
        i += 2;
        continue;
      }
      i += 1;
      break;
    }
    if (ch === quote) {
      return { value: out, nextIdx: i + 1 };
    }
    out += ch;
    i += 1;
  }
  return { value: out, nextIdx: i };
}

function scanJsTokens(src, startIdx = 0, stopOnBraceClose = false) {
  const tokens = [];
  let i = startIdx;
  let braceDepth = 0;

  while (i < src.length) {
    const ch = src[i];

    // Whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i = Math.min(src.length, i + 2);
      continue;
    }

    // String literals
    if (ch === "'" || ch === '"') {
      const { value, nextIdx } = readStringLiteral(src, i, ch);
      tokens.push({ type: 'STR', value, dynamic: false });
      i = nextIdx;
      continue;
    }

    // Template literal (handles ${...} expressions cleanly)
    if (ch === '`') {
      i += 1;
      let out = '';
      let dynamic = false;
      while (i < src.length) {
        const tc = src[i];
        if (tc === '\\') {
          if (i + 1 < src.length) {
            out += src[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (tc === '$' && src[i + 1] === '{') {
          dynamic = true;
          const inner = scanJsTokens(src, i + 2, true);
          i = inner.nextIdx;
          continue;
        }
        if (tc === '`') {
          i += 1;
          break;
        }
        out += tc;
        i += 1;
      }
      tokens.push({ type: 'STR', value: out, dynamic });
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex(tokens[tokens.length - 1] || null)) {
      i += 1;
      let inClass = false;
      while (i < src.length) {
        const rc = src[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          i += 1;
          while (i < src.length && /[a-z]/i.test(src[i])) i += 1;
          break;
        } else if (rc === '\n') {
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'REGEX' });
      continue;
    }

    // Track braces when inside template ${...}
    if (stopOnBraceClose) {
      if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        if (braceDepth === 0) {
          return { tokens, nextIdx: i + 1 };
        }
        braceDepth -= 1;
      }
    }

    // Multi-char punctuators relevant to member/arrow checks
    if (ch === '?' && src[i + 1] === '.') {
      tokens.push({ type: 'PUNCT', value: '?.' });
      i += 2;
      continue;
    }
    if (ch === '=' && src[i + 1] === '>') {
      tokens.push({ type: 'PUNCT', value: '=>' });
      i += 2;
      continue;
    }

    // Identifiers
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[\w$]/.test(src[end])) end += 1;
      tokens.push({ type: 'IDENT', value: src.slice(i, end) });
      i = end;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < src.length && /[\w.]/.test(src[end])) end += 1;
      tokens.push({ type: 'NUM' });
      i = end;
      continue;
    }

    // Single-char punctuator
    tokens.push({ type: 'PUNCT', value: ch });
    i += 1;
  }

  return { tokens, nextIdx: i };
}

function extractTestCases(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const { tokens } = scanJsTokens(src);
  const tests = [];
  let testCallParenDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (testCallParenDepth > 0) {
      if (tok.type === 'PUNCT' && tok.value === '(') testCallParenDepth += 1;
      else if (tok.type === 'PUNCT' && tok.value === ')') testCallParenDepth -= 1;
      continue;
    }
    if (tok.type === 'IDENT' && (tok.value === 'test' || tok.value === 'it')) {
      const prev = i > 0 ? tokens[i - 1] : null;
      const next = i + 1 < tokens.length ? tokens[i + 1] : null;
      const isMemberOrDecl =
        prev &&
        ((prev.type === 'PUNCT' && (prev.value === '.' || prev.value === '?.')) ||
          (prev.type === 'IDENT' && prev.value === 'function'));
      if (!isMemberOrDecl && next && next.type === 'PUNCT' && next.value === '(') {
        const arg1 = i + 2 < tokens.length ? tokens[i + 2] : null;
        if (arg1 && arg1.type === 'STR' && !arg1.dynamic) {
          tests.push(arg1.value.replace(/\s+/g, ' ').trim());
        }
        testCallParenDepth = 1;
        i += 1; // advance to '(' so loop resumes inside call args
      }
    }
  }
  return tests;
}

function inspectTiers(tierNums) {
  const perTier = {};
  let totalTests = 0;
  let totalFiles = 0;
  const unmet = [];

  for (const num of tierNums) {
    const cfg = TIER_CONFIG[num];
    const files = discoverTierFiles(num);
    const tagRe = TIER_TAG_RE[num];
    const fileEntries = files.map((filePath) => {
      const allCases = extractTestCases(filePath);
      const cases = tagRe ? allCases.filter((name) => tagRe.test(name)) : allCases;
      const untaggedCases = tagRe ? allCases.filter((name) => !tagRe.test(name)) : [];
      return {
        file: path.relative(E2E_ROOT, filePath),
        absPath: filePath,
        count: cases.length,
        cases,
        untaggedCases,
      };
    });

    const tierCount = fileEntries.reduce((sum, f) => sum + f.count, 0);
    totalFiles += fileEntries.length;
    totalTests += tierCount;

    const featureCounts = Object.fromEntries(FEATURE_IDS.map((f) => [f, 0]));
    if (num === 1 || num === 2) {
      const featureTagRe = new RegExp(`\\bT${num}-F(0[1-9]|1[0-9]|2[0-2])-\\d{2,}\\b`);
      for (const fe of fileEntries) {
        for (const name of fe.cases) {
          const match = featureTagRe.exec(name);
          if (match) {
            const fid = `F${match[1]}`;
            featureCounts[fid] += 1;
          }
        }
      }
      for (const fid of FEATURE_IDS) {
        if (featureCounts[fid] < cfg.minPerFeature) {
          unmet.push(`Tier ${num} ${fid}: ${featureCounts[fid]}/${cfg.minPerFeature}`);
        }
      }
    }

    if (tierCount < cfg.minTests) {
      unmet.push(`Tier ${num} total: ${tierCount}/${cfg.minTests}`);
    }

    perTier[num] = {
      tier: num,
      label: cfg.label,
      minTests: cfg.minTests,
      minPerFeature: cfg.minPerFeature,
      files: fileEntries,
      fileCount: fileEntries.length,
      testCount: tierCount,
      featureCounts: num === 1 || num === 2 ? featureCounts : null,
      thresholdMet: tierCount >= cfg.minTests,
    };
  }

  if (tierNums.length === 4 && totalTests < TOTAL_MIN_TESTS) {
    unmet.push(`Overall total: ${totalTests}/${TOTAL_MIN_TESTS}`);
  }

  return {
    perTier,
    totalFiles,
    totalTests,
    totalMin: tierNums.length === 4 ? TOTAL_MIN_TESTS : tierNums.reduce((s, n) => s + TIER_CONFIG[n].minTests, 0),
    allThresholdsMet: unmet.length === 0,
    unmet,
  };
}

function handleList(summary, strict) {
  console.log('CoBo E2E Test Manifest (static scan; lib/** excluded)\n');
  for (const num of Object.keys(summary.perTier)) {
    const t = summary.perTier[num];
    console.log(`[Tier ${t.tier}] ${t.label}: ${t.testCount} tests across ${t.fileCount} files (threshold >= ${t.minTests})`);
    for (const fe of t.files) {
      console.log(`  - ${fe.file} (${fe.count})`);
      for (const c of fe.cases) {
        console.log(`      * ${c}`);
      }
      if (fe.untaggedCases.length > 0) {
        console.log(`      ! Ignored ${fe.untaggedCases.length} untagged test(s) missing Tier ${t.tier} prefix`);
      }
    }
    if (t.featureCounts) {
      const breakdown = FEATURE_IDS.map((f) => `${f}:${t.featureCounts[f]}`).join(' ');
      console.log(`  Features: ${breakdown}`);
    }
    console.log('');
  }
  console.log(`Total: ${summary.totalTests} tests across ${summary.totalFiles} files (threshold >= ${summary.totalMin})`);
  if (!summary.allThresholdsMet) {
    console.log(`Unmet thresholds (${summary.unmet.length}): ${summary.unmet.join(', ')}`);
  } else {
    console.log('All tier and feature thresholds MET.');
  }
  return strict && !summary.allThresholdsMet ? 1 : 0;
}

function handleCount(summary, strict) {
  const payload = {
    tiers: Object.fromEntries(
      Object.entries(summary.perTier).map(([num, t]) => [
        `tier${num}`,
        {
          files: t.fileCount,
          tests: t.testCount,
          minTests: t.minTests,
          thresholdMet: t.thresholdMet,
          ...(t.featureCounts ? { features: t.featureCounts, minPerFeature: t.minPerFeature } : {}),
        },
      ])
    ),
    totalFiles: summary.totalFiles,
    totalTests: summary.totalTests,
    totalMin: summary.totalMin,
    allThresholdsMet: summary.allThresholdsMet,
    unmet: summary.unmet,
  };
  console.log(JSON.stringify(payload, null, 2));
  return strict && !summary.allThresholdsMet ? 1 : 0;
}

const PRESERVED_COBO_VARS = new Set([
  'COBO_PG_IMAGE',
  'COBO_E2E_PG_URL',
  'COBO_TEST_PG_URL',
  'COBO_ALLOW_EXTERNAL_PG',
  'COBO_E2E_SKIP_BUILD',
  'COBO_E2E_BFF_MODE',
  'COBO_E2E_DASHBOARD_URL',
]);

function buildIsolatedBaseEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (
      k.startsWith('VOLCANO_') ||
      k.startsWith('PEY_') ||
      k.startsWith('APNS_') ||
      k.startsWith('GOOGLE_') ||
      k.startsWith('PG') ||
      k === 'DATABASE_URL' ||
      (k.startsWith('COBO_') && !PRESERVED_COBO_VARS.has(k))
    ) {
      continue;
    }
    env[k] = v;
  }
  return env;
}

function buildManagedChildEnv(stack) {
  return {
    ...buildIsolatedBaseEnv(),
    COBO_E2E_SHARED_MANAGED: '1',
    COBO_E2E_PG_URL: stack.urls.pg,
    COBO_E2E_VOLCANO_URL: stack.urls.volcano,
    COBO_E2E_BFF_URL: stack.urls.bff,
    COBO_E2E_WEB_URL: stack.urls.web,
    COBO_E2E_PEY_URL: stack.urls.pey,
    COBO_E2E_APNS_URL: stack.urls.apnsSandbox,
    COBO_E2E_APNS_SANDBOX_URL: stack.urls.apnsSandbox,
    COBO_E2E_APNS_PROD_URL: stack.urls.apnsProd,
    COBO_E2E_GOOGLE_URL: stack.urls.google,
    COBO_E2E_ANON_KEY: stack.keys.anonKey,
    COBO_E2E_SERVICE_KEY: stack.keys.serviceKey,
    COBO_E2E_CRON_SECRET: stack.keys.cronSecret,
    COBO_E2E_PEY_WEBHOOK_SECRET: stack.keys.peyWebhookSecret,
    COBO_E2E_PEY_LIVE_WEBHOOK_SECRET: stack.keys.peyLiveWebhookSecret,
    COBO_E2E_PEY_API_KEY: stack.keys.peyApiKey,
    COBO_E2E_CONTROL_URL: stack.urls.control || '',
    COBO_E2E_CONTROL_SECRET: stack.keys.controlSecret || '',
  };
}

function runNodeTestFiles(files, childEnv, opts) {
  return new Promise((resolve, reject) => {
    const args = ['--test'];
    if (opts.filter) args.push(`--test-name-pattern=${opts.filter}`);
    if (opts.concurrency) args.push(`--test-concurrency=${opts.concurrency}`);
    args.push(...files);

    const child = spawn(process.execPath, args, {
      cwd: path.resolve(E2E_ROOT, '../..'),
      env: childEnv,
      stdio: 'inherit',
    });

    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) resolve(1);
      else resolve(code ?? 1);
    });
  });
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printUsage();
    process.exit(1);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const tierNums = selectedTierNums(opts.tier);

  if (opts.list || opts.count) {
    const summary = inspectTiers(tierNums);
    const code = opts.list ? handleList(summary, opts.strict) : handleCount(summary, opts.strict);
    process.exit(code);
  }

  const fileBatches = [];
  if (opts.smoke) {
    if (!fs.existsSync(SMOKE_TEST_PATH)) {
      console.error(`Smoke test file missing: ${SMOKE_TEST_PATH}`);
      process.exit(1);
    }
    fileBatches.push({ label: 'E2E-0 Infra Smoke', files: [SMOKE_TEST_PATH] });
  } else {
    for (const num of tierNums) {
      const files = discoverTierFiles(num);
      if (files.length === 0) {
        console.error(`No .test.mjs files found for Tier ${num} in ${TIER_CONFIG[num].dir}`);
        process.exit(1);
      }
      fileBatches.push({ label: TIER_CONFIG[num].label, files });
    }
  }

  // Strip host stack env vars in coordinator before booting disposable E2E stack
  for (const k of Object.keys(process.env)) {
    if (
      k.startsWith('VOLCANO_') ||
      k.startsWith('PEY_') ||
      k.startsWith('APNS_') ||
      k.startsWith('GOOGLE_') ||
      k.startsWith('PG') ||
      k === 'DATABASE_URL' ||
      (k.startsWith('COBO_') && !PRESERVED_COBO_VARS.has(k))
    ) {
      delete process.env[k];
    }
  }

  await ensureLandingBuilt();

  let stack = null;
  let shuttingDown = false;
  const teardownAll = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (stack) {
      await stack.stop();
      stack = null;
    }
  };

  const onSignal = (sig) => {
    console.error(`\nReceived ${sig}; tearing down E2E infrastructure...`);
    teardownAll().finally(() => process.exit(1));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let exitCode = 0;
  try {
    stack = await bootE2EStack({ enableControlServer: true, bff: { autoBuild: false } });
    const childEnv = buildManagedChildEnv(stack);

    for (const batch of fileBatches) {
      console.log(`\n==> Running ${batch.label} (${batch.files.length} file${batch.files.length === 1 ? '' : 's'})`);
      const code = await runNodeTestFiles(batch.files, childEnv, opts);
      if (code !== 0) {
        exitCode = code;
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await teardownAll();
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
