// 发放台账：出纳草稿、发送冻结、财务逐行回执、迟到复核后的净差。
//
// 状态口径：
// - 草稿（draft）在发送前可以按最新事实重建，所以更正会改「当期待发金额」。
// - 发送（sent）后行与依据快照冻结；给骑手和给财务看到的都是同一份快照。
// - 回执（paid / rejected）是终态；没有回执的行是「已提交、未确认」，不是失败。
// - paidFen 只累计真正到账的行，已到账的保障补差属于同一债务的已付金额。
// - 复核减少应付时不回冲 paidFen，也不从后续班次扣款；只标人工核对。

import { fail } from './errors.mjs';
import { formatInstant } from './time.mjs';
import { applyPayments, baseStatement } from './statement.mjs';
import { resolveRider } from './guarantee.mjs';

const SENT = 'sent';
const DRAFT = 'draft';
const LINE_PENDING = new Set(['submitted', 'unconfirmed']);

function sumFen(values) {
  return values.reduce((sum, value) => sum + value, 0);
}

export class Settlement {
  constructor({ ledger, clock = () => Date.now(), partner }) {
    this.ledger = ledger;
    this.clock = clock;
    this.partner = partner;
    this.batches = new Map();
    this.lineIndex = new Map();
    this.discrepancies = [];
    this.sequence = 0;
  }

  // ---------- 计算 ----------

  statementFor(rider, { month } = {}) {
    const resolvedFacts = resolveRider(this.ledger.factsFor(rider));
    const base = baseStatement({
      rider,
      terms: this.ledger.terms,
      facts: resolvedFacts,
      vouchers: this.ledger.vouchers,
    });
    const months = base.months
      .filter(entry => month === undefined || entry.month === month)
      .map(entry => applyPayments(entry, this.paymentsFor(rider, entry.month)));
    return { ...base, months, month: month ?? null };
  }

  paymentsFor(rider, month) {
    let paidFen = 0;
    let committedFen = 0;
    const batchRefs = [];
    const lines = [];
    for (const batch of this.batches.values()) {
      if (batch.state !== SENT) continue;
      for (const line of batch.lines) {
        if (line.rider !== rider || line.month !== month) continue;
        batchRefs.push({ batchRef: batch.batchRef, lineRef: line.lineRef });
        lines.push({ ...line });
        if (line.state === 'paid') paidFen += line.settledFen;
        else if (LINE_PENDING.has(line.state)) committedFen += line.fen;
      }
    }
    return { paidFen, committedFen, batchRefs, lines };
  }

  /** 所有月份上的待发/已付概览。 */
  overview(rider) {
    return this.statementFor(rider);
  }

  // ---------- 草稿 ----------

  /**
   * 同一骑手同一个月不能同时存在于两个未发送草稿中，否则会双倍预付。
   * 只与草稿比较；已发送批次由 claimable 计算吸收。
   */
  #assertNoOverlappingDraft(rider, months, exceptBatchRef) {
    for (const batch of this.batches.values()) {
      if (batch.state !== DRAFT || batch.batchRef === exceptBatchRef || batch.rider !== rider) continue;
      const overlap = batch.months.filter(month => months.includes(month));
      if (overlap.length > 0) {
        fail('month_already_drafted', `月份 ${overlap.join('、')} 已在草稿 ${batch.batchRef} 中`, 409, {
          batchRef: batch.batchRef,
          months: overlap,
        });
      }
    }
  }

  createDraft(actor, { batchRef, rider, months }) {
    if (!actor || actor.role !== 'cashier') fail('forbidden', '仅出纳可创建发放草稿', 403);
    if (typeof batchRef !== 'string' || !batchRef.trim()) {
      fail('invalid_batchRef', 'batchRef 必须是非空字符串', 422);
    }
    if (this.batches.has(batchRef)) fail('duplicate_batch', `发放批次 ${batchRef} 已存在`, 409);
    if (typeof rider !== 'string' || !rider.trim()) fail('invalid_rider', 'rider 必须是非空字符串', 422);
    if (months !== undefined) {
      if (!Array.isArray(months) || months.length === 0) {
        fail('invalid_months', 'months 必须是非空数组', 422);
      }
      for (const month of months) {
        if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
          fail('invalid_months', `months 必须是 YYYY-MM：${month}`, 422);
        }
      }
    }
    const statement = this.statementFor(rider);
    const requestedMonths = months === undefined
      ? statement.months.map(entry => entry.month)
      : [...months].sort();
    this.#assertNoOverlappingDraft(rider, requestedMonths, batchRef);
    const selected = statement.months.filter(entry => requestedMonths.includes(entry.month));
    const blocked = selected.filter(entry => entry.unconfirmedFen > 0);
    if (blocked.length > 0) {
      fail(
        'awaiting_receipt',
        '上一个批次仍有未确认行，暂不能按净差新建批次',
        409,
        { months: blocked.map(entry => entry.month) },
      );
    }
    const lines = [];
    for (const entry of selected) {
      if (entry.claimableFen <= 0) continue;
      lines.push({
        lineRef: `${batchRef}-${lines.length + 1}`,
        rider,
        month: entry.month,
        fen: entry.claimableFen,
        state: 'draft',
        settledFen: 0,
      });
    }
    if (lines.length === 0) {
      fail('nothing_claimable', '没有可发放的保障差额', 409, {
        months: selected.map(entry => entry.month),
      });
    }
    const batch = {
      batchRef,
      state: DRAFT,
      rider,
      months: lines.map(line => line.month),
      lines,
      createdAt: formatInstant(this.clock()),
      createdBy: actor.id,
      basis: this.snapshotBasis(rider, lines.map(line => line.month)),
      history: [{ at: formatInstant(this.clock()), action: 'draft.created' }],
    };
    this.batches.set(batchRef, batch);
    this.log(actor, 'batch.draft', { batchRef, rider, lines: lines.length });
    return this.publicBatch(batch);
  }

  /** 发送前重建草稿行，吸收最新更正。 */
  refreshDraft(actor, batchRef) {
    if (!actor || actor.role !== 'cashier') fail('forbidden', '仅出纳可修改发放草稿', 403);
    const batch = this.requireBatch(batchRef);
    if (batch.state !== DRAFT) fail('batch_frozen', `批次 ${batchRef} 已发送，不能改金额`, 409);
    this.#rebuildDraftLines(batch);
    batch.history.push({ at: formatInstant(this.clock()), action: 'draft.refreshed' });
    this.log(actor, 'batch.refresh', { batchRef });
    return this.publicBatch(batch);
  }

  /** 按当前事实重算草稿行；行号按月份顺序稳定重排。 */
  #rebuildDraftLines(batch) {
    const statement = this.statementFor(batch.rider);
    const selected = statement.months.filter(entry => batch.months.includes(entry.month));
    const blocked = selected.filter(entry => entry.unconfirmedFen > 0);
    if (blocked.length > 0) {
      fail('awaiting_receipt', '仍有未确认行，暂不能改待发金额', 409, {
        months: blocked.map(entry => entry.month),
      });
    }
    const rebuilt = [];
    for (const entry of selected) {
      if (entry.claimableFen <= 0) continue;
      rebuilt.push({ month: entry.month, fen: entry.claimableFen });
    }
    if (rebuilt.length === 0) fail('nothing_claimable', '没有可发放的保障差额', 409);
    batch.lines = rebuilt.map((item, index) => ({
      lineRef: `${batch.batchRef}-${index + 1}`,
      rider: batch.rider,
      month: item.month,
      fen: item.fen,
      state: 'draft',
      settledFen: 0,
    }));
    batch.months = batch.lines.map(line => line.month);
    batch.basis = this.snapshotBasis(batch.rider, batch.months);
    return batch;
  }

  snapshotBasis(rider, months) {
    const statement = this.statementFor(rider);
    return {
      takenAt: formatInstant(this.clock()),
      months: months.map(month => {
        const entry = statement.months.find(item => item.month === month);
        return {
          month,
          includedMinutes: entry?.includedMinutes ?? 0,
          pendingMinutes: entry?.pendingMinutes ?? 0,
          guaranteeFen: entry?.guaranteeFen ?? 0,
          guaranteeRemainderMs: entry?.guaranteeRemainderMs ?? 0,
          guaranteeSlices: entry?.guaranteeSlices ?? [],
          deductible: entry?.deductible ?? [],
          listedOnly: entry?.listedOnly ?? [],
          payableFen: entry?.payableFen ?? 0,
          claimableFen: entry?.claimableFen ?? 0,
          pendingSlices: entry?.pendingSlices ?? [],
        };
      }),
    };
  }

  // ---------- 发送 ----------

  /**
   * 发送到财务。partner 是 { submit(batch), query(batchRef) } 形状的适配器。
   * 202 表示收件；409 existing_batch 表示同编号已提交，按幂等处理。
   */
  async send(actor, batchRef) {
    if (!actor || actor.role !== 'cashier') fail('forbidden', '仅出纳可发送批次', 403);
    const batch = this.requireBatch(batchRef);
    if (batch.state === SENT) return { batch: this.publicBatch(batch), idempotent: true };
    // 发送前吸收最新更正：草稿期的待发金额以当前事实为准，避免发出过期金额。
    this.#rebuildDraftLines(batch);
    const payload = {
      batchRef: batch.batchRef,
      lines: batch.lines.map(line => ({
        lineRef: line.lineRef,
        rider: line.rider,
        month: line.month,
        fen: line.fen,
      })),
    };
    const result = await this.partner.submit(payload);
    if (result.status === 409) {
      // 同编号已在财务侧存在：视为已发送，不重复入账。
      batch.history.push({ at: formatInstant(this.clock()), action: 'send.existing' });
    } else if (result.status !== 202 && result.status !== 200) {
      fail('partner_submit_failed', `财务未接收批次：HTTP ${result.status}`, 502, result.body);
    } else {
      batch.history.push({ at: formatInstant(this.clock()), action: 'send.accepted' });
    }
    batch.state = SENT;
    batch.sentAt = formatInstant(this.clock());
    for (const line of batch.lines) {
      line.state = 'submitted';
      line.settledFen = 0;
      this.lineIndex.set(line.lineRef, { batchRef, line });
    }
    this.log(actor, 'batch.send', { batchRef, lines: batch.lines.length });
    return { batch: this.publicBatch(batch), idempotent: false };
  }

  /** 拉取回执并逐行落地。缺失行保持待查。 */
  async syncReceipts(actor, batchRef) {
    if (!actor || !['cashier', 'finance'].includes(actor.role)) {
      fail('forbidden', '仅出纳或财务可查询回执', 403);
    }
    const batch = this.requireBatch(batchRef);
    if (batch.state !== SENT) fail('batch_not_sent', `批次 ${batchRef} 尚未发送`, 409);
    const result = await this.partner.query(batchRef);
    if (result.status !== 200) {
      fail('partner_query_failed', `财务查询失败：HTTP ${result.status}`, 502, result.body);
    }
    const reported = Array.isArray(result.body?.lines) ? result.body.lines : [];
    const applied = [];
    const skipped = [];
    const unknown = [];
    for (const item of reported) {
      const found = this.lineIndex.get(item.lineRef);
      if (!found || found.batchRef !== batchRef) {
        unknown.push(item.lineRef);
        continue;
      }
      const outcome = this.applyReceipt(batch, found.line, item);
      if (outcome.applied) applied.push(outcome);
      else skipped.push(outcome);
    }
    batch.history.push({
      at: formatInstant(this.clock()),
      action: 'receipts.synced',
      applied: applied.length,
      skipped: skipped.length,
      unknown: unknown.length,
    });
    return {
      batch: this.publicBatch(batch),
      applied,
      skipped,
      unknownLineRefs: unknown,
      awaiting: batch.lines.filter(line => LINE_PENDING.has(line.state)).map(line => line.lineRef),
    };
  }

  applyReceipt(batch, line, receipt) {
    if (receipt.lineRef !== line.lineRef) fail('line_mismatch', '回执行与批次行不匹配', 500);
    if (receipt.state !== 'paid' && receipt.state !== 'rejected') {
      fail('invalid_receipt_state', `未知回执状态：${receipt.state}`, 502);
    }
    if (!Number.isSafeInteger(receipt.settledFen) || receipt.settledFen < 0) {
      fail('invalid_settled_fen', '回执金额必须是非负整数分', 502);
    }
    if (receipt.state === 'paid' && receipt.settledFen !== line.fen) {
      this.discrepancies.push({
        code: 'paid_amount_mismatch',
        batchRef: batch.batchRef,
        lineRef: line.lineRef,
        expectedFen: line.fen,
        settledFen: receipt.settledFen,
        at: formatInstant(this.clock()),
        manual: true,
      });
    }
    const previousState = line.state;
    const previousSettled = line.settledFen;
    if (previousState === 'paid' || previousState === 'rejected') {
      if (previousState !== receipt.state) {
        this.discrepancies.push({
          code: 'conflicting_receipt',
          batchRef: batch.batchRef,
          lineRef: line.lineRef,
          previous: { state: previousState, settledFen: previousSettled },
          incoming: { state: receipt.state, settledFen: receipt.settledFen },
          at: formatInstant(this.clock()),
          manual: true,
        });
        // 终态不静默改写；保留首次到账结果，冲突留给人工核对。
        return {
          lineRef: line.lineRef,
          applied: false,
          reason: 'conflicting_receipt',
          manual: true,
        };
      }
      if (receipt.state === 'paid' && receipt.settledFen < previousSettled) {
        this.discrepancies.push({
          code: 'paid_reduction',
          batchRef: batch.batchRef,
          lineRef: line.lineRef,
          previousSettled,
          incoming: receipt.settledFen,
          manual: true,
        });
        return { lineRef: line.lineRef, applied: false, reason: 'paid_reduction', manual: true };
      }
      return { lineRef: line.lineRef, applied: false, reason: 'duplicate' };
    }
    line.state = receipt.state;
    line.settledFen = receipt.state === 'paid' ? receipt.settledFen : 0;
    line.reportedAt = formatInstant(this.clock());
    return { lineRef: line.lineRef, applied: true, state: line.state, settledFen: line.settledFen };
  }

  // ---------- 查询 ----------

  requireBatch(batchRef) {
    const batch = this.batches.get(batchRef);
    if (!batch) fail('unknown_batch', `找不到发放批次 ${batchRef}`, 404);
    return batch;
  }

  publicBatch(batch) {
    return {
      batchRef: batch.batchRef,
      rider: batch.rider,
      state: batch.state,
      months: batch.months,
      createdAt: batch.createdAt,
      sentAt: batch.sentAt ?? null,
      lines: batch.lines.map(line => ({
        lineRef: line.lineRef,
        rider: line.rider,
        month: line.month,
        fen: line.fen,
        state: line.state,
        settledFen: line.settledFen,
        reportedAt: line.reportedAt ?? null,
      })),
      awaitingReceipt: batch.lines
        .filter(line => LINE_PENDING.has(line.state))
        .map(line => line.lineRef),
      // 草稿期是可变的当前依据；发送后即为冻结快照，与 /basis 返回一致。
      basis: batch.basis,
    };
  }

  /** 已发送批次冻结的依据快照，供骑手与出纳回查原样。 */
  batchBasis(batchRef) {
    const batch = this.requireBatch(batchRef);
    if (batch.state !== SENT) fail('batch_not_sent', `批次 ${batchRef} 尚未发送`, 409);
    return { batchRef, state: batch.state, sentAt: batch.sentAt, basis: batch.basis, lines: batch.lines.map(line => ({ ...line })) };
  }

  /** 对同一月的应付与已付分别展示，并标出人工核对项。 */
  monthPosition(rider, month) {
    const statement = this.statementFor(rider, { month });
    const entry = statement.months.find(item => item.month === month);
    if (!entry) {
      return {
        rider,
        month,
        known: false,
        payableFen: 0,
        paidFen: 0,
        committedFen: 0,
        claimableFen: 0,
        overpaidFen: 0,
        manual: [],
      };
    }
    return {
      rider,
      month,
      known: true,
      includedMinutes: entry.includedMinutes,
      pendingMinutes: entry.pendingMinutes,
      guaranteeFen: entry.guaranteeFen,
      deductibleFen: entry.deductibleFen,
      payableFen: entry.payableFen,
      paidFen: entry.paidFen,
      committedFen: entry.committedFen,
      claimableFen: entry.claimableFen,
      overpaidFen: entry.overpaidFen,
      payoutState: entry.payoutState,
      manual: this.discrepancies
        .filter(item => item.batchRef && this.batches.get(item.batchRef)?.rider === rider &&
          this.batches.get(item.batchRef)?.months.includes(month))
        .map(item => ({ ...item })),
    };
  }

  discrepanciesFor(rider) {
    return this.discrepancies.filter(item => {
      const batch = this.batches.get(item.batchRef);
      return batch && batch.rider === rider;
    });
  }

  log(actor, action, detail) {
    const entry = {
      at: formatInstant(this.clock()),
      actor: { role: actor?.role ?? null, id: actor?.id ?? null },
      action,
      detail,
    };
    this.sequence += 1;
    entry.seq = this.sequence;
    this.ledger.audit.push({ id: `B${this.sequence}`, ...entry });
  }
}
