// Reemplazo chico de firebase-admin para el Worker de Cloudflare (firebase-admin no anda ahí).
// Tiene solo lo que usan api/grupo.js, api/cuenta.js y api/avisar.js, con los mismos nombres:
// wrangler.toml hace que sus "import … from 'firebase-admin/…'" lleguen acá, así esos archivos
// no cambian y siguen sirviendo igual en Vercel.
//
// Todo va por las APIs REST de Google, autenticado con la cuenta de servicio de Firebase Admin
// (el secreto FIREBASE_SERVICE_ACCOUNT): Firestore, Authentication, Cloud Messaging y App Check.
// Las firmas (tokens de acceso y de login) se hacen con WebCrypto.
// Con FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST usa los emuladores locales.

const env = k => (typeof process !== 'undefined' && process.env?.[k]) || '';
const emuFS = () => env('FIRESTORE_EMULATOR_HOST');
const emuAuth = () => env('FIREBASE_AUTH_EMULATOR_HOST');
const enEmulador = () => !!(emuFS() || emuAuth());

// ---------------- App y credenciales ----------------
const estado = { cuenta: null, proyecto: '' };
const apps = [];
export const cert = cuenta => ({ cuenta });
export function initializeApp(op = {}) {
  if (op.credential?.cuenta) {
    estado.cuenta = op.credential.cuenta;
    estado.proyecto = op.credential.cuenta.project_id;
  }
  estado.proyecto ||= op.projectId || env('GCLOUD_PROJECT');
  const app = { name: '[DEFAULT]' };
  apps.push(app);
  return app;
}
export const getApps = () => apps;
const P = () => estado.proyecto;

// ---------------- Base64 y JWT ----------------
const txt = new TextEncoder();
const b64u = bytes => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const desdeB64 = s => {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  s += '='.repeat((4 - s.length % 4) % 4);
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
};
const jsonB64u = s => JSON.parse(new TextDecoder().decode(desdeB64(s)));
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };

let claveFirma = null;
async function firmarJwt(payload) {
  if (!estado.cuenta?.private_key) throw new Error('Falta FIREBASE_SERVICE_ACCOUNT');
  claveFirma ||= crypto.subtle.importKey('pkcs8', desdeB64(estado.cuenta.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), RSA, false, ['sign']);
  const cuerpo = `${b64u(txt.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))}.${b64u(txt.encode(JSON.stringify(payload)))}`;
  return `${cuerpo}.${b64u(await crypto.subtle.sign(RSA, await claveFirma, txt.encode(cuerpo)))}`;
}

// Claves públicas de Google (para verificar tokens), guardadas mientras Google diga que valen.
const juegos = {};
async function clavePublica(url, kid) {
  let j = juegos[url];
  if (!j || j.vence < Date.now() || !j.claves[kid]) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`No se pudieron leer las claves de ${url}`);
    const edad = Number(/max-age=(\d+)/.exec(r.headers.get('cache-control') || '')?.[1] || 3600);
    const claves = {};
    for (const k of (await r.json()).keys || []) claves[k.kid] = crypto.subtle.importKey('jwk', k, RSA, false, ['verify']);
    j = juegos[url] = { claves, vence: Date.now() + edad * 1000 };
  }
  if (!j.claves[kid]) throw new Error('Clave desconocida');
  return j.claves[kid];
}

// Verifica firma RS256 y vencimiento. Devuelve el contenido del token. Exportada para las pruebas.
export async function verificarJwt(token, url, { sinFirma = false, buscarClave = clavePublica } = {}) {
  const partes = String(token || '').split('.');
  if (partes.length !== 3) throw new Error('Token mal formado');
  const cab = jsonB64u(partes[0]), pay = jsonB64u(partes[1]);
  if (!sinFirma) {
    if (cab.alg !== 'RS256' || !cab.kid) throw new Error('Algoritmo inválido');
    const ok = await crypto.subtle.verify(RSA, await buscarClave(url, cab.kid), desdeB64(partes[2]), txt.encode(`${partes[0]}.${partes[1]}`));
    if (!ok) throw new Error('Firma inválida');
  }
  const ahora = Date.now() / 1000;
  if (!(pay.exp > ahora)) throw new Error('Token vencido');
  if (pay.iat > ahora + 300) throw new Error('Token del futuro');
  return pay;
}

// ---------------- Acceso a las APIs de Google ----------------
const ALCANCES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/datastore',
  'https://www.googleapis.com/auth/identitytoolkit',
  'https://www.googleapis.com/auth/firebase.messaging',
].join(' ');
// Uno solo a la vez: si varios pedidos lo necesitan juntos, esperan el mismo.
let acceso = null, pidiendo = null;
function tokenAcceso() {
  if (acceso && acceso.vence > Date.now() + 60e3) return Promise.resolve(acceso.t);
  return pidiendo ||= pedirAcceso().finally(() => { pidiendo = null; });
}
async function pedirAcceso() {
  const ahora = Math.floor(Date.now() / 1000);
  const assertion = await firmarJwt({ iss: estado.cuenta.client_email, scope: ALCANCES, aud: 'https://oauth2.googleapis.com/token', iat: ahora, exp: ahora + 3600 });
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google no dio acceso: ' + (d.error_description || d.error || r.status));
  acceso = { t: d.access_token, vence: Date.now() + (d.expires_in || 3600) * 1000 };
  return acceso.t;
}

// Pedido a una API de Google. emulado = va al emulador local (que acepta "owner").
async function google(url, cuerpo, { metodo = 'POST', emulado = false } = {}) {
  const r = await fetch(url, {
    method: metodo,
    headers: { Authorization: 'Bearer ' + (emulado ? 'owner' : await tokenAcceso()), ...(cuerpo === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
  });
  const t = await r.text();
  let d = {};
  try { d = t ? JSON.parse(t) : {}; } catch { d = { error: { message: t } }; }
  if (!r.ok) {
    const e = new Error(d.error?.message || `HTTP ${r.status}`);
    Object.assign(e, { http: r.status, estado: d.error?.status, detalle: d.error });
    throw e;
  }
  return d;
}

// ---------------- Firestore ----------------
const raiz = () => `projects/${P()}/databases/(default)/documents`;
const base = () => `${emuFS() ? `http://${emuFS()}` : 'https://firestore.googleapis.com'}/v1/${raiz()}`;
const fs = (ruta, cuerpo, op = {}) => google(base() + ruta, cuerpo, { ...op, emulado: !!emuFS() });
const nombreDoc = ruta => `${raiz()}/${ruta}`;
const rutaDe = nombre => nombre.slice(raiz().length + 1);

class Transformacion { constructor(tipo, valor) { this.tipo = tipo; this.valor = valor; } }
class Borrar {}
const BORRAR = new Borrar();
export const FieldValue = {
  arrayUnion: (...v) => new Transformacion('appendMissingElements', v),
  arrayRemove: (...v) => new Transformacion('removeAllFromArray', v),
  increment: n => new Transformacion('increment', n),
  serverTimestamp: () => new Transformacion('setToServerValue', 'REQUEST_TIME'),
  delete: () => BORRAR,
};
export class FieldPath { constructor(...segmentos) { this.segmentos = segmentos.map(String); } }

const esMapa = v => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Transformacion) && !(v instanceof Borrar);
// Ruta de campo como la quiere la API: `con.comillas` si no es un nombre simple.
const rutaTexto = segs => segs.map(s => /^[A-Za-z_][A-Za-z_0-9]*$/.test(s) ? s : '`' + s.replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`').join('.');

function aValor(v) {
  if (v === null) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isSafeInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) return { arrayValue: { values: v.filter(x => x !== undefined).map(aValor) } };
  if (esMapa(v)) return { mapValue: { fields: aCampos(v) } };
  throw new Error('Valor que Firestore no guarda: ' + Object.prototype.toString.call(v));
}
const aCampos = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(v instanceof Transformacion) && !(v instanceof Borrar)).map(([k, v]) => [k, aValor(v)]));

function desdeValor(v) {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(desdeValor);
  if ('mapValue' in v) return desdeCampos(v.mapValue.fields || {});
  if ('referenceValue' in v) return v.referenceValue;
  if ('geoPointValue' in v) return v.geoPointValue;
  if ('bytesValue' in v) return v.bytesValue;
  return undefined;
}
const desdeCampos = f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, desdeValor(v)]));

// Saca las transformaciones (arrayUnion…) de adentro de un valor, con su ruta completa.
function juntarTransformaciones(v, segs, lista) {
  if (v instanceof Transformacion) lista.push({ segs, t: v });
  else if (esMapa(v)) for (const [k, x] of Object.entries(v)) juntarTransformaciones(x, [...segs, k], lista);
  return lista;
}
const aTransformacion = ({ segs, t }) => ({
  fieldPath: rutaTexto(segs),
  [t.tipo]: t.tipo === 'increment' ? aValor(t.valor) : t.tipo === 'setToServerValue' ? t.valor : { values: t.valor.map(aValor) },
});
// Las hojas de un objeto (para set con merge): cada campo que no es un mapa con contenido.
function hojas(v, segs = [], lista = []) {
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined || x instanceof Transformacion) continue;
    if (esMapa(x) && Object.keys(x).length) hojas(x, [...segs, k], lista);
    else lista.push([...segs, k]);
  }
  return lista;
}

function escrituraSet(ref, datos, op = {}) {
  const w = { update: { name: nombreDoc(ref.path), fields: aCampos(datos) } };
  if (op.merge) w.updateMask = { fieldPaths: hojas(datos).map(rutaTexto) };
  const tr = juntarTransformaciones(datos, [], []);
  if (tr.length) w.updateTransforms = tr.map(aTransformacion);
  return w;
}

// update({ 'a.b': 1 }) o update(ruta, valor, ruta, valor…): reemplaza esos campos y falla si el documento no existe.
function escrituraUpdate(ref, args) {
  const pares = args.length === 1 && esMapa(args[0])
    ? Object.entries(args[0]).map(([k, v]) => [k.split('.'), v])
    : Array.from({ length: args.length / 2 }, (_, i) => [args[2 * i] instanceof FieldPath ? args[2 * i].segmentos : String(args[2 * i]).split('.'), args[2 * i + 1]]);
  const datos = {}, mascara = [], transformaciones = [];
  for (const [segs, v] of pares) {
    if (v === undefined) continue;
    if (v instanceof Transformacion) { transformaciones.push({ segs, t: v }); continue; }
    mascara.push(rutaTexto(segs));
    if (v instanceof Borrar) continue;
    juntarTransformaciones(v, segs, transformaciones);
    let o = datos;
    segs.slice(0, -1).forEach(s => { o = esMapa(o[s]) ? o[s] : (o[s] = {}); });
    o[segs.at(-1)] = v;
  }
  const w = { update: { name: nombreDoc(ref.path), fields: aCampos(datos) }, updateMask: { fieldPaths: mascara }, currentDocument: { exists: true } };
  if (transformaciones.length) w.updateTransforms = transformaciones.map(aTransformacion);
  return w;
}

class DocSnap {
  constructor(ref, doc) { this.ref = ref; this.id = ref.id; this._doc = doc; this.exists = !!doc; }
  data() { return this._doc ? desdeCampos(this._doc.fields || {}) : undefined; }
  get(campo) { return campo.split('.').reduce((o, k) => o?.[k], this.data()); }
}

// Las lecturas sueltas que se piden juntas (Promise.all de varios .get()) salen en un solo pedido.
let cola = null;
function leerEnTanda(ref) {
  return new Promise((ok, mal) => {
    if (!cola) {
      cola = [];
      queueMicrotask(() => {
        const tanda = cola; cola = null;
        leerVarios(tanda.map(x => x.ref)).then(snaps => tanda.forEach((x, i) => x.ok(snaps[i])), e => tanda.forEach(x => x.mal(e)));
      });
    }
    cola.push({ ref, ok, mal });
  });
}
async function leerVarios(refs, transaction) {
  const unicos = [...new Set(refs.map(r => r.path))];
  const r = await fs(':batchGet', { documents: unicos.map(nombreDoc), ...(transaction ? { transaction } : {}) });
  const por = {};
  for (const x of Array.isArray(r) ? r : [r]) {
    if (x.found) por[rutaDe(x.found.name)] = x.found;
    else if (x.missing) por[rutaDe(x.missing)] = null;
  }
  return refs.map(ref => new DocSnap(ref, por[ref.path] || null));
}
const confirmar = (writes, transaction) => fs(':commit', { writes, ...(transaction ? { transaction } : {}) });

class DocRef {
  constructor(path) { this.path = path; this.id = path.split('/').pop(); }
  collection(nombre) { return new ColRef(`${this.path}/${nombre}`); }
  get() { return leerEnTanda(this); }
  set(datos, op) { return confirmar([escrituraSet(this, datos, op)]); }
  update(...args) { return confirmar([escrituraUpdate(this, args)]); }
  delete() { return confirmar([{ delete: nombreDoc(this.path) }]); }
}

const OPERADORES = { '==': 'EQUAL', '!=': 'NOT_EQUAL', '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL', 'array-contains': 'ARRAY_CONTAINS', in: 'IN', 'array-contains-any': 'ARRAY_CONTAINS_ANY', 'not-in': 'NOT_IN' };
class Query {
  constructor(path, filtros = [], tope = 0) { this.path = path; this.filtros = filtros; this.tope = tope; }
  where(campo, op, valor) {
    if (!OPERADORES[op]) throw new Error('Operador no soportado: ' + op);
    return new Query(this.path, [...this.filtros, [campo, op, valor]], this.tope);
  }
  limit(n) { return new Query(this.path, this.filtros, n); }
  async get() {
    const segs = this.path.split('/');
    const padre = segs.slice(0, -1).join('/');
    const filtros = this.filtros.map(([c, op, v]) => ({ fieldFilter: { field: { fieldPath: rutaTexto(c instanceof FieldPath ? c.segmentos : c.split('.')) }, op: OPERADORES[op], value: aValor(v) } }));
    const q = { from: [{ collectionId: segs.at(-1) }] };
    if (filtros.length === 1) q.where = filtros[0];
    else if (filtros.length) q.where = { compositeFilter: { op: 'AND', filters: filtros } };
    if (this.tope) q.limit = this.tope;
    const r = await fs(`${padre ? '/' + padre : ''}:runQuery`, { structuredQuery: q });
    const docs = (Array.isArray(r) ? r : [r]).filter(x => x.document).map(x => new DocSnap(new DocRef(rutaDe(x.document.name)), x.document));
    return { docs, size: docs.length, empty: !docs.length, forEach: f => docs.forEach(f) };
  }
}
class ColRef extends Query {
  constructor(path) { super(path); this.id = path.split('/').pop(); }
  doc(id) { return new DocRef(`${this.path}/${id}`); }
  // Todos los documentos, también los que solo tienen subcolecciones (como firebase-admin).
  async listDocuments() {
    const refs = [];
    let pageToken = '';
    do {
      const qs = new URLSearchParams({ 'mask.fieldPaths': '__name__', showMissing: 'true', pageSize: '1000', ...(pageToken ? { pageToken } : {}) });
      const r = await fs(`/${this.path}?${qs}`, undefined, { metodo: 'GET' });
      for (const d of r.documents || []) refs.push(new DocRef(rutaDe(d.name)));
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    return refs;
  }
}

const db = {
  doc: path => new DocRef(path),
  collection: path => new ColRef(path),
  batch() {
    const writes = [];
    const b = {
      set: (ref, datos, op) => (writes.push(escrituraSet(ref, datos, op)), b),
      update: (ref, ...args) => (writes.push(escrituraUpdate(ref, args)), b),
      delete: ref => (writes.push({ delete: nombreDoc(ref.path) }), b),
      commit: () => writes.length ? confirmar(writes) : Promise.resolve(),
    };
    return b;
  },
  // Igual que firebase-admin: si otro cambió lo mismo a la vez, se reintenta (hasta 5 veces).
  async runTransaction(fn) {
    for (let intento = 0; ; intento++) {
      const { transaction } = await fs(':beginTransaction', { options: { readWrite: {} } });
      const writes = [];
      const tx = {
        get: ref => leerVarios([ref], transaction).then(s => s[0]),
        set: (ref, datos, op) => (writes.push(escrituraSet(ref, datos, op)), tx),
        update: (ref, ...args) => (writes.push(escrituraUpdate(ref, args)), tx),
        delete: ref => (writes.push({ delete: nombreDoc(ref.path) }), tx),
      };
      let resultado;
      try {
        resultado = await fn(tx);
      } catch (e) {
        await fs(':rollback', { transaction }).catch(() => {});
        throw e;
      }
      try {
        await confirmar(writes, transaction);
        return resultado;
      } catch (e) {
        if (intento < 4 && (e.estado === 'ABORTED' || e.http === 409)) continue;
        throw e;
      }
    }
  },
};
export const getFirestore = () => db;

// ---------------- Authentication ----------------
const authBase = () => `${emuAuth() ? `http://${emuAuth()}/identitytoolkit.googleapis.com` : 'https://identitytoolkit.googleapis.com'}/v1/projects/${P()}`;
const ERRORES_AUTH = { USER_NOT_FOUND: 'auth/user-not-found', EMAIL_EXISTS: 'auth/email-already-exists', DUPLICATE_EMAIL: 'auth/email-already-exists', INVALID_EMAIL: 'auth/invalid-email', WEAK_PASSWORD: 'auth/invalid-password' };
async function idt(ruta, cuerpo) {
  try {
    return await google(authBase() + ruta, cuerpo, { emulado: !!emuAuth() });
  } catch (e) {
    const clave = Object.keys(ERRORES_AUTH).find(k => String(e.message).startsWith(k));
    if (clave) e.code = ERRORES_AUTH[clave];
    throw e;
  }
}
const registro = u => ({
  uid: u.localId,
  email: u.email,
  emailVerified: !!u.emailVerified,
  displayName: u.displayName,
  photoURL: u.photoUrl,
  disabled: !!u.disabled,
  providerData: (u.providerUserInfo || []).map(p => ({ providerId: p.providerId, uid: p.rawId, email: p.email, displayName: p.displayName, photoURL: p.photoUrl })),
});
async function buscar(cuerpo) {
  const u = (await idt('/accounts:lookup', cuerpo)).users?.[0];
  if (!u) throw Object.assign(new Error('No existe ese usuario'), { code: 'auth/user-not-found' });
  return registro(u);
}
const auth = {
  getUser: uid => buscar({ localId: [uid] }),
  getUserByEmail: email => buscar({ email: [email] }),
  async updateUser(uid, p) {
    const c = { localId: uid };
    if (p.email !== undefined) c.email = p.email;
    if (p.password !== undefined) c.password = p.password;
    if (p.displayName !== undefined) c.displayName = p.displayName;
    if (p.providerToLink) {
      const l = p.providerToLink;
      c.linkProviderUserInfo = { providerId: l.providerId, rawId: l.uid, email: l.email, displayName: l.displayName, photoUrl: l.photoURL };
    }
    await idt('/accounts:update', c);
    return buscar({ localId: [uid] });
  },
  deleteUser: uid => idt('/accounts:delete', { localId: uid }).then(() => {}),
  revokeRefreshTokens: uid => idt('/accounts:update', { localId: uid, validSince: String(Math.floor(Date.now() / 1000)) }).then(() => {}),
  createCustomToken(uid, claims) {
    const ahora = Math.floor(Date.now() / 1000), sa = estado.cuenta.client_email;
    return firmarJwt({ iss: sa, sub: sa, aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit', iat: ahora, exp: ahora + 3600, uid, ...(claims ? { claims } : {}) });
  },
  // Igual que firebase-admin: firma de Google, proyecto, emisor y vencimiento. En el emulador no hay firma.
  async verifyIdToken(token) {
    const pay = await verificarJwt(token, 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com', { sinFirma: !!emuAuth() });
    if (pay.aud !== P() || pay.iss !== `https://securetoken.google.com/${P()}`) throw new Error('Token de otro proyecto');
    if (typeof pay.sub !== 'string' || !pay.sub || pay.sub.length > 128) throw new Error('Token sin usuario');
    if (pay.auth_time > Date.now() / 1000 + 300) throw new Error('Token del futuro');
    return { ...pay, uid: pay.sub };
  },
};
export const getAuth = () => auth;

// ---------------- App Check ----------------
export const getAppCheck = () => ({
  async verifyToken(token) {
    const numero = env('FIREBASE_PROJECT_NUMBER');
    const pay = await verificarJwt(token, 'https://firebaseappcheck.googleapis.com/v1/jwks');
    const aud = [].concat(pay.aud || []);
    if (pay.iss !== `https://firebaseappcheck.googleapis.com/${numero}` || !(aud.includes(`projects/${numero}`) || aud.includes(`projects/${P()}`))) throw new Error('App Check de otro proyecto');
    return { appId: pay.sub, token: pay };
  },
});

// ---------------- Cloud Messaging ----------------
const CODIGOS_FCM = { UNREGISTERED: 'messaging/registration-token-not-registered', NOT_FOUND: 'messaging/registration-token-not-registered', INVALID_ARGUMENT: 'messaging/invalid-argument' };
export const getMessaging = () => ({
  // Un pedido por celular (la API de Google ya no manda varios juntos).
  async sendEachForMulticast({ tokens, ...mensaje }) {
    const responses = await Promise.all(tokens.map(async token => {
      if (enEmulador()) { console.log(`[notificación a ${token.slice(0, 12)}…] ${mensaje.webpush?.data?.titulo || ''}`); return { success: true }; }
      try {
        const r = await google(`https://fcm.googleapis.com/v1/projects/${P()}/messages:send`, { message: { token, ...mensaje } });
        return { success: true, messageId: r.name };
      } catch (e) {
        const det = (e.detalle?.details || []).find(d => d.errorCode)?.errorCode;
        return { success: false, error: { code: CODIGOS_FCM[det] || CODIGOS_FCM[e.estado] || 'messaging/unknown-error', message: e.message } };
      }
    }));
    const successCount = responses.filter(r => r.success).length;
    return { responses, successCount, failureCount: responses.length - successCount };
  },
});
