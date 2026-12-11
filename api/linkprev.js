// api/linkprev.js — ambil gambar preview (og:image) dari sebuah link untuk WMK Planner.
// Dipakai kolom "Link": Pinterest, CapCut, Canva, Instagram, iCloud, Google Drive, dll.
// Hasilnya disimpan di data konten, jadi tiap link hanya diambil sekali.
//
// GET /api/linkprev?url=https://...   ->  { image, title }

const UA = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const MAX = 600 * 1024;

function pick(html, re) {
  const m = html.match(re);
  return m ? m[1].replace(/&amp;/g, '&').trim() : '';
}
function meta(html, name) {
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']+)["']`, 'i');
  const b = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${name}["']`, 'i');
  return pick(html, a) || pick(html, b);
}

export default async function handler(req, res) {
  const url = String(req.query.url || '').trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Link tidak valid' });
  try {
    const host = new URL(url).hostname;
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return res.status(400).json({ error: 'Link tidak valid' });
  } catch (_) { return res.status(400).json({ error: 'Link tidak valid' }); }

  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ctl.signal, headers: { 'User-Agent': UA, 'Accept': 'text/html,image/*;q=0.9,*/*;q=0.8', 'Accept-Language': 'id,en;q=0.8' } });
    const type = r.headers.get('content-type') || '';
    res.setHeader('Cache-Control', 'public, s-maxage=86400, max-age=3600');
    if (type.startsWith('image/')) return res.status(200).json({ image: r.url, title: '' });
    // baca maksimal ~600 KB, cukup untuk bagian <head>
    const reader = r.body.getReader();
    let html = '', size = 0;
    while (size < MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      html += new TextDecoder().decode(value);
      if (/<\/head>/i.test(html)) break;
    }
    try { reader.cancel(); } catch (_) {}
    let image = meta(html, 'og:image:secure_url') || meta(html, 'og:image') || meta(html, 'twitter:image') || meta(html, 'twitter:image:src') ||
      pick(html, /<link[^>]+rel=["']image_src["'][^>]*href=["']([^"']+)["']/i);
    if (image) { try { image = new URL(image, r.url).href; } catch (_) { image = ''; } }
    const title = meta(html, 'og:title') || pick(html, /<title[^>]*>([^<]{0,200})<\/title>/i);
    return res.status(200).json({ image, title });
  } catch (e) {
    return res.status(200).json({ image: '', title: '', error: 'Tidak bisa membuka link' });
  } finally {
    clearTimeout(to);
  }
}
