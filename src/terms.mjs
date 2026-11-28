// 结算标准：按生效时刻取价，按业务时区归属自然月。

import { fail } from './errors.mjs';
import { formatInstant, monthOf, monthStartMs, nextMonth, parseInstant } from './time.mjs';

export function normalizeTerms(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('invalid_terms', '结算口径必须是对象');
  }
  const zone = input.zone ?? 'Asia/Shanghai';
  if (zone !== 'Asia/Shanghai') {
    fail('unsupported_zone', `本服务按 Asia/Shanghai 结算，不支持 ${zone}`, 422);
  }
  if (!Array.isArray(input.rates) || input.rates.length === 0) {
    fail('invalid_terms', '结算口径缺少 rates');
  }
  const rates = input.rates.map((rate, index) => {
    if (!rate || typeof rate !== 'object') fail('invalid_terms', `rates[${index}] 必须是对象`);
    let sinceMs;
    try {
      sinceMs = parseInstant(rate.since, `rates[${index}].since`);
    } catch (error) {
      fail('invalid_terms', error.message, 422);
    }
    if (!Number.isSafeInteger(rate.fenPerHour) || rate.fenPerHour < 0) {
      fail('invalid_terms', `rates[${index}].fenPerHour 必须是非负整数分/小时`);
    }
    return { since: rate.since, sinceMs, fenPerHour: rate.fenPerHour };
  }).sort((a, b) => a.sinceMs - b.sinceMs);
  for (let i = 1; i < rates.length; i += 1) {
    if (rates[i].sinceMs === rates[i - 1].sinceMs) {
      fail('invalid_terms', `保障标准在 ${rates[i].since} 重复生效`);
    }
  }
  return { zone, rates, rounding: input.rounding ?? null };
}

/** 取该时刻当时生效的保障标准。 */
export function rateAt(terms, ms) {
  let found;
  for (const rate of terms.rates) {
    if (rate.sinceMs <= ms) found = rate;
    else break;
  }
  if (!found) {
    fail('no_rate', `时刻 ${formatInstant(ms)} 尚无生效的保障标准`, 409, {
      at: formatInstant(ms),
      firstRateSince: terms.rates[0]?.since,
    });
  }
  return found;
}

/**
 * 切分一个受保障区间：标准切换点与自然月边界都把区间切开，保证每片都有唯一
 * 的当时标准和归属月。区间左闭右开。
 */
export function cutPointsBetween(terms, startMs, endMs) {
  const cuts = new Set();
  for (const rate of terms.rates) {
    if (rate.sinceMs > startMs && rate.sinceMs < endMs) cuts.add(rate.sinceMs);
  }
  let month = nextMonth(monthOf(startMs));
  let boundary = monthStartMs(month);
  while (boundary < endMs) {
    if (boundary > startMs) cuts.add(boundary);
    month = nextMonth(month);
    boundary = monthStartMs(month);
  }
  return [...cuts].sort((a, b) => a - b);
}

/** 把合并后的区间切成带标准与归属月的片段。 */
export function sliceIntervals(terms, intervals) {
  const slices = [];
  for (const [startMs, endMs] of intervals) {
    if (endMs <= startMs) continue;
    const cuts = cutPointsBetween(terms, startMs, endMs);
    let from = startMs;
    for (const cut of [...cuts, endMs]) {
      if (cut <= from) continue;
      const rate = rateAt(terms, from);
      slices.push({
        fromMs: from,
        untilMs: cut,
        minutes: (cut - from) / 60_000,
        month: monthOf(from),
        fenPerHour: rate.fenPerHour,
        rateSince: rate.since,
      });
      from = cut;
    }
  }
  return slices;
}
