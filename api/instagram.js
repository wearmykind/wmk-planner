// api/instagram.js — Vercel serverless function untuk WMK Planner.
// Menghubungkan akun Instagram (Instagram API with Instagram Login) milik Owner.
// Token panjang (60 hari) disimpan di tabel owner_settings Supabase (hanya Owner yang bisa baca);
// posting & jadwal dijalankan oleh Supabase Edge Function "instagram".
//
// WAJIB di-set di Vercel > Environment Variables:
//   IG_APP_ID, IG_APP_SECRET — dari Meta for Developers (Instagram app ID & secret)
import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const SUPABASE_URL = 'https://cmmgewcgxeffclwzdiow.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNtbWdld2NneGVmZmNsd3pkaW93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc0NDkyOTMsImV4cCI6MjEwMzAyNTI5M30.d7VuqNHNPr1AbRZXGAuNWdV9HJ_pEgCAGsm8nOeyVsI';
const REDIRECT = 'https://wmk-planner.vercel.app/ig-callback';
const SCOPES = 'instagram_business_basic,instagram_business_content_publish';

const KEY = () => createHash('sha256').update('wmk-ig:' + process.env.IG_APP_SECRET).digest();
function seal(o) { const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', KEY(), iv); const d = Buffer.concat([c.update(JSON.stringify(o), 'utf8'), c.final()]); return Buffer.concat([iv, c.getAuthTag(), d]).toString('base64url'); }
function unseal(s) { const r = Buffer.from(String(s), 'base64url'); const d = createDecipheriv('aes-256-gcm', KEY(), r.subarray(0, 12)); d.setAuthTag(r.subarray(12, 28)); return JSON.parse(Buffer.concat([d.update(r.subarray(28)), d.final()]).toString()); }

async function ownerOf(tok) {
  const u = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${tok}` } });
  const user = await u.json().catch(() => null);
  if (!u.ok || !user?.id) return null;
  const p = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=role`, { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${tok}` } });
  const rows = await p.json().catch(() => []);
  return rows?.[0]?.role === 'owner' ? user : null;
}
async function saveSetting(tok, data) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/owner_settings`, { method: 'POST',
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ id: 'instagram', data, updated_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error('Gagal menyimpan koneksi Instagram');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.IG_APP_ID || !process.env.IG_APP_SECRET) return res.status(500).json({ error: 'IG_APP_ID / IG_APP_SECRET belum di-set di Vercel Environment Variables' });
  const tok = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!(await ownerOf(tok))) return res.status(403).json({ error: 'Hanya Owner yang bisa menghubungkan Instagram' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  try {
    if (body.action === 'start') {
      const q = new URLSearchParams({ client_id: process.env.IG_APP_ID, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPES, state: seal({ t: Date.now() }), enable_fb_login: '0', force_authentication: '1' });
      return res.status(200).json({ url: 'https://www.instagram.com/oauth/authorize?' + q.toString() });
    }
    if (body.action === 'exchange') {
      let s; try { s = unseal(body.state); } catch (_) { return res.status(400).json({ error: 'Sesi menghubungkan Instagram tidak valid, ulangi' }); }
      if (Date.now() - s.t > 15 * 60000) return res.status(400).json({ error: 'Waktu menghubungkan habis, ulangi' });
      const form = new URLSearchParams({ client_id: process.env.IG_APP_ID, client_secret: process.env.IG_APP_SECRET, grant_type: 'authorization_code', redirect_uri: REDIRECT, code: String(body.code || '').replace(/#_$/, '') });
      const r1 = await fetch('https://api.instagram.com/oauth/access_token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() });
      const j1 = await r1.json().catch(() => ({}));
      if (!r1.ok || !j1.access_token) return res.status(400).json({ error: 'Instagram: ' + (j1.error_message || j1.error?.message || 'gagal menukar kode') });
      const r2 = await fetch(`https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(process.env.IG_APP_SECRET)}&access_token=${encodeURIComponent(j1.access_token)}`);
      const j2 = await r2.json().catch(() => ({}));
      if (!r2.ok || !j2.access_token) return res.status(400).json({ error: 'Instagram: ' + (j2.error?.message || 'gagal membuat token panjang') });
      const r3 = await fetch(`https://graph.instagram.com/v22.0/me?fields=user_id,username,account_type&access_token=${encodeURIComponent(j2.access_token)}`);
      const me = await r3.json().catch(() => ({}));
      await saveSetting(tok, { token: j2.access_token, exp: Date.now() + (j2.expires_in || 5184000) * 1000, user_id: String(me.user_id || j1.user_id || ''), username: me.username || '', account_type: me.account_type || '' });
      return res.status(200).json({ ok: true, username: me.username || '', account_type: me.account_type || '' });
    }
    return res.status(400).json({ error: 'Aksi tidak dikenal' });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Terjadi kesalahan' });
  }
}
