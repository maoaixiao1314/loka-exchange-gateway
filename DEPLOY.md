# 上线步骤

先上测试站，跑稳了再接正式站。测试站自带页面、登录、中转服务、引擎和数据库，不需要产品团队配合，全部是模拟资金。

## 第一步：测试站

**要准备**

1. 一台 Linux 服务器：2 核 4GB 以上，装好 Docker，开放 80 和 443 端口。80 和 443 不能已被别的网站占用。
2. 在 Cloudflare 的 `loka.global` 里加一条 A 记录：`exchange-test` 指向服务器 IP，代理状态选“仅 DNS”（灰色）。不要改 `chat` 等已有记录。
3. 在 Privy 的 LokaCash 应用里，把 `https://exchange-test.loka.global` 加进允许的域名。

**启动**：详细步骤见 [GRAVITY-DEPLOY.md](GRAVITY-DEPLOY.md)。

```sh
git clone https://github.com/maoaixiao1314/loka-exchange-gateway.git
cd loka-exchange-gateway/server
./start.sh
```

钥匙会自动生成在 `.env`。这个文件不要外传，也不要丢。要换域名，第一次启动前先改 `env.example` 里的 `SITE_DOMAIN`。

**检查**：打开 `https://exchange-test.loka.global/match`，用邮箱登录，买 $1,000 Pingo，委托应显示“等待每日撮合”。每天北京时间 17:00 撮合一次。

**每天备份**：运行 `crontab -e`，加一行（路径换成实际位置）：

```
0 2 * * * cd /root/loka-exchange-gateway/server && ./backup.sh >> backup.log 2>&1
```

再把 `backups/` 定期复制到另一台机器。

**更新**：`git pull`，再在 `server/` 里运行 `./start.sh`。`.env`、`.seeded` 和数据会保留。

## 第二步：接上分身

LokaChat 服务器的 `infra/twin.env` 里加：

```
LOKA_EXCHANGE_CLIENT_ID=loka-exchange-test
LOKA_EXCHANGE_URL=https://exchange-test.loka.global
LOKA_EXCHANGE_SERVICE_KEY=<测试站 .env 里的 TWIN_SERVICE_KEY>
LOKA_OPEN_CLIENTS_JSON=[{"client_id":"loka-exchange-test","client_secret":"<新生成的长随机密钥>","name":"Loka 交易所","description_zh":"连接后，分身可以查看模拟持仓和发起模拟订单。","description_en":"Your Twin can see simulated holdings and ask for simulated orders.","redirect_uris":["https://exchange-test.loka.global/api/trade/twin/callback"],"allowed_scopes":["twin:profile","twin:events:write","twin:trade:read","twin:trade:order"]}]
```

- `LOKA_OPEN_CLIENTS_JSON` 已经有内容时，把这一项加进原来的列表，不要覆盖。
- 同一个 `client_secret` 填进测试站 `.env` 的 `LOKACHAT_CLIENT_SECRET`，再运行 `./start.sh`。
- 先更新分身后端和前端代码（分支 `feat/twin-exchange-trade`），再改配置。旧代码不认识这两个交易权限。

## 第三步：接正式站 exchange.loka.cash

页面改动在 `maoaixiao1314/loka-exchange-storage` 的 `feat/trade-engine` 分支，由产品同事审核合并。

Pages 里再设两个变量：`TRADE_GATEWAY_URL`（我们中转服务的 https 地址）和加密变量 `TRADE_EDGE_KEY`。我们的正式中转服务没上线前，不要合并发布这个分支，否则交易页会显示引擎离线。

正式的中转服务用这些设置，不带模拟数据：`SIGN_IN=exchange`、`PUBLIC_ORIGIN=https://exchange.loka.cash`、`GATEWAY_HOST=<中转服务的域名>`、`EXCHANGE_BACKEND_URL=https://exchange.loka.cash`、`EDGE_KEY=<同 TRADE_EDGE_KEY>`。这样用户只在交易所登录一次。

**上正式站之前必须先解决**：真实的公司营收、合约和持有人数据从哪来；用户的钱怎么进出。引擎现在只支持模拟资金。

## 出问题时

- 看日志：`docker compose logs --tail 100 gateway engine`
- 服务器在撮合时间前后停机，当天可能没有报价，第二天自动恢复。
- 用户不想让分身再操作：交易页“分身连接”里点停止或断开，立即生效。
