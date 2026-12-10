// api/canva.js — Vercel serverless function (Node runtime) untuk WMK Planner.
// Integrasi resmi Canva Connect API: hubungkan akun Canva (OAuth + PKCE), lalu ekspor halaman
// desain Canva jadi PNG, simpan ke R2 (planner/canva/...), dan kembalikan alamatnya ke aplikasi.
//
// WAJIB di-set di Vercel > Project wmk-planner > Settings > Environment Variables:
//   CANVA_CLIENT_ID, CANVA_CLIENT_SECRET — dari canva.com/developers (integrasi Connect API)
//   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY — sama dengan api/upload.js
// Token Canva disimpan TERENKRIPSI (AES-256-GCM) di tabel secure_kv Supabase; kuncinya hanya ada di server.

import { createHmac, createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const SUPABASE_URL = 'https://cmmgewcgxeffclwzdiow.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNtbWdld2NneGVmZmNsd3pkaW93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc0NDkyOTMsImV4cCI6MjEwMzAyNTI5M30.d7VuqNHNPr1AbRZXGAuNWdV9HJ_pEgCAGsm8nOeyVsI';
const R2_ACCOUNT_ID = '04ad05b30292b4c2602e8cffce812bb1';
const R2_BUCKET = 'wmk-designs';
const R2_HOST = `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
const CANVA = 'https://api.canva.com/rest/v1';
const SCOPES = 'design:meta:read design:content:read profile:read';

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
  const p = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=id,role`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` } });
  const rows = await p.json().catch(() => null);
  return p.ok && Array.isArray(rows) && rows.length ? { ...user, role: rows[0].role } : null;
}

/* ---------- Enkripsi token ---------- */
const KEY = () => createHash('sha256').update('wmk-planner:' + process.env.CANVA_CLIENT_SECRET).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');
function seal(obj) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', KEY(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return b64u(Buffer.concat([iv, c.getAuthTag(), data]));
}
function unseal(str) {
  const raw = Buffer.from(String(str), 'base64url');
  const d = createDecipheriv('aes-256-gcm', KEY(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
}

/* ---------- Penyimpanan token (pakai sesi user, dibatasi RLS anggota) ---------- */
const kvHeaders = (tok) => ({ apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });
const enc_ = encodeURIComponent;
async function kvGet(tok, id) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/secure_kv?id=eq.${enc_(id)}&select=data`, { headers: kvHeaders(tok) });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error('Tabel secure_kv belum siap di Supabase');
  return j?.[0]?.data ? unseal(j[0].data) : null;
}
async function kvList(tok) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/secure_kv?id=like.${enc_('canva:*')}&select=id,data`, { headers: kvHeaders(tok) });
  const j = await r.json().catch(() => []);
  if (!r.ok) throw new Error('Tabel secure_kv belum siap di Supabase');
  return j.map((x) => { try { return { id: x.id, ...unseal(x.data) }; } catch (_) { return null; } }).filter(Boolean);
}
async function kvSet(tok, id, obj) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/secure_kv`, { method: 'POST',
    headers: { ...kvHeaders(tok), Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ id, data: seal(obj), updated_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error('Gagal menyimpan token Canva');
}
async function kvDel(tok, id) {
  await fetch(`${SUPABASE_URL}/rest/v1/secure_kv?id=eq.${enc_(id)}`, { method: 'DELETE', headers: kvHeaders(tok) });
}
/* Koneksi lama (sebelum per-akun) dipindah ke akun Owner yang membuatnya */
async function migrateLegacy(tok, user) {
  if (user.role !== 'owner') return;
  const old = await kvGet(tok, 'canva').catch(() => null);
  if (!old) return;
  if (!(await kvGet(tok, 'canva:' + user.id))) await kvSet(tok, 'canva:' + user.id, old);
  await kvDel(tok, 'canva');
}

/* ---------- OAuth Canva ---------- */
async function tokenCall(form) {
  const basic = Buffer.from(`${process.env.CANVA_CLIENT_ID}:${process.env.CANVA_CLIENT_SECRET}`).toString('base64');
  const r = await fetch(`${CANVA}/oauth/token`, { method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Canva: ' + (j.error_description || j.message || j.error || 'HTTP ' + r.status));
  return j;
}
async function accessToken(tok, id) {
  let st = await kvGet(tok, id);
  if (!st?.refresh) throw Object.assign(new Error('Canva belum terhubung'), { code: 'not_connected' });
  if (st.access && st.exp > Date.now() + 60000) return st.access;
  try {
    const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: st.refresh });
    await kvSet(tok, id, { ...st, refresh: t.refresh_token || st.refresh, access: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 });
    return t.access_token;
  } catch (e) {
    /* Bisa jadi akun lain baru saja memperbarui token yang sama: baca ulang sekali */
    st = await kvGet(tok, id);
    if (st?.access && st.exp > Date.now() + 60000) return st.access;
    throw Object.assign(new Error('Koneksi Canva ' + (st?.name || '') + ' kedaluwarsa, hubungkan ulang'), { code: 'expired' });
  }
}
async function canvaApi(at, path, opts = {}) {
  const r = await fetch(CANVA + path, { ...opts, headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = r.status === 403 || r.status === 404 ? 'Desain tidak bisa dibuka oleh akun Canva yang terhubung (bukan pemilik/tidak dibagikan).' : (j.message || 'HTTP ' + r.status);
    throw Object.assign(new Error('Canva: ' + msg), { status: r.status });
  }
  return j;
}


/* ---------- Ekspor halaman Canva -> R2 ---------- */
async function finishExport(at, design, pages, job) {
  let j = job; const t0 = Date.now();
  while (j.status === 'in_progress' && Date.now() - t0 < 40000) {
    await new Promise((r) => setTimeout(r, 1500));
    j = (await canvaApi(at, `/exports/${job.id}`)).job;
  }
  if (j.status !== 'success') throw new Error('Ekspor Canva ' + (j.status === 'failed' ? 'gagal: ' + (j.error?.message || '') : 'terlalu lama, coba lagi'));
  const stamp = Date.now().toString(36), out = {};
  await Promise.all((j.urls || []).map(async (u, i) => {
    const n = pages[i];
    const dl = await fetch(u);
    if (!dl.ok) throw new Error('Unduh hasil Canva: HTTP ' + dl.status);
    const key = `planner/canva/${design}-p${n}-${stamp}.png`;
    const put = await fetch(r2Url('PUT', key, 300), { method: 'PUT', body: Buffer.from(await dl.arrayBuffer()),
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=31536000, immutable' } });
    if (!put.ok) throw new Error('Unggah ke R2: HTTP ' + put.status);
    out[n] = `/img/${key}`;
  }));
  return out;
}
async function exportPages(at, design, pages) {
  const job = (await canvaApi(at, '/exports', { method: 'POST', body: JSON.stringify({ design_id: design, format: { type: 'png', pages, export_quality: 'regular' } }) })).job;
  return finishExport(at, design, pages, job);
}

/* ---------- Sinkron otomatis (dipanggil pg_cron tiap 30 menit) ----------
   Hanya desain yang diedit sejak sinkron terakhir (atau halamannya berubah) yang diekspor ulang. */
async function rpc(fn, args) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  const t = await r.text();
  if (!r.ok) throw Object.assign(new Error('DB: ' + t.slice(0, 200)), { status: r.status });
  return t ? JSON.parse(t) : null;
}
export function pagesOf(s) {
  const out = [];
  (String(s || '1').match(/\d+\s*(?:[-–]\s*\d+)?/g) || []).forEach((p) => {
    const r = p.trim().match(/^(\d+)\s*(?:[-–]\s*(\d+))?$/); if (!r) return;
    const a = +r[1], b = r[2] ? +r[2] : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b) && out.length < 20; i++) out.push(i);
  });
  return out.length ? out : [1];
}
export function storyPagesOf(it) {
  if (String(it.page || '').trim()) return pagesOf(it.page);
  const m = [...String(it.brief || '').matchAll(/slide\s*(\d+)/gi)].map((x) => +x[1]);
  return m.length ? Array.from({ length: Math.min(Math.max(...m), 20) }, (_, i) => i + 1) : [1];
}
async function cronToken(key, acc) {
  if (acc.access && acc.exp > Date.now() + 60000) return acc.access;
  try {
    const t = await tokenCall({ grant_type: 'refresh_token', refresh_token: acc.refresh });
    Object.assign(acc, { refresh: t.refresh_token || acc.refresh, access: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000 });
    await rpc('canva_cron_kv', { k: key, kid: acc.id, kdata: seal({ refresh: acc.refresh, access: acc.access, exp: acc.exp, name: acc.name }) });
    return acc.access;
  } catch (e) { throw Object.assign(new Error('Koneksi Canva ' + (acc.name || '') + ' kedaluwarsa, hubungkan ulang'), { code: 'expired' }); }
}
const synced = (it, after = 0) => it.imgs && it.imgs.k === it.key && Array.isArray(it.imgs.u) && it.imgs.u.length && it.imgs.u.every(Boolean) && (it.imgs.at || 0) >= after;
export async function cronRun(key, budgetMs = 45000) {
  const t0 = Date.now();
  const ctx = await rpc('canva_cron_ctx', { k: key });
  const accs = (ctx.kv || []).map((x) => { try { return { id: x.id, ...unseal(x.data) }; } catch (_) { return null; } }).filter((a) => a && a.refresh);
  if (!accs.length) return { ok: true, skipped: 'Belum ada akun Canva yang terhubung' };
  const via = { ...(ctx.ws?.canvaVia || {}) }, seen = { ...(ctx.ws?.canvaSeen || {}) };
  const groups = {};
  for (const it of ctx.items || []) {
    const m = String(it.canva || '').match(/canva\.com\/design\/([A-Za-z0-9_-]+)/); if (!m) continue;
    const ps = it.kind === 'story' ? storyPagesOf(it) : pagesOf(it.page);
    (groups[m[1]] = groups[m[1]] || []).push({ ...it, ps, key: m[1] + '|' + ps.join(',') });
  }
  const missing = (d) => groups[d].filter((it) => !synced(it)).length;
  const designs = Object.keys(groups).sort((a, b) => missing(b) - missing(a) || (seen[a]?.c || 0) - (seen[b]?.c || 0));
  const ops = [], out = [];
  for (const d of designs) {
    if (Date.now() - t0 > budgetMs * 0.75) break;
    const items = groups[d], order = [...accs].sort((a, b) => (b.id === via[d]) - (a.id === via[d]));
    let at = null, acc = null, meta = null; const tried = [];
    for (const a of order) {
      try { at = await cronToken(key, a); meta = (await canvaApi(at, '/designs/' + d)).design; acc = a; break; }
      catch (e) { tried.push((a.name || 'akun') + ': ' + e.message); if (!(e.status === 403 || e.status === 404 || e.code === 'expired')) break; }
    }
    if (!meta) { seen[d] = { ...(seen[d] || {}), c: Date.now(), err: 'Tidak ada akun Canva terhubung yang bisa membuka desain ini. ' + tried.join('; ') }; ops.push({ p: ['canvaSeen', d], v: seen[d] }); out.push({ d, err: seen[d].err }); continue; }
    const upd = Number(meta.updated_at || 0) * 1000;
    const stale = items.filter((it) => !synced(it, upd));
    let n = 0, fail = '';
    if (stale.length) {
      const need = [...new Set(stale.flatMap((it) => it.ps))].sort((a, b) => a - b), got = {};
      for (let i = 0; i < need.length; i += 12) {
        if (Date.now() - t0 > budgetMs) { fail = 'Waktu habis, dilanjutkan di jadwal berikutnya'; break; }
        try { Object.assign(got, await exportPages(at, d, need.slice(i, i + 12))); } catch (e) { fail = e.message; break; }
      }
      const byT = {};
      for (const it of stale) { const u = it.ps.map((p) => got[p]); if (u.every(Boolean)) { (byT[it.tbl] = byT[it.tbl] || []).push({ id: it.id, patch: { canvaImgs: { k: it.key, u, at: Date.now() } }, base: {} }); n++; } }
      for (const tb in byT) await rpc('canva_cron_apply', { k: key, tbl: tb, rows: byT[tb] });
    }
    if (via[d] !== acc.id) { via[d] = acc.id; ops.push({ p: ['canvaVia', d], v: acc.id }); }
    seen[d] = { u: upd, c: Date.now(), ...(fail ? { err: fail } : {}) }; ops.push({ p: ['canvaSeen', d], v: seen[d] });
    out.push({ d, updated: n, ...(fail ? { fail } : {}) });
  }
  if (ops.length) await rpc('canva_cron_ws', { k: key, ops });
  return { ok: true, out };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const miss = ['CANVA_CLIENT_ID', 'CANVA_CLIENT_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'].filter((k) => !process.env[k]);
  const cronKey = req.headers['x-cron-key'];
  if (cronKey) {
    if (miss.length) return res.status(500).json({ error: miss.join(', ') + ' belum di-set' });
    try { return res.status(200).json(await cronRun(String(cronKey))); }
    catch (e) { return res.status(/forbidden/.test(e.message) ? 403 : 500).json({ error: e.message }); }
  }
  const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const user = await verifyMember(tok);
  if (!user) return res.status(401).json({ error: 'Sesi tidak valid, silakan masuk ulang' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  try {
    if (body.action === 'status') {
      if (miss.length) return res.status(200).json({ ready: false, connected: false, missing: miss });
      try {
        await migrateLegacy(tok, user);
        const all = await kvList(tok);
        const mine = all.find((a) => a.id === 'canva:' + user.id);
        return res.status(200).json({ ready: true, connected: !!mine?.refresh, name: mine?.name || '',
          accounts: all.filter((a) => a.refresh).map((a) => ({ name: a.name || 'Akun Canva', me: a.id === 'canva:' + user.id })) });
      } catch (e) { return res.status(200).json({ ready: true, connected: false, error: e.message }); }
    }
    if (miss.length) return res.status(500).json({ error: miss.join(', ') + ' belum di-set di Vercel Environment Variables' });

    if (body.action === 'start') {
      const verifier = b64u(randomBytes(48));
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const redirect = String(body.redirect || '');
      const state = seal({ v: verifier, t: Date.now(), r: redirect });
      const q = new URLSearchParams({ code_challenge: challenge, code_challenge_method: 'S256', scope: SCOPES, response_type: 'code',
        client_id: process.env.CANVA_CLIENT_ID, state, redirect_uri: redirect });
      return res.status(200).json({ url: 'https://www.canva.com/api/oauth/authorize?' + q.toString() });
    }
    if (body.action === 'exchange') {
      let s;
      try { s = unseal(body.state); } catch (_) { return res.status(400).json({ error: 'Sesi menghubungkan Canva tidak valid, ulangi dari awal' }); }
      if (Date.now() - s.t > 15 * 60000) return res.status(400).json({ error: 'Waktu menghubungkan Canva habis, ulangi dari awal' });
      const t = await tokenCall({ grant_type: 'authorization_code', code: String(body.code || ''), code_verifier: s.v, redirect_uri: s.r });
      let name = '';
      try { const me = await canvaApi(t.access_token, '/users/me/profile'); name = me?.profile?.display_name || ''; } catch (_) {}
      await kvSet(tok, 'canva:' + user.id, { refresh: t.refresh_token, access: t.access_token, exp: Date.now() + (t.expires_in || 3600) * 1000, name });
      return res.status(200).json({ ok: true, name });
    }
    if (body.action === 'disconnect') { await kvDel(tok, 'canva:' + user.id); return res.status(200).json({ ok: true }); }

    if (body.action === 'export') {
      const design = String(body.design || '');
      if (!/^[A-Za-z0-9_-]{6,40}$/.test(design)) return res.status(400).json({ error: 'ID desain Canva tidak valid' });
      const pages = [...new Set((body.pages || []).map(Number).filter((n) => n >= 1 && n <= 500))].sort((a, b) => a - b).slice(0, 12);
      if (!pages.length) return res.status(400).json({ error: 'Nomor halaman kosong' });
      /* Coba akun Canva milik pemanggil dulu, lalu akun lain yang terhubung; pakai yang bisa membuka desain ini */
      const all = (await kvList(tok)).filter((a) => a.refresh);
      if (!all.length) return res.status(409).json({ error: 'Belum ada akun Canva yang terhubung', code: 'not_connected' });
      const order = [...all].sort((a, b) => (b.id === body.prefer) - (a.id === body.prefer) || (b.id === 'canva:' + user.id) - (a.id === 'canva:' + user.id));
      let at = null, via = null, job = null; const tried = [];
      for (const acc of order) {
        try {
          at = await accessToken(tok, acc.id);
          job = (await canvaApi(at, '/exports', { method: 'POST', body: JSON.stringify({ design_id: design, format: { type: 'png', pages, export_quality: 'regular' } }) })).job;
          via = acc; break;
        } catch (e) {
          tried.push((acc.name || 'akun') + ': ' + e.message);
          if (!(e.status === 403 || e.status === 404 || e.code === 'expired')) throw e;
        }
      }
      if (!job) return res.status(403).json({ error: 'Tidak ada akun Canva terhubung yang bisa membuka desain ' + design + '. Hubungkan akun Canva pemilik desain, atau bagikan desainnya. (' + tried.join('; ') + ')' });
      const out = await finishExport(at, design, pages, job);
      return res.status(200).json({ pages: out, via: via.id, viaName: via.name || '' });
    }
    return res.status(400).json({ error: 'Aksi tidak dikenal' });
  } catch (e) {
    return res.status(e.code === 'not_connected' ? 409 : 500).json({ error: e.message || 'Terjadi kesalahan', code: e.code });
  }
}
