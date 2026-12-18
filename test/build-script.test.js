'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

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

test('构建脚本复用本地 frp 缓存并校验 sha256，不重复下载', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const frpVersion = /^ARG FRP_VERSION=(.+)$/m.exec(dockerfile)[1].trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-kit-cache-test-'));
  const cacheDir = path.join(dir, 'cache');
  fs.mkdirSync(cacheDir);
  const name = `frp_${frpVersion}_linux_amd64.tar.gz`;
  const content = 'fake-frp-tarball-content';
  fs.writeFileSync(path.join(cacheDir, name), content);
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  fs.writeFileSync(
    path.join(cacheDir, `frp_sha256_checksums_${frpVersion}.txt`),
    `${hash}  ${name}\n`,
  );

  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  fs.writeFileSync(
    path.join(binDir, 'docker'),
    `#!/bin/sh
case "$1" in
  info) exit 0 ;;
  buildx)
    if [ "$2" = "version" ]; then exit 0; fi
    if [ "$2" = "build" ]; then exit 0; fi ;;
  image) echo 123456789 ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  for (const tool of ['curl', 'wget']) {
    fs.writeFileSync(path.join(binDir, tool), '#!/bin/sh\necho download-called >&2\nexit 1\n', {
      mode: 0o755,
    });
  }

  const res = spawnSync(
    'bash',
    [SCRIPT, '--yes', '--no-test', '--tag', 'test/frp:local', '--frp-version', frpVersion, '--platform', 'linux/amd64'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        NO_COLOR: '1',
        FRP_CACHE_DIR: cacheDir,
        PATH: `${binDir}:${process.env.PATH}`,
      },
    },
  );
  try {
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /复用本地 frp 缓存（sha256 校验通过）/);
    assert.doesNotMatch(res.stderr, /download-called/);
    assert.ok(fs.existsSync(path.join(cacheDir, name)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('构建脚本缺少 docker buildx 时明确报错，不回退到不支持的 docker build', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const frpVersion = /^ARG FRP_VERSION=(.+)$/m.exec(dockerfile)[1].trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frp-kit-nobuildx-test-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const marker = path.join(dir, 'docker-build-called');
  fs.writeFileSync(
    path.join(binDir, 'docker'),
    `#!/bin/sh
if [ "$1" = "info" ]; then exit 0; fi
if [ "$1" = "buildx" ]; then exit 1; fi
if [ "$1" = "build" ]; then echo called > "${marker}"; exit 0; fi
exit 0
`,
    { mode: 0o755 },
  );
  const res = spawnSync(
    'bash',
    [SCRIPT, '--yes', '--no-test', '--tag', 'test/frp:nobuildx', '--frp-version', frpVersion, '--platform', 'linux/amd64'],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', PATH: `${binDir}:${process.env.PATH}` },
    },
  );
  try {
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /docker buildx/);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
