// 骑手保障结算单：按自然月汇总保障、抵扣报酬、叠加发放状态。
//
// 关键口径：
// - 保障按「骑手 + 自然月」汇总后向下取整到分，不按站点、不按班分别取整。
// - 归属月与适用标准都由片段实际时间决定，所以一个班可能同时落进两个结算月。
// - 只有 delivery（订单基本报酬）和 subsidy（平台配送补助）可抵扣；
//   tip、reimbursement 只列明细。
// - 已到账的保障补差是同一债务的已付金额，绝不回灌到抵扣里。

import { fail } from './errors.mjs';
import { exactGuarantee, netPayable, sliceFenExact, sumFen } from './money.mjs';
import {
  coveragePieces,
  duplicateTrips,
  mergeItems,
  resolveRider,
  sliceForTerms,
} from './guarantee.mjs';
import { formatInstant } from './time.mjs';

export const DEDUCTIBLE_KINDS = new Set(['delivery', 'subsidy']);
export const VOUCHER_KINDS = new Set(['delivery', 'subsidy', 'tip', 'reimbursement']);

/** 从流水与申诉事实中取出纳入保障的区间，并按标准/归属月切片。 */
export function includedSlices(resolved, terms) {
  return sliceForTerms(terms, resolved.includedIntervals);
}

export function pendingSlices(resolved, terms) {
  return sliceForTerms(terms, resolved.pendingIntervals);
}

function publicSlice(slice) {
  return {
    from: formatInstant(slice.fromMs),
    until: formatInstant(slice.untilMs),
    minutes: slice.minutes,
    month: slice.month,
    fenPerHour: slice.fenPerHour,
    rateSince: slice.rateSince,
    fenExact: sliceFenExact(slice),
  };
}

/**
 * 计算某骑手的基础结算单（不含发放状态）。
 */
export function baseStatement({ rider, terms, facts, vouchers }) {
  const allSlices = includedSlices(facts, terms);
  const pending = pendingSlices(facts, terms);
  const months = new Map();

  for (const slice of allSlices) {
    if (!months.has(slice.month)) {
      months.set(slice.month, { month: slice.month, slices: [], pendingSlices: [] });
    }
    months.get(slice.month).slices.push(slice);
  }
  for (const slice of pending) {
    if (!months.has(slice.month)) {
      months.set(slice.month, { month: slice.month, slices: [], pendingSlices: [] });
    }
    months.get(slice.month).pendingSlices.push(slice);
  }

  const byMonth = [...months.values()]
    .sort((a, b) => (a.month < b.month ? -1 : 1))
    .map(entry => {
      const guarantee = exactGuarantee(entry.slices);
      const guaranteeFen = guarantee.fen;
      const mine = vouchers.filter(voucher => voucher.rider === rider && voucher.month === entry.month);
      const deductible = mine.filter(voucher => DEDUCTIBLE_KINDS.has(voucher.kind));
      const listedOnly = mine.filter(voucher => !DEDUCTIBLE_KINDS.has(voucher.kind));
      const deductibleFen = sumFen(deductible.map(voucher => voucher.fen));
      const { payable, unusedDeductible } = netPayable(guaranteeFen, deductibleFen);
      return {
        rider,
        month: entry.month,
        includedMinutes: entry.slices.reduce((sum, s) => sum + s.minutes, 0),
        pendingMinutes: entry.pendingSlices.reduce((sum, s) => sum + s.minutes, 0),
        guaranteeFen,
        guaranteeRemainderMs: Number(guarantee.numerator % guarantee.denominator),
        guaranteeSlices: entry.slices.map(publicSlice),
        pendingSlices: entry.pendingSlices.map(publicSlice),
        deductibleFen,
        unusedDeductibleFen: unusedDeductible,
        deductible: deductible.map(voucher => ({ ...voucher })),
        listedOnly: listedOnly.map(voucher => ({ ...voucher })),
        payableFen: payable,
      };
    });

  return {
    rider,
    months: byMonth,
    pending: pending.map(slice => ({
      ...publicSlice(slice),
      reason: '待核：站点或复核尚未确认',
    })),
    pendingIntervals: facts.pendingIntervals.map(([start, end]) => ({
      from: formatInstant(start),
      until: formatInstant(end),
    })),
    issues: explainIssues(facts),
  };
}

function explainIssues(facts) {
  const issues = [];
  for (const duplicate of duplicateTrips(facts.included)) {
    issues.push({
      code: 'duplicate_trip',
      job: duplicate.job,
      from: formatInstant(duplicate.fromMs),
      until: formatInstant(duplicate.untilMs),
      message: '同一配送委托号被两个来源重复申报，重叠部分只计一次。',
      sources: [duplicate.a, duplicate.b],
    });
  }
  return issues;
}

/**
 * 给单月结算单叠加发放状态。paidFen/committedFen 来自发放台账。
 */
export function applyPayments(monthStatement, payments) {
  const payable = monthStatement.payableFen;
  const paid = payments.paidFen ?? 0;
  const committed = payments.committedFen ?? 0;
  const claimable = Math.max(0, payable - paid - committed);
  const overpaid = Math.max(0, paid - payable);
  return {
    ...monthStatement,
    paidFen: paid,
    committedFen: committed,
    claimableFen: claimable,
    overpaidFen: overpaid,
    remainingFen: payable - paid,
    unconfirmedFen: committed,
    payoutState: overpaid > 0
      ? 'overpaid_manual'
      : claimable > 0
        ? (committed > 0 ? 'partly_submitted' : 'claimable')
        : committed > 0
          ? 'submitted_unconfirmed'
          : 'settled',
    paymentRefs: payments.batchRefs ?? [],
  };
}

/** 单班视图：按班归并受保障区间，并标出来源与重复申报。 */
export function dutyStatement({ rider, duty, terms, facts }) {
  const dutySegments = facts.segmentStates
    .filter(record => record.segment.rider === rider && record.segment.duty === duty && record.segment.active)
    .map(record => ({ record, disposition: record.disposition }));

  const included = [];
  const pending = [];
  for (const { record, disposition } of dutySegments) {
    const item = {
      kind: record.segment.kind,
      site: record.segment.site,
      seq: record.segment.seq,
      job: record.segment.job,
      fromMs: disposition.fromMs,
      untilMs: disposition.untilMs,
    };
    if (disposition.state === 'included') included.push(item);
    else if (disposition.state !== 'excluded') pending.push(item);
  }
  for (const record of facts.appealStates) {
    if (record.appeal.duty !== duty) continue;
    const item = {
      kind: 'appeal',
      site: null,
      seq: null,
      appealId: record.appeal.id,
      job: record.appeal.job ?? null,
      fromMs: record.disposition.fromMs,
      untilMs: record.disposition.untilMs,
    };
    if (record.disposition.state === 'included') included.push(item);
    else if (record.disposition.state !== 'excluded') pending.push(item);
  }

  const includedIntervals = mergeItems(included);
  const pendingIntervals = mergeItems(pending);
  const includedByMonth = groupByMonth(sliceForTerms(terms, includedIntervals));
  const pendingSlices = sliceForTerms(terms, pendingIntervals);
  const duties = [...new Set(facts.segmentStates.map(r => r.segment.duty))];

  return {
    rider,
    duty,
    known: duties.includes(duty),
    includedMinutes: includedIntervals.reduce((sum, [s, e]) => sum + (e - s), 0) / 60_000,
    pendingMinutes: pendingIntervals.reduce((sum, [s, e]) => sum + (e - s), 0) / 60_000,
    includedByMonth,
    pendingByMonth: groupByMonth(pendingSlices),
    coverage: coveragePieces(included).map(piece => ({
      from: formatInstant(piece.fromMs),
      until: formatInstant(piece.untilMs),
      minutes: (piece.untilMs - piece.fromMs) / 60_000,
      sources: piece.sources,
    })),
    segments: dutySegments.map(({ record, disposition }) => ({
      site: record.segment.site,
      seq: record.segment.seq,
      version: record.segment.version,
      kind: record.segment.kind,
      job: record.segment.job,
      from: formatInstant(record.segment.fromMs),
      until: formatInstant(record.segment.untilMs),
      state: disposition.state,
      effectiveFrom: formatInstant(disposition.fromMs),
      effectiveUntil: formatInstant(disposition.untilMs),
    })),
    issues: explainIssues({ included, pendingIntervals }),
  };
}

function groupByMonth(slices) {
  const map = new Map();
  for (const slice of slices) {
    if (!map.has(slice.month)) {
      map.set(slice.month, { month: slice.month, slices: [] });
    }
    map.get(slice.month).slices.push(slice);
  }
  return [...map.values()]
    .sort((a, b) => (a.month < b.month ? -1 : 1))
    .map(entry => ({
      month: entry.month,
      minutes: entry.slices.reduce((sum, s) => sum + s.minutes, 0),
      guaranteeFen: exactGuarantee(entry.slices).fen,
      guaranteeFenExact: entry.slices.reduce((sum, s) => sum + sliceFenExact(s), 0),
      slices: entry.slices.map(publicSlice),
    }));
}

/** 校验并规范化一条报酬凭证。 */
export function normalizeVoucher(input, index = 0) {
  if (!input || typeof input !== 'object') fail('invalid_voucher', `vouchers[${index}] 必须是对象`);
  const ref = requireText(input.ref, `vouchers[${index}].ref`);
  const job = requireText(input.job, `vouchers[${index}].job`);
  const month = requireMonth(input.month, `vouchers[${index}].month`);
  const kind = requireText(input.kind, `vouchers[${index}].kind`);
  if (!VOUCHER_KINDS.has(kind)) {
    if (kind === 'guarantee' || kind === 'guarantee_topup') {
      fail(
        'guarantee_is_not_earning',
        '保障补差是保障债务的已付金额，不能作为订单报酬再次抵扣',
        422,
      );
    }
    fail('invalid_voucher_kind', `未知报酬类型：${kind}`, 422);
  }
  if (!Number.isSafeInteger(input.fen) || input.fen < 0) {
    fail('invalid_voucher_fen', `vouchers[${index}].fen 必须是非负整数分`, 422);
  }
  return {
    ref,
    job,
    rider: input.rider ? requireText(input.rider, `vouchers[${index}].rider`) : null,
    month,
    kind,
    fen: input.fen,
  };
}

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    fail('invalid_' + field.split('.').pop(), `${field} 必须是非空字符串`, 422);
  }
  return value.trim();
}

function requireMonth(value, field) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    fail('invalid_' + field.split('.').pop(), `${field} 必须是 YYYY-MM`, 422);
  }
  return value;
}
