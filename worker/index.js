// Los servidores de Fulbo en un Worker de Cloudflare (plan gratis).
// Atiende /grupo, /cuenta y /avisar (también con /api/ adelante) usando las MISMAS funciones
// de api/*.js que corren en Vercel: acá solo se adapta el pedido y la respuesta al formato de
// Vercel/Express (req, res). Lo de firebase-admin lo reemplaza worker/firebase.js (ver wrangler.toml).
import grupo from '../api/grupo.js';
import cuenta from '../api/cuenta.js';
import avisar from '../api/avisar.js';

const RUTAS = { grupo, cuenta, avisar };

function respuesta() {
  let estado = 200, cuerpo = null;
  const headers = new Headers();
  const res = {
    status(n) { estado = n; return res; },
    setHeader(k, v) { headers.set(k, v); return res; },
    json(o) { headers.set('Content-Type', 'application/json; charset=utf-8'); cuerpo = JSON.stringify(o); return res; },
    send(t) { cuerpo = t; return res; },
    end(t) { if (t !== undefined) cuerpo = t; return res; },
    armar: () => new Response([101, 204, 205, 304].includes(estado) ? null : cuerpo, { status: estado, headers }),
  };
  return res;
}

export default {
  async fetch(request, env) {
    // Las variables y secretos del Worker (FIREBASE_SERVICE_ACCOUNT, RESEND_API_KEY…) como en Node.
    for (const [k, v] of Object.entries(env)) if (typeof v === 'string') process.env[k] = v;
    const ruta = new URL(request.url).pathname.replace(/^\/(api\/)?/, '').replace(/\/$/, '');
    const manejar = RUTAS[ruta];
    if (!manejar) return new Response('Fulbo ⚽', { status: 404 });
    const headers = {};
    for (const [k, v] of request.headers) headers[k.toLowerCase()] = v;
    // La IP real la pone Cloudflare (no se puede falsificar). La usa el límite de pedidos de cuenta.js.
    headers['x-forwarded-for'] = request.headers.get('cf-connecting-ip') || '';
    let body;
    if (request.method === 'POST') {
      const t = await request.text();
      try { body = t ? JSON.parse(t) : {}; } catch { body = t; }
    }
    const res = respuesta();
    await manejar({ method: request.method, headers, body, socket: {} }, res);
    return res.armar();
  },
};
