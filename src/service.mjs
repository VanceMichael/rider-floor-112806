// 业务装配：把台账、结算与查询组合成一个可被 HTTP 层调用的服务对象。

import { DomainError, fail } from './errors.mjs';
import { Ledger } from './ledger.mjs';
import { Settlement } from './settlement.mjs';
import { normalizeTerms } from './terms.mjs';
import { dutyStatement } from './statement.mjs';
import { resolveRider } from './guarantee.mjs';

export class RiderFloorService {
  constructor({ terms, clock = () => Date.now(), partner }) {
    this.ledger = new Ledger({ terms: normalizeTerms(terms), clock });
    this.settlement = new Settlement({ ledger: this.ledger, clock, partner });
    this.clock = clock;
  }

  /** 导入样例流水与凭证。id 稳定，重复导入不会复制。 */
  seed({ batches = [], vouchers = [], riderFallback }) {
    for (const batch of batches) {
      const record = {
        id: this.ledger.nextId('S'),
        site: batch.site,
        seq: batch.seq,
        rider: batch.rider ?? riderFallback,
        duty: batch.duty,
        job: batch.job,
        kind: batch.kind,
        fromMs: this.#parse(batch.from),
        untilMs: this.#parse(batch.until),
        supersedes: batch.supersedes ?? null,
        version: 1,
        active: true,
        uploadedAt: this.clock(),
        uploadedBy: batch.site,
        monthHint: null,
      };
      this.ledger.segments.push(record);
    }
    this.ledger.refreshActive();
    for (const voucher of vouchers) {
      this.ledger.vouchers.push({ ...voucher, rider: voucher.rider ?? riderFallback });
    }
    return this;
  }

  #parse(value) {
    return value instanceof Date ? value.getTime() : Date.parse(value);
  }

  // ---------- 站点 ----------

  uploadSegments(actor, site, items) {
    if (!Array.isArray(items) || items.length === 0) {
      fail('invalid_segments', '流水必须是非空数组', 422);
    }
    return items.map(item => this.ledger.uploadSegment(actor, site, item));
  }

  correctSegment(actor, site, seq, input) {
    return this.ledger.correctSegment(actor, site, seq, input);
  }

  // ---------- 骑手 ----------

  submitAppeal(actor, input) {
    return this.ledger.submitAppeal(actor, input);
  }

  riderMonth(actor, rider, month) {
    this.#assertCanViewRider(actor, rider);
    const statement = this.settlement.statementFor(rider, { month });
    const entry = statement.months.find(item => item.month === month);
    const positions = this.settlement.monthPosition(rider, month);
    const visible = {
      rider,
      month,
      known: Boolean(entry),
      includedMinutes: entry?.includedMinutes ?? 0,
      pendingMinutes: entry?.pendingMinutes ?? 0,
      guaranteeFen: entry?.guaranteeFen ?? 0,
      deductibleFen: entry?.deductibleFen ?? 0,
      payableFen: entry?.payableFen ?? 0,
      paidFen: entry?.paidFen ?? 0,
      committedFen: entry?.committedFen ?? 0,
      claimableFen: entry?.claimableFen ?? 0,
      overpaidFen: entry?.overpaidFen ?? 0,
      payoutState: entry?.payoutState ?? 'nothing',
      guaranteeSlices: entry?.guaranteeSlices ?? [],
      pendingSlices: entry?.pendingSlices ?? [],
      deductible: entry?.deductible ?? [],
      listedOnly: entry?.listedOnly ?? [],
      // 明细永远单列，不与抵扣混在一起。
      detail: {
        deductible: entry?.deductible ?? [],
        listedOnly: entry?.listedOnly ?? [],
      },
      pending: statement.pending,
      issues: statement.issues,
      manual: positions.manual,
    };
    if (actor.role === 'rider') {
      visible.claimable = entry
        ? entry.claimableFen > 0
          ? 'claimable'
          : entry.committedFen > 0
            ? 'submitted_unconfirmed'
            : 'nothing'
        : 'nothing';
    }
    return visible;
  }

  riderDuty(actor, rider, duty) {
    this.#assertCanViewRider(actor, rider);
    return dutyStatement({
      rider,
      duty,
      terms: this.ledger.terms,
      facts: resolveRider(this.ledger.factsFor(rider)),
    });
  }

  riderStatement(actor, rider) {
    this.#assertCanViewRider(actor, rider);
    return this.settlement.statementFor(rider);
  }

  #assertCanViewRider(actor, rider) {
    if (!actor) fail('unauthorized', '缺少操作人身份', 401);
    const allowed = ['rider', 'station', 'reviewer', 'cashier', 'finance', 'platform'];
    if (!allowed.includes(actor.role)) fail('forbidden_role', `未知角色：${actor.role}`, 403);
    if (actor.role === 'rider' && actor.id !== rider) {
      fail('forbidden', '骑手只能查看自己的保障工时', 403);
    }
  }

  // ---------- 复核 ----------

  submitReview(actor, input) {
    return this.ledger.submitReview(actor, input);
  }

  // ---------- 出纳 / 财务 ----------

  createDraft(actor, input) {
    return this.settlement.createDraft(actor, input);
  }

  refreshDraft(actor, batchRef) {
    return this.settlement.refreshDraft(actor, batchRef);
  }

  sendBatch(actor, batchRef) {
    return this.settlement.send(actor, batchRef);
  }

  syncReceipts(actor, batchRef) {
    return this.settlement.syncReceipts(actor, batchRef);
  }

  batchView(actor, batchRef) {
    this.#assertCanViewRider(actor, this.settlement.requireBatch(batchRef).rider);
    return this.settlement.publicBatch(this.settlement.requireBatch(batchRef));
  }

  batchBasis(actor, batchRef) {
    this.#assertCanViewRider(actor, this.settlement.requireBatch(batchRef).rider);
    return this.settlement.batchBasis(batchRef);
  }

  impact(actor, kind, id) {
    if (!actor) fail('unauthorized', '缺少操作人身份', 401);
    return this.ledger.impactOf(kind, id);
  }

  addVoucher(actor, input) {
    return this.ledger.addVoucher(actor, input);
  }

  auditTrail(actor) {
    if (!actor || !['reviewer', 'cashier', 'finance', 'platform'].includes(actor.role)) {
      fail('forbidden', '仅复核、出纳或财务可查看操作记录', 403);
    }
    return this.ledger.audit.slice();
  }
}

export { DomainError };
