// WebHDC · Cloudflare Worker
// 用 Workers Static Assets 托管 docs/ 下的单文件版网页（webhdc.html + 投屏 HAP + DevTools 桥）。
// 配置了 assets.run_worker_first = true，所以每个请求都会先到这里，再转发给 ASSETS 绑定；
// 这里只做方法允许列表、安全响应头、按资源类型的缓存策略，以及一个 /__health 探活端点。

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
};

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    // WebUSB 需要安全上下文：http 一律 301 到 https（同时省掉改 Cloudflare 的 Always Use HTTPS 设置）
    if (url.protocol === 'http:') {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }

    if (url.pathname === '/__health') {
      return Response.json({ ok: true, worker: 'webhdc', now: new Date().toISOString() });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { allow: 'GET, HEAD' },
      });
    }

    const asset = await env.ASSETS.fetch(request);
    const headers = new Headers(asset.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      headers.set(name, value);
    }

    if (url.pathname === '/' || url.pathname.endsWith('.html')) {
      // 单文件应用 / 指南页：每次都拿最新版（用户刷新即可看到更新）
      headers.set('cache-control', 'no-cache');
    } else if (url.pathname.endsWith('.hap')) {
      // 投屏组件：下载用，字节固定可短缓存
      headers.set('content-type', 'application/octet-stream');
      headers.set('cache-control', 'public, max-age=600');
    } else if (/\.(?:png|ico|svg)$/u.test(url.pathname)) {
      headers.set('cache-control', 'public, max-age=86400');
    } else if (/\.(?:txt|xml)$/u.test(url.pathname)) {
      // robots.txt / sitemap.xml
      headers.set('cache-control', 'public, max-age=3600');
    }

    return new Response(asset.body, {
      status: asset.status,
      statusText: asset.statusText,
      headers,
    });
  },
} satisfies ExportedHandler<Env>;
