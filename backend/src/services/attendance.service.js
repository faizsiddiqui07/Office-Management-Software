import { Attendance } from '../models/Attendance.js';
import { Setting } from '../models/Setting.js';
import { User } from '../models/User.js';
import { can } from '../lib/permissions.js';
import { haversineMeters } from '../lib/geo.js';
import { holidayYMDSet } from './holiday.service.js';
import { buildAttendanceDays } from './attendanceDays.service.js';
import { isBirthdayYMD } from '../lib/birthday.js';
import { isOffDaySync } from '../lib/offDay.js';
import { readSelfieToken, selfieExists, signSelfieUpload, signSelfieView, attendanceSelfieConfigured } from '../lib/attendanceMedia.js';
import {
  companyTzMidnight,
  companyDayFromYMD,
  companyDayInstantAt,
  dayOfWeekInTz,
  ymdInTz,
  dayInWords,
  computeWork,
} from '../lib/time.js';
import { alertRecordChange, hm, changed } from '../lib/recordAlert.js';
import { judgeCheckIn, penaltyRungs, lateMarksAt, isSelfieCheckIn } from '../lib/lateLadder.js';
import { effectiveSchedule, userWeekendDays, workWindowClosed } from '../lib/schedule.js';
import { splitByJoining, periodStartFor, joinedYMD } from '../lib/joining.js';
import { onCheckIn, onCheckOut, recomputeUserMonthOvertime, reconcileLatePenalty, reconcileLateFromRecord, clearAbsencePenalty, markStreaksStale, liveStreakFor } from './bonus.service.js';
import { STREAK_LEN } from '../lib/streakDay.js';

function httpError(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/**
 * Is `dateYMD` a day this person can't be "late" on — a company holiday, one of their
 * own weekend/off-days (Sunday for most), or their birthday? On such a day coming in is
 * voluntary, so it's recorded PRESENT and never draws the late-arrival penalty. The user
 * doc must carry `dateOfBirth` for the birthday check; anything without it just skips it.
 */
export async function isOffDayFor(user, dateYMD, settings) {
  if ((await holidayYMDSet(dateYMD, dateYMD)).has(dateYMD)) return true;
  if (userWeekendDays(user, settings).includes(dayOfWeekInTz(companyDayFromYMD(dateYMD)))) return true;
  const dob = user?.dateOfBirth || '';
  if (dob.length >= 10 && dob.slice(5, 10) === dateYMD.slice(5, 10)) return true; // same month-day, any year
  return false;
}

/**
 * Enforces the office geo-fence (strict) when GPS attendance is enabled.
 * Returns the location bits to store in the attendance meta, or throws when the
 * user is outside the allowed radius / hasn't shared their location.
 */
function verifyGeofence(gps, coords) {
  const enabled = gps?.enabled && gps.latitude != null && gps.longitude != null;
  const hasCoords = coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lng);
  if (!enabled) {
    return hasCoords ? { lat: coords.lat, lng: coords.lng } : {};
  }
  if (!hasCoords) {
    throw httpError(400, 'LOCATION_REQUIRED', 'Location access is required for attendance. Please allow location and try again.');
  }
  const distance = haversineMeters(coords.lat, coords.lng, gps.latitude, gps.longitude);
  const radius = gps.radiusMeters || 200;
  if (distance > radius) {
    throw httpError(403, 'OUTSIDE_OFFICE', `You're about ${distance}m from the office (allowed ${radius}m). Attendance can only be marked at the office.`);
  }
  return { lat: coords.lat, lng: coords.lng, distance };
}

/** Keep only a sane reason payload (category + short note). */
function cleanLateReason(lateReason) {
  if (!lateReason || typeof lateReason !== 'object') return null;
  const category = String(lateReason.category || '').trim().slice(0, 40);
  const note = String(lateReason.note || '').trim().slice(0, 300);
  if (!category && !note) return null;
  return { category, note };
}

/**
 * Selfie ki parchi jaanchо aur photo sach me chadhi hai ya nahi, ye dekho.
 *
 * Do alag jaanchein, dono zaroori:
 *   1. parchi sahi ho AUR ISI bande ki ho — warna koi apni parchi se doosre ke naam par
 *      photo laga sakta tha
 *   2. us key par S3 par sach me kuch pada ho — warna token to bana lete par photo chadhai
 *      hi nahi, aur record me ek aisa pata likh jaata jo kabhi khulta hi nahi
 *
 * Selfie na bheji ho to `null` — tab purana (office wala) raasta chalta hai.
 */
async function verifySelfie(user, selfieToken) {
  if (!selfieToken) return null;
  const parsed = readSelfieToken(selfieToken, user._id);
  if (!parsed) throw httpError(400, 'SELFIE_INVALID', 'That photo link has expired. Please take the selfie again.');
  const head = await selfieExists(parsed.key);
  if (!head) throw httpError(400, 'SELFIE_MISSING', 'The photo did not finish uploading. Please try again.');
  return parsed;
}

/**
 * Selfie wale check-in/out ka geo-meta.
 *
 * Office ka geo-fence yahan JAAN-BUJH KAR nahi lagta: iska poora maqsad hi ye hai ki site
 * par gaya banda — jo office se kai kilometre door hai — attendance laga sake. Jo location
 * phone ne di wo waise hi likh di jaati hai (accuracy ke saath), taaki baad me dekha ja
 * sake. Yahan `distance` nahi hota, kyunki kis cheez se doori? Site ki koi list hai hi
 * nahi — owner ka faisla, jaan-bujh kar saral rakha gaya.
 */
function selfieGeoMeta(coords) {
  if (!coords || !Number.isFinite(coords.lat) || !Number.isFinite(coords.lng)) return {};
  const out = { lat: coords.lat, lng: coords.lng };
  if (Number.isFinite(coords.accuracy)) out.accuracy = Math.round(coords.accuracy);
  return out;
}

export async function checkIn(user, meta, coords, lateReason, { selfieToken = '' } = {}) {
  const now = new Date();
  const day = companyTzMidnight(now);
  const settings = await Setting.getSingleton();

  const existing = await Attendance.findOne({ user: user._id, date: day });
  if (existing && existing.checkInAt) {
    throw httpError(409, 'ALREADY_CHECKED_IN', 'You have already checked in today');
  }
  // A work-from-home day is already recorded as worked — there is nothing to clock, and
  // checking in would overwrite the WFH marker with PRESENT and lose the day.
  if (existing && existing.status === 'WFH') {
    throw httpError(409, 'WFH_DAY', 'You’re working from home today — your attendance is already marked, no check-in needed.');
  }
  // A FULL-day approved leave already accounts for the day: the balance is spent and the
  // request is approved. Checking in would flip the marker to PRESENT while the balance
  // stays charged — the day counted twice, with nothing on screen saying so. A HALF-day
  // leave is the opposite: the person is expected to work the other half, so they MAY
  // check in — handled below, keeping the half-day flag and skipping the late penalty.
  if (existing && existing.status === 'ON_LEAVE' && !existing.halfDayLeave) {
    throw httpError(409, 'ON_LEAVE', 'You’re on approved leave today. If you actually came in, ask for the leave to be cancelled first.');
  }

  const selfie = await verifySelfie(user, selfieToken);
  // Selfie wala raasta office ke geo-fence se nahi guzarta — banda site par hai, office me
  // nahi. Baaki sab (record, status, points, overtime) bilkul wahi rehta hai.
  const geoMeta = selfie ? selfieGeoMeta(coords) : verifyGeofence(settings.gpsAttendance, coords);
  const sched = effectiveSchedule(user, settings); // part-time uses its own hours
  const ymd = ymdInTz(day);
  // A day this person can't be "late" on — company holiday, their own weekend/off-day,
  // their birthday — is recorded PRESENT with no late penalty. Their overtime still
  // counts on check-out. A half-day leave goes through the ladder, which knows which half
  // is owed: the worked AFTERNOON is judged from the shift midpoint (from the ladder's
  // floor), and the worked MORNING like any other morning (from
  // MORNING_HALF_LATE_FLOOR_YMD — before that it could never be late).
  // (findOneAndUpdate's $set does not touch halfDayLeave, so a half-day leave stays
  // flagged and charged 0.5.)
  const offDay = await isOffDayFor(user, ymd, settings);
  // Site par late nahi lagti — owner ka niyam. Iska control ye hai ki selfie wala check-in
  // attendance table me saaf dikhta hai (meta me selfieKey hone se), taaki bina penalty ke
  // bhi nazar bani rahe.
  const late = (offDay || selfie) ? { rungs: 0, afternoon: false } : judgeCheckIn(now, day, existing, sched);
  const isLate = late.rungs > 0;
  const status = isLate ? 'LATE' : 'PRESENT';
  const reason = isLate ? cleanLateReason(lateReason) : null; // reason only meaningful when late

  // Nishaan abhi hi lag jaata hai (Attendance.js ka `offDayWork` dekho): is din ka
  // overtime baad me kitni baar bhi dobara gina jaye, wo aaj ke calendar se nahi, is
  // nishaan se tay hoga — taaki mahino baad kisi ka weekly off badalne par uska guzra
  // hua mahina chupchaap na badal jaye.
  const set = { checkInAt: now, status, offDayWork: offDay, checkInMeta: { ...meta, ...geoMeta, ...(selfie ? { selfieKey: selfie.key } : {}) } };
  const update = reason ? { $set: { ...set, lateReason: reason } } : { $set: set, $unset: { lateReason: '' } };

  const record = await Attendance.findOneAndUpdate(
    { user: user._id, date: day },
    update,
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  // Bonus (best-effort): a late arrival is penalised, and that is ALL this writes. The
  // punctual streak is not touched here — the nightly scan owns the award, and the card
  // reads today live off this very record (bonus.service.liveStreakFor). The old wording
  // here ("an on-time one may extend a streak") sent people looking for a write that has
  // never existed.
  try { await onCheckIn(user, ymdInTz(day), late); } catch (e) { console.error('bonus check-in hook failed', e?.message); }
  return record;
}

/**
 * Leadership sets/edits a user's check-in and/or check-out for a given day —
 * for any date, past or present. Recomputes late/worked/overtime against that
 * user's effective schedule. Both times blank clears the record (→ absent).
 *
 * `actor` is who is doing it, and it is only used to TELL the employee what changed on
 * their own day (owner's rule, 19 Nov 2026 — see lib/recordAlert.js). It is optional and
 * trailing on purpose: this function never needed an actor for its own logic, and the
 * two test scripts that drive it (test-late-ladder, test-selfie-late-exempt) call it with
 * four arguments. Without it the change still happens, just silently.
 */
export async function setAttendanceRecord(userId, dateYMD, checkIn, checkOut, actor = null) {
  const user = await User.findById(userId).select('employmentType schedule dateOfBirth');
  if (!user) throw httpError(404, 'NOT_FOUND', 'User not found');
  const settings = await Setting.getSingleton();
  const sched = effectiveSchedule(user, settings);
  const day = companyDayFromYMD(dateYMD);
  // Same working-day rule as self check-in: a holiday / this person's weekend / their
  // birthday is never "late", so a time typed in on such a day records PRESENT, not LATE.
  const offDay = await isOffDayFor(user, dateYMD, settings);

  let record = await Attendance.findOne({ user: userId, date: day });
  // Snapshot BEFORE anything is touched — `record` is mutated in place below, so the old
  // times are gone by the time we want to say "18:40 → 18:00". null = there was no day here.
  const was = record ? { in: hm(record.checkInAt), out: hm(record.checkOutAt), status: record.status } : null;

  if (record && record.status === 'ON_LEAVE') {
    throw httpError(409, 'ON_LEAVE', 'This day is marked on leave — cancel the leave first to edit attendance');
  }
  // A day the person REQUESTED for themselves is owned by that request, so it is undone
  // there rather than typed over here. A day the OFFICE declared is different: somebody
  // may have come in anyway, and this is the only way to record that they did.
  if (record && record.status === 'WFH' && !record.wfhOfficeWide) {
    throw httpError(409, 'WFH_DAY', 'This day is marked work from home — cancel the work-from-home day first to edit attendance');
  }

  // No times → clear the day (becomes absent).
  if (!checkIn && !checkOut) {
    if (record) await record.deleteOne();
    // The day earns nothing now, so any overtime points for it go too.
    try { await onCheckOut(user, dateYMD, 0); } catch (e) { console.error('bonus hook (attendance clear) failed', e?.message); }
    // A cleared day is an unexplained absence again, which BREAKS any run that counted it.
    try { await markStreaksStale(); } catch (e) { console.error('bonus hook (streak stale, clear) failed', e?.message); }
    // The day just became an absence on their sheet (and a −1 with it). `was` null means
    // the day was already empty, so nothing changed and nothing is sent.
    await alertRecordChange({
      subject: userId,
      actor,
      type: 'ATTENDANCE_CHANGED',
      title: 'Attendance cleared',
      lead: `Your attendance for ${dayInWords(dateYMD)} was cleared`,
      changes: was ? [`the day was ${was.in}–${was.out}`] : [],
      link: '/attendance',
    });
    return { cleared: true, dateYMD };
  }

  if (!record) record = new Attendance({ user: userId, date: day });
  // Real times are being recorded, so this is no longer the office's declared day —
  // clearing the flag also stops "undo the WFH day" from deleting what was just typed in.
  record.wfhOfficeWide = false;

  if (checkIn) {
    const inAt = companyDayInstantAt(day, checkIn);
    record.checkInAt = inAt;
    // The ladder decides late the same way a self check-in would — including a half-day
    // leave's worked half (morning: never late; afternoon: due at the midpoint), and
    // including the selfie exemption, so typing a time on a site day doesn't invent a
    // late the check-in itself would never have written.
    const exempt = offDay || isSelfieCheckIn(record);
    record.status = !exempt && judgeCheckIn(inAt, day, record, sched).rungs > 0 ? 'LATE' : 'PRESENT';
  } else {
    record.checkInAt = null;
    record.status = 'ABSENT';
  }
  record.checkOutAt = checkOut ? companyDayInstantAt(day, checkOut) : null;
  // Leadership kisi bhi purane din ki entry bana/badal sakti hai, isliye nishaan yahan bhi
  // lagta hai — warna us din ka overtime agli hi recompute par purane niyam par chala jata.
  record.offDayWork = offDay;

  if (record.checkInAt && record.checkOutAt) {
    const { workedMinutes, overtimeMinutes } = computeWork(record.checkInAt, record.checkOutAt, day, sched.workEnd, sched.overtimeAfterMinutes, offDay);
    record.workedMinutes = workedMinutes;
    record.overtimeMinutes = overtimeMinutes;
  } else {
    record.workedMinutes = 0;
    record.overtimeMinutes = 0;
  }

  await record.save();
  // The day's overtime just changed, so the points that were awarded for it have to
  // change with it — otherwise an inflated award from the original check-out stands
  // even after the time is corrected. onCheckOut rewrites (or clears) that day's entry.
  try { await onCheckOut(user, dateYMD, record.overtimeMinutes || 0); } catch (e) { console.error('bonus hook (attendance edit) failed', e?.message); }
  // A corrected day that now has a check-in is no longer an absence — drop the daily
  // scan's absent penalty for it (it wouldn't self-heal: the watermark has moved on).
  if (record.checkInAt) {
    try { await clearAbsencePenalty(userId, dateYMD); } catch (e) { console.error('bonus hook (clear absence) failed', e?.message); }
  }
  // Late penalty must match the corrected day: a leadership-typed LATE now draws the same
  // penalty a self check-in would (so nobody dodges it by having leadership record it),
  // and a day corrected to on-time / absent loses the old one. Excused days never draw it.
  try { await reconcileLatePenalty(userId, dateYMD, penaltyRungs(record, day, sched)); } catch (e) { console.error('bonus hook (late reconcile) failed', e?.message); }
  // The punctual-streak chain cannot self-heal either: the scan judged this day once and
  // will never look at it again, so a day typed in (or corrected) after the fact leaves the
  // run short for good. Mark it; the scheduler re-walks within minutes.
  try { await markStreaksStale(); } catch (e) { console.error('bonus hook (streak stale, edit) failed', e?.message); }

  // Now tell the person whose day it is. Last, so everything the message implies (the
  // recomputed late penalty, the overtime) has already been written. The entity tag is the
  // attendance row, so a second edit to the SAME day replaces the first on their phone
  // instead of stacking two half-stories.
  const now = { in: hm(record.checkInAt), out: hm(record.checkOutAt), status: record.status };
  await alertRecordChange({
    subject: userId,
    actor,
    type: 'ATTENDANCE_CHANGED',
    title: was ? 'Attendance changed' : 'Attendance recorded',
    lead: `Your attendance for ${dayInWords(dateYMD)} was ${was ? 'changed' : 'recorded'}`,
    changes: was
      ? [
        changed('check-in', was.in, now.in),
        changed('check-out', was.out, now.out),
        // Worth its own line: this is the part that costs points.
        was.status !== now.status ? `day now ${String(now.status).replace(/_/g, ' ').toLowerCase()}` : '',
      ]
      : [`check-in ${now.in}`, `check-out ${now.out}`],
    link: '/attendance',
    entityType: 'Attendance',
    entityId: record._id,
  });
  return record.toJSON();
}

/** Leadership marks a LATE record as excused (on-duty) — or un-excuses it. */
export async function excuseLate(approver, attendanceId, excused) {
  const record = await Attendance.findById(attendanceId);
  if (!record) throw httpError(404, 'NOT_FOUND', 'Attendance record not found');
  const wasExcused = !!record.excused;
  record.excused = excused !== false;
  record.excusedBy = record.excused ? approver._id : null;
  record.excusedAt = record.excused ? new Date() : null;
  await record.save();
  // On-duty (excused) means it no longer counts as late anywhere else — so take the
  // late-arrival minus back too (and put it back, at its full rung count, if it's being
  // un-excused).
  try { await reconcileLateFromRecord(record.user, ymdInTz(record.date)); } catch (e) { console.error('bonus hook (excuse) failed', e?.message); }
  // …and the streak too. An unexcused late RESETS the run, so a day excused after the scan
  // has judged it leaves a chain broken on paper that was never broken in fact.
  try { await markStreaksStale(); } catch (e) { console.error('bonus hook (streak stale, excuse) failed', e?.message); }

  // Their late just stopped (or started) costing them points — that is their business.
  // An "excuse" on an already-excused row changes nothing, so `changes` is empty and
  // nothing is sent (the toggle in the UI can be pressed twice).
  const ymd = ymdInTz(record.date);
  await alertRecordChange({
    subject: record.user,
    actor: approver,
    type: 'ATTENDANCE_CHANGED',
    title: record.excused ? 'Late marked On duty' : 'On duty removed',
    lead: `Your late arrival for ${dayInWords(ymd)} is ${record.excused ? 'now' : 'no longer'} On duty`,
    changes: wasExcused === record.excused
      ? []
      : [record.excused ? 'it no longer counts against you' : 'the late counts again'],
    link: '/attendance',
    entityType: 'Attendance',
    entityId: record._id,
  });
  return record;
}

export async function checkOut(user, meta, coords, { selfieToken = '' } = {}) {
  const now = new Date();
  const day = companyTzMidnight(now);

  const record = await Attendance.findOne({ user: user._id, date: day });
  if (!record || !record.checkInAt) {
    throw httpError(409, 'NOT_CHECKED_IN', 'You need to check in before checking out');
  }
  if (record.checkOutAt) {
    throw httpError(409, 'ALREADY_CHECKED_OUT', 'You have already checked out today');
  }

  const settings = await Setting.getSingleton();

  // Cool-down guard: a slow phone can make someone tap again after checking in — by
  // then the same button reads "Check out" — and they'd check themselves straight out.
  // The UI hides this behind a countdown; enforce it here too so a stale screen,
  // a queued tap or a direct call can't slip through.
  const cooldownMin = settings.checkOutCooldownMinutes ?? 30;
  if (cooldownMin > 0) {
    const remainMs = cooldownMin * 60000 - (now.getTime() - new Date(record.checkInAt).getTime());
    if (remainMs > 0) {
      const mins = Math.ceil(remainMs / 60000);
      throw httpError(
        409,
        'CHECKOUT_TOO_SOON',
        `You can check out in ${mins} minute${mins > 1 ? 's' : ''} — this guard stops accidental check-outs right after checking in.`,
      );
    }
  }

  const selfie = await verifySelfie(user, selfieToken);
  const geoMeta = selfie ? selfieGeoMeta(coords) : verifyGeofence(settings.gpsAttendance, coords);
  const sched = effectiveSchedule(user, settings); // part-time overtime counts past its own end
  // Nishaan check-in par lag chuka hota hai; yahan dobara nikaal kar likhte hain taaki jo
  // row is feature se PEHLE bani thi wo bhi theek ho jaye. Check-out usi din hota hai, to
  // calendar wahi hai — dobara poochhne se jawab badalta nahi, bas purani row sudhar jaati hai.
  const offDay = await isOffDayFor(user, ymdInTz(day), settings);
  const { workedMinutes, overtimeMinutes } = computeWork(record.checkInAt, now, day, sched.workEnd, sched.overtimeAfterMinutes, offDay);

  record.checkOutAt = now;
  record.checkOutMeta = { ...meta, ...geoMeta, ...(selfie ? { selfieKey: selfie.key } : {}) };
  record.offDayWork = offDay;
  record.workedMinutes = workedMinutes;
  record.overtimeMinutes = overtimeMinutes;
  await record.save();

  // The day's overtime lives on the attendance record above and nowhere else. There
  // used to be a running total kept on LeaveBalance as well, but only this path ever
  // added to it — a correction, a leadership edit or a cleared day changed the day
  // without touching the total, so the two drifted apart for good. Anything that wants
  // a period's overtime now sums the records (see dossier.service.js), which can't go
  // stale. (It also stopped this upsert from creating a balance on the full annual
  // quota, ignoring the pro-rata a mid-year joiner is due.)

  // Bonus (best-effort): reward each full hour of overtime.
  try { await onCheckOut(user, ymdInTz(day), overtimeMinutes); } catch (e) { console.error('bonus check-out hook failed', e?.message); }

  return record;
}

/**
 * Re-derive stored overtime on EVERY completed attendance record, then rebuild the bonus
 * overtime points for each affected user-month. Run after the overtime buffer (or workEnd)
 * changes, so every place overtime is shown — reports, dashboard, My Summary, Rewards —
 * reflects the new rule without waiting for the next check-out. workedMinutes is untouched
 * (the buffer only moves the overtime threshold). Each person's OWN shift end is used.
 */
export async function recomputeAllOvertime({ userId = null } = {}) {
  const settings = await Setting.getSingleton();
  const users = await User.find(userId ? { _id: userId } : {}).select('schedule employmentType');
  const byUser = new Map(users.map((u) => [String(u._id), u]));
  const recFilter = { checkInAt: { $ne: null }, checkOutAt: { $ne: null } };
  if (userId) recFilter.user = userId;
  const recs = await Attendance.find(recFilter).select('user date checkInAt checkOutAt overtimeMinutes offDayWork');
  const ops = [];
  const months = new Set(); // `${userId}|YYYY-MM`
  for (const r of recs) {
    // Each person's OWN shift end + their OWN overtime buffer (or the office default).
    const sched = effectiveSchedule(byUser.get(String(r.user)) || {}, settings);
    // Off-day ka faisla ROW ke nishaan se — aaj ke calendar se NAHI. Ye function khud-ba-khud
    // chalta hai (Settings me shift end badlo, ya kisi ka schedule edit karo) aur poore
    // itihaas par loop karta hai; calendar se dobara poochhne par mahino purana mahina
    // chupchaap badal jata. Faayda ye bhi hai ki yahan na holiday query chahiye na DOB.
    const { overtimeMinutes } = computeWork(r.checkInAt, r.checkOutAt, r.date, sched.workEnd, sched.overtimeAfterMinutes, r.offDayWork);
    const key = `${r.user}|${ymdInTz(r.date).slice(0, 7)}`;
    if (overtimeMinutes !== (r.overtimeMinutes || 0)) {
      ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: { overtimeMinutes } } } });
      months.add(key);
    } else if (overtimeMinutes > 0) {
      // Minute wahi hain, par us mahine ke POINTS phir bhi purane ho sakte hain: agar pichhla
      // run bulkWrite ke baad aur points wale loop se pehle mar gaya, to minute naye reh gaye
      // aur auto_ot purana — aur dobara chalane par koi diff na milne ki wajah se wo kabhi
      // theek hi nahi hota tha. Koi nightly scan bhi use nahi pakadta (runRebuild auto_ot ko
      // dekhta hi nahi tha, consolidateOvertime monthly key ko skip karta hai). Isliye jis
      // mahine me overtime hai usko hamesha dobara settle karo — recomputeMonthlyOvertime
      // delete-then-insert hai, to ye bilkul sasta aur surakshit hai.
      months.add(key);
    }
  }
  if (ops.length) await Attendance.bulkWrite(ops);
  for (const key of months) {
    const [uid, month] = key.split('|');
    // eslint-disable-next-line no-await-in-loop
    try { await recomputeUserMonthOvertime(uid, month); } catch (e) { console.error('overtime points recompute failed', uid, month, e?.message); }
  }
  return { records: ops.length, months: months.size };
}

/**
 * Ek din ke saare attendance rows par off-day ka nishaan DOBARA lagata hai.
 *
 * Nishaan (Attendance.offDayWork) check-in ke waqt lagta hai — us waqt ka calendar dekh kar.
 * Par ek din BAAD ME bhi chhutti ban sakta hai: emergency holiday 14 din peechhe tak declare
 * ho sakta hai, aur wapas bhi liya ja sakta hai. Aise waqt us din ke row pehle se bane hote
 * hain aur unka nishaan purana pad jaata hai — holiday declare hone ke bawajood un logon ko
 * poore din ka overtime nahi milta (ya undo ke baad galat milta rehta).
 *
 * Isliye jab bhi kisi din ka chhutti-pan badle, ye chalao — aur uske BAAD rebuild/recompute,
 * taaki wo naye nishaan padh sake.
 */
export async function restampOffDay(dateYMD) {
  const settings = await Setting.getSingleton();
  const day = companyDayFromYMD(dateYMD);
  const recs = await Attendance.find({ date: day }).select('user offDayWork');
  if (!recs.length) return { day: dateYMD, changed: 0 };
  const users = await User.find({ _id: { $in: recs.map((r) => r.user) } }).select('schedule dateOfBirth');
  const byUser = new Map(users.map((u) => [String(u._id), u]));
  const holidaySet = await holidayYMDSet(dateYMD, dateYMD);
  const ops = [];
  for (const r of recs) {
    const u = byUser.get(String(r.user));
    if (!u) continue;
    const offDay = isOffDaySync(u, dateYMD, settings, holidaySet);
    if (!!r.offDayWork === offDay) continue;
    ops.push({ updateOne: { filter: { _id: r._id }, update: { $set: { offDayWork: offDay } } } });
  }
  if (ops.length) await Attendance.bulkWrite(ops);
  return { day: dateYMD, changed: ops.length };
}

/** Payload for the live check-in/out card (own record + the day's work-window instants). */
export async function getTodayPayload(user) {
  const now = new Date();
  const day = companyTzMidnight(now);
  const settings = await Setting.getSingleton();
  const record = await Attendance.findOne({ user: user._id, date: day });
  const dateYMD = ymdInTz(day);
  const isHoliday = (await holidayYMDSet(dateYMD, dateYMD)).has(dateYMD);
  const sched = effectiveSchedule(user, settings); // part-time uses its own hours
  // The late ladder for THIS person TODAY: check in past k of these instants and the day
  // is k rungs late. Empty on a day they cannot be late (holiday, off-day, birthday, the
  // worked morning of a half-day). The card ticks against these, so what it warns —
  // "checking in now costs −2" — is what the server will write.
  const offDay = await isOffDayFor(user, dateYMD, settings);
  const lateMarks = offDay ? [] : lateMarksAt(day, record, sched).map((d) => d.toISOString());
  const lateArrivalPoints = settings.bonus?.enabled
    ? Math.abs(Number((settings.bonus.autoRules || []).find((r) => r.key === 'lateArrival')?.points) || 0)
    : 0;

  // The punctual streak as it stands this second — shown under the check-in button so
  // the effect of walking in on time (or late) is visible WHERE people check in, not
  // only on My Summary. Costs no extra query: today's record and off-day flag are
  // already in hand, which is the one case liveStreakFor can answer from memory.
  const streakRule = settings.bonus?.enabled
    ? (settings.bonus.autoRules || []).find((r) => r.key === 'punctualStreak')
    : null;
  const streakPoints = Math.abs(Number(streakRule?.points) || 0);
  const streak = streakPoints > 0
    ? { ...(await liveStreakFor(user, settings, { todayRecord: record, todayIsOffDay: offDay })), target: STREAK_LEN, points: streakPoints }
    : null;

  return {
    record: record ? record.toJSON() : null,
    serverNow: now.toISOString(),
    isHoliday,
    lateMarks,
    lateArrivalPoints,
    streak,
    afternoonHalf: !!(record?.halfDayLeave && record.halfDayPart === 'FIRST'),
    // Their own birthday: a day off for them alone. Checking in is welcome and is never
    // late; not coming in is never an absence and costs no points.
    isBirthday: isBirthdayYMD(user, dateYMD),
    // Aaj ka din is bande ke liye chhutti ka hai (holiday / uska weekly off / uska
    // janamdin) — yaani aaj aane par POORA waqt overtime ginega. Card ko ye seedha bheja
    // ja raha hai; client `isHoliday` + `isBirthday` + `weekendDays` jod kar wahi niyam
    // dobara na bana le, warna ek hi rule do jagah ho jayega aur ek din drift karega.
    isOffDay: offDay,
    // Today is a work-from-home day — the card shows "no check-in needed" instead of the
    // button. Sent explicitly so the client doesn't have to re-derive the rule.
    isWFH: record?.status === 'WFH',
    wfhOfficeWide: !!record?.wfhOfficeWide,
    employmentType: user.employmentType || 'FULL_TIME',
    workStartAt: companyDayInstantAt(day, sched.workStart).toISOString(),
    workEndAt: companyDayInstantAt(day, sched.workEnd).toISOString(),
    settings: {
      workStart: sched.workStart,
      workEnd: sched.workEnd,
      graceMinutes: sched.graceMinutes,
      timezone: settings.timezone,
      checkOutCooldownMinutes: settings.checkOutCooldownMinutes ?? 30,
      // How many minutes past the shift end overtime starts (office setting, or this
      // person's own override) — so the live ticker matches what check-out will score.
      overtimeAfterMinutes: sched.overtimeAfterMinutes ?? 0,
      // THIS person's non-working weekdays (0=Sun…6=Sat) — the office weekend, or a
      // part-timer's own off-days. Sent so the leave dialog can show the same day
      // count the server will actually deduct; it used to assume Sunday for everyone,
      // which quietly misstated the figure people commit to on the phone.
      weekendDays: userWeekendDays(user, settings),
    },
    gps: {
      enabled: !!(
        settings.gpsAttendance?.enabled &&
        settings.gpsAttendance?.latitude != null &&
        settings.gpsAttendance?.longitude != null
      ),
      radiusMeters: settings.gpsAttendance?.radiusMeters ?? 200,
    },
  };
}

export async function listAttendance(viewer, { userId, all, from, to, page = 1, limit = 31, fill = false }) {
  // `can(..., 'viewEveryone')`, hardcoded `canViewEveryone(role)` NAHI — wahi wajah jo
  // selfieUrl par likhi hai. Wo list purane role-naamon par bani thi (CEO, DIRECTOR,
  // ADMIN_MANAGER, MANAGER); is office ke role ab CEO_PRESIDENT / ADMIN_MANAGER_OFFICE /
  // EXECUTIVE_MANAGER hain, to wo HAR bande ke liye false lautati thi — chupchaap, bina
  // error ke. Nateeja: `all=true` wala CSV export giri hui shart ki wajah se sirf
  // maangne wale ki apni rows deta tha, aur leadership roster me hoti hi nahi, to file
  // KHAALI aati thi (naapa: 163 rows ki jagah 0).
  const everyone = can(viewer, 'viewEveryone');
  const filter = {};

  if (all && everyone) {
    // no user filter — everyone's records
  } else if (userId) {
    if (!everyone && String(userId) !== String(viewer._id)) {
      throw httpError(403, 'FORBIDDEN', 'You are not allowed to view that user');
    }
    filter.user = userId;
  } else {
    filter.user = viewer._id; // privacy default — own records only
  }

  if (from || to) {
    filter.date = {};
    if (from) filter.date.$gte = companyDayFromYMD(from);
    if (to) filter.date.$lte = companyDayFromYMD(to);
  }

  // ── Khaali din bhi bharo (ek bande ki apni history) ────────────────────────
  //
  // Attendance collection me sirf un dinon ki row hoti hai jab kuch hua ho. Sunday,
  // company holiday aur "koi aaya hi nahi" wale din ki koi row kabhi nahi banti, to
  // seedhi rows chhapne wali table unhe dikha hi nahi sakti. Yahan wahi calendar
  // banaya jata hai jo Team-member page (dossier) pehle se dikhata hai — EK HI
  // helper se, taaki dono screens kabhi alag jawab na dein.
  //
  // Sirf tab jab: maanga gaya ho (`fill`), poori date-window di ho, aur baat EK
  // bande ki ho. `all=true` (CSV export, Everyone tab) is raaste par nahi aata —
  // unhe asli rows hi chahiye.
  if (fill && from && to && !(all && everyone)) {
    const whose = String(filter.user);
    const [user, settings, records] = await Promise.all([
      User.findById(whose),
      Setting.getSingleton(),
      Attendance.find(filter).sort({ date: -1 }),
    ]);
    if (user) {
      const days = await buildAttendanceDays({ user, records, fromYMD: from, toYMD: to, settings });
      // Window ke saare din gin kar `total` me bhejte hain, phir `limit` tak kaat kar.
      // Table ke upar jo "sirf itne dikh rahe hain" wali lakeer hai wo isi jodi par
      // chalti hai — rows ki ginti badalne se wo lakeer jhooth bolne lagti.
      const skipped = (page - 1) * limit;
      return { records: days.slice(skipped, skipped + limit), total: days.length, page, limit };
    }
  }

  const skip = (page - 1) * limit;
  const [records, total] = await Promise.all([
    Attendance.find(filter)
      .sort({ date: -1 })
      .skip(skip)
      .limit(limit)
      .populate('user', 'name employeeId role department'),
    Attendance.countDocuments(filter),
  ]);

  // Asli rows par bhi `dateYMD` bhejte hain. `date` company-midnight ka UTC instant
  // hai (18 Nov = "2026-11-17T18:30:00.000Z"), to ISO string ke pehle 10 akshar EK
  // DIN PEECHHE padhte hain. Jo bhi screen us din ko wapas bhejti hai (jaise history
  // ka "Fix" button correction form me), use ye saaf field milni chahiye — apne aap
  // kaat kar nikalne ki zaroorat hi na pade.
  return {
    records: records.map((r) => ({ ...r.toJSON(), dateYMD: ymdInTz(r.date) })),
    total,
    page,
    limit,
  };
}

/**
 * Month payroll matrix: every attendance-tracking employee × every day of the
 * month, with per-employee totals. Cell codes: P present, L late (unexcused —
 * excused counts as P), A absent, OL on leave, H weekend/holiday, B their own
 * birthday (a day off for them alone — never absent), '' future.
 */
export async function attendanceMatrix(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const from = `${monthKey}-01`;
  const to = `${monthKey}-${String(lastDay).padStart(2, '0')}`;

  const settings = await Setting.getSingleton();
  const holidays = await holidayYMDSet(from, to);
  const now = new Date();

  const allUsers = await User.find({ isActive: true }).select('name employeeId role employmentType schedule dateOfJoining dateOfBirth').sort({ name: 1 });
  const roster = allUsers.filter((u) => can({ role: u.role }, 'markAttendance'));
  // Anyone who joined after this month has no business on its sheet at all; those who
  // joined during it keep their row, but only from the day they arrived (below).
  const { included: users, joinedLater } = splitByJoining(roster, from, to);
  const records = await Attendance.find({
    date: { $gte: companyDayFromYMD(from), $lte: companyDayFromYMD(to) },
  });
  const byUserDay = new Map(records.map((r) => [`${r.user}|${ymdInTz(r.date)}`, r]));

  const days = [];
  for (let d = 1; d <= lastDay; d += 1) days.push(`${monthKey}-${String(d).padStart(2, '0')}`);
  const dowOf = new Map(days.map((ymd) => [ymd, dayOfWeekInTz(companyDayFromYMD(ymd))]));

  const rows = users.map((u) => {
    const offDays = userWeekendDays(u, settings); // this employee's non-working weekdays
    const startedOn = periodStartFor(u, from); // their first day here, if mid-month
    const t = { present: 0, late: 0, absent: 0, onLeave: 0, wfh: 0, workedMinutes: 0, overtimeMinutes: 0 };
    const cells = days.map((ymd) => {
      // Before they joined there is nothing to report — not present, not absent.
      // A dash keeps the row aligned with the others without inventing an absence.
      if (ymd < startedOn) return '–';
      const rec = byUserDay.get(`${u._id}|${ymd}`);
      const isBday = isBirthdayYMD(u, ymd); // their own day off — never an absence
      const isOff = offDays.includes(dowOf.get(ymd)) || holidays.has(ymd) || isBday;
      if (rec?.checkInAt) {
        t.workedMinutes += rec.workedMinutes || 0;
        t.overtimeMinutes += rec.overtimeMinutes || 0;
        t.present += 1;
        if (rec.status === 'LATE' && !rec.excused) {
          t.late += 1;
          return 'L';
        }
        return 'P';
      }
      if (rec?.status === 'ON_LEAVE') {
        // Half-day leave = half a day away, matching the 0.5 taken off the balance.
        t.onLeave += rec.halfDayLeave ? 0.5 : 1;
        return 'OL';
      }
      // Worked, from home. Its own cell code so payroll can see it, but counted as a day
      // worked — without this it falls through to the absent branch below.
      if (rec?.status === 'WFH') {
        t.wfh += 1;
        return 'W';
      }
      if (isBday) return 'B'; // shown distinctly so the sheet explains the empty day
      if (isOff) return 'H';
      // Future days, and today before the person's office day is over, aren't
      // absent yet — leave the cell blank until the window closes.
      if (!workWindowClosed(u, ymd, settings, now)) return '';
      t.absent += 1;
      return 'A';
    });
    return { user: u.toJSON(), cells, totals: t, joinedYMD: joinedYMD(u), startedOn };
  });

  return { monthKey, days, rows, joinedLater };
}

/**
 * POORE MAHINE KA TEAM GRID — har banda × us mahine ka har din.
 *
 * Ek din ka roster `attendanceOverview` deta hai; usse "kaun baar-baar late hai" ya "kis din
 * office khaali tha" nahi pata chalta — uske liye ek saath poora mahina chahiye.
 *
 * Pehle se bana hua `attendanceMatrix` ISKE LIYE NAHI chal sakta: wo sirf CSV ke liye hai aur
 * har khaane me ek akshar (P/L/A/OL) deta hai — na waqt, na "maaf ki hui deri", na aadha din.
 * Use badalna bhi theek nahi: wo file app ke bahar padhi jaati hai aur uske khambe ki jagah
 * par kisi ka hisaab tika ho sakta hai.
 *
 * Isliye khaane yahan `buildAttendanceDays` se bante hain — WAHI helper jo team-member page
 * aur "mera attendance" chalata hai. Matlab ye jaali un dono se kabhi alag nahi bol sakti, aur
 * Sunday/holiday/absent (jinki DB me row banti hi nahi) apne aap aa jaate hain.
 *
 * `attendanceOverview` ko CHHUA NAHI gaya — dashboard, digest aur Buddy sab usi par hain.
 */
export async function attendanceMonth(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const from = `${monthKey}-01`;
  const to = `${monthKey}-${String(lastDay).padStart(2, '0')}`;

  const now = new Date();
  const settings = await Setting.getSingleton();
  // Ek baar, sabke liye — warna har bande par ek jaisi holiday query chalti.
  const holidays = await holidayYMDSet(from, to);

  const allUsers = await User.find({ isActive: true }).select('name employeeId role department employmentType schedule dateOfJoining dateOfBirth').sort({ name: 1 });
  const roster = allUsers.filter((u) => can({ role: u.role }, 'markAttendance'));
  const { included: users, joinedLater } = splitByJoining(roster, from, to);

  const records = await Attendance.find({
    date: { $gte: companyDayFromYMD(from), $lte: companyDayFromYMD(to) },
  });
  const mine = new Map();
  for (const r of records) {
    const k = String(r.user);
    if (!mine.has(k)) mine.set(k, []);
    mine.get(k).push(r);
  }

  const days = [];
  for (let d = 1; d <= lastDay; d += 1) days.push(`${monthKey}-${String(d).padStart(2, '0')}`);

  // Khaana chhota rakha hai — 11 log × 31 din = 341 khaane ek jawab me. Naam chhote isliye
  // hain ki API gzip nahi karta; poore naam client par khul jaate hain (lib/team-month.js).
  const cell = (d) => ({
    id: d.id,
    s: d.status,
    in: d.checkInAt || null,
    out: d.checkOutAt || null,
    w: d.workedMinutes || 0,
    ot: d.overtimeMinutes || 0,
    ...(d.excused ? { ex: 1 } : {}),
    ...(d.halfDayLeave ? { hd: d.halfDayPart || null } : {}),
    ...(d.offDayWork ? { od: 1 } : {}),
  });

  const rows = await Promise.all(
    users.map(async (u) => {
      const dayRows = await buildAttendanceDays({
        user: u,
        records: mine.get(String(u._id)) || [],
        fromYMD: from,
        toYMD: to,
        settings,
        now,
        holidays,
      });
      const byYMD = new Map(dayRows.map((d) => [d.dateYMD, d]));
      return {
        user: {
          id: String(u._id),
          name: u.name,
          employeeId: u.employeeId,
          department: u.department || null,
          role: u.role,
        },
        joinedYMD: joinedYMD(u),
        // Is mahine me kis din se ginti shuru (beech me joining hui to wahan se).
        startedOn: periodStartFor(u, from),
        // null = us din ka koi faisla nahi (joining se pehle, ya aane wala din).
        cells: days.map((ymd) => {
          const d = byYMD.get(ymd);
          return d ? cell(d) : null;
        }),
      };
    }),
  );

  return { monthKey, days, today: ymdInTz(now), rows, joinedLater };
}

/**
 * "Everyone for a date" — every active user with their record (or ABSENT/HOLIDAY
 * when none). ON_LEAVE / holiday-calendar sources wire in once Phases 4 & 6 land.
 */
export async function attendanceOverview(ymd) {
  const day = ymd ? companyDayFromYMD(ymd) : companyTzMidnight(new Date());
  const settings = await Setting.getSingleton();
  const dow = dayOfWeekInTz(day);
  const isWeekend = settings.weekendDays.includes(dow);
  const dateYMD = ymdInTz(day);
  const isHoliday = (await holidayYMDSet(dateYMD, dateYMD)).has(dateYMD);

  const [allUsers, records] = await Promise.all([
    User.find({ isActive: true }).select('name email role employeeId department employmentType schedule dateOfJoining dateOfBirth').sort({ name: 1 }),
    Attendance.find({ date: day }),
  ]);

  // Only people who actually mark attendance belong in the roster. Roles without
  // `markAttendance` (e.g. CEO/leadership who don't self-track) are never counted
  // present/absent — they simply aren't part of the daily attendance view.
  const roster = allUsers.filter((u) => can({ role: u.role }, 'markAttendance'));

  // …and nobody belongs in a day they hadn't joined yet. Marking someone absent for a
  // date before they were given access is meaningless, so they're left out entirely and
  // reported separately, which keeps a short roster from looking like missing data.
  const { included: users, joinedLater } = splitByJoining(roster, dateYMD, dateYMD);

  const now = new Date();
  const byUser = new Map(records.map((r) => [String(r.user), r]));
  const rows = users.map((u) => {
    const rec = byUser.get(String(u._id)) || null;
    let status = rec?.status;
    if (!status) {
      // A part-timer's own off-day counts as a day off, not an absence.
      const off = isHoliday || userWeekendDays(u, settings).includes(dow);
      // A no-show is only "absent" once their office day is over — until then
      // they may still arrive, so they're "AWAITED" (shown as "—").
      // Their own birthday is a day off for them alone: shown as BIRTHDAY, never absent.
      if (isBirthdayYMD(u, dateYMD)) status = 'BIRTHDAY';
      else if (off) status = 'HOLIDAY';
      else status = workWindowClosed(u, dateYMD, settings, now) ? 'ABSENT' : 'AWAITED';
    }
    return { user: u.toJSON(), attendance: rec ? rec.toJSON() : null, status };
  });

  const summary = {
    total: rows.length,
    present: rows.filter((r) => r.status === 'PRESENT').length,
    late: rows.filter((r) => r.status === 'LATE').length,
    excused: rows.filter((r) => r.status === 'LATE' && r.attendance?.excused).length,
    absent: rows.filter((r) => r.status === 'ABSENT').length,
    awaited: rows.filter((r) => r.status === 'AWAITED').length,
    onLeave: rows.filter((r) => r.status === 'ON_LEAVE').length,
    // Working, from home. Kept as its own figure rather than folded into `present` so
    // the roster can show it distinctly; every "who is working today" total adds it.
    wfh: rows.filter((r) => r.status === 'WFH').length,
    // Checked in but never checked out — a forgotten clock-out. Surfaced so a leader can
    // spot and fix them in one glance, instead of scanning the whole roster.
    openCheckIn: rows.filter((r) => r.attendance?.checkInAt && !r.attendance?.checkOutAt).length,
  };

  return { date: ymdInTz(day), isWeekend, isHoliday, rows, summary, joinedLater };
}

/**
 * Kisi attendance row ki selfie dekhne ka 5-minute ka link.
 *
 * Niyam wahi jo attendance table ka hai (owner ka faisla): apni row hamesha, aur baaki
 * sabki tabhi jab `viewEveryone` ho. Bucket private rehta hai — link signature se khulta
 * hai, aur 5 minute me mar jaata hai.
 */
export async function selfieUrl(viewer, attendanceId, which = 'in') {
  const rec = await Attendance.findById(attendanceId).select('user checkInMeta checkOutMeta');
  if (!rec) throw httpError(404, 'NOT_FOUND', 'Attendance record not found');
  const mine = String(rec.user) === String(viewer._id ?? viewer.id);
  // `can(..., 'viewEveryone')`, hardcoded `canViewEveryone(role)` NAHI — ye jaan-bujh kar
  // hai. Everyone tab bhi isi se khulta hai (route par requirePermission('viewEveryone')),
  // aur ye configurable role-permissions padhta hai. Hardcoded list use karne par owner
  // kisi role ko Settings se viewEveryone de deta to use table to dikhti par selfie par
  // 403 milta — button dikhta aur chalta nahi.
  if (!mine && !can(viewer, 'viewEveryone')) {
    throw httpError(403, 'FORBIDDEN', 'You can only open your own attendance photo');
  }
  const meta = which === 'out' ? rec.checkOutMeta : rec.checkInMeta;
  const key = meta?.selfieKey;
  if (!key) throw httpError(404, 'NO_SELFIE', 'There is no photo on this one');
  // Saal poora hone par photo S3 se hat chuki hoti hai (selfieRetention.service.js) par
  // `selfieKey` row par rehta hai. Bina is jaanch ke yahan ek signed URL ban jaata jo
  // khulne par AWS ka kachcha 404/AccessDenied XML dikhata. Page khud bhi `meta` se ye
  // haal pehchan kar button par hi rok leta hai — ye uske peechhe ki doosri jaali hai
  // (purana tab khula ho, ya koi seedha API maare).
  if (meta.selfieDeletedAt) {
    throw httpError(410, 'SELFIE_EXPIRED', 'This photo was deleted a year after it was taken. The date, time and location are still on the record.');
  }
  let url = '';
  try {
    url = await signSelfieView(key);
  } catch (e) {
    // Wahi wajah jo selfieUploadSlip me likhi hai: AWS ki apni galtiyan (credentials na
    // milna, IAM adhoora hona) kachche message ke saath 500 ban kar user tak pahunch
    // jaati thin. Asli wajah log me, screen par saaf baat.
    console.error('selfie view url failed', e?.message);
  }
  if (!url) throw httpError(503, 'MEDIA_OFF', 'Could not open the photo right now. Please try again in a moment.');
  return { url };
}

/** Browser ko ek baar ka upload permission — bytes server se hokar nahi jaate. */
export async function selfieUploadSlip(user) {
  if (!attendanceSelfieConfigured()) {
    throw httpError(503, 'MEDIA_OFF', 'Photo storage is not configured yet');
  }
  try {
    return await signSelfieUpload(user._id);
  } catch (e) {
    // AWS ki apni galtiyan (credentials na milna, IAM policy adhoori hona) 500 ban kar
    // kachche message ke saath user tak pahunch jaati thin — "Could not load credentials
    // from any providers" jaisi line kisi kaam ki nahi. Asli wajah log me, screen par
    // saaf baat.
    console.error('selfie upload slip failed', e?.message);
    throw httpError(503, 'MEDIA_OFF', 'Photo storage is unavailable right now. Please use the normal check-in, or try again later.');
  }
}
