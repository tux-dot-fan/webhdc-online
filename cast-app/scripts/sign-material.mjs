// 为 hvigor CLI 构建生成「加密签名材料」目录，让 build-profile.json5 里的
// storePassword / keyPassword 能以 DevEco 同款加密格式（32+ 位 hex）传入，
// 从而在只有 command-line-tools（没有 DevEco Studio GUI）的机器上完成 .app 签名。
//
// 原理（对照 hvigor-ohos-plugin/src/utils/decipher-util.js）：
//   1. 在证书目录下创建 material/{fd,ac,ce}：
//        fd/  三个 16 字节随机文件  → 与内置 component 异或后经 PBKDF2 得到 rootKey
//        ac/  一个随机文件（salt）
//        ce/  用 rootKey 加密的临时工作密钥（AES-128-GCM）
//   2. 用工作密钥把明文口令加密成 hex 字符串，写进 build-profile.json5 的 signingConfigs。
//
// 用法：
//   node scripts/sign-material.mjs --workdir <临时目录> --store <xxx.p12> --cert <xxx.cer>
//        --profile <xxx.p7b> --store-pass <明文> --key-pass <明文>
//   输出 JSON：{ storeFile, certpath, profile, storePassword, keyPassword, materialDir }
import crypto from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const COMPONENT = [49, 243, 9, 115, 214, 175, 91, 184, 211, 190, 177, 88, 101, 131, 192, 119];

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 2) {
    const k = argv[i].replace(/^--/, '');
    out[k] = argv[i + 1];
  }
  return out;
}

function xorBytes(a, b) {
  const r = new Int8Array(a.byteLength);
  for (let i = 0; i < a.byteLength; i++) r[i] = a[i] ^ b[i];
  return r;
}

// 与 DecipherUtil.getRootKey 一致：xor(fd0..fd2, component) 的 toString() 作 PBKDF2 密码
function deriveRootKey(fd, salt) {
  let x = xorBytes(Int8Array.from(fd[0]), Int8Array.from(fd[1]));
  x = xorBytes(x, Int8Array.from(fd[2]));
  x = xorBytes(x, Int8Array.from(COMPONENT));
  // 注意：必须用 Buffer.toString()（utf8，非法字节会变成 U+FFFD）当口令，
  // 直接传 Buffer 会被 Node 当原始字节，导致 rootKey 与 hvigor 不一致
  return crypto.pbkdf2Sync(Buffer.from(x).toString(), salt, 10000, 16, 'sha256');
}

// 与 DecipherUtil.decrypt 的报文格式一致：[be32(len(ct)+16)][nonce12][ct][tag16]
function seal(key, plaintext) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-128-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const head = Buffer.alloc(4);
  head.writeUInt32BE(ct.length + 16, 0);
  return Buffer.concat([head, nonce, ct, tag]);
}

const args = parseArgs(process.argv);
const {
  workdir, store, cert, profile, 'store-pass': storePass, 'key-pass': keyPass,
} = args;
if (!workdir || !store || !cert || !profile || !storePass || !keyPass) {
  console.error('usage: sign-material.mjs --workdir D --store p12 --cert cer --profile p7b --store-pass PW --key-pass PW');
  process.exit(2);
}

const materialDir = path.join(workdir, 'material');
// hvigor 的布局（见 decipher-util.js）：
//   material/fd/<a|b|c>/<file>   fd 下有 3 个条目，每个条目是内含 1 个文件的目录
//   material/ac/<file>           ac 目录下恰好 1 个文件（salt）
//   material/ce/<file>           ce 目录下恰好 1 个文件（用 rootKey 加密的工作密钥）
for (const d of ['fd/a', 'fd/b', 'fd/c', 'ac', 'ce']) mkdirSync(path.join(materialDir, d), { recursive: true });

const fds = [0, 1, 2].map(() => crypto.randomBytes(16));
fds.forEach((b, i) => writeFileSync(path.join(materialDir, 'fd', ['a', 'b', 'c'][i], 'data'), b));
const salt = crypto.randomBytes(16);
writeFileSync(path.join(materialDir, 'ac', 'salt'), salt);

const rootKey = deriveRootKey(fds, salt);
const workKey = crypto.randomBytes(16);
writeFileSync(path.join(materialDir, 'ce', 'wk'), seal(rootKey, workKey));

// 把签名三件套拷进 workdir（material 必须与 storeFile 同目录下的 material/ 子目录）
const storeFile = path.join(workdir, path.basename(store));
const certFile = path.join(workdir, path.basename(cert));
const profileFile = path.join(workdir, path.basename(profile));
copyFileSync(store, storeFile);
copyFileSync(cert, certFile);
copyFileSync(profile, profileFile);

console.log(JSON.stringify({
  workdir,
  storeFile,
  certpath: certFile,
  profile: profileFile,
  storePassword: seal(workKey, Buffer.from(storePass, 'utf8')).toString('hex'),
  keyPassword: seal(workKey, Buffer.from(keyPass, 'utf8')).toString('hex'),
  materialDir,
}));
