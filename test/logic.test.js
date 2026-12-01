// Run: node test/logic.test.js   (forces SAST so the on-call window is checked in local hospital time)
process.env.TZ = 'Africa/Johannesburg';
const fs = require('fs'), vm = require('vm'), assert = require('assert'), path = require('path');
const ctx = {};
vm.createContext(ctx);
for (const f of ['backend/shared.js', 'backend/Code.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), ctx);
const { validSAID, normPhone, inHours, saHolidays, safe_, displayName } = ctx;

// SA ID: build a valid one by computing the Luhn digit, then break it
const luhn = s => { for (let c = 0; c < 10; c++) if (validSAID(s + c)) return s + c; };
const good = luhn('800101500908');
assert(good && validSAID(good), 'valid ID');
assert(!validSAID(good.slice(0, 12) + ((+good[12] + 1) % 10)), 'bad check digit');
assert(!validSAID('8013015009087'), 'month 13');
assert(!validSAID('800101500908'), 'too short');
assert(luhn('000229500908'), '29 Feb 2000 is a real date');
assert(!luhn('010229500908'), '29 Feb 2001 is not');
assert(validSAID(' ' + good + ' '), 'spaces ignored');

assert.strictEqual(normPhone('082 123 4567'), '+27821234567');
assert.strictEqual(normPhone('+27 82 123 4567'), '+27821234567');
assert.strictEqual(normPhone('12345'), '');

// on call: weekdays 08:00-16:00, not public holidays (Sunday holiday moves to Monday)
const at = (s) => new Date(s);
assert(inHours(at('2026-12-01T08:00:00')), 'Tue 08:00 open');
assert(!inHours(at('2026-12-01T07:59:00')), 'before 8');
assert(!inHours(at('2026-12-01T16:00:00')), '16:00 closed');
assert(!inHours(at('2026-12-05T10:00:00')), 'Saturday');
assert(!inHours(at('2026-12-16T10:00:00')), 'Day of Reconciliation');
assert(!inHours(at('2026-04-03T10:00:00')), 'Good Friday 2026');
assert(!inHours(at('2026-04-06T10:00:00')), 'Family Day 2026');
assert(saHolidays(2024)['2024-06-17'], 'Youth Day 2024 (Sunday) observed Monday 17 June');
assert(!inHours(at('2026-12-02T10:00:00'), '2026-12-02'), 'extra holiday from settings');

// sheet safety: formulas and leading zeros are stored as text
assert.strictEqual(safe_('=IMPORTXML("x")'), "'=IMPORTXML(\"x\")");
assert.strictEqual(safe_('0009061038080'), "'0009061038080");
assert.strictEqual(safe_('Cataract'), 'Cataract');

assert.strictEqual(displayName({ name: 'Casper', surname: 'Germishuys', role: 'consultant' }), 'Casper Germishuys (Consultant)');
assert.strictEqual(displayName({ name: 'A', surname: 'B', role: 'referrer', profession: 'Optometrist' }), 'A B (Optometrist)');
// VA test: letter sizes and line scoring
const { eHeightMm, vaStep, VA_START, SNELLEN, VA_OPTIONS } = ctx;
assert(Math.abs(eHeightMm(6, 6000) - 8.73) < 0.01, '6/6 at 6 m is 8.73 mm');
assert(Math.abs(eHeightMm(60, 2000) - 29.09) < 0.05, '6/60 at 2 m is ~29 mm');
// returns [final state, denominators shown in order]
const run = answers => { let s = VA_START; const shown = []; for (const a of answers) { if (s.done) break; shown.push(SNELLEN[s.line]); s = vaStep(s, a); } return [s, shown]; };
let [s, shown] = run([0, 0]);
assert(s.done && s.best === null, 'two misses at 6/60: below 6/60');
assert.deepStrictEqual(shown, [60, 60], 'second try at the largest size is the same size');
[s, shown] = run([1, 1, 1, 1, 0, 1, 0]);
assert.strictEqual(s.best, 18, 'miss at 6/12, 6/18 confirmed, 6/12 missed again: 6/18');
assert.deepStrictEqual(shown, [60, 36, 24, 18, 12, 18, 12], 'after a No: one size larger, then the same size again');
[s, shown] = run([1, 1, 1, 1, 0, 1, 1, 0, 1, 0]);
assert.strictEqual(s.best, 12, 'second try at 6/12 correct, then 6/9 missed twice: 6/12');
[s, shown] = run([1, 1, 1, 0, 0, 1, 1, 0]);
assert.strictEqual(s.best, 24, 'miss at 6/18, miss on the 6/24 confirm, 6/36 then 6/24 confirmed, 6/18 missed again');
assert.deepStrictEqual(shown, [60, 36, 24, 18, 24, 36, 24, 18]);
[s, shown] = run(Array(20).fill(1));
assert(s.done && s.best === 5 && shown.length === 9, 'reads to the bottom in 9 letters');
assert.strictEqual(run([0, 1, 1])[0].best, 36, 'one miss on 6/60 then correct');
assert.strictEqual(VA_OPTIONS[0], '6/5');
assert(VA_OPTIONS.includes('CF 1m') && VA_OPTIONS.includes('Cannot assess'));
console.log('all logic checks passed');
