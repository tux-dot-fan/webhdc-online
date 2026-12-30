// 把 sign-material.mjs 生成的加密签名配置注入 build-profile.json5（仅构建期间使用，build.sh 会恢复原文件）
// 用法：node scripts/inject-signing.mjs <sign-material.json> <build-profile.json5> <keyAlias>
import { readFileSync, writeFileSync } from 'node:fs';

const [smPath, bpPath, alias] = process.argv.slice(2);
if (!smPath || !bpPath || !alias) {
  console.error('usage: inject-signing.mjs <sm.json> <build-profile.json5> <keyAlias>');
  process.exit(2);
}
const sm = JSON.parse(readFileSync(smPath, 'utf8'));
let bp;
try {
  bp = JSON.parse(readFileSync(bpPath, 'utf8'));
} catch {
  console.error('build-profile.json5 不是合法 JSON（含注释？），无法自动注入签名配置');
  process.exit(3);
}
bp.app = bp.app || {};
bp.app.signingConfigs = [
  {
    name: 'release',
    type: 'HarmonyOS',
    material: {
      certpath: sm.certpath,
      profile: sm.profile,
      storeFile: sm.storeFile,
      storePassword: sm.storePassword,
      keyPassword: sm.keyPassword,
      keyAlias: alias,
      signAlg: 'SHA256withECDSA',
    },
  },
];
for (const product of bp.app.products || []) product.signingConfig = 'release';
writeFileSync(bpPath, JSON.stringify(bp, null, 2) + '\n');
