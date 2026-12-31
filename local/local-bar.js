// Local joint-test controls. Never part of the exchange page itself.
(() => {
  const bar = document.createElement('div');
  bar.id = 'loka-local-bar';
  bar.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9999;display:flex;gap:8px;align-items:center;flex-wrap:wrap;max-width:calc(100vw - 24px);padding:8px 12px;border-radius:8px;background:#111;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.35)';
  const label = document.createElement('span');
  label.setAttribute('role', 'status');
  bar.append(label);
  const isEn = () => document.documentElement.lang === 'en';
  const buttons = [];

  function button(zh, en, action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.style.cssText = 'padding:4px 10px;border:1px solid #666;border-radius:6px;background:#2a2a2a;color:#fff;font:inherit;cursor:pointer';
    b.onclick = async () => {
      buttons.forEach((x) => { x.el.disabled = true; });
      try { await action(); } catch (err) { label.textContent = err.message; return; } finally { buttons.forEach((x) => { x.el.disabled = false; }); }
      await status();
    };
    buttons.push({ el: b, zh, en });
    bar.append(b);
  }
  async function call(path, body) {
    const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    const data = await r.json();
    if (!r.ok) throw new Error(data.code === 'NO_DAYS_LEFT' ? (isEn() ? 'No simulated days left. Run npm run reset.' : '模拟日期已用完，请运行 npm run reset 重来') : data.error);
    return data;
  }
  async function status() {
    const s = await call('/api/local/status').catch(() => null);
    buttons.forEach((x) => { x.el.textContent = isEn() ? x.en : x.zh; });
    label.textContent = !s ? (isEn() ? 'Engine offline' : '引擎未连接')
      : isEn() ? `Local test · simulated funds · last auction ${s.day} · ${s.left} days left` : `本机联调 · 模拟资金 · 最近撮合 ${s.day} · 还可撮合 ${s.left} 天`;
  }
  const login = (account) => async () => {
    await call('/api/local/test-login', { account });
    window.dispatchEvent(new CustomEvent('loka:session-change', { detail: { signedIn: true } }));
  };
  button('测试账号 A', 'Test account A', login('a'));
  button('测试账号 B', 'Test account B', login('b'));
  button('撮合下一天', 'Run next auction', async () => {
    const result = await call('/api/local/run-auction', {});
    window.dispatchEvent(new CustomEvent('loka:auction', { detail: result }));
  });
  document.body.append(bar);
  new MutationObserver(status).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  status();
})();
