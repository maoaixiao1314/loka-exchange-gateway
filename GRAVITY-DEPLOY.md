# 部署任务：Loka 交易引擎（模拟盘）

在 Linux 服务器上运行这个仓库 `server/` 文件夹里的程序，给 `exchange.loka.cash` 提供交易数据。**不要改里面的程序。** 整体结构见 [DEPLOY.md](DEPLOY.md)。

服务器上有 4 个容器：`caddy`（HTTPS，唯一对外）→ `gateway` → `engine` → `db`。

## 规则

- 不要显示、上传、提交 `.env` 的内容，也不要把密钥贴到聊天里。
- 不要运行 `docker compose down -v`，不要删除数据卷、`.env` 或 `.seeded`。
- 不要停止或改动服务器上其他网站和容器，不要改任何域名解析。
- 任何一步失败就停下，把报错告诉用户，不要自己换方案。

## 1. 更新已部署的服务器

在仓库文件夹里：

```bash
cd server && ./backup.sh && git status --short
```

如果列出 `env.example` 等被改过的文件，先运行 `git stash`（不会动 `.env`）。然后：

```bash
git pull && ./start.sh
```

`start.sh` 会自动补上新的 `EDGE_KEY` 和 `COMPANY_KEY`，其他密钥和数据不变。`.env` 里的 `SITE_DOMAIN` 必须是 `exchange.loka.global`。

新服务器第一次安装：需要 2 核、4GB 内存、Docker 和 Compose 插件，80 和 443 端口空着，域名已指向服务器（Cloudflare 灰色）。克隆仓库后在 `server/` 运行 `./start.sh`。

## 2. 检查

```bash
docker compose ps
curl -sS -o /dev/null -w '%{http_code}\n' https://exchange.loka.global/health
curl -sS https://exchange.loka.global/api/trade/markets
```

- 4 个容器都在运行，`db`、`engine`、`gateway` 是 healthy
- 第二条返回 `200`
- 第三条列出公司和报价
- `https://exchange.loka.global/match` 返回 404 也是正常的，页面在 `exchange.loka.cash`

## 3. 交给产品同事

用密码管理器等安全方式，把 `.env` 里 `EDGE_KEY` 的值交给产品同事。她在 Cloudflare Pages 里设置：

- `TRADE_GATEWAY_URL` = `https://exchange.loka.global`
- `TRADE_EDGE_KEY`（加密变量）= `EDGE_KEY` 的值

设置好以后，她再合并发布。发布后 `https://exchange.loka.cash/api/trade/markets` 应列出公司和报价。

`COMPANY_KEY` 是以后交易所服务器上传公司数据用的，现在先不用给她。

## 4. 分身授权后回到新地址（她发布之后再做）

原来的两个密钥在聊天里出现过，这次一起换掉：

1. 交易服务器：删掉 `.env` 里 `TWIN_SERVICE_KEY=` 那一行；用 `openssl rand -hex 32` 生成新值，填到 `LOKACHAT_CLIENT_SECRET=`；运行 `./start.sh`，它会生成新的 `TWIN_SERVICE_KEY`。
2. 分身服务器的 `infra/twin.env`，先备份，再改：
   - `LOKA_EXCHANGE_URL` 不变，还是 `https://exchange.loka.global`
   - `LOKA_EXCHANGE_SERVICE_KEY` = 新的 `TWIN_SERVICE_KEY`
   - `LOKA_OPEN_CLIENTS_JSON` 里：`client_secret` = 新的 `LOKACHAT_CLIENT_SECRET`，`redirect_uris` = `["https://exchange.loka.cash/api/trade/twin/callback"]`
3. 在分身仓库运行 `docker compose -f infra/docker-compose.yml up -d twin`。

## 5. 开启 AI 风险说明（可选，不影响交易）

1. 编辑 `server/.env`，加下面三行（有 `DEEPSEEK_API_KEY` 的话删掉，已经不用了）。用编辑器填，不要写在命令里，也不要发到聊天里。

   ```
   RISK_MODEL_URL=https://api.deepseek.com
   RISK_MODEL_NAME=deepseek-flash
   RISK_MODEL_KEY=新密钥
   ```

   以后换别的模型服务，只改这三行。服务要兼容 OpenAI 的 chat completions 格式。
2. 运行 `./start.sh`。
3. 运行 `docker compose exec -T engine node scripts/explain-risk.mjs`，应该看到每家公司一段中文说明。每家公司请求一次模型，会产生少量费用。

报错时：`RISK_MODEL_DISABLED` 是没填密钥，`RISK_MODEL_KEY_REJECTED` 是密钥不对，`RISK_MODEL_NO_CREDIT` 是余额不足，`RISK_MODEL_CHECK_URL_AND_NAME` 是地址或模型名不对。

## 每天备份

用 `crontab -e` 加一行（路径换成实际位置），并定期把 `backups/` 复制到另一台机器：

```
0 2 * * * cd /root/loka-exchange-gateway/server && ./backup.sh >> backup.log 2>&1
```

出问题时看日志：`docker compose logs --tail 100 caddy gateway engine db`
