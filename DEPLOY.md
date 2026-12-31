# 怎么接起来

```
用户在 exchange.loka.cash 登录、下单（产品同事的网站，Cloudflare）
   → 她的网站把 /api/trade/* 转给 exchange.loka.global（我们的服务器）
   → 中转服务 → 交易引擎 → 结果显示回她的页面
```

现在是模拟盘，全部是模拟资金。`exchange.loka.global` 没有页面，用户不会打开它。

| 谁 | 做什么 |
| --- | --- |
| Gravity | 按 [GRAVITY-DEPLOY.md](GRAVITY-DEPLOY.md) 更新服务器 |
| 产品同事 | 在 Cloudflare Pages 设置 `TRADE_GATEWAY_URL=https://exchange.loka.global` 和加密变量 `TRADE_EDGE_KEY`（等于服务器 `.env` 里的 `EDGE_KEY`），再合并发布 `feat/trade-engine` 分支 |
| 能管理 Privy 的人 | LokaCash 应用允许 `https://exchange.loka.cash`，否则用户登录不了，只能看行情 |

真实盘以后另外部署一套：新的密钥、新的空数据库、另一个中转服务。引擎现在只支持模拟资金，真实盘还需要补充值提现、真实公司数据、身份审核和安全审计。
