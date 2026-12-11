import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';

const base = new URL(process.argv[2] || 'https://dnsc-eclearance-hub-demo.cuppedridge12.chatgpt.site');
if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
  throw new Error('Supply the HTTPS origin of the Hub API.');
}
await mkdir('dist/pages', { recursive: true });
await cp('public', 'dist/pages', { recursive: true });
const file = 'dist/pages/index.html';
const html = await readFile(file, 'utf8');
await writeFile(file, html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n  <meta name="hub-api-origin" content="${base.origin}">`));
await writeFile('dist/pages/.nojekyll', '');
