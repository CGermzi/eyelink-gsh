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

// SA ID: YYMMDD SSSS C A Z — valid date, citizenship digit 0-2, Luhn check digit.
function validSAID(id) {
  id = String(id || '').replace(/\s/g, '');
  if (!/^\d{13}$/.test(id) || +id[10] > 2) return false;
  var yy = +id.slice(0, 2), mm = +id.slice(2, 4), dd = +id.slice(4, 6);
  var okDate = [1900, 2000].some(function (c) {
    var d = new Date(c + yy, mm - 1, dd);
    return d.getMonth() === mm - 1 && d.getDate() === dd;
  });
  if (!okDate) return false;
  var sum = 0;
  for (var i = 0; i < 13; i++) {
    var n = +id[12 - i];
    if (i % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

// Normalise SA cell numbers to +27XXXXXXXXX; returns '' if invalid.
function normPhone(p) {
  p = String(p || '').replace(/[\s()-]/g, '');
  if (/^0\d{9}$/.test(p)) p = '+27' + p.slice(1);
  if (/^27\d{9}$/.test(p)) p = '+' + p;
  return /^\+\d{10,14}$/.test(p) ? p : '';
}

function displayName(u) {
  return u.name + ' ' + u.surname + ' (' + (ROLES[u.role] || u.profession || 'Referrer') + ')';
}
