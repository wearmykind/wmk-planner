// api/linkprev.js — ambil gambar preview dari sebuah link untuk WMK Planner (kolom "Link").
// Urutan cara: oEmbed resmi (Pinterest, TikTok, YouTube, Vimeo, dll) -> og:image di halaman
// (dicoba dengan beberapa "pembaca link") -> oEmbed yang disebut di halaman.
// Hasilnya disimpan di data konten, jadi tiap link hanya diambil sekali.
//
// GET /api/linkprev?url=https://...   ->  { image, title }

const UAS = [
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  'Mozilla/5.0 (compatible; Twitterbot/1.0)',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
];
const MAX = 800 * 1024;

const OEMBED = [
  [/(^|\.)pinterest\.[a-z.]+$|(^|\.)pin\.it$/, u => `https://www.pinterest.com/oembed.json?url=${encodeURIComponent(u)}`],
  [/(^|\.)tiktok\.com$/, u => `https://www.tiktok.com/oembed?url=${encodeURIComponent(u)}`],
  [/(^|\.)(youtube\.com|youtu\.be)$/, u => `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(u)}`],
  [/(^|\.)vimeo\.com$/, u => `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(u)}`],
  [/(^|\.)flickr\.com$|(^|\.)flic\.kr$/, u => `https://www.flickr.com/services/oembed/?format=json&url=${encodeURIComponent(u)}`],
];

function pick(html, re) { const m = html.match(re); return m ? m[1].replace(/&amp;/g, '&').trim() : ''; }
function meta(html, name) {
  const a = new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${name}["'][^>]*content=["']([^"']+)["']`, 'i');
  const b = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name|itemprop)=["']${name}["']`, 'i');
  return pick(html, a) || pick(html, b);
}
async function get(url, ua, ms = 7000) {
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { redirect: 'follow', signal: ctl.signal, headers: { 'User-Agent': ua, 'Accept': 'text/html,application/json,image/*;q=0.9,*/*;q=0.8', 'Accept-Language': 'id,en;q=0.8' } }); }
  finally { clearTimeout(to); }
}
async function oembed(url) {
  try { const r = await get(url, UAS[2]); if (!r.ok) return null; const o = await r.json(); const image = o.thumbnail_url || o.url || ''; return image ? { image, title: o.title || '' } : null; } catch (_) { return null; }
}
async function readHead(r) {
  const reader = r.body.getReader(); let html = '', size = 0; const dec = new TextDecoder();
  while (size < MAX) { const { done, value } = await reader.read(); if (done) break; size += value.length; html += dec.decode(value, { stream: true }); if (/<\/head>/i.test(html)) break; }
  try { reader.cancel(); } catch (_) {}
  return html;
}

export default async function handler(req, res) {
  const url = String(req.query.url || '').trim();
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch (_) { return res.status(400).json({ error: 'Link tidak valid' }); }
  if (!/^https?:\/\//i.test(url) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return res.status(400).json({ error: 'Link tidak valid' });
  res.setHeader('Cache-Control', 'no-store'); // jangan simpan hasil kosong di cache browser
  // Mode gambar (?img=1): langsung arahkan ke gambar preview, dipakai sebagai <img src> di grid.
  const asImg = !!req.query.img;
  const send = (o) => {
    if (!asImg) return res.status(200).json(o);
    if (o && o.image) { res.setHeader('Cache-Control', 'public, max-age=21600, s-maxage=21600'); return res.redirect(302, o.image); }
    res.setHeader('Cache-Control', 'public, max-age=600'); return res.status(404).end();
  };

  // 0) Mode resolve: ikuti redirect link pendek (mis. canva.link) dan kembalikan alamat akhirnya
  if (req.query.resolve) {
    try {
      const r = await get(url, UAS[2]);
      let final = r.url || '';
      if (!/canva\.com\/design\//.test(final)) { const html = await readHead(r); const m = html.match(/https?:\/\/www\.canva\.com\/design\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+[^"'\s<]*/); if (m) final = m[0]; }
      return res.status(200).json({ final });
    } catch (_) { return res.status(200).json({ final: '' }); }
  }

  // 1) oEmbed resmi
  for (const [re, mk] of OEMBED) {
    if (re.test(host)) { const o = await oembed(mk(url)); if (o) return send(o); }
  }
  // 1b) Instagram: alamat .../media/?size=l langsung mengarah ke gambar cover asli
  const ig = url.match(/^https?:\/\/(?:www\.)?instagram\.com\/(?:[\w.]+\/)?(p|reel|reels|tv)\/([\w-]+)/i);
  if (ig) {
    try { const r = await get(`https://www.instagram.com/${ig[1] === 'reels' ? 'reel' : ig[1]}/${ig[2]}/media/?size=l`, UAS[2]); const t = r.headers.get('content-type') || '';
      if (r.ok && t.startsWith('image/') && /cdninstagram\.com|fbcdn\.net/i.test(r.url)) return send({ image: r.url, title: '' }); } catch (_) {}
  }
  // 2) og:image di halaman, coba beberapa pembaca link
  let title = '';
  for (const ua of UAS) {
    try {
      const r = await get(url, ua);
      const type = r.headers.get('content-type') || '';
      if (type.startsWith('image/')) return send({ image: r.url, title: '' });
      const html = await readHead(r);
      title = title || meta(html, 'og:title') || pick(html, /<title[^>]*>([^<]{0,200})<\/title>/i);
      let image = meta(html, 'og:image:secure_url') || meta(html, 'og:image') || meta(html, 'twitter:image') || meta(html, 'twitter:image:src') || meta(html, 'image') ||
        pick(html, /<link[^>]+rel=["']image_src["'][^>]*href=["']([^"']+)["']/i);
      if (image) { try { image = new URL(image, r.url).href; } catch (_) { image = ''; } }
      if (image) return send({ image, title });
      // 3) oEmbed yang disebut di halaman
      const oe = pick(html, /<link[^>]+type=["']application\/json\+oembed["'][^>]*href=["']([^"']+)["']/i) || pick(html, /<link[^>]+href=["']([^"']+)["'][^>]*type=["']application\/json\+oembed["']/i);
      if (oe) { const o = await oembed(new URL(oe, r.url).href); if (o) return send(o); }
    } catch (_) {}
  }
  return send({ image: '', title });
}
