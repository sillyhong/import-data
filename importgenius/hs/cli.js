#!/usr/bin/env node
const { getTaskEnvironment } = require('../../config/environment');

function parseArguments(args) {
  const [command = 'help', ...flags] = args;
  if (!['help', 'sync', 'classify', 'status'].includes(command)) throw new Error('命令支持 sync、classify、status。');
  const options = {};
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === '--all' || flag === '--refresh') {
      if (command !== 'classify') throw new Error(`${flag} 仅用于 classify。`);
      options[flag.slice(2)] = true;
      continue;
    }
    const name = { '--limit': 'limit', '--source-file': 'sourceFile', '--source-url': 'sourceUrl', '--release-id': 'releaseId' }[flag];
    if (!name || !flags[index + 1] || flags[index + 1].startsWith('--')) throw new Error(`无效或缺值参数：${flag}`);
    const value = flags[++index];
    if (name === 'limit') {
      if (command !== 'classify' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > 10000) throw new Error('--limit 须为 1 到 10000 的整数，仅用于 classify。');
      options.limit = Number(value);
    } else {
      if (command !== 'sync') throw new Error(`${flag} 仅用于 sync。`);
      options[name] = value;
    }
  }
  return { command, options };
}

async function main() {
  const { command, options } = parseArguments(process.argv.slice(2));
  if (command === 'help') {
    console.log('ImportGenius HS 商品画像（复用现有数据库配置）\nTASK_ENV=production npm run importgenius:hs -- sync\nTASK_ENV=production npm run importgenius:hs -- classify [--limit 200] [--all] [--refresh]\nTASK_ENV=production npm run importgenius:hs -- status\n官方下载受限时：sync --source-file <官方JSON> --release-id <2026HTSRev22> --source-url <官方HTTPS来源>\n--all 明确处理全库，默认仅继续 200 家；--refresh 重新扫描。资料不足保留未知/待核对。');
    return;
  }
  getTaskEnvironment();
  const workflow = require('./workflow');
  const store = require('./store');
  try {
    const result = await workflow[command](options);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await store.closePool();
  }
}

if (require.main === module) main().catch(error => {
  console.error(`[ImportGenius HS] ${error.message}`);
  process.exitCode = 1;
});

module.exports = { parseArguments, main };
