import { createRequire } from 'node:module';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildClock, NATIVE_FACE_HASHES, NATIVE_HASHES, isNativeVersion, sha256 } from './build-clock.mjs';

// Entry fingerprints from the actual rc.5 installation, not a local dependency tree.
// A value is one exact artifact hash, or the closed list of exact artifacts accepted for that entry:
// upstream rc.5 first, then our 0.2.2-rc.5-workain.N build where its compiled entry differs
// (harness-control#2588 WS-D/D3: workain/deepseek-harness 75cd4f3e95 changed dsh-llm, 3420699868 dsh-subagent;
// both hashes measured on the installed workain.47 and workain.48 trees). Never a pattern or a prefix.
const DEPENDENCIES = {
  '@deepseek-ai/schemastery': 'cfcbe46c7416bdb35ce891c252152bbf519e08199bede5930dd7cb880c65f1ef',
  '@deepseek-ai/cordis': '627409afa06a265f7253200d3bc4648e88805c39fd3768568eb9b9518a31fe8f',
  '@deepseek-ai/dsh-llm': [
    '1ed664800193b1ee9906fdb6fb79971a5a2817c20b939d151bc0ec596c5827d2',
    '8a9ba1e09f50ff4dfca6ae730ec72efbd0bac220f51991d85f661162f81dde1d',
  ],
  '@deepseek-ai/dsh-typert-protocol': '8d48ddbb4bbc62585ce5a4d3a7f53b39f55581b5320c1cae681766edd15ff8af',
  '@deepseek-ai/dsh-subagent': [
    '47837c0cd3cd8259fbdd14b7a477f3df3f928946c5b9e261f35a883411ba3697',
    'a6844658d22399281c53d6312c675e47fea41f1d54d1195e983f1bc66b410641',
    // workain/deepseek-harness#94 at 8696e8ff, computed from its sources before the build; the finished build must confirm it.
    'e5be44fcbf690e97dbb7b7422fa9d9215debb2694d0c35282d59d404db300749',
    // workain/deepseek-harness#127 at cc32cc36, computed from the file of build 61 and the changed source before the build;
    // the finished build must confirm it.
    '78d41791df3f33c256f81c4815dc3f05348c1bef79a235b552f63d916fd03cef',
  ],
  '@deepseek-ai/dsh-session': 'd9911b5e1585bcb142d03ce46eb2990b3fc7c254de5a76d3ffb124bd2469216c',
  '@deepseek-ai/dsh-session-persistence': 'cc0b6d3a224133af611b428d5a49020e300f86c3b4ba28037aeb219029bde3eb',
  '@js-temporal/polyfill': '21f067c54fa5f532f20a8e85e3d2401a3ae1cf60d85fafea6502f621dc93b167',
  '@deepseek-ai/dsh-util-time': '01a46863c3857b09172e80be271f61ad27d269bf1b933e20d852f46581fd9562',
  zod: '32e7efd49a94a765f6d10a1a0a3c02c50c246def17c80c6f0225f85525d98505',
  '@deepseek-ai/dsh-llm/brand': '6b70219e0478d3307d865309523e7e7be3f169b06c04f4eef0d49b54aaef72a2',
  '@deepseek-ai/dsh-storage-domain': 'c425203d549c358d0a72d6476cec32235e51ae8e98ef32cac8576bd4c9b217c2',
  '@deepseek-ai/dsh-schedule': NATIVE_HASHES,
};

// Deliberately bounded export-map handling for the fingerprinted installation.
// The polyfill does not export package.json; locate it from its require entry.
const DUAL_EXPORTS = {
  '@deepseek-ai/schemastery': {
    target: './lib/index.mjs',
    exports: { types: './lib/types/index.d.ts', import: './lib/index.mjs', require: './lib/index.cjs' },
  },
  '@js-temporal/polyfill': {
    target: './dist/index.esm.js',
    exports: [{
      import: { types: './index.d.ts', default: './dist/index.esm.js' },
      require: { types: './index.d.cts', default: './dist/index.cjs' },
      default: './dist/index.cjs',
    }, './dist/index.cjs'],
  },
  zod: {
    target: './index.js',
    exports: { '@zod/source': './src/index.ts', types: './index.d.cts', import: './index.js', require: './index.cjs' },
  },
};

function esmEntry(require, specifier) {
  const packageName = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier;
  const manifestFile = packageName === '@js-temporal/polyfill'
    ? resolve(dirname(require.resolve(packageName)), '../package.json')
    : require.resolve(packageName + '/package.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  const dual = DUAL_EXPORTS[specifier];
  const subpath = '.' + specifier.slice(packageName.length);
  const entry = manifest.exports?.[subpath];
  let target;
  if (dual) {
    if (JSON.stringify(entry) !== JSON.stringify(dual.exports)) throw new Error('Unsupported installed import export: ' + specifier);
    target = dual.target;
  } else {
    // Every other pinned entry has exactly types/default, in this order.
    if (!entry || Object.keys(entry).join(',') !== 'types,default') throw new Error('Unsupported installed default export: ' + specifier);
    target = entry.default;
  }
  return realpathSync(resolve(dirname(manifestFile), target));
}

export function clockModuleSource(installAnchor, { test = false } = {}) {
  if (typeof installAnchor !== 'string' || !installAnchor) throw new Error('Missing trusted profile installAnchor');
  const require = createRequire(realpathSync(installAnchor));
  const manifest = JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh-schedule/package.json'), 'utf8'));
  if (!isNativeVersion(manifest.version)) throw new Error('Unsupported native schedule version');
  // Resolve from the original importer, including any package-local dependencies.
  const nativeFile = esmEntry(require, '@deepseek-ai/dsh-schedule');
  const nativeRequire = createRequire(nativeFile);
  const imports = new Map();
  for (const [specifier, expected] of Object.entries(DEPENDENCIES)) {
    const file = esmEntry(nativeRequire, specifier);
    const accepted = typeof expected === 'string' ? [expected] : expected;
    if (!accepted.includes(sha256(readFileSync(file)))) throw new Error('Unsupported installed dependency artifact: ' + specifier);
    imports.set(specifier, pathToFileURL(file).href);
  }
  // The installed file itself is transformed, so each core build keeps its own timer code. buildClock checks its hash.
  return buildClock(readFileSync(nativeFile, 'utf8'), { test }).replace(/from "([^"]+)"/g, (full, specifier) => {
    if (specifier.startsWith('node:')) return full;
    const resolved = imports.get(specifier);
    if (!resolved) throw new Error('Unpinned import: ' + specifier);
    return 'from ' + JSON.stringify(resolved);
  });
}

export function loadClockModule(installAnchor, options) {
  const source = clockModuleSource(installAnchor, options);
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

async function nativeFace(installAnchor) {
  const faceFile = createRequire(realpathSync(installAnchor)).resolve('@deepseek-ai/dsh-schedule/typert');
  if (!NATIVE_FACE_HASHES.includes(sha256(readFileSync(faceFile)))) throw new Error('Unsupported native schedule Remote face');
  return (await import(pathToFileURL(faceFile).href)).TYPERT;
}

export const name = 'extended-schedule-clock-loader';
export const inject = ['profileContext', 'typert'];
export async function apply(ctx, config = {}) {
  let native, TYPERT;
  try {
    native = await loadClockModule(ctx.profileContext.installAnchor);
    TYPERT = await nativeFace(ctx.profileContext.installAnchor);
  } catch (error) {
    // This package has already disabled dsh's own scheduler, so nothing else runs the timers.
    ctx.logger.error('NO SCHEDULED TASK RUNS ON THIS HOST: this version of @local/dsh-extended-schedules does not fit the '
      + 'installed dsh build. Stored tasks are kept. Install the plugin version that belongs to this build and restart the Host. '
      + 'Cause: ' + String(error?.message ?? error));
    throw error;
  }
  // Disabling the original provider withdraws its strict face. Gateway forbids
  // SRC fallback for previously registered endpoints: retain the exact native
  // descriptor under the replacement's lifetime, not a permissive new schema.
  ctx.effect(()=>ctx.typert.register(TYPERT),'extended-clock: exact native strict Remote face');
  // Native Config validation/defaults and effective user values pass through here.
  await ctx.plugin(native.default, config);
  ctx.emit?.('schedule/changed');
}
