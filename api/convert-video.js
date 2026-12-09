// api/convert-video.js — Vercel serverless function (Node runtime) untuk WMK Planner.
// Mengubah video .mov (HEVC dari iPhone) menjadi MP4 H.264 supaya bisa diputar di Windows/Chrome.
// Kualitas dijaga: video H.264 hanya dibungkus ulang tanpa encode; HEVC di-encode ulang CRF 18, resolusi asli (maks 1080 lebar),
// sekalian membuat gambar sampul (poster) .jpg. Hasil disimpan di R2 (planner/conv/...).
// Butuh: package.json (ffmpeg-static) dan R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY di Vercel.

import { createHmac, createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';

const SUPABASE_URL = 'https://cmmgewcgxeffclwzdiow.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImNtbWdld2NneGVmZmNsd3pkaW93Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODc0NDkyOTMsImV4cCI6MjEwMzAyNTI5M30.d7VuqNHNPr1AbRZXGAuNWdV9HJ_pEgCAGsm8nOeyVsI';
const R2_ACCOUNT_ID = '04ad05b30292b4c2602e8cffce812bb1';
const R2_BUCKET = 'wmk-designs';
const R2_HOST = `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;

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

function run(args) {
  return new Promise((ok, no) => {
    const p = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    p.on('error', no);
    p.on('close', (c) => (c === 0 ? ok() : no(new Error('ffmpeg gagal: ' + err.split('\n').slice(-3).join(' ')))));
  });
}

function probe(file) {
  return new Promise((ok) => {
    const p = spawn(ffmpegPath, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => ok(err));
    p.on('error', () => ok(''));
  });
}

async function putR2(key, buf, type) {
  const r = await fetch(r2Url('PUT', key, 300), { method: 'PUT', body: buf, headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' } });
  if (!r.ok) throw new Error('unggah ke R2: HTTP ' + r.status);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY) return res.status(500).json({ error: 'Kunci R2 belum di-set di Vercel' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!(await verifyMember(token))) return res.status(401).json({ error: 'Sesi tidak valid, silakan masuk ulang' });
  const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  const src = String(body.url || '');
  if (!/^\/img\/planner\/[\w\/.-]+\.(mov|mp4|m4v|webm|avi|mkv|3gp)$/i.test(src)) return res.status(400).json({ error: 'Alamat video tidak valid' });
  const key = src.slice(5);
  const base = 'planner/conv2/' + createHash('sha1').update(key).digest('hex').slice(0, 20);
  const out = { video: `/img/${base}.mp4`, poster: `/img/${base}.jpg` };
  const dir = await mkdtemp(join(tmpdir(), 'v-'));
  try {
    const head = await fetch(r2Url('HEAD', base + '.mp4', 60), { method: 'HEAD' });
    if (head.ok) return res.status(200).json(out);
    const dl = await fetch(r2Url('GET', key, 120));
    if (!dl.ok) return res.status(404).json({ error: 'Video asli tidak ditemukan di R2 (HTTP ' + dl.status + ')' });
    const inp = join(dir, 'in'), mp4 = join(dir, 'out.mp4'), jpg = join(dir, 'poster.jpg');
    await writeFile(inp, Buffer.from(await dl.arrayBuffer()));
    const info = await probe(inp);
    const vcodec = (info.match(/Video: (\w+)/) || [])[1] || '';
    const hdr = /bt2020|smpte2084|arib-std-b67/.test(info);
    const audio = /Audio: /.test(info) ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an'];
    if (vcodec === 'h264' && !hdr) {
      // Sudah H.264: cukup ganti "bungkus" .mov -> .mp4, gambar tidak di-encode ulang (kualitas 100% sama)
      await run(['-y', '-i', inp, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'copy', ...audio, '-movflags', '+faststart', mp4]);
    } else {
      // HEVC (iPhone): encode ulang kualitas tinggi, resolusi asli (maks 1080 lebar = ukuran asli Instagram)
      const enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-profile:v', 'high', '-tag:v', 'avc1', ...audio, '-movflags', '+faststart'];
      const sc = "scale='min(1080,iw)':-2";
      const tone = `zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,${sc},format=yuv420p`;
      if (hdr) {
        // Video HDR iPhone: ubah ke warna standar supaya tidak pucat di layar biasa
        try { await run(['-y', '-i', inp, '-vf', tone, ...enc, mp4]); }
        catch (_) { await run(['-y', '-i', inp, '-vf', `${sc},format=yuv420p`, ...enc, mp4]); }
      } else {
        await run(['-y', '-i', inp, '-vf', `${sc},format=yuv420p`, ...enc, mp4]);
      }
    }
    await run(['-y', '-ss', '0.3', '-i', mp4, '-frames:v', '1', '-q:v', '2', jpg]);
    await putR2(base + '.mp4', await readFile(mp4), 'video/mp4');
    await putR2(base + '.jpg', await readFile(jpg), 'image/jpeg');
    return res.status(200).json(out);
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Terjadi kesalahan' });
  } finally {
    rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
