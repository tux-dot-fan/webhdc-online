// 发信：统一走共享邮件网关（mail.webadb.online），本 Worker 只保存网关签发的站点 Key（MAIL_GATEWAY_KEY）
import type { AuthEnv } from './auth';

const GATEWAY_URL = 'https://mail.webadb.online/v1/send';
const SITE_NAME = 'WebHDC';

export async function sendVerificationCode(env: AuthEnv, to: string, code: string, locale: string): Promise<void> {
  const gatewayKey = String(env.MAIL_GATEWAY_KEY ?? '').trim();
  if (!gatewayKey) throw new Error('Mail gateway key is not configured for this site.');
  const res = await fetch(GATEWAY_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${gatewayKey}`,
    },
    body: JSON.stringify({
      to,
      template: 'verification_code',
      code,
      siteName: SITE_NAME,
      expiresMinutes: 10,
      locale: locale || 'zh-CN',
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error || `Mail gateway failed (${res.status})`);
}
