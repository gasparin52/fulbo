// Función de Vercel para lo del grupo que no puede hacer el navegador solo:
// - Votos secretos: cada voto lo guarda el servidor y recalcula los promedios en
//   grupos/{gid}/calc/notas (lo leen todos). Los votos sueltos los ve solo quien votó.
// - Entrar con el link: queda pendiente hasta que un admin lo acepte (grupos/{gid}/pendientes/{uid}).
// - Expulsar: el admin lo saca con un motivo; al expulsado se le avisa (privado/{uid}.expulsiones)
//   y puede pedir volver contando por qué.
//
// Usa la misma variable FIREBASE_SERVICE_ACCOUNT que las otras funciones.
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue, FieldPath } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getAppCheck } from 'firebase-admin/app-check';

const ORIGENES = ['https://fulbo5.com', 'https://www.fulbo5.com', 'https://gasparin52.github.io', 'https://fulbo-one.vercel.app', 'https://fulbo-5d6f5.web.app', 'https://fulbo-5d6f5.firebaseapp.com', 'http://localhost:8791'];
const STATS = ['velocidad', 'tecnica', 'pase', 'remate', 'defensa', 'fisico', 'arquero'];
const CAMPO = STATS.slice(0, 6);
// Igual que HATER de index.html.
const HATER = { minVotos: 3, maxPromedio: 3, maxDiferencia: -2.5 };

class ErrorApi extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

let auth, db;
function iniciar() {
  if (auth) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new ErrorApi(500, 'Falta la variable FIREBASE_SERVICE_ACCOUNT en Vercel');
  const cuenta = JSON.parse(raw);
  if (typeof cuenta.private_key === 'string') cuenta.private_key = cuenta.private_key.replace(/\\n/g, '\n');
  if (!getApps().length) initializeApp({ credential: cert(cuenta) });
  auth = getAuth();
  db = getFirestore();
}

// Con EXIGIR_APPCHECK=1 en Vercel, solo responde a la página de verdad (no a programas).
async function chequearAppCheck(req) {
  if (process.env.EXIGIR_APPCHECK !== '1') return;
  const t = req.headers['x-firebase-appcheck'];
  if (!t) throw new ErrorApi(401, 'Falta la verificación anti-bots. Recargá la página.');
  await getAppCheck().verifyToken(t).catch(() => { throw new ErrorApi(401, 'Verificación anti-bots inválida. Recargá la página.'); });
}

const esMiembro = async (gid, uid) => (await db.doc(`grupos/${gid}/miembros/${uid}`).get()).exists;
const datosFicha = p => ({ usuario: p.usuario, edad: p.edad, posicion: p.posicion, foto: p.foto || '', lesionado: !!p.lesionado, cuadro: p.cuadro || '' });

// ---- Votos ----
// Recalcula todo desde los votos guardados: promedios por jugador, cuántos calificó
// cada uno (🧐 Scout) y quiénes son 😈 hater. Solo cuentan los votos de miembros actuales.
async function recalcular(gid) {
  const g = (await db.doc(`grupos/${gid}`).get()).data() || {};
  const miembros = new Set((await db.collection(`grupos/${gid}/miembros`).listDocuments()).map(d => d.id));
  const existe = id => miembros.has(id) || !!g.invitados?.[id];
  const porTarget = {};
  const votados = {};
  for (const d of (await db.collection(`grupos/${gid}/votos`).get()).docs) {
    const v = d.data();
    if (!miembros.has(v.voter) || !existe(v.target)) continue;
    (porTarget[v.target] ||= {})[v.voter] = v.stats;
    votados[v.voter] = (votados[v.voter] || 0) + 1;
  }
  const notas = {};
  for (const [t, vs] of Object.entries(porTarget)) {
    const lista = Object.values(vs);
    notas[t] = { n: lista.length, prom: Object.fromEntries(STATS.map(k => [k, lista.reduce((s, x) => s + (x[k] || 0), 0) / lista.length])) };
  }
  // Hater: igual que la cuenta que hacía index.html.
  const prom = s => CAMPO.reduce((t, k) => t + (s[k] || 0), 0) / CAMPO.length;
  const por = {};
  for (const vs of Object.values(porTarget)) {
    const voters = Object.keys(vs);
    for (const v of voters) {
      const otros = voters.filter(o => o !== v);
      (por[v] ||= []).push({ mio: prom(vs[v]), otros: otros.length ? otros.reduce((t, o) => t + prom(vs[o]), 0) / otros.length : null });
    }
  }
  const haters = [];
  for (const [v, xs] of Object.entries(por)) {
    if (xs.length < HATER.minVotos) continue;
    const media = xs.reduce((t, x) => t + x.mio, 0) / xs.length;
    const comp = xs.filter(x => x.otros !== null);
    const dif = comp.length >= HATER.minVotos ? comp.reduce((t, x) => t + x.mio - x.otros, 0) / comp.length : 0;
    if (media <= HATER.maxPromedio || dif <= HATER.maxDiferencia) haters.push(v);
  }
  await db.doc(`grupos/${gid}/calc/notas`).set({ notas, votados, haters, ts: Date.now() });
}

async function votar({ gid, target, stats }, uid) {
  if (typeof target !== 'string' || target === uid) throw new ErrorApi(400, 'No te podés calificar a vos mismo');
  if (!stats || Object.keys(stats).length !== STATS.length || !STATS.every(k => Number.isInteger(stats[k]) && stats[k] >= 1 && stats[k] <= 10)) throw new ErrorApi(400, 'Calificación inválida');
  const g = (await db.doc(`grupos/${gid}`).get()).data() || {};
  if (!(await esMiembro(gid, target)) && !g.invitados?.[target]) throw new ErrorApi(400, 'Ese jugador no está en el grupo');
  await db.doc(`grupos/${gid}/votos/${uid}_${target}`).set({ voter: uid, target, stats: Object.fromEntries(STATS.map(k => [k, stats[k]])), ts: Date.now() });
  await recalcular(gid);
  return { ok: true };
}

// ---- Entrar al grupo ----
async function avisarAdmins(gid, g, titulo, texto) {
  const docs = await Promise.all((g.admins || []).map(u => db.doc(`grupos/${gid}/push/${u}`).get()));
  const tokens = docs.flatMap(d => d.data()?.tokens || []);
  if (!tokens.length) return;
  await getMessaging().sendEachForMulticast({ tokens, webpush: { data: { titulo, texto, link: 'https://fulbo5.com/', tag: 'solicitud' } } }).catch(e => console.error(e));
}

// Entró alguien nuevo: a los demás del grupo (menos el admin que lo aceptó) les llega
// el aviso para que lo califiquen, así los equipos salen parejos.
async function avisarNuevo(gid, g, nuevo, admin, nombre) {
  const ids = (await db.collection(`grupos/${gid}/miembros`).listDocuments()).map(d => d.id).filter(u => u !== nuevo && u !== admin);
  const docs = await Promise.all(ids.map(u => db.doc(`grupos/${gid}/push/${u}`).get()));
  const tokens = docs.flatMap(d => d.data()?.tokens || []);
  if (!tokens.length) return;
  await getMessaging().sendEachForMulticast({
    tokens,
    webpush: { data: { titulo: `🆕 ${nombre} entró a ${g.nombre || 'el grupo'}`, texto: 'Calificalo en Jugadores así los equipos salen parejos.', link: 'https://fulbo5.com/', tag: 'nuevo' } },
  }).catch(e => console.error(e));
}

// Link del partido (#/p/{previa}): de qué grupo es lo dice previas/{previa}/dueno/grupo, que no lee nadie desde la página.
async function grupoDePrevia(previa) {
  if (typeof previa !== 'string' || !/^[a-z0-9]{16,40}$/.test(previa)) return null;
  const gid = (await db.doc(`previas/${previa}/dueno/grupo`).get()).data()?.gid;
  return typeof gid === 'string' ? gid : null;
}

async function unirse({ gid, codigo, previa }, uid) {
  const gref = db.doc(`grupos/${gid}`), uref = db.doc(`usuarios/${uid}`);
  const [gs, us] = await Promise.all([gref.get(), uref.get()]);
  const g = gs.data();
  const valido = previa ? g?.previa === previa : typeof codigo === 'string' && codigo === g?.codigo;
  if (!g || !valido) throw new ErrorApi(403, 'El link de invitación no es válido o ya lo cambiaron. Pedile uno nuevo al admin.');
  if ((g.baneados || []).includes(uid)) throw new ErrorApi(403, 'Te expulsaron de este grupo. Si querés volver, pedilo desde el Inicio de Fulbo contando por qué.');
  const p = us.data();
  if (!p) throw new ErrorApi(400, 'Primero completá tu ficha');
  const grupo = { id: gid, nombre: g.nombre || '' };
  if (await esMiembro(gid, uid)) return { estado: 'miembro', ...grupo };
  // Con el link nadie entra directo: siempre queda pendiente hasta que un admin lo acepta
  // (así un link filtrado no sirve para meter cuentas en el grupo).
  // Si ya lo había pedido, no se le vuelve a avisar al admin.
  if ((await db.doc(`grupos/${gid}/pendientes/${uid}`).get()).exists) return { estado: 'pendiente', ...grupo };
  await db.doc(`grupos/${gid}/pendientes/${uid}`).set({ ...datosFicha(p), ts: Date.now() });
  await uref.update({ pendientes: FieldValue.arrayUnion(grupo) });
  await avisarAdmins(gid, g, `🙋 ${p.usuario} quiere entrar`, `Al grupo ${g.nombre}. Aceptalo o rechazalo desde la app.`);
  return { estado: 'pendiente', ...grupo };
}

async function decidir({ gid, id, aceptar }, uid) {
  const gref = db.doc(`grupos/${gid}`);
  const g = (await gref.get()).data() || {};
  if (!(g.admins || []).includes(uid)) throw new ErrorApi(403, 'Solo un admin');
  const pref = db.doc(`grupos/${gid}/pendientes/${id}`), uref = db.doc(`usuarios/${id}`);
  const [ps, us] = await Promise.all([pref.get(), uref.get()]);
  if (!ps.exists) return { ok: true };
  const pendiente = (us.data()?.pendientes || []).filter(x => x.id === gid);
  const baneado = (g.baneados || []).includes(id), vuelve = baneado && ps.data().volver === true;
  if (aceptar && us.exists && (!baneado || vuelve)) {
    if (vuelve) {
      await gref.update({ baneados: FieldValue.arrayRemove(id) });
      await db.doc(`privado/${id}`).update(new FieldPath('expulsiones', gid), FieldValue.delete()).catch(() => {});
    }
    await db.doc(`grupos/${gid}/miembros/${id}`).set({ ...datosFicha(us.data()), codigo: g.codigo, unido: Date.now() });
    await uref.update({ grupos: FieldValue.arrayUnion({ id: gid, nombre: g.nombre || '' }), ...(pendiente.length ? { pendientes: FieldValue.arrayRemove(...pendiente) } : {}) });
    if (!vuelve) await avisarNuevo(gid, g, id, uid, us.data().usuario || 'Alguien').catch(e => console.error(e));
  } else if (us.exists && pendiente.length) {
    await uref.update({ pendientes: FieldValue.arrayRemove(...pendiente) });
  }
  await pref.delete();
  return { ok: true };
}

// ---- Expulsar y pedir volver ----
const DIA = 864e5;
const textoLibre = t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 200);

async function avisarA(gid, uid, titulo, texto) {
  const tokens = (await db.doc(`grupos/${gid}/push/${uid}`).get()).data()?.tokens || [];
  if (!tokens.length) return;
  await getMessaging().sendEachForMulticast({ tokens, webpush: { data: { titulo, texto, link: 'https://fulbo5.com/', tag: 'expulsion' } } }).catch(e => console.error(e));
}

async function expulsar({ gid, id, motivo }, uid) {
  const gref = db.doc(`grupos/${gid}`);
  const g = (await gref.get()).data() || {};
  if (!(g.admins || []).includes(uid)) throw new ErrorApi(403, 'Solo un admin puede expulsar');
  if (typeof id !== 'string' || !id || id === uid) throw new ErrorApi(400, 'No te podés expulsar a vos mismo');
  if (!(await esMiembro(gid, id))) throw new ErrorApi(400, 'Ese jugador ya no está en el grupo');
  motivo = textoLibre(motivo);
  await gref.update(
    'anotados', FieldValue.arrayRemove(id), 'admins', FieldValue.arrayRemove(id), 'armadores', FieldValue.arrayRemove(id),
    'publico', FieldValue.arrayRemove(id), 'baneados', FieldValue.arrayUnion(id), new FieldPath('solicitudes', id), FieldValue.delete(),
  );
  await db.doc(`grupos/${gid}/miembros/${id}`).delete();
  const uref = db.doc(`usuarios/${id}`);
  const grupos = (await uref.get()).data()?.grupos;
  if (Array.isArray(grupos)) await uref.update({ grupos: grupos.filter(x => x?.id !== gid) });
  await db.doc(`privado/${id}`).set({ expulsiones: { [gid]: { nombre: g.nombre || '', motivo, ts: Date.now() } } }, { merge: true });
  await avisarA(gid, id, `🚫 Te expulsaron de ${g.nombre || 'un grupo'}`, motivo ? `Motivo: ${motivo}` : 'Si querés volver, pedilo desde el Inicio de Fulbo.');
  await db.doc(`grupos/${gid}/push/${id}`).delete();  // no le llegan más avisos del grupo
  await recalcular(gid);  // sus votos dejan de contar
  return { ok: true };
}

async function pedirVolver({ gid, porque }, uid) {
  const g = (await db.doc(`grupos/${gid}`).get()).data();
  const pref = db.doc(`privado/${uid}`);
  const ex = (await pref.get()).data()?.expulsiones?.[gid];
  if (!g || !(g.baneados || []).includes(uid) || !ex) throw new ErrorApi(403, 'No podés pedir volver a este grupo');
  porque = textoLibre(porque);
  if (porque.length < 3) throw new ErrorApi(400, 'Contá por qué querés volver');
  if (ex.pedido && Date.now() - ex.pedido < 7 * DIA) throw new ErrorApi(429, 'Ya pediste volver. Esperá la respuesta del admin (si te dicen que no, podés volver a pedirlo en una semana).');
  const p = (await db.doc(`usuarios/${uid}`).get()).data();
  if (!p) throw new ErrorApi(400, 'Primero completá tu ficha');
  await db.doc(`grupos/${gid}/pendientes/${uid}`).set({ ...datosFicha(p), ts: Date.now(), volver: true, porque, motivo: ex.motivo || '' });
  await pref.update(new FieldPath('expulsiones', gid, 'pedido'), Date.now());
  await db.doc(`usuarios/${uid}`).update({ pendientes: FieldValue.arrayUnion({ id: gid, nombre: g.nombre || '' }) });
  await avisarAdmins(gid, g, `🙋 ${p.usuario} pide volver`, `Lo habían expulsado de ${g.nombre}. Mirá por qué quiere volver y decidí desde la app.`);
  return { ok: true, nombre: g.nombre || '' };
}

export default async function handler(req, res) {
  const origen = req.headers.origin;
  if (ORIGENES.includes(origen)) { res.setHeader('Access-Control-Allow-Origin', origen); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Firebase-AppCheck');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  try {
    iniciar();
    await chequearAppCheck(req);
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const { uid } = await auth.verifyIdToken(token).catch(() => { throw new ErrorApi(401, 'Sesión inválida, volvé a entrar'); });
    if (body.accion === 'unirse' && body.previa) {
      const g = await grupoDePrevia(body.previa);
      if (!g) throw new ErrorApi(403, 'El link de invitación no es válido o ya lo cambiaron. Pedile uno nuevo al admin.');
      body.gid = g;
    }
    const gid = String(body.gid || '');
    if (!/^[a-z0-9-]{3,40}$/i.test(gid)) throw new ErrorApi(400, 'Grupo inválido');
    if (body.accion === 'unirse') return res.status(200).json(await unirse(body, uid));
    if (body.accion === 'volver') return res.status(200).json(await pedirVolver(body, uid));
    if (!(await esMiembro(gid, uid))) throw new ErrorApi(403, 'No sos del grupo');
    if (body.accion === 'votar') return res.status(200).json(await votar(body, uid));
    if (body.accion === 'recalcular') {
      const c = (await db.doc(`grupos/${gid}/calc/notas`).get()).data();
      if (!c || Date.now() - c.ts > 30e3) await recalcular(gid);
      return res.status(200).json({ ok: true });
    }
    if (body.accion === 'decidir') return res.status(200).json(await decidir(body, uid));
    if (body.accion === 'expulsar') return res.status(200).json(await expulsar(body, uid));
    throw new ErrorApi(400, 'Acción desconocida');
  } catch (e) {
    if (!e.status) console.error(e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Error del servidor' });
  }
}
