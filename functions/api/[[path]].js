// Cloudflare Pages: semua /api/* diteruskan ke fungsi yang sudah ada di Vercel
// (upload, preview link, Canva, Instagram, Notion, convert video/JPEG).
// Browser tetap memanggil /api/... di alamat yang sama, jadi index.html tidak perlu diubah.
const VERCEL = 'https://wmk-planner.vercel.app';

export async function onRequest({ request }) {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.set('x-forwarded-host', url.host);
  const init = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = request.body;
  const r = await fetch(VERCEL + url.pathname + url.search, init);
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: new Headers(r.headers) });
}
