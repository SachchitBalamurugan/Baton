// Bundles the renderer (esbuild) and copies its static files into dist/renderer.
// Also typechecks the renderer with its own tsconfig (DOM lib, no emit) unless --no-check.
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'src', 'renderer');
const out = path.join(root, 'dist', 'renderer');
const watch = process.argv.includes('--watch');

if (!process.argv.includes('--no-check')) {
  const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const r = spawnSync(process.execPath, [tsc, '-p', path.join(src, 'tsconfig.json')], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('renderer typecheck failed');
    process.exit(r.status || 1);
  }
}

fs.mkdirSync(out, { recursive: true });

function copyStatic() {
  for (const f of ['index.html', 'styles.css']) fs.copyFileSync(path.join(src, f), path.join(out, f));
  fs.copyFileSync(path.join(root, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), path.join(out, 'xterm.css'));
}

const options = {
  entryPoints: [path.join(src, 'app.ts')],
  outfile: path.join(out, 'app.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome130',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  logLevel: 'warning',
};

if (watch) {
  const { context } = await import('esbuild');
  const ctx = await context({
    ...options,
    plugins: [{ name: 'static', setup: (b) => b.onEnd(() => copyStatic()) }],
  });
  await ctx.watch();
  console.log('watching renderer…');
} else {
  await build(options);
  copyStatic();
  console.log(`renderer built -> ${path.relative(root, out)}`);
}
