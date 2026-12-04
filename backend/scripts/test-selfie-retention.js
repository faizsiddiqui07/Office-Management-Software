/**
 * ISOLATED-DB test (throwaway DB — asli data ko chhuta NAHI).
 *
 * SELFIE KI UMAR — saal bhar baad photo S3 se hat jaati hai, par record nahi
 * (owner, 4 Dec 2026).
 *
 * S3 yahan ASLI NAHI hai. `deleteSelfie` ko bech kar (mock) ek nakli bucket bana diya
 * gaya hai, taaki ye dekha ja sake ki job ne KAUN SI key mitane bheji aur mitane se
 * INKAAR hone par wo kya karta hai. Asli S3 par chala kar test karna na dohraya ja
 * sakta hai, na surakshit hai.
 *
 * SABSE BADA KHATRA — `selfieKey` ka mit jaana. Us ek field ka hona hi is baat ka
 * ikloata nishaan hai ki check-in selfie se laga tha, aur usi par `isSelfieCheckIn()`
 * tiki hai, jo LATE-CHHOOT deti hai. Agar ye job galti se use null kar de, to saal bhar
 * purane din par agle rebuild me achaanak late ka minus chipak jayega — chupchap, bina
 * kisi ko pata chale. Section C poore points-raaste par yahi jaanchta hai.
 *
 * Run (backend folder se):  node scripts/test-selfie-retention.js
 */
import 'dotenv/config';
process.env.MONGODB_DB = 'office_test_selfieretention'; // throwaway DB
process.env.APP_LIVE_YMD = '2024-01-01';
process.env.CHAT_MEDIA_BUCKET = 'nakli-bucket-test-only'; // "configured" dikhne ke liye

import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../src/config/db.js';

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${extra ? '  →  ' + extra : ''}`);
  if (!cond) failures += 1;
}

async function main() {
  // ── Nakli S3 ──────────────────────────────────────────────────────────────
  // Asli module load karke uska `deleteSelfie` badla nahi ja sakta (ESM ke export
  // read-only hote hain), isliye job ko nakli bucket INJECT kiya jaata hai. Isi wajah
  // se service ka signature me `deps` rakha gaya hai.
  const bucket = new Set();
  const refuse = new Set(); // in key par S3 "nahi" kahega
  const asked = [];
  const fakeDelete = async (key) => {
    asked.push(key);
    if (refuse.has(key)) return false;
    bucket.delete(key);
    return true;
  };

  const { Attendance } = await import('../src/models/Attendance.js');
  const { pruneOldSelfies, SELFIE_RETENTION_DAYS } = await import('../src/services/selfieRetention.service.js');
  const { isSelfieCheckIn } = await import('../src/lib/lateLadder.js');

  await connectDB();
  if (!/test/i.test(process.env.MONGODB_DB)) throw new Error('refusing: DB name has no "test"');
  await mongoose.connection.dropDatabase();
  console.log(`\n🧪 Isolated DB: ${process.env.MONGODB_DB}  |  retention: ${SELFIE_RETENTION_DAYS} din\n`);

  const NOW = new Date('2026-12-04T06:00:00.000Z');
  const user = new mongoose.Types.ObjectId();
  const dayBefore = (n) => { const d = new Date(NOW); d.setUTCDate(d.getUTCDate() - n); d.setUTCHours(0, 0, 0, 0); return d; };

  /** Ek din ki row banao jisme selfie ho. */
  async function mkDay(daysAgo, { inKey = null, outKey = null } = {}) {
    if (inKey) bucket.add(inKey);
    if (outKey) bucket.add(outKey);
    return Attendance.create({
      user,
      date: dayBefore(daysAgo),
      status: 'PRESENT',
      checkInAt: new Date(dayBefore(daysAgo).getTime() + 10 * 3600_000),
      checkInMeta: inKey ? { selfieKey: inKey, lat: 28.6139, lng: 77.209, accuracy: 12 } : undefined,
      checkOutMeta: outKey ? { selfieKey: outKey, lat: 28.6141, lng: 77.2092, accuracy: 9 } : undefined,
    });
  }

  const old1 = await mkDay(400, { inKey: 'attendance/2025/10/aaa.jpg' });
  const old2 = await mkDay(370, { inKey: 'attendance/2025/11/bbb.jpg', outKey: 'attendance/2025/11/ccc.jpg' });
  const edgeOld = await mkDay(366, { inKey: 'attendance/2025/12/ddd.jpg' });
  const edgeNew = await mkDay(364, { inKey: 'attendance/2025/12/eee.jpg' });
  const fresh = await mkDay(10, { inKey: 'attendance/2026/11/fff.jpg' });
  const noSelfie = await mkDay(500);

  const startedWith = bucket.size;

  // ── A. Saal poora hone par photo jaati hai, naye din bachte hain ──────────
  console.log('A. Pehla chakkar — kaun mita, kaun bacha');
  const r1 = await pruneOldSelfies(NOW, { deleteSelfie: fakeDelete });
  check('job chali (band nahi thi)', r1.off === false, JSON.stringify({ deleted: r1.deleted, stamped: r1.stamped }));
  check('400 din purani photo mit gayi', !bucket.has('attendance/2025/10/aaa.jpg'));
  check('370 din purani DONO photo mit gayin', !bucket.has('attendance/2025/11/bbb.jpg') && !bucket.has('attendance/2025/11/ccc.jpg'));
  check('366 din purani (hadd ke theek paar) mit gayi', !bucket.has('attendance/2025/12/ddd.jpg'));
  check('364 din purani BACHI hui hai', bucket.has('attendance/2025/12/eee.jpg'));
  check('10 din purani BACHI hui hai', bucket.has('attendance/2026/11/fff.jpg'));
  check('kul 4 photo mitayi', r1.deleted === 4, `mitayi: ${r1.deleted}, bucket ${startedWith} → ${bucket.size}`);
  check('bina selfie wale din ko chhua tak nahi', !asked.some((k) => !k));

  // ── B. Record poora bacha hai — sirf photo gayi ───────────────────────────
  console.log('\nB. Record par kya bacha');
  const a1 = await Attendance.findById(old1).lean();
  check('selfieKey WAISA KA WAISA hai (mitaya NAHI gaya)', a1.checkInMeta.selfieKey === 'attendance/2025/10/aaa.jpg', String(a1.checkInMeta.selfieKey));
  check('thappa lag gaya (selfieDeletedAt)', !!a1.checkInMeta.selfieDeletedAt, String(a1.checkInMeta.selfieDeletedAt));
  check('coordinates bache hue hain', a1.checkInMeta.lat === 28.6139 && a1.checkInMeta.lng === 77.209, `${a1.checkInMeta.lat}, ${a1.checkInMeta.lng}`);
  check('accuracy bachi hui hai', a1.checkInMeta.accuracy === 12);
  check('check-in ka waqt bacha hua hai', !!a1.checkInAt);
  const a2 = await Attendance.findById(old2).lean();
  check('dono taraf par alag-alag thappa laga', !!a2.checkInMeta.selfieDeletedAt && !!a2.checkOutMeta.selfieDeletedAt);
  const aNew = await Attendance.findById(edgeNew).lean();
  check('bachi hui photo par thappa NAHI laga', !aNew.checkInMeta.selfieDeletedAt);

  // ── C. Points ka raasta — late-chhoot ud to nahi gayi ─────────────────────
  console.log('\nC. Late-chhoot (sabse bada khatra)');
  const recOld = await Attendance.findById(old1).lean();
  check('isSelfieCheckIn() abhi bhi TRUE hai', isSelfieCheckIn(recOld) === true);
  check('…yaani us din ki late-chhoot bachi hui hai', isSelfieCheckIn(recOld) === isSelfieCheckIn({ checkInMeta: { selfieKey: 'x' } }));

  // ── D. Dobara chalane par kuch na ho ──────────────────────────────────────
  console.log('\nD. Dobara chalao — kuch na badle');
  const askedBefore = asked.length;
  const r2 = await pruneOldSelfies(NOW, { deleteSelfie: fakeDelete });
  check('ab kuch mitane ko hai hi nahi', r2.deleted === 0, `deleted: ${r2.deleted}`);
  check('S3 ko dobara tang nahi kiya', asked.length === askedBefore, `${askedBefore} → ${asked.length}`);

  // ── E. S3 mana kar de to thappa NAHI lagna chahiye, aur chup bhi na rahe ──
  console.log('\nE. S3 ne mana kar diya (network/IAM) — jhootha thappa na lage, aur shor mache');
  const stubborn = await mkDay(380, { inKey: 'attendance/2025/11/zzz.jpg' });
  refuse.add('attendance/2025/11/zzz.jpg');
  // Ab ye THROW karta hai jab tick me ek bhi photo na miti ho — warna scheduler
  // `selfiePrune: 'ok'` kehta rehta aur IAM ki kami saal bhar chhupi rehti.
  let blewUp = null;
  try { await pruneOldSelfies(NOW, { deleteSelfie: fakeDelete }); } catch (e) { blewUp = e; }
  const s1 = await Attendance.findById(stubborn).lean();
  check('photo bucket me hi hai', bucket.has('attendance/2025/11/zzz.jpg'));
  check('thappa NAHI laga (page jhooth nahi bolega)', !s1.checkInMeta.selfieDeletedAt);
  check('job ne SHOR machaya (scheduler ko dikhega)', !!blewUp, blewUp?.message);
  check('…message me s3:DeleteObject ka ishaara hai', /DeleteObject/.test(blewUp?.message || ''));
  // …aur agli baar S3 maan jaye to kaam ho jaye
  refuse.delete('attendance/2025/11/zzz.jpg');
  const r4 = await pruneOldSelfies(NOW, { deleteSelfie: fakeDelete });
  const s2 = await Attendance.findById(stubborn).lean();
  check('agle tick par dobara koshish hui aur ban gayi', r4.deleted === 1 && !!s2.checkInMeta.selfieDeletedAt);

  // ── E2. Aadha kaam ho gaya to SHOR NAHI machna chahiye ────────────────────
  // Ek photo ka atak jaana aam baat hai; agle tick par apne aap ho jaata hai. Us par
  // scheduler ko fail batana matlab roz ki jhoothi ghanti.
  console.log('\nE2. Ek chali, ek atki — job girni NAHI chahiye');
  const okOne = await mkDay(395, { inKey: 'attendance/2025/11/ok1.jpg' });
  await mkDay(396, { inKey: 'attendance/2025/11/bad1.jpg' });
  refuse.add('attendance/2025/11/bad1.jpg');
  let mixed = null; let mixErr = null;
  try { mixed = await pruneOldSelfies(NOW, { deleteSelfie: fakeDelete }); } catch (e) { mixErr = e; }
  check('throw NAHI hua', !mixErr, mixErr?.message);
  check('ek miti, ek atki', mixed?.deleted === 1 && mixed?.failed === 1, JSON.stringify({ deleted: mixed?.deleted, failed: mixed?.failed }));
  check('jo chali usi par thappa laga', !!(await Attendance.findById(okOne).lean()).checkInMeta.selfieDeletedAt);
  check('atki hui bucket me hi hai', bucket.has('attendance/2025/11/bad1.jpg'));
  refuse.delete('attendance/2025/11/bad1.jpg');
  await pruneOldSelfies(NOW, { deleteSelfie: fakeDelete }); // saaf kar do, aage ke section ke liye

  // ── F. Bucket set hi nahi (local dev) — kuch mat chhedo ───────────────────
  console.log('\nF. Bucket configure hi nahi hai');
  const saved = process.env.CHAT_MEDIA_BUCKET;
  process.env.CHAT_MEDIA_BUCKET = '';
  const old3 = await mkDay(390, { inKey: 'attendance/2025/11/off.jpg' });
  const r5 = await pruneOldSelfies(NOW, { deleteSelfie: fakeDelete });
  const o3 = await Attendance.findById(old3).lean();
  check('job chup-chaap wapas aa gayi', r5.off === true);
  check('koi thappa nahi laga', !o3.checkInMeta.selfieDeletedAt);
  process.env.CHAT_MEDIA_BUCKET = saved;

  // ── G. Jiski selfie hai hi nahi, uspar kuch na ho ─────────────────────────
  console.log('\nG. Bina selfie wala purana din');
  const ns = await Attendance.findById(noSelfie).lean();
  check('uska meta chhua tak nahi gaya', !ns.checkInMeta?.selfieDeletedAt && !ns.checkOutMeta?.selfieDeletedAt);

  console.log(`\n${failures ? `❌ ${failures} check fail` : '✅ saare check pass'}\n`);
  await disconnectDB();
  process.exit(failures ? 1 : 0);
}

main().catch(async (e) => { console.error(e); await disconnectDB(); process.exit(1); });
