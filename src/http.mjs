// HTTP 层：把服务对象暴露为 JSON 接口。
//
// 身份通过请求头传递（本服务是内网业务服务，鉴权由网关完成）：
//   x-actor-role: station | rider | reviewer | cashier | finance | platform
//   x-actor-id:   站点编号或骑手编号
//   x-actor-duties: 复核员可复核的班次，逗号分隔（可选）

import { createServer } from 'node:http';
import { DomainError } from './errors.mjs';

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) return { tooLarge: true };
    chunks.push(chunk);
  }
  if (size === 0) return { value: null };
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { invalid: true };
  }
}

function actorFrom(req) {
  const role = req.headers['x-actor-role'];
  const id = req.headers['x-actor-id'];
  if (!role || !id) return null;
  const duties = req.headers['x-actor-duties'];
  return {
    role: String(role),
    id: String(id),
    duties: duties ? String(duties).split(',').map(item => item.trim()).filter(Boolean) : undefined,
  };
}

const ROUTES = [];
function route(method, pattern, handler) {
  ROUTES.push({ method, pattern, handler });
}

route('GET', /^\/health$/, async () => ({ status: 200, body: { ok: true } }));

// 站点上传 / 更正自己的流水
route('POST', /^\/stations\/([^/]+)\/segments$/, async (ctx, site) => {
  const items = Array.isArray(ctx.body) ? ctx.body : ctx.body?.segments;
  return { status: 201, body: { segments: ctx.service.uploadSegments(ctx.actor, site, items) } };
});
route('PATCH', /^\/stations\/([^/]+)\/segments\/(\d+)$/, async (ctx, site, seq) => {
  return { status: 200, body: ctx.service.correctSegment(ctx.actor, site, Number(seq), ctx.body ?? {}) };
});

// 骑手申诉与查询
route('POST', /^\/appeals$/, async ctx => ({
  status: 201,
  body: ctx.service.submitAppeal(ctx.actor, ctx.body),
}));
route('GET', /^\/riders\/([^/]+)\/months\/(\d{4}-\d{2})$/, async (ctx, rider, month) => ({
  status: 200,
  body: ctx.service.riderMonth(ctx.actor, rider, month),
}));
route('GET', /^\/riders\/([^/]+)\/duties\/([^/]+)$/, async (ctx, rider, duty) => ({
  status: 200,
  body: ctx.service.riderDuty(ctx.actor, rider, duty),
}));
route('GET', /^\/riders\/([^/]+)\/statement$/, async (ctx, rider) => ({
  status: 200,
  body: ctx.service.riderStatement(ctx.actor, rider),
}));

// 复核
route('POST', /^\/reviews$/, async ctx => ({
  status: 201,
  body: ctx.service.submitReview(ctx.actor, ctx.body),
}));

// 变更影响：某次更正/复核对哪个结算月生效
route('GET', /^\/impacts\/([^/]+)\/([^/]+)$/, async (ctx, kind, id) => ({
  status: 200,
  body: ctx.service.impact(ctx.actor, kind, id),
}));

// 出纳
route('POST', /^\/batches$/, async ctx => ({
  status: 201,
  body: ctx.service.createDraft(ctx.actor, ctx.body),
}));
route('POST', /^\/batches\/([^/]+)\/refresh$/, async (ctx, batchRef) => ({
  status: 200,
  body: ctx.service.refreshDraft(ctx.actor, batchRef),
}));
route('POST', /^\/batches\/([^/]+)\/send$/, async (ctx, batchRef) => ({
  status: 202,
  body: await ctx.service.sendBatch(ctx.actor, batchRef),
}));
route('GET', /^\/batches\/([^/]+)$/, async (ctx, batchRef) => ({
  status: 200,
  body: ctx.service.batchView(ctx.actor, batchRef),
}));
route('GET', /^\/batches\/([^/]+)\/basis$/, async (ctx, batchRef) => ({
  status: 200,
  body: ctx.service.batchBasis(ctx.actor, batchRef),
}));
route('POST', /^\/batches\/([^/]+)\/receipts$/, async (ctx, batchRef) => ({
  status: 200,
  body: await ctx.service.syncReceipts(ctx.actor, batchRef),
}));

// 财务
route('GET', /^\/finance\/positions\/([^/]+)\/(\d{4}-\d{2})$/, async (ctx, rider, month) => {
  const actor = ctx.actor;
  if (!actor || !['finance', 'cashier', 'platform'].includes(actor.role)) {
    const error = new DomainError('forbidden', '仅财务或出纳可查询结算位置', 403);
    throw error;
  }
  const statement = ctx.service.riderMonth(actor, rider, month);
  return { status: 200, body: statement };
});
route('POST', /^\/vouchers$/, async ctx => ({
  status: 201,
  body: ctx.service.addVoucher(ctx.actor, ctx.body),
}));

export function createServiceServer(service) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname.replace(/\/+$/, '')) || '/';
    } catch {
      return json(res, 400, { error: 'invalid_path' });
    }
    let matched = null;
    for (const candidate of ROUTES) {
      if (candidate.method !== req.method) continue;
      const match = candidate.pattern.exec(pathname);
      if (match) {
        matched = { candidate, params: match.slice(1) };
        break;
      }
    }
    if (!matched) return json(res, 404, { error: 'not_found', path: pathname });
    let body;
    if (req.method !== 'GET' && req.method !== 'DELETE') {
      const parsed = await readJson(req);
      if (parsed.tooLarge) return json(res, 413, { error: 'payload_too_large' });
      if (parsed.invalid) return json(res, 400, { error: 'invalid_json' });
      body = parsed.value;
    }
    const ctx = { service, actor: actorFrom(req), body, query: url.searchParams };
    try {
      const result = await matched.candidate.handler(ctx, ...matched.params);
      return json(res, result.status, result.body);
    } catch (error) {
      if (error instanceof DomainError) {
        return json(res, error.status, {
          error: error.code,
          message: error.message,
          ...(error.details === undefined ? {} : { details: error.details }),
        });
      }
      if (error instanceof TypeError) {
        return json(res, 422, { error: 'invalid_input', message: error.message });
      }
      console.error(error);
      return json(res, 500, { error: 'internal_error' });
    }
  });
}

export { actorFrom };
