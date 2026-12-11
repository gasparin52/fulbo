// Función de Vercel para los avisos importantes del partido: alguien se bajó,
// faltan jugadores o se suspendió. Guarda el aviso en el grupo (lo ven todos en
// la app) y manda una notificación a los celulares que la activaron.
// El texto lo arma el servidor con los datos del grupo, no el que llama, y cada
// aviso sale una sola vez (para que nadie pueda mandar spam).
//
// Usa la misma variable FIREBASE_SERVICE_ACCOUNT que api/admin.js.
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getAppCheck } from 'firebase-admin/app-check';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';

const ORIGENES = ['https://fulbo5.com', 'https://www.fulbo5.com', 'https://gasparin52.github.io', 'https://fulbo-one.vercel.app', 'https://fulbo-5d6f5.web.app', 'https://fulbo-5d6f5.firebaseapp.com', 'http://localhost:8791'];
const LINK = 'https://gasparin52.github.io/fulbo/';
const MAX_AVISOS = 8;
const DIA = 864e5;

// Con EXIGIR_APPCHECK=1 en Vercel, solo responde a la página de verdad (no a programas).
async function chequearAppCheck(req) {
  if (process.env.EXIGIR_APPCHECK !== '1') return;
  const t = req.headers['x-firebase-appcheck'];
  if (!t) throw new ErrorApi(401, 'Falta la verificación anti-bots. Recargá la página.');
  await getAppCheck().verifyToken(t).catch(() => { throw new ErrorApi(401, 'Verificación anti-bots inválida. Recargá la página.'); });
}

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

const hoyArg = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
const diasHasta = f => Math.round((Date.parse(f + 'T12:00:00Z') - Date.parse(hoyArg() + 'T12:00:00Z')) / DIA);
const cuando = f => ({ 0: 'hoy', 1: 'mañana' }[diasHasta(f)] || 'el ' + new Date(f + 'T12:00:00Z').toLocaleDateString('es-AR', { weekday: 'long', timeZone: 'UTC' }));

async function nombreDe(gid, g, id) {
  if (g.invitados?.[id]) return g.invitados[id].nombre;
  return (await db.doc(`grupos/${gid}/miembros/${id}`).get()).data()?.usuario || 'Alguien';
}

// Arma el aviso a partir del estado real del grupo. null = no corresponde avisar.
// "para": a quiénes notificar (null = a todos menos el que lo provocó).
async function armarAviso(gid, g, tipo, datos, quien) {
  const p = g.partido || {};
  const cupo = Number(p.cupo) || 10;
  const anotados = g.anotados || [];
  const futuro = p.fecha && diasHasta(p.fecha) >= 0;
  if (tipo === 'baja') {
    const id = String(datos.id || '');
    // Con el partido ya empezado no se avisa (eso es una falta, no una baja).
    if (!futuro || p.suspendido || !id || anotados.includes(id) || horasAntes(p) < 0) return null;
    const nombre = await nombreDe(gid, g, id);
    const resto = anotados.length >= cupo ? 'Sube el primer suplente.' : `Quedan ${anotados.length}/${cupo} para ${cuando(p.fecha)}.`;
    return { clave: `baja:${id}:${p.fecha}:${anotados.length}`, titulo: `😢 ${nombre} se bajó`, texto: resto, para: null };
  }
  if (tipo === 'faltan') {
    const faltan = cupo - anotados.length;
    if (!futuro || p.suspendido || faltan <= 0 || diasHasta(p.fecha) > 1) return null;
    const miembros = await db.collection(`grupos/${gid}/miembros`).listDocuments();
    return {
      clave: `faltan:${p.fecha}:${hoyArg()}`,
      titulo: `⚠️ ${faltan === 1 ? 'Falta 1' : `Faltan ${faltan}`} para ${cuando(p.fecha)}`,
      texto: `Somos ${anotados.length}/${cupo}. Si podés, anotate.`,
      para: miembros.map(m => m.id).filter(id => !anotados.includes(id)),
    };
  }
  if (tipo === 'suspendido' || tipo === 'reactivado') {
    if (!(g.admins || []).includes(quien)) throw new ErrorApi(403, 'Solo un admin');
    if (tipo === 'suspendido' && !p.suspendido) return null;
    if (tipo === 'reactivado' && p.suspendido) return null;
    const fecha = p.fecha ? ` de ${cuando(p.fecha)}` : '';
    return tipo === 'suspendido'
      ? { clave: `susp:${p.fecha}:${p.suspendido}`, titulo: `🚫 Se suspendió el partido${fecha}`, texto: p.suspendido === true ? 'Atentos al grupo.' : String(p.suspendido), para: null }
      : { clave: `vuelve:${p.fecha}:${Date.now() >> 22}`, titulo: `✅ El partido${fecha} sigue en pie`, texto: 'Se levantó la suspensión.', para: null };
  }
  throw new ErrorApi(400, 'Aviso desconocido');
}

// ---- Asistencia ----
// Una baja de titular a menos de 24 h del partido cuenta como "tarde"; a menos de 6 h,
// como "a último momento". No cuenta si estaba suspendido o se pronosticaba lluvia.
const HORA_DEFAULT = '20:00';
// Igual que horaDelPartido de index.html: entiende "20:00", "20hs" o "Viernes 20hs".
function horaDe(p) {
  const c = p.cuando || '';
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(c)) return c;
  const m = c.match(/(\d{1,2})(?:\s*[:.]\s*(\d{2}))?\s*(?:h|hs|hrs?)\b/i) || c.match(/\b(\d{1,2}):(\d{2})\b/);
  return m && +m[1] <= 23 && +(m[2] || 0) <= 59 ? `${m[1].padStart(2, '0')}:${m[2] || '00'}` : HORA_DEFAULT;
}
const duracionMin = p => Math.min(120, Math.max(30, Number(p.duracion) || 60));
const horasAntes = p => (Date.parse(`${p.fecha}T${horaDe(p)}:00-03:00`) - Date.now()) / 3600e3;
async function llueve(g, p) {
  const c = g.ciudad;
  if (!c?.lat) return false;
  try {
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${c.lat}&longitude=${c.lon}`
      + `&hourly=precipitation_probability,weather_code&timezone=America%2FArgentina%2FBuenos_Aires&start_date=${p.fecha}&end_date=${p.fecha}`);
    const h = (await r.json()).hourly;
    const i = h.time.indexOf(`${p.fecha}T${horaDe(p).slice(0, 2)}:00`);
    const codigo = h.weather_code[i];
    return h.precipitation_probability[i] >= 60 || (codigo >= 51 && codigo <= 67) || codigo >= 80;
  } catch (e) {
    console.warn(e);
    return false;
  }
}
async function registrarBaja(gid, g, id, titular, por) {
  const p = g.partido || {};
  if (!titular || !id || !p.fecha || (g.anotados || []).includes(id) || g.invitados?.[id]) return;
  const horas = horasAntes(p);
  if (horas >= 24) return;  // con tiempo: no cuenta
  if (horas < 0) {
    // Con el partido en juego cuenta como que faltó sin avisar (🟥), salvo suspensión.
    if (p.suspendido || -horas * 60 > duracionMin(p)) return;
    await db.doc(`grupos/${gid}/faltas/${p.fecha}_${id}`).set({ fecha: p.fecha, target: id, nombre: await nombreDe(gid, g, id), por, ts: Date.now() });
    return;
  }
  const excusa = p.suspendido ? 'suspendido' : (await llueve(g, p)) ? 'lluvia' : null;
  await db.doc(`grupos/${gid}/bajas/${p.fecha}_${id}`).set({
    fecha: p.fecha, target: id, tipo: horas < 6 ? 'ultimo' : 'tarde',
    horas: Math.max(0, Math.round(horas * 10) / 10), excusa, por, ts: Date.now(),
  });
}
async function excusarBajas(gid, fecha, excusa) {
  if (!fecha) return;
  const qs = await db.collection(`grupos/${gid}/bajas`).where('fecha', '==', fecha).get();
  await Promise.all(qs.docs.map(d => d.ref.update({ excusa })));
}

// ---- Fecha fija ----
// Igual que ocurrencias/proximasFechas de index.html.
function proximasFechas(ag, desde, n = 1) {
  const out = [];
  const slots = [...(ag?.slots || [])].sort((x, y) => x.hora.localeCompare(y.hora));
  let d = Date.parse(desde + 'T12:00:00Z') + DIA;
  for (let i = 0; i < 120 && out.length < n && slots.length; i++, d += DIA) {
    const fecha = new Date(d).toISOString().slice(0, 10), dia = new Date(d).getUTCDay();
    if ((ag.saltear || []).includes(fecha)) continue;
    for (const x of slots) if (x.dia === dia && out.length < n) out.push({ fecha, hora: x.hora, lugar: x.lugar || '' });
  }
  return out;
}
// Cuando terminó el partido (más 6 h de lista cerrada), vacía la lista y abre la fecha siguiente.
// Lo pide cualquier miembro que abra la app; si la votación del mejor no está armada, espera.
async function rotar(gid) {
  const ref = db.doc(`grupos/${gid}`);
  return db.runTransaction(async tx => {
    const g = (await tx.get(ref)).data() || {};
    const p = g.partido || {}, ag = g.agenda;
    const fija = !!ag?.slots?.length;
    if (!fija && !p.fecha) return { rotado: false };
    let guardarEquipos = () => {};
    if (p.fecha) {
      const fin = Date.parse(`${p.fecha}T${horaDe(p)}:00-03:00`) + duracionMin(p) * 60e3;
      if (Date.now() < fin + 6 * 3600e3) return { rotado: false };
      const mvpRef = db.doc(`grupos/${gid}/mvp/${p.fecha}`);
      const mvp = await tx.get(mvpRef);
      // Los equipos con los que se jugó, por si el resultado se carga después.
      guardarEquipos = () => {
        const e = g.equipos;
        if (mvp.exists && e?.A?.length && !mvp.data().equipos) tx.set(mvpRef, { equipos: { A: e.A, B: e.B || [], SA: e.SA || [], SB: e.SB || [] } }, { merge: true });
      };
      // Hasta cuándo se vota: lo que diga la votación; si no se armó, a las 15:00 del día siguiente.
      const cierra = mvp.data()?.cierra ?? Date.parse(`${p.fecha}T15:00:00-03:00`) + DIA;
      const votando = Date.now() < cierra;
      if (votando && !p.suspendido && (g.anotados || []).length && !mvp.exists) return { rotado: false, falta: 'votacion' };
      // Sin fecha fija: cuando cierra la votación, la lista y los equipos quedan vacíos para la próxima.
      if (!fija) {
        if (votando) return { rotado: false };
        guardarEquipos();
        const { suspendido, ...resto } = p;
        tx.update(ref, {
          anotados: [], equipos: null, solicitudes: {}, rehacer: null, publico: [], avisos: [],
          partido: { ...resto, fecha: '' },
        });
        return { rotado: true, fecha: '' };
      }
    }
    const ayer = new Date(Date.parse(hoyArg() + 'T12:00:00Z') - DIA).toISOString().slice(0, 10);
    const [prox] = proximasFechas(ag, p.fecha && p.fecha > ayer ? p.fecha : ayer);
    if (!prox) return { rotado: false };
    guardarEquipos();
    const { suspendido, ...resto } = p;
    tx.update(ref, {
      anotados: [], equipos: null, solicitudes: {}, rehacer: null, publico: [], avisos: [],
      partido: { ...resto, fecha: prox.fecha, cuando: prox.hora, lugar: prox.lugar || p.lugar || '' },
    });
    return { rotado: true, fecha: prox.fecha };
  });
}

// ---- Si no se llena el cupo ----
// El admin elige qué pasa si a la hora límite (horas antes del partido) faltan jugadores: avisarle a los
// admins o suspenderlo solo (grupo.limiteCupo = { accion: 'avisar' | 'suspender', horas }). Lo pide el primero
// que abre la app pasada esa hora; acá se controla que sea cierto y sale una sola vez por fecha.
async function sinCupo(gid) {
  const ref = db.doc(`grupos/${gid}`);
  return db.runTransaction(async tx => {
    const g = (await tx.get(ref)).data() || {};
    const p = g.partido || {}, l = g.limiteCupo, cupo = Number(p.cupo) || 10, n = (g.anotados || []).length;
    if (!['avisar', 'suspender'].includes(l?.accion) || !p.fecha || p.suspendido || n >= cupo) return null;
    const horas = horasAntes(p);
    if (horas > (Number(l.horas) || 2) || -horas * 60 > duracionMin(p)) return null;
    const clave = `sincupo:${p.fecha}:${l.accion}`;
    if ((g.avisos || []).some(x => x.clave === clave)) return null;
    // Si falta uno solo no se suspende (casi siempre viene alguien sin anotarse): se les avisa a los admins.
    const faltan = cupo - n, motivo = `No se llegó al cupo (${n}/${cupo})`, suspende = l.accion === 'suspender' && faltan >= 2;
    const aviso = suspende
      ? { clave, titulo: `🚫 Se suspendió el partido de ${cuando(p.fecha)}`, texto: `${motivo}.`, para: null }
      : { clave, titulo: `⏰ ${faltan === 1 ? 'Falta 1' : `Faltan ${faltan}`} y es la hora límite`, texto: `Son ${n}/${cupo} para ${cuando(p.fecha)}. ${faltan === 1 ? 'Por uno no se suspende solo: si hace falta, suspendelo vos desde Fulbo.' : 'Si no se completa, suspendelo desde Fulbo.'}`, para: g.admins || [] };
    const nuevo = { id: Math.random().toString(36).slice(2, 10), clave, titulo: aviso.titulo, texto: aviso.texto, ts: Date.now() };
    tx.update(ref, { avisos: [...(g.avisos || []), nuevo].slice(-MAX_AVISOS), ...(suspende ? { 'partido.suspendido': motivo } : {}) });
    return { aviso, suspendio: suspende, fecha: p.fecha };
  });
}

// ---- Jugador del partido ----
// Cuando cierra la votación, una notificación con el ganador. Sale una sola vez por
// votación (queda marcada en la votación misma, que la lista nueva no borra).
const MIN_VOTOS_MVP = 3;  // igual que index.html
async function avisoMvp(gid, fecha) {
  const ref = db.doc(`grupos/${gid}/mvp/${fecha}`);
  const votos = await ref.collection('votos').get();
  return db.runTransaction(async tx => {
    const m = (await tx.get(ref)).data();
    if (!m || m.avisado || Date.now() < m.cierra) return null;
    tx.update(ref, { avisado: true });
    const conteo = {};
    votos.docs.forEach(d => { const v = d.data().voto; conteo[v] = (conteo[v] || 0) + 1; });
    const total = votos.size, max = Math.max(0, ...Object.values(conteo));
    const ganadores = total >= MIN_VOTOS_MVP ? Object.keys(conteo).filter(id => conteo[id] === max) : [];
    if (!ganadores.length) return null;  // desierta: no vale la pena avisar
    const nombres = ganadores.map(id => m.nombres?.[id] || 'Alguien');
    const lista = nombres.length > 1 ? nombres.slice(0, -1).join(', ') + ' y ' + nombres.at(-1) : nombres[0];
    return {
      clave: `mvp:${fecha}`,
      titulo: '🏆 Ya está el jugador del partido',
      texto: ganadores.length > 1 ? `Empataron ${lista}, con ${max} votos cada uno (votaron ${total}).` : `Ganó ${lista}, con ${max} de ${total} votos.`,
    };
  });
}

async function notificar(gid, uids, aviso) {
  const docs = await Promise.all(uids.map(u => db.doc(`grupos/${gid}/push/${u}`).get()));
  const tokens = docs.flatMap(d => d.data()?.tokens || []);
  if (!tokens.length) return 0;
  const r = await getMessaging().sendEachForMulticast({
    tokens,
    webpush: { data: { titulo: aviso.titulo, texto: aviso.texto, link: LINK, tag: aviso.clave.split(':')[0] } },
  });
  // Tokens vencidos (desinstaló, borró datos…): se limpian.
  const muertos = tokens.filter((t, i) => ['messaging/registration-token-not-registered', 'messaging/invalid-argument']
    .includes(r.responses[i].error?.code));
  await Promise.all(docs.filter(d => d.exists && d.data().tokens?.some(t => muertos.includes(t)))
    .map(d => d.ref.update({ tokens: FieldValue.arrayRemove(...muertos) })));
  return r.successCount;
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
    const { uid } = await auth.verifyIdToken(token).catch(() => { throw new ErrorApi(401, 'Sesión inválida'); });
    const gid = String(body.gid || '');
    if (!gid || !(await db.doc(`grupos/${gid}/miembros/${uid}`).get()).exists) throw new ErrorApi(403, 'No sos del grupo');

    if (body.tipo === 'rotar') return res.status(200).json(await rotar(gid));
    if (body.tipo === 'sincupo') {
      const r = await sinCupo(gid);
      if (!r) return res.status(200).json({ ok: true, enviado: false });
      if (r.suspendio) await excusarBajas(gid, r.fecha, 'suspendido');
      const para = r.aviso.para || (await db.collection(`grupos/${gid}/miembros`).listDocuments()).map(m => m.id);
      const enviados = await notificar(gid, para, r.aviso).catch(e => { console.error(e); return 0; });
      return res.status(200).json({ ok: true, enviado: true, suspendio: r.suspendio, notificaciones: enviados });
    }
    if (body.tipo === 'mvp') {
      const fecha = String(body.fecha || '');
      const aviso = /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? await avisoMvp(gid, fecha) : null;
      if (!aviso) return res.status(200).json({ ok: true, enviado: false });
      // Al que lo pidió no: lo está viendo en la app.
      const miembros = (await db.collection(`grupos/${gid}/miembros`).listDocuments()).map(m => m.id);
      const enviados = await notificar(gid, miembros.filter(u => u !== uid), aviso).catch(e => { console.error(e); return 0; });
      return res.status(200).json({ ok: true, enviado: true, notificaciones: enviados });
    }

    const ref = db.doc(`grupos/${gid}`);
    // Asistencia: bajas tardías y, si se suspende, perdonarlas.
    if (body.tipo === 'baja' || body.tipo === 'suspendido') {
      const g = (await ref.get()).data() || {};
      if (body.tipo === 'baja') await registrarBaja(gid, g, String(body.id || ''), body.titular === true, uid);
      else if (g.partido?.suspendido && (g.admins || []).includes(uid)) await excusarBajas(gid, g.partido.fecha, 'suspendido');
    }
    // La transacción evita que dos avisos iguales salgan a la vez.
    const aviso = await db.runTransaction(async tx => {
      const g = (await tx.get(ref)).data() || {};
      const a = await armarAviso(gid, g, body.tipo, body, uid);
      if (!a || (g.avisos || []).some(x => x.clave === a.clave)) return null;
      const nuevo = { id: Math.random().toString(36).slice(2, 10), clave: a.clave, titulo: a.titulo, texto: a.texto, ts: Date.now() };
      tx.update(ref, { avisos: [...(g.avisos || []), nuevo].slice(-MAX_AVISOS) });
      return a;
    });
    if (!aviso) return res.status(200).json({ ok: true, enviado: false });

    const miembros = aviso.para || (await db.collection(`grupos/${gid}/miembros`).listDocuments()).map(m => m.id);
    const enviados = await notificar(gid, miembros.filter(u => u !== uid), aviso).catch(e => { console.error(e); return 0; });
    res.status(200).json({ ok: true, enviado: true, notificaciones: enviados });
  } catch (e) {
    if (!e.status) console.error(e);
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Error del servidor' });
  }
}
