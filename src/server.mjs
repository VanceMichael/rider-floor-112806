// 启动服务：读取 fixtures，可选择把样例流水导入内存台账后对外提供接口。
//
// 环境变量：
//   PORT              监听端口，默认 4200
//   PARTNER_BASE_URL  财务对接方地址；缺省时使用进程内样例对接
//   SEED              1（默认）表示导入 fixtures 样例

import { readFile } from 'node:fs/promises';
import { createServiceServer } from './http.mjs';
import { createHttpPartner, createScriptedPartner } from './partner-client.mjs';
import { RiderFloorService } from './service.mjs';

async function readJson(path) {
  return JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8'));
}

export async function bootstrap({ partnerBaseUrl, seed = true } = {}) {
  const [terms, batches, vouchers, contract] = await Promise.all([
    readJson('../fixtures/terms.json'),
    readJson('../fixtures/station_batches.json'),
    readJson('../fixtures/earnings.json'),
    readJson('../fixtures/partner-http.json'),
  ]);
  const partner = partnerBaseUrl
    ? createHttpPartner({ baseUrl: partnerBaseUrl })
    : createScriptedPartner(contract);
  const service = new RiderFloorService({ terms, partner });
  if (seed) {
    const rider = batches[0]?.rider;
    service.seed({
      batches,
      vouchers: vouchers.map(voucher => ({ ...voucher, rider })),
      riderFallback: rider,
    });
  }
  return { service, partner };
}

if (process.argv[1] && process.argv[1].endsWith('server.mjs')) {
  const { service } = await bootstrap({
    partnerBaseUrl: process.env.PARTNER_BASE_URL,
    seed: process.env.SEED !== '0',
  });
  const port = Number(process.env.PORT ?? 4200);
  const server = createServiceServer(service);
  server.listen(port, '127.0.0.1', () => {
    console.log('保障月结服务监听 http://127.0.0.1:' + server.address().port);
  });
}
