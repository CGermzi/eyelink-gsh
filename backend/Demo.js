// Two worked example referrals with their chats, for showing people how EyeLink works.
// A consultant presses "Reset demo examples" on the On call page (demo mode on): old DEMO referrals are deleted and these are made fresh.
// Every person, patient, ID number and phone number here is made up. Photos are in kit/ on the web app.

var DEMO_VERSION = '5';   // bump when the examples change: the server swaps them in once by itself

var DEMO_PEOPLE = {
  nurse: { id: 'UDEMO01', name: 'Thandi', surname: 'Nkosi', profession: 'Nurse', institution: 'Hanover Park CHC', phone: '0210000101' },
  gp: { id: 'UDEMO02', name: 'Ayesha', surname: 'Davids', profession: 'Medical Officer', institution: 'Michael Mapongwana CHC', phone: '0210000102' },
  reg: { id: 'UDEMO03', name: 'Lindiwe', surname: 'Dlamini', role: 'registrar' },
  optom: { id: 'UDEMO07', name: 'Pieter', surname: 'Botha', profession: 'Optometrist', institution: 'Mitchells Plain Eye Care', phone: '0210000107' },
  gp2: { id: 'UDEMO08', name: 'Naledi', surname: 'Mokoena', profession: 'General Practitioner', institution: 'Wynberg family practice', phone: '0210000108' },
  stand: { id: 'UDEMO06', name: 'Peter', surname: 'van Wyk', role: 'consultant' }   // only if the owner has no account yet
};

function demoCases_() {
  var P = DEMO_PEOPLE, now = Date.now(), today = new Date(Utilities.formatDate(new Date(), 'Africa/Johannesburg', 'yyyy-MM-dd') + 'T00:00:00');
  var auto = setting_('auto_reply');
  // the referrals come to the owner (consultant) themself, so their own messages show as "You"
  var me = find_('Users', 'email', normEmail_(prop_('OWNER_EMAIL'))) || P.stand, my = displayName(me);
  var day = function (n) { var d = new Date(today.getTime() + n * 864e5); while (d.getDay() % 6 === 0) d = new Date(d.getTime() + 864e5); return d; };   // n days on, skipping weekends
  var when = function (d) { return Utilities.formatDate(d, 'Africa/Johannesburg', 'EEE d MMM yyyy'); };
  var eyes = [{ kit: 'demo-r', eye: 'R', name: 'Right eye.jpg', mime: 'image/jpeg' }, { kit: 'photo', eye: 'L', name: 'Left eye.jpg', mime: 'image/jpeg' }];
  var tomorrow = day(1), cataract = day(35);
  return [{
    created: now - 3 * 3600e3, by: P.nurse,
    ref: {
      id: 'RDEMO1', triage: 'red', status: 'accepted', patientName: 'Johanna', patientSurname: 'Petersen', idNumber: '5804120123088', dob: new Date('1958-04-12T00:00:00'), sex: 'Female',
      folderNumber: 'GSH 4471023', address: '12 Vygie Street', suburb: 'Hanover Park', facility: 'Hanover Park CHC', occupation: 'Retired domestic worker', patientPhone: '0710000101',
      reason: 'Sudden painless loss of vision, right eye, 5 hours', vaRight: 'HM', vaLeft: '6/9',
      clinicalSummary: 'Woke at 06:00 unable to see out of the right eye. No pain, redness or trauma. No headache, jaw pain on chewing or scalp tenderness.\n' +
        'Background: hypertension (amlodipine, HCTZ), type 2 diabetes (metformin), smoker.\nExam: BP 178/96, pulse 84 irregular, HGT 9.1. Right eye white and quiet, right pupil sluggish. Left eye normal.',
      questions: 'Possible central retinal artery occlusion. Does she need to come in now?',
      assigneeId: me.id, assignee: my, acceptedAt: new Date(now - 3 * 3600e3 + 17 * 60e3), apptDate: today, clinic: 'Eye Casualty (come now)',
      oncall: my, participants: [P.nurse.id, me.id, P.reg.id].join(','), firstResponder: my,
      files: [{ kit: 'demo-r', eye: 'R', name: 'Right eye.jpg', mime: 'image/jpeg' }, { kit: 'photo', eye: 'L', name: 'Left eye.jpg', mime: 'image/jpeg' }]
    },
    msgs: [
      [0, null, auto],
      [4, me, 'Thanks Sister, seen. This could be a central retinal artery occlusion, so time matters. Please send her to GSH Eye Casualty now, by whichever transport is fastest.'],
      [5, me, 'Before she leaves, if it is quick:\n1. Swinging torch test for a right afferent pupil defect\n2. ECG (her pulse is irregular)\n3. ESR and CRP (she is over 50, so we must exclude giant cell arteritis)\nDon\'t delay the transfer for these.'],
      [11, P.nurse, 'Right afferent pupil defect present. ECG shows atrial fibrillation, rate 88. Bloods taken, I\'ll send the forms with her.'],
      [12, me, my + ' added ' + displayName(P.reg) + ' to the chat.', { kind: 'member' }],
      [12, me, '@Lindiwe Dlamini likely embolic CRAO with new AF, on her way in. Please see her on arrival and refer to the medical team for a same-day stroke work-up.', { reply: 3, mentions: [P.reg.id] }],
      [15, P.reg, 'Will do. I\'ll be in Eye Casualty when she arrives.'],
      [17, me, 'ACCEPTED by ' + my + '. Appointment: ' + Utilities.formatDate(today, 'Africa/Johannesburg', 'EEE d MMM yyyy') + ', Eye Casualty (come now).', { kind: 'system' }],
      [19, P.nurse, 'She\'s in the ambulance, about 40 minutes away. Thank you!']
    ]
  }, {
    created: now - 55 * 60e3, by: P.gp,
    ref: {
      id: 'RDEMO2', triage: 'orange', status: 'sent', patientName: 'Sipho', patientSurname: 'Mthembu', idNumber: '9203055432083', dob: new Date('1992-03-05T00:00:00'), sex: 'Male',
      folderNumber: '', address: '45 Ntlazane Road', suburb: 'Khayelitsha', facility: 'Michael Mapongwana CHC', occupation: 'Welder', patientPhone: '0710000102',
      reason: 'Grinding metal without goggles, something hit the left eye', vaRight: '6/6', vaLeft: '6/18',
      clinicalSummary: 'Grinding a steel gate 3 hours ago without eye protection, felt something hit the left eye. Pain, watering, light sensitivity.\n' +
        'Exam: VA L 6/18 (pinhole 6/12). Conjunctiva red. Possible small dark speck on the cornea at 4 o\'clock, hard to see without a slit lamp. Pupil round. No tetanus booster in the last 10 years.',
      questions: 'Can I remove it here or must he come in? Could something be inside the eye?',
      assigneeId: me.id, assignee: my, oncall: my, participants: [P.gp.id, me.id].join(','), firstResponder: my,
      files: [{ kit: 'demo-r', eye: 'R', name: 'Right eye.jpg', mime: 'image/jpeg' }, { kit: 'photo', eye: 'L', name: 'Left eye.jpg', mime: 'image/jpeg' }]
    },
    msgs: [
      [0, null, auto],
      [9, me, 'Thanks Dr Davids. A grinding injury is high speed, so we need to exclude a penetrating injury or a foreign body inside the eye. Please don\'t try to remove it.'],
      [10, me, KIT.shield.caption, { files: [{ kit: 'shield', name: KIT.shield.name, mime: 'image/jpeg' }] }],
      [11, me, 'If you can do it without pressing on the eye, please send a closer photo of the left eye, like this example:', { files: [{ kit: 'photo', name: KIT.photo.name, mime: 'image/jpeg' }] }],
      [18, P.gp, 'Closer photo attached. He keeps squeezing the eye shut, so this was the best I could get.', { files: [{ kit: 'demo-l2', name: 'Left eye closer.jpg', mime: 'image/jpeg' }], reply: 3 }],
      [22, me, 'Thank you. Please give tetanus toxoid, keep him nil by mouth, tape the shield on and send him to GSH Eye Casualty today. We will do a slit lamp exam and imaging here.'],
      [26, P.gp, 'Will do. He is leaving now with his brother. Who should he ask for?'],
      [27, me, 'Ask for me at Eye Casualty reception. I\'ll see him when he arrives.']
    ]
  },
  // short ones: a referral, one answer, an outcome
  {
    created: now - 2 * 3600e3, by: P.optom,
    ref: {
      id: 'RDEMO3', triage: 'yellow', status: 'accepted', patientName: 'Fatima', patientSurname: 'Hendricks', idNumber: '8506170121089', dob: new Date('1985-06-17T00:00:00'), sex: 'Female',
      folderNumber: '', address: '7 Merlot Close', suburb: 'Mitchells Plain', facility: 'Mitchells Plain CHC', occupation: 'Teacher', patientPhone: '0710000103',
      reason: 'Painful red right eye with blurred vision, 3 days', vaRight: '6/18', vaLeft: '6/6',
      clinicalSummary: 'Aching right eye, light sensitivity and blur for 3 days. Redness around the cornea, small right pupil, no discharge. No contact lenses. Background: ankylosing spondylitis.',
      questions: 'Possible iritis. When can she be seen?',
      assigneeId: me.id, assignee: my, acceptedAt: new Date(now - 2 * 3600e3 + 9 * 60e3), apptDate: tomorrow, clinic: 'Eye Casualty, 08:00',
      oncall: my, participants: [P.optom.id, me.id].join(','), firstResponder: my, files: eyes
    },
    msgs: [
      [0, null, auto],
      [8, me, 'Thanks, this sounds like anterior uveitis. Please don\'t start steroid drops before we have examined her.'],
      [9, me, 'ACCEPTED by ' + my + '. Appointment: ' + when(tomorrow) + ', Eye Casualty, 08:00.', { kind: 'system' }],
      [15, P.optom, 'Thank you, I have told her.']
    ]
  }, {
    created: now - 4 * 3600e3, by: P.optom,
    ref: {
      id: 'RDEMO4', triage: 'green', status: 'accepted', patientName: 'Gert', patientSurname: 'van der Merwe', idNumber: '5203095671082', dob: new Date('1952-03-09T00:00:00'), sex: 'Male',
      folderNumber: 'GSH 2210987', address: '19 Kloof Road', suburb: 'Lansdowne', facility: 'Lansdowne CHC', occupation: 'Retired', patientPhone: '0710000104',
      reason: 'Gradual blurred vision in both eyes, 2 years', vaRight: '6/36', vaLeft: '6/24',
      clinicalSummary: 'Slowly worsening vision and glare when driving at night. Pinhole does not help much. Dense cataracts both eyes, no view of the fundus. Diabetic, HbA1c 7.1.',
      questions: 'Please assess for cataract surgery.',
      assigneeId: me.id, assignee: my, acceptedAt: new Date(now - 4 * 3600e3 + 40 * 60e3), apptDate: cataract, clinic: 'Cataract clinic',
      oncall: my, participants: [P.optom.id, me.id].join(','), firstResponder: my, files: eyes
    },
    msgs: [
      [0, null, auto],
      [40, me, 'ACCEPTED by ' + my + '. Appointment: ' + when(cataract) + ', Cataract clinic.', { kind: 'system' }],
      [41, me, 'Please ask him to bring his medication list, and not to drive at night until he has been seen.']
    ]
  }, {
    created: now - 5 * 3600e3, by: P.gp2,
    ref: {
      id: 'RDEMO5', triage: 'green', status: 'advised', patientName: 'Lerato', patientSurname: 'Mahlangu', idNumber: '0302140891086', dob: new Date('2003-02-14T00:00:00'), sex: 'Female',
      folderNumber: '', address: '3 Station Road', suburb: 'Wynberg', facility: 'Wynberg CHC', occupation: 'Student', patientPhone: '0710000105',
      reason: 'Itchy, watery eyes on both sides, 2 months', vaRight: '6/6', vaLeft: '6/6',
      clinicalSummary: 'Itchy, watery eyes, worse in spring, with hay fever. Mild redness, no pain, vision normal. Already tried lubricant drops.',
      questions: 'Does she need to be seen, or can we manage her here?',
      assigneeId: me.id, assignee: my, advice: 'Allergic conjunctivitis. Cold compresses, preservative-free lubricant 4 times a day, and an antihistamine / mast-cell stabiliser drop (e.g. olopatadine) twice a day for 4 weeks. No rubbing. Refer again if vision drops, the eye becomes painful, or it is not better in 6 weeks.',
      oncall: my, participants: [P.gp2.id, me.id].join(','), firstResponder: my, files: eyes
    },
    msgs: [
      [0, null, auto],
      [25, me, 'MANAGEMENT ADVISED by ' + my + ':\nAllergic conjunctivitis. Cold compresses, preservative-free lubricant 4 times a day, and an antihistamine / mast-cell stabiliser drop (e.g. olopatadine) twice a day for 4 weeks. No rubbing. Refer again if vision drops, the eye becomes painful, or it is not better in 6 weeks.', { kind: 'system' }],
      [31, P.gp2, 'Great, thank you. We\'ll manage her here.']
    ]
  }, {
    // just arrived, nobody has answered: show people how you reply and accept
    created: now - 6 * 60e3, by: P.gp2,
    ref: {
      id: 'RDEMO6', triage: 'yellow', status: 'sent', patientName: 'Thabo', patientSurname: 'Ndlovu', idNumber: '6801226341084', dob: new Date('1968-01-22T00:00:00'), sex: 'Male',
      folderNumber: '', address: '28 Ottery Road', suburb: 'Ottery', facility: 'Wynberg CHC', occupation: 'Taxi driver', patientPhone: '0710000106',
      reason: 'Painful blistering rash on the left forehead and around the left eye, 2 days', vaRight: '6/9', vaLeft: '6/12',
      clinicalSummary: 'Shingles rash on the left forehead, upper eyelid and tip of the nose. Left eye red and gritty. Started oral acyclovir 800 mg 5 times a day today.',
      questions: 'Shingles involving the eye. Does he need to be seen today?',
      oncall: my, participants: P.gp2.id, files: eyes
    },
    msgs: [[0, null, auto]]
  }];
}

function seedDemo_() {
  demoCases_().forEach(function (c) {
    var ref = c.ref, ids = [], last = c.msgs[c.msgs.length - 1], by = c.by;
    c.msgs.forEach(function (m) {
      var o = m[3] || {}, id = 'M' + Utilities.getUuid().slice(0, 8);
      ids.push(id);
      append_('Messages', {
        id: id, referralId: ref.id, ts: new Date(c.created + m[0] * 60e3), senderId: m[1] ? m[1].id : '', sender: m[1] ? displayName(m[1]) : 'GSH Ophthalmology',
        kind: o.kind || (m[1] ? 'msg' : 'system'), text: m[2] || '', files: JSON.stringify(o.files || []),
        replyTo: o.reply != null ? ids[o.reply] : '', mentions: (o.mentions || []).join(',')
      });
    });
    ref.created = new Date(c.created);
    ref.updated = ref.lastMsgAt = new Date(c.created + last[0] * 60e3);
    ref.lastMsg = last[2].slice(0, 80);
    ref.lastFromId = last[1] ? last[1].id : '';
    if (c.msgs[1]) ref.firstResponseAt = new Date(c.created + c.msgs[1][0] * 60e3);
    ref.referrerId = by.id; ref.referrer = displayName(by); ref.referrerInstitution = by.institution; ref.referrerPhone = by.phone;
    ref.age = ageOn(ref.dob, ref.created).text;
    ref.files = JSON.stringify(ref.files);
    ref.demo = 'yes';
    append_('Referrals', ref);
  });
}

function clearDemo_() {
  var refs = read_('Referrals', DATA_COLS).filter(function (x) { return x.demo === 'yes'; }), ids = refs.map(function (x) { return x.id; });
  var mine = function (x) { return ids.indexOf(x.referralId) >= 0; };
  [['Referrals', refs], ['Messages', read_('Messages').filter(mine)], ['Reads', read_('Reads').filter(mine)]].forEach(function (t) {
    t[1].map(function (x) { return x._row; }).sort(function (a, b) { return b - a; }).forEach(function (r) { sh_(t[0]).deleteRow(r); });
  });
  return ids.length;
}
