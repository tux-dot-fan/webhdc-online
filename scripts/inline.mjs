// 把 vite build 产物内联成单个 HTML（dist/webhdc.html），可直接双击打开或丢到任意 HTTPS 托管。
// 注意：替换时必须用函数形式 () => ...，否则 bundle 里的 $& 会被 String.replace 当成匹配内容插入，导致 JS 语法错误。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

let html = readFileSync('dist/index.html', 'utf8');
const jsTag = html.match(/<script type="module" crossorigin src="([^"]+)"><\/script>/);
const cssTag = html.match(/<link rel="stylesheet" crossorigin href="([^"]+)">/);
if (!jsTag || !cssTag) throw new Error('未在 dist/index.html 中找到 script/link 标签');

const js = readFileSync('dist' + jsTag[1], 'utf8').replace(/<\/script/gi, '<\\/script');
const css = readFileSync('dist' + cssTag[1], 'utf8');

html = html.replace(jsTag[0], () => '<script type="module">\n' + js + '\n</script>');
html = html.replace(cssTag[0], () => '<style>\n' + css + '\n</style>');
writeFileSync('dist/webhdc.html', html);
// GitHub Pages 用 docs/ 目录托管，顺手同步一份
mkdirSync('docs', { recursive: true });
writeFileSync('docs/index.html', html);
// 纯静态资源（SEO 相关）：public/ → docs/，GitHub Pages 与 Cloudflare Worker 共用
for (const f of ['guide.html', 'privacy.html', 'robots.txt', 'sitemap.xml', 'og.png', 'ab0402b0414cfe88e7d746a5f7f064eb.txt']) {
  if (existsSync('public/' + f)) {
    copyFileSync('public/' + f, 'docs/' + f);
    console.log(`docs/${f} 已同步`);
  }
}
console.log(`dist/webhdc.html 已生成（${(html.length / 1024).toFixed(0)} KB）；docs/index.html 已同步`);
