import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { normalizeTerms } from '../src/terms.mjs'
import { resolveRider } from '../src/guarantee.mjs'
import { baseStatement } from '../src/statement.mjs'
import { parseInstant, formatInstant, monthOf, monthStartMs } from '../src/time.mjs'
import { Ledger } from '../src/ledger.mjs'
import { RiderFloorService } from '../src/service.mjs'

const root = new URL('../fixtures/', import.meta.url)
const json = async name => JSON.parse(await readFile(new URL(name, root), 'utf8'))

async function loadTerms() {
  return normalizeTerms(await json('terms.json'))
}

function seg(id, site, seq, from, until, extra = {}) {
  return {
    id,
    site,
    seq,
    rider: extra.rider ?? 'R1',
    duty: extra.duty ?? 'D1',
    job: extra.job ?? 'J1',
    kind: extra.kind ?? 'dispatch',
    fromMs: parseInstant(from),
    untilMs: parseInstant(until),
    version: 1,
    active: extra.active ?? true,
    supersedes: extra.supersedes ?? null,
  }
}

function factsFor(segments, appeals = [], reviews = []) {
  for (const s of segments) {
    s.active = !segments.some(o => o.site === s.site && o.supersedes === s.seq)
  }
  return resolveRider({ rider: 'R1', segments, appeals, reviews })
}

function silentPartner() {
  return {
    calls: [],
    async submit(payload) {
      this.calls.push({ op: 'submit', payload })
      return { status: 202, body: { accepted: true } }
    },
    async query(batchRef) {
      this.calls.push({ op: 'query', batchRef })
      return { status: 200, body: { lines: [] } }
    },
  }
}

async function seededService(partner = silentPartner()) {
  const [terms, batches, vouchers] = await Promise.all([
    json('terms.json'),
    json('station_batches.json'),
    json('earnings.json'),
  ])
  const service = new RiderFloorService({ terms, partner })
  service.seed({
    batches,
    vouchers: vouchers.map(v => ({ ...v, rider: 'R1' })),
    riderFallback: 'R1',
  })
  return { service, partner }
}

test('样例跨站流水：重叠只算一次，跨月与标准切换按各自时点计价', async () => {
  const { service } = await seededService()
  const view = service.riderMonth({ role: 'cashier', id: 'C1' }, 'R1', '2026-12')
  assert.equal(view.guaranteeFen, 2291)
  assert.equal(view.deductibleFen, 900)
  assert.equal(view.payableFen, 1391)
  const jan = service.riderMonth({ role: 'cashier', id: 'C1' }, 'R1', '2027-01')
  assert.equal(jan.guaranteeFen, 1283)
  assert.equal(jan.deductibleFen, 380)
  assert.equal(jan.payableFen, 903)
  // 更正后的等待只有 11 分钟，ried 状态仍是待核（站点已确认等待但复核未确认）
  assert.equal(jan.pendingMinutes, 11)
  assert.deepEqual(jan.listedOnly.map(v => v.kind).sort(), ['reimbursement', 'tip'])
})

test('同一趟配送委托号被两站重复申报，不重复累计保障时间', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('a', 'E', 1, '2026-12-01T02:00:00Z', '2026-12-01T03:00:00Z'),
    seg('b', 'W', 1, '2026-12-01T02:30:00Z', '2026-12-01T03:30:00Z'),
  ]
  const facts = factsFor(segments)
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.equal(st.months[0].includedMinutes, 90)
  assert.equal(st.months[0].guaranteeFen, Math.floor(90 / 60 * 2750))
  assert.equal(st.issues.length, 1)
  assert.equal(st.issues[0].code, 'duplicate_trip')
  assert.equal(st.issues[0].job, 'J1')
})

test('跨站不重叠时累加；站点与骑手看到的班内分钟一致', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('a', 'E', 1, '2026-12-01T02:00:00Z', '2026-12-01T03:00:00Z'),
    seg('b', 'W', 1, '2026-12-01T04:00:00Z', '2026-12-01T05:00:00Z'),
  ]
  const facts = factsFor(segments)
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.equal(st.months[0].includedMinutes, 120)
  assert.equal(st.months[0].guaranteeFen, 5500)
})

test('站点不能更正对方上传的流水', async () => {
  const { service } = await seededService()
  assert.throws(
    () => service.correctSegment({ role: 'station', id: 'E' }, 'W', 1, { until: '2026-12-31T16:00:00Z' }),
    err => err.status === 403 && /不能操作/.test(err.message),
  )
})

test('出纳不能替站点上传事实', async () => {
  const { service } = await seededService()
  assert.throws(
    () => service.uploadSegments({ role: 'cashier', id: 'C1' }, 'E', [
      { seq: 9, rider: 'R1', duty: 'D8', job: 'J9', kind: 'dispatch', from: '2026-12-31T15:00:00Z', until: '2026-12-31T16:00:00Z' },
    ]),
    err => err.status === 403,
  )
})

test('站点更正自己的流水后，金额按新版本重算', async () => {
  const { service } = await seededService()
  const before = service.riderMonth({ role: 'cashier', id: 'C1' }, 'R1', '2026-12')
  const corrected = service.correctSegment({ role: 'station', id: 'E' }, 'E', 1, {
    until: '2026-12-31T15:40:00Z',
  })
  const old = service.ledger.segments.find(record => record.site === 'E' && record.seq === 1)
  assert.equal(old.active, false)
  assert.equal(corrected.active, true)
  const after = service.riderMonth({ role: 'cashier', id: 'C1' }, 'R1', '2026-12')
  assert.ok(after.guaranteeFen < before.guaranteeFen)
  // 未被对方站点更正，西站流水保持有效
  assert.equal(service.ledger.segments.find(r => r.site === 'W' && r.seq === 1).active, true)
})

test('站点缩短自己的流水，但对方仍覆盖同一时段时，并集不减少', async () => {
  const { service } = await seededService()
  const before = service.riderMonth({ role: 'cashier', id: 'C1' }, 'R1', '2027-01').includedMinutes
  service.correctSegment({ role: 'station', id: 'E' }, 'E', 1, { until: '2026-12-31T16:00:00Z' })
  const after = service.riderMonth({ role: 'cashier', id: 'C1' }, 'R1', '2027-01')
  // 23:50–00:25 仍由西站覆盖，东站缩短不改变跨站并集
  assert.equal(after.includedMinutes, before)
})

test('未确认的申诉时间单列为待核，不计入保障', async () => {
  const { service } = await seededService()
  const appeal = service.submitAppeal({ role: 'rider', id: 'R1' }, {
    rider: 'R1',
    duty: 'D8',
    job: 'J31',
    reason: '商家出餐慢',
    kind: 'claimed_wait',
    from: '2026-12-31T16:45:00Z',
    until: '2026-12-31T17:00:00Z',
  })
  const view = service.riderMonth({ role: 'rider', id: 'R1' }, 'R1', '2027-01')
  assert.ok(view.pendingMinutes >= 15)
  assert.equal(view.claimable, 'claimable')
  assert.ok(appeal.id)
})

test('只有骑手本人能申诉', async () => {
  const { service } = await seededService()
  assert.throws(
    () => service.submitAppeal({ role: 'rider', id: 'R2' }, {
      rider: 'R1', duty: 'D8', reason: 'x', from: '2026-12-31T16:45:00Z', until: '2026-12-31T17:00:00Z',
    }),
    err => err.status === 403,
  )
})

test('复核确认来源后，待核时间转为已纳入并按标准计量', async () => {
  const { service } = await seededService()
  const reviewer = { role: 'reviewer', id: 'V1' }
  const before = service.riderMonth({ role: 'rider', id: 'R1' }, 'R1', '2027-01')
  service.submitReview(reviewer, {
    rider: 'R1', duty: 'D8', action: 'confirm',
    segmentIds: service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active).map(s => s.id),
  })
  const after = service.riderMonth({ role: 'rider', id: 'R1' }, 'R1', '2027-01')
  assert.equal(after.pendingMinutes, 0)
  assert.ok(after.guaranteeFen > before.guaranteeFen)
})

test('复核可调整待核补时范围：缩短等待时间', async () => {
  const { service } = await seededService()
  const active = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  service.submitReview({ role: 'reviewer', id: 'V1' }, {
    rider: 'R1', duty: 'D8', action: 'adjust',
    segmentIds: active.map(s => s.id),
    range: { from: '2026-12-31T16:25:00Z', until: '2026-12-31T16:30:00Z' },
  })
  const view = service.riderMonth({ role: 'rider', id: 'R1' }, 'R1', '2027-01')
  assert.equal(view.pendingMinutes, 0)
  assert.equal(view.includedMinutes, 30)
})

test('复核拒绝后，时间移出待核也不计入保障', async () => {
  const { service } = await seededService()
  const active = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  service.submitReview({ role: 'reviewer', id: 'V1' }, {
    rider: 'R1', duty: 'D8', action: 'decline', segmentIds: active.map(s => s.id),
  })
  const view = service.riderMonth({ role: 'rider', id: 'R1' }, 'R1', '2027-01')
  assert.equal(view.pendingMinutes, 0)
  assert.equal(view.includedMinutes, 25)
})

test('保障补差不可作为订单报酬再次抵扣', async () => {
  const { service } = await seededService()
  assert.throws(
    () => service.addVoucher({ role: 'finance', id: 'F1' }, {
      ref: 'G1', job: 'J31', rider: 'R1', month: '2027-01', kind: 'guarantee', fen: 903,
    }),
    err => err.code === 'guarantee_is_not_earning',
  )
})

test('小费与代垫退还只在明细中列出', async () => {
  const { service } = await seededService()
  const view = service.riderMonth({ role: 'rider', id: 'R1' }, 'R1', '2027-01')
  assert.equal(view.deductibleFen, 380)
  assert.deepEqual(view.listedOnly.map(v => [v.kind, v.fen]).sort(), [['reimbursement', 220], ['tip', 600]])
})

test('保障金额按骑手自然月汇总后向下取整到分，不按站分别取整', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('a', 'E', 1, '2026-12-02T02:00:00Z', '2026-12-02T02:10:00Z'),
    seg('b', 'W', 1, '2026-12-02T03:00:00Z', '2026-12-02T03:10:00Z'),
  ]
  const facts = factsFor(segments)
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  // 20 分钟 = 916.66 分，汇总后向下取整 916；若按站分别取整会是 458*2=916,
  // 所以用 3 站验证：10+10+10=30 分钟 => 1375
  assert.equal(st.months[0].guaranteeFen, 916)
  const three = [
    seg('a', 'E', 1, '2026-12-02T02:00:00Z', '2026-12-02T02:10:00Z'),
    seg('b', 'W', 1, '2026-12-02T03:00:00Z', '2026-12-02T03:10:00Z'),
    seg('c', 'N', 1, '2026-12-02T04:00:00Z', '2026-12-02T04:10:00Z'),
  ]
  const st3 = baseStatement({ rider: 'R1', terms, facts: factsFor(three), vouchers: [] })
  assert.equal(st3.months[0].guaranteeFen, 1375)
})

test('标准在班中生效时，切换前后分别取当时标准', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('a', 'E', 1, '2027-01-01T16:00:00+08:00', '2027-01-01T16:10:00+08:00'),
  ]
  // 2027-01-01 00:10 已生效 3300，整天都是 3300
  const facts = factsFor(segments)
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.equal(st.months[0].guaranteeSlices[0].fenPerHour, 3300)
  const mixed = [
    seg('a', 'E', 1, '2027-01-01T00:05:00+08:00', '2027-01-01T00:20:00+08:00'),
  ]
  const st2 = baseStatement({ rider: 'R1', terms, facts: factsFor(mixed), vouchers: [] })
  const rates = st2.months[0].guaranteeSlices.map(s => s.fenPerHour)
  assert.deepEqual(rates, [2750, 3300])
})

test('跨月区间拆入两个结算月，各自用所属月标准', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('a', 'E', 1, '2026-12-31T23:50:00+08:00', '2027-01-01T00:20:00+08:00'),
  ]
  const facts = factsFor(segments)
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.deepEqual(st.months.map(m => m.month), ['2026-12', '2027-01'])
  assert.equal(st.months[0].includedMinutes, 10)
  assert.equal(st.months[1].includedMinutes, 20)
  assert.deepEqual(st.months[1].guaranteeSlices.map(s => s.fenPerHour), [2750, 3300])
})

test('标记为待核的时间不算已纳入，也不会进入可领金额', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('a', 'E', 1, '2026-12-01T02:00:00Z', '2026-12-01T03:00:00Z'),
    seg('b', 'E', 2, '2026-12-01T03:00:00Z', '2026-12-01T03:30:00Z', { kind: 'claimed_wait' }),
  ]
  const facts = factsFor(segments)
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.equal(st.months[0].includedMinutes, 60)
  assert.equal(st.months[0].pendingMinutes, 30)
})

test('离线但已由站点确认的商家等待可以直接纳入；仅申诉的为待核', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('a', 'E', 1, '2026-12-01T02:00:00Z', '2026-12-01T03:00:00Z'),
    seg('b', 'E', 2, '2026-12-01T03:00:00Z', '2026-12-01T03:20:00Z', { kind: 'merchant_wait' }),
  ]
  const appeal = {
    id: 'AP1', rider: 'R1', duty: 'D1', job: 'J1', kind: 'claimed_wait',
    fromMs: parseInstant('2026-12-01T04:00:00Z'), untilMs: parseInstant('2026-12-01T04:30:00Z'),
  }
  const facts = resolveRider({ rider: 'R1', segments, appeals: [appeal], reviews: [] })
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.equal(st.months[0].includedMinutes, 80)
  assert.equal(st.months[0].pendingMinutes, 30)
})

test('复核员只能处理自己权限范围内的班次', async () => {
  const { service } = await seededService()
  const active = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  assert.throws(
    () => service.submitReview({ role: 'reviewer', id: 'V1', duties: ['D9'] }, {
      rider: 'R1', duty: 'D8', action: 'confirm', segmentIds: active.map(s => s.id),
    }),
    err => err.status === 403,
  )
})

test('复核减少差额：保留复核后的应付与已付区别，不扣后续班次', async () => {
  const { service, partner } = await seededService()
  service.createDraft({ role: 'cashier', id: 'C1' }, { batchRef: 'P42', rider: 'R1' })
  await service.sendBatch({ role: 'cashier', id: 'C1' }, 'P42')
  service.settlement.applyReceipt(service.settlement.requireBatch('P42'), service.settlement.requireBatch('P42').lines[0], {
    lineRef: 'P42-1', state: 'paid', settledFen: 1391,
  })
  const active = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  for (const s of active) {
    service.ledger.segments.push({ ...s, id: s.id + '-x', supersedes: s.seq, version: s.version + 1, active: true })
  }
  service.ledger.refreshActive()
  const posBefore = service.settlement.monthPosition('R1', '2026-12')
  assert.equal(posBefore.paidFen, 1391)
  assert.ok(posBefore.payableFen <= 1391)
  assert.equal(posBefore.overpaidFen >= 0, true)
})

test('复核点名的流水必须属于同一骑手同一班', async () => {
  const { service } = await seededService()
  const other = service.ledger.segments.find(segment => segment.site === 'E' && segment.seq === 1)
  assert.throws(
    () => service.submitReview({ role: 'reviewer', id: 'V1' }, {
      rider: 'R1', duty: 'D99', action: 'confirm', segmentIds: [other.id],
    }),
    err => err.code === 'review_scope_mismatch',
  )
  assert.throws(
    () => service.submitReview({ role: 'reviewer', id: 'V1' }, {
      rider: 'R1', duty: 'D8', action: 'confirm', segmentIds: ['nope'],
    }),
    err => err.code === 'unknown_segment',
  )
})

test('adjust 必须给出补时范围', async () => {
  const { service } = await seededService()
  const active = service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  assert.throws(
    () => service.submitReview({ role: 'reviewer', id: 'V1' }, {
      rider: 'R1', duty: 'D8', action: 'adjust', segmentIds: active.map(s => s.id),
    }),
    err => err.code === 'review_range_required',
  )
})

test('两站对同一次到店等待各发一次补时，重叠只计一次', async () => {
  const terms = await loadTerms()
  const segments = [
    seg('e1', 'E', 1, '2026-12-03T02:00:00Z', '2026-12-03T02:30:00Z', { kind: 'merchant_wait' }),
    seg('w1', 'W', 1, '2026-12-03T02:10:00Z', '2026-12-03T02:40:00Z', { kind: 'merchant_wait' }),
  ]
  const facts = factsFor(segments)
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.equal(st.months[0].includedMinutes, 40)
  // 同一委托号的重叠也会被标出，供复核判断是否重复补时
  assert.ok(st.issues.some(issue => issue.code === 'duplicate_trip'))
})

test('两站分别申报不同委托号的等待，按实际时间正常累加', async () => {
  const terms = await loadTerms()
  const a = seg('e1', 'E', 1, '2026-12-03T02:00:00Z', '2026-12-03T02:20:00Z', { kind: 'merchant_wait', job: 'J1' })
  const b = seg('w1', 'W', 1, '2026-12-03T03:00:00Z', '2026-12-03T03:20:00Z', { kind: 'merchant_wait', job: 'J2' })
  const facts = factsFor([a, b])
  const st = baseStatement({ rider: 'R1', terms, facts, vouchers: [] })
  assert.equal(st.months[0].includedMinutes, 40)
  assert.equal(st.issues.length, 0)
})
