// 构建 WebView 调试用的 iframe 桥接页：
// 用 esbuild 把 src/devtools/frame.ts 打成 IIFE，内联进 devtools-frame.html，
// 输出自包含的 dist/devtools-frame.html 与 docs/devtools-frame.html（GitHub Pages 用）。
// 开发模式 (npm run dev) 直接用根目录的 devtools-frame.html（vite 会编译 /src/devtools/frame.ts）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url).pathname;
const entry = root + 'src/devtools/frame.ts';
const template = root + 'devtools-frame.html';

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

const TAG = '<script type="module" src="/src/devtools/frame.ts"></script>';
let html = readFileSync(template, 'utf8');
if (!html.includes(TAG)) throw new Error('devtools-frame.html 中找不到 frame.ts 的 script 标签');
html = html.replace(TAG, () => `<script>\n${code}\n</script>`);

for (const out of ['dist/devtools-frame.html', 'docs/devtools-frame.html']) {
  const path = root + out;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, html);
  console.log(`${out} 已生成（${(html.length / 1024).toFixed(0)} KB）`);
}
