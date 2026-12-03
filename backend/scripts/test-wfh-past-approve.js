/**
 * ISOLATED-DB test (throwaway DB — asli data ko chhuta NAHI).
 *
 * OWNER KA FAISLA (3 Dec 2026): nikle hue din ki WFH request bhi approve honi chahiye.
 *
 * ASLI GHATNA: Priyanshi ne 23 Nov raat ko 24 Nov ke liye WFH maanga. Do approver ne
 * notification dekhi, faisla kisi ne nahi liya, aur 24 Nov nikal gaya. Uske baad:
 *   • us din ki koi attendance row nahi bani (gair-hazri ki row banti hi nahi),
 *   • engine ne use ABSENT samajh kar −10 (`auto_absent · 2026-11-24`) kaat liye,
 *   • punctual streak bhi tooti,
 *   • aur approve karne par `WFH_PAST_DATE` rok aa jaati thi — theek karne ka raasta hi
 *     nahi bacha tha. Reject karna jhooth hota: usne kaam kiya tha.
 *
 * DO BADLAV, AUR DONO PAR YE TEST PEHRA DETA HAI:
 *   1. `WFH_PAST_DATE` rok hata di — purana din approve ho jaata hai.
 *   2. WFH approve/cancel ko ab points ka hisaab milta hai. Pehle poora block `if (!wfh)`
 *      ke peeche tha ("WFH is a worked day — none of this applies"), jo tab tak theek tha
 *      jab tak sirf aaj/aage ka din approve ho sakta tha. Rok hatane ke baad wahi line ek
 *      chupka bug ban jaati: sheet par "ghar se kaam kiya", ledger me "Absent −10".
 *
 * Jo rok JAAN-BOOJH KAR bani hui hai (aur test unhe bhi pakadta hai): jis din wo SACH ME
 * aaye the (checkInAt), jo Sunday/holiday hai, aur saal ka WFH cap.
 *
 * Run (backend folder se):  node scripts/test-wfh-past-approve.js
 */
import 'dotenv/config';
process.env.MONGODB_DB = 'office_test_wfhpast'; // throwaway DB
process.env.APP_LIVE_YMD = '2026-01-01';

import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Setting } from '../src/models/Setting.js';
import { User } from '../src/models/User.js';
import { Role } from '../src/models/Role.js';
import { LeaveRequest } from '../src/models/LeaveRequest.js';
import { Attendance } from '../src/models/Attendance.js';
import { PointEntry } from '../src/models/PointEntry.js';
import { loadRoles } from '../src/lib/roles.js';
import { ymdInTz, companyDayFromYMD, dayOfWeekInTz } from '../src/lib/time.js';
import { decideLeave, cancelLeave } from '../src/services/leave.service.js';
import { backfillMonth } from '../src/services/bonus.service.js';

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${extra ? '  →  ' + extra : ''}`);
  if (!cond) failures += 1;
}
const shift = (ymd, n) => ymdInTz(new Date(companyDayFromYMD(ymd).getTime() + n * 86400000));
const isSunday = (ymd) => dayOfWeekInTz(companyDayFromYMD(ymd)) === 0;
/** Peechhe (ya aage) chal kar pehla aisa din jo Sunday na ho. */
function workday(fromYMD, step) {
  let d = fromYMD;
  while (isSunday(d)) d = shift(d, step);
  return d;
}
const ABSENT_PTS = 10;
const absentEntry = (u, ymd) => PointEntry.findOne({ dedupeKey: `auto_absent:${u._id}:${ymd}` }).lean();
const attRow = (u, ymd) => Attendance.findOne({ user: u._id, date: companyDayFromYMD(ymd) }).lean();
const staleToken = async () => (await Setting.findOne({ key: 'global' }).lean())?.bonus?.streaksStale || '';

/** Ek PENDING WFH request waise hi banao jaise asli zindagi me bani thi — din nikalne se
 *  PEHLE apply hui, phir din nikal gaya. applyLeave se nahi: wo (theek hi) purana din
 *  apply karne hi nahi deta; ye test APPROVE wale raaste ka hai. */
const pendingWFH = (u, ymd) => LeaveRequest.create({
  user: u._id,
  type: 'WFH',
  startDate: companyDayFromYMD(ymd),
  endDate: companyDayFromYMD(ymd),
  startYMD: ymd,
  endYMD: ymd,
  workingDays: 0,
  reason: 'test',
  status: 'PENDING',
});

let EMP, BOSS;
let PAST; let CAME_IN; let SUNDAY; let FUTURE;

async function main() {
  await connectDB();
  if (!/test/i.test(process.env.MONGODB_DB)) throw new Error('refusing: DB name has no "test"');
  await mongoose.connection.dropDatabase();
  console.log(`\n🧪 Isolated DB: ${process.env.MONGODB_DB}\n`);

  await Role.create([
    { key: 'CEO_PRESIDENT', label: 'CEO & President', rank: 0, permissions: ['approveLeave'], isSystem: true },
    { key: 'TEAM', label: 'Team', rank: 40, permissions: ['markAttendance', 'applyLeave'], isSystem: true },
  ]);
  await loadRoles();

  await Setting.create({
    key: 'global',
    companyName: 'TestCo',
    weekendDays: [0],
    workStart: '10:00',
    workEnd: '19:00',
    bonus: {
      enabled: true,
      autoRules: [
        { key: 'absentDay', points: ABSENT_PTS },
        { key: 'lateArrival', points: 1 },
        { key: 'punctualStreak', points: 5 },
        { key: 'perfectAttendanceMonth', points: 20 },
      ],
    },
  });

  [EMP, BOSS] = await User.create([
    { name: 'Employee One', employeeId: 'E1', email: 'e1@t.test', passwordHash: 'x', role: 'TEAM', dateOfJoining: new Date('2026-01-02') },
    { name: 'The Owner', employeeId: 'E2', email: 'e2@t.test', passwordHash: 'x', role: 'CEO_PRESIDENT', dateOfJoining: new Date('2026-01-02') },
  ]);

  const today = ymdInTz(new Date());
  PAST = workday(shift(today, -8), -1);     // ~8 din pehle ka kaam ka din
  CAME_IN = workday(shift(PAST, -2), -1);   // us se pehle ka ek aur kaam ka din
  SUNDAY = isSunday(shift(today, -1)) ? shift(today, -1) : shift(workday(shift(today, -3), -1), -0);
  // pichhla Sunday pakka karne ke liye peechhe chalo
  let s = shift(today, -1);
  while (!isSunday(s)) s = shift(s, -1);
  SUNDAY = s;
  FUTURE = workday(shift(today, 1), 1);
  console.log(`  aaj=${today}  PAST=${PAST}  CAME_IN=${CAME_IN}  SUNDAY=${SUNDAY}  FUTURE=${FUTURE}\n`);

  // ── A. Shuruaati haalat: PAST par kuch nahi, to engine use gair-hazri ginta hai ──
  console.log('A. Pehle wali haalat — din nikal gaya, gair-hazri lag gayi');
  const req = await pendingWFH(EMP, PAST);
  check('us din ki koi attendance row nahi', !(await attRow(EMP, PAST)));
  await backfillMonth(PAST.slice(0, 7)); // wahi scan jo roz chalta hai, us mahine par
  const pen0 = await absentEntry(EMP, PAST);
  check(`scan ne absence penalty lagai (−${ABSENT_PTS})`, !!pen0 && pen0.points === -ABSENT_PTS, pen0 ? `${pen0.points} · ${pen0.reason}` : 'nahi mili');

  // ── B. Ab purana din approve ho jaata hai ──
  console.log('\nB. Purani WFH approve (pehle yahan WFH_PAST_DATE girta tha)');
  const before = await staleToken();
  let approved = null;
  let threw = null;
  try { approved = await decideLeave(BOSS, req._id, 'APPROVE', 'ok'); } catch (e) { threw = e; }
  check('approve girti NAHI', !threw, threw ? `${threw.code || ''} ${threw.message}` : 'saaf nikli');
  check('request APPROVED hui', approved?.status === 'APPROVED', String(approved?.status));
  const rowB = await attRow(EMP, PAST);
  check('us din ki row ban gayi, status WFH', rowB?.status === 'WFH', String(rowB?.status));
  check('us din par koi check-in nahi thopa gaya', !rowB?.checkInAt);
  check('WFH ka din charge nahi hua (workingDays 0)', approved?.workingDays === 0, String(approved?.workingDays));

  // ── C. Points ka hisaab — yahi wo bug tha jo rok hatane par khulta ──
  console.log('\nC. Points ka hisaab (asli bug: WFH ke liye ye poora block skip hota tha)');
  check('absence penalty HAT gayi', !(await absentEntry(EMP, PAST)), JSON.stringify(await absentEntry(EMP, PAST)));
  check('streak dobara ginne ka nishaan laga', (await staleToken()) !== before);

  // ── D. Cancel ulta kaam kare, warna penalty hamesha ke liye maaf ──
  console.log('\nD. Cancel — penalty wapas aani chahiye (approve→cancel se maaf na ho jaye)');
  await cancelLeave(BOSS, req._id);
  check('us din ki WFH row hat gayi', !(await attRow(EMP, PAST)));
  const penD = await absentEntry(EMP, PAST);
  check(`absence penalty WAPAS aayi (−${ABSENT_PTS})`, !!penD && penD.points === -ABSENT_PTS, penD ? String(penD.points) : 'nahi aayi');

  // ── E. Dobara approve — ek hi natija, do baar me bhi ──
  console.log('\nE. Dobara approve (idempotent)');
  const req2 = await pendingWFH(EMP, PAST);
  await decideLeave(BOSS, req2._id, 'APPROVE', '');
  check('row phir WFH', (await attRow(EMP, PAST))?.status === 'WFH');
  check('penalty phir hat gayi', !(await absentEntry(EMP, PAST)));
  check('ek hi penalty row banti hai, do nahi', (await PointEntry.countDocuments({ user: EMP._id, source: 'auto_absent', earnedYMD: PAST })) === 0);

  // ── F. Jo rok rehni CHAHIYE wo rahi ──
  console.log('\nF. Jo rok jaan-boojh kar bani hui hai');
  await Attendance.create({ user: EMP._id, date: companyDayFromYMD(CAME_IN), status: 'PRESENT', checkInAt: new Date(companyDayFromYMD(CAME_IN).getTime() + 10 * 3600000) });
  const reqCame = await pendingWFH(EMP, CAME_IN);
  let e1 = null;
  try { await decideLeave(BOSS, reqCame._id, 'APPROVE', ''); } catch (e) { e1 = e; }
  check('jis din wo SACH ME aaye the — approve nahi hoti', !!e1 && e1.code === 'NO_WORKING_DAYS', e1 ? e1.code : 'bina rok nikal gayi');
  check('…aur uski asli attendance chhui nahi gayi', (await attRow(EMP, CAME_IN))?.status === 'PRESENT');

  const reqSun = await pendingWFH(EMP, SUNDAY);
  let e2 = null;
  try { await decideLeave(BOSS, reqSun._id, 'APPROVE', ''); } catch (e) { e2 = e; }
  check('Sunday par approve nahi hoti', !!e2 && e2.code === 'NO_WORKING_DAYS', e2 ? e2.code : 'bina rok nikal gayi');

  // ── G. Aaj/aage ka din pehle jaisa hi chale ──
  console.log('\nG. Aage ka din — purana vyavhaar waisa hi');
  const reqF = await pendingWFH(EMP, FUTURE);
  const okF = await decideLeave(BOSS, reqF._id, 'APPROVE', '');
  check('aane wale din ki WFH approve hoti hai', okF?.status === 'APPROVED');
  check('aane wale din par koi absence penalty banti hi nahi', !(await absentEntry(EMP, FUTURE)));

  // ── H. Saal ka cap ab bhi lagta hai (2 approved ho chuke) ──
  console.log('\nH. Saal ka WFH cap');
  const third = workday(shift(FUTURE, 2), 1);
  const reqT = await pendingWFH(EMP, third);
  let e3 = null;
  try { await decideLeave(BOSS, reqT._id, 'APPROVE', ''); } catch (e) { e3 = e; }
  check('teesri WFH cap par ruk jaati hai', !!e3 && e3.code === 'WFH_CAP_REACHED', e3 ? e3.code : 'cap nahi laga');

  console.log(`\n${failures ? `❌ ${failures} check fail` : '✅ saare check pass'}\n`);
  await disconnectDB();
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await disconnectDB(); process.exit(1); });
