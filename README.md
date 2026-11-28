# 配送保障月结中的跨站工时与补差

本地资料使用合成业务编号和样例值。对接方服务以 HTTP 重放收件、查询和回执，可用于离线联调。

## 本地运行

使用 Node.js 22.23.4，依赖均为标准库。`npm test` 运行对接方的协议测试。`npm start` 启动对接方，默认地址是 `http://127.0.0.1:4100`，可用 `PORT` 更改端口。

`sim/partner.mjs` 读取 `fixtures/partner-http.json`，按各路径记录和顺序返回样例响应。对同一路径重复访问会依次读到下一条，最后一条会保留。请求结构按样例核对，业务标识和结果由样例回报给出。

`GET /health` 查看对接方是否可用。`GET /__simulation/requests` 查看发给对接方的请求。`POST /__simulation/reset` 清空近期请求和重放位置。

## 业务资料

- `fixtures/station_batches.json` 保存站点上传的班段与更正。
- `fixtures/earnings.json` 保存配送报酬凭证。
- `fixtures/terms.json` 保存班段结算口径。

对接路径与回执字段见 `fixtures/partner-http.json`。
