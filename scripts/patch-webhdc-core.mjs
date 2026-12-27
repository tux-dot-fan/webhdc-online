// 给 @webhdc/core 打补丁：握手成功后，设备会在 channelId=0 上发一包
// CMD_KERNEL_CHANNEL_CLOSE(count=1) 作为「鉴权通道结束」的通知。
// 但 hdc 协议里 channelId=0 的 CHANNEL_CLOSE 会被设备端当成「清空本会话所有 task」
// （daemon 的 ClearOwnTasks(session, 0) 会遍历并删掉 mapTask 里的全部任务），
// 而 connect() resolve 之后我们立刻 openShell，于是刚建好的 shell task 会被这包 ack 清掉，
// 表现为「终端能写出去但没有回显」。
// 修法：channelId=0 的 CHANNEL_CLOSE 不做 ack（设备端不要求回包；回了反而触发 clear-all）。
import { readFileSync, writeFileSync } from 'node:fs';

const file = new URL('../node_modules/@webhdc/core/dist/index.js', import.meta.url);
let src = readFileSync(file, 'utf8');

const needle = `  async #handleControlPacket(packet) {
    if (packet.command === COMMAND.KERNEL_CHANNEL_CLOSE) {
      await this.#acknowledgeClose(0, packet.data);
      return;
    }`;
const replacement = `  async #handleControlPacket(packet) {
    if (packet.command === COMMAND.KERNEL_CHANNEL_CLOSE) {
      // patched: 不要 ack channelId=0 的 close，否则设备端会 ClearOwnTasks(全部)
      if (packet.channelId !== 0) {
        await this.#acknowledgeClose(packet.channelId, packet.data);
      }
      return;
    }`;

if (src.includes('// patched: 不要 ack channelId=0')) {
  console.log('@webhdc/core 已打过补丁，跳过');
} else if (src.includes(needle)) {
  writeFileSync(file, src.replace(needle, replacement));
  console.log('@webhdc/core 补丁已应用');
} else {
  console.error('@webhdc/core 补丁失败：未找到目标代码（版本变更？）');
  process.exit(1);
}
