# 配送保障月结中的跨站工时与补差

骑手可能在午峰先替东站送两单，再替西站接一单。两站各记一段在线时间，还可能为同一次
到店等待各发一次补时。本服务把这些事实归并成一份可复核、可发放、可回查的业务记录。

- 骑手：按班查看保障工时、符合抵扣口径的实发报酬、待处理的差额。
- 站点：上传并更正自己的流水，不能改写对方上传的事实。
- 复核：认定有争议的来源与补时范围。
- 出纳：把无争议部分先发财务；更正到达时改当期待发金额。
- 财务：逐行确认到账，缺行只表示结果待查。

## 本地运行

```bash
npm start        # 保障月结服务，默认 http://127.0.0.1:4200
npm test         # 全部测试
```

对接方联调服务（样例响应重放）单独启动：

```bash
npm run partner  # 由 sim/partner.mjs 提供，默认 http://127.0.0.1:4100
```

环境变量：

| 变量 | 说明 |
| --- | --- |
| `PORT` | 保障服务端口，默认 4200 |
| `PARTNER_BASE_URL` | 指向真实/联调财务服务；不设时使用进程内样例对接 |
| `SEED` | `0` 表示不导入 `fixtures` 样例，默认导入 |

## 计算口径

- **一个班**：相同 `rider` + `duty`。站点序号只在本站唯一，不能跨站比较。
- **同一趟**：用配送委托号 `job` 判断。东站和西站申报同一趟时，重叠时段只算一次；
  查询会给出 `duplicate_trip` 提示，但不会把重复申报当成第二份工时。
- **受保障区间**：`dispatch` 与站点确认的 `merchant_wait` 默认纳入；`claimed_wait`
  （仅骑手提出、站点或复核尚未确认）单独列为待核，既不计入保障，也不进入可领金额。
- **复核**：可 `confirm` / `adjust`（补时范围）/ `decline` / `dispute`，按流水 ID、
  申诉 ID 或「站点 + 类型」圈定范围。
- **标准与归属月**：区间在标准切换时刻、自然月月初处切开，每一片用**当时生效**的
  标准（`terms.rates`）和**实际所在**的结算月。所有区间左闭右开，时区为
  Asia/Shanghai。
- **取整**：保障金额按「骑手 + 自然月」汇总后向下取整到分，**不按站点分别取整**。
- **抵扣**：只有 `delivery`（订单基本报酬）与 `subsidy`（平台配送补助）可抵扣。
  `tip`、`reimbursement` 只在明细里列出。保障补差本身是保障债务的已付金额，
  不能登记成新的订单报酬（会以 `guarantee_is_not_earning` 拒绝）。
- **发放**：`paid` 累计为已付；`submitted` / `unconfirmed` 是已提交未确认，计入
  待发占用但不计已付。复核减少应付时保留「复核后应付」与「已付」的区别，超出部分
  标 `overpaid_manual` 交人工核对，绝不从骑手后续班次扣款。

## 身份

内网服务，鉴权由网关完成；各接口通过请求头表达操作人：

```
x-actor-role: station | rider | reviewer | cashier | finance | platform
x-actor-id:   E / W / R1 / ...
x-actor-duties: D8,D9        # 复核员可处理的班次（可选）
```

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/riders/:rider/months/:month` | 单月保障、抵扣、可领/已提交/人工核对 |
| GET | `/riders/:rider/duties/:duty` | 单班合并后的覆盖、来源与重复申报 |
| GET | `/riders/:rider/statement` | 该骑手全部月份 |
| POST | `/stations/:site/segments` | 站点上传流水（数组） |
| PATCH | `/stations/:site/segments/:seq` | 站点更正自己的流水，生成新序号并保留旧版本 |
| POST | `/appeals` | 骑手本人申诉（待核） |
| POST | `/reviews` | 复核认定来源/补时范围 |
| GET | `/impacts/:kind/:id` | 某次更正或复核影响哪个结算月 |
| POST | `/batches` | 出纳创建草稿（可指定 `months`） |
| POST | `/batches/:ref/refresh` | 发送前按最新事实重建待发金额 |
| POST | `/batches/:ref/send` | 发送到财务（202 收件；同编号幂等） |
| POST | `/batches/:ref/receipts` | 拉取并逐行落地回执 |
| GET | `/batches/:ref` / `/batches/:ref/basis` | 批次状态 / 发送时冻结的依据 |
| GET | `/finance/positions/:rider/:month` | 财务对同一班的应付与已付 |
| POST | `/vouchers` | 登记报酬凭证 |

## 代码结构

```
src/time.mjs          时区、自然月、区间运算
src/terms.mjs         标准生效与切片
src/money.mjs         精确金额与向下取整
src/guarantee.mjs     流水/申诉/复核 → 已纳入、待核、已排除
src/statement.mjs     单月与单班视图、凭证口径
src/ledger.mjs        追加式事实台账与权限
src/settlement.mjs    草稿、发送、回执、净差、人工核对
src/partner-client.mjs 财务对接适配（HTTP / 进程内样例）
src/http.mjs          JSON 接口
src/server.mjs        启动入口
```
