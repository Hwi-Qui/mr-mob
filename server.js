// Serveur local Mr MOB — sert les fichiers statiques et délègue /api/* à lib/api.mjs.
// Utilisation : `node server.js` (http://localhost:3000)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.webmanifest': 'application/manifest+json',
};
const BLOCK = new Set([
  'server.js',
  'data.json',
  'package.json',
  'package-lock.json',
  'README_SERVEUR.md',
  'vercel.json',
  '.vercelignore',
  '.gitignore',
  '.env',
  '.env.local',
]);

let apiModPromise;
const getApi = () => (apiModPromise = apiModPromise || import('./lib/api.mjs'));

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 20000) {
        req.destroy();
        reject(new Error('Payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  if (p.startsWith('/api/')) {
    try {
      const { handleApi } = await getApi();
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      const bodyBuf = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS'
        ? undefined
        : await readReqBody(req);
      const webReq = new Request(url.toString(), {
        method: req.method,
        headers: req.headers,
        body: bodyBuf,
        signal: ac.signal,
      });
      const webRes = await handleApi(webReq);
      const headers = {};
      webRes.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(webRes.status, headers);
      if (webRes.body) {
        Readable.fromWeb(webRes.body).pipe(res);
      } else {
        res.end();
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ err: 'Erreur serveur' }));
    }
    return;
  }

  let f = path.normalize(decodeURIComponent(p === '/' ? '/index.html' : p)).replace(/^([/\\]\.\.)+/, '');
  const fp = path.join(ROOT, f);
  const rel = path.relative(ROOT, fp);
  if (
    !fp.startsWith(ROOT) ||
    BLOCK.has(path.basename(fp)) ||
    rel.startsWith('api' + path.sep) ||
    rel.startsWith('lib' + path.sep) ||
    rel.startsWith('node_modules' + path.sep)
  ) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ err: 'Interdit' }));
  }

  fs.stat(fp, (e, st) => {
    if (e || !st.isFile()) {
      res.writeHead(404);
      return res.end('404');
    }
    const ct = MIME[path.extname(fp)] || 'application/octet-stream';
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    if (m) {
      const a = +m[1] || 0;
      const z = m[2] ? +m[2] : st.size - 1;
      res.writeHead(206, {
        'Content-Type': ct,
        'Content-Range': `bytes ${a}-${z}/${st.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': z - a + 1,
      });
      return fs.createReadStream(fp, { start: a, end: z }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': ct, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
    fs.createReadStream(fp).pipe(res);
  });
}).listen(PORT, () => console.log('Mr MOB : http://localhost:' + PORT));
