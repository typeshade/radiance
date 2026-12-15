// A static server for the engine's pages on 127.0.0.1: each path is looked up in the roots in order (the test
// build first, then the shipped site, which holds the store). Not a host emulation: no _headers, no Range.
// usage: node tools/serve.cjs <port> <root> [root ...]   (or require it: serve(port, roots) -> server)
const http = require('http'), fs = require('fs'), path = require('path');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.bin': 'application/octet-stream' };
function serve(port, roots) {
  const srv = http.createServer((q, r) => {
    const u = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    for (const root of roots) {
      const f = path.join(root, u);
      if (f.startsWith(path.normalize(root)) && fs.existsSync(f) && fs.statSync(f).isFile()) {
        r.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream', 'content-length': fs.statSync(f).size });
        fs.createReadStream(f).pipe(r); return;
      }
    }
    r.writeHead(404); r.end();
  });
  return new Promise((ok) => srv.listen(port, '127.0.0.1', () => ok(srv)));
}
module.exports = { serve };
if (require.main === module) {
  const [port, ...roots] = process.argv.slice(2);
  serve(Number(port), roots.map((r) => path.resolve(r))).then(() => console.log(`serving ${roots.join(', ')} on http://127.0.0.1:${port}/`));
}
