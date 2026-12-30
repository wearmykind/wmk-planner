// api/upload.js — Vercel serverless function (Node runtime) untuk WMK Planner.
// Menyimpan foto/video/file ke Cloudflare R2 (bucket wmk-designs, folder planner/).
// Kunci R2 hanya ada di server (Environment Variables Vercel), tidak pernah dikirim ke browser.
//
// WAJIB di-set di Vercel > Project wmk-planner > Settings > Environment Variables:
//   R2_ACCESS_KEY_ID      — token R2 (izin Object Read & Write untuk bucket wmk-designs)
//   R2_SECRET_ACCESS_KEY  — secret dari token yang sama
//
// Cara pakai dari aplikasi:
//   POST /api/upload?ext=jpg            body = isi file (maks ~4 MB)   -> { url }
//   POST /api/upload?action=presign&ext=mp4                             -> { uploadUrl, url } (file besar; butuh CORS bucket)

import { createHmac, createHash, randomBytes } from 'node:crypto';

const SUPABASE_URL = 'https://cmmgewcgxeffclwzdiow.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNtbWdld2NneGVmZmNsd3pkaW93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc0NDkyOTMsImV4cCI6MjEwMzAyNTI5M30.d7VuqNHNPr1AbRZXGAuNWdV9HJ_pEgCAGsm8nOeyVsI'; // kunci publik, sama dengan di index.html
const R2_ACCOUNT_ID = '04ad05b30292b4c2602e8cffce812bb1';
const R2_BUCKET = 'wmk-designs';
const R2_HOST = `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
const PREFIX = 'planner/';
const MAX_PROXY = 4 * 1024 * 1024;
const EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic', 'mp4', 'mov', 'webm', 'm4v', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'txt', 'zip']);

export const config = { maxDuration: 30, api: { bodyParser: false } };

/* ---------- AWS Signature V4 (query string / presigned URL), tanpa library ---------- */
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const sha256hex = (s) => createHash('sha256').update(s).digest('hex');

// Diekspor hanya supaya bisa diuji terhadap contoh resmi AWS.
export function signUrl({ method, host, path, accessKey, secret, region, expires = 300, date = new Date(), contentShaInQuery = false }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20261129T044500Z
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const canonicalUri = '/' + path.split('/').filter(Boolean).map(enc).join('/');
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };
  // Meniru library resmi AWS (S3RequestPresigner): hash isi ditaruh juga di query-string.
  if (contentShaInQuery) params['X-Amz-Content-Sha256'] = 'UNSIGNED-PAYLOAD';
  const canonicalQuery = Object.keys(params).sort().map((k) => `${enc(k)}=${enc(params[k])}`).join('&');
  const canonicalRequest = [method, canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + secret, day), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function r2Url(method, key, expires = 300) {
  return signUrl({
    method,
    host: R2_HOST,
    path: `${R2_BUCKET}/${key}`,
    accessKey: process.env.R2_ACCESS_KEY_ID,
    secret: process.env.R2_SECRET_ACCESS_KEY,
    region: 'auto',
    expires,
    contentShaInQuery: true,
  });
}


/* Pastikan pemanggil sedang login DAN terdaftar sebagai anggota WMK Planner */
async function verifyMember(token) {
  if (!token) return null;
  const u = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
  const user = await u.json().catch(() => null);
  if (!u.ok || !user?.id) return null;
  const p = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=id`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
  const rows = await p.json().catch(() => null);
  return p.ok && Array.isArray(rows) && rows.length ? user : null;
}

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_PROXY + 1024) throw new Error('TOO_BIG'); chunks.push(c); }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY)
    return res.status(500).json({ error: 'R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY belum di-set di Vercel' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const user = await verifyMember(token);
  if (!user) return res.status(401).json({ error: 'Sesi tidak valid, silakan masuk ulang' });

  const q = new URL(req.url, 'http://x').searchParams;
  const ext = String(q.get('ext') || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!EXT.has(ext)) return res.status(400).json({ error: 'Format file tidak didukung' });
  const d = new Date();
  const key = `${PREFIX}${d.getUTCFullYear()}/${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`;
  const url = `/img/${key}`;
  try {
    if (q.get('action') === 'presign') return res.status(200).json({ uploadUrl: r2Url('PUT', key, 600), url });
    // Salin gambar cover Instagram ke R2 (link gambar Instagram kedaluwarsa setelah beberapa hari).
    // Hanya dari server gambar resmi Instagram/Facebook, maks 4 MB.
    if (q.get('action') === 'fetch') {
      let src; try { src = new URL(String(q.get('url') || '')); } catch (_) { return res.status(400).json({ error: 'Link gambar tidak valid' }); }
      const okHost = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i.test(src.hostname) ||
        (/(^|\.)instagram\.com$/i.test(src.hostname) && /^\/(p|reel|reels|tv)\/[\w-]+\/media\/?$/i.test(src.pathname)); // .../media/?size=l = cover asli
      if (src.protocol !== 'https:' || !okHost) return res.status(400).json({ error: 'Hanya gambar Instagram yang bisa disalin' });
      const g = await fetch(src.href, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' } });
      const ct = g.headers.get('content-type') || '';
      if (!g.ok || !/^image\//i.test(ct)) return res.status(502).json({ error: 'Gambar Instagram tidak bisa diambil' });
      const buf = Buffer.from(await g.arrayBuffer());
      if (!buf.length || buf.length > MAX_PROXY) return res.status(413).json({ error: 'Gambar terlalu besar' });
      const k2 = `${PREFIX}ig/${Date.now()}-${randomBytes(4).toString('hex')}.jpg`;
      const put2 = await fetch(r2Url('PUT', k2, 120), { method: 'PUT', body: buf, headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=31536000, immutable' } });
      if (!put2.ok) return res.status(502).json({ error: 'Simpan ke R2 gagal: HTTP ' + put2.status });
      return res.status(200).json({ url: `/img/${k2}` });
    }
    let body;
    try { body = await readBody(req); } catch (e) { return res.status(413).json({ error: 'File terlalu besar untuk diunggah langsung' }); }
    if (!body.length) return res.status(400).json({ error: 'File kosong' });
    const put = await fetch(r2Url('PUT', key, 120), { method: 'PUT', body,
      headers: { 'Content-Type': req.headers['content-type'] || 'application/octet-stream', 'Cache-Control': 'public, max-age=31536000, immutable' } });
    if (!put.ok) return res.status(502).json({ error: 'Unggah ke R2 gagal: HTTP ' + put.status });
    return res.status(200).json({ url });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Terjadi kesalahan' });
  }
}
