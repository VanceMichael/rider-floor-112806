import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { createServiceServer } from '../src/http.mjs'
import { RiderFloorService } from '../src/service.mjs'
import { createScriptedPartner } from '../src/partner-client.mjs'

const root = new URL('../fixtures/', import.meta.url)
const json = async name => JSON.parse(await readFile(new URL(name, root), 'utf8'))

async function boot() {
  const [terms, batches, vouchers, contract] = await Promise.all([
    json('terms.json'),
    json('station_batches.json'),
    json('earnings.json'),
    json('partner-http.json'),
  ])
  const service = new RiderFloorService({ terms, partner: createScriptedPartner(contract) })
  service.seed({
    batches,
    vouchers: vouchers.map(v => ({ ...v, rider: 'R1' })),
    riderFallback: 'R1',
  })
  const server = createServiceServer(service)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    service,
    server,
    close: () => new Promise(resolve => server.close(resolve)),
    call: async (method, path, { actor, body } = {}) => {
      const headers = {}
      if (actor) {
        headers['x-actor-role'] = actor.role
        headers['x-actor-id'] = actor.id
        if (actor.duties) headers['x-actor-duties'] = actor.duties.join(',')
      }
      if (body !== undefined) headers['content-type'] = 'application/json'
      const response = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : null }
    },
  }
}

const cashier = { role: 'cashier', id: 'C1' }
const finance = { role: 'finance', id: 'F1' }
const rider = { role: 'rider', id: 'R1' }

test('HTTP：骑手可查整月与单班，看到可领与待核的区别', async t => {
  const app = await boot()
  t.after(() => app.close())
  const health = await app.call('GET', '/health')
  assert.equal(health.status, 200)
  const month = await app.call('GET', '/riders/R1/months/2026-12', { actor: rider })
  assert.equal(month.status, 200)
  assert.equal(month.body.payableFen, 1391)
  assert.equal(month.body.claimable, 'claimable')
  const duty = await app.call('GET', '/riders/R1/duties/D8', { actor: rider })
  assert.equal(duty.status, 200)
  assert.equal(duty.body.includedMinutes, 75)
  assert.equal(duty.body.pendingMinutes, 11)
  assert.equal(duty.body.coverage.length, 3)
})

test('HTTP：未带身份的访问被拒绝', async t => {
  const app = await boot()
  t.after(() => app.close())
  const month = await app.call('GET', '/riders/R1/months/2026-12')
  assert.equal(month.status, 401)
})

test('HTTP：骑手不能查看别人', async t => {
  const app = await boot()
  t.after(() => app.close())
  const month = await app.call('GET', '/riders/R2/months/2026-12', { actor: rider })
  assert.equal(month.status, 403)
})

test('HTTP：站点上传与更正自己的连续流水', async t => {
  const app = await boot()
  t.after(() => app.close())
  const uploaded = await app.call('POST', '/stations/E/segments', {
    actor: { role: 'station', id: 'E' },
    body: [{
      seq: 10, rider: 'R1', duty: 'D9', job: 'J40', kind: 'merchant_wait',
      from: '2026-12-02T02:00:00Z', until: '2026-12-02T02:20:00Z',
    }],
  })
  assert.equal(uploaded.status, 201)
  assert.equal(uploaded.body.segments.length, 1)
  const corrected = await app.call('PATCH', '/stations/E/segments/10', {
    actor: { role: 'station', id: 'E' },
    body: { until: '2026-12-02T02:10:00Z' },
  })
  assert.equal(corrected.status, 200)
  assert.equal(corrected.body.supersedes, 10)
  // 对方站点不能更正；冒充对方站点操作同样被拒
  const wrongSite = await app.call('PATCH', '/stations/W/segments/1', {
    actor: { role: 'station', id: 'E' },
    body: { until: '2026-12-31T16:00:00Z' },
  })
  assert.equal(wrongSite.status, 403)
})

test('HTTP：拒绝畸形流水与畸形 JSON', async t => {
  const app = await boot()
  t.after(() => app.close())
  const reversed = await app.call('POST', '/stations/E/segments', {
    actor: { role: 'station', id: 'E' },
    body: [{ seq: 11, rider: 'R1', duty: 'D9', job: 'J40', kind: 'dispatch', from: '2026-12-02T03:00:00Z', until: '2026-12-02T02:00:00Z' }],
  })
  assert.equal(reversed.status, 422)
  assert.equal(reversed.body.error, 'invalid_segment_range')
  const badJson = await fetch(app.server.address() ? `http://127.0.0.1:${app.server.address().port}/stations/E/segments` : '', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-actor-role': 'station', 'x-actor-id': 'E' },
    body: '{not json',
  })
  assert.equal(badJson.status, 400)
})

test('HTTP：申诉按骑手本人提交，待核出现在查询里', async t => {
  const app = await boot()
  t.after(() => app.close())
  const appeal = await app.call('POST', '/appeals', {
    actor: rider,
    body: {
      rider: 'R1', duty: 'D8', job: 'J31', reason: '商家出餐慢', kind: 'claimed_wait',
      from: '2026-12-31T16:45:00Z', until: '2026-12-31T17:05:00Z',
    },
  })
  assert.equal(appeal.status, 201)
  const month = await app.call('GET', '/riders/R1/months/2027-01', { actor: rider })
  assert.ok(month.body.pendingMinutes >= 20)
  const impersonate = await app.call('POST', '/appeals', {
    actor: { role: 'rider', id: 'R2' },
    body: { rider: 'R1', duty: 'D8', reason: 'x', from: '2026-12-31T16:45:00Z', until: '2026-12-31T17:00:00Z' },
  })
  assert.equal(impersonate.status, 403)
})

test('HTTP：复核认定来源后，待核转已纳入', async t => {
  const app = await boot()
  t.after(() => app.close())
  const active = app.service.ledger.segments.filter(s => s.kind === 'claimed_wait' && s.active)
  const review = await app.call('POST', '/reviews', {
    actor: { role: 'reviewer', id: 'V1' },
    body: { rider: 'R1', duty: 'D8', action: 'confirm', segmentIds: active.map(s => s.id) },
  })
  assert.equal(review.status, 201)
  const month = await app.call('GET', '/riders/R1/months/2027-01', { actor: rider })
  assert.equal(month.body.pendingMinutes, 0)
  // 1283 + 11 分钟 × 3300/小时（00:25 后已适用新标准）= 1888
  assert.equal(month.body.guaranteeFen, 1888)
})

test('HTTP：出纳草稿 → 发送 → 财务逐行回执的完整流程', async t => {
  const app = await boot()
  t.after(() => app.close())
  const draft = await app.call('POST', '/batches', {
    actor: cashier,
    body: { batchRef: 'P42', rider: 'R1' },
  })
  assert.equal(draft.status, 201)
  assert.equal(draft.body.state, 'draft')
  const sent = await app.call('POST', '/batches/P42/send', { actor: cashier })
  assert.equal(sent.status, 202)
  assert.equal(sent.body.batch.state, 'sent')
  const riderView = await app.call('GET', '/riders/R1/months/2026-12', { actor: rider })
  assert.equal(riderView.body.claimable, 'submitted_unconfirmed')
  assert.equal(riderView.body.committedFen, 1391)
  const receipts = await app.call('POST', '/batches/P42/receipts', { actor: finance })
  assert.equal(receipts.status, 200)
  assert.deepEqual(receipts.body.awaiting, ['P42-2'])
  const basis = await app.call('GET', '/batches/P42/basis', { actor: cashier })
  assert.equal(basis.status, 200)
  assert.equal(basis.body.lines.find(line => line.month === '2026-12').fen, 1391)
  const financeView = await app.call('GET', '/finance/positions/R1/2026-12', { actor: finance })
  assert.equal(financeView.body.paidFen, 1391)
  assert.equal(financeView.body.payoutState, 'settled')
})

test('HTTP：未发送批次的依据不可查，发送后不可再改金额', async t => {
  const app = await boot()
  t.after(() => app.close())
  await app.call('POST', '/batches', { actor: cashier, body: { batchRef: 'P42', rider: 'R1' } })
  const early = await app.call('GET', '/batches/P42/basis', { actor: cashier })
  assert.equal(early.status, 409)
  await app.call('POST', '/batches/P42/send', { actor: cashier })
  const refresh = await app.call('POST', '/batches/P42/refresh', { actor: cashier })
  assert.equal(refresh.status, 409)
  assert.equal(refresh.body.error, 'batch_frozen')
})

test('HTTP：查不到的路径与未知变更类型返回明确错误', async t => {
  const app = await boot()
  t.after(() => app.close())
  const missing = await app.call('GET', '/nope', { actor: cashier })
  assert.equal(missing.status, 404)
  const impact = await app.call('GET', '/impacts/unknown/1', { actor: finance })
  assert.equal(impact.status, 422)
})
