// api/jpg.js — ubah gambar planner (PNG/WebP/HEIC) jadi JPEG kualitas tinggi.
// Dipakai saat posting ke Instagram, karena API Instagram hanya menerima foto JPEG.
// Hanya untuk file di bucket WMK Planner (planner/...). Hasil di-cache lama oleh Vercel.
import { spawn } from 'node:child_process';
import { writeFile, readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import { createHmac, createHash } from 'node:crypto';

const R2_ACCOUNT_ID = '04ad05b30292b4c2602e8cffce812bb1';
const R2_BUCKET = 'wmk-designs';
const R2_HOST = `${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
export const config = { maxDuration: 30 };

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


function run(args) {
  return new Promise((ok, no) => { const p = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] }); let e = ''; p.stderr.on('data', (d) => (e = (e + d).slice(-800))); p.on('error', no); p.on('close', (c) => (c === 0 ? ok() : no(new Error(e)))); });
}

export default async function handler(req, res) {
  const src = String(new URL(req.url, 'http://x').searchParams.get('src') || '');
  if (!/^\/img\/planner\/[\w\/.-]+\.(png|webp|jpe?g|heic|gif|avif)$/i.test(src)) return res.status(400).send('src tidak valid');
  const dir = await mkdtemp(join(tmpdir(), 'j-'));
  try {
    const dl = await fetch(r2Url('GET', src.slice(5), 120));
    if (!dl.ok) return res.status(404).send('tidak ditemukan');
    const inp = join(dir, 'in'), out = join(dir, 'out.jpg');
    await writeFile(inp, Buffer.from(await dl.arrayBuffer()));
    await run(['-y', '-i', inp, '-frames:v', '1', '-vf', "scale='min(1440,iw)':-2,format=yuvj420p", '-q:v', '2', out]);
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
    return res.status(200).send(await readFile(out));
  } catch (e) {
    return res.status(500).send('gagal mengubah gambar');
  } finally { rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
