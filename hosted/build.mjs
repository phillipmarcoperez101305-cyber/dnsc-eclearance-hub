import { build } from 'esbuild';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

const MIME = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', webmanifest: 'application/manifest+json',
  png: 'image/png', jpg: 'image/jpeg', woff2: 'font/woff2',
};
const assets = {};
for (const prefix of ['', 'assets/']) {
  for (const file of await readdir('public/' + prefix, { withFileTypes: true })) {
    if (!file.isFile()) continue;
    const path = prefix + file.name;
    assets[path === 'index.html' ? '/' : '/' + path] = [
      MIME[file.name.split('.').at(-1)],
      (await readFile('public/' + path)).toString('base64'),
    ];
  }
}
await writeFile('worker/assets.generated.js', 'export default ' + JSON.stringify(assets) + ';\n');
await mkdir('dist/.openai', { recursive: true });
await mkdir('dist/server', { recursive: true });
await cp('.openai/hosting.json', 'dist/.openai/hosting.json');
await cp('drizzle', 'dist/drizzle', { recursive: true });
await build({ entryPoints: ['worker/index.js'], bundle: true, format: 'esm', platform: 'browser', outfile: 'dist/server/index.js' });
