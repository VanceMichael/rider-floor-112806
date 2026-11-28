// 保障月结核心业务模型
//
// 本文件只包含业务规则，不涉及 HTTP、文件系统或时钟。所有时间以 UTC 毫秒保存，
// 所有金额以「分」为整数保存。调用方负责提供各个参与的站点流水、报酬凭证、标准
// 版本以及人工处理决定。

export const MS_PER_HOUR = 3_600_000;

/** 业务时区：标准生效时刻、自然月、班内切换都以此为准。 */
export const BUSINESS_ZONE = 'Asia/Shanghai';

const ZONE_OFFSET_MS = 8 * MS_PER_HOUR;

const TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:Z|[+-](\d{2}):(\d{2}))?$/;

/**
 * 解析 ISO-8601 时间戳。显式带时区的时间按其时区换算；不带时区的时间按业务时区
 * （Asia/Shanghai，无夏令时）解释。返回 UTC 毫秒。
 */
export function parseInstant(value, field = 'time') {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) throw new TypeError(`${field} 不是有效时间`);
    return ms;
  }
  if (typeof value !== 'string') throw new TypeError(`${field} 必须是字符串时间`);
  const m = TIME_PATTERN.exec(value.trim());
  if (!m) throw new TypeError(`${field} 不是 ISO-8601 时间：${value}`);
  const [, y, mo, d, h, mi, s = '0', ms = '0', oh, om] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  const milli = Number((ms + '000').slice(0, 3));
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new TypeError(`${field} 月份/日期/时刻越界：${value}`);
  }
  let offset = ZONE_OFFSET_MS;
  if (value.trim().endsWith('Z')) offset = 0;
  else if (oh !== undefined) {
    const ohNum = Number(oh);
    const omNum = Number(om);
    if (ohNum > 23 || omNum > 59) throw new TypeError(`${field} 时区偏移越界：${value}`);
    const signMatch = /([+-])(\d{2}):(\d{2})$/.exec(value.trim());
    const sign = signMatch && signMatch[1] === '-' ? -1 : 1;
    offset = sign * (ohNum * 60 + omNum) * 60_000;
  }
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, milli);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new TypeError(`${field} 日期不存在：${value}`);
  }
  return utc - offset;
}

/** 把 UTC 毫秒格式化为业务时区的 ISO 字符串（带 +08:00）。 */
export function formatInstant(ms) {
  const local = new Date(ms + ZONE_OFFSET_MS);
  const iso = local.toISOString();
  return iso.slice(0, -1) + '+08:00';
}

/** 业务时区下的自然月，形如 2026-12。 */
export function monthOf(ms) {
  const local = new Date(ms + ZONE_OFFSET_MS);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function assertMonth(value, field = 'month') {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new TypeError(`${field} 必须是 YYYY-MM：${value}`);
  }
  return value;
}

/** 自然月串对应的业务时区月初（UTC 毫秒）。 */
export function monthStartMs(month) {
  assertMonth(month);
  const [y, m] = month.split('-').map(Number);
  return Date.UTC(y, m - 1, 1) - ZONE_OFFSET_MS;
}

/** 一个左闭右开区间覆盖到的全部自然月（按业务时区）。 */
export function monthsSpanned(startMs, endMs) {
  const months = [];
  let month = monthOf(startMs);
  const last = monthOf(endMs > startMs ? endMs - 1 : endMs);
  for (;;) {
    months.push(month);
    if (month === last) break;
    month = nextMonth(month);
  }
  return months;
}

/** 下一个自然月。 */
export function nextMonth(month) {
  assertMonth(month);
  let [y, m] = month.split('-').map(Number);
  m += 1;
  if (m === 13) {
    y += 1;
    m = 1;
  }
  return `${y}-${String(m).padStart(2, '0')}`;
}

export function subtractIntervals(base, cut) {
  let current = base.map(([s, e]) => [s, e]);
  for (const [cs, ce] of cut) {
    const next = [];
    for (const [s, e] of current) {
      if (ce <= s || cs >= e) next.push([s, e]);
      else {
        if (s < cs) next.push([s, cs]);
        if (e > ce) next.push([ce, e]);
      }
    }
    current = next;
  }
  return current;
}

