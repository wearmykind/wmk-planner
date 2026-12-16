// Cloudflare Pages: jalur cadangan /img/* diambil dari Worker wmk-media (R2), tidak lewat Vercel.
const MEDIA = 'https://wmk-media.wearmykind.workers.dev';

export async function onRequest({ request }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/img/, '');
  const headers = new Headers();
  for (const k of ['range', 'if-none-match', 'if-modified-since']) { const v = request.headers.get(k); if (v) headers.set(k, v); }
  return fetch(MEDIA + path, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers });
}
