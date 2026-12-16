// Cloudflare Pages: menjalankan fungsi /api/* langsung di Cloudflare (tanpa Vercel).
// File di folder api/ (dipakai juga oleh Vercel) dijalankan lewat adaptor kecil di bawah,
// jadi kodenya tetap satu dan dua hosting selalu sama.
// Pengecualian: convert-video & jpg butuh ffmpeg -> tetap diteruskan ke Vercel.
//
// Kunci rahasia diisi di Cloudflare Pages > Settings > Variables and Secrets:
//   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CANVA_CLIENT_ID, CANVA_CLIENT_SECRET,
//   IG_APP_ID, IG_APP_SECRET, NOTION_TOKEN
// Wajib juga: Settings > Runtime > Compatibility flags: nodejs_compat
import { Buffer } from 'node:buffer';
import upload from '../../api/upload.js';
import linkprev from '../../api/linkprev.js';
import canva from '../../api/canva.js';
import instagram from '../../api/instagram.js';
import notionPhotos from '../../api/notion-photos.js';

const LOCAL = { upload, linkprev, canva, instagram, 'notion-photos': notionPhotos };
const VERCEL = 'https://wmk-planner.vercel.app';
const ENV_KEYS = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'CANVA_CLIENT_ID', 'CANVA_CLIENT_SECRET', 'IG_APP_ID', 'IG_APP_SECRET', 'NOTION_TOKEN'];

async function toVercel(request, url) {
  const headers = new Headers(request.headers);
  headers.delete('host');
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;
  const r = await fetch(VERCEL + url.pathname + url.search, init);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: new Headers(r.headers) });
}

/* Adaptor: request Cloudflare -> req/res gaya Node (Vercel) */
async function runNode(handler, request, url) {
  const raw = request.method === 'GET' || request.method === 'HEAD' ? new Uint8Array(0) : new Uint8Array(await request.arrayBuffer());
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  const query = {};
  url.searchParams.forEach((v, k) => { query[k] = v; });
  const ct = headers['content-type'] || '';
  let body;
  if (/json/i.test(ct)) { try { body = JSON.parse(new TextDecoder().decode(raw) || '{}'); } catch (_) { body = new TextDecoder().decode(raw); } }
  else if (/^text\//i.test(ct)) body = new TextDecoder().decode(raw);
  const req = {
    method: request.method, url: url.pathname + url.search, headers, query, body,
    async *[Symbol.asyncIterator]() { if (raw.length) yield Buffer.from(raw); },
  };
  return await new Promise((resolve, reject) => {
    let status = 200; const out = new Headers(); let done = false;
    const finish = (b) => { if (done) return; done = true; resolve(new Response(b ?? null, { status, headers: out })); };
    const res = {
      status(c) { status = c; return res; },
      setHeader(k, v) { out.set(k, String(v)); return res; },
      getHeader(k) { return out.get(k); },
      json(o) { if (!out.has('content-type')) out.set('content-type', 'application/json; charset=utf-8'); finish(JSON.stringify(o)); return res; },
      send(b) {
        if (b == null) return finish(null);
        if (typeof b === 'object' && !(b instanceof Uint8Array) && !(b instanceof ArrayBuffer)) return res.json(b);
        if (typeof b === 'string' && !out.has('content-type')) out.set('content-type', 'text/plain; charset=utf-8');
        finish(b); return res;
      },
      end(b) { finish(b); return res; },
      redirect(a, b) { const [c, loc] = typeof a === 'number' ? [a, b] : [302, a]; status = c; out.set('location', loc); finish(null); return res; },
    };
    Promise.resolve(handler(req, res)).then(() => finish(null)).catch((e) => {
      if (done) return;
      status = 500; out.set('content-type', 'application/json'); finish(JSON.stringify({ error: e?.message || 'Terjadi kesalahan' }));
    });
  });
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const name = url.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
  const handler = LOCAL[name];
  if (!handler) return toVercel(request, url);
  // isi process.env dari Variables & Secrets Cloudflare
  globalThis.process = globalThis.process || { env: {} };
  process.env = process.env || {};
  for (const k of ENV_KEYS) if (env[k] !== undefined) process.env[k] = env[k];
  // kalau kunci belum diisi di Cloudflare, sementara pakai Vercel supaya fitur tetap jalan
  const need = { upload: ['R2_ACCESS_KEY_ID'], canva: ['CANVA_CLIENT_ID'], instagram: ['IG_APP_ID'], 'notion-photos': ['NOTION_TOKEN'] }[name] || [];
  if (need.some((k) => !process.env[k])) return toVercel(request, url);
  return runNode(handler, request, url);
}
