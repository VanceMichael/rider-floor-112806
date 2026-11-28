// 保障区间解析：把站点流水、申诉与复核决定还原成「已纳入 / 待核 / 已排除」三类区间。
//
// 纯函数，不持有状态，便于对同一批事实做「更正前/更正后」两次计算。

import { subtractIntervals } from './time.mjs';
import { sliceIntervals } from './terms.mjs';

const DEFAULT_INCLUDED = new Set(['dispatch', 'merchant_wait']);

/** 复核决定是否点名某个流水版本。 */
function matchesSegment(decision, segment) {
  // 复核总是针对某个班；班次不同就不能套用。
  if (decision.duty !== undefined && decision.duty !== segment.duty) return false;
  if (decision.segmentIds && decision.segmentIds.length > 0) {
    return decision.segmentIds.includes(segment.id);
  }
  const siteOk = decision.site === undefined || decision.site === segment.site;
  const kindOk =
    decision.kinds === undefined || decision.kinds.includes(segment.kind);
  const scoped = decision.site !== undefined || decision.kinds !== undefined;
  return scoped && siteOk && kindOk;
}

/**
 * 重放复核决定，得到某个流水版本最终的处置。
 * 返回 { state, fromMs, untilMs, decision }，state ∈ included|pending|excluded|disputed。
 */
export function segmentDisposition(segment, reviews) {
  const base = DEFAULT_INCLUDED.has(segment.kind) ? 'included' : 'pending';
  let state = base;
  let fromMs = segment.fromMs;
  let untilMs = segment.untilMs;
  let decision = null;
  for (const review of reviews) {
    if (!matchesSegment(review, segment)) continue;
    if (review.action === 'confirm') state = 'included';
    else if (review.action === 'adjust') {
      state = 'included';
      if (review.range) {
        fromMs = review.range.fromMs;
        untilMs = review.range.untilMs;
      }
    } else if (review.action === 'decline') state = 'excluded';
    else if (review.action === 'dispute') state = 'disputed';
    decision = review;
  }
  return { state, fromMs, untilMs, decision, baseState: base };
}

export function appealDisposition(appeal, reviews) {
  let state = 'pending';
  let fromMs = appeal.fromMs;
  let untilMs = appeal.untilMs;
  let decision = null;
  for (const review of reviews) {
    const targeted =
      (review.appealIds && review.appealIds.includes(appeal.id)) ||
      (review.appealsFor !== undefined && review.appealsFor === appeal.rider);
    if (!targeted) continue;
    if (review.duty !== undefined && review.duty !== appeal.duty) continue;
    if (review.action === 'confirm') state = 'included';
    else if (review.action === 'adjust') {
      state = 'included';
      if (review.range) {
        fromMs = review.range.fromMs;
        untilMs = review.range.untilMs;
      }
    } else if (review.action === 'decline') state = 'excluded';
    else if (review.action === 'dispute') state = 'pending';
    decision = review;
  }
  return { state, fromMs, untilMs, decision, baseState: 'pending' };
}

function provenance(kind, source, fromMs, untilMs, extra = {}) {
  return { kind, source, fromMs, untilMs, ...extra };
}

/**
 * 解析单个骑手的全部事实。
 *
 * @param {object} facts
 * @param {string} facts.rider
 * @param {Array} facts.segments 全部流水版本（含被更正版本）
 * @param {Array} facts.appeals 全部申诉
 * @param {Array} facts.reviews 全部复核决定
 */
export function resolveRider({ rider, segments, appeals, reviews }) {
  const riderReviews = reviews.filter(review => review.rider === rider);
  const versions = segments.filter(segment => segment.rider === rider);

  const included = [];
  const pending = [];
  const excluded = [];
  const segmentStates = [];

  for (const segment of versions) {
    const disposition = segmentDisposition(segment, riderReviews);
    const record = {
      segment,
      disposition,
      active: segment.active,
      effective: segment.active ? disposition.state : 'superseded',
    };
    segmentStates.push(record);
    if (!segment.active) continue;
    const item = provenance(segment.kind, segment, disposition.fromMs, disposition.untilMs, {
      segmentId: segment.id,
      site: segment.site,
      seq: segment.seq,
      job: segment.job,
      duty: segment.duty,
    });
    if (disposition.state === 'included') included.push(item);
    else if (disposition.state === 'excluded') excluded.push(item);
    else pending.push(item);
  }

  const riderAppeals = appeals.filter(appeal => appeal.rider === rider);
  const appealStates = [];
  for (const appeal of riderAppeals) {
    const disposition = appealDisposition(appeal, riderReviews);
    appealStates.push({ appeal, disposition, effective: disposition.state });
    const item = provenance('appeal', appeal, disposition.fromMs, disposition.untilMs, {
      appealId: appeal.id,
      site: null,
      job: appeal.job ?? null,
      duty: appeal.duty,
      reason: appeal.reason ?? null,
    });
    if (disposition.state === 'included') included.push(item);
    else if (disposition.state === 'excluded') excluded.push(item);
    else pending.push(item);
  }

  const includedIntervals = mergeItems(included);
  const pendingRaw = mergeItems(pending);
  const excludedIntervals = mergeItems(excluded);
  // 已纳入部分不再重复列为待核；待核分钟数与切片口径保持一致。
  const pendingIntervals = subtractIntervals(pendingRaw, includedIntervals);

  return {
    rider,
    segmentStates,
    appealStates,
    included,
    pending,
    excluded,
    includedIntervals,
    pendingIntervals,
    excludedIntervals,
    pendingMinutes:
      pendingIntervals.reduce((sum, [start, end]) => sum + (end - start), 0) / 60_000,
  };
}

/** 合并区间，并保留每段的来源。 */
export function mergeItems(items) {
  const sorted = items
    .filter(item => item.untilMs > item.fromMs)
    .map(item => [item.fromMs, item.untilMs])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** 把带来源的区间切分成互不重叠的覆盖片，标出每片由谁贡献。 */
export function coveragePieces(items) {
  const boundaries = new Set();
  for (const item of items) {
    boundaries.add(item.fromMs);
    boundaries.add(item.untilMs);
  }
  const points = [...boundaries].sort((a, b) => a - b);
  const pieces = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i];
    const end = points[i + 1];
    if (end <= start) continue;
    const sources = items.filter(
      item => item.fromMs < end && start < item.untilMs,
    );
    if (sources.length === 0) continue;
    const signature = sources
      .map(item => `${item.site ?? 'appeal'}:${item.seq ?? item.appealId}`)
      .sort()
      .join('|');
    const last = pieces[pieces.length - 1];
    if (last && last.signature === signature && last.untilMs === start) {
      last.untilMs = end;
    } else {
      pieces.push({
        fromMs: start,
        untilMs: end,
        signature,
        sources: sources.map(item => ({
          kind: item.kind,
          site: item.site ?? null,
          seq: item.seq ?? null,
          appealId: item.appealId ?? null,
          job: item.job ?? null,
        })),
      });
    }
  }
  return pieces;
}

/** 找出同一配送委托号被多个来源重复申报的区间。 */
export function duplicateTrips(items) {
  const byJob = new Map();
  for (const item of items) {
    if (!item.job) continue;
    if (!byJob.has(item.job)) byJob.set(item.job, []);
    byJob.get(item.job).push(item);
  }
  const duplicates = [];
  for (const [job, group] of byJob) {
    for (let i = 0; i < group.length; i += 1) {
      for (let j = i + 1; j < group.length; j += 1) {
        const a = group[i];
        const b = group[j];
        if (a.site === b.site && a.seq === b.seq) continue;
        const start = Math.max(a.fromMs, b.fromMs);
        const end = Math.min(a.untilMs, b.untilMs);
        if (end > start) {
          duplicates.push({
            job,
            fromMs: start,
            untilMs: end,
            a: { site: a.site, seq: a.seq, kind: a.kind },
            b: { site: b.site, seq: b.seq, kind: b.kind },
          });
        }
      }
    }
  }
  return duplicates;
}

/** 按标准与归属月把区间切成带价切片。 */
export function sliceForTerms(terms, intervals, monthFilter) {
  const slices = sliceIntervals(terms, intervals);
  return monthFilter ? slices.filter(slice => slice.month === monthFilter) : slices;
}

