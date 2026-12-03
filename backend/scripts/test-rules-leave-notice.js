/**
 * ISOLATED-DB test (throwaway DB — asli data ko chhuta NAHI).
 *
 * CHHUTTI KI KHABAR EK HAFTA PEHLE — naya rule, aur uska chhota kiya hua text
 * (owner, 3 Dec 2026: "rule wala message kafi bada hai isko thoda short kroo").
 *
 * YE TEST KYUN HAI. Rules page ka seed poori zindagi me EK HI BAAR chalta hai. Uske baad
 * har badlav do pahiyon par chalta hai — RULE_ADDITIONS (naya rule section ke naam se
 * jod do) aur RULE_TEXT_UPDATES (purana text milan karke badal do) — aur dono ek
 * version-number ke taale me band hain. Is intezaam me do tarah se ghalti ho sakti hai:
 *
 *  1. DO BAAR JUD JANA. Naya rule seed me BHI likha hai aur RULE_ADDITIONS me BHI. Naye
 *     DB par dono chalte hain, aur dobara-judne se rokne wali jaanch `r.text === a.text`
 *     hai — yaani BILKUL ek jaisa text. Ek jagah ka ek akshar badal do (seedha quote vs
 *     ghuma hua, ek extra space), code bilkul theek dikhega, lint pass karega, aur page
 *     par wahi rule DO BAAR chhapega. Section A yahi pakadta hai.
 *
 *  2. BEECH KA DB. Owner ne pehla zip (version 9 — lamba draft) upload kar diya tha, phir
 *     text chhota hua (version 10). To prod kahin bhi ho sakta hai: version 8 (rule hai
 *     hi nahi), ya 9 (lamba draft pada hai). Dono haalat se nateeja EK hi hona chahiye —
 *     ek rule, chhota text. Section C aur D dono raaste alag-alag chalaate hain.
 *
 * Run (backend folder se):  node scripts/test-rules-leave-notice.js
 */
import 'dotenv/config';
process.env.MONGODB_DB = 'office_test_leavenotice'; // throwaway DB
process.env.APP_LIVE_YMD = '2026-01-01';

import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Setting } from '../src/models/Setting.js';
import { User } from '../src/models/User.js';
import { Role } from '../src/models/Role.js';
import { RuleSection } from '../src/models/RuleSection.js';
import { loadRoles } from '../src/lib/roles.js';
import { DEFAULT_RULE_SECTIONS } from '../src/lib/rulesSeed.js';
import { rulesForViewer } from '../src/controllers/rules.controller.js';

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${extra ? '  →  ' + extra : ''}`);
  if (!cond) failures += 1;
}

/** Wahi text jo seed me likha hai — isi ko har jagah ka paimana maana jaata hai. */
const SHORT = DEFAULT_RULE_SECTIONS
  .find((s) => s.title === 'Leaves').rules
  .find((r) => /ONE WEEK/.test(r.text)).text;

/** Pehla draft, jo version 9 wale zip ke saath prod me ja chuka ho sakta hai. */
const LONG = 'Give at least ONE WEEK’s notice for planned leave — apply seven days or more before the first day you want off, so your work can be covered while you are away. A request made with less notice may be refused. Sudden illness or a genuine emergency is the exception: apply as soon as you can, even on the day itself. Applies from 3 December 2026.';

const weekRules = (sections) => sections.find((s) => s.title === 'Leaves').rules.filter((r) => /ONE WEEK/.test(r.raw));

/** Prod jaisa adhoora DB banao: sirf English rows, bina naye rule ke. */
async function seedOldDb(version, extraLeaveRules = []) {
  await RuleSection.deleteMany({});
  await Setting.updateOne({ key: 'global' }, { $set: { rulesSeeded: true, rulesTextVersion: version } });
  Setting.invalidateCache();
  await RuleSection.create([
    {
      title: 'Leaves',
      icon: 'CalendarDays',
      order: 0,
      rules: [
        { text: 'You get {annualLeaveQuota} paid leaves per financial year (1 April – 31 March).' },
        { text: 'Apply for leave IN ADVANCE from the Leaves page. Leave is deducted only when it is approved.' },
        ...extraLeaveRules,
        { text: 'A half-day leave costs half a day from your balance.' },
      ],
    },
  ]);
}

async function main() {
  await connectDB();
  if (!/test/i.test(process.env.MONGODB_DB)) throw new Error('refusing: DB name has no "test"');
  await mongoose.connection.dropDatabase();
  console.log(`\n🧪 Isolated DB: ${process.env.MONGODB_DB}\n`);

  // ── A. Teeno jagah ka text BILKUL ek jaisa ──────────────────────────────────
  console.log('A. Text teeno jagah ek jaisa hai (do baar judne se bachav)');
  const src = await import('node:fs').then((fs) => fs.readFileSync('src/controllers/rules.controller.js', 'utf8'));
  const addText = src.match(/section: 'Leaves',\s*\n\s*text: '([^']*)'/)?.[1]?.replace(/\\'/g, "'");
  const toText = src.match(/from: 'Give at least ONE WEEK[^']*',\s*\n\s*to: '([^']*)'/)?.[1]?.replace(/\\'/g, "'");
  check('RULE_ADDITIONS ka text seed se barabar', addText === SHORT, `${addText?.length} vs ${SHORT.length} akshar`);
  check('RULE_TEXT_UPDATES ka naya text bhi barabar', toText === SHORT, `${toText?.length} vs ${SHORT.length} akshar`);
  check('purane lambe draft ka text waisa ka waisa likha hai', src.includes(LONG.slice(0, 60)));
  check('chhota text 200 akshar se kam hai', SHORT.length < 200, `${SHORT.length} akshar`);
  check('rule me {placeholder} nahi hai (koi live aankda nahi)', !/\{/.test(SHORT));

  // ── B. Naya DB — seed + migration dono chalte hain ──────────────────────────
  console.log('\nB. Naya DB — rule EK hi baar aata hai');
  await Role.create([
    { key: 'CEO_PRESIDENT', label: 'CEO & President', rank: 0, permissions: ['manageSettings'], isSystem: true },
    { key: 'TEAM', label: 'Team', rank: 40, permissions: ['markAttendance'], isSystem: true },
  ]);
  await loadRoles();
  await Setting.create({ key: 'global', companyName: 'TestCo', weekendDays: [0], workStart: '10:00', workEnd: '19:00', annualLeaveQuota: 18 });
  const emp = await User.create({ name: 'Employee', employeeId: 'E1', email: 'e1@t.test', passwordHash: 'x', role: 'TEAM', dateOfJoining: new Date('2026-01-02') });

  const fresh = await rulesForViewer(emp); // ensureSeeded + migrateRuleText yahin chalte hain
  check('rule maujood hai', weekRules(fresh.sections).length === 1, `${weekRules(fresh.sections).length} baar mila`);
  check('…aur chhota wala text hai', weekRules(fresh.sections)[0]?.raw === SHORT);
  check('lamba draft kahin nahi bacha', !JSON.stringify(fresh.sections).includes('seven days or more'));

  // ── C. Prod version 8 — rule hai hi nahi, to JUDNA chahiye ──────────────────
  console.log('\nC. Purana prod (version 8, rule nadaarad) — rule judta hai');
  await seedOldDb(8);
  const v8 = await rulesForViewer(emp);
  check('rule jud gaya', weekRules(v8.sections).length === 1, `${weekRules(v8.sections).length} baar`);
  check('…chhote text ke saath', weekRules(v8.sections)[0]?.raw === SHORT, weekRules(v8.sections)[0]?.raw?.slice(0, 50));
  check('version 10 par pahunch gaya', ((await Setting.findOne({ key: 'global' }).lean())?.rulesTextVersion || 0) === 10);

  // ── D. Prod version 9 — lamba draft pada hai, to CHHOTA ho jaye ─────────────
  console.log('\nD. Beech ka prod (version 9, lamba draft pada hai) — chhota ho jata hai');
  await seedOldDb(9, [{ text: LONG }]);
  const v9 = await rulesForViewer(emp);
  check('abhi bhi ek hi rule hai (naya nahi juda)', weekRules(v9.sections).length === 1, `${weekRules(v9.sections).length} baar`);
  check('…aur wo chhota ho chuka hai', weekRules(v9.sections)[0]?.raw === SHORT, `${weekRules(v9.sections)[0]?.raw?.length} akshar`);

  // ── E. CEO ne khud badal diya ho to haath mat lagao ────────────────────────
  console.log('\nE. CEO ke apne shabd — migration unhe nahi chhuta');
  const CEO_OWN = 'Planned leave: tell us a week before. Emergencies excepted.';
  await seedOldDb(9, [{ text: CEO_OWN }]);
  const own = await rulesForViewer(emp);
  const leaves = own.sections.find((s) => s.title === 'Leaves');
  check('CEO ka apna rule waisa hi hai', leaves.rules.some((r) => r.raw === CEO_OWN));
  // CEO ne lamba draft apne shabdon me likh diya, to text-update ka milan fail hua aur
  // RULE_ADDITIONS ne chhota rule JOD diya — yaani us section me ab DO rule hain. Ye
  // jaan-boojh kar hai: CEO ke shabd mitana isse bada nuksaan hota.
  check('…aur office ka chhota rule alag se jud gaya', leaves.rules.some((r) => r.raw === SHORT));

  // ── F. Dobara chalane par kuch na badle ────────────────────────────────────
  console.log('\nF. Migration dobara chale to kuch na bigade');
  const before = (await rulesForViewer(emp)).sections.find((s) => s.title === 'Leaves').rules.length;
  const after = (await rulesForViewer(emp)).sections.find((s) => s.title === 'Leaves').rules.length;
  check('rules ki ginti waisi hi rahi', before === after, `${before} → ${after}`);

  console.log(`\n${failures ? `❌ ${failures} check fail` : '✅ saare check pass'}\n`);
  await disconnectDB();
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await disconnectDB(); process.exit(1); });
