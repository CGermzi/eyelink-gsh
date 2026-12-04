// EyeLink GSH — Apps Script backend. The bound Google Sheet IS the database; files live in a private Drive folder.
// Every request is a POST {action, token, ...} from the web app; see PUBLIC / AUTHED below.

var TABS = {
  Users: ['id', 'created', 'email', 'salt', 'hash', 'name', 'surname', 'role', 'status', 'phone', 'institution', 'profession', 'hpcsa', 'degree', 'pushTokens', 'approvedBy', 'about', 'photo', 'callMe'],
  Referrals: ['id', 'created', 'updated', 'triage', 'status', 'referrerId', 'referrer', 'referrerInstitution', 'referrerPhone',
    'patientName', 'patientSurname', 'idNumber', 'dob', 'sex', 'age', 'noIdReason', 'foreigner', 'docNumber', 'folderNumber', 'address', 'suburb', 'facility', 'occupation', 'patientPhone',
    'reason', 'vaRight', 'vaRightNote', 'vaLeft', 'vaLeftNote', 'clinicalSummary', 'questions', 'assigneeId', 'assignee', 'acceptedAt', 'apptDate', 'clinic', 'advice', 'firstResponseAt', 'escalatedAt',
    'oncall', 'participants', 'firstResponder', 'demo', 'lastMsgAt', 'lastMsg', 'files', 'lastFromId', 'img1', 'img2', 'img3', 'img4'],   // 'demo' is unused (demo mode removed 2026-12-03); kept so the sheet's columns don't shift
  Messages: ['id', 'referralId', 'ts', 'senderId', 'sender', 'kind', 'text', 'files', 'replyTo', 'mentions'],   // kind: msg | intervention | system | member (joined/left/handed over) | staff (staff = hidden from referrer)
  Reads: ['referralId', 'userId', 'readAt', 'archivedAt'],
  Sessions: ['tokenHash', 'userId', 'expires'],
  Drafts: ['userId', 'startedAt', 'updated', 'json'],
  Log: ['ts', 'action', 'byId', 'by', 'target', 'reason'],
  Roster: ['date', 'email'],
  Settings: ['key', 'value'],
  Invites: ['phone', 'surname', 'role', 'usedBy']   // pre-approved staff: matching cell + surname at sign-up = active straight away
};
var DATA_COLS = TABS.Referrals.indexOf('img1');   // referral columns before the in-cell images
var RED_MS = 15 * 60 * 1000;
var DEFAULT_SETTINGS = {
  offline_message: 'GSH Ophthalmology is not receiving referrals right now. For RED ophthalmic emergencies, phone the ophthalmology registrar on call via the GSH switchboard: 021 404 9111.',
  auto_reply: 'Thank you for your referral to GSH Ophthalmology. We handle high volumes while running a clinical service, so please bear with us.',
  app_url: '',
  extra_holidays: '',   // comma-separated yyyy-MM-dd, e.g. election days
  support_email: ''     // where the in-app support form goes (Sheet only, never shown to users); blank = OWNER_EMAIL
};

// ---------- HTTP ----------

function doGet() { return ContentService.createTextOutput('EyeLink GSH API'); }

function doPost(e) {
  var out;
  try {
    var r = JSON.parse(e.postData.contents);
    // EyeLink runs on Firebase now: this script only serves the Firebase bridge (LEGACY_API = the old tests only)
    if (r.action !== 'bridge' && !prop_('LEGACY_API')) throw new Error('EyeLink has moved. Close the app completely and open it again.');
    schema_();
    if (PUBLIC[r.action]) out = PUBLIC[r.action](r);
    else if (AUTHED[r.action]) { var u = auth_(r.token); out = r.rid && ONCE[r.action] ? once_(r, u) : AUTHED[r.action](r, u); }
    else throw new Error('Unknown action');
  } catch (err) {
    console.error(err && err.stack || err);
    out = { error: err.message, field: err.field || '' };   // field: which form box the problem is in
  }
  return ContentService.createTextOutput(JSON.stringify(out || {})).setMimeType(ContentService.MimeType.JSON);
}

var PUBLIC = {
  // Firebase bridge: the Sheet's Settings / Roster / Invites go out; email and the nightly export come in. See firebase/DESIGN.md.
  // The secret is set once by the first 'init' call (made right after deploying) and can never be replaced from outside.
  bridge: function (r) {
    var p = PropertiesService.getScriptProperties(), secret = p.getProperty('BRIDGE_SECRET');
    if (!secret && r.op === 'init' && String(r.secret || '').length >= 32) return locked_(function () {
      if (p.getProperty('BRIDGE_SECRET')) throw new Error('Not allowed');
      p.setProperty('BRIDGE_SECRET', String(r.secret));
      log_('bridge connected', null, null, 'Firebase');
      return { ok: true };
    });
    if (!secret || r.secret !== secret) throw new Error('Not allowed');
    if (r.op === 'config') {
      var s = {};
      read_('Settings').forEach(function (x) { s[x.key] = String(x.value); });
      return {
        settings: s,
        roster: read_('Roster').map(function (x) { return { date: typeof x.date === 'number' ? ymd(new Date(x.date)) : String(x.date).slice(0, 10), email: String(x.email) }; }),
        invites: read_('Invites').map(function (x) { return { phone: invitePhone_(x.phone), surname: String(x.surname), role: String(x.role), usedBy: String(x.usedBy || '') }; })
      };
    }
    if (r.op === 'mail') { mail_(r.to, r.subject, r.body, r.replyTo ? { replyTo: r.replyTo } : {}); return { ok: true }; }
    // someone from the old (Sheet) EyeLink logs in to the Firebase one for the first time: bring their profile across
    if (r.op === 'legacyUser') {
      var lu = find_('Users', 'email', normEmail_(r.email));
      if (!lu || lu.status !== 'active') return { user: null };
      return { user: { name: String(lu.name), surname: String(lu.surname), phone: String(lu.phone), institution: String(lu.institution || ''), profession: String(lu.profession || ''),
        hpcsa: String(lu.hpcsa || ''), degree: String(lu.degree || ''), callMe: String(lu.callMe || ''), about: String(lu.about || ''), role: String(lu.role) } };
    }
    if (r.op === 'inviteUsed') {
      var inv = findInvite_(normPhone(r.phone), r.surname);
      if (inv) set_('Invites', inv._row, { usedBy: r.uid });
      return { ok: true };
    }
    if (r.op === 'export') {
      var ss = SpreadsheetApp.getActive();
      Object.keys(r.tabs || {}).forEach(function (name) {
        var sh = ss.getSheetByName(name) || ss.insertSheet(name), rows = r.tabs[name];
        sh.clearContents();
        if (rows.length) sh.getRange(1, 1, rows.length, rows[0].length).setValues(rows.map(function (row) { return row.map(safe_); }));
      });
      return { ok: true };
    }
    throw new Error('Unknown bridge op');
  },

  status: function () { var s = status_(); return { status: { online: s.online, message: s.message } }; },   // no names/phones before login

  // in-app support form: works logged out too. The support address stays on the server.
  support: function (r) {
    need_(r, ['name', 'contact', 'message']);
    var contact = clean_(r.contact, 100), c = cache_(), k = 'support:' + contact.toLowerCase(), n = +(c.get(k) || 0), all = +(c.get('support:all') || 0);
    if (n >= 3 || all >= 30) throw new Error('Too many messages. Try again in an hour.');
    c.put(k, String(n + 1), 3600); c.put('support:all', String(all + 1), 3600);
    var to = normEmail_(setting_('support_email')) || normEmail_(prop_('OWNER_EMAIL'));
    if (!to) throw new Error('Support is not set up yet');
    var replyTo = normEmail_(contact);
    mail_(to, 'EyeLink GSH support: ' + clean_(r.name, 80), 'From: ' + clean_(r.name, 80) + '\nContact: ' + contact + '\nSigned in as: ' + clean_(r.who, 120) +
      '\n\n' + clean_(r.message, 3000), replyTo ? { replyTo: replyTo } : {});
    log_('support request', null, contact, '');
    return { ok: true };
  },

  // step 1 of sign-up: email a 6-digit code to prove the address works
  signupCode: function (r) {
    var email = normEmail_(r.email), c = cache_(), k = 'sotpsent:' + email, n = +(c.get(k) || 0);
    if (!email) throw new Error('Enter a valid email address');
    // owner's choice (2026-12-03): say so plainly, even though it reveals that the email has an account
    if (find_('Users', 'email', email)) throw new Error('Can\'t send a code: this email is already registered. Please use "Forgot password?" to get into your account.');
    if (n >= 3) throw new Error('Too many codes sent. Wait 15 minutes.');
    c.put(k, String(n + 1), 900);
    var code = String(parseInt(Utilities.getUuid().replace(/-/g, '').slice(0, 12), 16) % 1000000).padStart(6, '0');
    c.put('sotp:' + email, sha_(code), 1800);
    c.remove('sotptry:' + email);
    mail_(email, code + ' is your EyeLink GSH sign-up code', 'Your EyeLink GSH sign-up code is ' + code + '\n\nIt expires in 30 minutes. If you did not ask for this, ignore this email.');
    return { ok: true };
  },

  signup: function (r) {
    var email = normEmail_(r.email), phone = normPhone(r.phone), staff = !!r.staffRole;
    var owner = !!email && email === normEmail_(prop_('OWNER_EMAIL'));
    var inv = owner || !phone ? null : findInvite_(phone, r.surname);
    need_(r, ['name', 'surname', 'password'].concat(staff || owner || inv ? [] : ['institution', 'profession']));
    if (!email) throw new Error('Enter a valid email address');
    if (!phone) throw new Error('Enter a valid cell number');
    if (String(r.password).length < 8) throw new Error('Password must be at least 8 characters');
    if (staff && !ROLES[r.staffRole]) throw new Error('Pick your role');
    var c = cache_(), want = c.get('sotp:' + email), tk = 'sotptry:' + email, tries = +(c.get(tk) || 0);
    if (!want || tries >= 5) throw new Error('Email code expired. Ask for a new one.');
    if (sha_(String(r.code || '').trim()) !== want) { c.put(tk, String(tries + 1), 1800); throw new Error('Wrong email code'); }
    var salt = Utilities.getUuid();
    var u = {
      id: 'U' + Utilities.getUuid().slice(0, 8), created: new Date(), email: email, salt: salt, hash: pwHash_(r.password, salt),
      name: clean_(r.name), surname: clean_(r.surname),
      role: owner ? 'consultant' : inv ? (ROLES[inv.role] ? inv.role : 'registrar') : staff ? r.staffRole : 'referrer',
      status: owner || inv || !staff ? 'active' : 'pending',
      phone: phone,
      institution: owner || staff || inv ? 'GSH Ophthalmology' : clean_(r.institution),
      profession: owner || staff || inv ? '' : clean_(r.profession),
      approvedBy: inv ? 'Pre-approved list' : '',
      hpcsa: clean_(r.hpcsa), degree: clean_(r.degree), pushTokens: '[]', callMe: clean_(r.callMe, 40)
    };
    return locked_(function () {
      if (find_('Users', 'email', email)) throw new Error('An account with this email already exists. Log in or reset your password.');
      append_('Users', u);
      cache_().remove('sotp:' + email);
      if (inv) {
        set_('Invites', inv._row, { usedBy: u.id });
        log_('auto-approved', u, null, 'Pre-approved list (' + inv.surname + ')');
        push_(consultants_(), 'New staff account', displayName(u) + ' joined from the pre-approved list. Remove access if this is not them.', '');
        bump_();
      }
      if (u.status === 'pending') {
        log_('signup', u, null, ROLES[u.role]);
        push_(consultants_(), 'Account approval needed', displayName(u) + ' asked for a staff account', '');
        bump_();
        return { pending: true };
      }
      return session_(u);
    });
  },

  login: function (r) {
    var email = loginEmail_(r.email), c = cache_(), k = 'fail:' + email, fails = +(c.get(k) || 0);
    if (fails >= 10) throw new Error('Too many attempts. Wait 15 minutes or reset your password.');
    var u = email && find_('Users', 'email', email);
    if (!u || pwHash_(String(r.password || ''), u.salt) !== u.hash) {
      c.put(k, String(fails + 1), 900);
      throw new Error('Wrong email/cell number or password');
    }
    if (u.status === 'pending') return { pending: true };
    if (u.status !== 'active') throw new Error('This account is not active. Contact GSH Ophthalmology.');
    return session_(u);
  },

  requestReset: function (r) {
    var email = loginEmail_(r.email), c = cache_(), k = 'otpsent:' + email, n = +(c.get(k) || 0);
    if (!email || n >= 3) return { ok: true };            // same answer either way: don't reveal who has accounts
    c.put(k, String(n + 1), 900);
    if (!find_('Users', 'email', email)) return { ok: true };
    var code = resetCode_(email, 900);
    mail_(email, code + ' is your EyeLink GSH password reset code', 'Your EyeLink GSH reset code is ' + code + '\n\nIt expires in 15 minutes. If you did not ask for this, ignore this email.');
    return { ok: true };
  },

  resetPassword: function (r) {
    var email = loginEmail_(r.email), c = cache_(), tk = 'otptry:' + email, tries = +(c.get(tk) || 0);
    var want = c.get('otp:' + email);
    if (!want || tries >= 5) throw new Error('Code expired. Request a new one.');
    if (sha_(String(r.code || '').trim()) !== want) { c.put(tk, String(tries + 1), 900); throw new Error('Wrong code'); }
    if (String(r.password || '').length < 8) throw new Error('Password must be at least 8 characters');
    var u = find_('Users', 'email', email);
    var salt = Utilities.getUuid();
    set_('Users', u._row, { salt: salt, hash: pwHash_(r.password, salt) });
    c.remove('otp:' + email); c.remove('fail:' + email);
    if (u.status === 'pending') return { pending: true };
    return session_(u);
  }
};

var AUTHED = {
  sync: function (r, u) {
    var c = cache_(), v = c.get('v');
    if (!v) { v = String(Date.now()); c.put('v', v, 21600); }
    var st = status_();
    if (r.v === v) {   // nothing new, but an open chat still gets fresh ticks (the other side may have read it)
      var same = { same: true, v: v, status: st }, oref = r.openId && find_('Referrals', 'id', r.openId);
      if (oref && canView_(u, oref)) { var tk = ticks_(oref, u, access_(oref, u)); same.ticks = { id: oref.id, lastRead: tk.lastRead, lastSeen: tk.lastSeen }; }
      return same;
    }
    var refs = read_('Referrals', DATA_COLS), reads = myReads_(u.id), cutoff = Date.now() - 60 * 864e5;
    // ponytail: staff list = open + last 60 days, older via search(); move to per-year sheets if this gets slow
    var mine = refs.filter(function (x) {
      return u.role === 'referrer' ? x.referrerId === u.id : x.status === 'sent' || x.created > cutoff || mine_(x, u.id);
    });
    var out = { v: v, status: st, me: pub_(u), refs: mine.map(function (x) { return summary_(x, reads[x.id], u.id); }) };
    if (u.role === 'consultant') out.pending = read_('Users').filter(function (x) { return x.status === 'pending'; }).length;
    if (r.openId) out.thread = thread_(r.openId, u, false);
    return out;
  },

  open: function (r, u) { return thread_(r.id, u, true); },
  peek: function (r, u) { return thread_(r.id, u, false, true); },   // background preload: not marked read, no "viewed" note

  search: function (r, u) {
    var q = String(r.q || '').toLowerCase().trim();
    if (q.length < 2) return { refs: [] };
    var reads = myReads_(u.id);
    var hits = read_('Referrals', DATA_COLS).filter(function (x) {
      if (!canView_(u, x)) return false;
      return [x.id, x.patientName + ' ' + x.patientSurname, x.idNumber, x.folderNumber, x.docNumber, x.referrer, x.referrerInstitution, x.reason]
        .join(' ').toLowerCase().indexOf(q) >= 0;
    }).slice(-50);
    return { refs: hits.map(function (x) { return summary_(x, reads[x.id], u.id); }) };
  },

  // per-user archive: hides the referral from "Active" until there's a new message
  archive: function (r, u) {
    var ref = find_('Referrals', 'id', r.id);
    if (!ref || !canView_(u, ref)) throw new Error('Referral not found');
    locked_(function () {
      var row = myRead_(r.id, u.id), at = r.on ? new Date() : '';
      if (row) set_('Reads', row._row, { archivedAt: at });
      else append_('Reads', { referralId: r.id, userId: u.id, readAt: new Date(), archivedAt: at });
      readsChanged_(u.id, r.id, row ? { archivedAt: at } : { readAt: new Date(), archivedAt: at });
    });
    bump_();
    return { ok: true };
  },

  // admin dashboard data: no patient identifiers
  stats: function (r, u) {
    consultantOnly_(u);
    var users = read_('Users'), byId = {};
    users.forEach(function (x) { byId[x.id] = x; });
    return {
      refs: read_('Referrals', DATA_COLS).map(function (x) {
        return {
          created: x.created, triage: x.triage, status: x.status, sex: x.sex, dob: x.dob, institution: x.referrerInstitution, profession: (byId[x.referrerId] || {}).profession || '',
          facility: x.facility, suburb: x.suburb, reason: x.reason, oncall: x.oncall, assignee: x.assignee, firstResponseAt: x.firstResponseAt,
          acceptedAt: x.acceptedAt, clinic: x.clinic, firstResponder: x.firstResponder, escalatedAt: x.escalatedAt, vaTest: /EyeLink/.test(x.vaRightNote + ' ' + x.vaLeftNote)
        };
      }),
      log: read_('Log').filter(function (l) { return l.action !== 'viewed referral'; })
        .map(function (l) { return { ts: l.ts, action: l.action, by: l.by, target: l.target, reason: l.reason }; }),
      users: users.filter(function (x) { return x.status === 'active'; }).map(function (x) { return { role: x.role, profession: x.profession, created: x.created }; })
    };
  },

  logout: function (r) {
    var th = sha_(r.token), s = find_('Sessions', 'tokenHash', th);
    cache_().remove('s:' + th);
    if (s) locked_(function () { sh_('Sessions').deleteRow(s._row); });
    return { ok: true };
  },

  updateProfile: function (r, u) {
    var phone = normPhone(r.phone), staff = u.role !== 'referrer';
    need_(r, ['name', 'surname'].concat(staff ? [] : ['institution', 'profession']));
    if (!phone) throw new Error('Enter a valid cell number');
    var patch = { name: clean_(r.name), surname: clean_(r.surname), phone: phone, hpcsa: clean_(r.hpcsa), degree: clean_(r.degree), about: clean_(r.about, 1000), callMe: clean_(r.callMe, 40) };
    if (!staff) { patch.institution = clean_(r.institution); patch.profession = clean_(r.profession); }   // staff institution/role are set by approval
    set_('Users', u._row, patch);
    cache_().remove('u:' + u.id);
    statusChanged_();   // on-call name/phone may have changed
    return { me: pub_(user_(u.id)) };
  },

  // profile photo: an image this user uploaded (uploadFile), or '' to remove it
  setPhoto: function (r, u) {
    var id = String(r.id || '');
    if (id) {
      var f = DriveApp.getFileById(id), meta = JSON.parse(f.getDescription() || '{}');
      if (meta.by !== u.id || !/^image\//.test(f.getMimeType())) throw new Error('Choose a photo');
      meta.profile = true;   // any logged-in user may view profile photos
      f.setDescription(JSON.stringify(meta));
    }
    set_('Users', u._row, { photo: id });
    cache_().remove('u:' + u.id);
    return { me: pub_(user_(u.id)) };
  },

  // called on every app start: a no-op when this device is already known; a new device is noted in the Log
  registerPush: function (r, u) {
    var t = String(r.pushToken || ''), tokens = JSON.parse(u.pushTokens || '[]');
    if (!t || tokens.indexOf(t) >= 0) return { ok: true };
    tokens.push(t);
    set_('Users', u._row, { pushTokens: JSON.stringify(tokens.slice(-5)) });
    cache_().remove('u:' + u.id);
    log_('push device added', u, null, clean_(r.device, 60));
    return { ok: true };
  },
  pushError: function (r, u) { noteOnce_('push setup failed', displayName(u) + ' · ' + clean_(r.device, 60) + ': ' + clean_(r.error, 250)); return { ok: true }; },

  // ----- files -----
  uploadFile: function (r, u) {
    var mime = String(r.mime || '');
    if (!/^(image\/|video\/|application\/pdf$)/.test(mime)) throw new Error('Only photos, videos and PDFs can be attached');
    var bytes = Utilities.base64Decode(r.data);
    if (bytes.length > 25 * 1024 * 1024) throw new Error('File too large (max 25 MB)');
    var f = folder_().createFile(Utilities.newBlob(bytes, mime, clean_(r.name) || 'file'));
    f.setDescription(JSON.stringify({ by: u.id, refs: [] }));
    return { file: { id: f.getId(), name: f.getName(), mime: mime } };
  },

  getFile: function (r, u) {
    var f = DriveApp.getFileById(r.id), meta = JSON.parse(f.getDescription() || '{}');
    var ok = meta.by === u.id || meta.profile || u.role !== 'referrer' || (meta.refs || []).some(function (id) {
      var ref = find_('Referrals', 'id', id); return ref && canView_(u, ref);
    });
    if (!ok) throw new Error('Not allowed');
    var b = f.getBlob();
    return { mime: b.getContentType(), name: f.getName(), data: Utilities.base64Encode(b.getBytes()) };
  },

  // ----- drafts (a started referral may be finished within 24 h even if the service goes offline) -----
  getDraft: function (r, u) {
    var d = find_('Drafts', 'userId', u.id);
    return d ? { data: JSON.parse(d.json), startedAt: d.startedAt } : {};
  },

  saveDraft: function (r, u) {
    var json = JSON.stringify(r.data || {});
    if (json.length > 45000) throw new Error('Draft too large');
    return locked_(function () {
      var d = find_('Drafts', 'userId', u.id);
      if (d) { set_('Drafts', d._row, { json: json, updated: new Date() }); return { startedAt: d.startedAt }; }
      if (!status_().online) throw new Error(status_().message);
      append_('Drafts', { userId: u.id, startedAt: new Date(), updated: new Date(), json: json });
      return { startedAt: Date.now() };
    });
  },

  discardDraft: function (r, u) { deleteDraft_(u.id); return { ok: true }; },

  // ----- referrals -----
  submitReferral: function (r, u) {
    var st = status_();
    if (u.role !== 'referrer') throw new Error('GSH Ophthalmology staff cannot send referrals in EyeLink');
    var d = r.data || {};
    if (!d.referrerConfirmed) bad_('Confirm that your details are correct', 'referrerConfirmed');
    need_(d, ['triage', 'patientName', 'patientSurname', 'folderNumber', 'patientPhone', 'address', 'suburb', 'occupation', 'reason', 'clinicalSummary', 'questions']);
    if (TRIAGE.indexOf(d.triage) < 0) bad_('Choose a triage colour', 'triage');
    if (!normPhone(d.patientPhone)) bad_('Enter a valid patient cell number', 'patientPhone');
    // the ID number must be internally valid AND agree with the sex chosen; without an ID, date of birth is required
    var pid = d.idNumber ? parseSAID(d.idNumber) : null;
    if (pid && pid.error) bad_('SA ID number: ' + pid.error, 'idNumber');
    if (['Male', 'Female'].indexOf(d.sex) < 0) bad_("Choose the patient's sex", 'sex');
    if (pid && pid.sex !== d.sex) bad_('The ID number belongs to a ' + pid.sex.toLowerCase() + ' but ' + d.sex.toLowerCase() + ' was chosen. Check the ID number or the sex.', 'sex');
    var dob = new Date((pid ? pid.dob : String(d.dob || '')) + 'T00:00:00');
    if (isNaN(dob) || dob > new Date() || ageOn(dob, new Date()).years > 120) bad_('Enter a valid date of birth', pid ? 'idNumber' : 'dob');
    if (!pid) {
      if (!d.noIdReason) bad_('No ID number: give the reason', 'noIdReason');
      if (['Yes', 'No'].indexOf(d.foreigner) < 0) bad_('Say whether the patient is a foreign national', 'foreigner');
      if (d.foreigner === 'Yes' && !String(d.docNumber || '').trim()) bad_('Enter the passport / permit / asylum document number', 'docNumber');
    }
    [['vaRight', 'right'], ['vaLeft', 'left']].forEach(function (e) {
      if (VA_OPTIONS.indexOf(d[e[0]]) < 0) bad_('Choose the visual acuity for the ' + e[1] + ' eye', e[0]);
      if (d[e[0]] === 'Cannot assess' && !String(d[e[0] + 'Note'] || '').trim()) bad_('Say why the ' + e[1] + ' eye VA cannot be assessed', e[0] + 'Note');
    });
    var isImg = function (f) { return /^image\//.test(f.mime); };
    if (!(d.eyeR || []).some(isImg)) bad_('Add a close-up photo of the right eye', 'eyeR');
    if (!(d.eyeL || []).some(isImg)) bad_('Add a close-up photo of the left eye', 'eyeL');
    if (!st.online) {
      var dr = find_('Drafts', 'userId', u.id);
      if (!dr || Date.now() - dr.startedAt > 864e5) throw new Error(st.message);
    }
    var now = new Date();
    var id = 'R' + Utilities.formatDate(now, 'Africa/Johannesburg', 'yyMMdd') + '-' + Utilities.getUuid().slice(0, 4).toUpperCase();
    var tag = function (list, eye) { return attach_((list || []).map(function (f) { return f.id; }), id, u).map(function (f) { if (eye) f.eye = eye; return f; }); };
    var files = tag(d.eyeR, 'R').concat(tag(d.eyeL, 'L'), tag(d.files));   // eye photos first, so they become the in-cell thumbnails
    var row = {
      id: id, created: now, updated: now, triage: d.triage, status: 'sent',
      referrerId: u.id, referrer: displayName(u), referrerInstitution: u.institution, referrerPhone: u.phone,
      oncall: st.oncall ? st.oncall.name : 'Nobody (offline)', participants: u.id + (st.oncall ? ',' + st.oncall.id : ''),   // the on-call doctor is in it from the start: My patients + notifications
      patientName: clean_(d.patientName), patientSurname: clean_(d.patientSurname), idNumber: String(d.idNumber || '').replace(/\s/g, ''),
      dob: dob, sex: d.sex, age: ageOn(dob, now).text,
      noIdReason: clean_(d.idNumber ? '' : d.noIdReason), foreigner: d.idNumber ? '' : d.foreigner, docNumber: clean_(d.docNumber),
      folderNumber: clean_(d.folderNumber), address: clean_(d.address), suburb: clean_(d.suburb), facility: clean_(d.facility),   // referral path from CapeRefer, worked out in the form
      occupation: clean_(d.occupation), patientPhone: normPhone(d.patientPhone),
      reason: clean_(d.reason), vaRight: d.vaRight, vaRightNote: clean_(d.vaRightNote), vaLeft: d.vaLeft, vaLeftNote: clean_(d.vaLeftNote),
      clinicalSummary: clean_(d.clinicalSummary, 5000), questions: clean_(d.questions, 3000),
      files: JSON.stringify(files)
    };
    row._row = append_('Referrals', row);
    locked_(function () {   // the next tick() puts the photos into the Sheet, so Send doesn't wait for it
      var p = PropertiesService.getScriptProperties(), q = p.getProperty('thumbQueue');
      p.setProperty('thumbQueue', (q ? q + ',' : '') + id);
    });
    deleteDraft_(u.id);
    var auto = setting_('auto_reply');
    if (auto) addMsg_(row, null, 'system', auto);
    var seen = history_(row);
    if (seen.length) addMsg_(row, null, 'staff', 'Same patient as ' + seen.length + ' earlier referral' + (seen.length > 1 ? 's' : '') + ': ' +
      seen.map(function (h) { return h.id + ' (' + Utilities.formatDate(new Date(h.created), 'Africa/Johannesburg', 'd MMM yyyy') + ')'; }).join(', ') + '. See Patient history in the details.');
    markRead_(id, u.id);
    var to = st.oncall ? [st.oncall.id] : [];
    push_(to.filter(function (x) { return x !== u.id; }), TRIAGE_INFO[d.triage].label + ' referral', row.reason, id, d.triage === 'red');
    bump_();
    return { id: id };
  },

  sendMessage: function (r, u) {
    var ref = find_('Referrals', 'id', r.id);
    if (!ref || !canView_(u, ref)) throw new Error('Referral not found');
    var a = access_(ref, u);
    if (!a.message) throw new Error('You can only message on referrals you are involved in');
    var text = clean_(r.text, 5000), files = attach_(r.fileIds || [], r.id, u);
    if (KIT[r.kit] && u.role !== 'referrer') files.push({ kit: r.kit, name: KIT[r.kit].name, mime: 'image/jpeg' });   // toolkit picture
    if (!text && !files.length) throw new Error('Empty message');
    var ps = a.parts;
    var replyTo = /^M[0-9a-f]{8}$/.test(r.replyTo || '') ? r.replyTo : '';
    // @mentions: referrers can mention people in the chat; staff can mention any GSH staff member, who is then added to the chat
    var ment = (r.mentions || []).slice(0, 10).map(user_).filter(function (x, i, a) {
      return x && x.id !== u.id && x.status === 'active' && a.indexOf(x) === i && (ps.indexOf(x.id) >= 0 || (u.role !== 'referrer' && x.role !== 'referrer'));
    });
    var added = ment.filter(function (x) { return ps.indexOf(x.id) < 0; });
    if (added.length) setMembers_(ref, u, ps.concat(u.id, added.map(function (x) { return x.id; })), {}, displayName(u) + ' added ' + added.map(displayName).join(', ') + ' to the chat.');
    addMsg_(ref, u, a.intervene ? 'intervention' : 'msg', text, files, replyTo, ment.map(function (x) { return x.id; }));
    bump_();
    return thread_(r.id, u, false, false, true);   // marks it read; lite: the app keeps the patient history it already has
  },

  accept: function (r, u) {
    var t = thread_(r.id, u, false);
    if (!t.can.outcome) throw new Error('Not allowed');
    need_(r, ['apptDate', 'clinic']);
    var ref = find_('Referrals', 'id', r.id), when = new Date(r.apptDate + 'T00:00:00');
    if (isNaN(when)) bad_('Pick an appointment date', 'apptDate');
    if (when < new Date(Utilities.formatDate(new Date(), 'Africa/Johannesburg', 'yyyy-MM-dd') + 'T00:00:00')) bad_('The appointment date is in the past', 'apptDate');
    outcome_(ref, u, { status: 'accepted', acceptedAt: new Date(), apptDate: when, clinic: clean_(r.clinic) },
      'ACCEPTED by ' + displayName(u) + '. Appointment: ' + Utilities.formatDate(when, 'Africa/Johannesburg', 'EEE d MMM yyyy') + ', ' + clean_(r.clinic) + '.');
    return thread_(r.id, u, false);
  },

  advise: function (r, u) {
    var t = thread_(r.id, u, false);
    if (!t.can.outcome) throw new Error('Not allowed');
    need_(r, ['advice']);
    var ref = find_('Referrals', 'id', r.id);
    outcome_(ref, u, { status: 'advised', advice: clean_(r.advice, 5000) }, 'MANAGEMENT ADVISED by ' + displayName(u) + ':\n' + clean_(r.advice, 5000));
    return thread_(r.id, u, false);
  },

  // ----- who is in a referral's chat -----
  // hand over: the new GSH doctor takes the referral and you leave the chat (use Add people to stay in it)
  handOver: function (r, u) {
    var t = thread_(r.id, u, false), ref = find_('Referrals', 'id', r.id), to = user_(r.toId);
    if (!t.can.outcome) throw new Error('Only the GSH doctor on this referral, the on-call doctor or a consultant can hand it over');
    if (!to || to.status !== 'active' || RECEIVERS.indexOf(to.role) < 0) bad_('Pick an MO, registrar or consultant', 'toId');
    if (to.id === ref.assigneeId) bad_(displayName(to) + ' already has this referral', 'toId');
    var ps = ids_(t).filter(function (x) { return x !== u.id || x === ref.referrerId; }).concat(to.id);
    return members_(ref, u, ps, { assigneeId: to.id, assignee: displayName(to) },
      displayName(u) + ' handed this referral over to ' + displayName(to) + '.', [to.id], 'Referral handed over to you');
  },

  addPeople: function (r, u) {
    var t = thread_(r.id, u, false), ref = find_('Referrals', 'id', r.id), to = user_(r.toId), ps = ids_(t);
    if (u.role === 'referrer' || !t.can.message) throw new Error('Only GSH staff who can message on this referral can add people');
    if (!to || to.status !== 'active' || to.role === 'referrer') bad_('Pick a GSH staff member', 'toId');
    if (ps.indexOf(to.id) >= 0) bad_(displayName(to) + ' is already in this chat', 'toId');
    return members_(ref, u, ps.concat(u.id, to.id), {}, displayName(u) + ' added ' + displayName(to) + ' to the chat.', [to.id], 'You were added to a referral');
  },

  leave: function (r, u) {
    var t = thread_(r.id, u, false), ref = find_('Referrals', 'id', r.id), ps = ids_(t);
    if (ps.indexOf(u.id) < 0) throw new Error('You are not in this chat');
    if (u.id === ref.referrerId) throw new Error('You referred this patient, so you stay in the chat');
    if (u.id === ref.assigneeId) throw new Error('You are the GSH doctor on this referral. Hand it over to someone first.');
    return members_(ref, u, ps.filter(function (x) { return x !== u.id; }), {}, displayName(u) + ' left the chat.', [], '');
  },

  // ----- on call -----
  listStaff: function (r, u) {
    staffOnly_(u);
    return {
      staff: read_('Users').filter(function (x) { return x.status === 'active' && x.role !== 'referrer'; })
        .map(function (x) { return { id: x.id, name: displayName(x), role: x.role, phone: x.phone }; })
    };
  },

  // profile page check: is push set up on the server, and does it reach this person's phones?
  testPush: function (r, u) {
    var res = push_([u.id], 'EyeLink test', 'Notifications work on this device.', '');
    return { configured: !!prop_('FCM_SERVICE_ACCOUNT'), devices: JSON.parse(u.pushTokens || '[]').length, ok: res.filter(function (x) { return x === 200; }).length, results: res };
  },

  goOnCall: function (r, u) {
    if (RECEIVERS.indexOf(u.role) < 0) throw new Error('Your role cannot go on call');
    var st = status_();
    if (st.oncall && st.oncall.id !== u.id) throw new Error(st.oncall.name + ' is on call. They need to hand over to you.');
    setOncall_(u, u, 'on call');
    return { status: status_() };
  },

  // on call lasts until this: no clock turns it off. Nobody on call = referrals blocked.
  goOffCall: function (r, u) {
    onCallOrConsultant_(u);
    var st = status_();
    if (!st.oncall) return { status: st };
    var p = PropertiesService.getScriptProperties();
    p.deleteProperty('oncallId'); clearForced_();
    log_('off call', u, st.oncall.name, '');
    statusChanged_();
    return { status: status_() };
  },

  handover: function (r, u) {
    var st = status_();
    if (!(st.oncall && st.oncall.id === u.id) && u.role !== 'consultant') throw new Error('Only the person on call (or a consultant) can hand over');
    var to = user_(r.toId);
    if (!to || to.status !== 'active' || RECEIVERS.indexOf(to.role) < 0) throw new Error('Pick an MO, registrar or consultant');
    setOncall_(to, u, 'handover');
    push_([to.id], 'You are now on call', displayName(u) + ' handed GSH Ophthalmology referrals over to you', '');
    return { status: status_() };
  },

  forceOffline: function (r, u) {
    onCallOrConsultant_(u);
    need_(r, ['reason']);
    PropertiesService.getScriptProperties().setProperties({ forcedReason: clean_(r.reason, 300), forcedBy: displayName(u), forcedAt: String(Date.now()) });
    log_('force offline', u, null, clean_(r.reason, 300));
    statusChanged_();
    return { status: status_() };
  },

  resumeOnline: function (r, u) {
    onCallOrConsultant_(u);
    clearForced_();
    log_('back online', u, null, '');
    statusChanged_();
    return { status: status_() };
  },

  // ----- account approval (consultants) -----
  pendingUsers: function (r, u) {
    consultantOnly_(u);
    var users = read_('Users');
    return {
      users: users.filter(function (x) { return x.status === 'pending'; }).map(pub_),
      waiting: read_('Invites').filter(function (x) { return !x.usedBy; }).map(function (x) { return { surname: String(x.surname), role: x.role, phone: invitePhone_(x.phone) }; }),
      staff: users.filter(function (x) { return x.status === 'active' && x.role !== 'referrer'; })
        .map(function (x) { var p = pub_(x); p.approvedBy = x.approvedBy; return p; })
    };
  },

  // the consultant phones the person on their listed cell and reads them this code (no SMS needed)
  recoveryCode: function (r, u) {
    consultantOnly_(u);
    var t = find_('Users', 'id', r.id);
    if (!t || t.status !== 'active') throw new Error('Account not found');
    log_('recovery code', u, t, 'Given by phone');
    return { code: resetCode_(t.email, 1800), phone: t.phone, name: displayName(t) };
  },

  revoke: function (r, u) {
    consultantOnly_(u);
    var t = find_('Users', 'id', r.id);
    if (!t || t.status !== 'active') throw new Error('Account not found');
    if (t.id === u.id) throw new Error("You can't remove your own access");
    set_('Users', t._row, { status: 'revoked' });
    cache_().remove('u:' + t.id);
    if (prop_('oncallId') === t.id) { PropertiesService.getScriptProperties().deleteProperty('oncallId'); statusChanged_(); }
    log_('remove access', u, t, '');
    bump_();
    return { ok: true };
  },

  approve: function (r, u) {
    consultantOnly_(u);
    if (!ROLES[r.role]) throw new Error('Pick a role');
    var t = find_('Users', 'id', r.id);
    if (!t || t.status !== 'pending') throw new Error('Account not found');
    set_('Users', t._row, { status: 'active', role: r.role, approvedBy: displayName(u) });
    cache_().remove('u:' + t.id);
    t.role = r.role;
    log_('approve', u, t, ROLES[r.role]);
    mail_(t.email, 'EyeLink GSH account approved', 'Hi ' + t.name + ',\n\nYour EyeLink GSH account (' + ROLES[r.role] + ') has been approved. You can now log in.');
    bump_();
    return { ok: true };
  },

  reject: function (r, u) {
    consultantOnly_(u);
    var t = find_('Users', 'id', r.id);
    if (!t || t.status !== 'pending') throw new Error('Account not found');
    set_('Users', t._row, { status: 'rejected', approvedBy: displayName(u) });
    log_('reject', u, t, '');
    bump_();
    return { ok: true };
  }
};

// ---------- referral helpers ----------

// who may do what on a referral (cheap: no chat or read-receipt reads unless the row predates the participants column)
function access_(ref, u, msgs) {
  var st = status_(), parts = participants_(ref, msgs || (ref.participants ? [] : msgs_(ref.id)));
  var isPart = parts.indexOf(u.id) >= 0, isOncall = !!(st.oncall && st.oncall.id === u.id);
  return {
    st: st, parts: parts, isPart: isPart, isOncall: isOncall,
    message: u.role === 'referrer' ? ref.referrerId === u.id   // staff added to the chat (techs and clerks too) can message
      : u.role === 'consultant' || isPart || (RECEIVERS.indexOf(u.role) >= 0 && isOncall && ref.status === 'sent'),
    intervene: u.role === 'consultant' && !isPart,
    outcome: RECEIVERS.indexOf(u.role) >= 0 && (isPart || isOncall || u.role === 'consultant')
  };
}

// ticks on my messages: read = a participant (or the on-call doctor) opened the chat after it; delivered = their app was open after it
function ticks_(ref, u, a) {
  var others = a.parts.concat(ref.status === 'sent' && a.st.oncall ? [a.st.oncall.id] : []).filter(function (x) { return x !== u.id; });
  var lastRead = 0, mine = null;
  where_('Reads', 'referralId', ref.id).forEach(function (x) { if (others.indexOf(x.userId) >= 0) lastRead = Math.max(lastRead, x.readAt); if (x.userId === u.id) mine = x; });
  var seen = cache_().getAll(others.map(function (o) { return 'seen:' + o; }));
  var lastSeen = Math.max.apply(null, [lastRead].concat(Object.keys(seen).map(function (k) { return +seen[k]; })));
  return { lastRead: lastRead, lastSeen: lastSeen, mine: mine };
}
function tickOf_(ts, tk) { return ts <= tk.lastRead ? 'read' : ts <= tk.lastSeen ? 'delivered' : 'sent'; }

function thread_(id, u, opening, peek, lite) {
  var ref = find_('Referrals', 'id', id);
  if (!ref || !canView_(u, ref)) throw new Error('Referral not found');
  var msgs = msgs_(id), acc = access_(ref, u, msgs), parts = acc.parts, isPart = acc.isPart, isOncall = acc.isOncall;
  if (opening && !isPart && !(isOncall && ref.status === 'sent')) viewed_(u, ref);
  if (u.role === 'referrer') msgs = msgs.filter(function (m) { return m.kind !== 'staff'; });
  var tk = ticks_(ref, u, acc), mine = tk.mine;
  msgs.forEach(function (m) { if (m.senderId === u.id) m.tick = tickOf_(m.ts, tk); });

  // ticks only count reads by participants/on-call, so non-participant (anonymous) reads are recorded harmlessly
  if (!peek) markRead_(id, u.id, ref.lastMsgAt || ref.created, mine);

  var detail = strip_(ref);
  detail.files = JSON.parse(ref.files || '[]');
  if (ref.assigneeId) { var a = user_(ref.assigneeId); detail.assigneePhone = a && a.phone; }
  return {
    ref: detail, msgs: msgs, myReadAt: mine ? +mine.readAt || 0 : 0,   // for the "New messages" line
    members: parts.map(function (id) {
      var x = user_(id), m = x ? null : msgs.filter(function (m) { return m.senderId === id; })[0];   // fallback for a deleted account
      return { id: id, name: x ? displayName(x) : id === ref.referrerId ? ref.referrer : m ? m.sender : 'Unknown', role: x ? x.role : '' };
    }),
    history: u.role === 'referrer' ? [] : lite ? undefined : history_(ref),   // the same patient's other referrals: GSH staff only
    can: { message: acc.message, intervene: acc.intervene, outcome: acc.outcome }
  };
}

// the chat's members: referrer, GSH doctor, and the participants column (everyone who messaged or was added, minus who left)
function participants_(ref, msgs) {
  var p = [ref.referrerId, ref.assigneeId].concat(String(ref.participants || '').split(','));
  if (!ref.participants) msgs.forEach(function (m) { if (m.kind === 'msg' || m.kind === 'intervention') p.push(m.senderId); });   // rows from before that column
  return p.filter(function (x, i) { return x && p.indexOf(x) === i; });
}
// the same patient = same SA ID, passport/permit number or GSH folder number
function history_(ref) {
  var s = sh_('Referrals'), lr = s.getLastRow(), rows = [];
  if (lr < 2) return [];
  ['idNumber', 'docNumber', 'folderNumber'].forEach(function (k) {
    var v = String(ref[k] || '').trim();
    if (v.length < 4) return;
    s.getRange(2, TABS.Referrals.indexOf(k) + 1, lr - 1, 1).createTextFinder(v).matchEntireCell(true).findAll()
      .forEach(function (c) { if (c.getRow() !== ref._row && rows.indexOf(c.getRow()) < 0) rows.push(c.getRow()); });
  });
  return rows.slice(0, 20).map(function (r) {
    var v = s.getRange(r, 1, 1, DATA_COLS).getValues()[0], x = {};
    TABS.Referrals.slice(0, DATA_COLS).forEach(function (k, j) { x[k] = v[j] instanceof Date ? v[j].getTime() : v[j]; });
    return { id: x.id, created: x.created, triage: x.triage, status: x.status, reason: x.reason, referrer: x.referrer, assignee: x.assignee };
  }).sort(function (a, b) { return b.created - a.created; });
}
function ids_(t) { return t.members.map(function (m) { return m.id; }); }

// joined / left / handed over: save the new member list, say so in the chat, tell only the person it concerns
function setMembers_(ref, u, ps, patch, text) {
  patch.participants = ps.filter(function (x, i) { return x && ps.indexOf(x) === i; }).join(',');
  set_('Referrals', ref._row, patch);
  for (var k in patch) ref[k] = patch[k];
  addMsg_(ref, u, 'member', text);
}
function members_(ref, u, ps, patch, text, notify, title) {
  setMembers_(ref, u, ps, patch, text);
  push_(notify, title, displayName(u) + ': ' + (ref.reason || ''), ref.id, false);
  bump_();
  return thread_(ref.id, u, false);
}

function viewed_(u, ref) {
  var k = 'view:' + u.id + ':' + ref.id, c = cache_();
  if (c.get(k)) return;
  c.put(k, '1', 21600);
  log_('viewed referral', u, ref.id, '');                       // audit trail for every non-participant view
  if (u.role === 'mo' || u.role === 'registrar') {               // consultants/techs/clerks view silently
    addMsg_(ref, u, 'staff', displayName(u) + ' viewed this referral');
    bump_();
  }
}

function addMsg_(ref, u, kind, text, files, replyTo, mentions) {
  mentions = mentions || [];
  var now = new Date();
  append_('Messages', {
    id: 'M' + Utilities.getUuid().slice(0, 8), referralId: ref.id, ts: now, senderId: u ? u.id : '',
    sender: u ? displayName(u) : 'GSH Ophthalmology', kind: kind, text: text || '', files: JSON.stringify(files || []), replyTo: replyTo || '', mentions: mentions.join(',')
  });
  if (kind === 'staff') return;
  var patch = { updated: now, lastMsgAt: now, lastMsg: (text || 'Attachment').slice(0, 80), lastFromId: u ? u.id : '' };
  if (kind === 'member') { set_('Referrals', ref._row, patch); return; }   // members_ already saved the list and sends its own notice
  if (u && u.role !== 'referrer' && !ref.firstResponseAt) { patch.firstResponseAt = now; patch.firstResponder = displayName(u); }
  var ps = String(ref.participants || '').split(',').filter(String);
  if (u && ps.indexOf(u.id) < 0) { ps.push(u.id); patch.participants = ps.join(','); ref.participants = patch.participants; }
  set_('Referrals', ref._row, patch);
  if (!u) return;
  // participants are kept on the referral row, so no second read of Messages
  var st = status_(), to = ps.concat(ref.referrerId, ref.assigneeId || [], ref.status === 'sent' && st.oncall ? [st.oncall.id] : [])
    .filter(function (x, i, a) { return x && x !== u.id && a.indexOf(x) === i && mentions.indexOf(x) < 0; });
  push_(mentions, displayName(u) + ' mentioned you', text.slice(0, 120), ref.id, false);
  push_(to, 'New message: ' + TRIAGE_INFO[ref.triage].label + ' referral', (kind === 'intervention' ? 'Consultant: ' : '') + (ref.reason || ''), ref.id, false);
}

function outcome_(ref, u, patch, text) {
  patch.updated = new Date();
  patch.assigneeId = u.id;
  patch.assignee = displayName(u);
  set_('Referrals', ref._row, patch);
  ref.assigneeId = u.id;
  addMsg_(ref, u, 'system', text);
  bump_();
}

// rows of a tab whose column `col` equals val: TextFinder, then one read of the block between the first and last hit
function where_(tab, col, val) {
  var s = sh_(tab), lr = s.getLastRow(), h = TABS[tab], c = h.indexOf(col);
  if (lr < 2 || !val) return [];
  var rows = s.getRange(2, c + 1, lr - 1, 1).createTextFinder(String(val)).matchEntireCell(true).findAll().map(function (x) { return x.getRow(); });
  if (!rows.length) return [];
  var a = Math.min.apply(null, rows), b = Math.max.apply(null, rows);
  return s.getRange(a, 1, b - a + 1, h.length).getValues().map(function (r, i) {
    var o = { _row: a + i };
    h.forEach(function (k, j) { o[k] = r[j] instanceof Date ? r[j].getTime() : r[j]; });
    return o;
  }).filter(function (o) { return o[col] === val; });
}

function msgs_(id) {
  return where_('Messages', 'referralId', id).map(function (m) { delete m._row; m.files = JSON.parse(m.files || '[]'); return m; });
}

function summary_(x, rd, uid) {
  rd = rd || {};
  return {
    id: x.id, created: x.created, triage: x.triage, status: x.status, patient: x.patientName + ' ' + x.patientSurname,
    idNumber: String(x.idNumber), folderNumber: String(x.folderNumber), reason: x.reason, referrer: x.referrer, referrerInstitution: x.referrerInstitution,
    assignee: x.assignee, assigneeId: x.assigneeId, oncall: x.oncall, firstResponseAt: x.firstResponseAt, lastMsgAt: x.lastMsgAt, lastMsg: x.lastMsg,
    lastFrom: !x.lastFromId ? '' : x.lastFromId === uid ? 'me' : 'them',   // '' = auto-reply or older rows
    sex: x.sex, age: x.age, mine: mine_(x, uid), unread: !!x.lastMsgAt && x.lastMsgAt > (rd.readAt || 0) && x.lastFromId !== uid,   // my own message is never 'new' to me
    archived: !!rd.archivedAt && rd.archivedAt >= (x.lastMsgAt || x.created)
  };
}

function mine_(x, uid) {   // involved: referrer, assignee, or has messaged / given an outcome
  return x.referrerId === uid || x.assigneeId === uid || String(x.participants || '').split(',').indexOf(uid) >= 0;
}

function myReads_(uid) {
  var c = cache_(), j = c.get('reads:' + uid);
  if (j) return JSON.parse(j);
  var out = {};
  read_('Reads').forEach(function (x) { if (x.userId === uid) out[x.referralId] = { readAt: x.readAt, archivedAt: x.archivedAt }; });
  j = JSON.stringify(out);
  if (j.length < 90000) c.put('reads:' + uid, j, 21600);   // ponytail: cache limit is 100 KB (~2000 referrals per person); beyond that it reads the tab each sync
  return out;
}
function readsChanged_(uid, refId, patch) {   // keep the cached copy in step with every Reads write
  var c = cache_(), j = c.get('reads:' + uid);
  if (!j) return;
  var all = JSON.parse(j), x = all[refId] || {};
  for (var k in patch) x[k] = patch[k] instanceof Date ? patch[k].getTime() : patch[k];
  all[refId] = x;
  c.put('reads:' + uid, JSON.stringify(all), 21600);
}

function myRead_(refId, uid) { return where_('Reads', 'referralId', refId).filter(function (x) { return x.userId === uid; })[0] || null; }

// upTo given: skip the write if already read past it. row: my Reads row if the caller already looked it up (null = none)
function markRead_(refId, uid, upTo, row) {
  if (row === undefined) row = myRead_(refId, uid);
  if (upTo && row && row.readAt >= upTo) return;
  var now = new Date();
  readsChanged_(uid, refId, { readAt: now });
  if (row) return set_('Reads', row._row, { readAt: now });
  locked_(function () {
    var r = myRead_(refId, uid);   // checked again inside the lock so two taps don't add two rows
    if (r) set_('Reads', r._row, { readAt: now });
    else append_('Reads', { referralId: refId, userId: uid, readAt: now });
  });
}

function attach_(ids, refId, u) {
  return ids.map(function (fid) {
    var f = DriveApp.getFileById(fid), meta = JSON.parse(f.getDescription() || '{}');
    if (meta.by !== u.id) throw new Error('Attachment not found');
    meta.refs = (meta.refs || []).concat([refId]);
    f.setDescription(JSON.stringify(meta));
    return { id: fid, name: f.getName(), mime: f.getMimeType() };
  });
}

function canView_(u, ref) { return u.role !== 'referrer' || ref.referrerId === u.id; }

function deleteDraft_(uid) {
  locked_(function () { var d = find_('Drafts', 'userId', uid); if (d) sh_('Drafts').deleteRow(d._row); });
}

// ---------- on call ----------

function status_() {
  var c = cache_(), j = c.get('status');
  if (j) return JSON.parse(j);
  var p = PropertiesService.getScriptProperties().getProperties();
  var oc = p.oncallId ? user_(p.oncallId) : null;
  var forced = p.forcedReason ? { reason: p.forcedReason, by: p.forcedBy, at: +p.forcedAt } : null;
  var online = !!(oc && !forced);
  var s = {
    online: online, forced: forced,
    oncall: oc ? { id: oc.id, name: displayName(oc), phone: oc.phone } : null,
    message: online ? '' : (forced ? 'Referrals are paused: ' + forced.reason + '. ' : '') + setting_('offline_message')
  };
  c.put('status', JSON.stringify(s), 60);
  return s;
}

function setOncall_(target, by, action) {
  PropertiesService.getScriptProperties().setProperty('oncallId', target.id);
  log_(action, by, target, '');
  statusChanged_();
}

function clearForced_() {
  var p = PropertiesService.getScriptProperties();
  ['forcedReason', 'forcedBy', 'forcedAt'].forEach(function (k) { p.deleteProperty(k); });
}

function statusChanged_() { cache_().remove('status'); bump_(); }

function onCallOrConsultant_(u) {
  var st = status_();
  if (u.role !== 'consultant' && !(st.oncall && st.oncall.id === u.id)) throw new Error('Only the person on call or a consultant can do this');
}

// Time trigger (every 5 min): roster, red escalation. (No auto off: on call lasts until someone goes off call.)
// first 4 photos of new referrals go into their Sheet row as in-cell thumbnails (Drive's own thumbnail; originals stay in the private Drive folder)
function thumbs_() {
  var p = PropertiesService.getScriptProperties();
  var ids = locked_(function () { var q = p.getProperty('thumbQueue'); p.deleteProperty('thumbQueue'); return q ? q.split(',') : []; });
  ids.forEach(function (id) {
    var ref = find_('Referrals', 'id', id);
    if (!ref) return;
    JSON.parse(ref.files || '[]').filter(function (f) { return f.id && /^image\//.test(f.mime); }).slice(0, 4).forEach(function (f, i) {
      try {
        var t = DriveApp.getFileById(f.id).getThumbnail();
        if (!t) return;
        var url = 'data:' + t.getContentType() + ';base64,' + Utilities.base64Encode(t.getBytes());
        sh_('Referrals').getRange(ref._row, DATA_COLS + 1 + i)
          .setValue(SpreadsheetApp.newCellImage().setSourceUrl(url).setAltTextTitle(id + ' image ' + (i + 1)).build());
      } catch (e) { console.warn('cell image failed', e); }
    });
  });
}

function tick() {
  if (!prop_('LEGACY_API')) return;   // retired: Firebase's own tick does on call / RED escalation now (no double notifications)
  thumbs_();
  var p = PropertiesService.getScriptProperties(), now = new Date(), hours = inHours(now, setting_('extra_holidays')), today = ymd(now);
  if (hours && p.getProperty('rosterDay') !== today) {
    p.setProperty('rosterDay', today);
    var r = read_('Roster').filter(function (x) { return (typeof x.date === 'number' ? ymd(new Date(x.date)) : String(x.date).slice(0, 10)) === today; })[0];
    var u = r && find_('Users', 'email', normEmail_(r.email));
    if (u && u.status === 'active' && RECEIVERS.indexOf(u.role) >= 0 && !p.getProperty('oncallId')) {
      setOncall_(u, null, 'roster');
      push_([u.id], 'You are on call', 'You are rostered on call for GSH Ophthalmology today', '');
    }
  }
  var st = status_();
  if (!st.oncall) return;
  read_('Referrals', DATA_COLS).forEach(function (x) {
    if (x.triage === 'red' && x.status === 'sent' && !x.firstResponseAt && now - (x.escalatedAt || x.created) >= RED_MS) {
      set_('Referrals', x._row, { escalatedAt: now, updated: now });
      push_([st.oncall.id], 'RED referral unanswered', x.reason + ' - waiting ' + Math.round((now - x.created) / 60000) + ' min', x.id, true);
      bump_();
    }
  });
}

function ymd(d) { return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }

function easter(y) {   // anonymous Gregorian algorithm
  var a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25),
    g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
    l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451), n = h + l - 7 * m + 114;
  return new Date(y, Math.floor(n / 31) - 1, (n % 31) + 1);
}

function saHolidays(y) {   // SA public holidays; a Sunday holiday moves to Monday
  var s = {};
  ['01-01', '03-21', '04-27', '05-01', '06-16', '08-09', '09-24', '12-16', '12-25', '12-26'].forEach(function (md) {
    var d = new Date(y, +md.slice(0, 2) - 1, +md.slice(3));
    s[ymd(d)] = 1;
    if (d.getDay() === 0) s[ymd(new Date(y, d.getMonth(), d.getDate() + 1))] = 1;
  });
  var e = easter(y);
  s[ymd(new Date(y, e.getMonth(), e.getDate() - 2))] = 1;   // Good Friday
  s[ymd(new Date(y, e.getMonth(), e.getDate() + 1))] = 1;   // Family Day
  return s;
}

function inHours(d, extraHolidays) {
  var dow = d.getDay(), key = ymd(d), mins = d.getHours() * 60 + d.getMinutes();
  if (dow === 0 || dow === 6 || saHolidays(d.getFullYear())[key] || String(extraHolidays || '').indexOf(key) >= 0) return false;
  return mins >= 8 * 60 && mins < 16 * 60;
}

// ---------- push (Firebase Cloud Messaging) ----------
// Script property FCM_SERVICE_ACCOUNT = the service-account JSON from Firebase. Without it, push is skipped and the app relies on polling.

function push_(userIds, title, body, refId, urgent) {
  var sa = prop_('FCM_SERVICE_ACCOUNT');
  if (!sa) { noteOnce_('push skipped', 'Script property FCM_SERVICE_ACCOUNT is not set'); return []; }
  if (!userIds.length) return [];
  try {
    sa = JSON.parse(sa);
    var tokens = [], owner = {};
    userIds.forEach(function (id) { var u = user_(id); if (u) JSON.parse(u.pushTokens || '[]').forEach(function (t) { tokens.push(t); owner[t] = u; }); });
    if (!tokens.length) return [];
    var base = setting_('app_url') || '', access = fcmAccess_(sa), link = base + (refId ? '#/r/' + refId : '');
    return UrlFetchApp.fetchAll(tokens.map(function (t) {
      return {
        url: 'https://fcm.googleapis.com/v1/projects/' + sa.project_id + '/messages:send', method: 'post', contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + access }, muteHttpExceptions: true,
        payload: JSON.stringify({ message: { token: t, data: { refId: refId || '', urgent: urgent ? '1' : '', title: String(title), body: String(body || '').slice(0, 300), link: link }, webpush: {
          headers: { Urgency: 'high' },
          notification: { title: title, body: body || '', tag: refId || 'eyelink', renotify: true, requireInteraction: !!urgent, vibrate: urgent ? [600, 200, 600, 200, 600] : [300, 100, 300], icon: base + 'icon-192.png' },
          fcm_options: link ? { link: link } : undefined
        } } })
      };
    })).map(function (x, i) {   // HTTP status per device; failures go to the Log tab (once per 10 min) so they can be diagnosed
      var code = x.getResponseCode ? x.getResponseCode() : 200;
      if (code === 404) dropToken_(owner[tokens[i]], tokens[i]);   // that browser/phone is no longer registered: forget it
      else if (code !== 200) noteOnce_('push failed', code + ' ' + String(x.getContentText ? x.getContentText() : '').slice(0, 250));
      return code;
    });
  } catch (e) { noteOnce_('push failed', String(e.message || e).slice(0, 250)); return [String(e.message || e)]; }
}

function dropToken_(u, t) {
  locked_(function () {
    var fresh = find_('Users', 'id', u.id);
    if (!fresh) return;
    set_('Users', fresh._row, { pushTokens: JSON.stringify(JSON.parse(fresh.pushTokens || '[]').filter(function (x) { return x !== t; })) });
    cache_().remove('u:' + u.id);
  });
}

function noteOnce_(action, reason) {   // a Log row at most every 10 min per action
  var c = cache_();
  if (c.get('note:' + action)) return;
  c.put('note:' + action, '1', 600);
  log_(action, null, null, reason);
}

function fcmAccess_(sa) {
  var c = cache_(), t = c.get('fcm');
  if (t) return t;
  var now = Math.floor(Date.now() / 1000);
  var b64 = function (o) { return Utilities.base64EncodeWebSafe(JSON.stringify(o)).replace(/=+$/, ''); };
  var unsigned = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  var sig = Utilities.base64EncodeWebSafe(Utilities.computeRsaSha256Signature(unsigned, sa.private_key)).replace(/=+$/, '');
  var res = JSON.parse(UrlFetchApp.fetch('https://oauth2.googleapis.com/token', { method: 'post', payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + sig } }).getContentText());
  if (!res.access_token) throw new Error('Firebase login failed: ' + (res.error_description || res.error || 'no token'));   // never cache a failure
  c.put('fcm', res.access_token, 3000);
  return res.access_token;
}

// ---------- auth / users ----------

function auth_(token) {
  if (!token) throw new Error('AUTH');
  var th = sha_(token), c = cache_(), uid = c.get('s:' + th);
  if (!uid) {
    var s = find_('Sessions', 'tokenHash', th);
    if (!s || s.expires < Date.now()) throw new Error('AUTH');
    if (s.expires - Date.now() < (SESSION_DAYS - 1) * 864e5) set_('Sessions', s._row, { expires: new Date(Date.now() + SESSION_DAYS * 864e5) });   // stays logged in while used
    uid = s.userId;
    c.put('s:' + th, uid, 21600);
  }
  var u = user_(uid);
  if (!u || u.status !== 'active') throw new Error('AUTH');
  c.put('seen:' + u.id, String(Date.now()), 21600);
  return u;
}

// login / reset by email or by the account's cell number
function loginEmail_(v) {
  var e = normEmail_(v);
  if (e) return e;
  var p = normPhone(v);
  if (!p) return '';
  // a cell number can sit on more than one account (e.g. an unapproved look-alike sign-up): the active one wins
  var us = read_('Users').filter(function (x) { return x.phone === p; }).sort(function (a, b) { return (b.status === 'active') - (a.status === 'active'); });
  return us.length ? us[0].email : '';
}

function resetCode_(email, ttl) {
  var code = String(parseInt(Utilities.getUuid().replace(/-/g, '').slice(0, 12), 16) % 1000000).padStart(6, '0');
  cache_().put('otp:' + email, sha_(code), ttl);
  cache_().remove('otptry:' + email);
  return code;
}

// Invites sheet: phones may have been typed (0712..., 712... after Sheets drops the 0, +27...)
function invitePhone_(v) { var s = String(v == null ? '' : v).replace(/[\s()-]/g, ''); return normPhone(/^\d{9}$/.test(s) ? '0' + s : s); }

function findInvite_(phone, surname) {
  var key = function (x) { return String(x || '').toLowerCase().replace(/[^a-z]/g, ''); }, sn = key(surname);
  return read_('Invites').filter(function (x) { return !x.usedBy && invitePhone_(x.phone) === phone && key(x.surname) === sn; })[0] || null;
}

var SESSION_DAYS = 25;   // logged out after 25 days without opening the app; each use restarts the 25 days (or Log out / Remove access)
function session_(u) {
  var t = Utilities.getUuid() + Utilities.getUuid();
  append_('Sessions', { tokenHash: sha_(t), userId: u.id, expires: new Date(Date.now() + SESSION_DAYS * 864e5) });
  return { token: t };
}

function user_(id) {
  var c = cache_(), k = 'u:' + id, j = c.get(k);
  if (j) return JSON.parse(j);
  var u = find_('Users', 'id', id);
  if (!u) return null;
  delete u.salt; delete u.hash;
  c.put(k, JSON.stringify(u), 300);
  return u;
}

function pub_(u) {
  return { id: u.id, name: displayName(u), first: u.name, surname: u.surname, role: u.role, email: u.email, phone: u.phone, institution: u.institution, profession: u.profession, hpcsa: u.hpcsa, degree: u.degree, about: u.about, photo: u.photo, callMe: u.callMe };
}

function consultants_() {
  return read_('Users').filter(function (x) { return x.role === 'consultant' && x.status === 'active'; }).map(function (x) { return x.id; });
}

function staffOnly_(u) { if (u.role === 'referrer') throw new Error('Not allowed'); }
function consultantOnly_(u) { if (u.role !== 'consultant') throw new Error('Consultants only'); }

function sha_(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
}

// ponytail: iterated salted SHA-256 (Apps Script has no bcrypt/PBKDF2); raise rounds if login stays fast
function pwHash_(pw, salt) { var h = salt + pw; for (var i = 0; i < 300; i++) h = sha_(h + salt); return h; }

// ---------- sheet plumbing ----------

function cache_() { return CacheService.getScriptCache(); }
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function sh_(n) { return SpreadsheetApp.getActive().getSheetByName(n); }
function bump_() { cache_().put('v', String(Date.now()), 21600); }

function locked_(fn) {
  var l = LockService.getScriptLock();
  if (l.hasLock()) return fn();
  l.waitLock(20000);
  try { return fn(); } finally { l.releaseLock(); }
}

function read_(n, width) {
  var s = sh_(n), h = TABS[n], w = width || h.length, lr = s.getLastRow();
  if (lr < 2) return [];
  return s.getRange(2, 1, lr - 1, w).getValues().map(function (r, i) {
    var o = { _row: i + 2 };
    for (var j = 0; j < w; j++) o[h[j]] = r[j] instanceof Date ? r[j].getTime() : r[j];
    return o;
  });
}

function find_(n, col, val) {
  var s = sh_(n), c = TABS[n].indexOf(col) + 1, lr = s.getLastRow();
  if (lr < 2 || val === '' || val == null) return null;
  var cell = s.getRange(2, c, lr - 1, 1).createTextFinder(String(val)).matchEntireCell(true).findNext();
  if (!cell) return null;
  var w = n === 'Referrals' ? DATA_COLS : TABS[n].length, vals = s.getRange(cell.getRow(), 1, 1, w).getValues()[0], o = { _row: cell.getRow() };
  for (var j = 0; j < w; j++) o[TABS[n][j]] = vals[j] instanceof Date ? vals[j].getTime() : vals[j];
  return o;
}

// User text is prefixed with ' so Sheets stores it as text: no formula injection, no lost leading zeros on ID/phone numbers.
function safe_(v) { return typeof v === 'string' && /^[=+\-@0-9']/.test(v) ? "'" + v : v; }

function append_(n, o) {
  return locked_(function () {
    sh_(n).appendRow(TABS[n].map(function (k) { return o[k] == null ? '' : safe_(o[k]); }));
    return sh_(n).getLastRow();
  });
}

function set_(n, row, o) {
  var s = sh_(n);
  Object.keys(o).forEach(function (k) {
    var c = TABS[n].indexOf(k);
    if (c < 0) throw new Error('Unknown column ' + k);
    s.getRange(row, c + 1).setValue(o[k] == null ? '' : safe_(o[k]));
  });
}

function strip_(o) { var c = {}; Object.keys(o).forEach(function (k) { if (k !== '_row') c[k] = o[k]; }); return c; }

function log_(action, by, target, reason) {
  append_('Log', {
    ts: new Date(), action: action, byId: by ? by.id : '', by: by ? displayName(by) : 'system',
    target: target ? (target.id ? displayName(target) : String(target)) : '', reason: reason || ''
  });
}

function setting_(k) {
  var c = cache_(), j = c.get('settings'), s;
  if (j) s = JSON.parse(j);
  else {
    s = {};
    read_('Settings').forEach(function (x) { s[x.key] = String(x.value); });
    c.put('settings', JSON.stringify(s), 300);
  }
  return s[k] != null && s[k] !== '' ? s[k] : DEFAULT_SETTINGS[k];
}

function folder_() {
  var id = prop_('FOLDER_ID');
  if (id) return DriveApp.getFolderById(id);
  var f = DriveApp.createFolder('EyeLink GSH Files (private)');
  PropertiesService.getScriptProperties().setProperty('FOLDER_ID', f.getId());
  return f;
}

function need_(o, keys) {
  keys.forEach(function (k) { if (!String(o[k] == null ? '' : o[k]).trim()) bad_('Missing: ' + k.replace(/([A-Z])/g, ' $1').toLowerCase(), k); });
}
function bad_(msg, field) { var e = new Error(msg); e.field = field; throw e; }

// Actions that save something: the app retries them with the same request id after a dropped connection,
// so a retry returns the first result instead of saving twice.
var ONCE = { submitReferral: 1, sendMessage: 1, accept: 1, advise: 1, handOver: 1, addPeople: 1, leave: 1 };
function once_(r, u) {
  var c = cache_(), k = 'rid:' + u.id + ':' + String(r.rid).slice(0, 40);
  var prev = locked_(function () { var p = c.get(k); if (!p) c.put(k, 'busy', 120); return p; });
  for (var i = 0; i < 40 && prev === 'busy'; i++) { Utilities.sleep(500); prev = c.get(k); }   // first copy still running
  if (prev === 'busy') throw new Error('Still saving your last request. Wait a minute and check before trying again.');
  if (prev) return r.action === 'submitReferral' ? JSON.parse(prev) : thread_(r.id, u, false);
  try { var out = AUTHED[r.action](r, u); } catch (e) { c.remove(k); throw e; }
  c.put(k, r.action === 'submitReferral' ? JSON.stringify(out) : '1', 21600);
  return out;
}
function mail_(to, subject, body, opts) {   // every app email shows as from "EyeLink GSH"
  var o = { name: 'EyeLink GSH' }; for (var x in opts || {}) o[x] = opts[x];
  MailApp.sendEmail(to, subject, body, o);
}
function clean_(s, max) { return String(s == null ? '' : s).trim().slice(0, max || 300); }
function normEmail_(e) { e = String(e || '').trim().toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : ''; }

// ---------- schema: keep header rows in step with TABS ----------

function schema_() {
  var c = cache_(), k = 'hdr:' + Object.keys(TABS).map(function (n) { return TABS[n].length; }).join('.');
  if (c.get(k)) return;
  ensureHeaders_();
  c.put(k, '1', 21600);
}

// Rewrites a header row only when that's safe: the tab has no data yet, or the new columns were added at the end.
function ensureHeaders_() {
  var ss = SpreadsheetApp.getActive();
  Object.keys(TABS).forEach(function (n) {
    var s = ss.getSheetByName(n), want = TABS[n];
    if (!s) { s = ss.insertSheet(n); s.appendRow(want); s.setFrozenRows(1); s.getRange(1, 1, 1, want.length).setFontWeight('bold'); return; }
    if (s.getLastRow() === 0) return;
    var have = s.getRange(1, 1, 1, Math.max(s.getLastColumn(), 1)).getValues()[0].filter(String);
    if (have.slice(0, want.length).join() === want.join()) return;
    if (s.getLastRow() <= 1 || want.slice(0, have.length).join() === have.join()) s.getRange(1, 1, 1, want.length).setValues([want]).setFontWeight('bold');
    else console.error('Header mismatch on ' + n + ': its data was written with old columns; fix by hand');
  });
}

// ---------- one-time setup: run from the Apps Script editor ----------

function setup() {
  if (!prop_('OWNER_EMAIL')) throw new Error('First add Script Property OWNER_EMAIL (Project Settings > Script Properties)');
  var ss = SpreadsheetApp.getActive();
  Object.keys(TABS).forEach(function (n) {
    var s = ss.getSheetByName(n) || ss.insertSheet(n);
    if (s.getLastRow() === 0) {
      s.appendRow(TABS[n]);
      s.setFrozenRows(1);
      s.getRange(1, 1, 1, TABS[n].length).setFontWeight('bold');
    }
  });
  var st = ss.getSheetByName('Settings');
  if (st.getLastRow() < 2) Object.keys(DEFAULT_SETTINGS).forEach(function (k) { st.appendRow([k, DEFAULT_SETTINGS[k]]); });
  ensureHeaders_();
  ss.getSheetByName('Referrals').setColumnWidths(DATA_COLS + 1, 4, 120);
  ss.getSheetByName('Sessions').hideSheet();
  var s1 = ss.getSheetByName('Sheet1');
  if (s1) ss.deleteSheet(s1);
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(5).create();
  folder_();
}
