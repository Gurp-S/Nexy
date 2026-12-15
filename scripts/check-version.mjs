#!/usr/bin/env node
// 版本号四处一致检查：package.json / src-tauri/tauri.conf.json /
// src-tauri/Cargo.toml / src/settings.js BUILD.version。
// 用法：npm run check:version
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
const cargo = /^version\s*=\s*"([^"]+)"/m.exec(read('src-tauri/Cargo.toml'));
const build = /version:'([^']+)'/.exec(read('src/settings.js'));
const versions = {
  'package.json': pkg.version,
  'tauri.conf.json': conf.version,
  'Cargo.toml': cargo ? cargo[1] : '',
  'settings.js BUILD': build ? build[1] : '',
};
const uniq = new Set(Object.values(versions));
const failures = [];
if (uniq.size !== 1) failures.push('版本号不一致：' + JSON.stringify(versions));
if (pkg.private !== true) failures.push('主程序 package.json 必须 private:true（不发 npm，只发 Releases）');
if (failures.length){
  for (const f of failures) console.error('错误：' + f);
  process.exit(1);
}
console.log(`版本号一致：${pkg.version}`);
