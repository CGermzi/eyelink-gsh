import { html, render, useState, useEffect, useRef } from 'https://unpkg.com/htm@3.1.1/preact/standalone.module.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, sendEmailVerification, sendPasswordResetEmail, signOut } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { initializeFirestore, getFirestore, persistentLocalCache, persistentMultipleTabManager, doc, collection, query, where, orderBy, limit, or, onSnapshot, getDoc, getDocs, setDoc, updateDoc, deleteDoc, serverTimestamp, terminate, clearIndexedDbPersistence } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { getStorage, ref as sref, uploadBytes, getBlob } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js';
import { getFunctions, httpsCallable } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js';

// TRIAGE, TRIAGE_INFO, ROLES, RECEIVERS, PROFESSIONS, validSAID, normPhone come from backend/shared.js
const RED_MS = 15 * 60 * 1000;
const STATUS_LABEL = { sent: 'Awaiting response', accepted: 'Accepted', advised: 'Management advised' };
const FB = 'https://www.gstatic.com/firebasejs/10.12.2/';

// ---------- plumbing ----------

const DOING = { submitReferral: 'Sending the referral', sendMessage: 'Sending your message', accept: 'Saving the acceptance', assign: 'Assigning the referral', assignAllOnCall: 'Assigning the referrals', advise: 'Saving the advice', completeSignup: 'Saving your account' };

// Firebase: logins, the live database (kept on the phone too, so lists open instantly and work with a weak signal),
// photo storage, and the `api` function for every change. See firebase/DESIGN.md.
const fbApp = initializeApp(CONFIG.FIREBASE), auth = getAuth(fbApp), storage = getStorage(fbApp);
const db = (() => { try { return initializeFirestore(fbApp, { ignoreUndefinedProperties: true, localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) }); } catch (e) { return getFirestore(fbApp); } })();
const call = httpsCallable(getFunctions(fbApp, 'us-central1'), 'api');
const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(15)), b => b.toString(16).padStart(2, '0')).join('');   // 30 hex: file names nobody can guess

async function api(action, data = {}) {
  try { return (await call({ action, rid: rid(), ...data })).data || {}; }
  catch (e) {
    const code = String(e.code || '').replace('functions/', ''), msg = e.message || '';
    if (code === 'unauthenticated') { logOut(); throw new Error('Please log in again.'); }
    if ((code === 'internal' && msg === 'internal') || code === 'unavailable' || code === 'deadline-exceeded')
      throw new Error((DOING[action] || 'Contacting EyeLink') + ' failed: no answer from the EyeLink server (weak signal?). Nothing you typed is lost. Check your connection and try again. If EyeLink keeps failing, email urgent referrals to gshophth@gmail.com (RED: phone the GSH switchboard, 021 404 9111).');
    throw Object.assign(new Error(msg), { field: e.details && e.details.field });
  }
}

// ---------- data on the phone (live) ----------
const docsMap = s => new Map(s.docs.map(x => [x.id, { id: x.id, ...x.data() }]));
const pubMe = (u, admin) => ({ id: u.id, name: displayName(u), first: u.name, surname: u.surname, role: u.role, email: u.email, phone: u.phone, institution: u.institution,
  profession: u.profession, hpcsa: u.hpcsa, degree: u.degree, about: u.about, photo: u.photo, callMe: u.callMe, status: u.status, admin });
const involved = (x, uid) => x.referrerId === uid || x.assigneeId === uid || (x.participants || []).includes(uid);
// the list row for one referral, from the referral and my read/archive marks
function summary(x, rd, uid) {
  rd = rd || {};
  return { id: x.id, created: x.created, triage: x.triage, status: x.status, patient: x.patientName + ' ' + x.patientSurname,
    idNumber: String(x.idNumber || ''), folderNumber: String(x.folderNumber || ''), reason: x.reason, referrer: x.referrer, referrerInstitution: x.referrerInstitution,
    assignee: x.assignee, assigneeId: x.assigneeId, oncall: x.oncall, firstResponseAt: x.firstResponseAt, lastMsgAt: x.lastMsgAt, lastMsg: x.lastMsg,
    lastFrom: !x.lastFromId ? '' : x.lastFromId === uid ? 'me' : 'them', sex: x.sex, age: x.age, mine: involved(x, uid), example: !!x.example, demo: !!x.demo, unassigned: !x.assigneeId,
    unread: !!x.lastMsgAt && x.lastMsgAt > (rd.r || 0) && x.lastFromId !== uid, archived: !!rd.a && rd.a >= (x.lastMsgAt || x.created) };
}
// who may do what (the server checks the same before every change)
function access(ref, me, st) {
  const parts = [ref.referrerId, ref.assigneeId, ...(ref.participants || [])].filter((x, i, a) => x && a.indexOf(x) === i);
  const isPart = parts.includes(me.id), isOncall = !!(st.oncall && st.oncall.id === me.id);
  return { parts, isPart, isOncall,
    message: me.role === 'referrer' ? ref.referrerId === me.id : me.role === 'consultant' || isPart || (RECEIVERS.includes(me.role) && ref.demo) || (RECEIVERS.includes(me.role) && isOncall && ref.status === 'sent'),
    intervene: me.role === 'consultant' && !isPart, outcome: RECEIVERS.includes(me.role) && (isPart || (isOncall && ref.status === 'sent') || me.role === 'consultant' || !!ref.demo) };
}
// the open chat: ticks on my messages from the others' read / received times on the referral
function makeThread(raw, me, st) {
  const ref = raw.ref, a = access(ref, me, st), rb = ref.readBy || {}, dl = ref.deliveredBy || {};
  const others = [...a.parts, ref.status === 'sent' && st.oncall ? st.oncall.id : ''].filter(x => x && x !== me.id);
  const lastRead = Math.max(0, ...others.map(o => rb[o] || 0)), lastSeen = Math.max(lastRead, ...others.map(o => dl[o] || 0));
  return { ref: { ...ref, files: ref.files || [] }, myReadAt: raw.readAt0, history: me.role === 'referrer' ? [] : raw.hist || [],
    msgs: raw.msgs.map(m => m.senderId === me.id ? { ...m, tick: m.ts <= lastRead ? 'read' : m.ts <= lastSeen ? 'delivered' : 'sent' } : m),
    members: a.parts.map(id => ({ id, name: (ref.names || {})[id] || (id === ref.referrerId ? ref.referrer : 'Unknown') })),
    can: { message: a.message, intervene: a.intervene, outcome: a.outcome } };
}
const markRead = (id, uid, upTo) => {
  const now = Math.max(Date.now(), upTo || 0);
  updateDoc(doc(db, 'referrals', id), { ['readBy.' + uid]: now, ['deliveredBy.' + uid]: now }).catch(() => {});
  setDoc(doc(db, 'reads', uid), { [id]: { r: now } }, { merge: true }).catch(() => {});
};
const setArchived = (id, on) => setDoc(doc(db, 'reads', auth.currentUser.uid), { [id]: { a: on ? Date.now() : 0 } }, { merge: true });
// drafts live in drafts/{uid}; a new one can only be started while GSH is receiving (the database rules check that)
const draftGet = async () => { const x = await getDoc(doc(db, 'drafts', auth.currentUser.uid)); return x.exists() ? { ...x.data(), startedAt: ms(x.get('startedAt')) } : {}; };
const ms = t => t && t.toMillis ? t.toMillis() : +t || 0;   // a Firestore time or a plain number
async function draftSave(data) {
  const ref = doc(db, 'drafts', auth.currentUser.uid), cur = await getDoc(ref);
  if (cur.exists()) { await updateDoc(ref, { data, updated: Date.now() }); return { startedAt: ms(cur.get('startedAt')) }; }
  await setDoc(ref, { data, startedAt: serverTimestamp(), updated: Date.now() });   // the server's clock (the 24 h rule)
  return { startedAt: Date.now() };
}
const draftDiscard = () => deleteDoc(doc(db, 'drafts', auth.currentUser.uid));
async function patientHistory(ref) {   // the same patient = same SA ID, passport/permit number or GSH folder number (staff only)
  const seen = new Map();
  await Promise.all(['idNumber', 'docNumber', 'folderNumber'].map(async k => {
    const v = String(ref[k] || '').trim();
    if (v.length < 4) return;
    (await getDocs(query(collection(db, 'referrals'), where(k, '==', v), limit(20)))).docs.forEach(x => { if (x.id !== ref.id && !x.get('demo') && !x.get('example')) seen.set(x.id, { id: x.id, ...x.data() }); });
  }));
  return [...seen.values()].sort((a, b) => b.created - a.created);
}

function useHash() {
  const [h, setH] = useState(location.hash);
  useEffect(() => { const f = () => setH(location.hash); addEventListener('hashchange', f); return () => removeEventListener('hashchange', f); }, []);
  return h;
}

const go = h => { location.hash = h; };
const tagOf = r => r.example ? html` <span class="ex-tag">EXAMPLE</span>` : r.demo ? html` <span class="ex-tag">DEMO</span>` : '';
const TZ = 'Africa/Johannesburg', saDay = t => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });   // YYYY-MM-DD in SA
const fmt = ts => {
  if (!ts) return '';
  const today = saDay(ts) === saDay(Date.now());
  return new Date(ts).toLocaleString('en-ZA', today ? { timeZone: TZ, hour: '2-digit', minute: '2-digit' } : { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};
const showPhone = p => { const m = String(p || '').match(/^\+27(\d{2})(\d{3})(\d{4})$/); return m ? '0' + m[1] + ' ' + m[2] + ' ' + m[3] : String(p || ''); };
const tel = p => p ? html`<a href=${'tel:' + p}>${showPhone(p)}</a>` : '';
// nobody on call (and not forced offline): referrals still go through and wait, unassigned, for the team
const NOBODY = 'Nobody at GSH Ophthalmology is on call right now. You can still send a referral: it will wait unassigned, and the team will respond during working hours. For RED emergencies, phone the ophthalmology registrar on call via the GSH switchboard: 021 404 9111.';
const canSend = st => st.online || !st.forced;
const withTel = s => String(s || '').split(/(0\d{2} \d{3} \d{4})/).map((x, i) => i % 2 ? html`<a href=${'tel:' + x.replace(/ /g, '')}>${x}</a>` : x);
const isEsc = r => r.triage === 'red' && r.status === 'sent' && !r.firstResponseAt && Date.now() - r.created > RED_MS;

// one shared audio channel, unlocked by the first tap (phones and browsers block sound before any tap)
let actx;
const audio = () => actx || (actx = new (window.AudioContext || window.webkitAudioContext)());
addEventListener('pointerdown', () => { try { audio().resume(); } catch (e) {} }, { once: true, capture: true });
function buzz(urgent) {
  try { navigator.vibrate && navigator.vibrate(urgent ? [600, 200, 600, 200, 600] : [300, 120, 300]); } catch (e) {}
  try {   // two-tone chime, three times for urgent
    const a = audio(), g = a.createGain(); g.connect(a.destination); g.gain.value = 0.35;
    (urgent ? [0, 0.5, 1] : [0]).forEach(t0 => [[880, 0], [660, 0.18]].forEach(([f, dt]) => {
      const o = a.createOscillator(); o.frequency.value = f; o.connect(g); o.start(a.currentTime + t0 + dt); o.stop(a.currentTime + t0 + dt + 0.16);
    }));
  } catch (e) {}
}
let onPush = () => {}, pushOn = false;

// Images are shrunk on the phone before upload (1600px JPEG) so storage stays small and uploads are fast on mobile data.
async function prepFile(file) {
  if (/^image\//.test(file.type)) {
    try {
      const bmp = await createImageBitmap(file), s = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();   // free the full-size photo's memory straight away
      return { name: file.name.replace(/\.\w+$/, '') + '.jpg', mime: 'image/jpeg', blob: await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.85)) };
    } catch (e) { /* e.g. HEIC on desktop Chrome: upload as-is */ }
  }
  if (file.size > 25e6) throw new Error(file.name + ' is larger than 25 MB');
  return { name: file.name, mime: file.type || 'application/octet-stream', blob: file };
}

// Drainage engine reused from CapeRefer, so fixes made there reach EyeLink without copying the list.
// ponytail: cuts CapeRefer's inline script at its markers; add a /* drainage:end */ marker there (or move it to drainage.js) if it gets restructured
const CAPEREFER = 'https://cgermzi.github.io/drainage-referral/';
let drainP;
const drainage = () => drainP || (drainP = fetch(CAPEREFER).then(r => r.text()).then(h => {
  const a = h.indexOf('/* drainage:start */'), e = h.indexOf('/* drainage:end */', a), b = e > 0 ? e : h.indexOf('\nconst $ = ', a);
  if (a < 0 || b < 0) throw new Error('CapeRefer layout changed');
  return new Function(h.slice(a, b) + '\nreturn { drainLookup, drainSuggest, drainRoute };')();
}).catch(err => { console.warn('drainage', err); drainP = null; return null; }));

async function uploadAll(fileList) {
  return Promise.all([...fileList].map(async f => {   // in parallel: 2 photos take about as long as 1
    const p = await prepFile(f), id = randomId(), path = 'up/' + auth.currentUser.uid + '/' + id;
    if (!/^(image\/(jpeg|png|gif|webp|heic|heif)|video\/|application\/pdf$)/.test(p.mime)) throw new Error('Only photos, videos and PDFs can be attached (' + p.name + ')');
    await uploadBytes(sref(storage, path), p.blob, { contentType: p.mime, customMetadata: { name: p.name } });
    const local = URL.createObjectURL(p.blob);
    fileCache.set(path, local);   // shown from the phone at once, not downloaded again
    return { id, path, name: p.name, mime: p.mime };
  }));
}

// ---------- push notifications ----------

const device = () => { const a = navigator.userAgent;
  return (/iPhone|iPad|iPod/.test(a) ? 'iPhone' : /Android/.test(a) ? 'Android' : /Windows/.test(a) ? 'Windows' : /Mac/.test(a) ? 'Mac' : 'other')
    + (navigator.standalone || matchMedia('(display-mode: standalone)').matches ? ' app' : ' browser'); };
// get this device's Firebase token and tell the server (every start: the server ignores a token it already has).
// The service worker shows the notifications; it tells an open app to chime and refresh.
async function initPush() {
  if (!CONFIG.FIREBASE || !('serviceWorker' in navigator) || !('Notification' in window) || Notification.permission !== 'granted') return false;
  if (!pushOn) { pushOn = true; navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.type === 'push') onPush(e.data); }); }
  try {
    const fm = await import(FB + 'firebase-messaging.js');
    const pushToken = await fm.getToken(fm.getMessaging(fbApp), { vapidKey: CONFIG.VAPID_KEY, serviceWorkerRegistration: await navigator.serviceWorker.ready });
    await api('registerPush', { pushToken, device: device() });
    return true;
  } catch (e) {   // the reason reaches the Log tab, so a phone that never registers can be diagnosed
    api('pushError', { error: String(e && (e.message || e)), device: device() }).catch(() => {});
    throw e;
  }
}

// banner on the list until this device can get notifications
function PushBanner() {
  const [, redraw] = useState(0);
  if (!CONFIG.FIREBASE) return null;
  const iosSafari = /iPhone|iPad|iPod/.test(navigator.userAgent) && !navigator.standalone;
  const perm = 'Notification' in window ? Notification.permission : iosSafari ? 'ios-safari' : 'unsupported';
  if (perm === 'granted' || perm === 'unsupported') return null;
  return html`<div class="push-banner">🔔 ${perm === 'default' ? html`<span class="grow">Notifications are off on this device. You won't hear new referrals or messages.</span>
      <button class="btn sm" onClick=${async () => { await enablePush(); redraw(x => x + 1); }}>Turn on</button>`
    : perm === 'denied' ? html`<span class="grow">Notifications are blocked for EyeLink on this device. Allow them in the phone's Settings → Notifications (or the browser's site settings).</span>`
    : html`<span class="grow">To get notifications on iPhone: tap Share → <b>Add to Home Screen</b>, then open EyeLink from that icon and tap Turn on here.</span>`}</div>`;
}

async function enablePush() {
  if (!CONFIG.FIREBASE) return alert('Notifications are not set up on the server yet.');
  if (!('Notification' in window)) return alert('On iPhone: tap Share, then "Add to Home Screen", open EyeLink from the home screen and try again.');
  if (await Notification.requestPermission() !== 'granted') return alert('Notifications are blocked. Allow them for this site in your browser settings.');
  try { await initPush(); alert('Notifications are on for this device.'); } catch (e) { alert('Could not turn on notifications: ' + e.message); }
}

// ---------- app ----------

function App() {
  const [user, setUser] = useState(undefined);   // undefined = still checking, null = logged out
  useEffect(() => onAuthStateChanged(auth, u => { if (!u) forgetFiles(); else try { navigator.storage.persist(); } catch (e) {} setUser(u || null); }), []);
  if (user === undefined) return html`<div class="center muted">Loading EyeLink…</div>`;
  if (!user) return html`<${Auth} />`;
  if (!user.emailVerified) return html`<${Verify} user=${user} />`;
  return html`<${Main} user=${user} />`;
}

function Main({ user }) {
  const uid = user.uid, hash = useHash(), openId = (hash.match(/^#\/r\/(.+)/) || [])[1];
  const [me, setMe] = useState(undefined), [admin, setAdmin] = useState(false), [ready, setReady] = useState(false);
  const [status, setStatus] = useState(null), [reads, setReads] = useState({}), [mine, setMine] = useState(null), [prac, setPrac] = useState(new Map()), [pendingN, setPendingN] = useState(0);
  const [raw, setRaw] = useState(null);   // the open chat as it arrives from the database
  const [listErr, setListErr] = useState('');
  const seen = useRef(null), unread = useRef({}), esc = useRef({}), sentDelivered = useRef(new Set());

  // my profile (readable even while waiting for approval)
  useEffect(() => onSnapshot(doc(db, 'users', uid), x => setMe(x.exists() ? { id: uid, ...x.data() } : null), () => setMe(null)), [uid]);
  // the database rules read my role from the login token: refresh it when it doesn't match the profile yet (new account, just approved)
  useEffect(() => {
    if (!me || me.status !== 'active') { setReady(false); return; }
    let live = true;
    (async () => {
      let c = (await user.getIdTokenResult()).claims;
      if (!c.active || c.role !== me.role) c = (await user.getIdTokenResult(true)).claims;
      if (live) { setAdmin(!!c.admin); setReady(!!c.active); }
    })().catch(e => console.warn(e));
    return () => { live = false; };
  }, [me && me.status, me && me.role]);

  // live data: on-call status, my read marks, my referrals (+ open and recent ones for staff), accounts waiting for approval
  useEffect(() => {
    if (!ready) return;
    const refs = collection(db, 'referrals'), warn = e => { console.warn(e); setListErr('Some referrals could not be loaded (' + (e.code || e.message) + '). Check your signal; if it keeps happening, contact support.'); };
    const subs = [
      onSnapshot(doc(db, 'config', 'status'), x => setStatus(x.data() || { online: false, oncall: null, message: 'GSH Ophthalmology is not receiving referrals right now.' }), warn),
      onSnapshot(doc(db, 'reads', uid), x => setReads(x.data() || {}), warn),
      onSnapshot(me.role === 'referrer' ? query(refs, where('referrerId', '==', uid), orderBy('updated', 'desc'), limit(300))
        : query(refs, where('participants', 'array-contains', uid), orderBy('updated', 'desc'), limit(300)), x => setMine(docsMap(x)), warn)
    ];
    // ponytail: Practice patients = open + last 14 days; older ones through "Search all history"
    if (me.role !== 'referrer') subs.push(onSnapshot(query(refs, or(where('status', '==', 'sent'), where('example', '==', true), where('updated', '>=', Math.floor(Date.now() / 864e5) * 864e5 - 14 * 864e5))), x => { setListErr(''); setPrac(docsMap(x)); }, warn));
    if (admin) subs.push(onSnapshot(query(collection(db, 'users'), where('status', '==', 'pending')), x => setPendingN(x.size), warn));
    onPush = p => { if (!document.hidden) buzz(p.urgent); };
    initPush().catch(e => console.warn('push', e));
    return () => subs.forEach(f => f());
  }, [ready, admin]);

  // "delivered" ticks for the sender: my phone has received their latest message
  useEffect(() => {
    if (!mine) return;
    const onCall = status && status.oncall && status.oncall.id === uid;
    for (const x of [...mine.values(), ...(onCall ? [...prac.values()].filter(y => y.status === 'sent') : [])]) {
      const k = x.id + ':' + x.lastMsgAt;
      if (x.id === openId || !x.lastMsgAt || x.lastFromId === uid || x.lastMsgAt <= ((x.deliveredBy || {})[uid] || 0) || sentDelivered.current.has(k)) continue;
      sentDelivered.current.add(k);
      updateDoc(doc(db, 'referrals', x.id), { ['deliveredBy.' + uid]: Math.max(Date.now(), x.lastMsgAt) }).catch(() => {});
    }
  }, [mine, prac, openId]);

  // the open chat: the referral and its messages, live; the patient's earlier referrals once (staff)
  useEffect(() => {
    setRaw(null);
    if (!ready || !openId) return;
    let ref = null, msgs = null, hist = null, first = true;
    const readAt0 = (reads[openId] || {}).r || 0, put = () => { if (ref && msgs) setRaw({ id: openId, ref, msgs, hist, readAt0 }); };
    const u1 = onSnapshot(doc(db, 'referrals', openId), x => {
      if (!x.exists()) { alert('Referral not found'); go(''); return; }
      ref = { id: x.id, ...x.data() };
      if (first) {
        first = false;
        if (me.role !== 'referrer') {
          patientHistory(ref).then(h => { hist = h; put(); }).catch(() => {});
          const a = access(ref, { id: uid, role: me.role }, status || {});
          if (!a.isPart && !(a.isOncall && ref.status === 'sent')) api('viewed', { id: openId }).catch(() => {});   // audit trail
        }
      }
      put();
    }, () => { alert('This referral could not be opened.'); go(''); });
    const mq = me.role === 'referrer' ? query(collection(db, 'referrals', openId, 'messages'), where('vis', '==', 'all'), orderBy('ts'))
      : query(collection(db, 'referrals', openId, 'messages'), orderBy('ts'));
    const u2 = onSnapshot(mq, x => { msgs = x.docs.map(m => ({ id: m.id, ...m.data() })); put(); }, e => console.warn(e));
    return () => { u1(); u2(); };
  }, [ready, openId]);

  // reading the open chat marks it read (and again when a new message arrives while you're looking)
  useEffect(() => {
    if (!raw || raw.id !== openId || document.hidden) return;
    const upTo = raw.ref.lastMsgAt || raw.ref.created;
    if (upTo > ((raw.ref.readBy || {})[uid] || 0)) markRead(openId, uid, upTo);
  }, [raw]);
  useEffect(() => {
    const f = () => { const upTo = raw && (raw.ref.lastMsgAt || raw.ref.created);
      if (!document.hidden && raw && raw.id === openId && upTo > ((raw.ref.readBy || {})[uid] || 0)) markRead(openId, uid, upTo); };
    document.addEventListener('visibilitychange', f);
    return () => document.removeEventListener('visibilitychange', f);
  }, [raw, openId]);

  const d = ready && me && status && mine ? {
    me: pubMe(me, admin), status, reads, pending: pendingN,
    refs: [...new Map([...prac, ...mine]).values()].map(x => summary(x, reads[x.id], uid))
  } : null;

  // unread count on the home-screen icon (iPhone home-screen app with notifications allowed, Android, desktop)
  useEffect(() => {
    if (!d || !navigator.setAppBadge) return;
    const n = d.refs.filter(r => r.unread && !r.archived && (r.mine || d.me.role === 'referrer')).length;
    (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
  }, [d && d.refs.filter(r => r.unread && !r.archived && (r.mine || d.me.role === 'referrer')).length]);

  // in-app alerts: new referral for the on-call doctor, new unread messages, red unanswered every 15 min
  useEffect(() => {
    if (!d) return;
    const onCall = d.status.oncall && d.status.oncall.id === d.me.id;
    if (seen.current) {
      const fresh = d.refs.filter(r => !seen.current.has(r.id));
      const newUnread = d.refs.some(r => r.unread && (r.mine || d.me.role === 'referrer') && !unread.current[r.id] && seen.current.has(r.id));
      if ((onCall && fresh.length) || newUnread) buzz(fresh.some(r => r.triage === 'red'));
    }
    seen.current = new Set(d.refs.map(r => r.id));
    unread.current = Object.fromEntries(d.refs.map(r => [r.id, r.unread]));
  }, [mine, prac, reads]);

  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => {
      if (!d || !(d.status.oncall && d.status.oncall.id === d.me.id)) return;
      d.refs.forEach(r => {
        if (!isEsc(r)) return;
        const lvl = Math.floor((Date.now() - r.created) / RED_MS);
        if (esc.current[r.id] !== lvl) { esc.current[r.id] = lvl; buzz(true); tick(x => x + 1); }
      });
    }, 20000);
    return () => clearInterval(t);
  }, [d && d.refs.length, d && d.status.oncall && d.status.oncall.id]);

  if (me === null) return html`<${CompleteProfile} user=${user} />`;   // signed up, but the EyeLink profile wasn't saved
  if (me && me.status === 'pending') return html`<${Waiting} me=${me} />`;
  if (me && me.status !== 'active') return html`<${Waiting} me=${me} />`;
  if (!d) return html`<div class="center muted">Loading EyeLink…</div>`;
  const sync = async () => {};   // everything is live now; kept so screens can still call it after a change
  const props = { d, sync };
  const t = raw && raw.id === openId ? makeThread(raw, d.me, d.status) : null;
  const page = openId ? html`<${Thread} ...${props} id=${openId} t=${t} setT=${() => {}} />`
    : hash === '#/new' ? html`<${NewReferral} ...${props} />`
    : hash === '#/demo' ? html`<${NewReferral} ...${props} demo=${true} key="demo" />`
    : hash === '#/oncall' ? html`<${OnCall} ...${props} />`
    : hash === '#/approvals' ? html`<${Approvals} ...${props} />`
    : hash === '#/me' ? html`<${Me} ...${props} />`
    : hash === '#/stats' ? html`<${Stats} ...${props} />`
    : html`<${List} ...${props} />`;
  return html`<${Header} d=${d} hash=${hash} />${d.status.banner && html`<div class="alert wait banner">${withTel(d.status.banner)}</div>`}${listErr && html`<div class="alert" style="margin:8px 16px">${listErr}</div>`}${page}<${Viewer} />`;
}

function Header({ d, hash }) {
  const st = d.status, staff = d.me.role !== 'referrer';
  const tab = (h, label, badge) => html`<a class=${'tab' + ((hash || '#') === (h || '#') ? ' on' : '')} href=${h || '#'}>${label}${badge ? html`<b class="badge">${badge}</b>` : ''}</a>`;
  return html`<header>
    <div class="bar">
      <a href="#" class="brand"><img src="icon-192.png" alt="" /> EyeLink <span>GSH</span></a>
      ${staff ? html`<a href="#/oncall" class=${'pill ' + (st.online ? 'ok' : 'off')}>
        ${st.online ? 'Receiving · ' + st.oncall.name.split(' (')[0] : st.forced ? 'Offline' : 'Nobody on call'}
      </a>` : html`<a href="#/me" class="whoami"><b>${short(d.me.name)}</b><small>${d.me.institution}</small></a>`}
      <a href="#/me" class=${'me-btn' + (hash === '#/me' ? ' on' : '')} aria-label="My profile" title="My profile"><${Avatar} u=${d.me} size=${36} /></a>
    </div>
    ${staff && html`<nav>
      ${tab('', 'Referrals', d.refs.filter(r => r.unread && r.mine && !r.archived).length)}
      ${staff && tab('#/oncall', 'On call')}
      ${d.me.admin && tab('#/approvals', 'People', d.pending)}
      ${d.me.admin && tab('#/stats', 'Stats')}
    </nav>`}
  </header>`;
}

// ---------- referral lists ----------

function Item({ r, onSwipe, staff }) {
  const [dx, setDx] = useState(0), t0 = useRef(null), swiped = useRef(0);
  const link = html`<a class=${'item ' + r.triage + (isEsc(r) ? ' esc' : '') + (r.unread ? ' unread' : '') + (staff && r.unassigned ? ' unassigned' : '')} href=${'#/r/' + r.id}
    onClick=${e => { if (Date.now() - swiped.current < 700) e.preventDefault(); }} style=${dx ? { transform: `translateX(${dx}px)`, transition: 'none' } : null}>
    <div class="grow">
      <div class="row"><b>${r.patient}${tagOf(r)}</b><small class="muted">${fmt(r.lastMsgAt || r.created)}</small></div>
      <div class="muted ell">${r.sex ? r.sex[0] + ' ' + (r.age || '').replace(/ years.*/, 'y').replace(/ months/, 'mo') + ' · ' : ''}${r.reason}</div>
      <div class="row"><small>${isEsc(r) ? html`<b class="red-t">Unanswered ${Math.floor((Date.now() - r.created) / 60000)} min</b>` : STATUS_LABEL[r.status]}${staff && r.unassigned ? html` <span class="unas-tag">UNASSIGNED</span>` : r.assignee ? html` <span class="asg">· ${r.assignee.split(' (')[0]}</span>` : ''}</small>
        ${r.unread ? html`<b class="st new">● New</b>` : r.lastFrom === 'them' ? html`<span class="st replied">↩ Replied</span>` : r.lastFrom === 'me' ? html`<span class="st sent">✓ Sent</span>` : ''}</div>
      <small class="muted ell">${r.lastMsg || r.referrer}</small>
    </div>
  </a>`;
  if (!onSwipe) return link;
  // the gesture lives in a ref (not render state), so the last finger position is never stale
  const start = e => { const p = e.touches[0]; t0.current = { x: p.clientX, y: p.clientY, side: null, dx: 0 }; };
  const move = e => {
    const s = t0.current; if (!s) return;
    const x = e.touches[0].clientX - s.x, y = e.touches[0].clientY - s.y;
    if (s.side === null && (Math.abs(x) > 12 || Math.abs(y) > 12)) s.side = Math.abs(x) > Math.abs(y) * 0.8;   // decide once: sideways swipe or page scroll
    if (s.side) { s.dx = Math.min(0, x); setDx(s.dx); }
  };
  const end = () => {
    const s = t0.current; t0.current = null; setDx(0);
    if (!s || !s.side) return;
    swiped.current = Date.now();   // a swipe is never also a tap that opens the chat
    if (s.dx < -70 && confirm(r.archived ? 'Move this chat back to Active?' : 'Archive this chat? It comes back to Active when there is a new message.')) onSwipe(r);
  };
  return html`<div class="swipe" data-label=${r.archived ? '← Unarchive' : '← Archive'} onTouchStart=${start} onTouchMove=${move} onTouchEnd=${end} onTouchCancel=${() => { t0.current = null; setDx(0); }}>${link}</div>`;
}

// Filters survive leaving the list (open a referral, come back) for this session.
const listPrefs = { tab: 'mine', arch: false, q: '', status: '', triage: '', doc: '', sort: 'triage' };
const rank = r => TRIAGE.indexOf(r.triage);
const lastAct = r => r.lastMsgAt || r.created;
const SORTS = {
  triage: (a, b) => (rank(a) - rank(b)) || ((a.status === 'sent') !== (b.status === 'sent') ? (a.status === 'sent' ? -1 : 1) : 0)
    || (a.status === 'sent' ? (isEsc(b) - isEsc(a)) || (a.created - b.created) : lastAct(b) - lastAct(a)),
  newest: (a, b) => b.created - a.created,
  oldest: (a, b) => a.created - b.created,
  activity: (a, b) => lastAct(b) - lastAct(a)
};
const STATUS_FILTERS = {
  unreplied: r => r.status === 'sent' && !r.firstResponseAt,
  sent: r => r.status === 'sent',
  accepted: r => r.status === 'accepted',
  advised: r => r.status === 'advised',
  unassigned: r => r.unassigned
};

function List({ d, sync }) {
  const staff = d.me.role !== 'referrer';
  const [p, setP] = useState(listPrefs), [older, setOlder] = useState(null), [draft, setDraft] = useState(null);
  const upd = patch => { Object.assign(listPrefs, patch); setP({ ...listPrefs }); };
  useEffect(() => { if (!staff) draftGet().then(setDraft).catch(() => {}); }, []);
  const seg = (key, opts) => html`<div class="seg">${opts.map(([v, label, n]) =>
    html`<button type="button" class=${p[key] === v ? 'on' : ''} onClick=${() => upd({ [key]: v })}>${label}${n ? html` <b class="badge">${n}</b>` : ''}</button>`)}</div>`;
  const unread = list => list.filter(r => r.unread).length || '';
  // archiving is instant on screen; put back if the server says no
  const archive = r => {
    r.archived = !r.archived; upd({});
    setArchived(r.id, r.archived).catch(e => { r.archived = !r.archived; upd({}); alert(e.message); });
  };

  if (!staff) {
    const draftOk = draft && draft.startedAt && Date.now() - draft.startedAt < 864e5;
    const refs = d.refs.filter(r => r.archived === p.arch).sort(SORTS.triage);
    const n = unread(d.refs.filter(r => !r.archived));
    return html`<main class="home">
      <${PushBanner} />
      <div class=${'gsh ' + (d.status.online ? 'ok' : canSend(d.status) ? 'wait' : 'off')}><span class="led"></span>
        ${d.status.online ? 'GSH Ophthalmology is receiving referrals' : canSend(d.status) ? withTel(NOBODY) : withTel(d.status.message)}</div>
      ${canSend(d.status) || draftOk
        ? html`<a class="btn big" href="#/new">${draft && draft.startedAt ? 'Continue draft referral' : '+ New referral'}</a>`
        : html`<button class="btn big" disabled>Not accepting referrals</button>`}
      <a class="link center-link" href="#/demo">Show how it works: send a demo referral</a>
      <h3 class="list-h">My referrals${n ? html` <b class="badge">${n}</b>` : ''}</h3>
      ${seg('arch', [[false, 'Active'], [true, 'Archived']])}
      ${refs.length ? refs.map(r => html`<${Item} key=${r.id} r=${r} onSwipe=${archive} />`)
        : html`<p class="muted center empty">${p.arch ? 'Nothing archived.' : d.refs.length ? 'No active referrals. Archived ones are under Archived.' : 'No referrals yet. Tap "New referral" to send your first one.'}</p>`}
      <p class="muted center"><small>Swipe a referral left to archive it.</small></p>
    </main>`;
  }

  const all = older || d.refs;
  const docs = [...new Set(d.refs.flatMap(r => [r.assignee, r.oncall]).filter(x => x && !/^Nobody/.test(x)))].sort();
  const q = p.q.toLowerCase();
  const match = r => !q || [r.id, r.patient, r.idNumber, r.folderNumber, r.referrer, r.referrerInstitution, r.reason].join(' ').toLowerCase().includes(q);
  let refs;
  if (p.tab === 'mine') refs = all.filter(r => r.mine && r.archived === p.arch && match(r)).sort(SORTS.triage);
  else refs = all.filter(r => match(r) && (!p.status || STATUS_FILTERS[p.status](r)) && (!p.triage || r.triage === p.triage)
    && (!p.doc || r.assignee === p.doc || r.oncall === p.doc)).sort(SORTS[p.sort]);
  const searchOld = async e => { e.preventDefault(); if (p.q.length >= 2) setOlder((await api('search', { q: p.q })).refs.map(x => summary(x, d.reads[x.id], d.me.id))); };
  const sel = (key, label, opts) => html`<label class="f mini"><span>${label}</span><select onChange=${e => upd({ [key]: e.target.value })}>
    ${opts.map(([v, t]) => html`<option value=${v} selected=${p[key] === v}>${t}</option>`)}</select></label>`;
  const waiting = d.refs.filter(r => STATUS_FILTERS.unreplied(r)).length;
  const unas = d.refs.filter(r => r.unassigned && !r.example).length, oc = d.status.oncall;   // sent while nobody was on call
  const assignAll = () => confirm('Assign all ' + unas + ' unassigned referral' + (unas > 1 ? 's' : '') + ' to ' + oc.name + '?')
    && api('assignAllOnCall').then(() => sync(true)).catch(e => alert(e.message));

  return html`<main>
    <${PushBanner} />
    <a class="btn alt" href="#/demo">+ Demo referral</a>
    ${seg('tab', [['mine', 'My patients', unread(d.refs.filter(r => r.mine && !r.archived))], ['practice', 'Practice patients', waiting]])}
    <form class="search" onSubmit=${searchOld}>
      <input type="search" placeholder="Search name, ID, folder no., referrer…" value=${p.q} onInput=${e => { upd({ q: e.target.value }); setOlder(null); }} />
    </form>
    ${p.q.length >= 2 && !older && html`<button class="link" onClick=${searchOld}>Search all history for "${p.q}"</button>`}
    ${p.tab === 'mine' ? seg('arch', [[false, 'Active'], [true, 'Archived']])
      : html`<div class="filters">
          ${sel('status', 'Status', [['', 'All'], ['unreplied', 'Unreplied'], ['sent', 'Awaiting outcome'], ['accepted', 'Accepted'], ['advised', 'Management advised'], ['unassigned', 'Unassigned']])}
          ${sel('triage', 'Triage', [['', 'All'], ...TRIAGE.map(c => [c, TRIAGE_INFO[c].label])])}
          ${sel('doc', 'Doctor', [['', 'Everyone'], ...docs.map(x => [x, x.split(' (')[0]])])}
          ${sel('sort', 'Sort', [['triage', 'Triage, then oldest'], ['newest', 'Newest first'], ['oldest', 'Oldest first'], ['activity', 'Last activity']])}
        </div>`}
    ${p.tab === 'practice' && unas > 0 && html`<div class="unas-bar"><b>${unas} unassigned</b> (sent while nobody was on call)
      ${oc ? html`<button type="button" class="btn sm" onClick=${assignAll}>Assign all to ${short(oc.name)} (on call)</button>` : html`<small>Put someone on call to assign them all at once, or open each one.</small>`}</div>`}
    <small class="muted">${refs.length} referral${refs.length === 1 ? '' : 's'}${older ? ' (all history)' : p.tab === 'practice' ? ' (open + last 14 days)' : ''}</small>
    ${refs.length ? refs.map(r => html`<${Item} key=${r.id} r=${r} staff=${true} onSwipe=${p.tab === 'mine' ? archive : null} />`)
      : html`<p class="muted center">${p.tab === 'mine' ? (p.arch ? 'Nothing archived.' : 'No active referrals you are involved in.') : 'No referrals match.'}</p>`}
  </main>`;
}

// ---------- one referral: details + chat ----------

// Full-screen photo viewer: swipe or ‹ › between photos, ＋ to zoom, ✕ / swipe down / phone back button to close.
// It sits on top of the app (no new tab), so the home-screen app never gets stuck on a photo.
let openViewer = () => {};
function Viewer() {
  const [v, setV] = useState(null), t0 = useRef(null);   // v: { list: [{src, name}], i, zoom }
  const step = (x, d) => ({ ...x, i: Math.max(0, Math.min(x.list.length - 1, x.i + d)), zoom: false });
  useEffect(() => {
    openViewer = (list, i) => { history.pushState({ photo: 1 }, ''); setV({ list, i: Math.max(0, i), zoom: false }); };
    const pop = () => setV(null);
    const key = e => {
      if (e.key === 'Escape') { if (document.querySelector('.viewer')) history.back(); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') setV(x => x && step(x, e.key === 'ArrowRight' ? 1 : -1));
    };
    addEventListener('popstate', pop); addEventListener('keydown', key);
    return () => { removeEventListener('popstate', pop); removeEventListener('keydown', key); };
  }, []);
  if (!v) return null;
  const p = v.list[v.i], close = () => history.back();
  const start = e => { t0.current = v.zoom || e.touches.length > 1 ? null : { x: e.touches[0].clientX, y: e.touches[0].clientY }; };
  const end = e => {
    const s = t0.current; t0.current = null; if (!s) return;
    const dx = e.changedTouches[0].clientX - s.x, dy = e.changedTouches[0].clientY - s.y;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) setV(step(v, dx < 0 ? 1 : -1));
    else if (dy > 90) close();
  };
  return html`<div class=${'viewer' + (v.zoom ? ' zoom' : '')} role="dialog" aria-label="Photo viewer" onTouchStart=${start} onTouchEnd=${end}>
    <div class="vbar">
      <span>${v.i + 1} / ${v.list.length}</span><span class="grow ell">${p.name}</span>
      <button type="button" onClick=${() => setV({ ...v, zoom: !v.zoom })} aria-label=${v.zoom ? 'Zoom out' : 'Zoom in'}>${v.zoom ? '－' : '＋'}</button>
      <button type="button" onClick=${close} aria-label="Close">✕</button>
    </div>
    <div class="vimg"><img src=${p.src} alt=${p.name} onClick=${() => setV({ ...v, zoom: !v.zoom })} /></div>
    ${v.i > 0 && html`<button type="button" class="vnav prev" onClick=${() => setV(step(v, -1))} aria-label="Previous photo">‹</button>`}
    ${v.i < v.list.length - 1 && html`<button type="button" class="vnav next" onClick=${() => setV(step(v, 1))} aria-label="Next photo">›</button>`}
  </div>`;
}

const fileCache = new Map(), FILES = 'eyelink-files';
// a stored file (attachment path or profile photo path), downloaded once and kept on the phone
async function fileUrl(path) {
  if (fileCache.has(path)) return fileCache.get(path);
  const key = location.origin + '/__file/' + path;
  let res = null;
  try { res = await (await caches.open(FILES)).match(key); } catch (e) {}
  if (!res) {
    res = new Response(await getBlob(sref(storage, path.split('?')[0])));
    try { await (await caches.open(FILES)).put(key, res.clone()); } catch (e) {}
  }
  const u = URL.createObjectURL(await res.blob());
  fileCache.set(path, u);
  return u;
}
const forgetFiles = () => { try { caches.delete(FILES); ['last', 'token', 'pushToken', 'pendingProfile'].forEach(k => localStorage.removeItem(k)); } catch (e) {} };
// log out: photos, the offline copy of the database and list settings are wiped from this phone
async function logOut() {
  forgetFiles();
  try { sessionStorage.clear(); } catch (e) {}
  await signOut(auth).catch(() => {});
  try { await terminate(db); await clearIndexedDbPersistence(db); } catch (e) {}
  location.hash = ''; location.reload();
}
const APP_JS = (document.querySelector('script[src*="app.js"]') || {}).src || location.href;
const kitUrl = k => new URL('kit/' + k + '.jpg', APP_JS).href;   // toolkit pictures (kit/ folder)
// fail-safe: crashes on anyone's phone are reported to the server Log (5 per app start, each message once), so problems can be traced
const VERSION = 'v' + (new URL(APP_JS).searchParams.get('v') || '?');
const diag = () => VERSION + ' · ' + device() + ' · ' + location.hash + (lastError ? ' · last error: ' + lastError : '');
let lastError = '', errSent = 0;
const reportError = e => {
  const m = String((e && (e.reason || e.error || e).message) || (e && e.reason) || (e && e.message) || e).slice(0, 300);
  if (!m || m === lastError) return;
  lastError = m;
  if (auth.currentUser && errSent++ < 5) api('clientError', { message: m, where: VERSION + ' · ' + device() + ' · ' + location.hash }).catch(() => {});
};
addEventListener('error', reportError);
addEventListener('unhandledrejection', reportError);
function Att({ f }) {
  const path = f.path || f.local || '';
  const [url, setUrl] = useState(f.kit ? kitUrl(f.kit) : f.blobUrl || fileCache.get(path));
  useEffect(() => {
    if (url || !path) return;
    fileUrl(path).then(setUrl).catch(() => setUrl('error'));
  }, [path]);
  if (!url) return html`<span class="att muted">Loading ${f.name}…</span>`;
  if (url === 'error') return html`<span class="att muted">Can't open ${f.name}</span>`;
  if (/^image\//.test(f.mime)) return html`<img class=${f.kit ? 'att kit' : 'att'} src=${url} alt=${f.name} onClick=${e => {   // swipe between the photos people sent; toolkit pictures open on their own
    const all = f.kit ? [e.currentTarget] : [...document.querySelectorAll('main img.att:not(.kit)')];
    openViewer(all.map(i => ({ src: i.src, name: i.alt })), all.indexOf(e.currentTarget));
  }} />`;
  if (/^video\//.test(f.mime)) return html`<video class="att" src=${url} controls playsinline></video>`;
  return html`<a class="att" href=${url} target="_blank">📄 ${f.name}</a>`;
}

let staffList = null, staffAt = 0;   // GSH staff for hand over / add people / @mentions
const getStaff = () => (staffList && Date.now() - staffAt < 60e3) ? staffList
  : (staffAt = Date.now(), staffList = api('listStaff').then(x => x.staff).catch(e => { staffList = null; throw e; }));
const short = name => name.replace(/ \([^)]*\)$/, '');   // "Saib X (Registrar)" -> "Saib X"
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function People({ d, t, act, sync }) {
  const r = t.ref, me = d.me.id, isStaff = d.me.role !== 'referrer', [staff, setStaff] = useState(null);
  useEffect(() => { if (isStaff) Promise.resolve(getStaff()).then(setStaff).catch(e => alert(e.message)); }, []);
  const inChat = new Set(t.members.map(m => m.id));
  const form = action => e => {
    e.preventDefault();
    const toId = e.target.toId.value;
    if (toId) act('Saving…', () => api(action, { id: r.id, toId }));
  };
  const opts = list => list.map(x => html`<option value=${x.id}>${x.name}</option>`);
  return html`<div class="card people">
    <b>In this chat</b>
    ${t.members.map(m => html`<div class="row"><span>${m.id === me ? 'You' : m.name}</span>
      <small class="muted">${m.id === r.referrerId ? 'Referrer' : m.id === r.assigneeId ? 'Assigned' : ''}</small></div>`)}
    ${isStaff && !staff && html`<small class="muted">Loading staff…</small>`}
    ${t.can.outcome && staff && html`<form class="row" onSubmit=${form('handOver')}>
      <select name="toId" class="grow"><option value="">Hand over to…</option>${opts(staff.filter(x => RECEIVERS.includes(x.role) && x.id !== r.assigneeId && x.id !== me))}</select>
      <button class="btn sm">Hand over</button></form>
      <small class="muted">The new doctor takes over the referral and you leave the chat. To stay in it, add them instead.</small>`}
    ${isStaff && t.can.message && staff && html`<form class="row" onSubmit=${form('addPeople')}>
      <select name="toId" class="grow"><option value="">Add to chat…</option>${opts(staff.filter(x => !inChat.has(x.id) && x.id !== me))}</select>
      <button class="btn sm alt">Add</button></form>`}
    ${isStaff && inChat.has(me) && me !== r.referrerId && me !== r.assigneeId && html`<button type="button" class="link red-t"
      onClick=${() => confirm('Leave this chat? You can still find it under Practice patients.') && act('Leaving…', async () => { const res = await api('leave', { id: r.id }); go(''); sync(true); return res; })}>Leave chat</button>`}
  </div>`;
}

// an unassigned referral (sent while nobody was on call): any GSH staff member picks the doctor; the on-call doctor is preselected
function AssignBar({ d, r, act }) {
  const [staff, setStaff] = useState(null), oc = d.status.oncall;
  useEffect(() => { Promise.resolve(getStaff()).then(setStaff).catch(() => setStaff([])); }, []);
  const list = (staff || []).filter(x => RECEIVERS.includes(x.role));
  return html`<form class="unas-bar" onSubmit=${e => { e.preventDefault(); const toId = e.target.toId.value; toId && act('Assigning…', () => api('assign', { id: r.id, toId })); }}>
    <b>Unassigned</b><small>Sent while nobody was on call. Assign it to a doctor:</small>
    <div class="row"><select name="toId" class="grow">${!staff ? html`<option value="">Loading…</option>` : html`<option value="">Choose a doctor…</option>`}
      ${list.map(x => html`<option value=${x.id} selected=${oc && oc.id === x.id}>${x.name}${oc && oc.id === x.id ? ' · on call' : ''}</option>`)}</select>
      <button class="btn sm">Assign</button></div></form>`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const TICK = { pending: html`<span class="tick" title="Sending">🕓</span>`, sent: html`<span class="tick" title="Sent">✓</span>`,
  delivered: html`<span class="tick" title="Delivered">✓✓</span>`, read: html`<span class="tick read" title="Read">✓✓</span>` };
const jump = id => { const el = document.getElementById('m-' + id); if (el) { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1200); } };

function Thread({ d, id, t, setT, sync }) {
  const [text, setText] = useState(''), [files, setFiles] = useState([]), [busy, setBusy] = useState(''), [panel, setPanel] = useState('');
  const [reply, setReply] = useState(null), [pending, setPending] = useState([]);   // pending: my messages on their way to the server
  const [ment, setMent] = useState([]), [sug, setSug] = useState(null), [kit, setKit] = useState(false);   // @mentions picked, suggestions shown, toolkit open
  const [ad, setAd] = useState(() => { const n = new Date(); return { d: n.getDate(), m: n.getMonth(), y: n.getFullYear() }; });   // appointment date wheels
  const end = useRef(), box = useRef(), sw = useRef(null);   // sw: a swipe-to-reply in progress
  const [over, setOver] = useState(null);   // accept / advise shown at once, until the database has it
  useEffect(() => { end.current && end.current.scrollIntoView(); }, [t && t.msgs.length, pending.length]);
  useEffect(() => setReply(null), [t && t.ref.id]);
  if (!t) {   // first open this visit: what the list already knows, straight away
    const s = d.refs.find(x => x.id === id);
    return html`<main class="thread">
      <div class="thead"><a href="#" class="back">‹</a>${s && html`<i class=${'dot ' + s.triage}></i>
        <div class="grow"><b>${s.patient}</b><br /><small>${TRIAGE_INFO[s.triage].label} · ${STATUS_LABEL[s.status]}</small></div>`}</div>
      ${s && html`<div class="card"><b>${s.reason}</b><br /><small class="muted">${s.referrer}, ${s.referrerInstitution}</small></div>`}
      <p class="center muted">Loading chat…</p>
    </main>`;
  }
  const waiting = over && over.id === t.ref.id && t.ref.status !== over.status;
  const r = waiting ? { ...t.ref, ...over } : t.ref, staff = d.me.role !== 'referrer';
  if (waiting) t = { ...t, can: { ...t.can, outcome: false } };
  // ignore answers for a chat you've left; a lite answer (after sending) has no patient history, so keep the one we have
  const fresh = () => {};   // changes arrive live from the database; the server only answers ok / error
  const act = async (label, fn) => { if (busy) return; setBusy(label); try { await fn(); } catch (e) { alert(e.message); } setBusy(''); };

  // messages show at once with a clock; the server's answer replaces them (same request id, so a retry never doubles up)
  const post = m => api('sendMessage', { id: r.id, text: m.text, fileIds: m.files.filter(f => f.id).map(f => f.id), kit: m.kit, mentions: m.mentions, replyTo: m.replyTo, rid: m.id })
    .then(() => setTimeout(() => setPending(p => p.filter(x => x.id !== m.id)), 5000))   // the live copy replaces it first (no flicker)
    .catch(er => setPending(p => p.map(x => x.id === m.id ? { ...x, tick: 'failed', err: er.message } : x)));
  const send = e => {
    e.preventDefault();
    if (!text.trim() && !files.length) return;
    const mentions = ment.filter(c => text.includes('@' + c.short)).map(c => c.id);
    const m = { id: 'tmp' + Date.now().toString(36), senderId: d.me.id, kind: 'msg', text: text.trim(), files, mentions, ts: Date.now(), tick: 'pending', refId: r.id, replyTo: reply ? reply.id : '' };
    setPending(p => [...p, m]); setText(''); setFiles([]); setReply(null); setMent([]); setSug(null);
    post(m);
  };
  const sendKit = k => {   // a toolkit picture with its explanation, sent straight away
    const m = { id: 'tmp' + Date.now().toString(36), senderId: d.me.id, kind: 'msg', text: KIT[k].caption, files: [{ kit: k, name: KIT[k].name, mime: 'image/jpeg' }], kit: k, ts: Date.now(), tick: 'pending', refId: r.id, replyTo: '' };
    setPending(p => [...p, m]); setKit(false); post(m);
  };
  // typing "@na" shows matching people: the chat's members, plus all GSH staff for staff users (they join the chat when sent)
  const typed = e => {
    const v = e.target.value, q = (v.slice(0, e.target.selectionStart).match(/(?:^|\s)@([^\s@]{0,20})$/) || [])[1];
    setText(v);
    if (q == null) return setSug(null);
    Promise.resolve(staff ? getStaff() : []).catch(() => []).then(all => {
      const seen = new Set([d.me.id]), list = [];
      [...t.members, ...all].forEach(x => { if (!seen.has(x.id)) { seen.add(x.id); list.push({ id: x.id, short: short(x.name), name: x.name }); } });
      setSug(list.filter(c => c.short.toLowerCase().split(' ').some(w => w.startsWith(q.toLowerCase())) || c.short.toLowerCase().startsWith(q.toLowerCase())).slice(0, 6));
    });
  };
  const pick = c => {
    const el = box.current, at = el ? el.selectionStart : text.length, before = text.slice(0, at).replace(/@[^\s@]*$/, '@' + c.short + ' ');
    setText(before + text.slice(at)); setMent(x => [...x, c]); setSug(null);
    setTimeout(() => { if (el) { el.focus(); el.setSelectionRange(before.length, before.length); } });
  };
  const names = t.members.map(x => short(x.name)).filter(n => n.length > 1).sort((a, b) => b.length - a.length);
  const hl = txt => {   // bold the @mentions of people in this chat
    if (!names.length || !txt.includes('@')) return txt;
    return txt.split(new RegExp('(@(?:' + names.map(esc).join('|') + '))')).map((part, i) => i % 2 ? html`<b class="mention">${part}</b>` : part);
  };
  // swipe a message right to reply to it (handled once for the whole list; moves the bubble directly, no re-render per pixel)
  const replyTo = el => {
    const id = el && el.id.slice(2), m = id && !id.startsWith('tmp') && t.can.message && byId[id];
    if (m) { setReply(m); setTimeout(() => box.current && box.current.focus(), 0); }
  };
  const swStart = e => { const el = e.target.closest('.msg'), p = e.touches[0]; sw.current = el && { el, x: p.clientX, y: p.clientY, side: null, dx: 0 }; };
  const swMove = e => {
    const s = sw.current; if (!s) return;
    const x = e.touches[0].clientX - s.x, y = e.touches[0].clientY - s.y;
    if (s.side === null && (Math.abs(x) > 12 || Math.abs(y) > 12)) s.side = x > 0 && Math.abs(x) > Math.abs(y);
    if (s.side) { s.dx = Math.min(80, Math.max(0, x)); s.el.classList.add('swiping'); s.el.style.transform = 'translateX(' + s.dx + 'px)'; }
  };
  const swEnd = () => {
    const s = sw.current; sw.current = null; if (!s) return;
    s.el.classList.remove('swiping'); s.el.style.transform = '';
    if (s.side && s.dx > 55) { try { navigator.vibrate && navigator.vibrate(15); } catch (e) {} replyTo(s.el); }
  };
  const retry = m => { setPending(p => p.map(x => x.id === m.id ? { ...x, tick: 'pending' } : x)); post(m); };
  const byId = Object.fromEntries(t.msgs.map(m => [m.id, m]));
  const who = m => m.senderId === d.me.id ? 'You' : m.sender;
  const attach = async e => { setBusy('Uploading…'); try { setFiles([...files, ...await uploadAll(e.target.files)]); } catch (err) { alert(err.message); } setBusy(''); e.target.value = ''; };
  // accept / advise show at once (status + note); the server catches up in the background, and on failure it is undone
  const outcome = e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target)), action = panel;
    if (action === 'accept' && !apptOk) return alert(apptLabel);
    const m = { id: 'tmp' + Date.now().toString(36), senderId: d.me.id, sender: 'You', kind: 'system', files: [], ts: Date.now(), refId: r.id,
      text: action === 'accept' ? 'ACCEPTED. Appointment: ' + apptLabel + ', ' + f.clinic + '. (saving…)' : 'MANAGEMENT ADVISED:\n' + f.advice + '\n(saving…)' };
    setPanel(''); setPending(p => [...p, m]);
    setOver({ id: r.id, status: action === 'accept' ? 'accepted' : 'advised', apptDate: apptDate.getTime(), clinic: f.clinic });
    api(action, { id: r.id, ...f, rid: m.id })
      .then(() => setTimeout(() => setPending(p => p.filter(x => x.id !== m.id)), 5000))   // the live copy replaces it first
      .catch(er => { setPending(p => p.filter(x => x.id !== m.id)); setOver(null); alert(er.message); });
  };
  const apptDate = new Date(ad.y, ad.m, ad.d), today0 = new Date(new Date().toDateString());
  const apptOk = apptDate.getDate() === ad.d && apptDate >= today0;
  const apptLabel = apptDate.getDate() !== ad.d ? 'That date does not exist' : apptDate < today0 ? 'That date is in the past'
    : apptDate.toLocaleDateString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const openPanel = p => { setPanel(panel === p ? '' : p); setTimeout(() => { const el = document.getElementById('outcome'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 60); };

  const bubble = m => {
    if (m.kind === 'system' || m.kind === 'staff' || m.kind === 'member') return html`<div id=${'m-' + m.id} class=${'sys' + (m.kind === 'staff' ? ' staff' : '')}>
      <span class="pre">${m.text}</span><small>${who(m)} · ${fmt(m.ts)}</small></div>`;
    const q = m.replyTo && byId[m.replyTo], tmp = m.id.startsWith('tmp');
    return html`<div id=${'m-' + m.id} class=${'msg ' + (m.senderId === d.me.id ? 'me' : 'them') + (m.kind === 'intervention' ? ' interv' : '') + (m.tick === 'failed' ? ' failed' : '')}>
      <small class="who">${who(m)}${m.kind === 'intervention' ? ' · consultant intervention' : ''}</small>
      ${q && html`<button type="button" class="quote" onClick=${() => jump(q.id)}><b>${who(q)}</b><span class="ell">${q.text || '📎 Attachment'}</span></button>`}
      ${m.text && html`<div class="pre">${hl(m.text)}</div>`}
      ${m.files.map(f => html`<${Att} f=${f} />`)}
      <small class="time">
        ${fmt(m.ts)} ${m.tick && TICK[m.tick]}</small>
      ${m.tick === 'failed' && html`<button type="button" class="link red-t" onClick=${() => retry(m)} title=${m.err}>⚠ Not sent. Tap to try again</button>`}
    </div>`;
  };

  // print the whole referral (details open, chat included); buttons and the composer are hidden by the print styles
  const printRef = () => { document.querySelectorAll('main details').forEach(x => { x.open = true; }); setTimeout(() => window.print(), 50); };

  return html`<main class="thread">
    <h2 class="print-only">EyeLink GSH referral · printed ${fmt(Date.now())}</h2>
    <div class="thead">
      <a href="#" class="back">‹</a>
      <i class=${'dot ' + r.triage}></i>
      <div class="grow"><b>${r.patientName} ${r.patientSurname}${tagOf(r)}</b><br /><small>${TRIAGE_INFO[r.triage].label} · ${STATUS_LABEL[r.status]}</small>
        ${r.assigneeId ? html`<small class="asg"> · ${short(r.assignee)}</small>` : staff && html` <span class="unas-tag">UNASSIGNED</span>`}
        <button type="button" class="link print-btn" onClick=${printRef}>Print</button></div>
      ${(() => { const s = d.refs.find(x => x.id === r.id), on = !(s && s.archived);
        return html`<button type="button" class="btn alt sm" title=${on ? 'Hide from your active list until there is a new message' : ''}
          onClick=${async () => { await setArchived(r.id, on).catch(e => alert(e.message)); if (on) go(''); }}>${on ? 'Archive' : 'Unarchive'}</button>`; })()}
      <button type="button" class=${'btn sm' + (panel === 'people' ? '' : ' alt')} title="Who is in this chat" onClick=${() => setPanel(panel === 'people' ? '' : 'people')}>👥 ${t.members.length}</button>
    </div>
    ${panel === 'people' && html`<${People} d=${d} t=${t} act=${act} sync=${sync} />`}
    ${staff && !r.assigneeId && html`<${AssignBar} d=${d} r=${r} act=${act} />`}
    ${!staff && r.triage === 'red' && r.status === 'sent' && !r.firstResponseAt && html`<div class="alert"><b>RED referral.</b> Please call if there is no response within 15 minutes:
      ${d.status.oncall ? html` ${d.status.oncall.name} ${tel(d.status.oncall.phone)}` : withTel(d.status.message)}</div>`}
    ${t.history && t.history.length > 0 && html`<details class="card history">
      <summary><b>Patient referred before (${t.history.length})</b> <small class="muted">· only GSH staff see this</small></summary>
      ${t.history.map(h => html`<a class="row hist" href=${'#/r/' + h.id}><i class=${'dot ' + h.triage}></i>
        <span class="grow"><b>${fmt(h.created)}</b> · ${STATUS_LABEL[h.status]}${h.assignee ? ' · ' + short(h.assignee) : ''}<br /><small class="muted ell">${h.reason} · ${h.referrer}</small></span></a>`)}
    </details>`}
    <details class="card">
      <summary>Patient & referral details</summary>
      <dl>
        <dt>ID number</dt><dd>${r.idNumber || html`None: ${r.noIdReason} (foreign national: ${r.foreigner}) ${r.docNumber}`}</dd>
        <dt>Patient</dt><dd>${r.sex}, ${r.age} at referral${r.dob ? html`<br /><small class="muted">Born ${new Date(r.dob).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })}</small>` : ''}</dd>
        <dt>Folder no.</dt><dd>${r.folderNumber}</dd>
        <dt>Address</dt><dd>${r.address}, ${r.suburb}${r.facility ? ' · drains to ' + r.facility : ''}</dd>
        <dt>Occupation</dt><dd>${r.occupation}</dd>
        ${r.patientPhone && html`<dt>Patient cell</dt><dd>${tel(r.patientPhone)}</dd>`}
        <dt>Reason</dt><dd>${r.reason}</dd>
        <dt>VA right</dt><dd><b>${r.vaRight}</b>${r.vaRightNote && html`<br /><small class="muted">${r.vaRightNote}</small>`}</dd>
        <dt>VA left</dt><dd><b>${r.vaLeft}</b>${r.vaLeftNote && html`<br /><small class="muted">${r.vaLeftNote}</small>`}</dd>
        <dt>Summary</dt><dd class="pre">${r.clinicalSummary}</dd>
        <dt>Questions</dt><dd class="pre"><b>${r.questions}</b></dd>
        <dt>Referred by</dt><dd>${r.referrer}, ${r.referrerInstitution} · ${tel(r.referrerPhone)}<br /><small>${fmt(r.created)}</small></dd>
        ${r.assignee && html`<dt>GSH doctor</dt><dd>${r.assignee} · ${tel(r.assigneePhone)}</dd>`}
        ${r.status === 'accepted' && html`<dt>Appointment</dt><dd><b>${new Date(r.apptDate).toLocaleDateString('en-ZA', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}, ${r.clinic}</b></dd>`}
      </dl>
      <div class="atts">${r.files.map(f => html`<div class="thumb">${f.eye && html`<small><b>${f.eye === 'R' ? 'Right eye' : 'Left eye'}</b></small>`}<${Att} f=${f} /></div>`)}</div>
    </details>

    <div class="msgs" onTouchStart=${swStart} onTouchMove=${swMove} onTouchEnd=${swEnd} onDblClick=${e => replyTo(e.target.closest('.msg'))}>
      ${[...t.msgs, ...pending.filter(m => m.refId === r.id && !t.msgs.some(x => x.rid && x.rid === m.id))].map((m, i, all) => {
        const isNew = x => !!t.myReadAt && x.ts > t.myReadAt && x.senderId !== d.me.id && x.kind !== 'staff';
        const firstNew = isNew(m) && !all.slice(0, i).some(isNew);   // "New messages" line above the first one since I last looked
        return html`${firstNew && html`<div class="newline"><span>New messages</span></div>`}${bubble(m)}`;
      })}
      <div ref=${end}></div>
    </div>

    ${t.can.outcome && html`<div class="actions">
      <button class="btn sm" disabled=${!!busy} onClick=${() => openPanel('accept')}>Accept + appointment</button>
      <button class="btn sm alt" disabled=${!!busy} onClick=${() => openPanel('advise')}>Management advised</button>
    </div>`}
    ${panel === 'accept' && html`<form class="card" id="outcome" onSubmit=${outcome}>
      <div class="f"><span>Appointment date</span>
        <div class="wheels">
          <select aria-label="Day" value=${ad.d} onChange=${e => setAd({ ...ad, d: +e.target.value })}>${Array.from({ length: 31 }, (_, i) => html`<option value=${i + 1}>${i + 1}</option>`)}</select>
          <select aria-label="Month" value=${ad.m} onChange=${e => setAd({ ...ad, m: +e.target.value })}>${MONTHS.map((x, i) => html`<option value=${i}>${x}</option>`)}</select>
          <select aria-label="Year" value=${ad.y} onChange=${e => setAd({ ...ad, y: +e.target.value })}>${[0, 1].map(k => { const y = new Date().getFullYear() + k; return html`<option value=${y}>${y}</option>`; })}</select>
        </div>
        <small class=${apptOk ? 'muted' : 'red-t'}>${apptLabel}</small></div>
      <input type="hidden" name="apptDate" value=${apptDate.toLocaleDateString('en-CA')} />
      <label class="f"><span>Clinic</span><input name="clinic" required value="GSH OPD, 7 am Q clinic with this referral printed" /></label>
      <button class="btn" disabled=${!apptOk}>Accept referral</button></form>`}
    ${panel === 'advise' && html`<form class="card" id="outcome" onSubmit=${outcome}>
      <label class="f"><span>Management advised</span><textarea name="advice" rows="4" required></textarea></label>
      <button class="btn">Send advice and close</button></form>`}

    ${t.can.message ? html`<form class="composer" onSubmit=${send}>
      ${t.can.intervene && html`<small class="interv-note">Not involved: your message will show as a consultant intervention.</small>`}
      ${reply && html`<div class="replying"><div class="grow"><b>Replying to ${reply.senderId === d.me.id ? 'your message' : reply.sender}</b><small class="ell">${reply.text || '📎 Attachment'}</small></div>
        <button type="button" class="link" onClick=${() => setReply(null)} aria-label="Cancel reply">✕</button></div>`}
      ${files.length > 0 && html`<small>${files.length} attachment(s) ready <button type="button" class="link" onClick=${() => setFiles([])}>remove</button></small>`}
      ${sug && sug.length > 0 && html`<div class="sug" role="listbox">${sug.map(c => html`<button type="button" role="option" onClick=${() => pick(c)}>
        <b>@${c.short}</b> <small class="muted">${c.name.slice(c.short.length).replace(/[()]/g, '')}${t.members.some(x => x.id === c.id) ? '' : ' · will be added to the chat'}</small></button>`)}</div>`}
      ${kit && html`<div class="kit">${Object.keys(KIT).map(k => html`<button type="button" onClick=${() => sendKit(k)}>
        <img src=${kitUrl(k)} alt="" /><span><b>${KIT[k].name}</b><small class="muted">${KIT[k].caption.slice(0, 90)}…</small></span></button>`)}
        <small class="muted">Tap one to send the picture with its explanation.</small></div>`}
      <div class="row">
        <label class="btn icon" title="Attach photo, video or PDF">📎<input type="file" hidden multiple accept="image/*,video/*,application/pdf" onChange=${attach} /></label>
        ${staff && html`<button type="button" class=${'btn icon' + (kit ? '' : ' alt')} title="Toolkit: eye shield, paper-clip speculum, example photo" onClick=${() => setKit(!kit)}>🧰</button>`}
        <textarea rows="1" placeholder="Message" ref=${box} value=${text} onInput=${typed}></textarea>
        <button class="btn icon" disabled=${busy === 'Uploading…' || (!text.trim() && !files.length)} aria-label="Send">➤</button>
      </div>
      ${busy && html`<small class="muted">${busy}</small>`}
    </form>`
    : html`<p class="muted center">${staff ? 'View only: you are not involved in this referral.' : ''}</p>`}
  </main>`;
}

// ---------- new referral ----------

const STEPS = ['Your details', 'Patient', 'Triage', 'Clinical'];
const LATER = { referrerConfirmed: 0, triage: 2, reason: 2, vaRight: 3, vaLeft: 3, vaRightNote: 3, vaLeftNote: 3, eyeR: 3, eyeL: 3, clinicalSummary: 3, questions: 3, files: 3 };
const stepOf = f => f in LATER ? LATER[f] : 1;   // every other field is on the Patient step

const DEMO_SAMPLE = {   // made-up patient for demo referrals (the ID number is the well-known sample 8001015009087)
  referrerConfirmed: true, patientName: 'Thabo', patientSurname: 'Mokoena (demo)', idNumber: '8001015009087', sex: 'Male', folderNumber: 'NEW',
  patientPhone: '082 123 4567', address: '12 Main Road', suburb: 'Observatory', occupation: 'Bus driver',
  triage: 'yellow', reason: 'Red painful eye', vaRight: '6/18', vaLeft: '6/6',
  clinicalSummary: 'Right eye red, painful and light-sensitive for 2 days. No trauma. Circumcorneal injection, no hypopyon, cornea clear on fluorescein. IOP R 18, L 16 (iCare). No previous eye history.',
  questions: 'Please assess for anterior uveitis and advise on treatment.'
};
function NewReferral({ d, sync, demo }) {
  const [data, setData] = useState(null), [startedAt, setStartedAt] = useState(null), [D, setDrain] = useState(null);
  const [err, setErr] = useState(''), [busy, setBusy] = useState(''), [saved, setSaved] = useState(''), [editMe, setEditMe] = useState(false);
  const [errField, setErrField] = useState('');   // the box the error is about: outlined red and scrolled to
  const [subOpen, setSubOpen] = useState(false);   // suburb drop-down
  const [openTri, setOpenTri] = useState(null), [vaTest, setVaTest] = useState(null);   // openTri null = open the chosen colour
  const sendId = useRef('ref' + Date.now().toString(36));   // same id on every Send tap: a referral is only ever saved once
  const loaded = useRef(false), sending = useRef(false), saveT = useRef(null), focusEl = useRef(el => el && el.focus()).current;   // stable ref: focuses once when the box appears
  useEffect(() => {
    if (demo) {   // a demo starts filled in with a sample patient (never saved as a draft) so it can be shown in a minute
      setData({ ...DEMO_SAMPLE, files: [], step: 0, demo: true });
      fetch(kitUrl('photo')).then(r => r.blob()).then(b => uploadAll(['R', 'L'].map(e => new File([b], 'example-' + e + '.jpg', { type: 'image/jpeg' }))))
        .then(([r, l]) => setData(x => ({ ...x, eyeR: (x.eyeR || []).length ? x.eyeR : [r], eyeL: (x.eyeL || []).length ? x.eyeL : [l] }))).catch(() => {});
    } else draftGet().then(r => { setData(r.data || { files: [], step: 0 }); setStartedAt(r.startedAt || null); });
    drainage().then(setDrain);
  }, []);
  useEffect(() => {   // autosave the draft to the cloud
    if (!data) return;
    if (!loaded.current) { loaded.current = true; return; }
    if (sending.current || demo) return;
    const t = saveT.current = setTimeout(() => !sending.current && draftSave(data).then(r => { setStartedAt(r.startedAt); setSaved('Draft saved ' + fmt(Date.now())); })
      .catch(() => setSaved('⚠ Draft not saved yet (no signal?). It retries when you type.')), 1200);
    return () => clearTimeout(t);
  }, [data]);
  useEffect(() => { scrollTo(0, 0); }, [data && data.step]);
  const toField = () => { const el = document.getElementById('f-' + errField); if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' }); const i = el.querySelector('input:not([type=file]),select,textarea'); i && i.focus({ preventScroll: true }); };
  useEffect(() => { if (errField) toField(); }, [errField, data && data.step]);

  if (!data) return html`<main class="center muted">Loading…</main>`;
  const online = canSend(d.status), within = startedAt && Date.now() - startedAt < 864e5;
  if (!online && !within && !demo) return html`<main><div class="alert">${withTel(d.status.message)}</div>
    ${startedAt && html`<p>Your draft is older than 24 hours and can't be sent while referrals are offline.</p>
      <button class="btn alt" onClick=${() => draftDiscard().then(() => go(''))}>Discard draft</button>`}</main>`;

  const me = d.me, step = data.step || 0;
  const set = k => e => { const v = e.target.value; if (k === errField) { setErrField(''); setErr(''); } setData(x => ({ ...x, [k]: v })); };
  const show = ([msg, field]) => {   // msg + the box it is about; jumps to that step
    const s = stepOf(field);
    setErr(STEPS[s] + ' › ' + msg); setErrField(field);
    if (s !== (data.step || 0)) setData(x => ({ ...x, step: s }));
  };
  const fc = (k, base = 'f') => base + (errField === k ? ' errf' : '');
  const E = k => errField === k && html`<small class="red-t">⚠ ${err.split(' › ').pop()}</small>`;
  const val = k => data[k] || '';
  const idInfo = !data.noId && val('idNumber').trim() ? parseSAID(data.idNumber) : null;   // what the ID number says
  const sexClash = idInfo && !idInfo.error && data.sex && idInfo.sex !== data.sex;
  const dobAge = data.noId && val('dob') && !isNaN(new Date(val('dob') + 'T00:00:00')) ? ageOn(new Date(val('dob') + 'T00:00:00'), new Date()) : null;
  const routes = D && val('suburb') ? [...new Set(D.drainLookup(val('address') + ', ' + val('suburb')).paths.flatMap(p => p.areas.map(D.drainRoute)))] : [];
  const sugg = D && val('suburb') ? D.drainSuggest(val('suburb')).list.filter((a, i, l) => l.findIndex(b => b.area === a.area) === i).slice(0, 8) : [];
  const pickSuburb = area => { set('suburb')({ target: { value: area } }); setSubOpen(false); if (document.activeElement) document.activeElement.blur(); };
  const attachTo = key => async e => {   // uploads run while the user keeps typing, so merge into the latest data
    const list = [...e.target.files]; e.target.value = '';
    setBusy('Uploading…');
    try { const up = await uploadAll(list); setData(x => ({ ...x, [key]: [...(x[key] || []), ...up] })); if (errField === key) { setErr(''); setErrField(''); } } catch (x) { setErr(x.message); }
    setBusy('');
  };
  const drop = (key, i) => setData({ ...data, [key]: data[key].filter((_, j) => j !== i) });
  const goStep = n => { setErr(''); setErrField(''); setData({ ...data, step: n }); };
  // each check gives [what is wrong, which box]
  const checks = [
    () => !data.referrerConfirmed && ['Tick the box to confirm your details are correct', 'referrerConfirmed'],
    () => (!data.noId && (!idInfo || idInfo.error) && ['SA ID number: ' + ((idInfo && idInfo.error) || 'enter it, or tick "No SA ID number"'), 'idNumber'])
      || (!data.sex && ["Choose the patient's sex", 'sex'])
      || (sexClash && ['The ID number belongs to a ' + idInfo.sex.toLowerCase() + ', but ' + data.sex.toLowerCase() + ' is chosen. Check the ID number or the sex.', 'sex'])
      || (data.noId && !dobAge && ['Enter the date of birth', 'dob'])
      || (data.noId && !val('noIdReason').trim() && ['Give the reason there is no ID number', 'noIdReason'])
      || (data.noId && !data.foreigner && ['Say whether the patient is a foreign national', 'foreigner'])
      || (!normPhone(data.patientPhone) && ['Enter a valid South African cell number, e.g. 082 123 4567', 'patientPhone']),
    () => (!data.triage && ['Tap a colour and pick a diagnosis, or choose Other and type it', 'triage']) || (!val('reason').trim() && ['Type the diagnosis', 'reason']),
    () => (!VA_OPTIONS.includes(data.vaRight) && ['Choose the visual acuity for the right eye', 'vaRight'])
      || (!VA_OPTIONS.includes(data.vaLeft) && ['Choose the visual acuity for the left eye', 'vaLeft'])
      || (data.vaRight === 'Cannot assess' && !val('vaRightNote').trim() && ['Say why the right eye VA cannot be assessed', 'vaRightNote'])
      || (data.vaLeft === 'Cannot assess' && !val('vaLeftNote').trim() && ['Say why the left eye VA cannot be assessed', 'vaLeftNote'])
      || (!(data.eyeR || []).length && ['Add a close-up photo of the right eye', 'eyeR'])
      || (!(data.eyeL || []).length && ['Add a close-up photo of the left eye', 'eyeL'])
      || (!val('clinicalSummary').trim() && ['Write the clinical summary', 'clinicalSummary'])
      || (!val('questions').trim() && ['Write the clinical questions / reason for referral', 'questions'])
  ];
  const next = async e => {
    e.preventDefault();
    const bad = checks[step]();
    if (bad) return show(bad);
    if (step < 3) return goStep(step + 1);
    const firstBad = checks.map(c => c()).find(Boolean);
    if (firstBad) return show(firstBad);
    setErr(''); setErrField(''); setBusy('Sending…');
    sending.current = true; clearTimeout(saveT.current);   // no autosave after this: a sent referral never comes back as a draft
    try {
      const r = await api('submitReferral', { data: { ...data, idNumber: data.noId ? '' : data.idNumber, facility: routes.join(' or ') }, rid: sendId.current });
      go('#/r/' + r.id);
    } catch (x) { sending.current = false; x.field ? show([x.message, x.field]) : setErr(x.message); setBusy(''); }
  };
  const openC = openTri === null ? data.triage : openTri;
  const pick = (c, reason, other) => { setData(x => ({ ...x, triage: c, reason, otherDx: other })); if (!other) setOpenTri(''); if (['triage', 'reason'].includes(errField)) { setErrField(''); setErr(''); } };
  const F = (label, k, attrs = {}, hint) => html`<label class=${fc(k)} id=${'f-' + k}><span>${label}${attrs.required ? ' *' : ''}</span>
    ${attrs.rows ? html`<textarea ...${attrs} value=${val(k)} onInput=${set(k)}></textarea>` : html`<input ...${attrs} value=${val(k)} onInput=${set(k)} />`}
    ${E(k)}${hint && html`<small>${hint}</small>`}</label>`;
  const eyeName = e => e === 'R' ? 'Right eye' : 'Left eye';
  const showExample = () => openViewer([{ src: kitUrl('photo'), name: 'Example of a good eye photo' }], 0);

  const pages = [
    // 1. confirm the referrer's own details
    () => html`<fieldset><legend>Your details</legend>
      <dl>
        <dt>Name</dt><dd>${me.first} ${me.surname}</dd>
        <dt>Profession</dt><dd>${me.profession}</dd>
        <dt>Place of work</dt><dd>${me.institution}</dd>
        <dt>Cell</dt><dd>${showPhone(me.phone)}</dd>
        <dt>Email</dt><dd>${me.email}</dd>
        ${me.hpcsa && html`<dt>HPCSA</dt><dd>${me.hpcsa}</dd>`}
        ${me.degree && html`<dt>Qualification</dt><dd>${me.degree}</dd>`}
      </dl>
      <button type="button" class="link" onClick=${() => { setEditMe(true); setData({ ...data, referrerConfirmed: false }); }}>Something wrong? Edit my details</button>
      <label class=${fc('referrerConfirmed', 'chk confirm')} id="f-referrerConfirmed"><input type="checkbox" checked=${!!data.referrerConfirmed} onChange=${e => { setErr(''); setErrField(''); setData({ ...data, referrerConfirmed: e.target.checked }); }} />
        My details are correct. GSH will contact me on this number.</label>
      ${E('referrerConfirmed')}
    </fieldset>`,

    // 2. patient: every field required
    () => html`<fieldset><legend>Patient (all fields required)</legend>
      ${F('Name', 'patientName', { required: true, autocomplete: 'off' })}
      ${F('Surname', 'patientSurname', { required: true, autocomplete: 'off' })}
      <label class="chk"><input type="checkbox" checked=${!!data.noId} onChange=${e => setData({ ...data, noId: e.target.checked })} /> No SA ID number</label>
      ${!data.noId ? html`<label class=${fc('idNumber')} id="f-idNumber"><span>SA ID number *</span>
          <input inputmode="numeric" maxlength="13" value=${val('idNumber')} onInput=${set('idNumber')} class=${idInfo && idInfo.error && val('idNumber').length >= 13 ? 'bad' : ''} required />
          ${idInfo && (idInfo.error
            ? html`<small class=${val('idNumber').replace(/\s/g, '').length < 13 ? 'muted' : 'red-t'}>${idInfo.error}</small>`
            : !E('idNumber') && html`<small class="idok">✓ Born <b>${idInfo.dobText}</b> · <b>${idInfo.ageText}</b> · <b>${idInfo.sex}</b> · ${idInfo.citizenship}<br />Check this matches the patient.</small>`)}${E('idNumber')}</label>`
        : html`<label class=${fc('dob')} id="f-dob"><span>Date of birth *</span><input type="date" required max=${saDay(Date.now())} value=${val('dob')} onInput=${set('dob')} />
            ${dobAge && html`<small>Age: <b>${dobAge.text}</b></small>`}${E('dob')}</label>
          ${F('Reason there is no ID number', 'noIdReason', { required: true })}
          <label class=${fc('foreigner')} id="f-foreigner"><span>Foreign national? *</span><select onChange=${set('foreigner')} required>
            <option value="">Choose…</option>${['Yes', 'No'].map(o => html`<option value=${o} selected=${val('foreigner') === o}>${o}</option>`)}</select>${E('foreigner')}</label>
          ${data.foreigner === 'Yes' && F('Passport / permit / asylum document number', 'docNumber', { required: true }, 'Patient must bring this paperwork to GSH')}`}
      <label class=${fc('sex')} id="f-sex"><span>Sex *</span><select required onChange=${set('sex')}>
        <option value="">Choose…</option>${['Female', 'Male'].map(o => html`<option value=${o} selected=${val('sex') === o}>${o}</option>`)}</select>
        ${sexClash && !E('sex') && html`<small class="red-t">The ID number belongs to a ${idInfo.sex.toLowerCase()}. Check the ID number or the sex.</small>`}${E('sex')}</label>
      ${F('Hospital folder number', 'folderNumber', { required: true }, 'Type NEW if the patient has never been to GSH')}
      ${F('Patient cell number', 'patientPhone', { type: 'tel', required: true, placeholder: '082 123 4567' })}
      ${F('Home address', 'address', { required: true })}
      <label class=${fc('suburb')} id="f-suburb"><span>Suburb *</span>
        <div class="combo">
          <input value=${val('suburb')} onInput=${e => { set('suburb')(e); setSubOpen(true); }} onFocus=${() => setSubOpen(true)} onBlur=${() => setTimeout(() => setSubOpen(false), 200)}
            required autocomplete="off" autocorrect="off" placeholder="Start typing to search" />
          ${subOpen && sugg.length > 0 && !sugg.some(a => a.area.toLowerCase() === val('suburb').trim().toLowerCase()) && html`<div class="drop" role="listbox">
            ${sugg.map(a => { const route = D.drainRoute(a); return html`<button type="button" role="option" onPointerDown=${e => { e.preventDefault(); pickSuburb(a.area); }} onClick=${() => pickSuburb(a.area)}>
              <b>${a.area}</b><small class=${/Groote Schuur/.test(route) ? 'ok-t' : 'red-t'}>→ ${route}</small></button>`; })}
          </div>`}
        </div>
        ${routes.length ? html`<small class=${routes.every(x => /Groote Schuur/.test(x)) ? '' : 'red-t'}>Referral path (CapeRefer): <b>${routes.join(' or ')}</b>
            ${!routes.some(x => /Groote Schuur/.test(x)) && html`<br />This area does not drain to Groote Schuur. Check before referring here.`}</small>`
          : D && val('suburb').length > 3 && html`<small>Not found in the CapeRefer drainage list. Check the spelling.</small>`}
        ${E('suburb')}
      </label>
      ${F('Occupation', 'occupation', { required: true })}
    </fieldset>`,

    // 3. triage: compact colour rows; tap one to open its diagnoses (or Other + type)
    () => html`<p class=${errField === 'triage' ? 'red-t' : 'muted'} id="f-triage">${errField === 'triage' ? '⚠ ' : ''}Tap a colour to see its diagnoses.</p>
      ${TRIAGE.map(c => {
        const open = openC === c, chosen = data.triage === c;
        return html`<div class=${'tri ' + c + (chosen ? ' on' : '') + (open ? ' open' : '')}>
          <button type="button" class="tri-head" onClick=${() => setOpenTri(open ? '' : c)} aria-expanded=${open}>
            <span class="grow"><b>${TRIAGE_INFO[c].label}</b> <small>${TRIAGE_INFO[c].target}</small><br />
              ${chosen ? html`<small class="picked">✓ ${val('reason') || 'Other: type the diagnosis'}</small>`
                : html`<small class="common">${TRIAGE_INFO[c].common}…</small>`}
              ${open && html`<br /><small class="muted"><i>${TRIAGE_INFO[c].note}</i></small>`}</span>
            <span class="chev">${open ? '▴' : '▾'}</span>
          </button>
          ${open && html`<div class="tri-body">
            ${TRIAGE_INFO[c].examples.map(x => html`<button type="button" class=${'dx' + (chosen && !data.otherDx && data.reason === x ? ' on' : '')}
              onClick=${() => pick(c, x, false)}>${x}</button>`)}
            <button type="button" class=${'dx' + (chosen && data.otherDx ? ' on' : '')}
              onClick=${() => pick(c, data.otherDx ? data.reason : '', true)}>Other (type diagnosis)</button>
            ${chosen && data.otherDx && html`<label class=${fc('reason')} id="f-reason"><input value=${val('reason')} onInput=${set('reason')} maxlength="300" placeholder="Type the diagnosis" ref=${focusEl} required />${E('reason')}</label>`}
          </div>`}
        </div>`;
      })}
      ${data.triage === 'red' && html`<div class="alert"><b>RED:</b> ${TRIAGE_INFO.red.note}</div>`}`,

    // 4. clinical: VA both eyes, a photo of each eye, summary, questions
    () => html`<div class=${'card triage on ' + data.triage}>
        <b>${TRIAGE_INFO[data.triage].label}</b>: ${data.reason}<br /><small>${val('patientName')} ${val('patientSurname')} · ${val('sex')}, ${idInfo && !idInfo.error ? idInfo.ageText : dobAge ? dobAge.text : ''} · ${data.noId ? 'no ID' : val('idNumber')} · ${val('suburb')}</small>
      </div>
      <fieldset><legend>Visual acuity *</legend>
        <small class="muted">Distance VA with the patient's own glasses (or pinhole). No chart? Use the EyeLink screen test.</small>
        ${['R', 'L'].map(e => {
          const k = e === 'R' ? 'vaRight' : 'vaLeft';
          return html`<div class="va">
            <label class=${fc(k)} id=${'f-' + k}><span>${eyeName(e)} *</span>
              <select required onChange=${x => { if (errField === k) { setErr(''); setErrField(''); } setData({ ...data, [k]: x.target.value, [k + 'Note']: '' }); }}>
                <option value="">Choose…</option>${VA_OPTIONS.map(o => html`<option value=${o} selected=${val(k) === o}>${o}</option>`)}</select>${E(k)}</label>
            ${val(k) === 'Cannot assess' ? F('Why can it not be assessed?', k + 'Note', { required: true, placeholder: 'e.g. child too young, patient sedated, eye padded' })
              : val(k + 'Note') && html`<small class="muted">${val(k + 'Note')}</small>`}
            <button type="button" class="btn alt sm" onClick=${() => setVaTest(e)}>👁 Test ${eyeName(e).toLowerCase()} on this phone</button>
          </div>`;
        })}
      </fieldset>
      <fieldset><legend>Eye photos *</legend>
        <button type="button" class="example big" onClick=${showExample}><img src=${kitUrl('photo')} alt="Example of a good eye photo" />
          <span><b>✓ What a good eye photo looks like</b><small>Close up, sharp, no flash glare, the eye fills the photo. Tap to enlarge.</small></span></button>
        <details class="howto"><summary>How to take a good eye photo</summary><ol>
          <li>Use the phone's <b>back camera</b> and turn the <b>flash off</b> (flash causes glare).</li>
          <li>Use a <b>second light source</b>: a colleague's phone torch or a pen torch held to the side, about 45°, so the cornea and iris are lit without a reflection over the pupil.</li>
          <li>Get <b>close</b>: 10-15 cm away, so the eye fills most of the photo. Tap the eye on the screen to focus.</li>
          <li>Ask the patient to look straight ahead. Hold the lids open gently if needed. <b>Never press on the eye</b> (suspected open globe).</li>
          <li>Take each eye separately, then zoom in to check the photo is sharp before adding it.</li>
          <li>Lid lumps, squint or proptosis: add a photo of the whole face as well (under Other images).</li>
        </ol></details>
        ${['R', 'L'].map(e => {
          const key = 'eye' + e, list = data[key] || [];
          return html`<div class=${fc(key, 'slot')} id=${'f-' + key}><div class="row"><b>${eyeName(e)} close-up *</b>
              <button type="button" class="example" onClick=${showExample}><img src=${kitUrl('photo')} alt="Example of a good eye photo" /><small>Good example</small></button></div>${E(key)}
            <div class="atts">${list.map((f, i) => html`<div class="thumb"><${Att} f=${f} /><button type="button" class="link" onClick=${() => drop(key, i)}>remove</button></div>`)}</div>
            <label class="btn alt sm">📷 ${list.length ? 'Add another' : 'Take or choose photo'}<input type="file" hidden multiple accept="image/*" onChange=${attachTo(key)} /></label>
          </div>`;
        })}
      </fieldset>
      <fieldset><legend>Clinical</legend>
        ${F('Clinical summary', 'clinicalSummary', { rows: 5, required: true, maxlength: 5000, placeholder: 'History, examination findings, IOP, relevant background' })}
        ${F('Clinical questions to be addressed / reason for referral', 'questions', { rows: 3, required: true, maxlength: 3000, placeholder: 'What do you need GSH to answer or do?' })}
        <b>Other images (optional)</b><br /><small class="muted">OCT, fundus photos, visual fields, face photo, video or PDF</small>
        ${(data.files || []).map((f, i) => html`<div class="row"><small>📎 ${f.name}</small><button type="button" class="link" onClick=${() => drop('files', i)}>remove</button></div>`)}
        <label class="btn alt sm">📎 Add file<input type="file" hidden multiple accept="image/*,video/*,application/pdf" onChange=${attachTo('files')} /></label>
      </fieldset>
      ${vaTest && html`<${VATest} eye=${vaTest} onClose=${() => setVaTest(null)}
        onDone=${(va, note) => { const k = vaTest === 'R' ? 'vaRight' : 'vaLeft'; setData(x => ({ ...x, [k]: va, [k + 'Note']: note })); setVaTest(null); }} />`}`
  ];

  return html`<main>
    <h2>${demo ? 'Demo referral' : 'New referral to GSH Ophthalmology'}</h2>
    ${demo && html`<div class="alert"><b>Practice only: not a real patient.</b> A demo referral can be sent at any hour. It is tagged DEMO, any GSH doctor can answer it, and it is left out of the statistics. A sample patient is filled in: change anything, or just tap Next through to Send.</div>`}
    ${online && !d.status.online && !demo && html`<div class="alert wait">${withTel(NOBODY)}</div>`}
    ${!online && html`<div class="alert">Referrals are offline, but you started this one ${fmt(startedAt)}: you can still send it until ${fmt(startedAt + 864e5)}.</div>`}
    <ol class="steps">${STEPS.map((s, i) => html`<li class=${i === step ? 'on' : i < step ? 'done' : ''}
      onClick=${() => i < step && goStep(i)}>${s}</li>`)}</ol>
    ${step === 0 && editMe ? html`<${ProfileForm} me=${me} onCancel=${() => setEditMe(false)} onDone=${async () => { await sync(true); setEditMe(false); }} />`
    : html`<form onSubmit=${next}>
      ${pages[step]()}
      ${err && html`<div class="alert" role="alert">${err}${errField && html` <button type="button" class="link" onClick=${toField}>Show me</button>`}</div>`}
      <div class="row">
        ${step > 0 ? html`<button type="button" class="btn alt" onClick=${() => goStep(step - 1)}>‹ Back</button>` : html`<span></span>`}
        <button class="btn" disabled=${!!busy}>${busy || (step < 3 ? 'Next ›' : 'Send referral')}</button>
      </div>
      <div class="row"><small class="muted">${saved}</small>
        <button type="button" class="link" onClick=${() => confirm('Discard this draft?') && draftDiscard().then(() => go(''))}>Discard draft</button></div>
    </form>`}
  </main>`;
}

// ---------- screen VA test: tumbling E at 2 m, examiner taps Yes / No ----------

const VA_DIST_MM = 2000;
const DIR_NAME = ['RIGHT →', 'DOWN ↓', 'LEFT ←', 'UP ↑'];   // the way the E's bars point

// Screen density in CSS px per mm, estimated from what the browser reports (no calibration step).
// ponytail: browsers don't expose physical screen size. iPhones are ~6.0 px/mm (3x screens) or ~6.4 (2x);
// Android phones are ~65-71 mm wide, so short side / 67 mm. Expect ±5-10%, well under one Snellen line (~25-50%).
function screenPxPerMm() {
  const ua = navigator.userAgent, short = Math.min(screen.width, screen.height), dpr = devicePixelRatio || 1;
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 5.2;
  if (/iPhone|iPod/.test(ua)) return dpr >= 3 ? 6.04 : 6.42;
  if (/Android/.test(ua)) return short >= 600 ? short / 150 : short / 67;   // tablet ≈ 150 mm across
  return 96 / 25.4;   // computer: nominal CSS pixel, monitors vary
}

// Optional ruler check: a correction saved on this phone overrides the estimate (until the screen/zoom changes).
const PXMM_KEY = 'eyelink-pxmm', screenSig = () => screen.width + 'x' + screen.height + '@' + devicePixelRatio;
const savedPxPerMm = () => { try { const c = JSON.parse(localStorage.getItem(PXMM_KEY)); return c && c.sig === screenSig() ? c.v : null; } catch (e) { return null; } };

function Ruler({ pxmm }) {   // 5 cm with mm ticks, numbered every cm
  const w = 50 * pxmm, ticks = [];
  for (let mm = 0; mm <= 50; mm++) ticks.push(html`<line x1=${mm * pxmm} x2=${mm * pxmm} y1="0" y2=${mm % 10 ? (mm % 5 ? 8 : 13) : 20} stroke="#000" stroke-width="1" />`);
  return html`<svg class="ruler" width=${w + 16} height="36" viewBox=${'-8 0 ' + (w + 16) + ' 36'} aria-label="5 centimetre ruler">
    <line x1="0" x2=${w} y1="0.5" y2="0.5" stroke="#000" stroke-width="1" />${ticks}
    ${[0, 1, 2, 3, 4, 5].map(c => html`<text x=${c * 10 * pxmm} y="33" font-size="11" text-anchor="middle">${c}</text>`)}
  </svg>`;
}

function VATest({ eye, onDone, onClose }) {
  const [phase, setPhase] = useState('setup');
  const [s, setS] = useState(VA_START);
  const [dir, setDir] = useState(0);   // 0 right, 1 down, 2 left, 3 up
  const [pxmm, setPxmm] = useState(() => savedPxPerMm() || screenPxPerMm()), checked = !!savedPxPerMm();
  const adjust = f => { const v = pxmm * f; try { localStorage.setItem(PXMM_KEY, JSON.stringify({ sig: screenSig(), v })); } catch (e) {} setPxmm(v); };
  const autoSize = () => { try { localStorage.removeItem(PXMM_KEY); } catch (e) {} setPxmm(screenPxPerMm()); };
  const name = eye === 'R' ? 'RIGHT' : 'LEFT', other = eye === 'R' ? 'LEFT' : 'RIGHT';
  const newDir = prev => { let x; do x = Math.floor(Math.random() * 4); while (x === prev); return x; };
  const phone = /iPhone|iPod|Android/.test(navigator.userAgent);
  const zoomed = window.visualViewport && Math.abs(visualViewport.scale - 1) > 0.01;

  const answer = yes => {
    try { navigator.vibrate && navigator.vibrate(30); } catch (e) {}
    const ns = vaStep(s, yes);
    setS(ns);
    if (ns.done) setPhase('result'); else setDir(newDir(dir));
  };
  const begin = () => { setS(VA_START); setDir(newDir(-1)); setPhase('test'); };
  const close = html`<button type="button" class="link vat-close" onClick=${onClose}>✕ Close</button>`;

  if (phase === 'setup') return html`<div class="vat">${close}
    <h3>Test the ${name} eye</h3>
    ${!phone && html`<div class="alert">This test is made for phones. On a computer screen the letter sizes may be wrong.</div>`}
    ${zoomed && html`<div class="alert">The page is zoomed in. Pinch back to normal size first, or the letters will be the wrong size.</div>`}
    <ol>
      <li>Bright room, phone <b>brightness at maximum</b>.</li>
      <li>Patient wears their <b>distance glasses</b> if they have them.</li>
      <li>Cover the patient's <b>${other}</b> eye fully, without pressing on it.</li>
      <li>Hold the phone at the patient's eye level, screen facing them, <b>2 metres</b> away (about 3 adult steps; measure it if you can).</li>
      <li>The patient says or points which way the <b>bars of the E</b> point. The correct answer is shown small above the buttons: tap <b>Yes</b> if they were right, <b>No</b> if wrong or they can't see it.</li>
      <li>After a No, EyeLink shows a bigger letter, then the same size again, before deciding the VA.</li>
    </ol>
    <details class="howto"><summary>Check the screen size with a ruler (optional)</summary>
      <p>Hold a ruler against the screen. This <b>must measure exactly 5 cm</b> for the letters to be the right size.</p>
      <${Ruler} pxmm=${pxmm} />
      <div class="row">
        <button type="button" class="btn alt sm" onClick=${() => adjust(0.99)}>− Shorter</button>
        <small>${checked ? '✓ Set for this phone' : 'Automatic size'}</small>
        <button type="button" class="btn alt sm" onClick=${() => adjust(1.01)}>Longer +</button>
      </div>
      ${checked && html`<button type="button" class="link" onClick=${autoSize}>Back to automatic size</button>`}
    </details>
    <button type="button" class="btn big" onClick=${begin}>Start test</button>
  </div>`;

  if (phase === 'test') {
    const px = eHeightMm(SNELLEN[s.line], VA_DIST_MM) * pxmm;
    return html`<div class="vat test">
      <small class="vat-cap">${name} eye · 6/${SNELLEN[s.line]}</small>
      <button type="button" class="link vat-close" onClick=${() => setPhase('setup')}>Stop</button>
      <div class="vat-e">
        <svg viewBox="0 0 5 5" width=${px} height=${px} style=${{ transform: 'rotate(' + dir * 90 + 'deg)' }} aria-hidden="true">
          <path d="M0 0h5v1H1v1h4v1H1v1h4v1H0z" fill="#000" />
        </svg>
      </div>
      <div class="vat-answer">
        <small>Correct answer: <b>${DIR_NAME[dir]}</b></small>
        <div class="row">
          <button type="button" class="btn big no" onClick=${() => answer(false)}>✗ No</button>
          <button type="button" class="btn big yes" onClick=${() => answer(true)}>✓ Yes</button>
        </div>
      </div>
    </div>`;
  }

  const hand = ['CF 6m', 'CF 3m', 'CF 1m', 'HM', 'LP', 'NLP'];
  return html`<div class="vat">${close}
    ${s.best ? html`<h3>${name} eye: 6/${s.best}</h3>
        <p class="muted">Smallest size read at 2 m, confirmed after any miss.</p>
        <button type="button" class="btn big" onClick=${() => onDone('6/' + s.best, 'EyeLink screen test (tumbling E, 2 m' + (checked ? ', screen checked with ruler' : '') + ')')}>Use 6/${s.best}</button>`
      : html`<h3>${name} eye: could not read 6/60</h3>
        <p>Test by hand and choose the result:</p>
        <div class="atts">${hand.map(x => html`<button type="button" class="btn alt sm" onClick=${() => onDone(x, 'Below 6/60 on EyeLink screen test; ' + x + ' tested by hand')}>${x}</button>`)}</div>`}
    <button type="button" class="link" onClick=${begin}>Repeat test</button>
  </div>`;
}

function ProfileForm({ me, onDone, onCancel }) {
  const staff = me.role !== 'referrer';
  const [prof, setProf] = useState(!me.profession || PROFESSIONS.includes(me.profession) ? me.profession : 'Other');
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const save = async e => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    if (f.profession === 'Other') f.profession = f.professionOther;
    setBusy(true); setErr('');
    try { await api('updateProfile', f); await onDone(); } catch (x) { setErr(x.message); setBusy(false); }
  };
  const field = (label, name, value, attrs = {}) => html`<label class="f"><span>${label}${attrs.required ? ' *' : ''}</span><input name=${name} value=${value || ''} ...${attrs} /></label>`;
  return html`<form class="card" onSubmit=${save}>
    <h3>Edit my details</h3>
    ${field('Name', 'name', me.first, { required: true })}
    ${field('Surname', 'surname', me.surname, { required: true })}
    <label class="f"><span>What should others call you?</span><input name="callMe" maxlength="40" value=${me.callMe || ''} placeholder="e.g. Dr J Josephs, Mrs K Coetzee, or Kate" />
      <small class="muted">This is how your name appears to everyone in EyeLink. Leave empty to show ${me.first} ${me.surname}.</small></label>
    ${field('Cell number', 'phone', showPhone(me.phone), { type: 'tel', required: true })}
    ${!staff && html`
      ${field('Place of work', 'institution', me.institution, { required: true })}
      <label class="f"><span>Profession *</span><select name="profession" required onChange=${e => setProf(e.target.value)}>
        <option value="">Choose…</option>${PROFESSIONS.map(p => html`<option value=${p} selected=${p === prof}>${p}</option>`)}</select></label>
      ${prof === 'Other' && field('Your profession', 'professionOther', PROFESSIONS.includes(me.profession) ? '' : me.profession, { required: true })}`}
    ${field('HPCSA number', 'hpcsa', me.hpcsa)}
    ${field('Degree / qualification', 'degree', me.degree)}
    <label class="f"><span>About me</span><textarea name="about" rows="4" maxlength="1000" placeholder="Special interests, qualifications, practice address, hours, how best to reach you">${me.about || ''}</textarea></label>
    ${err && html`<div class="alert">${err}</div>`}
    <div class="row"><button type="button" class="btn alt" onClick=${onCancel}>Cancel</button>
      <button class="btn" disabled=${busy}>${busy ? 'Saving…' : 'Save my details'}</button></div>
  </form>`;
}

// ---------- on call ----------

function OnCall({ d, sync }) {
  const st = d.status, me = d.me, isMe = st.oncall && st.oncall.id === me.id, cons = me.admin;
  const [staff, setStaff] = useState([]), [busy, setBusy] = useState(false);
  useEffect(() => { api('listStaff').then(r => setStaff(r.staff)).catch(() => {}); }, []);
  const act = async (action, data) => { setBusy(true); try { await api(action, data); await sync(true); } catch (e) { alert(e.message); } setBusy(false); };
  const form = action => e => { e.preventDefault(); act(action, Object.fromEntries(new FormData(e.target))); };
  const receivers = staff.filter(s => RECEIVERS.includes(s.role) && s.id !== me.id);

  return html`<main>
    <div class=${'card status ' + (st.online ? 'ok' : 'off')}>
      <h2>${st.online ? 'Receiving referrals' : st.forced ? 'Offline: referrals blocked' : 'Nobody on call: referrals wait unassigned'}</h2>
      <p>${st.oncall ? html`On call: <b>${st.oncall.name}</b> ${tel(st.oncall.phone)}` : 'Nobody is on call.'}</p>
      ${st.forced && html`<p>Forced offline by ${st.forced.by} at ${fmt(st.forced.at)}: <b>${st.forced.reason}</b></p>`}
    </div>

    ${RECEIVERS.includes(me.role) && !st.oncall && html`<button class="btn big" disabled=${busy} onClick=${() => act('goOnCall')}>Go on call</button>`}
    ${st.oncall && (isMe || cons) && html`<button class="btn big alt" disabled=${busy}
      onClick=${() => confirm(isMe ? 'Go off call? New referrals will wait unassigned until someone goes on call again.' : 'Take ' + st.oncall.name + ' off call? New referrals will wait unassigned until someone goes on call again.') && act('goOffCall')}>
      ${isMe ? 'Go off call' : 'Take ' + st.oncall.name.split(' (')[0] + ' off call'}</button>`}

    ${(isMe || cons) && html`<form class="card" onSubmit=${form('handover')}>
      <h3>${isMe ? 'Hand over to a colleague' : 'Put someone on call'}</h3>
      <select name="toId" required><option value="">Choose colleague…</option>${receivers.filter(s => !st.oncall || s.id !== st.oncall.id).map(s => html`<option value=${s.id}>${s.name}</option>`)}</select>
      <button class="btn" disabled=${busy}>${isMe ? 'Hand over' : 'Set on call'}</button>
    </form>`}

    ${(isMe || cons) && (st.forced
      ? html`<button class="btn big" disabled=${busy} onClick=${() => act('resumeOnline')}>Bring referrals back online</button>`
      : html`<form class="card" onSubmit=${form('forceOffline')}>
          <h3>Take referrals offline</h3>
          <input name="reason" required placeholder="Reason (logged), e.g. in theatre with emergency" />
          <button class="btn alt" disabled=${busy}>Force offline</button>
        </form>`)}

    <p class="muted"><small>You stay on call, day or night, until you go off call or hand over. While nobody is on call, referrals still come in: they wait in Practice patients, unassigned (purple), and the referrer is told the team will respond during working hours. Force offline blocks new referrals completely.</small></p>
  </main>`;
}

// ---------- statistics dashboard (consultants) ----------

const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const dur = m => m == null ? '–' : m < 60 ? Math.round(m) + ' min' : m < 2880 ? (m / 60).toFixed(1) + ' h' : (m / 1440).toFixed(1) + ' d';
const pct = (a, b) => b ? Math.round(100 * a / b) + '%' : '–';
const TARGET_MIN = { red: 15, orange: 180, yellow: 360, green: null };   // upper end of each triage window
const tally = (list, key) => {
  const m = new Map();
  list.forEach(x => { const k = String((typeof key === 'function' ? key(x) : x[key]) || 'Unknown'); m.set(k, (m.get(k) || 0) + 1); });
  return [...m].sort((a, b) => b[1] - a[1]);
};
const topN = (rows, n) => rows.length <= n ? rows : [...rows.slice(0, n), ['Other (' + (rows.length - n) + ' more)', rows.slice(n).reduce((s, r) => s + r[1], 0)]];
const monday = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return d.getTime(); };
const shortDate = t => new Date(t).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' });
const respMin = r => (r.firstResponseAt - r.created) / 60000;
const p90 = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.ceil(0.9 * s.length) - 1]; };
const isReg = n => /\((Registrar|Medical Officer)\)$/.test(n || '');
const isLate = r => !!TARGET_MIN[r.triage] && (!r.firstResponseAt || respMin(r) > TARGET_MIN[r.triage]);   // no reply counts as late
const GRADE_MIN_N = 5;   // fewer timed referrals than this: no grade yet
const grade = (ok, n) => n < GRADE_MIN_N ? null : (ok / n >= 0.9 ? 'A' : ok / n >= 0.75 ? 'B' : ok / n >= 0.6 ? 'C' : ok / n >= 0.4 ? 'D' : 'E');
const GRADE_TONE = { A: 'good', B: 'good', C: 'warn', D: 'bad', E: 'bad' };

// One registrar's on-call record: referrals that arrived while they were on call, plus help given on others' shifts.
function regStats(R, name) {
  const g = R.filter(r => r.oncall === name), timed = g.filter(r => TARGET_MIN[r.triage]), red = g.filter(r => r.triage === 'red');
  const answered = g.filter(r => r.firstResponseAt);
  return {
    name, n: g.length, replied: answered.length, self: g.filter(r => r.firstResponder === name).length,
    tN: timed.length, tOk: timed.filter(r => !isLate(r)).length, late: timed.filter(isLate).length,
    med: median(answered.map(respMin)), slow: p90(answered.map(respMin)),
    red: red.length, redOk: red.filter(r => r.firstResponseAt && respMin(r) <= 15).length,
    unanswered: g.length - answered.length, esc: g.filter(r => r.escalatedAt).length,
    open24: g.filter(r => r.status === 'sent' && Date.now() - r.created > 864e5).length,
    outcomes: R.filter(r => r.assignee === name).length, helped: R.filter(r => r.firstResponder === name && r.oncall !== name).length
  };
}

function RegCard({ x, others }) {
  const gr = grade(x.tOk, x.tN), vs = (a, b, oa, ob) => html`${pct(a, b)} <small class="muted">(others ${pct(oa, ob)})</small>`;
  return html`<div class="regcard">
    <div class="row"><b>${x.name.split(' (')[0]}</b>
      ${gr ? html`<span class=${'grade ' + GRADE_TONE[gr]} title="Grade from % replied within the triage target">${gr}</span>`
        : html`<small class="muted">too few to grade</small>`}</div>
    <dl>
      <dt>On call for</dt><dd>${x.n} referral${x.n === 1 ? '' : 's'}</dd>
      <dt>Within target</dt><dd>${vs(x.tOk, x.tN, others.tOk, others.tN)}</dd>
      <dt>Replied</dt><dd>${vs(x.replied, x.n, others.replied, others.n)}</dd>
      <dt>Answered themself</dt><dd>${vs(x.self, x.n, others.self, others.n)}</dd>
      <dt>Reply time</dt><dd>median ${dur(x.med)} · slowest 10% ${dur(x.slow)}</dd>
      <dt>RED ≤ 15 min</dt><dd>${x.red ? x.redOk + ' of ' + x.red : '–'}</dd>
      <dt>Tardiness</dt><dd>${x.late} late · ${x.unanswered} unanswered · ${x.esc} escalated · ${x.open24} open > 24 h</dd>
      <dt>Helpfulness</dt><dd>${x.outcomes} outcomes given · helped ${x.helped}× when not on call</dd>
    </dl>
  </div>`;
}


function Bars({ rows, total }) {   // ranked horizontal bars, one hue; value at the tip, share in the tooltip
  if (!rows.length) return html`<p class="muted">No data.</p>`;
  const max = Math.max(1, ...rows.map(r => r[1]));
  return html`<div class="hbars">${rows.map(([k, v]) => html`<div class="hbar" title=${k + ': ' + v + (total ? ' (' + pct(v, total) + ')' : '')}>
    <span class="hb-label">${k}</span><span class="hb-track"><i style=${{ width: (100 * v / max) + '%' }}></i></span><span class="hb-val">${v}</span></div>`)}</div>`;
}

function Cols({ rows, every = 1 }) {   // single-series columns; tooltip on each, value on the tallest only
  if (!rows.length) return html`<p class="muted">No data.</p>`;
  const max = Math.max(1, ...rows.map(r => r[1]));
  return html`<div class="cols" role="img" aria-label=${rows.map(r => r[0] + ' ' + r[1]).join(', ')}>${rows.map(([k, v], i) => html`<div class="col" title=${k + ': ' + v}>
    <span class="col-bar"><i style=${{ height: Math.max(v ? 2 : 0, 100 * v / max) + '%' }}></i></span>
    <span class="col-k">${i % every ? '' : k}</span></div>`)}</div>
    <small class="muted">${rows.some(r => r[1]) ? `Peak ${max}. Hover or tap a column for its value.` : 'No referrals in this period.'}</small>`;
}

const Tile = (label, value, sub) => html`<div class="tile"><small>${label}</small><b>${value}</b>${sub && html`<small class="muted">${sub}</small>`}</div>`;

function Stats() {
  const [data, setData] = useState(null), [range, setRange] = useState(365), [err, setErr] = useState('');
  const load = () => { setErr(''); api('stats').then(setData).catch(e => setErr(e.message)); };
  useEffect(() => { load(); }, []);
  if (err) return html`<main><div class="alert">${err}</div></main>`;
  if (!data) return html`<main class="center muted">Loading statistics…</main>`;

  const now = Date.now(), from = range ? now - range * 864e5 : Math.min(now, ...data.refs.map(r => r.created));
  const R = data.refs.filter(r => r.created >= from);
  const resp = R.filter(r => r.firstResponseAt);
  const days = Math.max(7, (now - Math.max(from, Math.min(now, ...R.map(r => r.created)))) / 864e5);   // at least a week, so a short span isn't inflated
  const tri = Object.fromEntries(TRIAGE.map(c => [c, R.filter(r => r.triage === c)]));
  const inTarget = c => tri[c].filter(r => r.firstResponseAt && TARGET_MIN[c] && respMin(r) <= TARGET_MIN[c]).length;
  const offline = R.filter(r => /^Nobody/.test(r.oncall || ''));
  const elsewhere = R.filter(r => r.facility && !/Groote Schuur/.test(r.facility));

  // weekly (last 26 weeks of the range) and monthly volumes, empty periods kept as 0
  const weeks = [];
  for (let w = monday(Math.max(from, now - 26 * 7 * 864e5)); w <= now; w += 7 * 864e5) weeks.push([shortDate(w), R.filter(r => r.created >= w && r.created < w + 7 * 864e5).length]);
  const months = [];
  for (let d = new Date(from); d <= new Date(now); d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
    const a = new Date(d.getFullYear(), d.getMonth(), 1).getTime(), b = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
    months.push([new Date(a).toLocaleDateString('en-ZA', { month: 'short', year: '2-digit' }), R.filter(r => r.created >= a && r.created < b).length]);
  }
  const hours = Array.from({ length: 24 }, (_, h) => [String(h).padStart(2, '0'), R.filter(r => new Date(r.created).getHours() === h).length]);
  const dows = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n, i) => [n, R.filter(r => (new Date(r.created).getDay() + 6) % 7 === i).length]);

  // registrar / MO performance: graded on replies within the triage target, compared with all the other registrars pooled
  const regNames = [...new Set(R.flatMap(r => [r.oncall, r.firstResponder, r.assignee]).filter(isReg))];
  const regs = regNames.map(n => regStats(R, n));
  const pool = list => list.reduce((a, x) => { for (const k of ['n', 'replied', 'self', 'tN', 'tOk']) a[k] += x[k]; return a; }, { n: 0, replied: 0, self: 0, tN: 0, tOk: 0 });
  const rate = x => x.tN ? x.tOk / x.tN : 2;   // ungraded last
  regs.sort((a, b) => rate(a) - rate(b) || b.n - a.n);
  const team = pool(regs);
  const answered = tally(R.filter(r => r.assignee), 'assignee').map(([name, n]) => ({
    name, n, acc: R.filter(r => r.assignee === name && r.status === 'accepted').length, adv: R.filter(r => r.assignee === name && r.status === 'advised').length
  }));
  const L = data.log.filter(l => l.ts >= from);
  const forced = L.filter(l => l.action === 'force offline');

  return html`<main class="stats">
    <div class="row"><h2>Statistics</h2><button type="button" class="link" onClick=${load}>Refresh</button></div>
    <div class="seg">${[[30, '30 days'], [90, '90 days'], [365, '12 months'], [0, 'All time']].map(([v, t]) =>
      html`<button type="button" class=${range === v ? 'on' : ''} onClick=${() => setRange(v)}>${t}</button>`)}</div>

    <div class="tiles">
      ${Tile('Referrals', R.length, (R.length / days * 7).toFixed(1) + ' per week')}
      ${Tile('Awaiting outcome now', data.refs.filter(r => r.status === 'sent').length, data.refs.filter(r => r.status === 'sent' && !r.firstResponseAt).length + ' unreplied')}
      ${Tile('Responded', pct(resp.length, R.length), resp.length + ' of ' + R.length)}
      ${Tile('Median first response', dur(median(resp.map(respMin))))}
      ${Tile('RED answered ≤ 15 min', pct(inTarget('red'), tri.red.length), inTarget('red') + ' of ' + tri.red.length)}
      ${Tile('Sent while offline', offline.length, pct(offline.length, R.length) + ' (24 h drafts)')}
    </div>

    <section class="card"><h3>Registrar performance</h3>
      <small class="muted">Each referral counts for whoever was on call when it arrived. Grade = % replied within the triage target
        (RED 15 min, ORANGE 3 h, YELLOW 6 h; no reply counts as late): A ≥ 90%, B ≥ 75%, C ≥ 60%, D ≥ 40%, E below. Needs attention first.</small>
      <div class="tiles">
        ${Tile('Team within target', pct(team.tOk, team.tN), team.tOk + ' of ' + team.tN)}
        ${Tile('On-call answered themself', pct(team.self, team.n), 'rest picked up by colleagues')}
      </div>
      ${regs.length ? regs.map(x => html`<${RegCard} x=${x} others=${pool(regs.filter(o => o !== x))} />`) : html`<p class="muted">No registrar data in this period yet.</p>`}
    </section>

    <section class="card"><h3>Triage</h3>
      <div class="segbar">${TRIAGE.map(c => tri[c].length ? html`<i class=${c} style=${{ flex: tri[c].length }} title=${TRIAGE_INFO[c].label + ': ' + tri[c].length}></i>` : '')}</div>
      <div class="legend">${TRIAGE.map(c => html`<span><i class=${'dot ' + c}></i>${TRIAGE_INFO[c].label} ${tri[c].length} (${pct(tri[c].length, R.length)})</span>`)}</div>
    </section>

    <section class="card"><h3>Response time by triage</h3>
      <table><thead><tr><th>Triage</th><th>n</th><th>Responded</th><th>Median</th><th>Within target</th></tr></thead><tbody>
        ${TRIAGE.map(c => { const g = tri[c].filter(r => r.firstResponseAt); return html`<tr><td><i class=${'dot ' + c}></i> ${TRIAGE_INFO[c].label}</td><td>${tri[c].length}</td>
          <td>${pct(g.length, tri[c].length)}</td><td>${dur(median(g.map(respMin)))}</td>
          <td>${TARGET_MIN[c] ? pct(inTarget(c), tri[c].length) + ' (≤ ' + dur(TARGET_MIN[c]) + ')' : 'routine'}</td></tr>`; })}
      </tbody></table>
    </section>

    <section class="card"><h3>Referrals per week</h3><${Cols} rows=${weeks} every=${Math.ceil(weeks.length / 6)} /></section>
    ${months.length > 1 && html`<section class="card"><h3>Referrals per month</h3><${Cols} rows=${months} every=${Math.ceil(months.length / 8)} /></section>`}

    <section class="card"><h3>Outcomes given</h3>
      <div class="tiles">
        ${Tile('Accepted', R.filter(r => r.status === 'accepted').length, pct(R.filter(r => r.status === 'accepted').length, R.length))}
        ${Tile('Management advised', R.filter(r => r.status === 'advised').length, pct(R.filter(r => r.status === 'advised').length, R.length))}
        ${Tile('Median to acceptance', dur(median(R.filter(r => r.acceptedAt).map(r => (r.acceptedAt - r.created) / 60000))))}
      </div>
      <table><thead><tr><th>Doctor</th><th>Outcomes</th><th>Accepted</th><th>Advised</th></tr></thead><tbody>
        ${answered.map(a => html`<tr><td>${a.name.split(' (')[0]}</td><td>${a.n}</td><td>${a.acc}</td><td>${a.adv}</td></tr>`)}
      </tbody></table>
      <h4>Clinics booked</h4><${Bars} rows=${topN(tally(R.filter(r => r.clinic), 'clinic'), 10)} />
    </section>

    <section class="card"><h3>Patients</h3>
      <h4>Sex</h4><${Bars} rows=${tally(R.filter(r => r.sex), 'sex')} total=${R.length} />
      <h4>Age at referral</h4><${Bars} rows=${[['Under 2', 0, 2], ['2-17', 2, 18], ['18-39', 18, 40], ['40-59', 40, 60], ['60-79', 60, 80], ['80+', 80, 200]].map(([k, a, b]) =>
        [k, R.filter(r => r.ageY != null && r.ageY >= a && r.ageY < b).length])} total=${R.length} /></section>
    <section class="card"><h3>Referring facility</h3><${Bars} rows=${topN(tally(R, 'institution'), 15)} total=${R.length} /></section>
    <section class="card"><h3>Referrer profession</h3><${Bars} rows=${tally(R, 'profession')} total=${R.length} /></section>
    <section class="card"><h3>Top diagnoses</h3><${Bars} rows=${topN(tally(R, 'reason'), 15)} total=${R.length} /></section>
    <section class="card"><h3>Drainage (referral path)</h3>
      <small class="muted">${elsewhere.length} referral${elsewhere.length === 1 ? '' : 's'} (${pct(elsewhere.length, R.length)}) from areas that don't drain to Groote Schuur.</small>
      <${Bars} rows=${topN(tally(R, 'facility'), 10)} total=${R.length} /></section>
    <section class="card"><h3>Top suburbs</h3><${Bars} rows=${topN(tally(R, 'suburb'), 15)} total=${R.length} /></section>

    <section class="card"><h3>Time of day</h3><${Cols} rows=${hours} every=${3} /></section>
    <section class="card"><h3>Day of week</h3><${Cols} rows=${dows} /></section>

    <section class="card"><h3>Service</h3>
      <div class="tiles">
        ${Tile('Forced offline', forced.length)}
        ${Tile('Handovers', L.filter(l => l.action === 'handover').length)}
        ${Tile('VA by EyeLink test', pct(R.filter(r => r.vaTest).length, R.length))}
      </div>
      ${forced.length > 0 && html`<h4>Recent offline reasons</h4><ul>${forced.slice(-8).reverse().map(l => html`<li><small>${fmt(l.ts)} · ${l.by.split(' (')[0]}: ${l.reason}</small></li>`)}</ul>`}
    </section>

    <section class="card"><h3>Users</h3>
      <div class="tiles">
        ${Tile('Referrers', data.users.filter(u => u.role === 'referrer').length)}
        ${Object.keys(ROLES).map(k => Tile(ROLES[k] + 's', data.users.filter(u => u.role === k).length))}
      </div>
      <h4>Referrers by profession</h4><${Bars} rows=${tally(data.users.filter(u => u.role === 'referrer'), 'profession')} />
    </section>
    <p class="muted"><small>A copy is written to the Google Sheet every night (Export Referrals, Export Messages, Export Users, Export Log tabs): File > Download > Microsoft Excel for your own analysis.</small></p>
  </main>`;
}

// ---------- approvals (consultants) ----------

function Approvals({ d, sync }) {
  const [data, setData] = useState(null), [open, setOpen] = useState(false);
  const load = () => api('pendingUsers').then(setData).catch(e => alert(e.message));
  useEffect(() => { load(); }, []);
  const act = async (action, args) => { try { await api(action, args); load(); sync(true); } catch (e) { alert(e.message); } };
  // a password-reset link to send by WhatsApp / SMS when someone can't get the email
  const recovery = async u => {
    try {
      const r = await api('recoveryLink', { id: u.id }), text = 'EyeLink GSH: tap this link to set a new password: ' + r.link;
      if (navigator.share) await navigator.share({ text }).catch(() => {});
      else { await navigator.clipboard.writeText(text).catch(() => {}); alert('Link copied. Send it to ' + r.name + ' (' + r.phone + ') by WhatsApp or SMS.'); }
    } catch (e) { alert(e.message); }
  };
  if (!data) return html`<main class="center muted">Loading…</main>`;
  return html`<main>
    <h2>Awaiting approval</h2>
    ${!data.users.length && html`<p class="muted">None.</p>`}
    ${data.users.map(u => html`<form class="card" onSubmit=${e => { e.preventDefault(); act('approve', { id: u.id, role: e.target.role.value }); }}>
      <b>${u.first} ${u.surname}</b><br /><small>${u.email} · ${tel(u.phone)}</small>
      <label class="f"><span>Role</span><select name="role">${Object.keys(ROLES).map(k => html`<option value=${k} selected=${k === u.role}>${ROLES[k]}</option>`)}</select></label>
      <div class="row"><button class="btn">Approve</button><button type="button" class="btn alt" onClick=${() => confirm('Reject ' + u.first + '?') && act('reject', { id: u.id })}>Reject</button></div>
    </form>`)}

    <h2>Pre-approved, not signed up yet (${data.waiting.length})</h2>
    <p class="muted"><small>They're approved automatically when they sign up with this cell number and surname. Edit the list in the Sheet's Invites tab.</small></p>
    ${data.waiting.map(w => html`<div class="row card"><span><b>${w.surname}</b> · ${ROLES[w.role] || w.role}</span>${tel(w.phone)}</div>`)}

    <h2>People with access (${data.staff.length} staff, ${(data.referrers || []).length} referrers)</h2>
    <button type="button" class="link" onClick=${() => setOpen(!open)}>${open ? 'Hide' : 'Show'} people, reset links and remove access</button>
    ${open && [...data.staff, ...(data.referrers || [])].map(u => html`<div class="card">
      <b>${u.name}</b><br /><small>${u.institution ? u.institution + ' · ' : ''}${u.email} · ${tel(u.phone)}${u.approvedBy ? ' · approved by ' + u.approvedBy : ''}</small>
      ${u.id !== d.me.id && html`<div class="row">
        <button type="button" class="btn alt sm" onClick=${() => recovery(u)}>Send reset link</button>
        <button type="button" class="btn alt sm" onClick=${() => confirm('Remove EyeLink access for ' + u.name + '?') && act('revoke', { id: u.id })}>Remove access</button>
      </div>`}
    </div>`)}
  </main>`;
}

// ---------- me ----------

// Profile photo or initials; photos are private Firebase Storage files, fetched once and cached like attachments.
function Avatar({ u, size = 36 }) {
  const [url, setUrl] = useState(u.photo ? fileCache.get(u.photo) : null);
  useEffect(() => {
    if (!u.photo) { setUrl(null); return; }
    fileUrl(u.photo).then(setUrl).catch(() => setUrl(null));   // photos/{uid}?v=… : the version makes a new photo download fresh
  }, [u.photo]);
  const initials = ((u.first || u.name || '?')[0] + (u.surname || '')[0]).toUpperCase();
  return url ? html`<img class="avatar" src=${url} alt="" style=${{ width: size + 'px', height: size + 'px' }} />`
    : html`<span class="avatar initials" style=${{ width: size + 'px', height: size + 'px', fontSize: size * 0.4 + 'px' }} aria-hidden="true">${initials}</span>`;
}

// Square-crop and shrink a photo on the phone (256 px JPEG) before uploading.
async function squarePhoto(file) {
  const bmp = await createImageBitmap(file), side = Math.min(bmp.width, bmp.height), c = document.createElement('canvas');
  c.width = c.height = 256;
  c.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256);
  return new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.85));
}

function Me({ d, sync }) {
  const u = d.me, [edit, setEdit] = useState(false), [busy, setBusy] = useState('');
  if (edit) return html`<main><${ProfileForm} me=${u} onCancel=${() => setEdit(false)} onDone=${async () => { await sync(true); setEdit(false); }} /></main>`;
  const logout = logOut;
  const photo = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    setBusy('Uploading photo…');
    try { await uploadBytes(sref(storage, 'photos/' + u.id), await squarePhoto(f), { contentType: 'image/jpeg' }); await api('setPhoto', { on: true }); } catch (x) { alert(x.message); }
    setBusy('');
  };
  const removePhoto = async () => { setBusy('Removing…'); try { await api('setPhoto', { on: false }); } catch (x) { alert(x.message); } setBusy(''); };
  return html`<main>
    <a href="#" class="back-top">‹ Back to referrals</a>
    <div class="card profile">
      <${Avatar} u=${u} size=${96} />
      <div class="grow">
        <h2>${short(u.name)}</h2>
        <small class="muted">${ROLES[u.role] || u.profession || 'Referrer'} · ${u.institution}</small>
        <div class="row">
          <label class="btn alt sm">📷 ${u.photo ? 'Change photo' : 'Add photo'}<input type="file" hidden accept="image/*" onChange=${photo} /></label>
          ${u.photo && html`<button type="button" class="link" onClick=${removePhoto}>Remove</button>`}
        </div>
        ${busy && html`<small class="muted">${busy}</small>`}
      </div>
    </div>
    <div class="card">
      <dl>
        <dt>Others call me</dt><dd>${short(u.name)}</dd>
        <dt>Email</dt><dd>${u.email}</dd>
        <dt>Cell</dt><dd>${showPhone(u.phone)}</dd>
        <dt>Place of work</dt><dd>${u.institution}</dd>
        ${u.profession && html`<dt>Profession</dt><dd>${u.profession}</dd>`}
        ${u.hpcsa && html`<dt>HPCSA</dt><dd>${u.hpcsa}</dd>`}
        ${u.degree && html`<dt>Qualification</dt><dd>${u.degree}</dd>`}
      </dl>
      ${u.about ? html`<p class="pre">${u.about}</p>` : html`<p class="muted"><small>Add something about yourself (interests, practice address, hours) with Edit my details.</small></p>`}
      <button class="btn alt sm" onClick=${() => setEdit(true)}>Edit my details</button>
    </div>
    <button class="btn big" onClick=${enablePush}>🔔 Turn on notifications for this phone</button>
    <button class="btn alt" onClick=${async () => {
      try {
        const t = await api('testPush');
        alert(!t.configured ? 'The server key for notifications (FCM_SERVICE_ACCOUNT) is not set up yet.'
          : !t.devices ? 'No phone of yours is registered. Tap "Turn on notifications for this phone" first.'
          : t.ok ? 'Test sent to ' + t.ok + ' of your device(s). It should appear within a few seconds.'
          : 'Sending failed: ' + t.results.join(', '));
      } catch (e) { alert(e.message); }
    }}>Send a test notification</button>
    <p class="muted"><small>iPhone: open this page in Safari, tap Share, then "Add to Home Screen", and turn on notifications from the home-screen app.</small></p>
    <${Support} me=${u} />
    <button class="btn alt" onClick=${logout}>Log out</button>
  </main>`;
}

// Support form: the message is emailed to the support address, which only the server knows.
function Support({ me, open: start, onClose }) {
  const [open, setOpen] = useState(!!start), [busy, setBusy] = useState(false), [msg, setMsg] = useState('');
  if (!open) return html`<button type="button" class="btn alt" onClick=${() => setOpen(true)}>✉️ Contact support</button>`;
  const close = () => { setOpen(false); setMsg(''); onClose && onClose(); };
  const send = async e => {
    e.preventDefault(); setBusy(true); setMsg('');
    const f = Object.fromEntries(new FormData(e.target));
    try { await api('support', { ...f, who: me ? me.name + ' (' + me.email + ')' : 'not logged in', diag: diag() }); e.target.reset(); setMsg("Sent. We'll get back to you by email or phone."); }
    catch (x) { setMsg(x.message); }
    setBusy(false);
  };
  return html`<form class="card" onSubmit=${send}>
    <h3>Contact support</h3>
    <p class="muted"><small>Problems logging in, a bug, or a question about EyeLink. For patient emergencies phone the GSH switchboard: 021 404 9111.</small></p>
    <label class="f"><span>Your name *</span><input name="name" required value=${me ? (me.first || '') + ' ' + me.surname : ''} /></label>
    <label class="f"><span>Email or cell number to reach you *</span><input name="contact" required value=${me ? me.email : ''} /></label>
    <label class="f"><span>Message *</span><textarea name="message" rows="5" required maxlength="3000"></textarea></label>
    <div class="row"><button type="button" class="btn alt" onClick=${close}>Close</button><button class="btn" disabled=${busy}>${busy ? 'Sending…' : 'Send'}</button></div>
    ${msg && html`<div class="alert">${msg}</div>`}
  </form>`;
}

// ---------- login / sign up / reset ----------

const SPAM_TIP = ' Not in your inbox? Check Spam and Promotions and search "EyeLink". Tap "Not spam" so future emails arrive normally.';
const APP_HOME = location.origin + location.pathname;
const authMsg = e => {   // Firebase login errors in plain words
  const c = String(e && e.code || '');
  return /invalid-credential|wrong-password|user-not-found|invalid-email/.test(c) ? 'Wrong email/cell number or password'
    : /too-many-requests/.test(c) ? 'Too many attempts. Wait a few minutes or reset your password.'
    : /email-already-in-use/.test(c) ? 'This email is already registered. Please use "Forgot password?" to get into your account.'
    : /weak-password/.test(c) ? 'Password must be at least 8 characters'
    : /network-request-failed/.test(c) ? 'No connection. Check your signal and try again.'
    : (e && e.message) || 'Something went wrong';
};
const field = (label, name, attrs = {}) => html`<label class="f" key=${name}><span>${label}${attrs.required ? ' *' : ''}</span><input name=${name} ...${attrs} /></label>`;
const AuthShell = ({ children }) => html`<div class="auth">
  <img src="ophthalmology-logo.png" class="logo" alt="UCT Ophthalmology" />
  <h1>EyeLink <span>GSH</span></h1>
  <p class="muted">Referrals to Groote Schuur Hospital Ophthalmology</p>
  ${children}
</div>`;

// the EyeLink part of an account: who you are, how to reach you, what you do (used at sign-up and if that step was interrupted)
function ProfileFields({ staff, setStaff, prof, setProf }) {
  return html`
    <div class="seg"><button type="button" class=${!staff ? 'on' : ''} onClick=${() => setStaff(false)}>I refer patients</button>
      <button type="button" class=${staff ? 'on' : ''} onClick=${() => setStaff(true)}>GSH Ophthalmology staff</button></div>
    ${field('Name', 'name', { required: true })}
    ${field('Surname', 'surname', { required: true })}
    ${field('What should others call you?', 'callMe', { required: true, maxlength: 40, placeholder: 'e.g. Dr J Josephs, Mrs K Coetzee, or Kate' })}
    ${field('Cell number', 'phone', { type: 'tel', required: true, placeholder: '082 123 4567' })}
    ${staff ? html`<label class="f"><span>Role *</span><select name="staffRole" required><option value="">Choose…</option>
        ${Object.keys(ROLES).map(k => html`<option value=${k}>${ROLES[k]}</option>`)}</select><small>A consultant approves staff accounts. If GSH pre-registered your cell number and surname, you're in straight away.</small></label>`
      : html`${field('Institution / place of work', 'institution', { required: true })}
        <label class="f"><span>Profession *</span><select name="profession" required onChange=${e => setProf(e.target.value)}>
          <option value="">Choose…</option>${PROFESSIONS.map(p => html`<option value=${p} selected=${p === prof}>${p}</option>`)}</select></label>
        ${prof === 'Other' && field('Your profession', 'professionOther', { required: true })}
        ${field('HPCSA number', 'hpcsa')}
        ${field('Degree / qualification', 'degree')}`}`;
}
const profileOf = (f, staff) => {
  if (!normPhone(f.phone)) throw new Error('Enter a valid cell number, e.g. 082 123 4567');
  const out = { name: f.name, surname: f.surname, callMe: f.callMe, phone: f.phone };
  if (staff) out.staffRole = f.staffRole;
  else Object.assign(out, { institution: f.institution, profession: f.profession === 'Other' ? f.professionOther : f.profession, hpcsa: f.hpcsa, degree: f.degree });
  return out;
};

function Auth() {
  const [mode, setMode] = useState('login'), [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const [staff, setStaff] = useState(false), [prof, setProf] = useState('');
  const submit = fn => async e => {
    e.preventDefault(); setMsg(''); setBusy(true);
    try { await fn(Object.fromEntries(new FormData(e.target))); } catch (x) { setMsg(authMsg(x)); }
    setBusy(false);
  };
  // email, or the account's cell number (the server checks the password, then tells us which email to log in with)
  const login = submit(async f => {
    const who = f.email.trim();
    try { localStorage.setItem('lastLogin', who); } catch (e) {}
    const email = /@/.test(who) ? who : (await api('phoneLogin', { phone: who, password: f.password })).email;
    await signInWithEmailAndPassword(auth, email, f.password);
  });
  const signup = submit(async f => {
    if (f.password !== f.password2) throw new Error('Passwords do not match');
    const profile = profileOf(f, staff);
    try { localStorage.setItem('pendingProfile', JSON.stringify({ email: f.email.trim().toLowerCase(), profile })); } catch (e) {}
    const cred = await createUserWithEmailAndPassword(auth, f.email.trim(), f.password);
    await sendEmailVerification(cred.user, { url: APP_HOME }).catch(() => {});   // the profile is saved once the email is confirmed
  });
  const reset = submit(async f => {
    const who = f.email.trim();
    if (/@/.test(who)) await sendPasswordResetEmail(auth, who, { url: APP_HOME }).catch(e => { if (!/user-not-found/.test(e.code || '')) throw e; });
    else await api('resetByPhone', { phone: who });
    setMsg('If that matches an account, we have emailed it a link to set a new password.' + SPAM_TIP + " Can't get the email? Ask a GSH consultant to send you a reset link by WhatsApp.");
  });

  return html`<${AuthShell}>
    ${mode === 'support' ? html`<${Support} open=${true} onClose=${() => setMode('login')} />`
    : mode === 'login' ? html`<form class="card" onSubmit=${login}>
        ${field('Email or cell number', 'email', { required: true, autocomplete: 'username', autocapitalize: 'off', value: (() => { try { return localStorage.getItem('lastLogin') || ''; } catch (e) { return ''; } })() })}
        ${field('Password', 'password', { type: 'password', required: true, autocomplete: 'current-password' })}
        <button class="btn big" disabled=${busy}>${busy ? 'Logging in…' : 'Log in'}</button>
        <div class="row"><button type="button" class="link" onClick=${() => { setMode('signup'); setMsg(''); }}>Create account</button>
          <button type="button" class="link" onClick=${() => { setMode('reset'); setMsg(''); }}>Forgot password?</button></div>
        ${navigator.standalone === false && html`<p class="muted"><small><b>Stay logged in on iPhone:</b> open this page in Safari (not inside another app), tap Share, then "Add to Home Screen", and use EyeLink from that icon.</small></p>`}
      </form>`
    : mode === 'signup' ? html`<form class="card" onSubmit=${signup}>
        <p><b>Create account</b><br /><small class="muted">After this we email you a link to confirm your address.</small></p>
        ${field('Email', 'email', { type: 'email', required: true, autocomplete: 'email', autocapitalize: 'off' })}
        <${ProfileFields} staff=${staff} setStaff=${setStaff} prof=${prof} setProf=${setProf} />
        ${field('Password', 'password', { type: 'password', required: true, minlength: 8, autocomplete: 'new-password' })}
        ${field('Confirm password', 'password2', { type: 'password', required: true, minlength: 8, autocomplete: 'new-password' })}
        <button class="btn big" disabled=${busy}>${busy ? 'Creating your account…' : 'Create account'}</button>
        <button type="button" class="link" onClick=${() => { setMode('login'); setMsg(''); }}>I already have an account</button>
      </form>`
    : html`<form class="card" onSubmit=${reset}>
        <p><b>Forgot password</b><br /><small class="muted">We email you a link to set a new password.</small></p>
        ${field('Email or cell number', 'email', { required: true, autocapitalize: 'off' })}
        <button class="btn big" disabled=${busy}>Email me a link</button>
        <button type="button" class="link" onClick=${() => { setMode('login'); setMsg(''); }}>Back to log in</button>
      </form>`}
    ${mode !== 'support' && html`<button type="button" class="link" onClick=${() => { setMode('support'); setMsg(''); }}>Need help? Contact support</button>`}
    ${msg && html`<div class="alert">${msg}${/already registered/.test(msg) && html`<br /><button type="button" class="btn" onClick=${() => { setMode('reset'); setMsg(''); }}>Forgot password?</button>`}</div>`}
  </${AuthShell}>`;
}

// signed up, email not confirmed yet: tap the link in the email, then come back
function Verify({ user }) {
  const [msg, setMsg] = useState(''), [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true); setMsg('');
    try { await user.reload(); if (auth.currentUser.emailVerified) { await auth.currentUser.getIdToken(true); location.reload(); } else setMsg('Not confirmed yet. Tap the link in the email first.' + SPAM_TIP); }
    catch (e) { setMsg(authMsg(e)); }
    setBusy(false);
  };
  useEffect(() => { const f = () => { if (!document.hidden) user.reload().then(() => { if (auth.currentUser && auth.currentUser.emailVerified) location.reload(); }).catch(() => {}); };
    document.addEventListener('visibilitychange', f); return () => document.removeEventListener('visibilitychange', f); }, []);
  return html`<${AuthShell}><div class="card">
    <b>Confirm your email</b>
    <p>We emailed a link to <b>${user.email}</b>. Tap it, then come back here.</p>
    <button class="btn big" disabled=${busy} onClick=${check}>I've confirmed it</button>
    <div class="row"><button type="button" class="link" onClick=${() => sendEmailVerification(user, { url: APP_HOME }).then(() => setMsg('Sent again.' + SPAM_TIP)).catch(e => setMsg(/too-many/.test(e.code || '') ? 'An email was sent a moment ago. Wait a few minutes before asking again.' + SPAM_TIP : authMsg(e)))}>Send the email again</button>
      <button type="button" class="link" onClick=${logOut}>Log out</button></div>
  </div>${msg && html`<div class="alert">${msg}</div>`}</${AuthShell}>`;
}

// the login exists but its EyeLink profile wasn't saved (e.g. signal lost during sign-up)
function CompleteProfile({ user }) {
  const [staff, setStaff] = useState(false), [prof, setProf] = useState(''), [msg, setMsg] = useState(''), [busy, setBusy] = useState(false), [ask, setAsk] = useState(false);
  useEffect(() => {
    let p = null; try { const x = JSON.parse(localStorage.getItem('pendingProfile')); if (x && x.email === String(user.email || '').toLowerCase()) p = x.profile; } catch (e) {}   // only this account's own answers
    // the sign-up form's answers are still on this phone: finish with those; otherwise someone from the old EyeLink: bring their profile across
    (p ? api('completeSignup', p).then(() => { try { localStorage.removeItem('pendingProfile'); } catch (e) {} })
      : api('completeSignup', { fromSheet: true }).then(r => { if (r.legacy === false) setAsk(true); }))
      .catch(e => { setMsg(e.message); setAsk(true); });
  }, []);
  if (!ask && !msg) return html`<div class="center muted">Setting up your account…</div>`;
  const save = async e => {
    e.preventDefault(); setBusy(true); setMsg('');
    try { await api('completeSignup', profileOf(Object.fromEntries(new FormData(e.target)), staff)); } catch (x) { setMsg(x.message); }
    setBusy(false);
  };
  return html`<${AuthShell}><form class="card" onSubmit=${save}>
    <p><b>Finish your account</b><br /><small class="muted">${user.email}</small></p>
    <${ProfileFields} staff=${staff} setStaff=${setStaff} prof=${prof} setProf=${setProf} />
    <button class="btn big" disabled=${busy}>Save</button>
    <button type="button" class="link" onClick=${logOut}>Log out</button>
  </form>${msg && html`<div class="alert">${msg}</div>`}</${AuthShell}>`;
}

// staff account waiting for a consultant (or removed / rejected)
function Waiting({ me }) {
  return html`<${AuthShell}><div class="card">
    ${me.status === 'pending' ? html`<b>Account awaiting approval</b><p>A GSH Ophthalmology consultant needs to approve your staff account. This page opens EyeLink by itself once you're approved.</p>`
      : html`<b>This account is not active</b><p>Contact GSH Ophthalmology if you think this is a mistake.</p>`}
    <button type="button" class="link" onClick=${logOut}>Log out</button>
  </div><${Support} me=${null} /></${AuthShell}>`;
}

// Home-screen apps keep an open page for days. Whenever the app comes back into view (and every 5 min),
// compare our ?v= with the live index.html and reload if a newer release is out — unless something is half-typed.
const myVer = new URL(import.meta.url).searchParams.get('v');
const checkUpdate = async () => {
  if (document.hidden || !myVer) return;
  try {
    const m = (await (await fetch('index.html', { cache: 'no-cache' })).text()).match(/app\.js\?v=(\d+)/);
    const typing = location.hash === '#/new' || [...document.querySelectorAll('textarea,input')]
      .some(x => !['search', 'checkbox', 'radio', 'hidden'].includes(x.type) && x.value.trim());
    if (m && m[1] !== myVer && !typing) location.reload();
  } catch (e) {}
};
document.addEventListener('visibilitychange', checkUpdate);
setInterval(checkUpdate, 5 * 60e3);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
render(html`<${App} />`, document.getElementById('app'));
