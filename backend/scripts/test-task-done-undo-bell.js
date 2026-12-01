/**
 * ISOLATED-DB test (throwaway DB — asli data ko chhuta NAHI).
 *
 * BUG JO OWNER NE PAKDA (1 Dec 2026): apne personal task par kisi ko TAG karo, use "done"
 * karo — har tagged bande ko "X completed this shared task" wali khabar jaati hai (aur
 * phone par push bhi). Phir Undo dabao — task wapas khul jaata hai, par wo khabar unki bell
 * me PADI REH JAATI thi. UI Undo ka vaada karta hai (`canUndo: !t.assignedBy`), par wo
 * vaada aadha hi nibhta tha.
 *
 * ASLI JAD DO THI:
 *   1. `setStatus` dobara kholne par TASK_DONE saaf karta hi nahi tha.
 *   2. Un notify calls par task ka NISHAAN (entityType/entityId) laga hi nahi tha — yaani
 *      `clearNotificationsFor` unhe dhoondh hi nahi sakta tha, chaahe koi bulata bhi.
 *
 * Ye test DONO par pehra deta hai.
 *
 * Run (backend folder se):  node scripts/test-task-done-undo-bell.js
 */
import 'dotenv/config';
process.env.MONGODB_DB = 'office_test_doneundobell'; // throwaway DB
process.env.APP_LIVE_YMD = '2026-07-01';

import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { Setting } from '../src/models/Setting.js';
import { User } from '../src/models/User.js';
import { Role } from '../src/models/Role.js';
import { Task } from '../src/models/Task.js';
import { Notification } from '../src/models/Notification.js';
import { loadRoles } from '../src/lib/roles.js';
import { setStatus } from '../src/services/task.service.js';

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${extra ? '  →  ' + extra : ''}`);
  if (!cond) failures += 1;
}
const doneBells = (u, t) => Notification.find({ user: u._id, entityId: t, type: 'TASK_DONE' }).lean();
const anyDoneBells = (u) => Notification.find({ user: u._id, type: 'TASK_DONE' }).lean();

let OWNER, TAG1, TAG2, BOSS;

async function main() {
  await connectDB();
  if (!/test/i.test(process.env.MONGODB_DB)) throw new Error('refusing: DB name has no "test"');
  await mongoose.connection.dropDatabase();
  console.log(`\n🧪 Isolated DB: ${process.env.MONGODB_DB}\n`);

  await Role.create([
    { key: 'CEO_PRESIDENT', label: 'CEO & President', rank: 0, permissions: ['markAttendance'], isSystem: true },
    { key: 'TEAM', label: 'Team', rank: 40, permissions: ['markAttendance'], isSystem: true },
  ]);
  await loadRoles();
  await Setting.create({ key: 'global', companyName: 'TestCo', weekendDays: [0] });

  [OWNER, TAG1, TAG2, BOSS] = await User.create([
    { name: 'Owner Person', employeeId: 'E1', email: 'o@t.test', passwordHash: 'x', role: 'TEAM', dateOfJoining: new Date('2026-07-01') },
    { name: 'Tagged One', employeeId: 'E2', email: 't1@t.test', passwordHash: 'x', role: 'TEAM', dateOfJoining: new Date('2026-07-01') },
    { name: 'Tagged Two', employeeId: 'E3', email: 't2@t.test', passwordHash: 'x', role: 'TEAM', dateOfJoining: new Date('2026-07-01') },
    { name: 'The Boss', employeeId: 'E4', email: 'b@t.test', passwordHash: 'x', role: 'CEO_PRESIDENT', dateOfJoining: new Date('2026-07-01') },
  ]);

  // ── 1. APNA personal task, do log TAGGED (koi assigner nahi) ──────────────
  console.log('1. Personal task, do log tagged — done phir undo');
  const t1 = await Task.create({
    title: 'Shared note to finish', owner: OWNER._id, assignedBy: null,
    collaborators: [TAG1._id, TAG2._id], status: 'PENDING', dueYMD: '2026-12-31',
  });

  await setStatus(OWNER, String(t1._id), 'DONE');
  const d1 = await doneBells(TAG1, t1._id);
  const d2 = await doneBells(TAG2, t1._id);
  check('done par dono tagged logon ko khabar gayi', d1.length === 1 && d2.length === 1, `${d1.length} + ${d2.length}`);
  check('khabar par task ka NISHAAN laga hai (entityType Task)', d1[0]?.entityType === 'Task', String(d1[0]?.entityType));
  check('khud karne wale ko apni hi khabar nahi gayi', (await anyDoneBells(OWNER)).length === 0);

  await setStatus(OWNER, String(t1._id), 'PENDING');
  const a1 = await doneBells(TAG1, t1._id);
  const a2 = await doneBells(TAG2, t1._id);
  check('UNDO par dono ki bell SAAF ho gayi', a1.length === 0 && a2.length === 0, `${a1.length} + ${a2.length} bachi`);
  check('task sach me wapas khula', (await Task.findById(t1._id)).status === 'PENDING');

  // ── 2. Dobara done karo — khabar DOBARA jaani chahiye ─────────────────────
  console.log('\n2. Undo ke baad dobara done — khabar phir se jaaye');
  await setStatus(OWNER, String(t1._id), 'DONE');
  check('dobara done par khabar phir gayi', (await doneBells(TAG1, t1._id)).length === 1);

  // ── 3. Kisi KO DIYA hua task: assigner ki bell bhi saaf ho ────────────────
  console.log('\n3. Diya hua task — assigner ki bell');
  const t2 = await Task.create({
    title: 'Delegated work', owner: OWNER._id, assignedBy: BOSS._id,
    collaborators: [TAG1._id], status: 'PENDING', dueYMD: '2026-12-31',
  });
  await setStatus(OWNER, String(t2._id), 'DONE');
  check('assigner ko "ho gaya" ki khabar gayi', (await doneBells(BOSS, t2._id)).length === 1);
  check('tagged bande ko bhi gayi', (await doneBells(TAG1, t2._id)).length === 1);

  await setStatus(OWNER, String(t2._id), 'PENDING');
  check('undo par assigner ki bell saaf', (await doneBells(BOSS, t2._id)).length === 0);
  check('undo par tagged ki bell saaf', (await doneBells(TAG1, t2._id)).length === 0);

  // ── 4. DOOSRE task ki khabar ko haath na lage ─────────────────────────────
  console.log('\n4. Ek task ka undo doosre task ki khabar na mitaye');
  const t3 = await Task.create({
    title: 'Another shared one', owner: OWNER._id, assignedBy: null,
    collaborators: [TAG1._id], status: 'PENDING', dueYMD: '2026-12-31',
  });
  await setStatus(OWNER, String(t3._id), 'DONE');                 // t3 ki khabar
  await setStatus(OWNER, String(t1._id), 'PENDING');              // t1 ka undo
  check('t3 ki khabar bachi rahi', (await doneBells(TAG1, t3._id)).length === 1);
  check('t1 ki khabar hat gayi', (await doneBells(TAG1, t1._id)).length === 0);

  console.log(`\n${failures ? `❌ ${failures} FAIL` : '✅ SAB PASS'}\n`);
  await disconnectDB();
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await disconnectDB(); process.exit(1); });
