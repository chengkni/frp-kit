'use strict';

/** 连续查询失败时的指数退避延迟（毫秒），上限 maxMs。 */
function backoffDelay(failures, baseMs, maxMs = 30000) {
  const base = Math.max(1, Number(baseMs) || 1);
  const cap = Math.max(base, Number(maxMs) || base);
  if (failures <= 0) return base;
  return Math.min(base * 2 ** Math.max(0, failures - 1), cap);
}

module.exports = { backoffDelay };
