#!/usr/bin/env node
// Deployment disables lifecycle scripts to keep credentials out of dependency
// code. Only exact, reviewed nonessential hooks can be skipped safely.
const fs = require('node:fs');
const path = require('node:path');
const root = fs.realpathSync(path.resolve(process.argv[2] || '.'));
for (const name of ['.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.cjs', 'pnpmfile.mjs']) {
  try {
    fs.lstatSync(path.join(root, name));
    console.error('目标提交包含 pnpm 钩子，部署无法安全跳过：' + name);
    process.exit(1);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
let workspaceText = '';
for (const [name, pattern] of [
  ['pnpm-workspace.yaml', /^\s*['"]?(?:pnpmfile|globalPnpmfile|configDependencies)['"]?\s*:/m],
  ['pnpm-lock.yaml', /^\s*pnpmfileChecksum\s*:/m],
]) {
  const file = path.join(root, name);
  let info;
  try { info = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') continue; throw error; }
  if (!info.isFile() || info.isSymbolicLink()) {
    console.error('部署配置必须是隔离目录中的普通文件：' + name);
    process.exit(1);
  }
  const text = fs.readFileSync(file, 'utf8');
  if (name === 'pnpm-workspace.yaml') workspaceText = text;
  if (pattern.test(text)) {
    console.error('目标提交配置了 pnpm 钩子或配置依赖，部署无法安全跳过：' + name);
    process.exit(1);
  }
}
if (process.argv[3] === '--preflight') {
  const manifest = path.join(root, 'package.json');
  const manifestStat = fs.lstatSync(manifest);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    console.error('package.json 必须是隔离目录中的普通文件。'); process.exit(1);
  }
  for (const name of ['node_modules', '.pnpm-store', '.pnpm-cache']) {
    try {
      fs.lstatSync(path.join(root, name));
      console.error('隔离目录包含预先存在的依赖路径：' + name); process.exit(1);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const [key, expected] of [['storeDir', '.pnpm-store'], ['cacheDir', '.pnpm-cache/pnpm']]) {
    const keyPattern = new RegExp(`^['\"]?${key}['\"]?\\s*:`, 'gm');
    const matches = [...workspaceText.matchAll(keyPattern)];
    const valuePattern = new RegExp(`^['\"]?${key}['\"]?\\s*:\\s*(?:['\"]([^'\"]+)['\"]|([^\\s#]+))\\s*(?:#.*)?$`, 'm');
    const value = workspaceText.match(valuePattern);
    if (matches.length !== 1 || !value || (value[1] || value[2]) !== expected) {
      console.error('pnpm 目录必须固定在隔离项目中：' + key); process.exit(1);
    }
  }
  if (/^['"]?(?:modulesDir|virtualStoreDir|lockfileDir|workspaceDir)['"]?\s*:/m.test(workspaceText) ||
      (/^['"]?nodeLinker['"]?\s*:/m.test(workspaceText) && !/^['"]?nodeLinker['"]?\s*:\s*['"]?isolated['"]?\s*(?:#.*)?$/m.test(workspaceText))) {
    console.error('目标提交更改了不受支持的 pnpm 目录或链接方式。'); process.exit(1);
  }
  console.log('pnpm 钩子检查通过。');
  process.exit(0);
}
const unsafe = new Set();
function checkPackage(dir, isRoot = false) {
  const manifest = path.join(dir, 'package.json');
  let manifestStat;
  try { manifestStat = fs.lstatSync(manifest); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || !fs.realpathSync(manifest).startsWith(root + path.sep)) {
    throw new Error('package.json 不在隔离目录内');
  }
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const scripts = pkg.scripts || {};
  const hooks = ['preinstall', 'install', 'postinstall'];
  if (isRoot) hooks.push('prepare');
  const hasGyp = fs.existsSync(path.join(dir, 'binding.gyp'));
  const needsBuild = hooks.some(name => typeof scripts[name] === 'string' && scripts[name].trim()) || hasGyp;
  const reviewedBannerHook = !isRoot && ['core-js', 'core-js-pure'].includes(pkg.name) && pkg.version === '3.37.1' &&
    scripts.postinstall === `node -e "try{require('./postinstall')}catch(e){}"` &&
    !scripts.preinstall && !scripts.install && !hasGyp;
  if (needsBuild && !reviewedBannerHook) unsafe.add(`${pkg.name || '(unnamed)'}@${pkg.version || '?'}${isRoot ? ' (root)' : ''}`);
}
function scanPackageContainer(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
    const item = path.join(dir, entry.name);
    if (entry.name.startsWith('@')) {
      for (const child of fs.readdirSync(item, { withFileTypes: true })) {
        if (child.isDirectory() && !child.isSymbolicLink()) checkPackage(path.join(item, child.name));
      }
    } else checkPackage(item);
  }
}
try {
  checkPackage(root, true);
  const store = path.join(root, 'node_modules', '.pnpm');
  if (fs.existsSync(store)) {
    for (const entry of fs.readdirSync(store, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) scanPackageContainer(path.join(store, entry.name, 'node_modules'));
    }
  }
} catch (error) {
  console.error('无法检查依赖安装脚本，已停止部署：' + error.message);
  process.exit(1);
}
if (unsafe.size) {
  console.error('这些包需要安装脚本，部署使用 --ignore-scripts 无法保证其可用，已在切换前停止：');
  for (const name of [...unsafe].sort()) console.error('  ' + name);
  process.exit(1);
}
console.log('依赖安装脚本检查通过。');
