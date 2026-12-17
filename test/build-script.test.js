'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'build.sh');

function run(args, options = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input: options.input ?? '',
    env: { ...process.env, NO_COLOR: '1', ...(options.env || {}) },
  });
}

test('构建脚本 --help 输出用法与主要参数', () => {
  const res = run(['--help']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /用法/);
  assert.match(res.stdout, /--tag/);
  assert.match(res.stdout, /--frp-version/);
  assert.match(res.stdout, /--no-test/);
  assert.match(res.stdout, /--cache/);
  assert.match(res.stdout, /--alpine-mirror/);
  assert.match(res.stdout, /--dry-run/);
});

test('构建脚本 --dry-run 生成完整的 buildx 命令与参数', () => {
  const res = run([
    '--dry-run',
    '--yes',
    '--no-test',
    '--tag', 'demo/frp:test',
    '--frp-version', '0.73.0',
    '--registry', 'https://registry.npmmirror.com',
    '--alpine-mirror', 'https://mirror.example/alpine',
    '--platform', 'linux/amd64',
    '--frp-base', 'https://mirror.example/frp',
    '--no-cache',
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /docker buildx build/);
  assert.match(res.stdout, /--load/);
  assert.match(res.stdout, /--tag demo\/frp:test/);
  assert.match(res.stdout, /--platform linux\/amd64/);
  assert.match(res.stdout, /--no-cache/);
  assert.match(res.stdout, /FRP_VERSION=0\.73\.0/);
  assert.match(res.stdout, /NPM_REGISTRY=https:\/\/registry\.npmmirror\.com/);
  assert.match(res.stdout, /ALPINE_MIRROR=https:\/\/mirror\.example\/alpine/);
  assert.match(res.stdout, /FRP_DOWNLOAD_BASE=https:\/\/mirror\.example\/frp/);
});

test('构建脚本默认标签读取 Dockerfile 中的 frp 版本', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const frpVersion = /^ARG FRP_VERSION=(.+)$/m.exec(dockerfile)[1].trim();
  const res = run(['--dry-run', '--yes', '--no-test']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /--tag chengkni\/frp:ddns/);
  assert.ok(res.stdout.includes(`FRP_VERSION=${frpVersion}`));
  // 默认使用国内源
  assert.match(res.stdout, /NPM_REGISTRY=https:\/\/registry\.npmmirror\.com/);
  assert.match(res.stdout, /ALPINE_MIRROR=https:\/\/mirrors\.aliyun\.com\/alpine/);
  // 默认不启用 Docker 构建缓存
  assert.match(res.stdout, /--no-cache/);
});

test('构建脚本 --cache 启用构建缓存（不传 --no-cache）', () => {
  const res = run(['--dry-run', '--yes', '--no-test', '--cache']);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout.split('执行命令：')[1], /--no-cache/);
  assert.match(res.stdout, /Docker 缓存 : 启用/);
});

test('构建脚本拒绝不合法的 frp 版本', () => {
  const res = run(['--dry-run', '--yes', '--no-test', '--frp-version', '1.2']);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /版本不合法/);
});

test('构建脚本拒绝非交互环境下的真实构建（必须 --yes）', () => {
  const res = run(['--no-test'], { input: '' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /--yes/);
});

test('构建脚本支持 pnpm 自动检测配置', () => {
  const res = run(['--dry-run', '--yes', '--no-test', '--pm', 'pnpm']);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /pnpm|npm/);
});
