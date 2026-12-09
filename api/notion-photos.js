// api/notion-photos.js — Vercel serverless function (Node runtime) untuk WMK Planner.
// Menyalin foto/video yang di-upload di database Notion (WMK Feed Planner & Story Planner)
// ke Cloudflare R2, lalu mengembalikan alamat barunya (/img/planner/notion/...).
//
// WAJIB di-set di Vercel > Project wmk-planner > Settings > Environment Variables:
//   NOTION_TOKEN          — "Internal Integration Secret" dari notion.so/profile/integrations
//                           (integrasinya harus di-Connect ke halaman WMK Content Planner di Notion)
//   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY — sama dengan api/upload.js

import { createHmac, createHash, randomBytes } from 'node:crypto';

const SUPABASE_URL = 'https://cmmgewcgxeffclwzdiow.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNtbWdld2NneGVmZmNsd3pkaW93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc0NDkyOTMsImV4cCI6MjEwMzAyNTI5M30.d7VuqNHNPr1AbRZXGAuNWdV9HJ_pEgCAGsm8nOeyVsI';
const R2_ACCOUNT_ID = '04ad05b30292b4c2602e8cffce812bb1';
const R2_BUCKET = 'wmk-designs';
const R2_HOST = `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
const SOURCES = {
  feed: { id: '4f127759-caba-82a6-b1b3-079764264b65', props: ['Upload', 'Cover'] },
  story: { id: 'cb727759-caba-83e1-88ff-07604da3c03d', props: ['Media'] },
};
const NV = '2025-09-03';
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4' };

export const config = { maxDuration: 60 };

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

async function notion(path, body) {
  const r = await fetch('https://api.notion.com/v1/' + path, { method: 'POST',
    headers: { Authorization: `Bearer ${process.env.NOTION_TOKEN}`, 'Notion-Version': NV, 'Content-Type': 'application/json' },
    body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 404 ? 'Database Notion tidak terbaca. Pastikan integrasi sudah di-Connect ke halaman WMK Content Planner.' : (j.message || 'Notion HTTP ' + r.status));
  return j;
}

/* Salin satu file Notion ke R2. Nama file di R2 tetap (dari id file Notion), jadi aman dijalankan ulang. */
async function copyFile(f) {
  const src = f.type === 'external' ? f.external?.url : f.file?.url;
  if (!src) return null;
  const path = new URL(src).pathname;
  let ext = (path.split('.').pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!TYPES[ext]) ext = 'jpg';
  const key = `planner/notion/${createHash('sha1').update(path).digest('hex').slice(0, 20)}.${ext}`;
  const out = { url: `/img/${key}`, video: TYPES[ext].startsWith('video/') };
  const head = await fetch(r2Url('HEAD', key, 60), { method: 'HEAD' });
  if (head.ok) return out;
  const dl = await fetch(src);
  if (!dl.ok) throw new Error('unduh dari Notion: HTTP ' + dl.status);
  const buf = Buffer.from(await dl.arrayBuffer());
  const put = await fetch(r2Url('PUT', key, 300), { method: 'PUT', body: buf,
    headers: { 'Content-Type': dl.headers.get('content-type') || TYPES[ext], 'Cache-Control': 'public, max-age=31536000, immutable' } });
  if (!put.ok) throw new Error('unggah ke R2: HTTP ' + put.status);
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const miss = ['NOTION_TOKEN', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'].filter((k) => !process.env[k]);
  if (miss.length) return res.status(500).json({ error: miss.join(', ') + ' belum di-set di Vercel Environment Variables' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!(await verifyMember(token))) return res.status(401).json({ error: 'Sesi tidak valid, silakan masuk ulang' });

  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const src = SOURCES[body.source];
  if (!src) return res.status(400).json({ error: 'source harus feed atau story' });
  try {
    const q = await notion(`data_sources/${src.id}/query`, { page_size: 4, ...(body.cursor ? { start_cursor: body.cursor } : {}) });
    const pages = [];
    const failed = [];
    for (const pg of q.results || []) {
      const row = { id: 'n_' + pg.id.replace(/-/g, ''), files: {} };
      for (const prop of src.props) {
        const files = pg.properties?.[prop]?.files || [];
        row.files[prop] = [];
        for (const f of files) {
          try { const r = await copyFile(f); if (r) row.files[prop].push(r); }
          catch (e) { failed.push({ page: row.id, name: f.name, error: e.message }); }
        }
      }
      if (Object.values(row.files).some((a) => a.length)) pages.push(row);
    }
    return res.status(200).json({ pages, failed, next: q.has_more ? q.next_cursor : null, scanned: (q.results || []).length });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Terjadi kesalahan' });
  }
}
