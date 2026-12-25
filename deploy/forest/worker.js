// The page of the forest demo over the files that the Worker already holds. The assets of the version before are kept
// as they are (Cloudflare copies them from the latest version), and this module answers for the page's own files.
import files from './files.js';

const headers = (f) => ({
  'content-type': f.type,
  etag: `"${f.sha}"`,
  'cache-control': 'public, max-age=0, must-revalidate',
});

export default {
  fetch(request, env) {
    const path = new URL(request.url).pathname,
      f = files['/index.html' === path ? '/' : path === '/orbit.html' ? '/orbit' : path];
    if (!f) return env.ASSETS.fetch(request);
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } });
    const known = (request.headers.get('if-none-match') ?? '')
      .split(',')
      .map((s) => s.trim().replace(/^W\//, ''));
    if (known.includes(`"${f.sha}"`))
      return new Response(null, { status: 304, headers: headers(f) });
    return new Response(request.method === 'HEAD' ? null : f.text, { headers: headers(f) });
  },
};
