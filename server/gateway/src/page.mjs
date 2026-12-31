// Serves the product team's exchange page from a read-only checkout, with the
// patched match-v12 modules in place of the bundled match.js.
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { HttpError } from './errors.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};
const BUNDLE = '<script type="module" src="/match.js?v=22b"></script>';

export function createPage({ webDir, moduleDir, upstream, localBar = null }) {
  const web = resolve(webDir);
  const modules = resolve(moduleDir);
  let sdk;
  let discovery = { at: 0, data: null };

  async function read(base, relative) {
    const file = resolve(base, relative);
    if (!file.startsWith(base + sep) || !TYPES[extname(file)]) return null;
    try {
      return { type: TYPES[extname(file)], body: await readFile(file) };
    } catch {
      return null;
    }
  }

  async function matchHtml() {
    const html = await readFile(resolve(web, 'match.html'), 'utf8');
    if (html.split(BUNDLE).length !== 2) throw new Error('match.html changed: the match.js script tag was not found once.');
    const scripts = '<script type="module" src="/match-v12/markets.js"></script>' + (localBar ? '<script defer src="/local-bar.js"></script>' : '');
    return { type: TYPES['.html'], body: html.replace(BUNDLE, scripts) };
  }

  async function file(path) {
    let name;
    try { name = decodeURIComponent(path).replace(/^\/+/, '').replace(/\/$/, ''); } catch { return null; }
    if (name === 'match') return matchHtml();
    if (name === 'local-bar.js' && localBar) return { type: TYPES['.js'], body: await readFile(localBar) };
    if (name.startsWith('match-v12/')) return read(modules, name.slice('match-v12/'.length));
    if (name === 'account-sdk.js') {
      // The Privy browser client is published with the exchange but is not in its repository.
      sdk ??= fetchUpstream('/account-sdk.js').then((r) => r.text()).catch((err) => { sdk = undefined; throw err; });
      return { type: TYPES['.js'], body: await sdk };
    }
    return read(web, name);
  }

  async function fetchUpstream(path) {
    const response = await fetch(new URL(path, upstream), { redirect: 'error', signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!response?.ok) throw new HttpError(502, 'UPSTREAM_UNAVAILABLE');
    return response;
  }

  return {
    file,
    /** The public company list. The page keeps its built-in list when this fails. */
    async discovery() {
      if (!discovery.data || Date.now() - discovery.at > 300_000) {
        discovery = { at: Date.now(), data: await (await fetchUpstream('/api/discovery')).json() };
      }
      return discovery.data;
    },
  };
}
