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
| `simulation/` | 模拟公司数据、买卖方和起始资金，本机和测试站用，正式站不用 |
| `product-patch/` | 给产品同事的页面改动和转发文件 |
| `deploy/` | 测试站的 Docker 文件、启动和备份脚本 |
| `local/` | 只用于本机：引擎、测试账号、模拟 LokaChat |
| `server/` | 服务器直接运行的完整文件，由 `npm run pack` 生成，不要手改 |
| `vendor/`、`data/`、`.env.local` | 副本、数据和本机钥匙，不提交 |

## 接口

| 接口 | 用途 |
| --- | --- |
| `GET /api/trade/markets` | 引擎报价，不用登录 |
| `GET /api/trade/portfolio` | 余额、持仓、委托、成交和分身状态 |
| `POST /api/trade/orders`、`/orders/:id/cancel` | 用户自己下单、撤单 |
| `POST /api/trade/twin/connect`、`/disconnect`、`/mode`，`GET /callback` | 连接、断开分身，设置自动操作 |
| `POST /api/trade/proposals/:id/confirm`、`/reject` | 用户确认或拒绝分身的请求 |
| `GET /api/trade/twin/portfolio`、`POST /api/trade/twin/orders` | 只给 LokaChat 服务器：`Authorization: Bearer <TWIN_SERVICE_KEY>`，`X-Loka-Grant: <grant_id>` |
| `/api/v2/auth/*`、`GET /api/v2/rounds/account` | 只在本机和测试站，和线上交易所同名同格式 |

用户身份只从登录里取，请求里写别人的账号没有用。

## 哪些是模拟的

- 每日收入按交易所公开的月收入推算，合约条款、持有人、还款和对手方都是编的，不能当业绩数据。
- 本机的 LokaChat 是模拟的；测试站接真正的 LokaChat。
- 每家公司单独有 $50,000 模拟资金，因为引擎按市场分开记账。
- 页面上的 K 线、盘口、询价流水、资金流和滑点仍是产品页自己生成的演示内容。

## 正式站之前还缺

- 真实的公司数据、合约和持有人。
- 正式的资金进出方案，引擎现在只支持模拟资金。
- 压力测试。中转服务目前按一台服务器一个进程设计。
- 算力债（GPU）不在引擎里，页面上不能下单。
