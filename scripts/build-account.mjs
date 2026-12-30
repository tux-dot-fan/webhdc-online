// 构建个人中心页面：用 esbuild 把 src/account-page.ts 打成 IIFE，内联进 account.html，
// 输出自包含的 dist/account.html 与 docs/account.html（Cloudflare Worker / GitHub Pages 的 /account）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const entry = root + 'src/account-page.ts';
const template = root + 'account.html';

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

const TAG = '<script type="module" src="/src/account-page.ts"></script>';
let html = readFileSync(template, 'utf8');
if (!html.includes(TAG)) throw new Error('account.html 中找不到 account-page.ts 的 script 标签');
html = html.replace(TAG, () => `<script>\n${code}\n</script>`);

for (const out of ['dist/account.html', 'docs/account.html']) {
  const path = root + out;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, html);
  console.log(`${out} 已生成（${(html.length / 1024).toFixed(0)} KB）`);
}
