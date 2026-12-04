// Runs the real backend (Code.js) against fake Google services through a full day of referrals.
// Run: node test/e2e.test.js
process.env.TZ = 'Africa/Johannesburg';
const fs = require('fs'), vm = require('vm'), assert = require('assert'), path = require('path'), crypto = require('crypto');
const makeGAS = require('./fake-gas');

const clock = { now: Date.parse('2026-12-01T09:00:00') };   // a Tuesday
class FakeDate extends Date {
  constructor(...a) { a.length ? super(...a) : super(clock.now); }
  static now() { return clock.now; }
}
const gas = makeGAS({
  sha256: s => [...crypto.createHash('sha256').update(s).digest()],
  b64enc: x => Buffer.from(typeof x === 'string' ? x : x.map(b => b & 255)).toString('base64'),
  b64dec: s => [...Buffer.from(s, 'base64')],
  uuid: () => crypto.randomUUID()
});
const ctx = { ...gas, console: { ...console, error() {} }, Date: FakeDate, JSON, Math };
vm.createContext(ctx);
for (const f of ['backend/shared.js', 'backend/Code.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), ctx);

const post = (action, data = {}) => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify({ action, ...data }) } }).body);
// sign-ups fetch their emailed code first, like a real user would (pass code: null to skip)
const call = (action, data = {}) => {
  if (action === 'signup' && data.code === undefined && /@/.test(data.email || '')) {
    post('signupCode', { email: data.email });
    const mail = gas.outbox.filter(x => x.to === String(data.email).trim().toLowerCase() && /sign-up code/.test(x.subject)).at(-1);
    if (mail) data = { ...data, code: mail.body.match(/\d{6}/)[0] };
  }
  return post(action, data);
};
const ok = (action, data) => { const r = call(action, data); assert(!r.error, action + ': ' + r.error); return r; };
const fails = (action, data, re) => { const r = call(action, data); assert(r.error && re.test(r.error), action + ' should fail ' + re + ' got ' + JSON.stringify(r)); };
const at = s => { clock.now = Date.parse(s); ctx.cache_().remove('status'); };
const rows = n => ctx.read_(n);
const statusNow = () => ok('sync', { token: owner }).status;

gas.PropertiesService.getScriptProperties().setProperty('OWNER_EMAIL', 'owner@example.com');
gas.PropertiesService.getScriptProperties().setProperty('LEGACY_API', '1');   // the old app's API, still tested here
ctx.setup();
gas.sheets.Reads.rows[0] = ['referralId', 'userId', 'readAt'];
gas.sheets.Log.rows[0] = ['ts', 'action'];
gas.sheets.Log.rows.push(['x', 'y']);
gas.sheets.Roster.rows[0] = ['email', 'date'];
gas.sheets.Roster.rows.push(['a', 'b']);
ctx.ensureHeaders_();
assert.deepStrictEqual(gas.sheets.Reads.rows[0], [...ctx.TABS.Reads], 'empty tab: header rewritten');
assert.deepStrictEqual(gas.sheets.Log.rows[0], [...ctx.TABS.Log], 'columns added at the end: header extended');
assert.deepStrictEqual(gas.sheets.Roster.rows[0], ['email', 'date'], 'reordered with data: left alone');
gas.sheets.Log.rows.pop(); gas.sheets.Roster.rows = [ctx.TABS.Roster];

// --- email code at sign-up ---
fails('signup', { name: 'N', surname: 'C', email: 'nocode@example.com', phone: '0820000009', password: 'password1', institution: 'a', profession: 'b', code: null }, /expired/);
post('signupCode', { email: 'nocode@example.com' });
fails('signup', { name: 'N', surname: 'C', email: 'nocode@example.com', phone: '0820000009', password: 'password1', institution: 'a', profession: 'b', code: '000000' }, /Wrong email code/);

// --- support form: goes to the support address (owner if none set), reply-to the sender, rate limited ---
fails('support', { name: 'Pat', contact: 'pat@example.com' }, /Missing/);
for (let i = 0; i < 3; i++) post('support', { name: 'Pat', contact: 'Pat@Example.com', message: 'Cannot log in ' + i, who: 'not logged in' });
let sm = gas.outbox.at(-1);
assert(sm.to === 'owner@example.com' && /support: Pat/.test(sm.subject) && /Cannot log in 2/.test(sm.body) && sm.opts.replyTo === 'pat@example.com' && sm.opts.name === 'EyeLink GSH', 'support email');
assert(/Too many/.test(post('support', { name: 'Pat', contact: 'pat@example.com', message: 'again' }).error), 'support rate limit');
assert(gas.outbox.filter(m => /sign-up code/.test(m.subject)).every(m => m.opts.name === 'EyeLink GSH' && /^\d{6} is your EyeLink GSH sign-up code$/.test(m.subject)), 'app emails show as EyeLink GSH, code in the subject');

// --- accounts ---
const owner = ok('signup', { name: 'Casper', surname: 'G', email: 'Owner@Example.com', phone: '082 000 0001', password: 'password1' }).token;
const opt = ok('signup', { name: 'Olive', surname: 'Optom', email: 'optom@example.com', phone: '0820000002', password: 'password2', institution: 'Spec Savers Obs', profession: 'Optometrist', hpcsa: 'OP123' }).token;
const mails = gas.outbox.length;
assert(/already registered.*Forgot password/.test(post('signupCode', { email: ' Optom@Example.com ' }).error), 'existing email: no code, told to reset password');
assert.strictEqual(gas.outbox.length, mails, 'no email sent for an existing account');
fails('signup', { name: 'X', surname: 'Y', email: 'optom@example.com', phone: '0820000003', password: 'password2', institution: 'a', profession: 'b', code: null }, /expired/);
assert(ok('signup', { name: 'Reg', surname: 'Istrar', email: 'reg@example.com', phone: '0820000004', password: 'password3', staffRole: 'registrar' }).pending);
assert.strictEqual(ok('signup', { name: 'Katherine', surname: 'Coetzee', callMe: 'Kate', email: 'kate@example.com', phone: '0820000077', password: 'password9', institution: 'Obs', profession: 'Optometrist' }).token && rows('Users').find(x => x.email === 'kate@example.com').callMe, 'Kate', 'display name chosen at sign-up');
assert(ok('signup', { name: 'Mo', surname: 'Officer', email: 'mo@example.com', phone: '0820000005', password: 'password4', staffRole: 'mo' }).pending);
assert(ok('login', { email: 'reg@example.com', password: 'password3' }).pending, 'pending cannot log in');
fails('pendingUsers', { token: opt }, /Consultants only/);
const pend = ok('pendingUsers', { token: owner }).users;
assert.strictEqual(pend.length, 2);
pend.forEach(u => ok('approve', { token: owner, id: u.id, role: u.role }));
const reg = ok('login', { email: 'reg@example.com', password: 'password3' }).token;
const mo = ok('login', { email: 'mo@example.com', password: 'password4' }).token;
fails('login', { email: 'reg@example.com', password: 'nope' }, /Wrong email/);
assert.strictEqual(rows('Users')[0].role, 'consultant', 'owner email becomes consultant');
assert.strictEqual(rows('Users')[0].phone, '+27820000001', 'phone kept as text');

// --- offline: nobody on call ---
let st = statusNow();
assert(!st.online && /021 404 9111/.test(st.message));
fails('saveDraft', { token: opt, data: { patientName: 'A' } }, /not receiving/);
fails('submitReferral', { token: opt, data: {} }, /Confirm that your details/);
fails('submitReferral', { token: opt, data: { referrerConfirmed: true } }, /Missing/);

// --- on call ---
fails('goOnCall', { token: opt }, /cannot go on call/);
ok('goOnCall', { token: reg });
st = statusNow();
assert(st.online && /Registrar/.test(st.oncall.name));
fails('goOnCall', { token: mo }, /hand over/);

// --- referral ---
const ID = (() => { for (let c = 0; c < 10; c++) if (ctx.validSAID('000906103808' + c)) return '000906103808' + c; })();
ok('saveDraft', { token: opt, data: { patientName: 'Pat' } });
const file = ok('uploadFile', { token: opt, name: 'fundus.jpg', mime: 'image/jpeg', data: Buffer.from('img').toString('base64') }).file;
fails('uploadFile', { token: opt, name: 'x.exe', mime: 'application/x-msdownload', data: 'AA==' }, /Only photos/);
const file2 = ok('uploadFile', { token: opt, name: 'left.jpg', mime: 'image/jpeg', data: Buffer.from('img2').toString('base64') }).file;
const base = { referrerConfirmed: true, triage: 'red', patientName: '=HYPERLINK("x")', patientSurname: 'Patient', idNumber: ID, sex: 'Female', folderNumber: 'NEW', patientPhone: '082 555 0000',
  address: '1 Main Rd', suburb: 'Observatory', facility: 'Groote Schuur Hospital', occupation: 'Welder', reason: 'Suspected open globe injury',
  vaRight: '6/9', vaLeft: 'Cannot assess', vaLeftNote: 'Eye padded', clinicalSummary: 'Hit by stone', questions: 'Please assess for open globe', eyeR: [file], eyeL: [file2], files: [] };
fails('submitReferral', { token: opt, data: { ...base, vaLeftNote: '' } }, /cannot be assessed/);
fails('submitReferral', { token: opt, data: { ...base, vaRight: '6/10' } }, /visual acuity for the right/);
fails('submitReferral', { token: opt, data: { ...base, eyeL: [] } }, /photo of the left eye/);
assert.strictEqual(call('submitReferral', { token: opt, data: { ...base, eyeL: [] } }).field, 'eyeL', 'errors name the box to fix');
assert.strictEqual(call('submitReferral', { token: opt, data: { ...base, patientPhone: '12' } }).field, 'patientPhone');
fails('submitReferral', { token: opt, data: { ...base, questions: '' } }, /Missing: questions/);
fails('submitReferral', { token: opt, data: { ...base, patientPhone: '12' } }, /patient cell/);
fails('submitReferral', { token: opt, data: { ...base, idNumber: '', noIdReason: 'Lost', foreigner: 'Yes', dob: '1990-05-05' } }, /document number/);
fails('submitReferral', { token: opt, data: { ...base, idNumber: '1234567890123' } }, /SA ID number: The first 6 digits/);
fails('submitReferral', { token: opt, data: { ...base, sex: 'Male' } }, /belongs to a female but male/);
fails('submitReferral', { token: opt, data: { ...base, sex: '' } }, /patient's sex/);
fails('submitReferral', { token: opt, data: { ...base, idNumber: '', noIdReason: 'Lost', foreigner: 'No', dob: '' } }, /date of birth/);
fails('submitReferral', { token: opt, data: { ...base, idNumber: '', noIdReason: 'Lost', foreigner: 'No', dob: '2099-01-01' } }, /date of birth/);
fails('submitReferral', { token: opt, data: { ...base, referrerConfirmed: false } }, /Confirm that your details/);
fails('submitReferral', { token: reg, data: base }, /staff cannot send/);
fails('updateProfile', { token: opt, name: 'Olive', surname: 'Optom', phone: 'x', institution: 'a', profession: 'b' }, /valid cell/);
assert.strictEqual(ok('updateProfile', { token: opt, name: 'Olive', surname: 'Optom', phone: '083 111 2222', institution: 'Obs Eye Care', profession: 'Optometrist' }).me.institution, 'Obs Eye Care');
// the name others see is what the person chose (sign-up or profile); empty = first name + surname; no MP magic
{
  const P = { token: opt, name: 'Olive', surname: 'Optom', phone: '083 111 2222', institution: 'Obs Eye Care', profession: 'Optometrist' };
  assert.strictEqual(ok('updateProfile', { ...P, hpcsa: 'MP 0123456' }).me.name, 'Olive Optom (Optometrist)', 'MP number adds nothing');
  const me = ok('updateProfile', { ...P, callMe: 'Dr O Optom' }).me;
  assert(me.name === 'Dr O Optom (Optometrist)' && me.first === 'Olive' && me.callMe === 'Dr O Optom', 'chosen display name');
  ok('updateProfile', { ...P, hpcsa: 'OP123' });   // back as before for the rest of the tests
  assert.strictEqual(ok('sync', { token: opt }).me.name, 'Olive Optom (Optometrist)', 'empty = first name + surname');
}
const refId = ok('submitReferral', { token: opt, data: base }).id;
assert(ok('sync', { token: reg }).refs.find(x => x.id === refId).mine, "new referral lands in the on-call doctor's My patients");
let ref = rows('Referrals')[0];
assert.strictEqual(ref.idNumber, ID, 'ID number keeps leading zeros');
assert.strictEqual(ref.sex, 'Female');
assert.strictEqual(new Date(ref.dob).getFullYear(), 2000, 'date of birth from the ID');
assert.strictEqual(ref.age, '26 years, 2 months', 'exact age at referral');
assert.strictEqual(ref.patientName, '=HYPERLINK("x")', 'formula stored as plain text');
assert.strictEqual(ref.facility, 'Groote Schuur Hospital', 'referral path saved');
assert.strictEqual(ref.vaRight, '6/9', 'VA stored as text, not turned into a date');
assert.deepStrictEqual(JSON.parse(ref.files).map(f => f.eye), ['R', 'L'], 'eye photos tagged');
assert(!('oncall' in ok('status').status), 'public status hides on-call name and cell');
assert(!gas.sheets.Referrals.rows[1][ctx.DATA_COLS], 'Send does not wait for the Sheet thumbnail');
ctx.tick();
assert(gas.sheets.Referrals.rows[1][ctx.DATA_COLS].cellImage, 'thumbnail in cell');
assert(!gas.PropertiesService.getScriptProperties().getProperty('thumbQueue'), 'thumbnail queue emptied');
assert.strictEqual(rows('Drafts').length, 0, 'draft cleared');

// registrar (on call) sees it on top; auto-reply is in the thread
let s = ok('sync', { token: reg });
assert.strictEqual(s.refs[0].id, refId);
assert(s.refs[0].unread);
let t = ok('open', { token: reg, id: refId });
assert(t.can.message && t.can.outcome && !t.can.intervene);
assert.strictEqual(t.msgs[0].kind, 'system');

// referrer messages; ticks go sent/delivered -> read once the registrar opens it
clock.now += 1000;
t = ok('sendMessage', { token: opt, id: refId, text: 'Patient is waiting' });
assert.strictEqual(t.msgs.at(-1).tick, 'sent');
clock.now += 1000;
ok('sync', { token: reg });
assert.strictEqual(ok('open', { token: opt, id: refId }).msgs.at(-1).tick, 'delivered', 'registrar app synced');
clock.now += 1000;
ok('open', { token: reg, id: refId });
t = ok('open', { token: opt, id: refId });
assert.strictEqual(t.msgs.at(-1).tick, 'read');

// MO not involved: can view, can't message, and the participants see a "viewed" note (referrer doesn't)
t = ok('open', { token: mo, id: refId });
assert(!t.can.message && !t.can.outcome);
fails('sendMessage', { token: mo, id: refId, text: 'hi' }, /involved/);
assert(ok('open', { token: reg, id: refId }).msgs.some(m => m.kind === 'staff' && /Officer/.test(m.text)));
assert(!ok('open', { token: opt, id: refId }).msgs.some(m => m.kind === 'staff'));

// red unanswered for 15 min -> escalation
at('2026-12-01T09:16:00');
ctx.tick();
assert(rows('Referrals')[0].escalatedAt, 'red escalated after 15 min');

// consultant reads silently, then intervenes
const before = ctx.msgs_(refId).length;
t = ok('open', { token: owner, id: refId });
assert(t.can.intervene && ctx.msgs_(refId).length === before, 'consultant view is anonymous');
ok('sendMessage', { token: owner, id: refId, text: 'Please see now' });
assert.strictEqual(ctx.msgs_(refId).at(-1).kind, 'intervention');
assert(rows('Referrals')[0].firstResponseAt, 'response time recorded');

// accept with appointment
fails('accept', { token: mo, id: refId, apptDate: '2026-12-02', clinic: 'Casualty' }, /Not allowed/);
ok('accept', { token: reg, id: refId, apptDate: '2026-12-02', clinic: 'Eye casualty' });
ref = rows('Referrals')[0];
assert.strictEqual(ref.status, 'accepted');
assert(/ACCEPTED/.test(ok('open', { token: opt, id: refId }).msgs.at(-1).text));
assert.strictEqual(ok('search', { token: mo, q: 'patient' }).refs.length, 1);
assert.strictEqual(ok('search', { token: opt, q: 'patient' }).refs.length, 1);

// first responder recorded for registrar stats
assert(/Consultant|Registrar/.test(rows('Referrals')[0].firstResponder), 'first responder saved');

// on call has no hours: still on at night until someone goes off call; nobody on call = referrals blocked
const nightAt = clock.now;
at('2026-12-01T23:30:00');
assert(statusNow().online, 'still on call at 23:30: no clock turns it off');
ok('goOffCall', { token: reg });
assert(!statusNow().online && !statusNow().oncall, 'off call = offline');
fails('submitReferral', { token: mo, data: { ...base, eyeR: [], eyeL: [] } }, /staff cannot send/);
fails('saveDraft', { token: opt, data: { patientName: 'x' } }, /not receiving/);
ok('goOnCall', { token: reg });
assert(statusNow().online, 'on call again at night');
clock.now = nightAt; ctx.cache_().remove('status');

// involvement, archive, on-call recorded, stats
ref = rows('Referrals')[0];
assert(/Registrar/.test(ref.oncall), 'on-call doctor at submission recorded');
let regSync = ok('sync', { token: reg }).refs.find(x => x.id === refId);
assert(regSync.mine && !regSync.archived, 'registrar who accepted is involved');
assert(!ok('sync', { token: mo }).refs.find(x => x.id === refId).mine, 'MO who only viewed is not involved');
ok('archive', { token: reg, id: refId, on: true });
assert(ok('sync', { token: reg }).refs.find(x => x.id === refId).archived, 'archived for the registrar');
assert(!ok('sync', { token: owner }).refs.find(x => x.id === refId).archived, 'archive is per user');
clock.now += 1000;
ok('sendMessage', { token: opt, id: refId, text: 'Patient asks about time' });
assert(!ok('sync', { token: reg }).refs.find(x => x.id === refId).archived, 'new message brings it back to active');
ok('archive', { token: reg, id: refId, on: true });
ok('archive', { token: reg, id: refId, on: false });
assert(!ok('sync', { token: reg }).refs.find(x => x.id === refId).archived, 'unarchive');
fails('stats', { token: reg }, /Consultants only/);
const st1 = ok('stats', { token: owner });
assert.strictEqual(st1.refs.length, 1);
assert(st1.refs[0].firstResponder, 'stats carry the first responder');
assert(st1.refs[0].firstResponseAt && st1.refs[0].profession === 'Optometrist' && /Registrar/.test(st1.refs[0].oncall));
assert(!('patientName' in st1.refs[0]) && !('idNumber' in st1.refs[0]), 'no patient identifiers in stats');
assert(st1.users.length >= 4 && st1.log.every(l => l.action !== 'viewed referral'));

// handover + force offline
const staff = ok('listStaff', { token: reg }).staff;
const moId = staff.find(x => x.role === 'mo').id;
fails('handover', { token: opt, toId: moId }, /Not allowed|Only the person/);
ok('handover', { token: reg, toId: moId });
assert(/Officer/.test(statusNow().oncall.name));
fails('forceOffline', { token: reg, reason: 'x' }, /Only the person/);
ok('forceOffline', { token: mo, reason: 'Theatre emergency' });
st = statusNow();
assert(!st.online && /Theatre emergency/.test(st.message));
ok('resumeOnline', { token: owner });
assert(statusNow().online);
assert(rows('Log').some(l => l.action === 'force offline' && l.reason === 'Theatre emergency'), 'logged');

// 16:00 no longer ends on call; only going off call does. A draft started before that may still be sent (within 24 h)
at('2026-12-01T15:55:00');
ok('saveDraft', { token: opt, data: { patientName: 'Late' } });
at('2026-12-01T16:05:00');
ctx.tick();
assert(statusNow().online && /Officer/.test(statusNow().oncall.name), 'no auto off at 16:00');
fails('goOffCall', { token: reg }, /Only the person/);
ok('goOffCall', { token: mo });
st = statusNow();
assert(!st.online && !st.oncall, 'went off call');
assert(rows('Log').some(l => l.action === 'off call'), 'off call logged');
const late = { ...base, triage: 'green', patientName: 'Late', reason: 'Cataract', files: [] };
assert(ok('submitReferral', { token: opt, data: late }).id, 'within 24h of draft start');
at('2026-12-01T17:00:00');
fails('saveDraft', { token: opt, data: { patientName: 'New' } }, /not receiving/);

// roster puts the registrar on call next weekday morning; weekend stays offline
gas.sheets.Roster.appendRow(['2026-12-02', 'reg@example.com']);
at('2026-12-02T08:02:00');
ctx.tick();
assert(/Registrar/.test(statusNow().oncall.name), 'rostered on call at 08:00');
at('2026-12-05T10:00:00');
assert(statusNow().online, 'still on call on Saturday until someone goes off call');
ok('goOffCall', { token: owner });
assert(!statusNow().online, 'a consultant can take someone off call');

// password reset by emailed code
ok('requestReset', { email: 'optom@example.com' });
const code = gas.outbox.at(-1).body.match(/\d{6}/)[0];
fails('resetPassword', { email: 'optom@example.com', code: '000000', password: 'newpass12' }, /Wrong code/);
assert(ok('resetPassword', { email: 'optom@example.com', code, password: 'newpass12' }).token);
assert(ok('login', { email: 'optom@example.com', password: 'newpass12' }).token);

// sync fast path when nothing changed
s = ok('sync', { token: reg });
assert(ok('sync', { token: reg, v: s.v }).same);
ok('logout', { token: reg });
fails('sync', { token: reg }, /AUTH/);

// pre-approved list: cell + surname match = active straight away, with the list's role
gas.sheets.Invites.appendRow(['0710000001', 'Testreg', 'registrar', '']);
gas.sheets.Invites.appendRow(['710000002', 'Testmo', 'mo', '']);   // Sheets dropped the leading 0
const alSignup = { name: 'A', surname: 'testreg', email: 'al@example.com', phone: '071 000 0001', password: 'password9', staffRole: 'consultant' };
assert(ok('signup', { ...alSignup, surname: 'Smith', email: 'impostor@example.com' }).pending, 'right cell, wrong surname: normal approval');
const al = ok('signup', alSignup).token;
assert(al, 'pre-approved registrar logged straight in');
let alUser = rows('Users').find(x => x.email === 'al@example.com');
assert.strictEqual(alUser.role, 'registrar', 'role comes from the list, not the form');
assert(rows('Invites')[0].usedBy === alUser.id && rows('Log').some(l => l.action === 'auto-approved'));
assert(ok('signup', { name: 'D', surname: 'Testmo', email: 'dh@example.com', phone: '0710000002', password: 'password9', institution: 'x', profession: 'y' }).token, 'works from the referrer tab too');
assert.strictEqual(rows('Users').find(x => x.email === 'dh@example.com').role, 'mo');
assert(ok('signup', { ...alSignup, email: 'al2@example.com' }).pending, 'a used invite cannot be used again');
const pend2 = ok('pendingUsers', { token: owner });
assert(pend2.waiting.length === 0 && pend2.staff.some(x => x.email === 'al@example.com' && x.approvedBy === 'Pre-approved list'));

// recovery by cell number: login, emailed code, consultant-phoned code
assert(ok('login', { email: '071 000 0001', password: 'password9' }).token, 'log in with cell number');
ok('requestReset', { email: '0710000001' });
assert.strictEqual(gas.outbox.at(-1).to, 'al@example.com', 'reset code goes to the email on that cell number');
fails('recoveryCode', { token: al, id: alUser.id }, /Consultants only/);
const rc = ok('recoveryCode', { token: owner, id: alUser.id });
assert(/^\d{6}$/.test(rc.code) && rc.phone === '+27710000001');
assert(ok('resetPassword', { email: '0710000001', code: rc.code, password: 'newpass99' }).token, 'reset with the phoned code');
assert(ok('login', { email: 'al@example.com', password: 'newpass99' }).token);

// remove access
fails('revoke', { token: owner, id: rows('Users').find(x => x.email === 'owner@example.com').id }, /own access/);
ok('revoke', { token: owner, id: alUser.id });
fails('sync', { token: al }, /AUTH/);
fails('login', { email: 'al@example.com', password: 'newpass99' }, /not active/);

// profile: photo + about
const pic = ok('uploadFile', { token: owner, name: 'profile.jpg', mime: 'image/jpeg', data: Buffer.from('face').toString('base64') }).file;
const optPdf = ok('uploadFile', { token: opt, name: 'x.pdf', mime: 'application/pdf', data: Buffer.from('p').toString('base64') }).file;
fails('setPhoto', { token: owner, id: optPdf.id }, /Choose a photo/);
assert.strictEqual(ok('setPhoto', { token: owner, id: pic.id }).me.photo, pic.id);
const optTok = ok('login', { email: 'optom@example.com', password: 'newpass12' }).token;
assert(ok('getFile', { token: optTok, id: pic.id }).data, 'anyone logged in can see a profile photo');
assert.strictEqual(ok('updateProfile', { token: optTok, name: 'Olive', surname: 'Optom', phone: '083 111 2222', institution: 'Obs Eye Care', profession: 'Optometrist', about: 'Glaucoma interest. Mon-Fri 8-5.' }).me.about, 'Glaucoma interest. Mon-Fri 8-5.');
assert.strictEqual(ok('setPhoto', { token: owner, id: '' }).me.photo, '', 'photo removed');

// replies, and a retried send (same request id) is saved once
const prior = ok('open', { token: owner, id: refId }).msgs, target = prior.at(-1).id;
let rt = ok('sendMessage', { token: owner, id: refId, text: 'Re: that', replyTo: target, rid: 'abc123' });
assert.strictEqual(rt.msgs.at(-1).replyTo, target, 'reply stored');
rt = ok('sendMessage', { token: owner, id: refId, text: 'Re: that', replyTo: target, rid: 'abc123' });
assert.strictEqual(rt.msgs.length, prior.length + 1, 'retry did not save a second copy');
assert.strictEqual(ok('sendMessage', { token: owner, id: refId, text: 'x', replyTo: '=HACK()' }).msgs.at(-1).replyTo, '', 'bad reply id dropped');
// ticks: the sender's open chat learns about the read on the next refresh, even though nothing new was posted
{
  clock.now += 1000;
  const sent = ok('sendMessage', { token: optTok, id: refId, text: 'tick test' }).msgs.at(-1);
  assert.strictEqual(sent.tick, 'sent');
  const v = ok('sync', { token: optTok }).v;
  clock.now += 1000; ok('open', { token: owner, id: refId });
  const s = ok('sync', { token: optTok, v, openId: refId });
  assert(s.same && s.ticks.id === refId && s.ticks.lastRead >= sent.ts, 'read tick reaches the sender without a new message');
}
fails('accept', { token: owner, id: refId, apptDate: '2000-01-01', clinic: 'Retina' }, /in the past/);

// hand over, add people, leave: each one is noted in the chat
const reg2 = ok('login', { email: 'reg@example.com', password: 'password3' }).token, mo2 = ok('login', { email: 'mo@example.com', password: 'password4' }).token;
const regId = staff.find(x => x.role === 'registrar').id, inChat = (th, id) => th.members.some(m => m.id === id);
fails('handOver', { token: optTok, id: refId, toId: moId }, /Only the GSH doctor/);
fails('handOver', { token: owner, id: refId, toId: regId }, /already has this referral/);
let th = ok('handOver', { token: reg2, id: refId, toId: moId, rid: 'h1' });
assert.strictEqual(th.ref.assigneeId, moId);
assert(th.msgs.at(-1).kind === 'member' && /handed this referral over to Mo/.test(th.msgs.at(-1).text));
assert(!inChat(th, regId), 'handing over takes you out of the chat');
assert.strictEqual(ok('handOver', { token: reg2, id: refId, toId: moId, rid: 'h1' }).msgs.length, th.msgs.length, 'retried hand over saved once');
fails('leave', { token: mo2, id: refId }, /Hand it over/);
fails('leave', { token: optTok, id: refId }, /stay in the chat/);
fails('addPeople', { token: optTok, id: refId, toId: regId }, /Only GSH staff/);
th = ok('addPeople', { token: mo2, id: refId, toId: regId });
assert(inChat(th, regId) && /added Reg .* to the chat/.test(th.msgs.at(-1).text));
fails('addPeople', { token: mo2, id: refId, toId: regId }, /already in this chat/);
assert(ok('sync', { token: reg2 }).refs.find(r => r.id === refId).mine, 'added person sees it under My patients');
th = ok('leave', { token: reg2, id: refId });
assert(!inChat(th, regId) && /left the chat/.test(th.msgs.at(-1).text));
assert(!ok('sync', { token: reg2 }).refs.find(r => r.id === refId).mine, 'gone from My patients after leaving');
assert(ok('open', { token: optTok, id: refId }).msgs.some(m => /left the chat/.test(m.text)), 'referrer sees who joined and left');

// toolkit pictures: staff only
let km = ok('sendMessage', { token: mo2, id: refId, text: ctx.KIT.shield.caption, kit: 'shield' }).msgs.at(-1);
assert.deepStrictEqual(km.files, [{ kit: 'shield', name: 'Eye shield for open globe', mime: 'image/jpeg' }]);
assert.deepStrictEqual(ok('sendMessage', { token: optTok, id: refId, text: 'hi', kit: 'shield' }).msgs.at(-1).files, [], 'referrers cannot send toolkit pictures');

// @mentions: staff can pull in any staff member; referrers can only mention people already in the chat
assert(!inChat(ok('open', { token: mo2, id: refId }), regId));
th = ok('sendMessage', { token: mo2, id: refId, text: '@Reg Istrar please look', mentions: [regId, 'nobody'] });
assert.strictEqual(th.msgs.at(-1).mentions, regId);
assert(/added Reg Istrar .* to the chat/.test(th.msgs.at(-2).text) && inChat(th, regId), 'mentioned staff member joins the chat');
const ownerId = ok('sync', { token: owner }).me.id;
ok('leave', { token: reg2, id: refId });
th = ok('sendMessage', { token: optTok, id: refId, text: '@Mo hello', mentions: [regId, moId] });
assert.strictEqual(th.msgs.at(-1).mentions, moId, 'referrer cannot mention someone outside the chat');

// same patient referred again: staff see the earlier referral; the new referrer does not
if (!statusNow().oncall) ok('goOnCall', { token: owner });
const again = ok('submitReferral', { token: optTok, data: { ...base, patientName: 'Same', reason: 'Second problem' } }).id;
const staffView = ok('open', { token: owner, id: again });
assert(staffView.history.some(h => h.id === refId), 'earlier referral in patient history');
assert(staffView.msgs.some(m => m.kind === 'staff' && /Same patient as/.test(m.text)), 'staff note about the earlier referral');
const refView = ok('open', { token: optTok, id: again });
assert(!refView.history.length && !refView.msgs.some(m => /Same patient/.test(m.text)), 'referrer sees neither');

// New / Replied / Sent: who sent the last message, per viewer
clock.now += 60e3;
ok('sendMessage', { token: owner, id: refId, text: 'Last word from GSH' });
assert.strictEqual(ok('sync', { token: owner }).refs.find(r => r.id === refId).lastFrom, 'me');
const optRef = ok('sync', { token: optTok }).refs.find(r => r.id === refId);
assert(optRef.lastFrom === 'them' && optRef.unread, 'referrer sees a new reply from GSH ' + JSON.stringify(optRef));
const reopened = ok('open', { token: optTok, id: refId });
assert(reopened.myReadAt > 0 && !ok('sync', { token: optTok }).refs.find(r => r.id === refId).unread, 'opening marks it read');

// peek (background preload) does not mark a referral read; cached read times follow every write
clock.now += 60e3;
ok('sendMessage', { token: owner, id: refId, text: 'One more' });
assert(ok('peek', { token: optTok, id: refId }).msgs.length && ok('sync', { token: optTok }).refs.find(r => r.id === refId).unread, 'peek leaves it unread');
ok('open', { token: optTok, id: refId });
assert(!ok('sync', { token: optTok }).refs.find(r => r.id === refId).unread, 'open marks it read (cached reads updated)');
ok('archive', { token: optTok, id: refId, on: true });
assert(ok('sync', { token: optTok }).refs.find(r => r.id === refId).archived, 'archive shows at once');
ok('archive', { token: optTok, id: refId, on: false });

// sessions slide: still logged in after 20 days, and the expiry moves forward on use
clock.now += 20 * 864e5; ctx.cache_().remove('s:' + ctx.sha_(owner));
ok('sync', { token: owner });
assert(rows('Sessions').find(x => x.tokenHash === ctx.sha_(owner)).expires > clock.now + 24 * 864e5, 'session renewed');
clock.now += 26 * 864e5; ctx.cache_().remove('s:' + ctx.sha_(owner));
fails('sync', { token: owner }, /AUTH/);   // 26 days unused: logged out

// push: a device Firebase reports as gone (404) is forgotten; the working one stays
{
  const P = gas.PropertiesService.getScriptProperties(), U = gas.UrlFetchApp, keep = U.fetchAll;
  const rt = ok('login', { email: 'reg@example.com', password: 'password3' }).token, me = ok('sync', { token: rt }).me.id;
  ok('registerPush', { token: rt, pushToken: 'dead' }); ok('registerPush', { token: rt, pushToken: 'live' });
  P.setProperty('FCM_SERVICE_ACCOUNT', JSON.stringify({ project_id: 'p', client_email: 'x', private_key: 'k' })); ctx.cache_().put('fcm', 'tok', 3000);
  U.fetchAll = reqs => reqs.map(q => ({ getResponseCode: () => JSON.parse(q.payload).message.token === 'dead' ? 404 : 200, getContentText: () => '' }));
  const t = ok('testPush', { token: rt });
  assert(t.configured && t.ok >= 1, 'test push reached the live device');
  assert.deepStrictEqual(JSON.parse(rows('Users').find(x => x.id === me).pushTokens).filter(x => x === 'dead' || x === 'live'), ['live'], 'dead device forgotten');
  U.fetchAll = keep; P.deleteProperty('FCM_SERVICE_ACCOUNT');
}
console.log('e2e passed');
