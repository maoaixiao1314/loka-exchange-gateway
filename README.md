# 交易所中转服务

把现金流交易所的交易页接到 `loka-pool-engine`。全部是模拟资金。

```
浏览器（交易页） → 中转服务 :3000 → 交易引擎 :8080 → 数据库
                    登录、分身、下单      每日撮合、记账
```

## 启动

需要 Node 22.13 以上，不需要 Docker 或 PostgreSQL。

```sh
npm run setup   # 第一次运行：下载两个项目的固定版本，给页面副本打补丁
npm start       # 打开 http://localhost:3000/match
npm test
npm run reset   # 先停掉服务，再清空模拟数据重来
```

页面左下角的黑色工具条只在本机出现：切换两个测试账号，手动撮合下一天。

本机还会启动一个“模拟 LokaChat”（<http://localhost:3100>），代替真正的分身聊天。它不保存数据，重启后要重新连接分身。

上线看 [DEPLOY.md](DEPLOY.md)。改完代码后运行 `npm run pack`，更新服务器用的 `server/`。

## 分身怎么下单

1. 用户在交易页点“分身连接”，跳到 LokaChat 授权一次。一个账号只连一个分身。
2. 用户在聊天里让分身买卖，LokaChat 服务器用专用钥匙向中转服务发起请求。
3. 默认等用户在交易页确认，24 小时不确认就过期。请求时的价格保护（最多偏离报价 2%）在确认时不变。
4. 用户可以开自动操作，必须设单笔上限、每天上限、公司、买卖方向和天数（最长 30 天）。超出任何一条就改回等确认。只有登录的用户能改这些设置，分身不能。
5. 委托、成交和撤单会同步给分身，断线会重试，同一条不会重复。

## 目录

| 目录 | 内容 |
| --- | --- |
| `src/` | 中转服务 |
| `simulation/` | 模拟公司数据、买卖方和起始资金，本机和模拟盘用，真实盘不用 |
| `engine-patch/` | 对引擎的小改动：底池开了以后新的做市商也能加入。引擎仓库合入后可以删掉 |
| `product-patch/` | 给产品同事的页面改动和转发文件 |
| `deploy/` | 模拟盘的 Docker 文件、启动和备份脚本 |
| `local/` | 只用于本机：引擎、测试账号、模拟 LokaChat |
| `server/` | 服务器直接运行的完整文件，由 `npm run pack` 生成，不要手改 |
| `vendor/`、`data/`、`.env.local` | 副本、数据和本机钥匙，不提交 |

## 接口

| 接口 | 用途 |
| --- | --- |
| `GET /api/trade/markets` | 引擎报价和底池大小，不用登录 |
| `GET /api/trade/markets/:asset_id` | 最近 60 天每天的价格、成交量和底池净值，不用登录 |
| `GET /api/trade/lp`、`POST /api/trade/lp/redeem` | 做市商看自己的份额和收益，申请退出 |
| `GET /api/trade/portfolio` | 余额、持仓、委托、成交和分身状态 |
| `POST /api/trade/orders`、`/orders/:id/cancel` | 用户自己下单、撤单 |
| `POST /api/trade/twin/connect`、`/disconnect`、`/mode`，`GET /callback` | 连接、断开分身，设置自动操作 |
| `POST /api/trade/proposals/:id/confirm`、`/reject` | 用户确认或拒绝分身的请求 |
| `GET /api/trade/twin/portfolio`、`POST /api/trade/twin/orders` | 只给 LokaChat 服务器：`Authorization: Bearer <TWIN_SERVICE_KEY>`，`X-Loka-Grant: <grant_id>` |
| `/api/trade/companies…` | 只给交易所服务器，见下面“公司数据” |
| `/api/v2/auth/*`、`GET /api/v2/rounds/account` | 只在本机，和线上交易所同名同格式 |

用户身份只从登录里取，请求里写别人的账号没有用。

## 公司数据

交易所服务器直接请求 `https://exchange.loka.global`，带 `Authorization: Bearer <COMPANY_KEY>`。这个钥匙不能放进网页。金额是整数美分，比例 100 = 1%，日期按 UTC。

**1. 公司融资完成**：`POST /api/trade/companies`

```json
{ "asset_id": "acme.dev", "name": "Acme", "share_bps": 1000, "repayment_cap_cents": 24000000,
  "matures_on": "2028-06-01", "reconcile_day": 10,
  "investments": [{ "user_id": "登录后的 user_id", "paid_cents": 15000000 }] }
```

`share_bps` 是每月拿出收入的比例，`repayment_cap_cents` 是总共要还多少，`reconcile_day` 是每月还款日（1–28）。

**2. 每天的收入**：`POST /api/trade/companies/acme.dev/revenue`，在当天 09:00 UTC 撮合之前发

```json
{ "day": "2027-01-05", "source": "stripe", "currency": "USD", "verified": true, "amount_cents": 600000 }
```

开始交易前先补齐过去 30 天。缺的那天不要填 0。

**3. 每月还款**：`POST /api/trade/companies/acme.dev/repayments`

```json
{ "period": "2027-01", "paid": true, "amount_cents": 1800000 }
```

没还就发 `"paid": false`，这家公司会停止全部交易，补还后恢复。

**4. 开底池**：`POST /api/trade/companies/acme.dev/pool`，至少要有 3 个月按时还款

```json
{ "loka": { "user_id": "loka", "amount_cents": 1200000 },
  "contributions": [{ "user_id": "做市商的 user_id", "amount_cents": 4800000 }] }
```

Loka 出的必须正好是 20%，亏损先扣这部分。先收到钱再调用。

**5. 做市商加入或追加**：`POST /api/trade/companies/acme.dev/pool/deposits`

```json
{ "user_id": "做市商的 user_id", "total_cents": 1000000, "deposit_id": "每笔唯一的编号" }
```

`total_cents` 是做市商和 Loka 配套资金的合计。先冻结，再按返回的 `lp_pays_cents` 和 `loka_pays_cents` 分别扣款。

**6. 查询**：`GET /api/trade/companies/acme.dev`，底池用 `/acme.dev/pool`

底池的 `blocked` 不是空的时候不能加入或退出：`awaiting_reconciliation` 是当月还款还没记录，`awaiting_price` 是还没有新价格，`risk` 是风险停盘。

做市商退出由本人在交易页申请（`POST /api/trade/lp/redeem`，`{ "asset_id", "units", "client_key" }`），在之后的每日撮合时按当天净值付款，底池现金不够就排队。1 份在开池时等于 1 美分。

同样的收入或还款重发不会重复记账；同一天或同一个月数字不同会被拒绝。新公司的状态是 `pending`，开了底池才能交易。`config/markets.json` 里的公司用模拟数据，会拒绝真实数据（`SIMULATED_COMPANY`）。

## 哪些是模拟的

- 每日收入按交易所公开的月收入推算，合约条款、持有人、还款和对手方都是编的，不能当业绩数据。
- 本机的 LokaChat 是模拟的；模拟盘接真正的 LokaChat。
- 每家公司单独有 $50,000 模拟资金，因为引擎按市场分开记账。
- 页面还没接每日行情接口，K 线、盘口、询价流水、资金流和滑点仍是产品页自己生成的演示内容。

## 正式站之前还缺

- 真实的公司数据、合约和持有人（接口已有，要由交易所发过来）。
- 正式的资金进出方案，引擎现在只支持模拟资金。
- 压力测试。中转服务目前按一台服务器一个进程设计。
- 算力债（GPU）不在引擎里，页面上不能下单。
