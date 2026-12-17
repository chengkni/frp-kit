'use strict';

/**
 * 纯函数：frp 配置文本处理、IP 校验与 DNS 记录挑选。
 * 不读 process.env、不发网络请求，便于单元测试。
 */

const net = require('node:net');
const path = require('node:path');

function normalizeIp(raw) {
  return String(raw)
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
}

function isPublicIPv4(ip) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  if (!match) return false;

  const octets = match.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return false;

  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  // RFC 6890 特殊用途/文档/基准测试/保留段
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;

  return true;
}

function isPublicIPv6(ip) {
  const normalized = normalizeIp(ip);
  if (net.isIP(normalized) !== 6) return false;
  if (normalized === '::1') return false;

  const firstGroup = normalized.startsWith('::') ? 0 : Number.parseInt(normalized.split(':')[0], 16);
  if (!Number.isFinite(firstGroup) || (firstGroup & 0xe000) !== 0x2000) return false;
  if (normalized.startsWith('2002:')) return false;
  // 文档段（2001:db8::/32、3fff::/20）
  if (normalized.startsWith('2001:db8:') || normalized === '2001:db8::') return false;
  if (normalized.startsWith('3fff:')) return false;

  return true;
}

/** 解析一行 TOML 的值（只支持本项目会遇到的简单字符串/裸值和行尾注释）。 */
function parseTomlValue(raw) {
  const trimmed = String(raw).trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    const end = trimmed.indexOf(quote, 1);
    if (end === -1) return trimmed.slice(1);
    return trimmed.slice(1, end);
  }
  const hash = trimmed.indexOf('#');
  return (hash === -1 ? trimmed : trimmed.slice(0, hash)).trim();
}

function splitLines(tomlText) {
  return String(tomlText).split(/\r?\n/);
}

/** 查找顶层某键所在行号；找不到返回 -1。 */
function findTopLevelKeyLine(lines, key) {
  const keyPattern = new RegExp(`^${key.replace(/[.]/g, '\\.')}\\s*=`);
  let topLevel = true;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/^\s+/, '');
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      topLevel = false;
      continue;
    }
    if (topLevel && keyPattern.test(line)) return i;
  }
  return -1;
}

/** 查找 [table] 段落范围；找不到返回 null。 */
function findTable(lines, tableName) {
  const headerPattern = new RegExp(`^\\[${tableName.replace(/[.]/g, '\\.')}\\]\\s*(?:#.*)?$`);
  for (let i = 0; i < lines.length; i += 1) {
    if (!headerPattern.test(lines[i].trim())) continue;
    let end = i + 1;
    while (end < lines.length && !lines[end].trim().startsWith('[')) end += 1;
    return { header: i, end };
  }
  return null;
}

/** 提取顶层 serverAddr；支持简单 {{ .Envs.NAME }} 模板。 */
function extractServerAddr(tomlText, env = {}) {
  const lines = splitLines(tomlText);
  const index = findTopLevelKeyLine(lines, 'serverAddr');
  if (index === -1) return null;

  const line = lines[index].replace(/^\s+/, '');
  const rawValue = line.slice(line.indexOf('=') + 1);
  let value = parseTomlValue(rawValue);
  if (!value) return null;

  if (value.includes('{{') || value.includes('}}')) {
    let missing = false;
    value = value.replace(/\{\{\s*\.Envs\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name) => {
      if (!env || !(name in env)) {
        missing = true;
        return '';
      }
      return String(env[name]);
    });
    if (missing || value.includes('{{') || value.includes('}}')) return null;
    value = value.trim();
  }

  return value || null;
}

/** 替换顶层 serverAddr 的值为指定地址；不存在则插到文件开头。 */
function replaceServerAddr(tomlText, addr) {
  const lines = splitLines(tomlText);
  const index = findTopLevelKeyLine(lines, 'serverAddr');
  const newLine = `serverAddr = "${addr}"`;

  if (index === -1) {
    return `${newLine}\n${tomlText}`;
  }

  const indent = (/^\s*/.exec(lines[index]) || [''])[0];
  lines[index] = `${indent}${newLine}`;
  return lines.join('\n');
}

/** 顶层或相关表中是否已显式设置 serverName。 */
function hasTlsServerName(lines) {
  if (findTopLevelKeyLine(lines, 'transport.tls.serverName') !== -1) return true;

  const tlsTable = findTable(lines, 'transport.tls');
  if (tlsTable) {
    for (let i = tlsTable.header + 1; i < tlsTable.end; i += 1) {
      if (/^\s*serverName\s*=/.test(lines[i])) return true;
    }
  }

  const transportTable = findTable(lines, 'transport');
  if (transportTable) {
    for (let i = transportTable.header + 1; i < transportTable.end; i += 1) {
      if (/^\s*tls\.serverName\s*=/.test(lines[i])) return true;
    }
  }

  return false;
}

/**
 * 确保存在 TLS serverName 配置；已有配置不覆盖。
 * 如果原配置用了 [transport] / [transport.tls] 表，必须把键写进对应表里，
 * 否则顶层 dotted key 与表头重复定义，生成非法 TOML。
 */
function ensureTlsServerName(tomlText, hostname) {
  const lines = splitLines(tomlText);
  if (hasTlsServerName(lines)) return tomlText;

  const serverName = `"${hostname}"`;

  const tlsTable = findTable(lines, 'transport.tls');
  if (tlsTable) {
    lines.splice(tlsTable.header + 1, 0, `serverName = ${serverName}`);
    return lines.join('\n');
  }

  const transportTable = findTable(lines, 'transport');
  if (transportTable) {
    lines.splice(transportTable.header + 1, 0, `tls.serverName = ${serverName}`);
    return lines.join('\n');
  }

  const insertLine = `transport.tls.serverName = ${serverName}`;
  const serverAddrIndex = findTopLevelKeyLine(lines, 'serverAddr');
  if (serverAddrIndex === -1) {
    return `${insertLine}\n${tomlText}`;
  }

  lines.splice(serverAddrIndex + 1, 0, insertLine);
  return lines.join('\n');
}

/** 生成运行时 frpc 配置：serverAddr 换成权威 IP，同时保留 TLS SNI。 */
function buildRuntimeConfig(tomlText, ip, hostname) {
  return ensureTlsServerName(replaceServerAddr(tomlText, ip), hostname);
}

/**
 * 把 includes 里的相对路径改写成基于原配置目录的绝对路径。
 * 运行时配置写到 /run/frp 下，frpc 会相对配置文件目录解析相对 include。
 */
function absolutizeIncludes(tomlText, configDir) {
  const text = String(tomlText);
  const pattern = /(^|\n)([ \t]*includes[ \t]*=[ \t]*\[)([\s\S]*?)(\])/g;
  return text.replace(pattern, (whole, lead, prefix, inner, suffix) => {
    const rewritten = inner.replace(/(["'])(.*?)\1/g, (match, quote, includePath) => {
      if (path.posix.isAbsolute(includePath)) return match;
      return `${quote}${path.posix.resolve(configDir, includePath)}${quote}`;
    });
    return `${lead}${prefix}${rewritten}${suffix}`;
  });
}


function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields.map((f) => f.trim());
}

/**
 * 解析阿里云 AccessKey 凭据文件：
 *   - 阿里云控制台导出的 CSV：AccessKey ID,AccessKey Secret\nLTAI...,...
 *   - 单行 CSV：id,secret
 *   - 两行纯文本：第一行 id，第二行 secret
 */
function parseAccessKeyFile(content) {
  const lines = String(content)
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

  for (const line of lines) {
    if (!line.includes(',')) continue;
    const fields = parseCsvLine(line);
    if (fields.length < 2 || !fields[0] || !fields[1]) continue;
    if (/^accesskey\s*id$/i.test(fields[0]) || /^(accesskey\s*)?secret$/i.test(fields[1])) continue;
    return { id: fields[0], secret: fields[1] };
  }

  if (lines.length === 2 && !lines[0].includes(',') && !lines[1].includes(',')) {
    return { id: lines[0], secret: lines[1] };
  }

  throw new Error(
    'AccessKey 文件格式无法识别：需要阿里云导出的 CSV（AccessKey ID,AccessKey Secret）或 id,secret / 两行文本',
  );
}

function recordEnabled(record) {
  if (!record || !record.status) return true;
  return String(record.status).toUpperCase() === 'ENABLE';
}

function compareText(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareIp(a, b) {
  if (net.isIP(a) === 4 && net.isIP(b) === 4) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 4; i += 1) {
      if (pa[i] !== pb[i]) return pa[i] - pb[i];
    }
    return 0;
  }
  return compareText(a, b);
}

/** 从阿里云 DescribeSubDomainRecords 结果中挑选公网 A（其次 AAAA）记录。 */
function selectRecordIp(records) {
  if (!Array.isArray(records)) return null;

  for (const type of ['A', 'AAAA']) {
    const isValid = type === 'A' ? isPublicIPv4 : isPublicIPv6;
    const candidates = [];
    for (const record of records) {
      if (!recordEnabled(record)) continue;
      if (String(record.type || '').toUpperCase() !== type) continue;
      const ip = normalizeIp(record.value || '');
      if (!isValid(ip)) continue;
      const line = String(record.line || 'default');
      candidates.push({ ip, line, isDefault: line === 'default' });
    }
    if (candidates.length === 0) continue;

    // 优先 default 线路，再按线路名和 IP 排序，避免依赖 API 返回顺序导致反复重启
    candidates.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return compareText(a.line, b.line) || compareIp(a.ip, b.ip);
    });
    return { ip: candidates[0].ip, type };
  }

  return null;
}

module.exports = {
  normalizeIp,
  isPublicIPv4,
  isPublicIPv6,
  extractServerAddr,
  replaceServerAddr,
  ensureTlsServerName,
  buildRuntimeConfig,
  absolutizeIncludes,
  selectRecordIp,
  parseAccessKeyFile,
};
