'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractServerAddr,
  replaceServerAddr,
  ensureTlsServerName,
  buildRuntimeConfig,
  isPublicIPv4,
  isPublicIPv6,
  normalizeIp,
  selectRecordIp,
  absolutizeIncludes,
  parseAccessKeyFile,
} = require('../ddns/lib');

test('extractServerAddr 读取顶层 serverAddr，支持双引号和单引号', () => {
  assert.equal(extractServerAddr('serverAddr = "frp.example.com"\nserverPort = 7000\n'), 'frp.example.com');
  assert.equal(extractServerAddr("serverAddr = 'frp.example.com'\n"), 'frp.example.com');
  assert.equal(extractServerAddr('  serverAddr   =   "frp.example.com"   # 注释\n'), 'frp.example.com');
  assert.equal(extractServerAddr('serverAddr = frp.example.com\n'), 'frp.example.com');
});

test('extractServerAddr 忽略表内同名 serverAddr 和缺失/模板值', () => {
  const toml = '[other]\nserverAddr = "not.top.level"\n';
  assert.equal(extractServerAddr(toml), null);
  assert.equal(extractServerAddr('serverPort = 7000\n'), null);
  assert.equal(extractServerAddr('serverAddr = "{{ .Envs.HOST }}"\n'), null);
});

test('replaceServerAddr 只替换顶层 serverAddr 并保留其他内容', () => {
  const toml = 'serverPort = 7000\nserverAddr = "frp.example.com"\nauth.token = "x"\n\n[other]\nserverAddr = "keep.me"\n';
  const out = replaceServerAddr(toml, '1.2.3.4');
  assert.match(out, /^serverAddr = "1\.2\.3\.4"$/m);
  assert.match(out, /^serverAddr = "keep\.me"$/m);
  assert.match(out, /auth\.token = "x"/);
  assert.match(out, /serverPort = 7000/);
});

test('ensureTlsServerName 缺失时插入，已设置时不覆盖', () => {
  const base = 'serverAddr = "frp.example.com"\nserverPort = 7000\n';
  const withName = ensureTlsServerName(base, 'frp.example.com');
  assert.match(withName, /^transport\.tls\.serverName = "frp\.example\.com"$/m);

  const existing = 'serverAddr = "frp.example.com"\ntransport.tls.serverName = "custom.example.com"\n';
  assert.equal(ensureTlsServerName(existing, 'frp.example.com'), existing);

  const tableExisting = 'serverAddr = "frp.example.com"\n\n[transport.tls]\nserverName = "custom.example.com"\n';
  assert.equal(ensureTlsServerName(tableExisting, 'frp.example.com'), tableExisting);
});

test('buildRuntimeConfig 同时替换 serverAddr 并补齐 TLS serverName', () => {
  const base = 'serverAddr = "frp.example.com"\nserverPort = 7000\n';
  const out = buildRuntimeConfig(base, '1.1.1.10', 'frp.example.com');
  assert.match(out, /^serverAddr = "1\.1\.1\.10"$/m);
  assert.match(out, /^transport\.tls\.serverName = "frp\.example\.com"$/m);
  assert.match(out, /serverPort = 7000/);
});

test('IP 校验拒绝私网/回环/链路本地等地址', () => {
  assert.equal(isPublicIPv4('1.1.1.10'), true);
  assert.equal(isPublicIPv4('8.8.8.8'), true);
  for (const ip of ['10.0.0.1', '192.168.1.1', '172.16.1.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '224.0.0.1', '192.0.2.1', '198.51.100.7', '203.0.113.10', '198.18.0.1', '198.19.255.1', '192.0.0.1', '192.88.99.1', '240.0.0.1', 'not-an-ip']) {
    assert.equal(isPublicIPv4(ip), false, ip);
  }
  assert.equal(isPublicIPv6('240e:3b4:1234::1'), true);
  assert.equal(isPublicIPv6('2001:db8::1'), false);
  assert.equal(isPublicIPv6('3fff::1'), false);
  assert.equal(isPublicIPv6('::1'), false);
  assert.equal(isPublicIPv6('fe80::1'), false);
  assert.equal(isPublicIPv6('fd00::1'), false);
  assert.equal(isPublicIPv6('2002::1'), false);
  assert.equal(normalizeIp('[240e:3b4:1234::1]'), '240e:3b4:1234::1');
});

test('selectRecordIp 稳定挑选公网 A 记录，其次 AAAA，忽略非法和禁用记录', () => {
  const records = [
    { type: 'CNAME', value: 'frp.example.com.' },
    { type: 'A', value: '192.168.1.10', status: 'ENABLE' },
    { type: 'A', value: '9.9.9.9', status: 'DISABLE' },
    { type: 'A', value: '1.1.1.10', status: 'ENABLE' },
    { type: 'AAAA', value: '240e:3b4:1234::1', status: 'ENABLE' },
  ];
  assert.deepEqual(selectRecordIp(records), { ip: '1.1.1.10', type: 'A' });
  assert.deepEqual(selectRecordIp(records.slice(4)), { ip: '240e:3b4:1234::1', type: 'AAAA' });
  assert.equal(selectRecordIp([{ type: 'A', value: '10.0.0.1', status: 'ENABLE' }]), null);
  assert.equal(selectRecordIp([]), null);
});

test('extractServerAddr 展开简单的 {{ .Envs.NAME }} 模板，缺失环境变量返回 null', () => {
  assert.equal(
    extractServerAddr('serverAddr = "{{ .Envs.FRP_SERVER_ADDR }}"\n', { FRP_SERVER_ADDR: 'frp.example.com' }),
    'frp.example.com',
  );
  assert.equal(extractServerAddr('serverAddr = "{{ .Envs.FRP_SERVER_ADDR }}"\n', {}), null);
  assert.equal(extractServerAddr('serverAddr = "{{ .Other }}"\n', { FRP_SERVER_ADDR: 'x' }), null);
});

test('ensureTlsServerName 处理 [transport] 表：在表内写入 tls.serverName，避免重复表', () => {
  const toml = 'serverAddr = "frp.example.com"\nserverPort = 7000\n\n[transport]\nprotocol = "tcp"\n';
  const out = ensureTlsServerName(toml, 'frp.example.com');
  assert.doesNotMatch(out, /^transport\.tls\.serverName/m);
  assert.match(out, /\[transport\]\ntls\.serverName = "frp\.example\.com"\nprotocol = "tcp"/);
  assert.doesNotMatch(out, /\[transport\]\ntls\.serverName[\s\S]*\n\[transport\]/);
});

test('ensureTlsServerName 处理 [transport.tls] 表：在表内写入 serverName', () => {
  const toml = 'serverAddr = "frp.example.com"\n\n[transport.tls]\nenable = true\n';
  const out = ensureTlsServerName(toml, 'frp.example.com');
  assert.doesNotMatch(out, /^transport\.tls\.serverName/m);
  assert.match(out, /\[transport\.tls\]\nserverName = "frp\.example\.com"\nenable = true/);
});

test('ensureTlsServerName 识别 [transport] 表内已存在的 tls.serverName 时不覆盖', () => {
  const toml = 'serverAddr = "frp.example.com"\n\n[transport]\ntls.serverName = "custom.example.com"\n';
  assert.equal(ensureTlsServerName(toml, 'frp.example.com'), toml);
});

test('absolutizeIncludes 将相对 includes 转为基于原配置目录的绝对路径，绝对路径保持不变', () => {
  const toml = 'serverAddr = "frp.example.com"\nincludes = ["./conf.d/*.toml", "../shared/*.toml", "/abs/*.toml"]\n';
  const out = absolutizeIncludes(toml, '/etc/frp');
  assert.match(out, /includes = \["\/etc\/frp\/conf\.d\/\*\.toml", "\/etc\/shared\/\*\.toml", "\/abs\/\*\.toml"\]/);
  const multi = 'includes = [\n  "./conf.d/a.toml",\n  "/x/b.toml",\n]\n';
  assert.match(absolutizeIncludes(multi, '/etc/frp'), /"\/etc\/frp\/conf\.d\/a\.toml"/);
  assert.match(absolutizeIncludes(multi, '/etc/frp'), /"\/x\/b\.toml"/);
});

test('selectRecordIp 优先 default 线路并稳定排序，不依赖 API 返回顺序', () => {
  const records = [
    { type: 'A', value: '1.1.1.20', status: 'ENABLE', line: 'unicom' },
    { type: 'A', value: '1.1.1.10', status: 'ENABLE', line: 'default' },
    { type: 'A', value: '1.1.1.5', status: 'ENABLE', line: 'default' },
  ];
  assert.deepEqual(selectRecordIp(records), { ip: '1.1.1.5', type: 'A' });
  const reversed = records.slice().reverse();
  assert.deepEqual(selectRecordIp(reversed), { ip: '1.1.1.5', type: 'A' });
  const noDefault = [
    { type: 'A', value: '1.1.1.20', status: 'ENABLE', line: 'unicom' },
    { type: 'A', value: '1.1.1.10', status: 'ENABLE', line: 'cmcc' },
  ];
  assert.deepEqual(selectRecordIp(noDefault), { ip: '1.1.1.10', type: 'A' });
});

test('parseAccessKeyFile 解析阿里云导出的 CSV（含表头、BOM、CRLF、引号）', () => {
  const csv = '\uFEFFAccessKey ID,AccessKey Secret\r\nLTAI5tTestId123,TestSecret456\r\n';
  assert.deepEqual(parseAccessKeyFile(csv), { id: 'LTAI5tTestId123', secret: 'TestSecret456' });
  assert.deepEqual(parseAccessKeyFile('LTAI5tInlineId,InlineSecret'), {
    id: 'LTAI5tInlineId',
    secret: 'InlineSecret',
  });
  assert.deepEqual(parseAccessKeyFile('"id,with,commas","secret,with,commas"\n'), {
    id: 'id,with,commas',
    secret: 'secret,with,commas',
  });
});

test('parseAccessKeyFile 兼容两行纯文本并拒绝空/非法内容', () => {
  assert.deepEqual(parseAccessKeyFile('line-id\nline-secret\n'), {
    id: 'line-id',
    secret: 'line-secret',
  });
  assert.throws(() => parseAccessKeyFile(''), /格式无法识别/);
  assert.throws(() => parseAccessKeyFile('AccessKey ID,AccessKey Secret\n'), /格式无法识别/);
});
