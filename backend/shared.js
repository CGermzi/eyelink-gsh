// Shared by the web app (loaded as a script), Apps Script (paste as a file named "shared") and the tests.
// Plain globals on purpose: Apps Script has no modules.

var TRIAGE = ['red', 'orange', 'yellow', 'green'];
var TRIAGE_INFO = {
  red: { label: 'RED', target: 'Immediate (within 15 min)', note: 'Please call if no response within 15 minutes.',
    common: 'Orbital compartment syndrome, open globe, chemical injury',
    examples: ['Orbital compartment syndrome', 'Suspected open globe injury', 'Chemical eye injury within the last 6 hours',
      'Retrobulbar haemorrhage with optic nerve compromise', 'Suspected intraocular foreign body'] },
  orange: { label: 'ORANGE', target: '1-3 hours', note: 'Urgent sight-threatening pathology',
    common: 'Acute angle closure, corneal ulcer, endophthalmitis, retinal detachment',
    examples: ['Acute angle closure / severely elevated IOP', 'Suspected endophthalmitis', 'Microbial keratitis / corneal ulcer',
      'Orbital cellulitis', 'Retinal detachment of less than 1 week\'s duration', 'Blunt ocular trauma'] },
  yellow: { label: 'YELLOW', target: '3-6 hours', note: 'Urgent but clinically stable presentations',
    common: 'Raised IOP, red painful eye, corneal foreign body / abrasion, uveitis',
    examples: ['Red painful eye', 'Sudden painless visual loss', 'Superficial corneal foreign body', 'Corneal abrasion', 'Corneal rust ring',
      'Uncomplicated anterior uveitis', 'Herpetic epithelial keratitis', 'Moderately elevated IOP without acute compromise', 'Vitreous haemorrhage',
      'Preseptal cellulitis', 'Acute dacryocystitis', 'Isolated diplopia without neurological red flags', 'Herpes zoster ophthalmicus'] },
  green: { label: 'GREEN', target: '6+ hours / Routine', note: 'Non-urgent pathology and elective referrals',
    common: 'Cataract, pterygium, dry eye, blepharitis',
    examples: ['Dry eye disease', 'Blepharitis', 'Uncomplicated conjunctivitis', 'Allergic eye disease', 'Keratoconus', 'Posterior capsular opacification',
      'Entropion / ectropion', 'Chronic epiphora', 'Cataracts', 'Elective procedures and surgical bookings'] }
};

var ROLES = { consultant: 'Consultant', registrar: 'Registrar', mo: 'Medical Officer', tech: 'Ophthalmic Technician', clerk: 'Clerk' };
var RECEIVERS = ['consultant', 'registrar', 'mo'];   // can be on call
// Toolkit pictures GSH staff can send in a chat (images in kit/ on the web app)
var KIT = {
  photo: { name: 'Example eye photo', caption: 'This is the kind of eye photo we need: close up and sharp, the eye filling the picture, lids open, lit from the side with no glare over the pupil. One photo per eye.' },
  speculum: { name: 'Paper-clip speculum', caption: 'To hold the lids open for a photo or exam: bend two paper clips into these shapes, hook one under the upper lid and one under the lower lid, and hold them against the brow and cheek. Never press on the eye, and do NOT use them if an open globe is possible.' },
  shield: { name: 'Eye shield for open globe', caption: 'Suspected open globe: cover the eye with a rigid shield that rests on the bony rim around the eye (a cut-down paper cup works). Do NOT use a pressure patch or press on the eye. No eye drops or ointment. Keep the patient nil by mouth and send them to GSH Eye Casualty urgently.' }
};

var PROFESSIONS = ['Ophthalmologist', 'Optometrist', 'Ophthalmology Registrar', 'Medical Officer', 'General Practitioner', 'Nurse', 'Other'];

// Visual acuity, always out of 6. "Cannot assess" needs a reason.
var SNELLEN = [60, 36, 24, 18, 12, 9, 7.5, 6, 5];   // denominators, largest letter first
var VA_OPTIONS = SNELLEN.slice().reverse().map(function (d) { return '6/' + d; })
  .concat(['CF 6m', 'CF 3m', 'CF 1m', 'HM', 'LP', 'NLP', 'Cannot assess']);

// Tumbling-E height for Snellen 6/denom at a test distance: the whole letter subtends 5 arc minutes at 6/6.
function eHeightMm(denom, distMm) { return distMm * Math.tan((5 / 60) * (denom / 6) * Math.PI / 180); }

// One answer in the screen VA test (examiner taps Yes = patient got it right, No = wrong).
// Yes: go one size smaller. First No at a size: show one size LARGER, and after a Yes there, this size again
// (on the largest line: another letter the same size). Second No at a size: VA = the size above it, which was just confirmed.
// state: { line, miss: {line: count}, target, best, done }; best = smallest Snellen denominator read (null = below 6/60)
var VA_START = { line: 0, miss: {}, target: null, best: null, done: false };
function vaStep(s, yes) {
  var n = { line: s.line, miss: Object.assign({}, s.miss), target: s.target, best: s.best, done: false }, k = n.line;
  if (yes) {
    if (n.target != null && k < n.target) { n.line = n.target; n.target = null; return n; }   // larger one confirmed: retry the smaller size
    n.best = SNELLEN[k];
    if (k === SNELLEN.length - 1) n.done = true; else n.line = k + 1;
    return n;
  }
  n.miss[k] = (n.miss[k] || 0) + 1;
  if (n.miss[k] >= 2) { n.done = true; n.best = k ? SNELLEN[k - 1] : null; return n; }
  if (k > 0) { n.target = k; n.line = k - 1; }
  return n;
}

// SA ID: YYMMDD SSSS C A Z. Returns { error } or what the number says about the person:
// date of birth (century = the most recent one that isn't in the future), sex (SSSS 0000-4999 female, 5000-9999 male),
// citizenship (C: 0 citizen, 1 permanent resident, 2 refugee), exact age today, after the Luhn check digit passes.
var MONTHS3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function parseSAID(id, now) {
  id = String(id || '').replace(/\s/g, '');
  now = now || new Date();
  if (!/^\d+$/.test(id)) return { error: 'Use digits only' };
  if (id.length !== 13) return { error: 'An SA ID number has 13 digits (this has ' + id.length + ')' };
  var yy = +id.slice(0, 2), mm = +id.slice(2, 4), dd = +id.slice(4, 6), year = 2000 + yy;
  var dob = new Date(year, mm - 1, dd);
  if (dob > now) { year -= 100; dob = new Date(year, mm - 1, dd); }
  if (mm < 1 || mm > 12 || dob.getMonth() !== mm - 1 || dob.getDate() !== dd) return { error: 'The first 6 digits are not a real date of birth (YYMMDD)' };
  if (+id[10] > 2) return { error: 'Digit 11 must be 0 (SA citizen), 1 (permanent resident) or 2 (refugee)' };
  var sum = 0;
  for (var i = 0; i < 13; i++) { var n = +id[12 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; }
  if (sum % 10) return { error: 'The check digit is wrong: a digit has probably been mistyped' };
  var a = ageOn(dob, now);
  if (a.years > 120) return { error: 'That would make the patient ' + a.years + ' years old' };
  return {
    dob: year + '-' + ('0' + mm).slice(-2) + '-' + ('0' + dd).slice(-2), dobText: dd + ' ' + MONTHS3[mm - 1] + ' ' + year,
    sex: +id.slice(6, 10) >= 5000 ? 'Male' : 'Female', citizenship: ['SA citizen', 'Permanent resident', 'Refugee'][+id[10]],
    years: a.years, ageText: a.text
  };
}

// Exact age: "41 years, 2 months"; babies in months / days.
function ageOn(dob, now) {
  var months = (now.getFullYear() - dob.getFullYear()) * 12 + now.getMonth() - dob.getMonth() - (now.getDate() < dob.getDate() ? 1 : 0);
  var y = Math.floor(months / 12), m = months % 12, days = Math.floor((now - dob) / 864e5);
  var text = months < 1 ? days + ' day' + (days === 1 ? '' : 's') : y < 2 ? months + ' months'
    : y + ' years' + (m ? ', ' + m + ' month' + (m === 1 ? '' : 's') : '');
  return { years: y, text: text };
}

function validSAID(id) { return !parseSAID(id).error; }

// Normalise SA cell numbers to +27XXXXXXXXX; returns '' if invalid.
function normPhone(p) {
  p = String(p || '').replace(/[\s()-]/g, '');
  if (/^0\d{9}$/.test(p)) p = '+27' + p.slice(1);
  if (/^27\d{9}$/.test(p)) p = '+' + p;
  return /^\+\d{10,14}$/.test(p) ? p : '';
}

// "Dr" for anyone with an HPCSA medical practitioner (MP) number; the name they asked to be called, else their first name
function displayName(u) {
  var dr = /^\s*MP/i.test(u.hpcsa || '') ? 'Dr ' : '';
  return dr + (u.callMe || u.name) + ' ' + u.surname + ' (' + (ROLES[u.role] || u.profession || 'Referrer') + ')';
}
