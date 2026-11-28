// 事实台账：站点流水版本、申诉、复核决定、报酬凭证。
//
// 台账只追加、不改写历史：每一次上传、更正、申诉、复核都留下不可变记录，
// 计算时再按当前「有效版本 + 复核重放」还原。这样既满足对账留痕，也能回答
// 「某次更正在当时影响了哪个结算月」。

import { fail } from './errors.mjs';
import {
  boolean,
  isoInstant,
  nonNegativeInt,
  optionalText,
  positiveInt,
  requireActor,
  requireRole,
  requireStation,
  text,
} from './validation.mjs';
import { formatInstant, monthOf, monthsSpanned } from './time.mjs';
import { normalizeVoucher } from './statement.mjs';

export const SEGMENT_KINDS = new Set(['dispatch', 'merchant_wait', 'claimed_wait']);

let counter = 0;
function nextId(prefix) {
  counter += 1;
  return `${prefix}${counter}`;
}

function normalizeSegmentInput(input, site) {
  if (!input || typeof input !== 'object') fail('invalid_segment', '流水必须是对象', 422);
  if (site !== undefined && input.site !== undefined && input.site !== site) {
    fail('site_mismatch', '流水站点与路径站点不一致', 422);
  }
  const resolvedSite = text(input.site ?? site, 'segment.site');
  const seq = positiveInt(input.seq, 'segment.seq');
  const rider = text(input.rider, 'segment.rider');
  const duty = text(input.duty, 'segment.duty');
  const job = text(input.job, 'segment.job');
  const kind = text(input.kind, 'segment.kind');
  if (!SEGMENT_KINDS.has(kind)) fail('invalid_segment_kind', `未知流水类型：${kind}`, 422);
  const fromMs = isoInstant(input.from, 'segment.from');
  const untilMs = isoInstant(input.until, 'segment.until');
  if (untilMs <= fromMs) fail('invalid_segment_range', '流水结束时间必须晚于开始时间', 422);
  const supersedes =
    input.supersedes === undefined || input.supersedes === null
      ? null
      : positiveInt(input.supersedes, 'segment.supersedes');
  if (supersedes !== null && supersedes === seq) {
    fail('invalid_supersedes', '不能更正自身序号', 422);
  }
  return { site: resolvedSite, seq, rider, duty, job, kind, fromMs, untilMs, supersedes };
}

function normalizeAppealInput(input) {
  if (!input || typeof input !== 'object') fail('invalid_appeal', '申诉必须是对象', 422);
  const rider = text(input.rider, 'appeal.rider');
  const duty = text(input.duty, 'appeal.duty');
  const job = optionalText(input.job, 'appeal.job');
  const reason = text(input.reason, 'appeal.reason');
  const fromMs = isoInstant(input.from, 'appeal.from');
  const untilMs = isoInstant(input.until, 'appeal.until');
  if (untilMs <= fromMs) fail('invalid_appeal_range', '申诉结束时间必须晚于开始时间', 422);
  const kind = input.kind === undefined ? 'claimed_wait' : text(input.kind, 'appeal.kind');
  if (!SEGMENT_KINDS.has(kind)) fail('invalid_appeal_kind', `未知申诉类型：${kind}`, 422);
  return { rider, duty, job, reason, kind, fromMs, untilMs };
}

export class Ledger {
  constructor({ terms, clock = () => Date.now() }) {
    this.terms = terms;
    this.clock = clock;
    this.segments = [];
    this.appeals = [];
    this.reviews = [];
    this.vouchers = [];
    this.audit = [];
  }

  nextId(prefix) {
    counter += 1;
    return `${prefix}${counter}`;
  }

  log(actor, action, detail) {
    const entry = {
      id: this.nextId('A'),
      at: formatInstant(this.clock()),
      actor: { role: actor?.role ?? null, id: actor?.id ?? null },
      action,
      detail,
    };
    this.audit.push(entry);
    return entry;
  }

  // ---------- 站点流水 ----------

  isSuperseded(record) {
    // 同一站点内，只要有任何一条更晚的记录声明更正了该序号，旧记录即失效；
    // 更正链自带传递性（5 更正 3、3 更正 2 ⇒ 3 与 2 都失效）。
    return this.segments.some(
      other =>
        other.site === record.site &&
        other.id !== record.id &&
        other.supersedes === record.seq,
    );
  }

  refreshActive() {
    for (const record of this.segments) record.active = !this.isSuperseded(record);
  }

  nextSeq(site) {
    const seqs = this.segments.filter(record => record.site === site).map(record => record.seq);
    return seqs.length === 0 ? 1 : Math.max(...seqs) + 1;
  }

  /** 站点上传自己的流水。带 supersedes 即形成更正；同序号再传视为新版本。 */
  uploadSegment(actor, site, input) {
    requireStation(actor, site);
    const facts = normalizeSegmentInput(input, site);
    if (facts.supersedes !== null) {
      const target = this.segments.filter(
        record => record.site === facts.site && record.seq === facts.supersedes,
      );
      if (target.length === 0) {
        fail('unknown_supersedes', `站点 ${facts.site} 没有序号 ${facts.supersedes} 可更正`, 404);
      }
    }
    const version = this.segments.filter(
      record => record.site === facts.site && record.seq === facts.seq,
    ).length + 1;
    const record = {
      id: nextId('S'),
      ...facts,
      version,
      active: true,
      uploadedAt: formatInstant(this.clock()),
      uploadedBy: actor.id,
      monthHint: monthOf(facts.fromMs),
    };
    this.segments.push(record);
    this.refreshActive();
    this.log(actor, 'segment.upload', { site: record.site, seq: record.seq, version: record.version });
    return this.publicSegment(record);
  }

  /** 更正：只允许站点改自己的流水，不能改对方站点的事实。更正产生新序号。 */
  correctSegment(actor, site, seq, input) {
    requireStation(actor, site);
    if (!input || typeof input !== 'object') fail('invalid_segment', '更正必须是对象', 422);
    const existing = this.segments.filter(record => record.site === site && record.seq === seq && record.active);
    if (existing.length === 0) fail('unknown_segment', `站点 ${site} 没有序号 ${seq} 的有效流水`, 404);
    const base = existing[0];
    const merged = {
      site,
      seq: this.nextSeq(site),
      rider: input.rider ?? base.rider,
      duty: input.duty ?? base.duty,
      job: input.job ?? base.job,
      kind: input.kind ?? base.kind,
      from: input.from ?? formatInstant(base.fromMs),
      until: input.until ?? formatInstant(base.untilMs),
      supersedes: seq,
    };
    return this.uploadSegment(actor, site, merged);
  }

  publicSegment(record) {
    return {
      id: record.id,
      site: record.site,
      seq: record.seq,
      version: record.version,
      rider: record.rider,
      duty: record.duty,
      job: record.job,
      kind: record.kind,
      from: formatInstant(record.fromMs),
      until: formatInstant(record.untilMs),
      month: monthOf(record.fromMs),
      active: record.active,
      supersedes: record.supersedes,
    };
  }

  activeSegments() {
    return this.segments.filter(record => record.active);
  }

  // ---------- 申诉 ----------

  submitAppeal(actor, input) {
    requireRole(actor, ['rider']);
    const facts = normalizeAppealInput(input);
    if (facts.rider !== actor.id) {
      fail('forbidden', '申诉只能由对应骑手本人提交', 403);
    }
    const appeal = {
      id: nextId('AP'),
      ...facts,
      submittedAt: formatInstant(this.clock()),
      submittedBy: actor.id,
    };
    this.appeals.push(appeal);
    this.log(actor, 'appeal.submit', { appeal: appeal.id, rider: appeal.rider, duty: appeal.duty });
    return this.publicAppeal(appeal);
  }

  publicAppeal(appeal) {
    return {
      id: appeal.id,
      rider: appeal.rider,
      duty: appeal.duty,
      job: appeal.job,
      kind: appeal.kind,
      reason: appeal.reason,
      from: formatInstant(appeal.fromMs),
      until: formatInstant(appeal.untilMs),
      submittedAt: appeal.submittedAt,
    };
  }

  // ---------- 复核 ----------

  reviewerCanReview(actor, duty) {
    if (actor.role === 'platform') return true;
    if (actor.role !== 'reviewer' && actor.role !== 'station') return false;
    const scopes = actor.duties ?? actor.scopeDuties;
    if (Array.isArray(scopes) && scopes.length > 0) return scopes.includes(duty);
    return true;
  }

  submitReview(actor, input) {
    requireRole(actor, ['reviewer', 'station', 'platform']);
    if (!input || typeof input !== 'object') fail('invalid_review', '复核必须是对象', 422);
    const action = text(input.action, 'review.action');
    if (!['confirm', 'adjust', 'decline', 'dispute'].includes(action)) {
      fail('invalid_review_action', `未知复核动作：${action}`, 422);
    }
    const rider = text(input.rider, 'review.rider');
    const duty = text(input.duty, 'review.duty');
    if (!this.reviewerCanReview(actor, duty)) {
      fail('forbidden', `操作人无权复核班次 ${duty}`, 403);
    }
    const review = {
      id: nextId('RV'),
      rider,
      duty,
      action,
      at: formatInstant(this.clock()),
      by: actor.id,
      note: optionalText(input.note, 'review.note'),
    };
    if (input.segmentIds !== undefined) {
      if (!Array.isArray(input.segmentIds) || input.segmentIds.length === 0) {
        fail('invalid_segmentIds', 'segmentIds 必须是非空数组', 422);
      }
      review.segmentIds = input.segmentIds.map(id => text(id, 'review.segmentId'));
    }
    if (input.appealIds !== undefined) {
      if (!Array.isArray(input.appealIds) || input.appealIds.length === 0) {
        fail('invalid_appealIds', 'appealIds 必须是非空数组', 422);
      }
      review.appealIds = input.appealIds.map(id => text(id, 'review.appealId'));
    }
    if (input.site !== undefined) review.site = text(input.site, 'review.site');
    if (input.kinds !== undefined) {
      if (!Array.isArray(input.kinds) || input.kinds.length === 0) {
        fail('invalid_kinds', 'kinds 必须是非空数组', 422);
      }
      review.kinds = input.kinds.map(kind => text(kind, 'review.kind'));
    }
    if (input.range !== undefined && input.range !== null) {
      const fromMs = isoInstant(input.range.from, 'review.range.from');
      const untilMs = isoInstant(input.range.until, 'review.range.until');
      if (untilMs <= fromMs) fail('invalid_review_range', '补时范围结束必须晚于开始', 422);
      review.range = { fromMs, untilMs };
    }
    if (!review.segmentIds && !review.appealIds && !review.site && !review.kinds) {
      fail('review_scope_required', '复核必须点名来源、申诉或补时范围', 422);
    }
    // 点名的流水/申诉必须真实存在，且属于同一骑手、同一班，避免复核落到别人身上。
    for (const segmentId of review.segmentIds ?? []) {
      const segment = this.segments.find(item => item.id === segmentId);
      if (!segment) fail('unknown_segment', `复核点名的流水 ${segmentId} 不存在`, 404);
      if (segment.rider !== rider || segment.duty !== duty) {
        fail('review_scope_mismatch', `流水 ${segmentId} 不属于骑手 ${rider} 的班次 ${duty}`, 422);
      }
    }
    for (const appealId of review.appealIds ?? []) {
      const appeal = this.appeals.find(item => item.id === appealId);
      if (!appeal) fail('unknown_appeal', `复核点名的申诉 ${appealId} 不存在`, 404);
      if (appeal.rider !== rider || appeal.duty !== duty) {
        fail('review_scope_mismatch', `申诉 ${appealId} 不属于骑手 ${rider} 的班次 ${duty}`, 422);
      }
    }
    if (action === 'adjust' && !review.range) {
      fail('review_range_required', '调整补时必须给出补时范围', 422);
    }
    this.reviews.push(review);
    this.log(actor, 'review.submit', { review: review.id, rider, duty, action });
    return { ...review };
  }

  // ---------- 报酬凭证 ----------

  addVoucher(actor, input) {
    requireRole(actor, ['station', 'platform', 'finance']);
    const voucher = normalizeVoucher(input, this.vouchers.length);
    if (!voucher.rider) fail('invalid_voucher_rider', '报酬凭证必须带骑手', 422);
    if (this.vouchers.some(item => item.ref === voucher.ref)) {
      fail('duplicate_voucher', `报酬凭证 ${voucher.ref} 已存在`, 409);
    }
    this.vouchers.push({ ...voucher, ingestedAt: formatInstant(this.clock()) });
    this.log(actor, 'voucher.add', { ref: voucher.ref, rider: voucher.rider, kind: voucher.kind });
    return { ...voucher };
  }

  vouchersFor(rider, month) {
    return this.vouchers.filter(
      voucher => voucher.rider === rider && (month === undefined || voucher.month === month),
    );
  }

  // ---------- 视图切片 ----------

  factsFor(rider) {
    return { rider, segments: this.segments, appeals: this.appeals, reviews: this.reviews };
  }

  /** 某次更正或复核对哪些自然月产生影响。 */
  impactOf(kind, id) {
    if (kind === 'segment') {
      const record = this.segments.find(item => item.id === id);
      if (!record) fail('unknown_segment', `找不到流水 ${id}`, 404);
      const months = new Set(monthsSpanned(record.fromMs, record.untilMs));
      // 被更正的旧版本若曾跨到别的月份，那个月份同样受影响。
      if (record.supersedes !== null) {
        for (const previous of this.segments) {
          if (previous.site !== record.site || previous.seq !== record.supersedes) continue;
          for (const month of monthsSpanned(previous.fromMs, previous.untilMs)) months.add(month);
        }
      }
      return {
        kind,
        id: record.id,
        segment: this.publicSegment(record),
        months: [...months].sort(),
      };
    }
    if (kind === 'review') {
      const review = this.reviews.find(item => item.id === id);
      if (!review) fail('unknown_review', `找不到复核 ${id}`, 404);
      const months = new Set();
      for (const segmentId of review.segmentIds ?? []) {
        const segment = this.segments.find(item => item.id === segmentId);
        if (!segment) continue;
        for (const month of monthsSpanned(segment.fromMs, segment.untilMs)) months.add(month);
      }
      if (review.range) {
        for (const month of monthsSpanned(review.range.fromMs, review.range.untilMs)) months.add(month);
      }
      if (months.size === 0) return { kind, id: review.id, review, months: [], allMonths: true };
      return { kind, id: review.id, review, months: [...months].sort() };
    }
    fail('unknown_impact_kind', `未知变更类型：${kind}`, 422);
  }
}
