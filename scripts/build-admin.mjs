// 构建管理后台页面：用 esbuild 把 src/admin.ts 打成 IIFE，内联进 admin.html，
// 输出自包含的 dist/admin.html 与 docs/admin.html（Cloudflare Worker / GitHub Pages 用）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const entry = root + 'src/admin.ts';
const template = root + 'admin.html';

const result = await build({
  entryPoints: [entry],
  bundle: true,
  format: 'iife',
  target: ['es2020'],
  minify: true,
  write: false,
  legalComments: 'none',
});
const code = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

const TAG = '<script type="module" src="/src/admin.ts"></script>';
let html = readFileSync(template, 'utf8');
if (!html.includes(TAG)) throw new Error('admin.html 中找不到 admin.ts 的 script 标签');
html = html.replace(TAG, () => `<script>\n${code}\n</script>`);

for (const out of ['dist/admin.html', 'docs/admin.html']) {
  const path = root + out;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, html);
  console.log(`${out} 已生成（${(html.length / 1024).toFixed(0)} KB）`);
}
