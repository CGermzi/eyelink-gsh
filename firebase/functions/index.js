// EyeLink GSH — Cloud Functions. Design: ../DESIGN.md
// Phones read Firestore live; this file does every change that needs more than "my own document".
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const quietStore = new AsyncLocalStorage();   // test accounts (@example.com) never notify real people

admin.initializeApp();
const db = admin.firestore(), fauth = admin.auth(), bucket = admin.storage().bucket(), FV = admin.firestore.FieldValue;
setGlobalOptions({ region: 'us-central1', maxInstances: 10, memory: '256MiB' });

// shared.js (copied from ../../backend before deploy): triage, roles, ID-number checks — same code as the app
const S = new Function(fs.readFileSync(path.join(__dirname, 'shared.js'), 'utf8') +
  '\nreturn { TRIAGE, TRIAGE_INFO, ROLES, RECEIVERS, KIT, VA_OPTIONS, parseSAID, ageOn, normPhone, displayName };')();
const { TRIAGE, TRIAGE_INFO, ROLES, RECEIVERS, KIT, VA_OPTIONS, parseSAID, ageOn, normPhone, displayName } = S;

const env = k => process.env[k] || '';
const APP_URL = 'https://cgermzi.github.io/eyelink-gsh/';
const WEB_API_KEY = 'AIzaSyCXFr8K3FuL6-Fss3WnZmIX1YdIEkn06Ug';   // public web identifier (same as config.js)
const RED_MS = 15 * 60e3;
// PAUSED while testing (owner, 2026-12-04): an unanswered RED with nobody on call does not page the consultants/owner. Set true at launch.
const RED_ALERT_WHEN_NOBODY_ON_CALL = false;
const DEFAULT_SETTINGS = {
  offline_message: 'GSH Ophthalmology is not receiving referrals right now. For RED ophthalmic emergencies, phone the ophthalmology registrar on call via the GSH switchboard: 021 404 9111.',
  auto_reply: 'Thank you for your referral to GSH Ophthalmology. We handle high volumes while running a clinical service, so please bear with us.',
  app_url: APP_URL, extra_holidays: '', support_email: '', banner: ''   // banner: a message on every screen (Sheet > Settings), e.g. during an outage
};

// ---------- small helpers ----------
const clean = (s, max) => String(s == null || typeof s === 'object' ? '' : s).trim().slice(0, max || 300);   // objects/arrays never become text
const sid = x => typeof x === 'string' && /^[\w-]{1,128}$/.test(x) ? x : '';   // a document id: anything else is "not found"
const arr = x => Array.isArray(x) ? x : [];
const isRole = x => typeof x === 'string' && Object.prototype.hasOwnProperty.call(ROLES, x);
const isKit = x => typeof x === 'string' && Object.prototype.hasOwnProperty.call(KIT, x);
const isOwner = u => !!env('OWNER_EMAIL') && u.email === normEmail(env('OWNER_EMAIL'));
const normEmail = e => { e = String(e || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : ''; };
const fail = (msg, code) => { throw new HttpsError(code || 'failed-precondition', msg); };
const bad = (msg, field) => { throw new HttpsError('invalid-argument', msg, { field }); };
const need = (o, keys) => keys.forEach(k => { if (!clean(o[k])) bad('Missing: ' + k.replace(/([A-Z])/g, ' $1').toLowerCase(), k); });
const uniq = a => a.filter((x, i) => x && a.indexOf(x) === i);
const hex = n => crypto.randomBytes(n).toString('hex');
const sast = t => new Date((t || Date.now()) + 2 * 3600e3);   // read with getUTC*: South Africa has no daylight saving
const ymd = t => { const d = sast(t); return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2); };
const dateText = t => sast(t).toLocaleDateString('en-ZA', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const isAdmin = u => u.role === 'consultant' || (!!env('OWNER_EMAIL') && u.email === normEmail(env('OWNER_EMAIL')));
const R = id => db.collection('referrals').doc(id);
const newRefId = () => { const s = sast(); return 'R' + String(s.getUTCFullYear()).slice(2) + ('0' + (s.getUTCMonth() + 1)).slice(-2) + ('0' + s.getUTCDate()).slice(-2) + '-' + hex(2).toUpperCase(); };
const invKey = x => String(x || '').toLowerCase().replace(/[^a-z]/g, '');   // invite surnames compare on letters only

async function log(action, by, target, reason) {
  await db.collection('log').add({ ts: Date.now(), action, byId: by ? by.id : '', by: by ? displayName(by) : 'system',
    target: target ? (target.id ? displayName(target) : String(target)) : '', reason: reason || '' });
}
async function noteOnce(action, reason) {   // a Log row at most every 10 min per action
  const ref = db.doc('meta/note_' + action.replace(/\W/g, '_')), d = await ref.get();
  if (d.exists && Date.now() - d.get('at') < 600e3) return;
  await ref.set({ at: Date.now() });
  await log(action, null, null, reason);
}
// rate limit: at most n per window ms for this key
async function limit(key, n, ms, msg) {
  const ref = db.doc('limits/' + crypto.createHash('sha256').update(key).digest('hex').slice(0, 32));
  const ok = await db.runTransaction(async tx => {
    const d = await tx.get(ref), now = Date.now(), x = d.exists && now < d.get('until') ? d.data() : { n: 0, until: now + ms };
    if (x.n >= n) return false;
    tx.set(ref, { n: x.n + 1, until: x.until });
    return true;
  });
  if (!ok) fail(msg || 'Too many attempts. Try again later.', 'resource-exhausted');
}

// ---------- users ----------
const ucache = new Map();   // short-lived: names/phones of other people
async function user(id, fresh) {
  id = sid(id);
  if (!id) return null;
  const c = ucache.get(id);
  if (!fresh && c && Date.now() - c.at < 20e3) return c.u;
  const d = await db.doc('users/' + id).get(), u = d.exists ? { id, ...d.data() } : null;
  ucache.set(id, { u, at: Date.now() });
  return u;
}
const pub = u => ({ id: u.id, name: displayName(u), first: u.name, surname: u.surname, role: u.role, email: u.email, phone: u.phone, institution: u.institution,
  profession: u.profession, hpcsa: u.hpcsa, degree: u.degree, about: u.about, photo: u.photo, callMe: u.callMe, admin: isAdmin(u) });
async function claims(u) {   // rules read these instead of the user document
  await fauth.setCustomUserClaims(u.id, { role: u.role, active: u.status === 'active', admin: isAdmin(u) })
    .catch(e => { if (e.code !== 'auth/user-not-found') throw e; });   // the login was deleted: the profile status is what counts
}
async function phoneTaken(phone, uid) {
  const q = await db.collection('users').where('phone', '==', phone).get();
  return q.docs.some(d => d.id !== uid && ['active', 'pending'].includes(d.get('status')));
}
async function staffIds(onlyAdmins) {
  const q = await db.collection('users').where('staff', '==', true).where('status', '==', 'active').get();
  return q.docs.map(d => ({ id: d.id, ...d.data() })).filter(u => !onlyAdmins || isAdmin(u)).map(u => u.id);
}

// ---------- config copied from the Sheet (Settings / Roster / Invites) ----------
let scache = null;
async function settings() {
  if (scache && Date.now() - scache.at < 60e3) return scache.s;
  const d = await db.doc('config/settings').get();
  scache = { s: d.exists ? d.get('values') || {} : {}, at: Date.now() };
  return scache.s;
}
const setting = async k => { const s = await settings(); return s[k] != null && s[k] !== '' ? String(s[k]) : DEFAULT_SETTINGS[k]; };

// the Apps Script bridge: Sheet reads/writes and email (Gmail) for things Firebase Auth doesn't send itself
async function bridge(op, data) {
  if (!env('BRIDGE_URL')) return null;
  const res = await fetch(env('BRIDGE_URL'), { method: 'POST', body: JSON.stringify({ action: 'bridge', secret: env('BRIDGE_SECRET'), op, ...data }) });
  const j = JSON.parse(await res.text());
  if (j.error) throw new Error('Sheet bridge: ' + j.error);
  return j;
}
const mail = (to, subject, body, replyTo) => bridge('mail', { to, subject, body, replyTo }).catch(e => noteOnce('mail failed', e.message));

// ---------- on call ----------
async function status() { const d = await db.doc('config/status').get(); return d.exists ? d.data() : { online: false, oncall: null, forced: null, message: DEFAULT_SETTINGS.offline_message }; }
// on call / forced offline changed: recompute what every app shows
async function setStatus(patch) {
  const cur = (await db.doc('config/status').get()).data() || {}, next = { oncallId: cur.oncallId || '', forced: cur.forced || null, ...patch };
  const oc = next.oncallId ? await user(next.oncallId, true) : null, online = !!(oc && oc.status === 'active' && !next.forced);
  const s = { oncallId: oc ? oc.id : '', forced: next.forced || null, online,
    oncall: oc ? { id: oc.id, name: displayName(oc), phone: oc.phone } : null, banner: await setting('banner'),
    message: online ? '' : (next.forced ? 'Referrals are paused: ' + next.forced.reason + '. ' : '') + await setting('offline_message') };
  await db.doc('config/status').set(s);
  return s;
}
const onCallOrAdmin = (u, st) => { if (!isAdmin(u) && !(st.oncall && st.oncall.id === u.id)) fail('Only the person on call or a consultant can do this'); };

// ---------- push ----------
async function push(uids, title, body, refId, urgent) {
  if ((quietStore.getStore() || {}).quiet) return [];   // request made by a test account
  uids = uniq(uids || []);
  if (!uids.length) return [];
  const docs = await db.getAll(...uids.map(id => db.doc('tokens/' + id))), list = [];
  docs.forEach(d => (d.exists ? d.get('list') || [] : []).forEach(t => list.push({ uid: d.id, t })));
  if (!list.length) return [];
  const link = (await setting('app_url')) + (refId ? '#/r/' + refId : '');
  try {
    const res = await admin.messaging().sendEach(list.map(x => ({ token: x.t,
      data: { refId: refId || '', urgent: urgent ? '1' : '', title: String(title), body: String(body || '').slice(0, 300), link },
      webpush: { headers: { Urgency: 'high' }, fcmOptions: { link },
        notification: { title, body: body || '', tag: refId || 'eyelink', renotify: true, requireInteraction: !!urgent, icon: APP_URL + 'icon-192.png' } } })));
    return Promise.all(res.responses.map(async (r, i) => {
      if (r.success) return 200;
      const code = r.error && r.error.code;
      if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'].includes(code))
        await db.doc('tokens/' + list[i].uid).update({ list: FV.arrayRemove(list[i].t) });   // that phone/browser is gone
      else await noteOnce('push failed', code + ' ' + (r.error && r.error.message || ''));
      return code;
    }));
  } catch (e) { await noteOnce('push failed', String(e.message || e).slice(0, 250)); return [String(e.message || e)]; }
}

// ---------- referrals ----------
const canView = (u, ref) => u.role !== 'referrer' || ref.referrerId === u.id;
// who may do what on a referral
function access(ref, u, st) {
  const parts = uniq([ref.referrerId, ref.assigneeId, ...(ref.participants || [])]);
  const isPart = parts.includes(u.id), isOncall = !!(st.oncall && st.oncall.id === u.id);
  return {
    parts, isPart, isOncall,
    message: u.role === 'referrer' ? ref.referrerId === u.id : u.role === 'consultant' || isPart || (RECEIVERS.includes(u.role) && ref.demo) || (RECEIVERS.includes(u.role) && isOncall && ref.status === 'sent'),
    intervene: u.role === 'consultant' && !isPart,
    outcome: RECEIVERS.includes(u.role) && (isPart || (isOncall && ref.status === 'sent') || u.role === 'consultant' || !!ref.demo)
  };
}
async function loadRef(id, u) {
  if (!sid(id)) fail('Referral not found', 'not-found');
  const d = await R(id).get();
  if (!d.exists || !canView(u, d.data())) fail('Referral not found', 'not-found');
  return { id: d.id, ...d.data() };
}

// a message, and what it changes on the referral; notifications to everyone else involved
async function addMsg(ref, u, kind, text, files, extra) {
  extra = extra || {};
  const now = Date.now(), mentions = extra.mentions || [], batch = db.batch(), rr = R(ref.id);
  batch.set(rr.collection('messages').doc(), { ts: now, senderId: u ? u.id : '', sender: u ? displayName(u) : 'GSH Ophthalmology', kind,
    text: text || '', files: files || [], replyTo: extra.replyTo || '', mentions, rid: extra.rid || '', vis: kind === 'staff' ? 'staff' : 'all' });
  if (kind === 'staff') return batch.commit();
  const patch = { updated: now, lastMsgAt: now, lastMsg: (text || 'Attachment').slice(0, 80), lastFromId: u ? u.id : '' };
  if (u) patch['readBy.' + u.id] = now;   // the sender has seen everything up to their own message
  if (kind !== 'member' && u) {
    if (u.role !== 'referrer' && !ref.firstResponseAt) { patch.firstResponseAt = now; patch.firstResponder = displayName(u); }
    if (!(ref.participants || []).includes(u.id)) { patch.participants = FV.arrayUnion(u.id); patch['names.' + u.id] = displayName(u); ref.participants = [...(ref.participants || []), u.id]; }
  }
  batch.update(rr, patch);
  if (u) batch.set(db.doc('reads/' + u.id), { [ref.id]: { r: now } }, { merge: true });
  await batch.commit();
  if (!u || kind === 'member') return;
  const st = extra.st || await status();
  const to = uniq([...(ref.participants || []), ref.referrerId, ref.assigneeId, ref.status === 'sent' && st.oncall ? st.oncall.id : ''])
    .filter(x => x !== u.id && !mentions.includes(x));
  await Promise.all([
    push(mentions, displayName(u) + ' mentioned you', (text || '').slice(0, 120), ref.id, false),
    push(to, 'New message: ' + TRIAGE_INFO[ref.triage].label + ' referral', (kind === 'intervention' ? 'Consultant: ' : '') + (ref.reason || ''), ref.id, false)
  ]);
}

// uploaded files (Storage up/{uid}/{fileId}) become attachments; the referrer of that referral may then view them
async function attach(ids, ref, u) {
  return Promise.all(arr(ids).slice(0, 20).map(async fid => {
    fid = sid(fid);
    if (!fid) fail('Attachment not found');
    const f = bucket.file('up/' + u.id + '/' + fid);
    const [meta] = await f.getMetadata().catch(() => fail('Attachment not found'));
    const viewers = new Set(String((meta.metadata || {}).viewers || '').split(',').filter(Boolean));
    if (ref.referrerId && !viewers.has(ref.referrerId)) { viewers.add(ref.referrerId); await f.setMetadata({ metadata: { viewers: [...viewers].join(',') } }); }
    return { path: f.name, name: (meta.metadata && meta.metadata.name) || fid, mime: meta.contentType || '' };
  }));
}

async function members(ref, u, ps, patch, text, notify, title) {
  ps = uniq(ps);
  const names = {};
  (await Promise.all(ps.map(id => user(id)))).forEach(x => { if (x) names[x.id] = displayName(x); });
  await R(ref.id).update({ ...patch, participants: ps, names });
  Object.assign(ref, patch, { participants: ps });
  await addMsg(ref, u, 'member', text);
  await push(notify, title, displayName(u) + ': ' + (ref.reason || ''), ref.id, false);
  return { ok: true };
}

async function assignTo(ref, u, to) {   // the assigned doctor joins the chat; whoever assigns stays where they are
  const ps = uniq([...(ref.participants || []), ref.referrerId, to.id]);
  await R(ref.id).update({ assigneeId: to.id, assignee: displayName(to), assigneePhone: to.phone || '', participants: ps, ['names.' + to.id]: displayName(to) });
  Object.assign(ref, { assigneeId: to.id, participants: ps });
  await addMsg(ref, u, 'member', displayName(u) + ' assigned this referral to ' + displayName(to) + '.');
}
async function outcome(ref, u, patch, text) {
  const now = Date.now();
  await R(ref.id).update({ ...patch, updated: now, assigneeId: u.id, assignee: displayName(u), assigneePhone: u.phone || '', ['names.' + u.id]: displayName(u) });
  ref.assigneeId = u.id;
  await addMsg(ref, u, 'system', text);
}

// the same patient = same SA ID, passport/permit number or GSH folder number
async function history(ref) {
  const seen = new Map();
  await Promise.all(['idNumber', 'docNumber', 'folderNumber'].map(async k => {
    const v = String(ref[k] || '').trim();
    if (v.length < 4) return;
    (await db.collection('referrals').where(k, '==', v).limit(20).get()).docs.forEach(d => { if (d.id !== ref.id && !d.get('demo') && !d.get('example')) seen.set(d.id, d.data()); });
  }));
  return [...seen].map(([id, x]) => ({ id, created: x.created })).sort((a, b) => b.created - a.created);
}

// ---------- the API ----------
// saving actions are retried by the app after a dropped connection with the same request id: do them once
const ONCE = { submitReferral: 1, sendMessage: 1, accept: 1, advise: 1, handOver: 1, addPeople: 1, leave: 1 };

const PUBLIC = {
  async ping() { return { ok: true }; },

  // in-app support form: works logged out too; the support address stays on the server
  async support(r) {
    need(r, ['name', 'contact', 'message']);
    const contact = clean(r.contact, 100);
    await limit('support:' + contact.toLowerCase(), 3, 3600e3, 'Too many messages. Try again in an hour.');
    await limit('support:all', 30, 3600e3, 'Too many messages. Try again in an hour.');
    const to = normEmail(await setting('support_email')) || normEmail(env('OWNER_EMAIL'));
    if (!to) fail('Support is not set up yet');
    if (!env('BRIDGE_URL')) fail('Support is not set up yet');
    await bridge('mail', { to, subject: 'EyeLink GSH support: ' + clean(r.name, 80), replyTo: normEmail(contact), body: 'From: ' + clean(r.name, 80) + '\nContact: ' + contact + '\nSigned in as: ' + clean(r.who, 120) + '\nApp: ' + clean(r.diag, 300) + '\n\n' + clean(r.message, 3000) });
    await log('support request', null, contact, '');
    return { ok: true };
  },

  // log in with the account's cell number: the password is checked here first; only then does the app learn the email to sign in with
  async phoneLogin(r) {
    const p = normPhone(r.phone);
    if (!p) bad('Enter a valid email or cell number', 'email');
    await limit('login:' + p, 10, 900e3, 'Too many attempts. Wait 15 minutes or reset your password.');
    const q = (await db.collection('users').where('phone', '==', p).get()).docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => (b.status === 'active') - (a.status === 'active'));
    // the password check always runs (with a dummy address when the number is unknown), so the delay reveals nothing
    const res = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + WEB_API_KEY, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: q.length ? q[0].email : 'nobody-' + hex(6) + '@invalid.eyelink', password: String(r.password || '') || 'x', returnSecureToken: false }) });
    if (!q.length || !res.ok) fail('Wrong email/cell number or password');
    return { email: q[0].email };
  },

  // forgot password by cell number: Firebase emails the reset link to the account's address
  async resetByPhone(r) {
    const p = normPhone(r.phone);
    if (!p) return { ok: true };
    await limit('reset:' + p, 3, 900e3);
    const q = await db.collection('users').where('phone', '==', p).where('status', 'in', ['active', 'pending']).limit(1).get();
    // always one call to Firebase (a dummy address when unknown), so the delay doesn't reveal whether the number has an account
    await fetch('https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=' + WEB_API_KEY, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestType: 'PASSWORD_RESET', email: q.empty ? 'nobody-' + hex(6) + '@invalid.eyelink' : q.docs[0].get('email'), continueUrl: APP_URL }) }).catch(() => {});
    return { ok: true };   // same answer either way: don't reveal who has accounts
  }
};

const AUTHED = {
  // after Firebase created the login: the EyeLink profile, its role and whether it needs approval
  async completeSignup(r, ctx) {
    const uid = ctx.uid, email = normEmail(ctx.email);
    if ((await db.doc('users/' + uid).get()).exists) return { ok: true };
    // first login of someone from the old Sheet-based EyeLink: their profile (and approved role) comes from the Sheet.
    // legacyRole is ONLY ever set here, from the Sheet; anything the phone sends under that name is ignored.
    let legacyRole = '';
    if (r.fromSheet) {
      const j = await bridge('legacyUser', { email }).catch(() => null);
      if (!j || !j.user) return { legacy: false };
      legacyRole = j.user.role;
      r = { ...j.user, callMe: j.user.callMe || (j.user.name + ' ' + j.user.surname) };
    }
    const phone = normPhone(r.phone), staff = !!r.staffRole, owner = !!email && email === normEmail(env('OWNER_EMAIL'));
    // a pre-approved invite (cell + surname): found now, used up (in a transaction) only after the form passes every check
    const invRef = db.doc('config/invites'), matches = x => !x.usedBy && x.phone === phone && invKey(x.surname) === invKey(r.surname);
    let inv = owner || !phone ? null : ((((await invRef.get()).data() || {}).list || []).find(matches) || null);
    const legacy = isRole(legacyRole) || legacyRole === 'referrer' ? legacyRole : '';   // approved in the old EyeLink (from the Sheet only)
    need(r, ['name', 'surname', 'callMe'].concat(staff || owner || inv || (legacy && legacy !== 'referrer') ? [] : ['institution', 'profession']));
    if (!phone) bad('Enter a valid cell number', 'phone');
    if (staff && !inv && !isRole(r.staffRole)) bad('Pick your role', 'staffRole');
    if (await phoneTaken(phone, uid)) bad('This cell number already belongs to another EyeLink account. Use Forgot password, or contact support.', 'phone');
    if (inv) inv = await db.runTransaction(async tx => {   // so it can never approve two people
      const list = ((await tx.get(invRef)).data() || {}).list || [];
      const i = list.findIndex(matches);
      if (i < 0) fail('This pre-approved invite has just been used. Contact support.');
      list[i] = { ...list[i], usedBy: uid };
      tx.update(invRef, { list });
      return list[i];
    });
    const u = { id: uid, created: Date.now(), email, name: clean(r.name), surname: clean(r.surname), callMe: clean(r.callMe, 40),
      role: owner ? 'consultant' : legacy || (inv ? (isRole(inv.role) ? inv.role : 'registrar') : staff ? r.staffRole : 'referrer'),
      phone, hpcsa: clean(r.hpcsa), degree: clean(r.degree), about: clean(r.about, 1000), photo: '',
      approvedBy: legacy && legacy !== 'referrer' ? 'Moved from the previous EyeLink' : inv ? 'Pre-approved list' : '' };
    u.status = owner || legacy || inv || !staff ? 'active' : 'pending';
    u.staff = u.role !== 'referrer';
    u.institution = u.staff ? 'GSH Ophthalmology' : clean(r.institution);
    u.profession = u.staff ? '' : clean(r.profession);
    u.displayName = displayName(u);
    const { id, ...doc } = u;
    await db.doc('users/' + uid).create(doc).catch(async () => {
      if (inv) await db.runTransaction(async tx => {   // give the invite back: this login already had a profile
        const list = ((await tx.get(invRef)).data() || {}).list || [];
        tx.update(invRef, { list: list.map(x => x.usedBy === uid ? { ...x, usedBy: '' } : x) });
      });
      fail('This account already has a profile');
    });
    await claims(u);
    if (inv) {
      await bridge('inviteUsed', { phone: inv.phone, surname: inv.surname, uid }).catch(e => noteOnce('invite mark failed', e.message));
      await log('auto-approved', u, null, 'Pre-approved list (' + inv.surname + ')');
      await push(await staffIds(true), 'New staff account', displayName(u) + ' joined from the pre-approved list. Remove access if this is not them.', '');
    }
    if (u.status === 'pending') {
      await log('signup', u, null, ROLES[u.role]);
      await push(await staffIds(true), 'Account approval needed', displayName(u) + ' asked for a staff account', '');
    }
    return { status: u.status };
  },

  async updateProfile(r, u) {
    const phone = normPhone(r.phone);
    need(r, ['name', 'surname'].concat(u.staff ? [] : ['institution', 'profession']));
    if (!phone) bad('Enter a valid cell number', 'phone');
    if (phone !== u.phone && await phoneTaken(phone, u.id)) bad('This cell number already belongs to another EyeLink account.', 'phone');
    const patch = { name: clean(r.name), surname: clean(r.surname), phone, hpcsa: clean(r.hpcsa), degree: clean(r.degree), about: clean(r.about, 1000), callMe: r.callMe === undefined ? u.callMe || '' : clean(r.callMe, 40) };
    if (!u.staff) { patch.institution = clean(r.institution); patch.profession = clean(r.profession); }
    patch.displayName = displayName({ ...u, ...patch });
    await db.doc('users/' + u.id).update(patch);
    ucache.delete(u.id);
    const mineRefs = await db.collection('referrals').where('participants', 'array-contains', u.id).get();
    for (let i = 0; i < mineRefs.docs.length; i += 400) {   // the chat member lists show the new name
      const b = db.batch();
      mineRefs.docs.slice(i, i + 400).forEach(d => b.update(d.ref, { ['names.' + u.id]: patch.displayName }));
      await b.commit();
    }
    const st = await status();
    if (st.oncall && st.oncall.id === u.id) await setStatus({});   // on-call name/phone shown to everyone
    return { me: pub({ ...u, ...patch }) };
  },

  // profile photo already uploaded by the app to photos/{uid}; '' removes it
  async setPhoto(r, u) {
    let p = '';
    if (r.on) {
      const [meta] = await bucket.file('photos/' + u.id).getMetadata().catch(() => fail('Choose a photo'));
      if (!/^image\//.test(meta.contentType || '')) fail('Choose a photo');
      p = 'photos/' + u.id + '?v=' + Date.now();
    } else await bucket.file('photos/' + u.id).delete().catch(() => {});
    await db.doc('users/' + u.id).update({ photo: p });
    return { me: pub({ ...u, photo: p }) };
  },

  async registerPush(r, u) {
    const t = clean(r.pushToken, 4096);
    if (!t) return { ok: true };
    const ref = db.doc('tokens/' + u.id), d = await ref.get(), list = d.exists ? d.get('list') || [] : [];
    if (list.includes(t)) return { ok: true };
    await ref.set({ list: [...list, t].slice(-5) });
    await log('push device added', u, null, clean(r.device, 60));
    return { ok: true };
  },
  // the app crashed on someone's phone: kept in the Log and the function logs, so a reported problem can be traced
  async clientError(r, u) {
    await limit('err:' + u.id, 20, 3600e3, 'Too many error reports');
    await limit('err:all', 300, 3600e3, 'Too many error reports');
    const what = clean(r.message, 300), where = clean(r.where, 200);
    console.warn('[app error]', displayName(u), '|', where, '|', what);
    await log('app error', u, where, what);
    return { ok: true };
  },
  async pushError(r, u) { await noteOnce('push setup failed', displayName(u) + ' · ' + clean(r.device, 60) + ': ' + clean(r.error, 250)); return { ok: true }; },
  async testPush(r, u) {
    const d = await db.doc('tokens/' + u.id).get(), res = await push([u.id], 'EyeLink test', 'Notifications work on this device.', '');
    return { configured: true, devices: d.exists ? (d.get('list') || []).length : 0, ok: res.filter(x => x === 200).length, results: res };
  },

  // ----- referrals -----
  async submitReferral(r, u) {
    const demo = !!(r.data && r.data.demo === true);   // a practice referral to show people how EyeLink works
    if (u.role !== 'referrer' && !demo) fail('GSH Ophthalmology staff cannot send referrals in EyeLink');
    const st = await status(), d = r.data || {};
    if (!d.referrerConfirmed) bad('Confirm that your details are correct', 'referrerConfirmed');
    need(d, ['triage', 'patientName', 'patientSurname', 'folderNumber', 'patientPhone', 'address', 'suburb', 'occupation', 'reason', 'clinicalSummary', 'questions']);
    if (!TRIAGE.includes(d.triage)) bad('Choose a triage colour', 'triage');
    if (!normPhone(d.patientPhone)) bad('Enter a valid patient cell number', 'patientPhone');
    const pid = d.idNumber ? parseSAID(d.idNumber) : null;
    if (pid && pid.error) bad('SA ID number: ' + pid.error, 'idNumber');
    if (!['Male', 'Female'].includes(d.sex)) bad("Choose the patient's sex", 'sex');
    if (pid && pid.sex !== d.sex) bad('The ID number belongs to a ' + pid.sex.toLowerCase() + ' but ' + d.sex.toLowerCase() + ' was chosen. Check the ID number or the sex.', 'sex');
    const dob = new Date((pid ? pid.dob : String(d.dob || '')) + 'T00:00:00Z'), now = sast();   // SA date: a birthday counts from SA midnight
    if (isNaN(dob) || dob > now || ageOn(dob, now).years > 120) bad('Enter a valid date of birth', pid ? 'idNumber' : 'dob');
    if (!pid) {
      if (!d.noIdReason) bad('No ID number: give the reason', 'noIdReason');
      if (!['Yes', 'No'].includes(d.foreigner)) bad('Say whether the patient is a foreign national', 'foreigner');
      if (d.foreigner === 'Yes' && !String(d.docNumber || '').trim()) bad('Enter the passport / permit / asylum document number', 'docNumber');
    }
    [['vaRight', 'right'], ['vaLeft', 'left']].forEach(([k, side]) => {
      if (!VA_OPTIONS.includes(d[k])) bad('Choose the visual acuity for the ' + side + ' eye', k);
      if (d[k] === 'Cannot assess' && !String(d[k + 'Note'] || '').trim()) bad('Say why the ' + side + ' eye VA cannot be assessed', k + 'Note');
    });
    const fileList = x => arr(x).filter(f => f && typeof f === 'object' && sid(f.id));
    if (!fileList(d.eyeR).length) bad('Add a close-up photo of the right eye', 'eyeR');
    if (!fileList(d.eyeL).length) bad('Add a close-up photo of the left eye', 'eyeL');
    if (st.forced && !demo) {   // forced offline blocks referrals (one started while open may be finished within 24 h); nobody on call does not
      const dr = await db.doc('drafts/' + u.id).get();
      const started = dr.exists ? dr.get('startedAt') : null, ms = started && started.toMillis ? started.toMillis() : +started || 0;
      if (!ms || Date.now() - ms > 864e5) fail(st.message);
    }
    let id = newRefId();
    const ref = { id, referrerId: u.id };
    const ids = uniq([...fileList(d.eyeR), ...fileList(d.eyeL), ...fileList(d.files)].map(f => f.id));
    const byId = new Map((await attach(ids, ref, u)).map((f, i) => [ids[i], f]));   // each photo attached once
    const tag = (list, eye) => fileList(list).map(f => byId.get(f.id)).filter(Boolean).map(f => eye ? { ...f, eye } : f);
    const files = [...tag(d.eyeR, 'R'), ...tag(d.eyeL, 'L'), ...tag(d.files)].filter((f, i, a) => a.findIndex(x => x.path === f.path && x.eye === f.eye) === i);
    const isImg = f => /^image\//.test(f.mime);
    if (!files.some(f => f.eye === 'R' && isImg(f))) bad('Add a close-up photo of the right eye', 'eyeR');
    if (!files.some(f => f.eye === 'L' && isImg(f))) bad('Add a close-up photo of the left eye', 'eyeL');
    const oc = st.oncall, t = Date.now();
    Object.assign(ref, {
      created: t, updated: t, triage: d.triage, status: 'sent',
      referrer: displayName(u), referrerInstitution: u.institution, referrerPhone: u.phone,
      demo, oncall: oc ? oc.name : 'Nobody (offline)', participants: uniq([u.id, oc ? oc.id : '']),   // the on-call doctor is in it from the start
      names: { [u.id]: displayName(u), ...(oc ? { [oc.id]: oc.name } : {}) }, readBy: { [u.id]: t }, deliveredBy: {},
      patientName: clean(d.patientName), patientSurname: clean(d.patientSurname), idNumber: String(d.idNumber || '').replace(/\s/g, ''),
      dob: dob.getTime(), sex: d.sex, age: ageOn(dob, now).text,
      noIdReason: clean(d.idNumber ? '' : d.noIdReason), foreigner: d.idNumber ? '' : d.foreigner || '', docNumber: clean(d.docNumber),
      folderNumber: clean(d.folderNumber), address: clean(d.address), suburb: clean(d.suburb), facility: clean(d.facility),
      occupation: clean(d.occupation), patientPhone: normPhone(d.patientPhone),
      reason: clean(d.reason), vaRight: d.vaRight, vaRightNote: clean(d.vaRightNote), vaLeft: d.vaLeft, vaLeftNote: clean(d.vaLeftNote),
      clinicalSummary: clean(d.clinicalSummary, 5000), questions: clean(d.questions, 3000), files,
      assigneeId: oc ? oc.id : '', assignee: oc ? oc.name : '', assigneePhone: oc ? oc.phone || '' : '', firstResponseAt: 0,   // the on-call doctor is assigned; nobody on call = unassigned escalatedAt: 0, lastMsgAt: 0, lastMsg: '', lastFromId: ''
    });
    const { id: _, ...doc } = ref;
    for (let i = 0; ; i++) {   // create() never overwrites: if this number exists already (1 in 65 536 per day), take another
      try { await R(id).create(doc); break; }
      catch (e) { if (e.code !== 6 || i > 4) throw e; id = ref.id = newRefId(); }
    }
    await db.doc('drafts/' + u.id).delete();
    const auto = await setting('auto_reply');
    if (auto) await addMsg(ref, null, 'system', auto);
    if (!oc) await addMsg(ref, null, 'system', 'Nobody at GSH Ophthalmology is on call right now, so nobody is looking at this referral yet. It is waiting unassigned, and the team will respond during working hours. For RED emergencies, phone the ophthalmology registrar on call via the GSH switchboard: 021 404 9111.');
    const seen = demo ? [] : await history(ref);
    if (seen.length) await addMsg(ref, null, 'staff', 'Same patient as ' + seen.length + ' earlier referral' + (seen.length > 1 ? 's' : '') + ': ' +
      seen.map(h => h.id + ' (' + dateText(h.created) + ')').join(', ') + '. See Patient referred before above the chat.');
    const seenAt = Date.now();
    await Promise.all([db.doc('reads/' + u.id).set({ [id]: { r: seenAt } }, { merge: true }), R(id).update({ ['readBy.' + u.id]: seenAt })]);
    if (demo) await push((oc ? [oc.id] : []).filter(x => x !== u.id), 'DEMO ' + TRIAGE_INFO[d.triage].label + ' referral', ref.reason, id, false);   // on call, else the consultants
    else await push(oc && oc.id !== u.id ? [oc.id] : [], TRIAGE_INFO[d.triage].label + ' referral', ref.reason, id, d.triage === 'red');
    return { id };
  },

  async sendMessage(r, u) {
    const [ref, st] = await Promise.all([loadRef(r.id, u), status()]), a = access(ref, u, st);
    if (!a.message) fail('You can only message on referrals you are involved in');
    const text = clean(r.text, 5000), files = await attach(r.fileIds, ref, u);
    if (isKit(r.kit) && u.role !== 'referrer') files.push({ kit: r.kit, name: KIT[r.kit].name, mime: 'image/jpeg' });
    if (!text && !files.length) fail('Empty message');
    const replyTo = sid(r.replyTo) && (await R(ref.id).collection('messages').doc(r.replyTo).get()).exists ? r.replyTo : '';
    // @mentions: referrers can mention people in the chat; staff can mention any GSH staff member, who is then added to the chat
    const ment = (await Promise.all(uniq(arr(r.mentions).filter(sid).slice(0, 10)).map(id => user(id))))
      .filter(x => x && x.id !== u.id && x.status === 'active' && (a.parts.includes(x.id) || (u.role !== 'referrer' && x.role !== 'referrer')));
    const added = ment.filter(x => !a.parts.includes(x.id));
    if (added.length) await members(ref, u, [...a.parts, u.id, ...added.map(x => x.id)], {}, displayName(u) + ' added ' + added.map(displayName).join(', ') + ' to the chat.', [], '');
    await addMsg(ref, u, a.intervene ? 'intervention' : 'msg', text, files, { replyTo, mentions: ment.map(x => x.id), rid: clean(r.rid, 40), st });
    return { ok: true };
  },

  async accept(r, u) {
    const ref = await loadRef(r.id, u);
    if (!access(ref, u, await status()).outcome) fail('Not allowed');
    need(r, ['apptDate', 'clinic']);
    const when = new Date(String(r.apptDate) + 'T00:00:00Z');
    if (isNaN(when) || when.toISOString().slice(0, 10) !== String(r.apptDate)) bad('Pick an appointment date', 'apptDate');
    if (String(r.apptDate) < ymd()) bad('The appointment date is in the past', 'apptDate');
    const w = when.getTime() - 2 * 3600e3;   // midnight in South Africa
    await outcome(ref, u, { status: 'accepted', acceptedAt: Date.now(), apptDate: w, clinic: clean(r.clinic) },
      'ACCEPTED by ' + displayName(u) + '. Appointment: ' + dateText(w) + ', ' + clean(r.clinic) + '.');
    return { ok: true };
  },

  async advise(r, u) {
    const ref = await loadRef(r.id, u);
    if (!access(ref, u, await status()).outcome) fail('Not allowed');
    need(r, ['advice']);
    await outcome(ref, u, { status: 'advised', advice: clean(r.advice, 5000) }, 'MANAGEMENT ADVISED by ' + displayName(u) + ':\n' + clean(r.advice, 5000));
    return { ok: true };
  },

  // hand over: the new GSH doctor takes the referral and you leave the chat
  async handOver(r, u) {
    const ref = await loadRef(r.id, u), a = access(ref, u, await status()), to = await user(r.toId);
    if (!a.outcome) fail('Only the GSH doctor on this referral, the on-call doctor or a consultant can hand it over');
    if (!to || to.status !== 'active' || !RECEIVERS.includes(to.role)) bad('Pick an MO, registrar or consultant', 'toId');
    if (to.id === ref.assigneeId) bad(displayName(to) + ' already has this referral', 'toId');
    const ps = a.parts.filter(x => x !== u.id || x === ref.referrerId).concat(to.id);
    return members(ref, u, ps, { assigneeId: to.id, assignee: displayName(to), assigneePhone: to.phone || '' }, displayName(u) + ' handed this referral over to ' + displayName(to) + '.', [to.id], 'Referral handed over to you');
  },
  // a referral sent while nobody was on call is unassigned: any GSH staff member can assign it to a doctor
  async assign(r, u) {
    if (u.role === 'referrer') fail('Not allowed');
    const ref = await loadRef(r.id, u), to = await user(r.toId);
    if (!to || to.status !== 'active' || !RECEIVERS.includes(to.role)) bad('Pick an MO, registrar or consultant', 'toId');
    if (ref.assigneeId) bad('Already assigned to ' + ref.assignee, 'toId');
    await assignTo(ref, u, to);
    await push([to.id], 'Referral assigned to you', displayName(u) + ': ' + (ref.reason || ''), ref.id, ref.triage === 'red');
    return { ok: true };
  },
  async assignAllOnCall(r, u) {
    if (u.role === 'referrer') fail('Not allowed');
    const st = await status(), to = st.oncall && await user(st.oncall.id);
    if (!to) fail('Nobody is on call');
    const q = await db.collection('referrals').where('assigneeId', '==', '').where('status', '==', 'sent').get();
    const refs = q.docs.filter(d => !d.get('example')).map(d => ({ id: d.id, ...d.data() }));   // examples stay as they are
    for (const ref of refs) await assignTo(ref, u, to);
    if (refs.length) await push([to.id], refs.length + ' referral' + (refs.length > 1 ? 's' : '') + ' assigned to you', 'Assigned by ' + displayName(u), '', refs.some(x => x.triage === 'red'));
    return { ok: true, n: refs.length };
  },
  async addPeople(r, u) {
    const ref = await loadRef(r.id, u), a = access(ref, u, await status()), to = await user(r.toId);
    if (u.role === 'referrer' || !a.message) fail('Only GSH staff who can message on this referral can add people');
    if (!to || to.status !== 'active' || to.role === 'referrer') bad('Pick a GSH staff member', 'toId');
    if (a.parts.includes(to.id)) bad(displayName(to) + ' is already in this chat', 'toId');
    return members(ref, u, [...a.parts, u.id, to.id], {}, displayName(u) + ' added ' + displayName(to) + ' to the chat.', [to.id], 'You were added to a referral');
  },
  async leave(r, u) {
    const ref = await loadRef(r.id, u), a = access(ref, u, await status());
    if (!a.parts.includes(u.id)) fail('You are not in this chat');
    if (u.id === ref.referrerId) fail('You referred this patient, so you stay in the chat');
    if (u.id === ref.assigneeId) fail('You are the GSH doctor on this referral. Hand it over to someone first.');
    return members(ref, u, a.parts.filter(x => x !== u.id), {}, displayName(u) + ' left the chat.', [], '');
  },

  // a GSH staff member opened a referral they are not part of: audit trail (MOs/registrars also leave a staff note)
  async viewed(r, u) {
    const ref = await loadRef(r.id, u), a = access(ref, u, await status());
    if (u.role === 'referrer' || a.isPart || (a.isOncall && ref.status === 'sent')) return { ok: true };
    const k = db.doc('views/' + u.id + '_' + ref.id), d = await k.get();
    if (d.exists && Date.now() - d.get('at') < 6 * 3600e3) return { ok: true };
    await k.set({ at: Date.now() });
    await log('viewed referral', u, ref.id, '');
    if (u.role === 'mo' || u.role === 'registrar') await addMsg(ref, u, 'staff', displayName(u) + ' viewed this referral');
    return { ok: true };
  },

  async search(r, u) {
    const q = String(r.q || '').toLowerCase().trim();
    if (q.length < 2) return { refs: [] };
    const base = u.role === 'referrer' ? db.collection('referrals').where('referrerId', '==', u.id) : db.collection('referrals');
    const LIST = ['created', 'updated', 'triage', 'status', 'patientName', 'patientSurname', 'idNumber', 'folderNumber', 'docNumber', 'reason', 'referrer', 'referrerId', 'referrerInstitution',
      'assignee', 'assigneeId', 'participants', 'oncall', 'firstResponseAt', 'lastMsgAt', 'lastMsg', 'lastFromId', 'sex', 'age'];
    const hits = (await base.select(...LIST).get()).docs.map(d => ({ id: d.id, ...d.data() })).filter(x =>
      [x.id, x.patientName + ' ' + x.patientSurname, x.idNumber, x.folderNumber, x.docNumber, x.referrer, x.referrerInstitution, x.reason].join(' ').toLowerCase().includes(q));
    // ponytail: reads every referral; add a search index (or per-year collections) if this gets slow
    return { refs: hits.sort((a, b) => b.updated - a.updated).slice(0, 50) };
  },

  // ----- people and on call -----
  async listStaff(r, u) {
    if (u.role === 'referrer') fail('Not allowed');
    const q = await db.collection('users').where('staff', '==', true).where('status', '==', 'active').get();
    return { staff: q.docs.map(d => ({ id: d.id, name: displayName(d.data()), role: d.get('role'), phone: d.get('phone') })) };
  },
  async goOnCall(r, u) {
    if (!RECEIVERS.includes(u.role)) fail('Your role cannot go on call');
    const st = await status();
    if (st.oncall && st.oncall.id !== u.id) fail(st.oncall.name + ' is on call. They need to hand over to you.');
    await log('on call', u, u, '');
    return { status: await setStatus({ oncallId: u.id }) };
  },
  async goOffCall(r, u) {   // on call lasts until this: no clock turns it off
    const st = await status();
    onCallOrAdmin(u, st);
    if (!st.oncall) return { status: st };
    await log('off call', u, st.oncall.name, '');
    return { status: await setStatus({ oncallId: '', forced: null }) };
  },
  async handover(r, u) {
    const st = await status();
    if (!(st.oncall && st.oncall.id === u.id) && !isAdmin(u)) fail('Only the person on call (or a consultant) can hand over');
    const to = await user(r.toId, true);
    if (!to || to.status !== 'active' || !RECEIVERS.includes(to.role)) fail('Pick an MO, registrar or consultant');
    await log('handover', u, to, '');
    const s = await setStatus({ oncallId: to.id });
    await push([to.id], 'You are now on call', displayName(u) + ' handed GSH Ophthalmology referrals over to you', '');
    return { status: s };
  },
  async forceOffline(r, u) {
    onCallOrAdmin(u, await status());
    need(r, ['reason']);
    await log('force offline', u, null, clean(r.reason, 300));
    return { status: await setStatus({ forced: { reason: clean(r.reason, 300), by: displayName(u), at: Date.now() } }) };
  },
  async resumeOnline(r, u) {
    onCallOrAdmin(u, await status());
    await log('back online', u, null, '');
    return { status: await setStatus({ forced: null }) };
  },

  // ----- accounts (consultants and the owner) -----
  async pendingUsers(r, u) {
    if (!isAdmin(u)) fail('Consultants only');
    const all = (await db.collection('users').get()).docs.map(d => ({ id: d.id, ...d.data() }));
    const inv = (await db.doc('config/invites').get()).data() || {};
    return {
      users: all.filter(x => x.status === 'pending').map(pub),
      waiting: (inv.list || []).filter(x => !x.usedBy).map(x => ({ surname: x.surname, role: x.role, phone: x.phone })),
      staff: all.filter(x => x.status === 'active' && x.staff).map(x => ({ ...pub(x), approvedBy: x.approvedBy })),
      referrers: all.filter(x => x.status === 'active' && !x.staff).map(pub)
    };
  },
  async approve(r, u) {
    if (!isAdmin(u)) fail('Consultants only');
    if (!isRole(r.role)) fail('Pick a role');
    const t = await user(r.id, true);
    if (!t || t.status !== 'pending') fail('Account not found');
    const patch = { status: 'active', role: r.role, staff: true, approvedBy: displayName(u) };
    patch.displayName = displayName({ ...t, ...patch });
    await db.doc('users/' + t.id).update(patch);
    await claims({ ...t, ...patch });
    await log('approve', u, { ...t, ...patch }, ROLES[r.role]);
    await mail(t.email, 'EyeLink GSH account approved', 'Hi ' + t.name + ',\n\nYour EyeLink GSH account (' + ROLES[r.role] + ') has been approved. You can now log in: ' + APP_URL);
    return { ok: true };
  },
  async reject(r, u) {
    if (!isAdmin(u)) fail('Consultants only');
    const t = await user(r.id, true);
    if (!t || t.status !== 'pending') fail('Account not found');
    await db.doc('users/' + t.id).update({ status: 'rejected', approvedBy: displayName(u) });
    await claims({ ...t, status: 'rejected' });
    await log('reject', u, t, '');
    return { ok: true };
  },
  async revoke(r, u) {
    if (!isAdmin(u)) fail('Consultants only');
    const t = await user(r.id, true);
    if (!t || t.status !== 'active') fail('Account not found');
    if (t.id === u.id) fail("You can't remove your own access");
    if (isOwner(t)) fail("The owner's account can't be removed");
    await db.doc('users/' + t.id).update({ status: 'revoked' });
    await claims({ ...t, status: 'revoked' });
    await fauth.revokeRefreshTokens(t.id).catch(e => { if (e.code !== 'auth/user-not-found') throw e; });
    ucache.delete(t.id);
    const st = await status();
    if (st.oncall && st.oncall.id === t.id) await setStatus({ oncallId: '' });
    await log('remove access', u, t, '');
    return { ok: true };
  },
  // a reset link the consultant sends the person by WhatsApp/SMS (when they can't get the email)
  async recoveryLink(r, u) {
    if (!isAdmin(u)) fail('Consultants only');
    const t = await user(r.id, true);
    if (!t || t.status !== 'active') fail('Account not found');
    if (isOwner(t) && !isOwner(u)) fail("Only the owner can reset the owner's account");
    await log('recovery link', u, t, 'Given by phone');
    return { link: await fauth.generatePasswordResetLink(t.email, { url: APP_URL }), phone: t.phone, name: displayName(t) };
  },

  // admin dashboard data: no patient identifiers
  async stats(r, u) {
    if (!isAdmin(u)) fail('Consultants only');
    const [refs, logs, users] = await Promise.all([db.collection('referrals').select('created', 'triage', 'status', 'sex', 'dob', 'referrerInstitution', 'referrerId', 'facility', 'suburb', 'reason', 'oncall', 'assignee',
      'firstResponseAt', 'acceptedAt', 'clinic', 'firstResponder', 'escalatedAt', 'vaRightNote', 'vaLeftNote', 'example', 'demo').get(), db.collection('log').orderBy('ts').get(), db.collection('users').get()]);
    const byId = {};
    users.docs.forEach(d => { byId[d.id] = d.data(); });
    return {
      refs: refs.docs.filter(d => !d.get('example') && !d.get('demo')).map(d => { const x = d.data(); return {   // examples and demos don't count
        created: x.created, triage: x.triage, status: x.status, sex: x.sex, ageY: x.dob ? ageOn(new Date(x.dob), new Date(x.created + 2 * 3600e3)).years : null, institution: x.referrerInstitution, profession: (byId[x.referrerId] || {}).profession || '',
        facility: x.facility, suburb: x.suburb, reason: x.reason, oncall: x.oncall, assignee: x.assignee, firstResponseAt: x.firstResponseAt,
        acceptedAt: x.acceptedAt, clinic: x.clinic, firstResponder: x.firstResponder, escalatedAt: x.escalatedAt, vaTest: /EyeLink/.test(x.vaRightNote + ' ' + x.vaLeftNote) }; }),
      log: logs.docs.map(d => d.data()).filter(l => l.action !== 'viewed referral').map(l => ({ ts: l.ts, action: l.action, by: l.by, target: l.target, reason: l.reason })),
      users: users.docs.map(d => d.data()).filter(x => x.status === 'active').map(x => ({ role: x.role, profession: x.profession, created: x.created }))
    };
  }
};

const runAs = (tk, fn) => quietStore.run({ quiet: /@example\.com$/i.test(String((tk || {}).email || '')) }, fn);
exports.api = onCall({ cors: [/^https:\/\/cgermzi\.github\.io$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/] }, async req => runAs(req.auth && req.auth.token, async () => {
  const r = req.data || {}, a = String(r.action || '');
  try {
    if (Object.prototype.hasOwnProperty.call(PUBLIC, a)) return await PUBLIC[a](r);
    if (!Object.prototype.hasOwnProperty.call(AUTHED, a)) fail('Unknown action');
    if (!req.auth) throw new HttpsError('unauthenticated', 'AUTH');
    const tk = req.auth.token;
    if (!tk.email_verified) throw new HttpsError('permission-denied', 'VERIFY');   // tap the link in the email first
    if (a === 'completeSignup') return await AUTHED.completeSignup(r, { uid: req.auth.uid, email: tk.email });
    const u = await user(req.auth.uid, true);
    if (!u) throw new HttpsError('failed-precondition', 'PROFILE');
    if (u.status === 'pending') throw new HttpsError('permission-denied', 'PENDING');
    if (u.status !== 'active') throw new HttpsError('unauthenticated', 'AUTH');
    if (ONCE[a] && r.rid) {
      const k = db.doc('once/' + u.id + '_' + a + '_' + clean(r.rid, 40).replace(/\W/g, ''));
      let prev = await db.runTransaction(async tx => {
        const d = await tx.get(k);
        if (d.exists && (!d.get('busy') || Date.now() - d.get('at') < 120e3)) return d.data();
        tx.set(k, { at: Date.now(), busy: true });
        return null;
      });
      for (let i = 0; i < 40 && prev && prev.busy; i++) {   // the first copy is still saving: wait for its answer
        await new Promise(ok => setTimeout(ok, 500));
        const d = await k.get();
        prev = d.exists ? d.data() : null;
      }
      if (prev && prev.busy) fail('Still saving your last request. Wait a minute and check before trying again.', 'aborted');
      if (prev) return prev.out;
      try { const out = await AUTHED[a](r, u); await k.set({ at: Date.now(), out: out || {} }); return out; }
      catch (e) { await k.delete().catch(() => {}); throw e; }
    }
    return await AUTHED[a](r, u);
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    console.error(a, e);
    throw new HttpsError('internal', e.message || String(e));
  }
}));

// ---------- every 5 minutes: settings from the Sheet, roster, RED escalation ----------
function easter(y) {   // anonymous Gregorian algorithm (month is 0-based)
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25),
    g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
    l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), n = h + l - 7 * m + 114;
  return [Math.floor(n / 31) - 1, (n % 31) + 1];
}
function saHolidays(y) {   // SA public holidays; a Sunday holiday moves to Monday
  const s = {}, key = (m, d) => { const t = new Date(Date.UTC(y, m, d)); return t.toISOString().slice(0, 10); };
  ['01-01', '03-21', '04-27', '05-01', '06-16', '08-09', '09-24', '12-16', '12-25', '12-26'].forEach(md => {
    const m = +md.slice(0, 2) - 1, d = +md.slice(3);
    s[key(m, d)] = 1;
    if (new Date(Date.UTC(y, m, d)).getUTCDay() === 0) s[key(m, d + 1)] = 1;
  });
  const [em, ed] = easter(y);
  s[key(em, ed - 2)] = 1; s[key(em, ed + 1)] = 1;   // Good Friday, Family Day
  return s;
}
function inHours(t, extra) {
  const d = sast(t), dow = d.getUTCDay(), key = ymd(t), mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (dow === 0 || dow === 6 || saHolidays(d.getUTCFullYear())[key] || String(extra || '').includes(key)) return false;
  return mins >= 8 * 60 && mins < 16 * 60;
}

async function refreshConfig() {
  const j = await bridge('config', {});
  if (!j) return;
  const batch = db.batch();
  batch.set(db.doc('config/settings'), { values: j.settings || {}, at: Date.now() });
  batch.set(db.doc('config/roster'), { list: j.roster || [], at: Date.now() });
  // an invite used in Firebase but not yet marked in the Sheet stays used
  const used = new Map((((await db.doc('config/invites').get()).data() || {}).list || []).filter(x => x.usedBy).map(x => [x.phone + '|' + invKey(x.surname), x.usedBy]));
  batch.set(db.doc('config/invites'), { list: (j.invites || []).map(x => { const phone = normPhone(x.phone) || x.phone; return { ...x, phone, usedBy: x.usedBy || used.get(phone + '|' + invKey(x.surname)) || '' }; }), at: Date.now() });
  await batch.commit();
  scache = null;
}

// the app downloads photos straight from Storage: the bucket must allow the app's websites (set once, again if this list changes)
const CORS = [{ origin: ['https://cgermzi.github.io', 'http://localhost:8765'], method: ['GET'], maxAgeSeconds: 3600, responseHeader: ['Content-Type', 'Authorization'] }];
async function ensureCors() {
  const ref = db.doc('meta/cors'), want = JSON.stringify(CORS), d = await ref.get();
  if (d.exists && d.get('v') === want) return;
  await bucket.setCorsConfiguration(CORS);
  await ref.set({ v: want, at: Date.now() });
}


// ---------- once: the owner's and the demo referrer's profiles (from the Sheet) + 3 marked example referrals ----------
const SEED = 'examples-1';
async function profileFromSheet(email) {
  const a = email && await fauth.getUserByEmail(email).catch(() => null);
  if (!a) return null;
  const d = await db.doc('users/' + a.uid).get();
  if (d.exists) return { id: a.uid, ...d.data() };
  const j = await bridge('legacyUser', { email });
  if (!j || !j.user) return null;
  const x = j.user, role = email === normEmail(env('OWNER_EMAIL')) ? 'consultant' : isRole(x.role) || x.role === 'referrer' ? x.role : 'referrer';
  const u = { id: a.uid, created: Date.now(), email, name: clean(x.name), surname: clean(x.surname), callMe: clean(x.callMe || x.name + ' ' + x.surname, 40),
    role, status: 'active', phone: normPhone(x.phone) || clean(x.phone), hpcsa: clean(x.hpcsa), degree: clean(x.degree), about: clean(x.about, 1000), photo: '',
    approvedBy: role === 'referrer' ? '' : 'Moved from the previous EyeLink' };
  u.staff = role !== 'referrer';
  u.institution = u.staff ? 'GSH Ophthalmology' : clean(x.institution);
  u.profession = u.staff ? '' : clean(x.profession);
  u.displayName = displayName(u);
  const { id, ...doc } = u;
  await db.doc('users/' + a.uid).create(doc);
  await claims(u);
  return u;
}

async function seedExamples() {
  const flag = db.doc('meta/seed');
  if ((await flag.get()).get('v') === SEED) return;
  const gsh = await profileFromSheet(normEmail(env('OWNER_EMAIL'))), rf = await profileFromSheet(normEmail(env('DEMO_EMAIL')));
  if (!gsh || !rf) { console.warn('examples: owner or demo account missing'); return; }
  const now = Date.now(), ago = m => now - m * 60e3, G = displayName(gsh), F = displayName(rf);
  const saMidnight = days => { const d = sast(now + days * 864e5); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 2 * 3600e3; };
  const photo = (e, what) => ({ kit: 'photo', name: (e === 'R' ? 'Right' : 'Left') + ' eye ' + what, mime: 'image/jpeg', eye: e });
  const auto = await setting('auto_reply');
  const cases = [
    { minutes: 95, triage: 'red', status: 'accepted', name: 'Sipho', surname: 'Mthembu (example)', sex: 'Male', dob: '1992-05-10', suburb: 'Athlone', occupation: 'Construction worker',
      reason: 'Chemical eye injury within the last 6 hours', vaRight: '6/36', vaRightNote: '', vaLeft: '6/6', vaLeftNote: '',
      summary: 'Wet cement splashed into the right eye at work about 2 hours ago. Irrigated with 2 litres of normal saline here; pH 7 after irrigation. Severe pain, photophobia, conjunctival injection. No other injuries.',
      questions: 'Please assess the right eye urgently for chemical injury.', clinic: 'GSH Eye Casualty, now', appt: 0,
      files: [photo('R', '(example photo)'), photo('L', '(example photo)')],
      chat: [[93, rf, 'msg', 'He is still in a lot of pain. Should we keep irrigating?'],
        [90, gsh, 'msg', 'Yes, keep irrigating while you arrange transport, and sweep the fornices for cement particles. No eye patch. Send him to GSH Eye Casualty now.'],
        [88, rf, 'msg', 'Photo of the right eye after irrigation.', [{ kit: 'photo', name: 'Right eye after irrigation (example photo)', mime: 'image/jpeg' }]],
        [85, gsh, 'system', 'ACCEPTED by ' + G + '. Appointment: ' + dateText(saMidnight(0)) + ', GSH Eye Casualty, now.'],
        [80, rf, 'msg', 'He is on his way, about 40 minutes. Thank you.']] },
    { minutes: 300, triage: 'yellow', status: 'accepted', name: 'Fatima', surname: 'Hendricks (example)', sex: 'Female', dob: '1985-06-17', suburb: 'Rondebosch', occupation: 'Teacher',
      reason: 'Red painful eye', vaRight: '6/12', vaRightNote: '', vaLeft: '6/6', vaLeftNote: '',
      summary: 'Two days of a painful red right eye with photophobia and blurred vision. Circumlimbal injection, no discharge. Possible anterior uveitis.',
      questions: 'Please assess for anterior uveitis.', clinic: 'GSH OPD, 7 am Q clinic with this referral printed', appt: 1,
      files: [photo('R', '(example photo)'), photo('L', '(example photo)')],
      chat: [[280, gsh, 'msg', 'Thank you. Any previous episodes, or back pain / joint problems? Please measure the IOP if you can.'],
        [262, rf, 'msg', 'One similar episode 3 years ago, and she has lower back stiffness in the mornings. IOP 18 mmHg right, 16 left.'],
        [255, gsh, 'system', 'ACCEPTED by ' + G + '. Appointment: ' + dateText(saMidnight(1)) + ', GSH OPD, 7 am Q clinic with this referral printed.'],
        [254, gsh, 'msg', 'No treatment needed before then. If the pain or vision gets much worse overnight, send her to Eye Casualty.'],
        [240, rf, 'msg', 'Thank you, I have told her.']] },
    { minutes: 25, triage: 'green', status: 'sent', name: 'Gert', surname: 'van der Merwe (example)', sex: 'Male', dob: '1952-03-09', suburb: 'Observatory', occupation: 'Retired',
      reason: 'Cataracts', vaRight: '6/24', vaRightNote: '', vaLeft: '6/18', vaLeftNote: '',
      summary: 'Gradual blurred vision in both eyes over 2 years, worse with night driving and glare. Dense nuclear cataracts both eyes on examination. Well-controlled hypertension.',
      questions: 'Please assess for cataract surgery.', files: [photo('R', '(example photo)'), photo('L', '(example photo)')], chat: [] }
  ];
  for (const c of cases) {
    const created = ago(c.minutes), dob = new Date(c.dob + 'T00:00:00Z').getTime(), id = newRefId(), rr = R(id), batch = db.batch();
    const msgs = [[c.minutes - 0.2, null, 'system', auto], ...c.chat];
    const last = msgs[msgs.length - 1], lastAt = ago(last[0]), done = c.status !== 'sent', first = c.chat.find(m => m[1] === gsh);
    batch.set(rr, {
      example: true, created, updated: lastAt, triage: c.triage, status: c.status,
      referrerId: rf.id, referrer: F, referrerInstitution: rf.institution, referrerPhone: rf.phone, oncall: 'Nobody (offline)',
      participants: done ? [rf.id, gsh.id] : [rf.id], names: done ? { [rf.id]: F, [gsh.id]: G } : { [rf.id]: F },
      readBy: { [rf.id]: lastAt, ...(done ? { [gsh.id]: lastAt } : {}) }, deliveredBy: {},
      patientName: c.name, patientSurname: c.surname, idNumber: '', noIdReason: 'Example referral, not a real patient', foreigner: 'No', docNumber: '',
      dob, sex: c.sex, age: ageOn(new Date(dob), sast(created)).text, folderNumber: 'NEW', address: '1 Example Street', suburb: c.suburb, facility: 'Groote Schuur Hospital',
      occupation: c.occupation, patientPhone: '+27820000000', reason: c.reason, vaRight: c.vaRight, vaRightNote: c.vaRightNote, vaLeft: c.vaLeft, vaLeftNote: c.vaLeftNote,
      clinicalSummary: c.summary, questions: c.questions, files: c.files,
      assigneeId: done ? gsh.id : '', assignee: done ? G : '', assigneePhone: done ? gsh.phone : '',
      acceptedAt: done ? ago(c.chat.find(m => m[2] === 'system')[0]) : 0, apptDate: done ? saMidnight(c.appt) : 0, clinic: done ? c.clinic : '', advice: '',
      firstResponseAt: first ? ago(first[0]) : 0, firstResponder: first ? G : '', escalatedAt: 0,
      lastMsgAt: lastAt, lastMsg: String(last[3] || 'Attachment').slice(0, 80), lastFromId: last[1] ? last[1].id : ''
    });
    msgs.forEach(([m, who, kind, text, files]) => batch.set(rr.collection('messages').doc(), {
      ts: ago(m), senderId: who ? who.id : '', sender: who ? displayName(who) : 'GSH Ophthalmology', kind, text, files: files || [], replyTo: '', mentions: [], rid: '', vis: 'all' }));
    await batch.commit();
    for (const u of done ? [rf, gsh] : [rf]) await db.doc('reads/' + u.id).set({ [id]: { r: lastAt } }, { merge: true });
  }
  for (const prefix of ['up/testref01/', 'up/testcons01/']) {   // leftovers from the first test run (fake files)
    const [fs] = await bucket.getFiles({ prefix });
    await Promise.all(fs.map(f => f.delete().catch(() => {})));
  }
  await flag.set({ v: SEED, at: now });
  console.log('examples added');
}

exports.tick = onSchedule({ schedule: 'every 5 minutes', timeZone: 'Africa/Johannesburg' }, async () => {
  fetch('https://us-central1-eyelink-gsh.cloudfunctions.net/api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"data":{"action":"ping"}}' }).catch(() => {});   // keep warm
  await ensureCors().catch(e => noteOnce('storage cors failed', e.message));
  await refreshConfig().catch(e => noteOnce('config refresh failed', e.message));
  await seedExamples().catch(e => console.error('examples', e));
  const cur = await status(), msg = cur.online ? '' : (cur.forced ? 'Referrals are paused: ' + cur.forced.reason + '. ' : '') + await setting('offline_message');
  if (cur.message !== msg || (cur.banner || '') !== await setting('banner')) await setStatus({});   // a banner set in the Sheet reaches every phone within 5 min
  const now = Date.now(), today = ymd(now), meta = db.doc('meta/tick'), m = (await meta.get()).data() || {};
  if (inHours(now, await setting('extra_holidays')) && m.rosterDay !== today) {
    await meta.set({ rosterDay: today }, { merge: true });
    const row = ((await db.doc('config/roster').get()).data() || { list: [] }).list.find(x => String(x.date).slice(0, 10) === today);
    const q = row && normEmail(row.email) ? await db.collection('users').where('email', '==', normEmail(row.email)).limit(1).get() : null;
    const u = q && !q.empty ? { id: q.docs[0].id, ...q.docs[0].data() } : null, st = await status();
    if (u && u.status === 'active' && RECEIVERS.includes(u.role) && !st.oncallId) {
      await log('roster', null, u, '');
      await setStatus({ oncallId: u.id });
      await push([u.id], 'You are on call', 'You are rostered on call for GSH Ophthalmology today', '');
    }
  }
  const st = await status();
  const reds = await db.collection('referrals').where('triage', '==', 'red').where('status', '==', 'sent').get();
  let to = null;
  for (const d of reds.docs) {
    const x = d.data();
    const due = x.escalatedAt ? now - x.escalatedAt >= RED_MS - 60e3 : now - x.created >= RED_MS;
    if (x.firstResponseAt || !due || x.demo || x.example) continue;   // demos and examples never raise the alarm
    if (!st.oncall && !RED_ALERT_WHEN_NOBODY_ON_CALL) break;   // paused: whoever goes on call next is alerted straight away
    to = to || (st.oncall ? [st.oncall.id] : await staffIds(true));   // nobody on call: the consultants
    await d.ref.update({ escalatedAt: now });
    await push(to, 'RED referral unanswered', x.reason + ' - waiting ' + Math.round((now - x.created) / 60000) + ' min', d.id, true);
  }
});

// ---------- nightly: a readable copy in the Google Sheet (Export tabs) ----------
exports.nightly = onSchedule({ schedule: '0 2 * * *', timeZone: 'Africa/Johannesburg', timeoutSeconds: 540, memory: '512MiB' }, async () => {
  const [refs, users, logs] = await Promise.all([db.collection('referrals').get(), db.collection('users').get(), db.collection('log').orderBy('ts').get()]);
  const iso = t => t ? sast(t).toISOString().slice(0, 16).replace('T', ' ') : '';   // SA time, e.g. 2026-12-04 00:08
  const refCols = ['id', 'created', 'updated', 'triage', 'status', 'referrer', 'referrerInstitution', 'referrerPhone', 'patientName', 'patientSurname', 'idNumber', 'noIdReason', 'foreigner', 'docNumber',
    'dob', 'sex', 'age', 'folderNumber', 'address', 'suburb', 'facility', 'occupation', 'patientPhone', 'reason', 'vaRight', 'vaRightNote', 'vaLeft', 'vaLeftNote', 'clinicalSummary', 'questions',
    'assignee', 'assigneePhone', 'acceptedAt', 'apptDate', 'clinic', 'advice', 'firstResponseAt', 'firstResponder', 'escalatedAt', 'oncall', 'lastMsgAt', 'lastMsg', 'files'];
  const times = ['created', 'updated', 'dob', 'acceptedAt', 'apptDate', 'firstResponseAt', 'escalatedAt', 'lastMsgAt'];
  const cell = (x, k) => times.includes(k) ? iso(x[k]) : k === 'files' ? (x.files || []).map(f => f.name + (f.eye ? ' (' + f.eye + ')' : '')).join(', ') : x[k] == null ? '' : x[k];
  const userCols = ['email', 'displayName', 'name', 'surname', 'role', 'status', 'phone', 'institution', 'profession', 'hpcsa', 'created', 'approvedBy'];
  const msgs = [];
  // each referral's chat, 20 referrals at a time (a year of data stays well inside the time limit)
  for (let i = 0; i < refs.docs.length; i += 20) {
    const chats = await Promise.all(refs.docs.slice(i, i + 20).map(d => d.ref.collection('messages').orderBy('ts').get().then(q => [d.id, q.docs])));
    chats.forEach(([id, docs]) => docs.forEach(m => { const x = m.data(); msgs.push([id, iso(x.ts), x.sender, x.kind, x.text, (x.files || []).map(f => f.name).join(', ')]); }));
  }
  // ponytail: reads every message nightly; export only the last day's changes once this costs more than a few cents
  await bridge('export', { tabs: {
    'Export Referrals': [refCols, ...refs.docs.map(d => { const x = { id: d.id, ...d.data() }; return refCols.map(k => cell(x, k)); })],
    'Export Messages': [['referral', 'time', 'sender', 'kind', 'text', 'files'], ...msgs],
    'Export Users': [userCols, ...users.docs.map(d => { const x = d.data(); return userCols.map(k => k === 'created' ? iso(x[k]) : x[k] == null ? '' : x[k]); })],
    'Export Log': [['time', 'action', 'by', 'target', 'reason'], ...logs.docs.map(d => { const l = d.data(); return [iso(l.ts), l.action, l.by, l.target, l.reason]; })]
  } });
});
