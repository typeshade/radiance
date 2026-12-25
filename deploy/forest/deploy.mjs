// Put a build of the page over the files that a static Worker already holds, as a version that takes no traffic.
//   node deploy.mjs preview <site folder>    upload a version, compare its files with the live ones, print its address
//   node deploy.mjs live <version id>        send all traffic to a version (a new one, or the old one to go back)
// env: CLOUDFLARE_API_TOKEN, CF_ACCOUNT, CF_WORKER, CF_LIVE (the live address)
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';

const need = (k) => {
  const v = process.env[k];
  if (!v) {
    console.error(`${k} is not set`);
    process.exit(1);
  }
  return v;
};
const token = need('CLOUDFLARE_API_TOKEN'),
  account = need('CF_ACCOUNT'),
  name = need('CF_WORKER'),
  live = need('CF_LIVE').replace(/\/$/, '');
const api = process.env.CF_API ?? 'https://api.cloudflare.com/client/v4';
const stop = (why) => {
  console.error('STOP: ' + why);
  process.exit(1);
};

async function call(method, path, body, type = 'application/json') {
  const r = await fetch(`${api}/accounts/${account}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': type } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.success)
    stop(`${method} ${path}: HTTP ${r.status} ${JSON.stringify(j?.errors ?? null)}`);
  return j.result;
}
const deployed = async () => {
  const d = (await call('GET', `/workers/scripts/${name}/deployments`)).deployments[0];
  if (d?.versions.length !== 1 || d.versions[0].percentage !== 100)
    stop('the live traffic is split between versions');
  return d.versions[0].version_id;
};

const TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json',
};
function modules(dir) {
  const files = {};
  for (const f of readdirSync(dir)) {
    // the version keeps the header rules that it has, and the live site has no orbit page
    if (f === '_headers' || f.startsWith('orbit.')) continue;
    const type = TYPES[f.split('.').pop()];
    if (!type) stop(`no content type for ${f}`);
    const b = readFileSync(`${dir}/${f}`),
      text = b.toString('utf8');
    if (Buffer.compare(Buffer.from(text), b)) stop(`${f} is not text`);
    // the engine's page is view.html on the live site, and `/` is a page of its own there
    files[f === 'index.html' ? '/view' : '/' + f] = {
      type,
      sha: createHash('sha256').update(b).digest('hex').slice(0, 32),
      text,
    };
  }
  for (const p of ['/view', '/main.js', '/programs.json'])
    if (!files[p]) stop(`the build has no ${p}`);
  return {
    files,
    first: [...Object.keys(files).filter((p) => !/^\/chunk-/.test(p)), '/chunk-*'],
  };
}

/** every file that the scenes, their catalogs and their indexes name, as paths of the site */
async function named(base) {
  const docs = need('CF_SCENES').split(' '),
    first = new Set(docs),
    out = new Set(['/', '/img/cave2.jpg', '/img/forest.jpg']),
    seen = new Set();
  while (docs.length) {
    const at = docs.pop();
    if (seen.has(at)) continue;
    seen.add(at);
    out.add(at);
    const r = await fetch(base + at);
    if (!r.ok) {
      if (first.has(at)) stop(`${base}${at}: HTTP ${r.status}`);
      continue;
    }
    const j = await r.json(),
      to = (p) => new URL(p, 'http://x' + at).pathname;
    if (typeof j.store === 'string') docs.push(to(j.store.replace(/\/?$/, '/') + 'catalog.json'));
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v && typeof v === 'object') return Object.values(v).forEach(walk);
      if (typeof v !== 'string' || !/^[\w./-]+\.[a-z][a-z0-9]+$/.test(v)) return;
      if (/\.json$/.test(v)) docs.push(to(v));
      else out.add(to(v));
    };
    walk(j);
  }
  return [...out];
}
async function same(a, b, paths) {
  const bad = [],
    none = [];
  let i = 0;
  const one = async () => {
    while (i < paths.length) {
      const p = paths[i++],
        [x, y] = await Promise.all([a, b].map((s) => fetch(s + p, { method: 'HEAD' })));
      const pick = (r) =>
        JSON.stringify([
          r.status,
          ...['etag', 'content-type', 'cache-control', 'access-control-allow-origin'].map((h) =>
            r.headers.get(h)?.replace(/^W\//, ''),
          ),
        ]);
      // (a name that is no file of the live site is no file of the version either)
      if (!x.ok) none.push(p);
      if (pick(x) !== pick(y)) bad.push(`${p}: live ${pick(x)}, version ${pick(y)}`);
    }
  };
  await Promise.all(Array.from({ length: 16 }, one));
  return { bad, none };
}

const [action, arg] = process.argv.slice(2);
if (action === 'preview' && arg) {
  const { files, first } = modules(arg),
    before = await deployed(),
    latest = await call('GET', `/workers/workers/${name}/versions/latest`);
  console.log(`live version (to go back to): ${before}`);
  // a version of this script holds the files of the live version too, so it may stand in between
  if (
    latest.id !== before &&
    latest.annotations?.['workers/tag'] !== `over-${before}` &&
    latest.id !== process.env.CF_OVER
  )
    stop(`the latest version ${latest.id} is not the live one, so its files may differ`);
  const old = await call('GET', `/workers/workers/${name}/versions/${before}?include=modules`);
  // (the live version may be one of this script: its page files are replaced, its stored files stay)
  if (old.main_module && !old.annotations?.['workers/tag']?.startsWith('over-'))
    stop('the live version has code that this script did not write');
  // the rules for the headers are a module of the version, and a patch of the modules drops them
  const rules = (old.modules ?? []).filter((m) => m.name === '_headers' || m.name === '_redirects');
  for (const m of rules) console.log(`${m.name}:\n${Buffer.from(m.content_base64, 'base64')}`);
  console.log(`asset settings of the live version: ${JSON.stringify(old.assets?.config ?? null)}`);
  const b64 = (s) => Buffer.from(s).toString('base64'),
    js = 'application/javascript+module';
  const v = await call(
    'PATCH',
    `/workers/workers/${name}/versions/latest`,
    {
      main_module: 'worker.js',
      bindings: [{ type: 'assets', name: 'ASSETS' }],
      assets: { config: { run_worker_first: first } },
      annotations: {
        'workers/message': process.env.CF_MESSAGE ?? 'page over the kept assets',
        'workers/tag': `over-${before}`,
      },
      modules: [
        ...rules,
        {
          name: 'worker.js',
          content_type: js,
          content_base64: b64(readFileSync(new URL('./worker.js', import.meta.url))),
        },
        {
          name: 'files.js',
          content_type: js,
          content_base64: b64('export default ' + JSON.stringify(files)),
        },
      ],
    },
    'application/merge-patch+json',
  );
  if ((await deployed()) !== before) stop('the live version changed');
  const url = v.urls?.[0]?.replace(/\/$/, '');
  console.log(`new version: ${v.id}\naddress: ${url}`);
  if (!url) stop('the version has no address');
  for (let n = 0; ; n++) {
    const r = await fetch(url + '/main.js').catch(() => null);
    if (r?.ok && (await r.text()) === files['/main.js'].text) break;
    if (n > 40) stop('the version does not answer with the new main.js');
    await new Promise((d) => setTimeout(d, 3000));
  }
  for (const [p, f] of Object.entries(files)) {
    const r = await fetch(url + p);
    if (!r.ok || (await r.text()) !== f.text) stop(`${p} is not the new file`);
  }
  // (an HTML page has no etag, so the front page is compared by its text)
  const [front, kept] = await Promise.all(
    [live, url].map(async (u) => (await fetch(u + '/')).text()),
  );
  if (front !== kept) stop('the front page is not the live one');
  const count = {};
  const paths = await named(live);
  for (const p of paths) count[p.split('/')[1]] = (count[p.split('/')[1]] ?? 0) + 1;
  console.log(`stored files by folder: ${JSON.stringify(count)}`);
  const { bad, none } = await same(live, url, paths);
  if (none.length)
    console.log(
      `names without a file on the live site: ${none.length}, ${none.slice(0, 5).join(' ')}`,
    );
  if (bad.length)
    stop(`${bad.length} of ${paths.length} stored files differ:\n${bad.slice(0, 10).join('\n')}`);
  console.log(
    `${Object.keys(files).length} new files and ${paths.length - none.length} stored files answer as they should`,
  );
} else if (action === 'live' && /^[0-9a-f-]{36}$/.test(arg ?? '')) {
  const before = await deployed();
  await call('POST', `/workers/scripts/${name}/deployments`, {
    strategy: 'percentage',
    versions: [{ version_id: arg, percentage: 100 }],
  });
  if ((await deployed()) !== arg) stop('the version is not live');
  console.log(`live: ${arg}\nbefore (to go back to): ${before}`);
} else stop('usage: preview <site folder> | live <version id>');
