// 财务对接适配器：把本地结算批次映射到 fixtures/partner-http.json 描述的两个接口。
//
// 约定：
// - batchRef 由调用方生成，财务以它定位原批；重送必须复用原编号。
// - lineRef 标记逐笔资金，重送不得改变行编号。
// - 202 只表示收件；真正的逐行结果要通过查询获得，且可能先只有部分结果、
//   顺序也不固定，因此查询结果必须按 lineRef 归位。

export function createHttpPartner({ baseUrl, fetchImpl = fetch, timeoutMs = 5000 }) {
  if (!baseUrl) throw new TypeError('baseUrl 不能为空');
  const submit = async payload => {
    const response = await fetchImpl(new URL('/cashier/batches', baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await readBody(response) };
  };
  const query = async batchRef => {
    const response = await fetchImpl(new URL(`/cashier/batches/${encodeURIComponent(batchRef)}`, baseUrl), {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, body: await readBody(response) };
  };
  return { submit, query };
}

async function readBody(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * 进程内财务：直接读取同一份 contract 的样例响应，供测试和离线演示使用。
 * 与 HTTP 版语义一致：按路径顺序返回，最后一条保留。
 */
export function createScriptedPartner(contract) {
  const offsets = new Map();
  const requests = [];
  function take(key) {
    const route = contract.routes.find(item => item.method + ' ' + item.path === key);
    if (!route) return { status: 404, body: { error: '未知的联调接口' } };
    const index = offsets.get(key) ?? 0;
    const [status, body] = route.responses[Math.min(index, route.responses.length - 1)];
    offsets.set(key, index + 1);
    return { status, body: structuredClone(body) };
  }
  return {
    requests,
    reset() {
      offsets.clear();
      requests.length = 0;
    },
    async submit(payload) {
      requests.push({ method: 'POST', path: '/cashier/batches', body: structuredClone(payload) });
      return take('POST /cashier/batches');
    },
    async query(batchRef) {
      requests.push({ method: 'GET', path: `/cashier/batches/${batchRef}`, body: null });
      return take(`GET /cashier/batches/${batchRef}`);
    },
  };
}
