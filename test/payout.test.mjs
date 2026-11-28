import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { RiderFloorService } from '../src/service.mjs'
import { createScriptedPartner } from '../src/partner-client.mjs'

const root = new URL('../fixtures/', import.meta.url)
const json = async name => JSON.parse(await readFile(new URL(name, root), 'utf8'))

const cashier = { role: 'cashier', id: 'C1' }
const finance = { role: 'finance', id: 'F1' }
const reviewer = { role: 'reviewer', id: 'V1' }

async function setup(contractOverride) {
  const [terms, batches, vouchers, contract] = await Promise.all([
    json('terms.json'),
    json('station_batches.json'),
    json('earnings.json'),
    json('partner-http.json'),
  ])
  const partner = createScriptedPartner(contractOverride ?? contract)
  const service = new RiderFloorService({ terms, partner })
  service.seed({
    batches,
    vouchers: vouchers.map(v => ({ ...v, rider: 'R1' })),
    riderFallback: 'R1',
  })
  return { service, partner }
}

/** 生成「所有行都足额到账」的合同，避免样例合同里 P42-2 被拒的干扰。 */
function allPaidContract(amounts = { '2026-12': 1391, '2027-01': 903 }) {
  return {
    routes: [
      {
        method: 'POST',
        path: '/cashier/batches',
        request: {
          batchRef: 'P42',
          lines: [{ lineRef: 'P42-1', rider: 'R1', month: '2026-12', fen: 1391 }],
        },
        responses: [[202, { accepted: true }]],
      },
      {
        method: 'GET',
        path: '/cashier/batches/P42',
        request: null,
        responses: [[200, {
          lines: Object.entries(amounts).map(([month, fen], index) => ({
            lineRef: `P42-${index + 1}`,
            state: 'paid',
            settledFen: fen,
          })),
        }]],
      },
    ],
  }
}

test('草稿只包含无争议差额，发送前更正会改当期待发金额', async () => {
  const { service } = await setup()
  const draft = service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  assert.equal(draft.lines.length, 2)
  assert.deepEqual(draft.lines.map(line => [line.month, line.fen]), [
    ['2026-12', 1391],
    ['2027-01', 903],
  ])
  // 发送前到账一笔新的订单基本报酬，可抵扣金额增加
  service.addVoucher({ role: 'station', id: 'E' }, {
    ref: 'EB1', job: 'J31', rider: 'R1', month: '2027-01', kind: 'delivery', fen: 100,
  })
  const refreshed = service.refreshDraft(cashier, 'P42')
  assert.equal(refreshed.lines.find(line => line.month === '2027-01').fen, 803)
})

test('发送后行与依据冻结，给骑手和给财务看到同一份快照', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  const sent = await service.sendBatch(cashier, 'P42')
  assert.equal(sent.batch.state, 'sent')
  // 发送后再来更正，不改变已发送行
  service.addVoucher({ role: 'station', id: 'E' }, {
    ref: 'EC1', job: 'J31', rider: 'R1', month: '2026-12', kind: 'subsidy', fen: 500,
  })
  const basis = service.batchBasis(cashier, 'P42')
  assert.equal(basis.lines.find(line => line.month === '2026-12').fen, 1391)
  assert.equal(basis.basis.months.find(m => m.month === '2026-12').payableFen, 1391)
  // 骑手视角看到的已提交金额与批次行一致，但未确认
  const riderView = service.riderMonth({ role: 'rider', id: 'R1' }, 'R1', '2026-12')
  assert.equal(riderView.committedFen, 1391)
  assert.equal(riderView.claimableFen, 0)
  assert.equal(riderView.claimable, 'submitted_unconfirmed')
})

test('部分回执：未回执行保持待查，已回执行到账', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  const first = await service.syncReceipts(finance, 'P42')
  assert.deepEqual(first.applied.map(item => item.lineRef), ['P42-1'])
  assert.deepEqual(first.awaiting, ['P42-2'])
  const dec = service.settlement.monthPosition('R1', '2026-12')
  assert.equal(dec.paidFen, 1391)
  assert.equal(dec.claimableFen, 0)
  const jan = service.settlement.monthPosition('R1', '2027-01')
  assert.equal(jan.paidFen, 0)
  assert.equal(jan.committedFen, 903)
  assert.equal(jan.payoutState, 'submitted_unconfirmed')
  // 第二次查询拿到剩余行；重复回报的已终态行不再重复应用
  const second = await service.syncReceipts(finance, 'P42')
  assert.deepEqual(second.applied.map(item => item.lineRef), ['P42-2'])
  assert.deepEqual(second.awaiting, [])
})

test('重复查询同一行不会重复入账', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  await service.syncReceipts(finance, 'P42')
  // 第二次查询：P42-1 已终态，重复回报被跳过；P42-2 首次拿到 rejected
  const again = await service.syncReceipts(finance, 'P42')
  assert.deepEqual(again.applied.map(item => item.lineRef), ['P42-2'])
  assert.ok(again.skipped.some(item => item.lineRef === 'P42-1' && item.reason === 'duplicate'))
  const dec = service.settlement.monthPosition('R1', '2026-12')
  assert.equal(dec.paidFen, 1391)
  // 第三次查询全部是重复回报，不再改动任何行
  const third = await service.syncReceipts(finance, 'P42')
  assert.equal(third.applied.length, 0)
  assert.equal(service.settlement.monthPosition('R1', '2026-12').paidFen, 1391)
})

test('财务拒绝的行不计已付，也不回冲成新的订单报酬', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  await service.syncReceipts(finance, 'P42')
  await service.syncReceipts(finance, 'P42')
  const jan = service.settlement.monthPosition('R1', '2027-01')
  assert.equal(jan.paidFen, 0)
  assert.equal(jan.committedFen, 0)
  assert.equal(jan.claimableFen, 903)
})

test('重送同一批次编号被财务视为已存在，不重复入账', async () => {
  const { service, partner } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  assert.equal(partner.requests.length, 1)
  const again = await service.sendBatch(cashier, 'P42')
  assert.equal(again.idempotent, true)
  // 第二次 send 是本地幂等，不会再发请求
  assert.equal(partner.requests.length, 1)
})

test('财务侧已存在同编号时按已发送处理，不重复落行', async () => {
  const { service, partner } = await setup({
    routes: [{
      method: 'POST',
      path: '/cashier/batches',
      request: { batchRef: 'P42', lines: [{ lineRef: 'P42-1', rider: 'R1', month: '2026-12', fen: 1391 }] },
      responses: [[409, { error: 'existing_batch' }]],
    }],
  })
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  const result = await service.sendBatch(cashier, 'P42')
  assert.equal(result.batch.state, 'sent')
  assert.equal(partner.requests.length, 1)
  assert.equal(service.riderMonth(finance, 'R1', '2026-12').committedFen, 1391)
})

test('已发放后再来更正：先确认旧发放结果，再按净差补发', async () => {
  const { service } = await setup(allPaidContract())
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  await service.syncReceipts(finance, 'P42')
  const janPaid = service.settlement.monthPosition('R1', '2027-01')
  assert.equal(janPaid.paidFen, 903)
  assert.equal(janPaid.committedFen, 0)
  // 西站更正自己的流水，把跨站已覆盖的时段延长 15 分钟（均落在 2027-01）。
  const west = service.ledger.segments.find(
    record => record.site === 'W' && record.seq === 1 && record.active,
  )
  service.ledger.segments.push({
    ...west,
    id: service.ledger.nextId('S'),
    seq: service.ledger.nextSeq('W'),
    version: west.version + 1,
    supersedes: west.seq,
    fromMs: west.fromMs,
    untilMs: west.untilMs + 15 * 60_000,
    active: true,
  })
  service.ledger.refreshActive()
  const jan = service.settlement.monthPosition('R1', '2027-01')
  assert.ok(jan.payableFen > 903)
  const topUp = service.createDraft(cashier, { batchRef: 'P43', rider: 'R1' })
  const line = topUp.lines.find(item => item.month === '2027-01')
  assert.equal(line.fen, jan.payableFen - 903)
  // 2026-12 已结清，不再出行
  assert.equal(topUp.lines.some(item => item.month === '2026-12'), false)
})

test('旧发放结果未确认时不允许按净差新建批次', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  service.settlement.requireBatch('P42').lines[0].state = 'rejected'
  assert.throws(
    () => service.createDraft(cashier, { batchRef: 'P43', rider: 'R1' }),
    err => err.code === 'awaiting_receipt',
  )
})

/** 回显式财务：提交什么，就逐行按原额到账。适合验证金额随事实变化的场景。 */
function echoPartner() {
  const batches = new Map()
  return {
    async submit(payload) {
      batches.set(payload.batchRef, payload.lines.map(line => ({
        lineRef: line.lineRef,
        state: 'paid',
        settledFen: line.fen,
      })))
      return { status: 202, body: { accepted: true } }
    },
    async query(batchRef) {
      return { status: 200, body: { lines: structuredClone(batches.get(batchRef) ?? []) } }
    },
  }
}

test('复核减少差额：已付保留，应付下降，标人工核对而不是扣后续班次', async () => {
  const { service } = await setup()
  service.settlement.partner = echoPartner()
  // 复核先确认等待时间，使 2027-01 应付升高，随第一批足额发放
  const awaiting = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  service.submitReview(reviewer, {
    rider: 'R1', duty: 'D8', action: 'confirm', segmentIds: awaiting.map(s => s.id),
  })
  const paidMonth = service.settlement.monthPosition('R1', '2027-01')
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  await service.syncReceipts(finance, 'P42')
  assert.equal(service.settlement.monthPosition('R1', '2027-01').paidFen, paidMonth.payableFen)
  // 迟来复核推翻先前认定：同一个月应付下调
  service.submitReview(reviewer, {
    rider: 'R1', duty: 'D8', action: 'decline', segmentIds: awaiting.map(s => s.id),
  })
  const jan = service.settlement.monthPosition('R1', '2027-01')
  assert.ok(jan.payableFen < paidMonth.payableFen)
  assert.equal(jan.paidFen, paidMonth.payableFen)
  assert.equal(jan.overpaidFen, paidMonth.payableFen - jan.payableFen)
  assert.equal(jan.payoutState, 'overpaid_manual')
  // 不会从其他月份已结清金额里倒扣
  const dec = service.settlement.monthPosition('R1', '2026-12')
  assert.equal(dec.payableFen, 1391)
  assert.equal(dec.paidFen, 1391)
  // 后续新建批次不会把负差塞进别的月份，也不会用其他月份补扣
  assert.throws(
    () => service.createDraft(cashier, { batchRef: 'P43', rider: 'R1' }),
    err => err.code === 'nothing_claimable',
  )
})

test('回执金额低于批次行时标人工核对，不静默扣减', async () => {
  const { service } = await setup({
    routes: [
      {
        method: 'POST', path: '/cashier/batches',
        request: { batchRef: 'P42', lines: [{ lineRef: 'P42-1', rider: 'R1', month: '2026-12', fen: 1391 }] },
        responses: [[202, { accepted: true }]],
      },
      {
        method: 'GET', path: '/cashier/batches/P42', request: null,
        responses: [[200, { lines: [
          { lineRef: 'P42-1', state: 'paid', settledFen: 1200 },
          { lineRef: 'P42-2', state: 'paid', settledFen: 903 },
        ] }]],
      },
    ],
  })
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  const synced = await service.syncReceipts(finance, 'P42')
  assert.ok(synced.batch.lines.length === 2)
  const dec = service.settlement.monthPosition('R1', '2026-12')
  assert.equal(dec.paidFen, 1200)
  assert.ok(dec.manual.some(item => item.code === 'paid_amount_mismatch'))
})

test('回执中未知行号被单独报出，不污染本批次', async () => {
  const { service } = await setup({
    routes: [
      {
        method: 'POST', path: '/cashier/batches',
        request: { batchRef: 'P42', lines: [{ lineRef: 'P42-1', rider: 'R1', month: '2026-12', fen: 1391 }] },
        responses: [[202, { accepted: true }]],
      },
      {
        method: 'GET', path: '/cashier/batches/P42', request: null,
        responses: [[200, { lines: [{ lineRef: 'OTHER-9', state: 'paid', settledFen: 100 }] }]],
      },
    ],
  })
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  const synced = await service.syncReceipts(finance, 'P42')
  assert.deepEqual(synced.unknownLineRefs, ['OTHER-9'])
  assert.deepEqual(synced.awaiting, ['P42-1', 'P42-2'])
})

test('出纳与财务之外的角色不能发送或查询回执', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await assert.rejects(() => service.sendBatch(reviewer, 'P42'), err => err.status === 403)
  await assert.rejects(() => service.syncReceipts({ role: 'rider', id: 'R1' }, 'P42'), err => err.status === 403)
})

test('没有可发差额时拒绝创建空批次', async () => {
  const { service } = await setup(allPaidContract())
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  await service.syncReceipts(finance, 'P42')
  await service.syncReceipts(finance, 'P42')
  assert.throws(
    () => service.createDraft(cashier, { batchRef: 'P44', rider: 'R1' }),
    err => err.code === 'nothing_claimable',
  )
})

test('财务查询同一班：区分可领、已提交未确认与已结清', async () => {
  const { service } = await setup()
  const decBefore = service.riderMonth(finance, 'R1', '2026-12')
  assert.equal(decBefore.claimableFen, 1391)
  assert.equal(decBefore.payoutState, 'claimable')
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  const decSubmitted = service.riderMonth(finance, 'R1', '2026-12')
  assert.equal(decSubmitted.claimableFen, 0)
  assert.equal(decSubmitted.committedFen, 1391)
  assert.equal(decSubmitted.payoutState, 'submitted_unconfirmed')
  await service.syncReceipts(finance, 'P42')
  const decPaid = service.riderMonth(finance, 'R1', '2026-12')
  assert.equal(decPaid.paidFen, 1391)
  assert.equal(decPaid.payoutState, 'settled')
})

test('某次更正的生效结算月可单独查回', async () => {
  const { service } = await setup()
  const corrected = service.correctSegment({ role: 'station', id: 'E' }, 'E', 1, {
    until: '2026-12-31T16:00:00Z',
  })
  const impact = service.impact(finance, 'segment', corrected.id)
  // 新版本只落在 2026-12；被更正的旧版本跨到了 2027-01，该月也受影响
  assert.deepEqual(impact.months, ['2026-12', '2027-01'])
  assert.equal(impact.segment.site, 'E')
  assert.equal(impact.segment.supersedes, 1)
})

test('复核的影响月来自被点名流水与补时范围', async () => {
  const { service } = await setup()
  const active = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  const review = service.submitReview(reviewer, {
    rider: 'R1', duty: 'D8', action: 'confirm', segmentIds: active.map(s => s.id),
  })
  const impact = service.impact(finance, 'review', review.id)
  assert.deepEqual(impact.months, ['2027-01'])
})

test('同骑手同月份的两个草稿不能并行，避免双倍预付', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1', months: ['2026-12'] })
  assert.throws(
    () => service.createDraft(cashier, { batchRef: 'P43', rider: 'R1', months: ['2026-12'] }),
    err => err.code === 'month_already_drafted',
  )
  // 不同月份可以各建草稿
  const later = service.createDraft(cashier, { batchRef: 'P44', rider: 'R1', months: ['2027-01'] })
  assert.deepEqual(later.months, ['2027-01'])
})

test('未发送批次不能查询回执，错编号的回执不会被误落', async () => {
  const { service } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await assert.rejects(
    () => service.syncReceipts(finance, 'P42'),
    err => err.code === 'batch_not_sent',
  )
})

test('发送后重送同一编号是幂等，不再发起新提交', async () => {
  const { service, partner } = await setup()
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  const count = partner.requests.filter(item => item.method === 'POST').length
  const again = await service.sendBatch(cashier, 'P42')
  assert.equal(again.idempotent, true)
  assert.equal(partner.requests.filter(item => item.method === 'POST').length, count)
})

test('发给财务之前收到更正：发送时按当期待发金额发出，不留过期值', async () => {
  const { service, partner } = await setup()
  const draft = service.createDraft(cashier, { batchRef: 'P42', rider: 'R1', months: ['2027-01'] })
  assert.equal(draft.lines[0].fen, 903)
  // 草稿创建后、发送前，收到一笔新的平台配送补助（可抵扣）
  service.addVoucher({ role: 'platform', id: 'SYS' }, {
    ref: 'ES1', job: 'J31', rider: 'R1', month: '2027-01', kind: 'subsidy', fen: 100,
  })
  const sent = await service.sendBatch(cashier, 'P42')
  assert.equal(sent.batch.lines[0].fen, 803)
  assert.equal(partner.requests.at(-1).body.lines[0].fen, 803)
  // 依据快照也反映了发送时的金额
  const basis = service.batchBasis(cashier, 'P42')
  assert.equal(basis.basis.months.find(m => m.month === '2027-01').payableFen, 803)
})

test('发放后再来更正不改变已发送的行与依据', async () => {
  const { service } = await setup(allPaidContract())
  service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch(cashier, 'P42')
  service.addVoucher({ role: 'platform', id: 'SYS' }, {
    ref: 'ET1', job: 'J31', rider: 'R1', month: '2026-12', kind: 'delivery', fen: 300,
  })
  const basis = service.batchBasis(cashier, 'P42')
  assert.equal(basis.lines.find(line => line.month === '2026-12').fen, 1391)
  assert.equal(basis.basis.months.find(m => m.month === '2026-12').payableFen, 1391)
})

test('先发无争议部分：待核补时不进首批，复核确认后再补差净额', async () => {
  const { service } = await setup()
  service.settlement.partner = echoPartner()
  // 现有事实里 2027-01 有 11 分钟等待处于待核
  const draft = service.createDraft(cashier, { batchRef: 'P42', rider: 'R1' })
  const janLine = draft.lines.find(line => line.month === '2027-01')
  assert.equal(janLine.fen, 903)
  assert.equal(draft.basis.months.find(m => m.month === '2027-01').pendingMinutes, 11)
  await service.sendBatch(cashier, 'P42')
  await service.syncReceipts(finance, 'P42')
  // 复核确认等待后，差额以净差补发，不动已发送的行
  const active = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  service.submitReview(reviewer, {
    rider: 'R1', duty: 'D8', action: 'confirm', segmentIds: active.map(s => s.id),
  })
  const after = service.settlement.monthPosition('R1', '2027-01')
  assert.ok(after.payableFen > 903)
  const topUp = service.createDraft(cashier, { batchRef: 'P43', rider: 'R1' })
  const line = topUp.lines.find(item => item.month === '2027-01')
  assert.equal(line.fen, after.payableFen - 903)
  assert.equal(topUp.lines.some(item => item.month === '2026-12'), false)
})
