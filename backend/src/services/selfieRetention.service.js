/**
 * SELFIE KI UMAR — saal bhar baad photo S3 se khud hat jaati hai.
 *
 * Owner ka faisla (4 Dec 2026): "image jis din click karke selfie lagai gai hai us din se
 * 1 saal baad apne aap S3 se delete ho jae taki AWS S3 faltu me bhare na… data to already
 * database me save ho jata hai… aur coordinates show ho taaki hamesha exact location pata
 * chal jaye ki us user ne us din kahan se selfie lagai thi."
 *
 * YAANI: PHOTO JAATI HAI, RECORD NAHI. Attendance ki row — din, waqt, lat/lng, accuracy,
 * aur `selfieKey` — sab waisa ka waisa rehta hai. Sirf S3 ka object mitta hai aur row par
 * ek thappa (`selfieDeletedAt`) lag jaata hai. Page phir bhi kehta hai "us din selfie se
 * lagayi thi", batata hai ki photo kitne din pehle hati, aur coordinates + Maps ka link
 * hamesha ki tarah dikhata hai.
 *
 * `selfieKey` KABHI null NAHI hota — wajah Attendance model me poori likhi hai (use
 * mitane par us din ki late-chhoot ud jaati aur points chupchap badal jaate).
 *
 * KYUN S3 KA APNA LIFECYCLE RULE NAHI:
 * AWS khud 365 din baad object mita sakta hai, bina ek line code ke. Par tab DATABASE KO
 * PATA HI NAHI CHALTA ki photo gayi — page "kitne din pehle delete hui" nahi bata sakta,
 * aur button khol kar dekhne par AWS ka kachcha 404 milta. Owner ne saaf kaha tha ki ye
 * baat dikhni chahiye, isliye mitana humare haath me hai aur har mitayi hui photo ka
 * thappa record par hai. (Lifecycle rule ko iske SAATH rakha ja sakta hai — ek doosri
 * jaali ke taur par — par wo is job ki jagah nahi le sakta.)
 *
 * S3 jawab na de to row par thappa LAGTA HI NAHI — agle tick par dobara koshish hogi.
 * Jhootha thappa sabse bura nateeja hota: page kehta "photo delete ho chuki hai" aur
 * photo bucket me padi rehti, paisa bhi lagta aur jhooth bhi.
 */
import { Attendance } from '../models/Attendance.js';
import { attendanceSelfieConfigured, deleteSelfie as realDeleteSelfie } from '../lib/attendanceMedia.js';

/** Owner ka niyam: ek saal. Din me gina hai taaki leap year apne aap sambhal jaye. */
export const SELFIE_RETENTION_DAYS = 365;

/**
 * Ek tick me itni hi row. Scheduler har kuchh minute chalta hai, to peechhe ka bojh apne
 * aap kat jaata hai; par pehli baar chalne par saal bhar ka dher ek saath mil sakta hai
 * aur Lambda ke 29 second me utne S3 call nahi samate. Chhote jhundon me chalega.
 */
const BATCH = 100;

/**
 * Ek din ki shuruaat (company ke hisaab se nahi, UTC se) — `date` field isi tarah likha
 * jaata hai, to tulna bhi usi tarah honi chahiye.
 */
function cutoffDate(now, days) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/**
 * Jin dino ki selfie ki umar poori ho gayi, unki photo S3 se hatao.
 *
 * Har tick par sasta: ek indexed query (`date` par index hai) jo aam taur par khaali
 * aati hai.
 *
 * @param {Date} [now] - test ke liye; na do to abhi ka waqt.
 * @param {{ deleteSelfie?: Function }} [deps] - test ke liye nakli S3. Asli chalne par
 *        kabhi nahi diya jaata. Inject isliye zaroori hai ki ESM ka export badla nahi ja
 *        sakta, aur asli S3 par test chalana na dohraya ja sakta hai na surakshit hai.
 */
export async function pruneOldSelfies(now = new Date(), deps = {}) {
  const deleteSelfie = deps.deleteSelfie || realDeleteSelfie;
  // Bucket set hi nahi (local dev, ya AWS par var bhoolna) — to mitana bhi nahi hai aur
  // thappa lagana bhi nahi. Thappa laga diya hota to photo baad me bucket se jodne par
  // bhi page use "mit chuki" kehta rehta.
  if (!attendanceSelfieConfigured()) return { off: true, deleted: 0, stamped: 0 };

  const cutoff = cutoffDate(now, SELFIE_RETENTION_DAYS);

  // Jis row par selfie hai AUR abhi tak thappa nahi laga. `$ne: null` nahi — jin purani
  // rows me ye field hai hi nahi, unke liye `$exists: false` bhi chahiye, aur `$in`
  // dono ko ek saath pakad leta hai.
  const rows = await Attendance.find({
    date: { $lt: cutoff },
    $or: [
      { 'checkInMeta.selfieKey': { $exists: true, $nin: [null, ''] }, 'checkInMeta.selfieDeletedAt': { $in: [null, undefined] } },
      { 'checkOutMeta.selfieKey': { $exists: true, $nin: [null, ''] }, 'checkOutMeta.selfieDeletedAt': { $in: [null, undefined] } },
    ],
  })
    .sort({ date: 1 }) // sabse purani pehle
    .limit(BATCH)
    .select('date checkInMeta checkOutMeta');

  if (!rows.length) return { off: false, deleted: 0, stamped: 0, cutoff };

  let deleted = 0;
  let stamped = 0;
  let failed = 0;

  for (const row of rows) {
    const set = {};

    for (const side of ['checkInMeta', 'checkOutMeta']) {
      const meta = row[side];
      if (!meta?.selfieKey || meta.selfieDeletedAt) continue;
      // eslint-disable-next-line no-await-in-loop
      const ok = await deleteSelfie(meta.selfieKey);
      if (ok) { deleted += 1; set[`${side}.selfieDeletedAt`] = now; } else { failed += 1; }
    }

    // Thappa SIRF un taraf lagta hai jahan S3 ne haami bhari. Ek taraf fail ho to doosri
    // taraf ka thappa phir bhi lag jaata hai, aur fail wali agle tick par dobara aayegi.
    if (Object.keys(set).length) {
      // `updateOne` jaan-bujh kar, `row.save()` nahi: save poora document likhta hai, aur
      // ye job usi row ko chhu raha hota hai jise koi leadership us waqt edit kar rahi ho
      // sakti hai (time correction, late excuse). Sirf apne do khaane likhna surakshit hai.
      // eslint-disable-next-line no-await-in-loop
      await Attendance.updateOne({ _id: row._id }, { $set: set });
      stamped += 1;
    }
  }

  if (deleted || failed) {
    console.log(`selfie retention: ${deleted} photo mitayi, ${stamped} row par thappa, ${failed} fail (cutoff ${cutoff.toISOString().slice(0, 10)})`);
  }

  // EK BHI NAHI MITI AUR S3 NE SAB PAR MANA KIYA — ye tick poora bekaar gaya, aur CHUP
  // REHNA yahan sabse khatarnaak nateeja hai.
  //
  // Wajah: `deleteSelfie` jaan-bujh kar throw nahi karta (jhootha thappa na lag jaye),
  // isliye IAM me `s3:DeleteObject` na ho — jo iss app ka PEHLA delete hai, pehle sirf
  // upload aur read hota tha — to har tick chalti rahegi, kuch nahi mitayegi, aur
  // scheduler roz `selfiePrune: 'ok'` kehta rahega. Kisi ko saal bhar pata hi nahi
  // chalta, kyunki page bhi "photo maujood hai" hi dikhata rehta.
  //
  // Throw karne se `runScheduledJobs` ka Promise.allSettled ise fail ginta hai aur
  // CloudWatch me har tick par saaf dikhta hai. allSettled hai, isliye ye baaki 9 job
  // me se kisi ko nahi girata.
  //
  // Aadha-adhoora fail par SHOR NAHI machate: ek photo ka atak jaana aam baat hai aur
  // agle tick par apne aap dobara koshish ho jaati hai.
  if (!deleted && failed) {
    throw new Error(`S3 ne saari ${failed} selfie delete mana kar di — IAM par s3:DeleteObject dekho`);
  }

  return { off: false, deleted, stamped, failed, cutoff, scanned: rows.length };
}
