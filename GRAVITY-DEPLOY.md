# 部署任务：Loka 交易所测试站

你要在一台 Linux 服务器上，把这个仓库 `server/` 文件夹里的程序跑起来。**不需要写代码，也不要改里面的程序。** 全部是模拟资金。

## 整体结构

| 部分 | 谁部署 | 在哪里 |
| --- | --- | --- |
| 交易所前端和后端（`exchange.loka.cash`） | 产品同事 | Cloudflare，**本次不动** |
| 交易引擎、数据库、中转服务、测试页面 | **你，本次任务** | 我们的 Linux 服务器 |
| 分身（`chat.loka.global`） | 我们，第二步 | 原来的分身服务器 |

服务器上会有 4 个容器：`caddy`（HTTPS，唯一对外）→ `gateway`（页面、登录、下单）→ `engine`（撮合）→ `db`（PostgreSQL）。

## 开始前向用户要这些

- 服务器 IP 和 SSH 登录方式（用密钥，不要让用户在聊天里发密码）
- 用户确认：Cloudflare 的 `loka.global` 已加 A 记录 `exchange-test` → 服务器 IP，**仅 DNS（灰色）**
- 用户确认：Privy 的 LokaCash 应用（App ID `cmmn4pr2v05400cjmn7csjfoc`）已允许 `https://exchange-test.loka.global`

## 规则

- 不要显示、上传或提交 `.env` 的内容。
- 不要运行 `docker compose down -v`，不要删除数据卷、`.env` 或 `.seeded`。
- 不要停止或改动服务器上已有的网站和容器。
- 不要改 `exchange.loka.cash`、`trade.loka.cash`、`chat.loka.global` 的解析。
- 任何一步失败就停下，把报错告诉用户，不要自己换方案。

## 第一步：测试站

### 1. 检查服务器

```bash
uname -m; nproc; free -h; df -h /; docker --version; docker compose version; ss -ltnp | grep -E ':(80|443) '
```

要求：2 核、4GB 内存、20GB 可用磁盘以上；有 Docker 和 Compose 插件；最后一条**没有输出**，说明 80 和 443 空着。端口被占用就停下问用户。没有 Docker 时，先征得用户同意，再按 Docker 官方文档安装。防火墙要放行 80 和 443。

### 2. 确认域名已生效

```bash
getent ahostsv4 exchange-test.loka.global
```

必须显示这台服务器的 IP。不对就先等解析生效，否则 HTTPS 证书会申请失败。

### 3. 拉代码并启动（在服务器上）

```bash
cd ~ && git clone https://github.com/maoaixiao1314/loka-exchange-gateway.git && cd loka-exchange-gateway/server && ./start.sh
```

第一次会下载镜像、生成钥匙、写入模拟数据，要等几分钟。域名要换的话，先只克隆，改好 `server/env.example` 里的 `SITE_DOMAIN` 再启动；启动过以后改 `.env`。

这个脚本还没有在真实服务器上运行过，请留意报错。

### 4. 检查

```bash
docker compose ps
curl -sS -o /dev/null -w '%{http_code}\n' https://exchange-test.loka.global/match
curl -sS https://exchange-test.loka.global/api/trade/markets
```

- 4 个容器都在运行，`db`、`engine`、`gateway` 是 healthy
- 第二条返回 `200`
- 第三条有 4 家公司，`status` 是 `open`，`ask_e4` 有数字

然后请用户打开 `https://exchange-test.loka.global/match`，用邮箱登录，买 $1,000 Pingo，应显示“等待每日撮合”。每天北京时间 17:00 撮合一次。

### 5. 每天备份

先手动运行一次 `./backup.sh`，看到 `Saved backups/...` 后，用 `crontab -e` 加一行（路径换成实际位置）：

```
0 2 * * * cd /root/loka-exchange-gateway/server && ./backup.sh >> backup.log 2>&1
```

### 出问题时

```bash
docker compose logs --tail 100 caddy gateway engine db
```

- 证书失败：检查解析、80/443 端口和 Cloudflare 是否为灰色。
- 能打开但登录不了：检查 Privy 允许的域名。
- 更新：`git pull`，再在 `server/` 里运行 `./start.sh`，数据会保留。

## 第二步：接上分身（第一步通过后，用户同意再做）

代码在两个仓库的 `feat/twin-exchange-trade` 分支，还没合并：

- 后端 `loka-network/loka-platform`，提交 `da5ae53`
- 前端 `maoaixiao1314/lokachat-frontend`，提交 `a71bc1f`

1. 合并前运行后端测试（Python 3.11 以上，在 `services/twin` 运行 `pytest`）和前端打包。这两项还没有完整跑过。
2. 用户审核合并后，按分身原来的方式更新前后端。**先更新代码，再改配置。**
3. 用 `openssl rand -hex 32` 生成一个密钥，作为 `client_secret`。
4. 分身服务器的 `~/loka-platform/infra/twin.env` 加入下面几行。先备份原文件；`LOKA_OPEN_CLIENTS_JSON` 已存在时，把这一项加进原列表，不要覆盖。

```
LOKA_EXCHANGE_CLIENT_ID=loka-exchange-test
LOKA_EXCHANGE_URL=https://exchange-test.loka.global
LOKA_EXCHANGE_SERVICE_KEY=<测试站 .env 里的 TWIN_SERVICE_KEY>
LOKA_OPEN_CLIENTS_JSON=[{"client_id":"loka-exchange-test","client_secret":"<第 3 步的密钥>","name":"Loka 交易所","description_zh":"连接后，分身可以查看模拟持仓和发起模拟订单。","description_en":"Your Twin can see simulated holdings and ask for simulated orders.","redirect_uris":["https://exchange-test.loka.global/api/trade/twin/callback"],"allowed_scopes":["twin:profile","twin:events:write","twin:trade:read","twin:trade:order"]}]
```

5. 测试站的 `.env` 里，把同一个密钥填到 `LOKACHAT_CLIENT_SECRET=`，再运行 `./start.sh`。
6. 重启分身后端：在分身服务器的 `~/loka-platform` 运行 `docker compose -f infra/docker-compose.yml up -d --build twin`。如果那台服务器平时用别的方式更新，就按原来的方式。

检查：交易页点“分身连接”→ 授权 → 回到交易页显示已连接。在分身聊天里说“帮我买 1000 美元 Pingo”，应出现“去交易所确认”按钮；确认后，交易页出现这笔委托。

## 本次不要做

不要接 `exchange.loka.cash`。正式站要等真实公司数据和资金方案定下来，并由产品同事合并补丁后再做。
