import mongoose from 'mongoose';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { LeaveBalance } from '../models/LeaveBalance.js';
import { Attendance } from '../models/Attendance.js';
import { User } from '../models/User.js';
import { Setting } from '../models/Setting.js';
import { PointEntry } from '../models/PointEntry.js';
import { joinedYMD, hadAccessOn } from '../lib/joining.js';
import { createAnnouncement, deleteAnnouncement } from './announcement.service.js';
import { notify, clearNotificationsFor } from '../models/Notification.js';
import { can, canAssignRole } from '../lib/permissions.js';
import { rolesToNotifyFor, roleLabel, isOwnerRole, ownerRoleKeys } from '../lib/roles.js';
import { alertRecordChange, changed } from '../lib/recordAlert.js';
import { companyDayFromYMD, ymdInTz, dayOfWeekInTz } from '../lib/time.js';
import { leaveYearOf, currentLeaveYear } from '../lib/leaveYear.js';
import { APP_LIVE_YMD } from '../lib/appLive.js';
import { computeWorkingDays } from './workingDays.service.js';
import { holidayYMDSet, createHoliday, deleteHoliday } from './holiday.service.js';
import { birthdayYMDSet } from '../lib/birthday.js';
import { reconcileLateFromRecord, clearAbsencePenalty, reconcileNoLeaveMonth, reconcilePerfectMonth, reconcileAbsence, runRebuild, markStreaksStale } from './bonus.service.js';
import { restampOffDay } from './attendance.service.js';
import { userWeekendDays, effectiveSchedule } from '../lib/schedule.js';
import { judgeCheckIn, LATE_LADDER_FLOOR_YMD, isSelfieCheckIn } from '../lib/lateLadder.js';
import { runTransaction } from '../lib/transaction.js';

const PAID_TYPES = ['CASUAL', 'SICK', 'PAID'];
const isPaid = (type) => PAID_TYPES.includes(type);

// ── Work from home ────────────────────────────────────────────────────────────
// WFH is NOT leave: the person works, so no balance is touched. What it does have is
// an allowance — a small number of self-requested days per leave year — and a shape:
// exactly one day per request, on a day they would otherwise have worked.
export const WFH = 'WFH';
export const isWFH = (type) => type === WFH;
/** Self-requested WFH days allowed per leave year (office-declared days don't count). */
export const WFH_YEARLY_CAP = 2;

function httpError(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/** A YYYY-MM-DD date shifted by n days (UTC-safe string math). */
function addDaysYMD(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The YYYY-MM months a date range touches, inclusive (usually one, two if it straddles). */
function monthsBetween(startYMD, endYMD) {
  const out = [];
  let ym = String(startYMD).slice(0, 7);
  const end = String(endYMD).slice(0, 7);
  while (ym <= end) {
    out.push(ym);
    const [y, m] = ym.split('-').map(Number);
    ym = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  }
  return out;
}

/**
 * How many of this year's WFH days the person has already SPENT, and how many are left.
 *
 * Counted from their own APPROVED REQUESTS — never from attendance rows, because a day
 * the office declared for everyone writes attendance with no request behind it and must
 * not eat anyone's allowance. A pending request doesn't count either (the office asked
 * for it that way), which is why the cap is enforced again at approval time: otherwise
 * five pending requests could each be approved and quietly pass the cap.
 */
export async function wfhUsage(userId, year = currentLeaveYear()) {
  const used = await LeaveRequest.countDocuments({
    user: userId,
    type: WFH,
    status: 'APPROVED',
    startYMD: { $gte: `${year}-04-01`, $lte: `${year + 1}-03-31` },
  });
  return { year, used, cap: WFH_YEARLY_CAP, remaining: Math.max(0, WFH_YEARLY_CAP - used) };
}

/**
 * The shape rules for a WFH request, applied on both apply and edit: a single date,
 * never half a day, never in the past (a free day that could be back-dated would let an
 * absence be quietly rewritten), and only on a day the person actually works.
 */
async function assertWFHShape(user, { startYMD, endYMD, halfDay }, settings, holidays) {
  if (startYMD !== endYMD) {
    throw httpError(400, 'WFH_ONE_DAY', 'Work from home is for one day at a time — apply for a single date.');
  }
  if (halfDay) throw httpError(400, 'WFH_NO_HALF_DAY', 'Work from home cannot be a half day.');
  if (startYMD < ymdInTz(new Date())) {
    throw httpError(400, 'WFH_PAST_DATE', 'Work from home can only be applied for today or a later date.');
  }
  const { count } = computeWorkingDays({
    fromYMD: startYMD,
    toYMD: endYMD,
    weekendDays: userWeekendDays(user, settings),
    holidays,
  });
  if (count <= 0) {
    throw httpError(400, 'NO_WORKING_DAYS', 'That date is a holiday or a non-working day for you — there is nothing to work from home.');
  }
}

/**
 * Leave is earned month by month (the yearly quota spread over 12), so somebody who
 * starts part-way through the leave year earns only the months they're actually here
 * for. Anyone already employed when the year began gets the full quota — how long
 * before that they joined makes no difference, because the quota resets every 1 April.
 *
 * Leave year `year` runs 1 April `year` → 31 March `year + 1`.
 *
 * EXISTING STAFF ARE EXEMPT from pro-rata entirely: anyone whose joining date is on
 * or before the day this system went live gets the full quota, whatever the date
 * says. Their stored dates are a mix of real history and "the day they got access",
 * and editing one back and forth was flipping quotas between 18 and 13.5 — a person's
 * leave must not depend on which version of their paperwork was typed in last.
 * Pro-rata applies only to people hired after the office started running on this.
 */
export function quotaForJoiner(joinedYMD, year, annualQuota) {
  if (!joinedYMD || joinedYMD <= APP_LIVE_YMD) return annualQuota;
  const joinYear = Number(joinedYMD.slice(0, 4));
  const joinMonth = Number(joinedYMD.slice(5, 7));
  // Months elapsed from the April this leave year started (Apr = 0 … Mar = 11).
  const sinceApril = (joinYear - year) * 12 + (joinMonth - 4);
  const monthsHere = Math.max(0, Math.min(12, 12 - sinceApril));
  if (monthsHere >= 12) return annualQuota; // already here when the year began
  // Round to the nearest half day — the accrual itself is 1.5/month.
  return Math.round(((monthsHere * annualQuota) / 12) * 2) / 2;
}

export async function getOrCreateBalance(userId, year, session = null) {
  let bal = await LeaveBalance.findOne({ user: userId, year }).session(session);
  if (!bal) {
    const settings = await Setting.getSingleton();
    const user = await User.findById(userId).select('dateOfJoining').session(session);
    const quota = quotaForJoiner(joinedYMD(user), year, settings.annualLeaveQuota);
    try {
      const [created] = await LeaveBalance.create(
        [
          {
            user: userId,
            year,
            totalQuota: quota,
            used: 0,
            remaining: quota,
            overtimeMinutes: 0,
          },
        ],
        { session },
      );
      bal = created;
    } catch (err) {
      // Two requests can look for the same missing balance at once — the PWA fires
      // several on resume, and on 1 April every one of them finds the new year's row
      // absent. The unique {user, year} index means the loser of that race gets a
      // duplicate-key error; the row it wanted now exists, so read it instead of
      // failing the whole dashboard with a 500.
      if (err?.code !== 11000) throw err;
      bal = await LeaveBalance.findOne({ user: userId, year }).session(session);
      if (!bal) throw err;
    }
  }
  return bal;
}

/**
 * Overtime for a leave year, summed from the attendance days themselves.
 *
 * LeaveBalance carries an `overtimeMinutes` column, but only self-checkout ever added
 * to it — a corrected check-out, a leadership edit or a cleared day changed the day and
 * left the total behind, so it drifted. Nothing writes it any more; every screen that
 * shows "overtime this year" gets the figure from here, where it cannot disagree with
 * the days it is meant to summarise.
 */
export async function overtimeMinutesForYear(userId, year) {
  const [agg] = await Attendance.aggregate([
    {
      $match: {
        user: typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId,
        date: { $gte: companyDayFromYMD(`${year}-04-01`), $lte: companyDayFromYMD(`${year + 1}-03-31`) },
      },
    },
    { $group: { _id: null, minutes: { $sum: '$overtimeMinutes' } } },
  ]);
  return agg?.minutes ?? 0;
}

/**
 * A balance as the UI reads it — with the overtime figure derived, never stored, and
 * the year's work-from-home allowance alongside it (the Leaves page and the apply
 * dialog both need "N of 2 left" and this is the one call they already make).
 */
export async function balanceJSON(userId, year) {
  const bal = await getOrCreateBalance(userId, year);
  const [overtimeMinutes, wfh] = await Promise.all([overtimeMinutesForYear(userId, year), wfhUsage(userId, year)]);
  return { ...bal.toJSON(), overtimeMinutes, wfh };
}

export async function getBalanceForUser(userId) {
  return balanceJSON(userId, currentLeaveYear());
}

/**
 * The same shape as balanceJSON but READ-ONLY — it never creates the year's row. The
 * dashboard uses this: a landing-page GET must not seed a LeaveBalance as a side effect
 * (that froze the new year's quota at whatever the setting was on first open, and wrote
 * rows for leadership who can't take leave at all). When no row exists yet, it shows the
 * quota the year WOULD open with — same rule as the ledger download — and the real row
 * is still created by the leave flow itself (getOrCreateBalance) when it's needed.
 * Takes the USER DOC (not an id): the provisional quota needs the joining date.
 */
export async function balanceJSONReadOnly(user, year) {
  const [bal, overtimeMinutes, wfh] = await Promise.all([
    LeaveBalance.findOne({ user: user._id, year }),
    overtimeMinutesForYear(user._id, year),
    wfhUsage(user._id, year),
  ]);
  if (bal) return { ...bal.toJSON(), overtimeMinutes, wfh };
  const settings = await Setting.getSingleton();
  const quota = quotaForJoiner(joinedYMD(user), year, settings.annualLeaveQuota);
  return { user: String(user._id), year, totalQuota: quota, used: 0, remaining: quota, overtimeMinutes, wfh };
}

/**
 * One employee's leave ledger for a fiscal year (Apr–Mar): the balance, a by-type
 * summary of what was approved, and every request that touches the year. Shaped for the
 * PDF renderer (renderLeaveLedgerToStream). `year` is the starting calendar year.
 */
export async function buildLeaveLedger(user, year = currentLeaveYear()) {
  const from = `${year}-04-01`;
  const to = `${year + 1}-03-31`;
  const settings = await Setting.getSingleton();
  // Read-only: a DOWNLOAD must never create or lock a balance row. Creating one here
  // would freeze that year's quota at today's setting — and let anyone pre-seed a future
  // year's balance just by requesting its ledger. If no row exists yet (a year with no
  // activity), show the quota it WOULD open with, without persisting anything.
  let bal = await LeaveBalance.findOne({ user: user._id, year });
  if (!bal) {
    const quota = quotaForJoiner(joinedYMD(user), year, settings.annualLeaveQuota);
    bal = { totalQuota: quota, used: 0, remaining: quota };
  }

  // Every LEAVE request that overlaps the year, newest first. WFH is excluded: it costs
  // no balance, so it belongs to neither the ledger's rows nor its by-type totals.
  const reqs = await LeaveRequest.find({ user: user._id, type: { $ne: WFH }, startYMD: { $lte: to }, endYMD: { $gte: from } }).sort({ startYMD: -1 });
  const byType = {};
  for (const l of reqs) {
    if (l.status === 'APPROVED') byType[l.type] = (byType[l.type] || 0) + (l.workingDays || 0);
  }

  return {
    company: { name: settings.companyName, currency: settings.currency, timezone: settings.timezone, brandColor: settings.brandColor, ...(await Setting.getLogos()) },
    generatedAt: new Date().toISOString(),
    period: { from, to, label: `FY ${year}–${String(year + 1).slice(2)}` },
    subject: { name: user.name, employeeId: user.employeeId, role: user.role, roleLabel: roleLabel(user.role), department: user.department || '' },
    balance: {
      totalQuota: bal.totalQuota,
      used: bal.used,
      remaining: bal.remaining,
      overtimeMinutes: await overtimeMinutesForYear(user._id, year),
    },
    byType,
    leaves: reqs.map((l) => ({
      type: l.type,
      status: l.status,
      startYMD: l.startYMD,
      endYMD: l.endYMD,
      halfDay: !!l.halfDay,
      days: l.workingDays,
      reason: l.reason || '',
      appliedYMD: l.appliedAt ? ymdInTz(l.appliedAt) : '',
    })),
  };
}

/**
 * Leadership override (Users page): set an employee's leave quota and/or the
 * days they've already used for the CURRENT fiscal year. Used for mid-year
 * onboarding where leaves were taken before the system went live. `remaining`
 * is always recomputed from quota − used.
 */
export async function setLeaveBalance(actor, userId, { totalQuota, used }) {
  const user = await User.findById(userId);
  if (!user) throw httpError(404, 'NOT_FOUND', 'User not found');
  // Same rank guard the Users routes enforce: you may only override the balance of
  // someone at your own tier or below — never a senior. Without this a junior
  // manageUsers holder could zero out the CEO's quota (or self-grant unlimited leave).
  if (!canAssignRole(actor.role, user.role)) {
    throw httpError(403, 'FORBIDDEN', 'You cannot change the leave balance of a user senior to you');
  }

  const year = currentLeaveYear();
  const bal = await getOrCreateBalance(userId, year);
  // Read before writing — the message says "quota 18 → 16", and `bal` is about to become
  // the new figures.
  const wasQuota = bal.totalQuota;
  const wasUsed = bal.used;
  if (totalQuota !== undefined && totalQuota !== null) bal.totalQuota = Math.max(0, Math.round(totalQuota));
  if (used !== undefined && used !== null) bal.used = Math.max(0, Math.round(used));
  bal.remaining = bal.totalQuota - bal.used;
  await bal.save();
  // How many days off somebody has left is theirs to know. Saving the dialog without
  // moving either figure sends nothing.
  await alertRecordChange({
    subject: userId,
    actor,
    type: 'LEAVE_BALANCE_CHANGED',
    title: 'Leave balance changed',
    lead: 'Your leave balance was changed',
    changes: [changed('quota', wasQuota, bal.totalQuota), changed('used', wasUsed, bal.used)],
    link: '/leaves',
    entityType: 'LeaveBalance',
    entityId: bal._id,
  });
  return bal.toJSON();
}

/**
 * An active (PENDING/APPROVED) leave for this user that overlaps [startYMD, endYMD].
 * `excludeId` skips one request (used when editing that same request). Two date ranges
 * overlap when each starts on or before the other ends. Prevents the same physical
 * absence being applied — and its balance deducted — more than once.
 */
/**
 * A leave has to sit inside ONE leave year. The balance it is charged against is
 * picked from the start date, so a request running 30 March → 3 April would take all
 * of its days out of the OLD year's quota — it could be refused for want of balance
 * while the fresh quota that opens on 1 April sits untouched, and the days would be
 * filed under a year most of them don't belong to. Splitting the deduction across two
 * balances would make every later step (approve, cancel, restore) ambiguous, so the
 * request is refused instead, with an explanation of what to do.
 */
function assertSingleLeaveYear(startYMD, endYMD) {
  const y = leaveYearOf(startYMD);
  if (y === leaveYearOf(endYMD)) return;
  throw httpError(
    400,
    'SPANS_LEAVE_YEAR',
    `The leave year ends on 31 March, and these dates cross it. Apply twice — up to ${y + 1}-03-31, and again from ${y + 1}-04-01 — so each part comes out of the right year's balance.`,
  );
}

async function findOverlappingLeave(userId, startYMD, endYMD, excludeId = null) {
  const filter = {
    user: userId,
    status: { $in: ['PENDING', 'APPROVED'] },
    startYMD: { $lte: endYMD },
    endYMD: { $gte: startYMD },
  };
  if (excludeId) filter._id = { $ne: excludeId };
  return LeaveRequest.findOne(filter);
}

/**
 * OTHER people already on APPROVED leave / WFH whose dates overlap [startYMD, endYMD] —
 * the same overlap test decideLeave's clash guard uses, but across everyone except the
 * requester (`excludeUserId`). Read-only: it powers the coverage-clash warning an approver
 * sees before deciding, so leadership doesn't approve a day that quietly empties the
 * office. It only informs — it never blocks. Newest field first so the list reads by date.
 */
export async function overlappingApproved(excludeUserId, startYMD, endYMD) {
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (!ymd.test(startYMD || '') || !ymd.test(endYMD || '') || endYMD < startYMD) return [];
  const filter = {
    status: 'APPROVED',
    startYMD: { $lte: endYMD },
    endYMD: { $gte: startYMD },
  };
  if (excludeUserId) filter.user = { $ne: excludeUserId };
  const rows = await LeaveRequest.find(filter)
    .populate('user', 'name')
    .sort({ startYMD: 1 })
    .limit(100)
    .lean();
  return rows
    .filter((r) => r.user) // skip an orphaned row whose user was since deleted
    .map((r) => ({
      id: String(r._id),
      name: r.user.name,
      type: r.type,
      startYMD: r.startYMD,
      endYMD: r.endYMD,
      isWFH: isWFH(r.type),
    }));
}

export async function applyLeave(user, { type, startYMD, endYMD, halfDay, halfDayPart, reason }) {
  if (endYMD < startYMD) throw httpError(400, 'BAD_RANGE', 'End date is before the start date');
  if (halfDay && startYMD !== endYMD) {
    throw httpError(400, 'BAD_HALF_DAY', 'Half-day applies to a single date only');
  }
  assertSingleLeaveYear(startYMD, endYMD);

  // Block a second request over days already covered by an active one — otherwise the
  // same absence can be approved twice and the balance charged twice.
  if (await findOverlappingLeave(user._id, startYMD, endYMD)) {
    throw httpError(409, 'LEAVE_EXISTS', 'You already have a leave request covering those dates. Cancel or edit it instead of applying again.');
  }

  const settings = await Setting.getSingleton();
  const holidays = await holidayYMDSet(startYMD, endYMD);
  // A person's own birthday is a day off for them alone (owner's rule, 2026-08-24), so it
  // must not be charged to their leave quota. Folding it into the holiday set is enough —
  // every leave figure below counts working days off that one set.
  for (const d of birthdayYMDSet(user, startYMD, endYMD)) holidays.add(d);

  const year = leaveYearOf(startYMD);
  let workingDays;
  if (isWFH(type)) {
    // Working FROM home, not away: one day, never back-dated, and within the yearly
    // allowance. Nothing is charged, so workingDays stays 0 — the day is worked.
    await assertWFHShape(user, { startYMD, endYMD, halfDay }, settings, holidays);
    const { remaining, cap } = await wfhUsage(user._id, year);
    if (remaining <= 0) {
      throw httpError(400, 'WFH_CAP_REACHED', `You have used all ${cap} work-from-home days for this year (1 April – 31 March).`);
    }
    workingDays = 0;
  } else {
    ({ count: workingDays } = computeWorkingDays({
      fromYMD: startYMD,
      toYMD: endYMD,
      halfDay,
      weekendDays: userWeekendDays(user, settings),
      holidays,
    }));
    if (workingDays <= 0) throw httpError(400, 'NO_WORKING_DAYS', 'The selected dates contain no working days');

    if (isPaid(type)) {
      const bal = await getOrCreateBalance(user._id, year);
      if (workingDays > bal.remaining) {
        throw httpError(
          400,
          'INSUFFICIENT_BALANCE',
          `Not enough leave balance (remaining ${bal.remaining}, requested ${workingDays}). Apply as Unpaid (LOP) instead.`,
        );
      }
    }
  }

  const request = await LeaveRequest.create({
    user: user._id,
    type,
    startDate: companyDayFromYMD(startYMD),
    endDate: companyDayFromYMD(endYMD),
    startYMD,
    endYMD,
    halfDay: !!halfDay,
    halfDayPart: halfDay ? halfDayPart || 'FIRST' : null,
    workingDays,
    reason: reason || '',
    status: 'PENDING',
    appliedAt: new Date(),
  });

  await notifyApprovers(request, user);
  return request.toJSON();
}

/**
 * Tell whoever may decide this request that it is waiting.
 *
 * Leave goes to the `approveLeave` holders (resolved by permission, not by hardcoded
 * role keys, so custom roles work). WFH is decided by the OWNER tier alone, so it is
 * addressed only to them — see canDecideRequest.
 *
 * If no role holds approveLeave at all, the request goes to the owner tier (see
 * rolesToNotifyFor). The backup used to be ['CEO', 'DIRECTOR'] — seed roles this office
 * doesn't have — so in that case it reached nobody. Owner's call, 18 Nov 2026.
 */
async function notifyApprovers(request, applicant) {
  const wfh = isWFH(request.type);
  const roleKeys = wfh ? ownerRoleKeys() : rolesToNotifyFor('approveLeave');
  const approvers = await User.find({ isActive: true, role: { $in: roleKeys }, _id: { $ne: applicant._id } }).select('name');
  const message = wfh
    ? `${applicant.name} requested to work from home on ${request.startYMD}`
    : `${applicant.name} requested ${request.workingDays} day(s) of ${request.type.toLowerCase()} leave`;
  await Promise.all(
    approvers.map((a) =>
      notify({
        user: a._id,
        type: 'LEAVE_REQUEST',
        title: wfh ? 'New work-from-home request' : 'New leave request',
        message,
        // Straight to the approval queue where they act on it — not the "My leaves" page
        // an approver lands on by default, which is their own leaves, not this request.
        link: '/approvals?kind=leaves',
        // Tag it so cancelling/deciding the request can withdraw this from every
        // approver's bell — the queue link is dead once it leaves PENDING.
        entityType: 'LeaveRequest',
        entityId: request._id,
      }),
    ),
  );
}

/**
 * Edit a PENDING leave request (the applicant fixing a mistake). Only the owner
 * may edit, and only while it's still pending — once decided, the balance and
 * attendance are already applied, so it can't be edited (cancel + re-apply).
 * Re-validates dates, working days and balance exactly like applyLeave.
 */
export async function updateLeave(user, id, { type, startYMD, endYMD, halfDay, halfDayPart, reason }) {
  const request = await LeaveRequest.findById(id);
  if (!request) throw httpError(404, 'NOT_FOUND', 'Leave request not found');
  if (String(request.user) !== String(user._id)) {
    throw httpError(403, 'FORBIDDEN', 'You can only edit your own leave request');
  }
  if (request.status !== 'PENDING') {
    throw httpError(409, 'NOT_EDITABLE', `This request is already ${request.status.toLowerCase()} and can no longer be edited`);
  }
  if (endYMD < startYMD) throw httpError(400, 'BAD_RANGE', 'End date is before the start date');
  if (halfDay && startYMD !== endYMD) throw httpError(400, 'BAD_HALF_DAY', 'Half-day applies to a single date only');
  assertSingleLeaveYear(startYMD, endYMD);

  // Same overlap guard as applyLeave, ignoring THIS request so an edit that keeps the
  // same dates isn't blocked by itself.
  if (await findOverlappingLeave(user._id, startYMD, endYMD, request._id)) {
    throw httpError(409, 'LEAVE_EXISTS', 'You already have another leave request covering those dates.');
  }

  const settings = await Setting.getSingleton();
  const holidays = await holidayYMDSet(startYMD, endYMD);
  // A person's own birthday is a day off for them alone (owner's rule, 2026-08-24), so it
  // must not be charged to their leave quota. Folding it into the holiday set is enough —
  // every leave figure below counts working days off that one set.
  for (const d of birthdayYMDSet(user, startYMD, endYMD)) holidays.add(d);
  let workingDays;
  if (isWFH(type)) {
    // Same shape rules as applying. The allowance is NOT re-checked here: editing a
    // request that is already pending doesn't spend anything (only approval does), and
    // switching a leave request over to WFH still has to pass approval, where the cap
    // is enforced for real.
    await assertWFHShape(user, { startYMD, endYMD, halfDay }, settings, holidays);
    workingDays = 0;
  } else {
    ({ count: workingDays } = computeWorkingDays({
      fromYMD: startYMD,
      toYMD: endYMD,
      halfDay,
      weekendDays: userWeekendDays(user, settings),
      holidays,
    }));
    if (workingDays <= 0) throw httpError(400, 'NO_WORKING_DAYS', 'The selected dates contain no working days');

    // Pending requests haven't consumed balance yet, so the full remaining applies.
    if (isPaid(type)) {
      const bal = await getOrCreateBalance(user._id, leaveYearOf(startYMD));
      if (workingDays > bal.remaining) {
        throw httpError(
          400,
          'INSUFFICIENT_BALANCE',
          `Not enough leave balance (remaining ${bal.remaining}, requested ${workingDays}). Apply as Unpaid (LOP) instead.`,
        );
      }
    }
  }

  request.type = type;
  request.startDate = companyDayFromYMD(startYMD);
  request.endDate = companyDayFromYMD(endYMD);
  request.startYMD = startYMD;
  request.endYMD = endYMD;
  request.halfDay = !!halfDay;
  request.halfDayPart = halfDay ? halfDayPart || 'FIRST' : null;
  request.workingDays = workingDays;
  request.reason = reason || '';
  await request.save();
  return request.toJSON();
}

/**
 * Leadership records a leave FOR an employee (e.g. from the attendance editor)
 * and auto-approves it — deducts balance, marks the day(s) ON_LEAVE, and shows
 * up in the employee's leave history like any approved leave. Any existing
 * check-in on those days is cleared (they're on leave now).
 */
export async function recordLeaveForUser(actor, userId, { type, startYMD, endYMD, reason }) {
  const target = await User.findById(userId);
  if (!target) throw httpError(404, 'NOT_FOUND', 'User not found');
  // Recording auto-approves, so recording it for yourself is self-approval by another
  // door. Apply normally and let another approver decide.
  if (String(userId) === String(actor._id)) {
    throw httpError(403, 'SELF_DECISION', 'You cannot record your own leave — apply for it so someone else can approve it');
  }
  if (endYMD < startYMD) throw httpError(400, 'BAD_RANGE', 'End date is before the start date');
  assertSingleLeaveYear(startYMD, endYMD); // same rule as applying — one leave year per request

  // Don't double-book: block if an active leave already covers any of these days.
  const overlap = await LeaveRequest.findOne({
    user: userId,
    status: { $in: ['PENDING', 'APPROVED'] },
    startYMD: { $lte: endYMD },
    endYMD: { $gte: startYMD },
  });
  if (overlap) {
    throw httpError(409, 'LEAVE_EXISTS', 'This person already has a leave covering that date — manage it from the Leaves page');
  }

  const settings = await Setting.getSingleton();
  const holidays = await holidayYMDSet(startYMD, endYMD);
  // A person's own birthday is a day off for them alone (owner's rule, 2026-08-24), so it
  // must not be charged to their leave quota. Folding it into the holiday set is enough —
  // every leave figure below counts working days off that one set.
  for (const d of birthdayYMDSet(target, startYMD, endYMD)) holidays.add(d);
  const { count: workingDays } = computeWorkingDays({
    fromYMD: startYMD,
    toYMD: endYMD,
    weekendDays: userWeekendDays(target, settings),
    holidays,
  });
  if (workingDays <= 0) throw httpError(400, 'NO_WORKING_DAYS', 'The selected dates contain no working days');

  if (isPaid(type)) {
    const bal = await getOrCreateBalance(target._id, leaveYearOf(startYMD));
    if (workingDays > bal.remaining) {
      throw httpError(400, 'INSUFFICIENT_BALANCE', `Not enough leave balance (remaining ${bal.remaining}, requested ${workingDays}).`);
    }
  }

  // The existing attendance for these days is cleared as PART OF the approval below
  // (see decideLeave's `replaceAttendance`), not before it. Deleting it here meant a
  // failed approval — a balance that changed underneath, a transaction that rolled
  // back — left the leave unrecorded while the employee's real check-ins for those
  // days were already gone for good.

  // Create as PENDING then approve — reuses the balance + attendance machinery.
  const req = await LeaveRequest.create({
    user: target._id,
    type,
    startDate: companyDayFromYMD(startYMD),
    endDate: companyDayFromYMD(endYMD),
    startYMD,
    endYMD,
    halfDay: false,
    halfDayPart: null,
    workingDays,
    reason: reason || 'Recorded by leadership',
    status: 'PENDING',
    appliedAt: new Date(),
  });
  // `replaceAttendance` clears whatever was recorded for those days inside the same
  // transaction, so leadership's "they were on leave" wins over an existing check-in.
  //
  // `recordedBy` only changes the WORDING of the one notification the approval already
  // sends. The employee used to read "Leave approved" for a leave they never applied for,
  // with no hint that somebody had entered it for them (owner's rule, 19 Nov 2026). A
  // second notification would mean two buzzes for one event, so this reuses that one.
  return decideLeave(actor, req.id, 'APPROVE', 'Recorded by leadership', { replaceAttendance: true, recordedBy: actor });
}

/**
 * Mark the leave's days off, and report how many were ACTUALLY marked.
 *
 * A day the person really checked in on is left exactly as it is — they worked it. The
 * count that comes back is what the approval charges, so the balance can only ever be
 * charged for days the sheet agrees they were away. Charging the computed total instead
 * meant somebody who came in anyway (or whose leave was approved after they had already
 * worked the day) paid for a day the sheet still shows them present for.
 */
async function markAttendanceOnLeave(userId, fromYMD, toYMD, halfDay, weekendDays, holidays, session, halfDayPart = null, sched = null) {
  const { workingDates } = computeWorkingDays({ fromYMD, toYMD, halfDay, weekendDays, holidays });
  const part = halfDay ? (halfDayPart === 'SECOND' ? 'SECOND' : 'FIRST') : null; // which half is off
  let marked = 0;
  for (const ymd of workingDates) {
    const day = companyDayFromYMD(ymd);
    // eslint-disable-next-line no-await-in-loop
    const existing = await Attendance.findOne({ user: userId, date: day }).session(session);
    if (!existing) {
      // eslint-disable-next-line no-await-in-loop
      await Attendance.create([{ user: userId, date: day, status: 'ON_LEAVE', halfDayLeave: !!halfDay, halfDayPart: part }], { session });
      marked += 1;
    } else if (existing.status === 'WFH' && !existing.wfhOfficeWide) {
      // A work-from-home day they REQUESTED is a worked day. Treat it exactly like a
      // real check-in: leave it alone and don't charge for it. Overwriting it would
      // swallow the day (its request stays approved and its allowance stays spent) AND
      // bill the balance for a day the person worked. Approving a leave over one is
      // blocked earlier anyway — an approved WFH request shows up as a clash.
      continue;
    } else if (!existing.checkInAt) {
      // Anything else with no real check-in — including a day the OFFICE declared
      // work-from-home — yields to an approved leave. A blanket declaration is not a
      // statement that this particular person worked; being ill that day outranks it,
      // and without this their leave could never be approved at all.
      existing.wfhOfficeWide = false;
      existing.status = 'ON_LEAVE';
      // Half a day off is half a day off on the sheet too. The balance is charged 0.5
      // for it, so recording the date as a whole day away had the two records
      // disagreeing about the same day.
      existing.halfDayLeave = !!halfDay;
      existing.halfDayPart = part;
      // eslint-disable-next-line no-await-in-loop
      await existing.save({ session });
      marked += 1;
    } else if (halfDay) {
      // A real check-in AND a half-day request is not a contradiction — it is the
      // canonical half-day: worked the morning, emergency in the afternoon, applied and
      // left. Skipping it (like the full-day rule below) made such a request
      // unapprovable — "nothing left to approve" — the moment the person had checked
      // in. Keep the worked record exactly as it is (status, times, minutes) and only
      // flag the half-day, so the sheet says "present" (true) while the balance is
      // charged 0.5 (also true).
      existing.halfDayLeave = true;
      existing.halfDayPart = part;
      // The worked half is judged afresh now that we know WHICH half it was: the morning
      // half is never late (owner's rule), the afternoon half is due at the shift
      // midpoint (the ladder, from its floor). A LATE written against 10:00 by a check-in
      // that turns out to be the afternoon half is re-read against 2:00 here. The penalty
      // follows post-commit in decideLeave (reconcileLateFromRecord).
      // …par selfie wale check-in par ab bhi late nahi lagti: wo chhoot check-in ke waqt
      // lagi thi aur yahan bhi lagni chahiye, warna leave approve hote hi PRESENT
      // chupchaap LATE ho jaata tha.
      if (['PRESENT', 'LATE'].includes(existing.status)) {
        existing.status = sched && !isSelfieCheckIn(existing)
          && judgeCheckIn(existing.checkInAt, day, existing, sched).rungs > 0 ? 'LATE' : 'PRESENT';
      }
      // eslint-disable-next-line no-await-in-loop
      await existing.save({ session });
      marked += 1;
    }
    // A FULL day the user actually checked in on stays untouched — they worked it, so
    // it isn't overwritten and it isn't charged either.
  }
  // A half-day is a single date worth 0.5.
  return halfDay && workingDates.length === 1 ? marked * 0.5 : marked;
}

/**
 * Record ONE approved work-from-home day. Returns whether it actually marked the day.
 *
 * Refuses to touch a day that already has attendance: if they checked in, they came to
 * the office (or the day is already accounted for), and overwriting it would rewrite a
 * real record. Refuses a non-working day for the same reason approvals do.
 */
async function markAttendanceWFH(userId, ymd, weekendDays, holidays, session) {
  const { workingDates } = computeWorkingDays({ fromYMD: ymd, toYMD: ymd, weekendDays, holidays });
  if (!workingDates.length) return false;
  const day = companyDayFromYMD(ymd);
  const existing = await Attendance.findOne({ user: userId, date: day }).session(session);
  if (existing) {
    if (existing.checkInAt) return false; // they were physically in — leave it alone
    // Already a WFH day (the office declared it, or it is already approved). Approving a
    // personal request on top would spend one of their two days for a day they were
    // given free.
    if (existing.status === 'WFH') return false;
    existing.status = 'WFH';
    existing.halfDayLeave = false;
    await existing.save({ session });
    return true;
  }
  await Attendance.create([{ user: userId, date: day, status: 'WFH' }], { session });
  return true;
}

/**
 * Undo the ON_LEAVE / WFH marks a request put down. Sweeps the whole date range rather
 * than recomputing which days were working days: the holiday set or the person's
 * schedule may have changed since the approval, and recomputing would then miss a day it
 * had actually marked, stranding a record on a cancelled request. Only untouched rows
 * are removed, so real attendance is never destroyed.
 */
async function revertAttendanceOnLeave(userId, fromYMD, toYMD, session, type = null, sched = null) {
  // Remove only the kind of mark THIS request put down. Cancelling a leave must not
  // delete a WFH day sitting inside the same range (the office may have declared it),
  // and cancelling a WFH day must not disturb a leave.
  const status = isWFH(type) ? 'WFH' : 'ON_LEAVE';
  await Attendance.deleteMany(
    {
      user: userId,
      date: { $gte: companyDayFromYMD(fromYMD), $lte: companyDayFromYMD(toYMD) },
      status,
      // An office-declared WFH day isn't undone by one person cancelling their request.
      ...(status === 'WFH' ? { wfhOfficeWide: { $ne: true } } : {}),
      $or: [{ checkInAt: null }, { checkInAt: { $exists: false } }],
    },
    { session },
  );
  if (status === 'ON_LEAVE') {
    // A half-day approved over a worked morning only FLAGGED the real record (see
    // markAttendanceOnLeave) — cancelling clears the flag, never the attendance itself.
    // Approved leaves can't overlap, so any flag inside this range belongs to this one.
    const flagged = await Attendance.find({
      user: userId,
      date: { $gte: companyDayFromYMD(fromYMD), $lte: companyDayFromYMD(toYMD) },
      halfDayLeave: true,
      checkInAt: { $ne: null },
    }).session(session);
    for (const rec of flagged) {
      rec.halfDayLeave = false;
      rec.halfDayPart = null;
      // Without the leave it is a full day again, so the check-in is judged against the
      // morning: somebody who came at 2:40 for an afternoon half that is now cancelled
      // was simply late. Only from the ladder's floor — an old day keeps its old verdict.
      // The penalty follows post-commit in cancelLeave (reconcileLateFromRecord).
      // Selfie wala din yahan bhi chhoot ke saath hi dobara tola jaata hai.
      if (sched && ymdInTz(rec.date) >= LATE_LADDER_FLOOR_YMD && ['PRESENT', 'LATE'].includes(rec.status)) {
        rec.status = !isSelfieCheckIn(rec)
          && judgeCheckIn(rec.checkInAt, rec.date, rec, sched).rungs > 0 ? 'LATE' : 'PRESENT';
      }
      // eslint-disable-next-line no-await-in-loop
      await rec.save({ session });
    }
  }
}

/**
 * One-time: stamp the missing `halfDayPart` onto attendance rows that a half-day leave
 * flagged before the field existed. Reads the part off the (single, non-overlapping)
 * APPROVED half-day leave covering each such day. Anything it can't resolve defaults to
 * FIRST — a sane, visible default rather than a blank. Idempotent (only touches rows
 * still missing the part). Runs from runSetupTasks, gated by Setting.halfDayPartBackfilled.
 */
export async function backfillHalfDayPart() {
  const s = await Setting.getSingleton();
  if (s.halfDayPartBackfilled) return;
  const rows = await Attendance.find({ halfDayLeave: true, $or: [{ halfDayPart: { $exists: false } }, { halfDayPart: null }] }).select('user date');
  for (const r of rows) {
    const ymd = ymdInTz(r.date);
    // eslint-disable-next-line no-await-in-loop
    const lv = await LeaveRequest.findOne({ user: r.user, status: 'APPROVED', halfDay: true, startYMD: { $lte: ymd }, endYMD: { $gte: ymd } }).select('halfDayPart');
    const part = lv?.halfDayPart === 'SECOND' ? 'SECOND' : 'FIRST';
    // eslint-disable-next-line no-await-in-loop
    await Attendance.updateOne({ _id: r._id }, { $set: { halfDayPart: part } });
  }
  await Setting.updateOne({ key: 'global' }, { $set: { halfDayPartBackfilled: true } });
  Setting.invalidateCache();
}

/**
 * One-time: fix half-day rows that were marked LATE because the person checked in late for
 * the worked half BEFORE the half-day leave was approved (the approval flagged the day but
 * left the LATE status and its -1 in place). Sets them PRESENT and removes that day's
 * late penalty — the owner's rule is no penalty on a half-day, whichever half. Idempotent;
 * runs from runSetupTasks, gated by Setting.halfDayLateFixed. (Going forward, the leave
 * flow handles this itself — markAttendanceOnLeave + decideLeave's reconcile.)
 */
export async function fixHalfDayLatePenalties() {
  const s = await Setting.getSingleton();
  if (s.halfDayLateFixed) return;
  const rows = await Attendance.find({ halfDayLeave: true, status: 'LATE' }).select('user date');
  for (const r of rows) {
    const ymd = ymdInTz(r.date);
    // eslint-disable-next-line no-await-in-loop
    await Attendance.updateOne({ _id: r._id }, { $set: { status: 'PRESENT' } });
    // eslint-disable-next-line no-await-in-loop
    await reconcileLateFromRecord(r.user, ymd); // take the -1 back (status is PRESENT now)
  }
  await Setting.updateOne({ key: 'global' }, { $set: { halfDayLateFixed: true } });
  Setting.invalidateCache();
}

export async function decideLeave(approver, id, decision, note, { replaceAttendance = false, recordedBy = null } = {}) {
  const request = await LeaveRequest.findById(id);
  if (!request) throw httpError(404, 'NOT_FOUND', 'Leave request not found');
  if (request.status !== 'PENDING') {
    throw httpError(409, 'ALREADY_DECIDED', `This request is already ${request.status.toLowerCase()}`);
  }
  // Nobody signs off their own leave. A role that can both apply and approve (an office
  // manager, say) would otherwise grant itself leave straight from the queue, which is
  // exactly the oversight this module exists to provide. Their request goes to another
  // approver — leadership always holds approveLeave.
  if (String(request.user) === String(approver._id)) {
    throw httpError(403, 'SELF_DECISION', 'You cannot decide your own leave request — someone else has to review it');
  }
  // Working from home is the owners' call, not every leave approver's.
  const wfh = isWFH(request.type);
  if (wfh && !isOwnerRole(approver.role)) {
    throw httpError(403, 'FORBIDDEN', 'Only CEO & President can decide a work-from-home request');
  }

  // Once it's decided the "approve this" call is spent for EVERY approver — including
  // the others who never acted — so clear it from all their bells, not just this one's.
  await clearNotificationsFor('LeaveRequest', id, { types: ['LEAVE_REQUEST'] });

  if (decision === 'REJECT') {
    request.status = 'REJECTED';
    request.decidedBy = approver._id;
    request.decidedAt = new Date();
    request.decisionNote = note || '';
    await request.save();
    await notify({
      user: request.user,
      type: 'LEAVE_DECISION',
      title: wfh ? 'Work from home rejected' : 'Leave rejected',
      message: wfh
        ? `Your request to work from home on ${request.startYMD} was rejected`
        : `Your ${request.type.toLowerCase()} leave request was rejected`,
      link: '/leaves',
    });
    return request.toJSON();
  }

  const settings = await Setting.getSingleton();
  const holidays = await holidayYMDSet(request.startYMD, request.endYMD);
  // The leave owner's own working days (a part-timer's off-days aren't "on leave").
  const owner = await User.findById(request.user).select('employmentType schedule dateOfBirth');
  // A person's own birthday is a day off for them alone (owner's rule, 2026-08-24), so it
  // must not be charged to their leave quota. Folding it into the holiday set is enough —
  // every leave figure below counts working days off that one set.
  for (const d of birthdayYMDSet(owner, request.startYMD, request.endYMD)) holidays.add(d);
  const ownerWeekends = userWeekendDays(owner, settings);
  const result = await runTransaction(async (session) => {
    const fresh = await LeaveRequest.findById(id).session(session);
    if (fresh.status !== 'PENDING') {
      throw httpError(409, 'ALREADY_DECIDED', `Already ${fresh.status.toLowerCase()}`);
    }
    // Safety net for the check-then-act race: two overlapping requests can both slip
    // past applyLeave's overlap check when submitted concurrently, but only one may be
    // APPROVED. If another approved leave already covers these days, abort — otherwise
    // the same absence would deduct balance twice. (Paid approvals also contend on the
    // shared balance doc, so the loser here retries and sees this clash.)
    const clash = await LeaveRequest.findOne({
      _id: { $ne: fresh._id },
      user: fresh.user,
      status: 'APPROVED',
      startYMD: { $lte: fresh.endYMD },
      endYMD: { $gte: fresh.startYMD },
    }).session(session);
    if (clash) {
      throw httpError(
        409,
        'LEAVE_EXISTS',
        isWFH(clash.type)
          ? 'They already have an approved work-from-home day on those dates. Cancel it first if this should replace it.'
          : 'Another approved leave already covers those dates. Cancel it first if this should replace it.',
      );
    }
    const year = leaveYearOf(fresh.startYMD);

    // Leadership recording a leave FOR someone overrides whatever was on those days.
    // Done here, in the transaction, so a failure further down puts the attendance
    // back instead of destroying real check-ins for a leave that never got recorded.
    if (replaceAttendance) {
      await Attendance.deleteMany(
        { user: fresh.user, date: { $gte: companyDayFromYMD(fresh.startYMD), $lte: companyDayFromYMD(fresh.endYMD) } },
        { session },
      );
    }

    // ── Work from home ────────────────────────────────────────
    // A different shape entirely: nothing is charged, and the day is recorded as WORKED
    // (from home) rather than away. The yearly allowance is re-checked HERE, inside the
    // transaction, because only approved days count towards it — without this, several
    // pending requests could each be approved and quietly pass the cap.
    if (wfh) {
      // NIKLE HUE DIN KI WFH BHI APPROVE HOTI HAI (owner ka faisla, 3 Dec 2026).
      //
      // Pehle yahan ek rok thi: `startYMD < aaj` par WFH_PAST_DATE — "that day has already
      // passed, reject this instead". Soch ye thi ki beete din ko "ghar se kaam kiya" likh
      // dena us din ki gair-hazri chupchap mita dega.
      //
      // Par asli nuksaan ULTA nikla. Priyanshi ne 23 Nov raat ko 24 Nov ke liye WFH maanga;
      // approver ne dekha par faisla nahi liya; 24 Nov nikal gaya. Natija: us din ki koi
      // attendance row nahi bani (gair-hazri ki row banti hi nahi), engine ne use ABSENT
      // samajh kar −10 (`auto_absent · 2026-11-24`) kaat liye, aur punctual streak bhi tod
      // di. Yaani approver ki der ka khamiyaza employee ne bhara — aur rok ki wajah se use
      // theek karne ka koi raasta hi nahi bacha tha. Reject karna jhooth hota: usne kaam
      // kiya tha.
      //
      // Ab purana din bhi approve hota hai. Jo "chupchap rewrite" ka dar tha wo ab sach me
      // nahi hota, kyunki neeche (post-commit) points ka hisaab bhi chalta hai — absence
      // penalty hat jaati hai, streak dobara ginti hai, perfect-month dobara socha jaata
      // hai. SHEET AUR LEDGER DONO EK SAATH badalte hain, ya koi nahi.
      //
      // Teen rok waise hi bani hui hain, aur wahi kaafi hain: markAttendanceWFH us din ko
      // haath nahi lagata jis par wo SACH ME aaye the (`checkInAt`), jo holiday/weekly-off
      // hai, ya jo pehle se WFH hai.
      const { used, cap } = await wfhUsage(fresh.user, year);
      if (used >= cap) {
        throw httpError(400, 'WFH_CAP_REACHED', `They have already used all ${cap} work-from-home days for this year — reject this one.`);
      }
      const markedWFH = await markAttendanceWFH(fresh.user, fresh.startYMD, ownerWeekends, holidays, session);
      if (!markedWFH) {
        throw httpError(409, 'NO_WORKING_DAYS', 'That day is a holiday, a non-working day, or already has attendance recorded — reject the request instead.');
      }
      fresh.workingDays = 0; // a worked day, not a day off — nothing to restore on cancel
      fresh.status = 'APPROVED';
      fresh.decidedBy = approver._id;
      fresh.decidedAt = new Date();
      fresh.decisionNote = note || '';
      await fresh.save({ session });
      return fresh;
    }

    // Mark the days off FIRST, then charge for exactly what got marked.
    //
    // The figure stored at apply time is stale by now — a holiday may have been
    // declared, or the person's schedule changed. And days they actually checked in on
    // are deliberately left alone (they worked them), so charging a recomputed total
    // would still bill for days the sheet shows them present for. Taking the count from
    // the marking itself is the only version where the balance and the attendance
    // cannot disagree.
    const days = await markAttendanceOnLeave(fresh.user, fresh.startYMD, fresh.endYMD, fresh.halfDay, ownerWeekends, holidays, session, fresh.halfDayPart, effectiveSchedule(owner, settings));
    if (days <= 0) {
      throw httpError(409, 'NO_WORKING_DAYS', 'There is nothing left to approve on those dates — they are holidays, non-working days, or days already worked. Reject the request instead.');
    }
    fresh.workingDays = days; // what cancelling will put back

    if (isPaid(fresh.type)) {
      const bal = await getOrCreateBalance(fresh.user, year, session);
      if (days > bal.remaining) {
        throw httpError(
          400,
          'INSUFFICIENT_BALANCE',
          `Approving exceeds the employee's balance (remaining ${bal.remaining}, requested ${days}). Reject it, or have them re-apply as unpaid.`,
        );
      }
      bal.used += days;
      bal.remaining = bal.totalQuota - bal.used;
      await bal.save({ session });
    }

    fresh.status = 'APPROVED';
    fresh.decidedBy = approver._id;
    fresh.decidedAt = new Date();
    fresh.decisionNote = note || '';
    await fresh.save({ session });
    return fresh;
  });

  // Points reconciliation after an approval (best-effort, post-commit like every other
  // bonus hook).
  //
  // WFH KA APNA HISAAB (3 Dec 2026). Pehle yahan likha tha "WFH is a worked day — none of
  // this applies to it", aur poora block `if (!wfh)` ke peeche tha. Wo baat tab tak theek
  // thi jab WFH sirf AAJ ya AAGE ke din ke liye approve ho sakti thi: aane wale din par
  // koi absence penalty hoti hi nahi, to hataane ko kuch nahi tha.
  //
  // Jaise hi purane din ki approval kholi (upar wali rok hatai), wahi line ek chupke
  // bug ban jaati: sheet par "ghar se kaam kiya" likha hota aur ledger me "Absent −10"
  // pada rehta — do jagah do sach. Isliye WFH ko utna hisaab milta hai jitna use chahiye,
  // na zyada:
  //   • reconcileAbsence — ab us din par WFH ki row hai, to absence penalty hat jaati hai.
  //     Ye likho-ya-mitao wala helper hai (sirf mitane wala `clearAbsencePenalty` nahi),
  //     isliye THEEK YAHI call cancel par ulta kaam kar deti hai (row hatt gayi → gair-
  //     hazri wapas, agar din sach me gair-hazri ka hai). Aaj/aage ke din par ye khud hi
  //     kuch nahi karta (`dateYMD >= today` par nikal jaata hai), to purane raaste par
  //     koi farak nahi padta.
  //   • markStreaksStale — bina-wajah gair-hazri streak TODTI hai, WFH ka din neutral hai.
  //     To wo tooti hui run ab jodni padegi; scan khud se nahi dekhega.
  //   • reconcilePerfectMonth — ek absent din WFH ban jaane se poora mahina perfect ban
  //     sakta hai. Band ho chuke mahine par hi chalta hai, chalu mahine par no-op.
  // `reconcileNoLeaveMonth` JAAN-BOOJH KAR nahi: WFH chhutti nahi hai, aur wo award use
  // ginta hi nahi (`type: { $ne: 'WFH' }`) — bulana bemaani hota.
  if (wfh) {
    try { await reconcileAbsence(result.user, result.startYMD); } catch (e) { console.error('wfh absence reconcile (approve) failed', e?.message); }
    try { await markStreaksStale(); } catch (e) { console.error('wfh streak-stale (approve) failed', e?.message); }
    try { await reconcilePerfectMonth(result.user, result.startYMD.slice(0, 7)); } catch (e) { console.error('wfh perfect reconcile (approve) failed', e?.message); }
  } else {
    // A half-day's late penalty follows its worked half. If they had checked in before
    // this approval, the status was re-judged inside the txn (morning half: never late;
    // afternoon half: due at the midpoint) — bring the ledger to what the record now says:
    // the old −1 taken back, or the afternoon rungs written.
    if (result.halfDay) {
      try { await reconcileLateFromRecord(result.user, result.startYMD); } catch (e) { console.error('half-day late reconcile failed', e?.message); }
    }
    // L1: a day that is now on leave is no longer an absence — drop any absent penalty the
    // daily scan wrote for it. Backdated sick leave is the common case: the scan had
    // already marked the day absent before the request came in.
    const { workingDates } = computeWorkingDays({ fromYMD: result.startYMD, toYMD: result.endYMD, halfDay: result.halfDay, weekendDays: ownerWeekends, holidays });
    for (const ymd of workingDates) {
      // eslint-disable-next-line no-await-in-loop
      try { await clearAbsencePenalty(result.user, ymd); } catch (e) { console.error('leave absence-clear failed', e?.message); }
    }
    // Those days are no longer unexplained absences, so a run the scan had already reset
    // over them never should have broken. It will not notice on its own — mark it.
    try { await markStreaksStale(); } catch (e) { console.error('leave streak-stale failed', e?.message); }
    // L2 + perfect-attendance: the month(s) this leave covers may now qualify differently
    // — re-decide the no-leave AND perfect-attendance awards for any rolled-up month (an
    // absent day turned ON_LEAVE can newly EARN perfect attendance). No-op for the current
    // month. Runs post-commit, so the attendance change is already on the sheet.
    for (const m of monthsBetween(result.startYMD, result.endYMD)) {
      // eslint-disable-next-line no-await-in-loop
      try { await reconcileNoLeaveMonth(result.user, m); } catch (e) { console.error('no-leave reconcile (approve) failed', e?.message); }
      // eslint-disable-next-line no-await-in-loop
      try { await reconcilePerfectMonth(result.user, m); } catch (e) { console.error('perfect reconcile (approve) failed', e?.message); }
    }
  }

  // Leadership entered this leave FOR them (recordLeaveForUser) → say so, and say who.
  // Otherwise it is their own request coming back approved, and the old wording stands.
  const by = recordedBy?.name ? ` · by ${recordedBy.name}` : '';
  await notify({
    user: result.user,
    type: 'LEAVE_DECISION',
    title: recordedBy
      ? (wfh ? 'Work from home recorded for you' : 'Leave recorded for you')
      : (wfh ? 'Work from home approved' : 'Leave approved'),
    message: recordedBy
      ? (wfh
        ? `A work-from-home day on ${result.startYMD} was recorded for you${by}`
        : `${result.workingDays} day(s) of ${result.type.toLowerCase()} leave from ${result.startYMD} was recorded for you${by}`)
      : (wfh
        ? `You're approved to work from home on ${result.startYMD}`
        : `Your ${result.type.toLowerCase()} leave (${result.workingDays} day(s)) was approved`),
    link: '/leaves',
  });
  return result.toJSON();
}

/**
 * Declare ONE day as work-from-home for the whole office.
 *
 * Deliberately NOT a pile of leave requests. Nobody requested this — the office decided
 * it — so it writes attendance rows (marked `wfhOfficeWide`) plus a single announcement,
 * and nothing else. Creating a request per person would flood every approver's decision
 * history and every employee's leave ledger with rows nobody ever asked for, and would
 * make the personal 2-a-year allowance have to learn to ignore them.
 *
 * Who it covers is exactly the roster the daily attendance roster uses — active people
 * who track their own attendance — minus anyone the day doesn't apply to:
 *   - it isn't a working day for them (their weekend, or a holiday),
 *   - they hadn't joined yet,
 *   - they already checked in (they came to the office — that's the truth of the day),
 *   - they're on approved leave (a leave day is not a working-from-home day).
 * Those skips matter: the absence scan only spares a day that HAS an attendance row, so
 * every reason to skip here is also a reason the scan won't penalise them.
 *
 * Safe to press twice — each row is an idempotent upsert and the announcement is posted
 * only the first time.
 */
export async function declareOfficeWideWFH(actor, dateYMD, note = '') {
  if (!isOwnerRole(actor.role)) {
    throw httpError(403, 'FORBIDDEN', 'Only CEO & President can declare a work-from-home day for the office');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYMD || '')) throw httpError(400, 'BAD_DATE', 'Pick a valid date');
  if (dateYMD < ymdInTz(new Date())) {
    throw httpError(400, 'PAST_DATE', 'A work-from-home day can only be declared for today or a later date.');
  }

  const settings = await Setting.getSingleton();
  const holidays = await holidayYMDSet(dateYMD, dateYMD);
  if (holidays.has(dateYMD)) throw httpError(400, 'IS_HOLIDAY', 'That day is already a holiday — there is nothing to declare.');

  const day = companyDayFromYMD(dateYMD);
  const users = (await User.find({ isActive: true }).select('name role employmentType schedule dateOfJoining'))
    .filter((u) => can({ role: u.role }, 'markAttendance'));

  // Only an APPROVED leave keeps somebody out. A merely PENDING one must NOT: it may be
  // rejected later, and then the day would have no attendance row at all — the person
  // would read as absent and collect an absence penalty for a day the office declared.
  // If the leave is approved afterwards it simply overwrites this row (a real leave
  // outranks a blanket declaration — see markAttendanceOnLeave).
  const onLeaveIds = new Set(
    (await LeaveRequest.find({
      status: 'APPROVED',
      type: { $ne: WFH },
      startYMD: { $lte: dateYMD },
      endYMD: { $gte: dateYMD },
    }).select('user')).map((l) => String(l.user)),
  );

  const applied = [];
  const skipped = [];
  for (const u of users) {
    if (!hadAccessOn(u, dateYMD)) { skipped.push({ name: u.name, why: 'had not joined' }); continue; }
    if (userWeekendDays(u, settings).includes(dayOfWeekInTz(day))) { skipped.push({ name: u.name, why: 'not a working day for them' }); continue; }
    if (onLeaveIds.has(String(u._id))) { skipped.push({ name: u.name, why: 'on leave' }); continue; }
    // eslint-disable-next-line no-await-in-loop
    const existing = await Attendance.findOne({ user: u._id, date: day }).select('status checkInAt wfhOfficeWide');
    if (existing?.checkInAt) { skipped.push({ name: u.name, why: 'already checked in' }); continue; }
    if (existing && existing.status === 'ON_LEAVE') { skipped.push({ name: u.name, why: 'on leave' }); continue; }
    // A day they REQUESTED for themselves stays theirs. Stamping the office flag on it
    // would hand their day to the declaration — and undoing the declaration would then
    // delete a day they had spent one of their two on.
    if (existing && existing.status === 'WFH' && !existing.wfhOfficeWide) {
      skipped.push({ name: u.name, why: 'already on their own work-from-home day' });
      continue;
    }
    // Already declared (a second press) — nothing to write, and it still counts as covered.
    if (existing && existing.status === 'WFH' && existing.wfhOfficeWide) { applied.push(u.name); continue; }
    // Upsert, never insert: {user, date} is unique, and a second press must not throw.
    // eslint-disable-next-line no-await-in-loop
    await Attendance.updateOne(
      { user: u._id, date: day },
      { $set: { status: 'WFH', wfhOfficeWide: true, halfDayLeave: false }, $setOnInsert: { user: u._id, date: day } },
      { upsert: true },
    );
    applied.push(u.name);
  }

  // Announce exactly once. The day is CLAIMED atomically first — the update only matches
  // while no entry for it exists — so a double press (or a Lambda retry) re-runs the
  // harmless upserts above without posting a second announcement.
  const claim = await Setting.updateOne(
    { key: 'global', 'wfhDays.ymd': { $ne: dateYMD } },
    { $push: { wfhDays: { ymd: dateYMD, announcementId: null } } },
  );
  const announced = !!(claim.modifiedCount || claim.nModified);
  Setting.invalidateCache();
  if (announced) {
    try {
      const ann = await createAnnouncement(actor, {
        title: `Work from home — ${dateYMD}`,
        body: note?.trim() || `The office is working from home on ${dateYMD}. No check-in is needed; your attendance is already marked.`,
        priority: 'IMPORTANT',
        audienceRoles: [],
      });
      // Remembered so undoing the day can retire the announcement with it.
      await Setting.updateOne({ key: 'global', 'wfhDays.ymd': dateYMD }, { $set: { 'wfhDays.$.announcementId': ann.id } });
      Setting.invalidateCache();
    } catch (e) {
      console.error('WFH announcement failed', e?.message);
    }
  }

  return { dateYMD, appliedCount: applied.length, applied, skipped, announced };
}

/** Undo an office-wide WFH day — removes only the rows the declaration created. */
export async function undoOfficeWideWFH(actor, dateYMD) {
  if (!isOwnerRole(actor.role)) {
    throw httpError(403, 'FORBIDDEN', 'Only CEO & President can undo a work-from-home day');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYMD || '')) throw httpError(400, 'BAD_DATE', 'Pick a valid date');
  const day = companyDayFromYMD(dateYMD);
  // Only the office's own rows, and only ones nobody has since checked in on. A day
  // somebody REQUESTED for themselves is never touched — it isn't flagged office-wide.
  const res = await Attendance.deleteMany({
    date: day,
    status: 'WFH',
    wfhOfficeWide: true,
    $or: [{ checkInAt: null }, { checkInAt: { $exists: false } }],
  });
  // Take the announcement down with it, or the office is left told about a day that no
  // longer exists.
  const s = await Setting.getSingleton();
  const entry = (s.wfhDays || []).find((d) => d.ymd === dateYMD);
  if (entry?.announcementId) {
    try { await deleteAnnouncement(String(entry.announcementId)); } catch (e) { console.error('removing WFH announcement failed', e?.message); }
  }
  await Setting.updateOne({ key: 'global' }, { $pull: { wfhDays: { ymd: dateYMD } } });
  Setting.invalidateCache();
  // Those rows were NEUTRAL days for the punctual streak. With them gone the same days are
  // unexplained absences and must break the runs they were let through — and undo, unlike
  // declare, is allowed on a day that has already passed and been judged. Only worth the
  // re-walk when something was actually removed.
  if (res.deletedCount) {
    try { await markStreaksStale(); } catch (e) { console.error('WFH undo streak-stale failed', e?.message); }
  }
  return { dateYMD, removed: res.deletedCount || 0 };
}

/** The office-wide WFH days already declared (so the UI can show/undo them). */
export async function officeWideWFHDays() {
  const s = await Setting.getSingleton();
  return (s.wfhDays || []).map((d) => d.ymd).sort();
}

// ── Emergency holiday ─────────────────────────────────────────────────────────
//
// A day the office shut at short notice — weather, a power cut, a bandh, a bereavement.
// Nobody is penalised for it and nobody has to explain it afterwards.
//
// It is NOT the same shape as the work-from-home day above, and deliberately so. A WFH day
// writes an attendance row per person, because people are still working. An emergency
// holiday writes ONE row: a `type: 'HOLIDAY'` entry in the calendar. That single row is what
// every rule already reads — holidayYMDSet() is consumed by the punctual-streak scan, the
// perfect-attendance month, the absence scan, the absence reconcile, the month rollup and
// the overdue task drip — so the day turns neutral everywhere at once, and the three things
// the owner asked for fall out of it rather than being patched in one by one:
//   • a punctual run is neither broken nor advanced by it (the scan skips the day, so a run
//     of three before and three after still pays out),
//   • it cannot cost anybody their perfect-attendance month (the day stops being a working
//     day), and
//   • no absence penalty, and no daily drip on an overdue task.
//
// What the holiday row alone does NOT undo is anything already written for that day, which
// is the whole difficulty with declaring one for a day that has passed. Two cleanups follow:
// the task drips, removed here because no rebuild owns them, and the attendance-derived
// penalties and awards, which runRebuild() settles — it re-reads the calendar, finds the new
// holiday and re-decides the lot. That is also why this returns the rebuild's own diff: the
// owner sees exactly whose points moved, in the same dialog, instead of discovering it later.

// How far back a declaration may reach. An emergency is usually declared that evening or the
// next morning, once everyone is home — so unlike a WFH day this must allow a past date. Not
// without limit, though: reaching back months would silently re-open closed months.
const EMERGENCY_BACKDATE_DAYS = 14;

/** Declare one day an emergency holiday for the whole office. CEO & President only. */
export async function declareEmergencyHoliday(actor, { dateYMD, title, note } = {}) {
  if (!isOwnerRole(actor.role)) {
    throw httpError(403, 'FORBIDDEN', 'Only CEO & President can declare an emergency holiday');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYMD || '')) throw httpError(400, 'BAD_DATE', 'Pick a valid date');
  const today = ymdInTz(new Date());
  if (dateYMD < APP_LIVE_YMD) throw httpError(400, 'BEFORE_GO_LIVE', 'Nothing was recorded before the office started using this system.');
  if (dateYMD < addDaysYMD(today, -EMERGENCY_BACKDATE_DAYS)) {
    throw httpError(400, 'TOO_FAR_BACK', `An emergency holiday can be declared up to ${EMERGENCY_BACKDATE_DAYS} days back. For anything older, add it to the calendar and recalculate points.`);
  }
  const existing = await holidayYMDSet(dateYMD, dateYMD);
  if (existing.has(dateYMD)) throw httpError(400, 'IS_HOLIDAY', 'That day is already a holiday — there is nothing to declare.');

  const name = String(title || '').trim() || 'Emergency holiday';

  // Claim the day BEFORE creating anything. The claim only matches while no entry for this
  // date exists, so a double press — or a Lambda retry on a request that actually succeeded —
  // cannot create a second calendar entry or post a second announcement.
  const claim = await Setting.updateOne(
    { key: 'global', 'emergencyHolidays.ymd': { $ne: dateYMD } },
    { $push: { emergencyHolidays: { ymd: dateYMD, holidayId: null, announcementId: null } } },
  );
  Setting.invalidateCache();
  if (!(claim.modifiedCount || claim.nModified)) {
    throw httpError(400, 'ALREADY_DECLARED', 'That day has already been declared an emergency holiday.');
  }

  let holiday;
  try {
    holiday = await createHoliday(actor, {
      title: name,
      type: 'HOLIDAY',
      description: String(note || '').trim(),
      startYMD: dateYMD,
      endYMD: dateYMD,
      repeatsYearly: false, // an emergency is not an annual event
    });
    await Setting.updateOne({ key: 'global', 'emergencyHolidays.ymd': dateYMD }, { $set: { 'emergencyHolidays.$.holidayId': holiday.id } });
    Setting.invalidateCache();
  } catch (e) {
    // Give the day back, or a failed attempt would block every later one.
    await Setting.updateOne({ key: 'global' }, { $pull: { emergencyHolidays: { ymd: dateYMD } } });
    Setting.invalidateCache();
    throw e;
  }

  // The daily "still overdue" marks for that day. No other cleanup owns these — the rebuild
  // deliberately never touches task points — and the drip itself already skips holidays, so
  // leaving them would charge people for a day the office was shut.
  const drips = await PointEntry.deleteMany({ source: 'auto_task', earnedYMD: dateYMD, dedupeKey: { $regex: '^auto_overdue:' } });

  // Ye din ab chhutti ka hai, to us din ke attendance rows par off-day ka nishaan dobara
  // lagao — REBUILD SE PEHLE, kyunki overtime ka hisaab calendar se nahi, usi nishaan se
  // hota hai (Attendance.js ka offDayWork dekho). Bina iske jo log us din aaye the unka
  // poora-din overtime kabhi nahi banta.
  try { await restampOffDay(dateYMD); } catch (e) { console.error('off-day restamp (declare) failed', e?.message); }

  // Everything attendance-derived: absence penalties, late penalties, punctual streaks and
  // the month's perfect-attendance decision. runRebuild re-reads the calendar, so it sees the
  // holiday that was created a moment ago and settles all of it in one pass.
  const points = await runRebuild(actor);

  const announced = await announceEmergencyHoliday(actor, dateYMD, name, note);
  return { dateYMD, title: name, announced, dripsCleared: drips.deletedCount || 0, points };
}

/** Post the announcement and remember its id, so undoing the day can retire it. */
async function announceEmergencyHoliday(actor, dateYMD, name, note) {
  try {
    const ann = await createAnnouncement(actor, {
      title: `${name} — ${dateYMD}`,
      body: String(note || '').trim() || `The office is closed on ${dateYMD}. No check-in is needed and nobody's attendance, streak or points are affected.`,
      priority: 'IMPORTANT',
      audienceRoles: [],
    });
    await Setting.updateOne({ key: 'global', 'emergencyHolidays.ymd': dateYMD }, { $set: { 'emergencyHolidays.$.announcementId': ann.id } });
    Setting.invalidateCache();
    return true;
  } catch (e) {
    // The holiday itself is what matters; a failed announcement must not undo it.
    console.error('emergency holiday announcement failed', e?.message);
    return false;
  }
}

/** Undo one — removes the calendar entry it created, retires its announcement, re-scores. */
export async function undoEmergencyHoliday(actor, dateYMD) {
  if (!isOwnerRole(actor.role)) {
    throw httpError(403, 'FORBIDDEN', 'Only CEO & President can undo an emergency holiday');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateYMD || '')) throw httpError(400, 'BAD_DATE', 'Pick a valid date');
  const s = await Setting.getSingleton();
  const entry = (s.emergencyHolidays || []).find((d) => d.ymd === dateYMD);
  if (!entry) throw httpError(404, 'NOT_FOUND', 'No emergency holiday was declared for that day.');

  // Only the entry this declaration created. A holiday somebody added to the calendar by
  // hand is not ours to delete, which is exactly why the id is remembered rather than the
  // date being used to look one up.
  if (entry.holidayId) {
    try { await deleteHoliday(String(entry.holidayId)); } catch (e) { console.error('removing emergency holiday failed', e?.message); }
  }
  if (entry.announcementId) {
    try { await deleteAnnouncement(String(entry.announcementId)); } catch (e) { console.error('removing emergency holiday announcement failed', e?.message); }
  }
  await Setting.updateOne({ key: 'global' }, { $pull: { emergencyHolidays: { ymd: dateYMD } } });
  Setting.invalidateCache();

  // Declare ka ulta: din phir se aam kaam ka hai, to nishaan bhi wapas lena hai — warna us
  // din ka poora-din overtime laga hi rehta.
  try { await restampOffDay(dateYMD); } catch (e) { console.error('off-day restamp (undo) failed', e?.message); }

  // The day is an ordinary working day again, so the attendance rules have to be re-applied
  // to it — including the absence penalties the declaration had cleared. The task drips are
  // NOT put back: a dropped penalty is the safer side of this particular mistake.
  const points = await runRebuild(actor);
  return { dateYMD, points };
}

/** The emergency holidays declared so far (so the UI can list and undo them). */
export async function emergencyHolidayDays() {
  const s = await Setting.getSingleton();
  return (s.emergencyHolidays || []).map((d) => d.ymd).sort();
}

export async function cancelLeave(viewer, id) {
  const request = await LeaveRequest.findById(id);
  if (!request) throw httpError(404, 'NOT_FOUND', 'Leave request not found');
  if (['CANCELLED', 'REJECTED'].includes(request.status)) {
    throw httpError(409, 'ALREADY_FINAL', `This request is already ${request.status.toLowerCase()}`);
  }

  const isOwner = String(request.user) === String(viewer._id);
  const isApprover = can(viewer, 'approveLeave');

  if (request.status === 'PENDING') {
    // WFH is decided by the owner tier alone, and "cancel" is a decision — a leave
    // approver who may not approve one must not be able to kill it either. The person
    // who raised it can always withdraw their own.
    const mayCancel = isWFH(request.type) ? isOwner || isOwnerRole(viewer.role) : isOwner || isApprover;
    if (!mayCancel) throw httpError(403, 'FORBIDDEN', 'You cannot cancel this request');
    request.status = 'CANCELLED';
    request.decidedBy = viewer._id;
    request.decidedAt = new Date();
    await request.save();
    // Withdrawn before anyone decided it — pull the "approve this" from every approver's
    // bell so it isn't left pointing at a queue the request has already left.
    await clearNotificationsFor('LeaveRequest', request._id, { types: ['LEAVE_REQUEST'] });
    return request.toJSON();
  }

  // APPROVED → only an approver can cancel; restore balance + revert attendance.
  // WFH follows its own approval rule: the owners decided it, so only they undo it.
  if (isWFH(request.type)) {
    if (!isOwnerRole(viewer.role)) {
      throw httpError(403, 'FORBIDDEN', 'Only CEO & President can cancel an approved work-from-home day');
    }
  } else if (!isApprover) {
    throw httpError(403, 'FORBIDDEN', 'Only an approver can cancel an approved leave');
  }
  // …and not your own: undoing the decision someone else made on your leave (putting the
  // days back in your own balance) is the same self-dealing as approving it yourself.
  if (isOwner) {
    throw httpError(403, 'SELF_DECISION', 'You cannot cancel your own approved leave — ask another approver to do it');
  }

  // The owner's own shift: a half-day cancelled over a real check-in re-judges that
  // check-in against a full day (revertAttendanceOnLeave).
  const cancelSettings = await Setting.getSingleton();
  const cancelOwner = await User.findById(request.user).select('employmentType schedule').lean();
  const cancelSched = effectiveSchedule(cancelOwner || {}, cancelSettings);

  const result = await runTransaction(async (session) => {
    const fresh = await LeaveRequest.findById(id).session(session);
    // Re-check inside the transaction so two cancels racing each other can't each put
    // the same days back into the balance.
    if (fresh.status !== 'APPROVED') {
      throw httpError(409, 'ALREADY_FINAL', `This request is already ${fresh.status.toLowerCase()}`);
    }
    const year = leaveYearOf(fresh.startYMD);

    if (isPaid(fresh.type)) {
      const bal = await getOrCreateBalance(fresh.user, year, session);
      // workingDays is what the approval actually charged (recomputed and stored then),
      // so this puts back exactly what was taken.
      bal.used = Math.max(0, bal.used - fresh.workingDays);
      bal.remaining = bal.totalQuota - bal.used;
      await bal.save({ session });
    }

    await revertAttendanceOnLeave(fresh.user, fresh.startYMD, fresh.endYMD, session, fresh.type, cancelSched);

    fresh.status = 'CANCELLED';
    fresh.decidedBy = viewer._id;
    fresh.decidedAt = new Date();
    await fresh.save({ session });
    return fresh;
  });

  // Either kind of cancel changes what a day MEANS to the punctual streak: a leave day
  // that is an absence again, or a WFH day whose row is deleted outright — neutral one
  // minute, an unexplained absence the next. This used to sit INSIDE the leave-only block
  // below, so cancelling a WFH day left the streak frozen on a day that no longer existed.
  try { await markStreaksStale(); } catch (e) { console.error('leave streak-stale (cancel) failed', e?.message); }

  // Points reconciliation after a cancel (best-effort, post-commit).
  //
  // WFH KA ULTA (3 Dec 2026) — approve wale hisaab ka jod. Purani WFH approve ho sakti hai,
  // to purani WFH CANCEL bhi ho sakti hai: uski row hat jaati hai (revertAttendanceOnLeave)
  // aur wo din phir se bina-wajah gair-hazri ban jaata hai. Agar yahan kuch na kiya jaaye
  // to approve par hataya hua −absentDay wapas nahi aata — yaani ek approve-phir-cancel se
  // penalty hamesha ke liye maaf ho jaati. Wahi `reconcileAbsence` dono taraf chalta hai:
  // wo asli haalat padh kar likhta YA mitata hai, isliye seedha wapas ja sakta hai.
  // (`markStreaksStale` upar dono ke liye pehle se chal raha hai, aur `reconcileNoLeaveMonth`
  // yahan bhi bemaani hai — WFH chhutti nahi hai.)
  if (isWFH(result.type)) {
    try { await reconcileAbsence(result.user, result.startYMD); } catch (e) { console.error('wfh absence reconcile (cancel) failed', e?.message); }
    try { await reconcilePerfectMonth(result.user, result.startYMD.slice(0, 7)); } catch (e) { console.error('wfh perfect reconcile (cancel) failed', e?.message); }
  } else {
    // A half-day cancelled over a real check-in was re-judged as a full day inside the
    // txn — the late penalty must say the same thing the record now does.
    if (result.halfDay) {
      try { await reconcileLateFromRecord(result.user, result.startYMD); } catch (e) { console.error('half-day late reconcile (cancel) failed', e?.message); }
    }
    // A day that reverted from ON_LEAVE back to nothing is an absence again — put the
    // −absentDay back where it's due (undoes L1's clear-on-approve). reconcileAbsence
    // itself skips holidays / off-days / days with attendance / today+future, so walking
    // every calendar day of the range is safe.
    for (let ymd = result.startYMD; ymd <= result.endYMD; ymd = addDaysYMD(ymd, 1)) {
      // eslint-disable-next-line no-await-in-loop
      try { await reconcileAbsence(result.user, ymd); } catch (e) { console.error('absence reconcile (cancel) failed', e?.message); }
    }
    // The month(s) may now be leave-free again (no-leave earned) and/or have an absence
    // back (perfect attendance spoiled) — re-decide both for any rolled-up month.
    for (const m of monthsBetween(result.startYMD, result.endYMD)) {
      // eslint-disable-next-line no-await-in-loop
      try { await reconcileNoLeaveMonth(result.user, m); } catch (e) { console.error('no-leave reconcile (cancel) failed', e?.message); }
      // eslint-disable-next-line no-await-in-loop
      try { await reconcilePerfectMonth(result.user, m); } catch (e) { console.error('perfect reconcile (cancel) failed', e?.message); }
    }
  }

  // Belt and braces: the pending "approve this" was normally cleared when this was
  // approved, but clear again so cancelling an approved leave never leaves one behind.
  await clearNotificationsFor('LeaveRequest', result._id, { types: ['LEAVE_REQUEST'] });
  await notify({
    user: result.user,
    type: 'LEAVE_CANCELLED',
    title: isWFH(result.type) ? 'Work from home cancelled' : 'Leave cancelled',
    message: isWFH(result.type)
      ? `Your approved work-from-home day on ${result.startYMD} was cancelled — the day is back in your yearly allowance`
      : `Your approved ${result.type.toLowerCase()} leave was cancelled and your balance restored`,
    link: '/leaves',
  });
  return result.toJSON();
}

/**
 * Remove a request outright — for the "I sent that by mistake" case, where cancelling
 * still leaves a row sitting in the list.
 *
 * Deliberately narrow: ONLY the person who raised it, and only while nobody else has
 * acted on it. A request is a record between two people — once it has been approved,
 * rejected or cancelled by someone else, erasing it would destroy the evidence that it
 * ever existed. That cuts both ways: an approver must not be able to delete a request
 * and later say it was never sent, and an employee must not be able to delete a
 * rejection. Approvers already have Reject and Cancel, which settle a request while
 * keeping the record.
 *
 * An APPROVED leave is never deletable anyway: approving deducted the balance and wrote
 * the attendance days, so removing the row would strand both.
 */
export async function deleteLeave(viewer, id) {
  const request = await LeaveRequest.findById(id);
  if (!request) throw httpError(404, 'NOT_FOUND', 'Leave request not found');

  if (String(request.user) !== String(viewer._id)) {
    throw httpError(403, 'FORBIDDEN', 'Only the person who raised a request can delete it');
  }

  if (request.status === 'APPROVED') {
    throw httpError(
      409,
      'APPROVED_LEAVE',
      'This leave is already approved — ask for it to be cancelled instead, so your balance and attendance are put back.',
    );
  }

  // decidedBy is set by whoever acted. Their own cancellation is fine; anyone else's
  // decision makes this a shared record that has to stay.
  if (request.decidedBy && String(request.decidedBy) !== String(viewer._id)) {
    throw httpError(
      409,
      'ALREADY_REVIEWED',
      'This request has already been reviewed, so it stays on the record. You can only delete a request nobody has acted on.',
    );
  }

  await request.deleteOne();
  // The row is gone — take its "approve this" out of every approver's bell too.
  await clearNotificationsFor('LeaveRequest', id, { types: ['LEAVE_REQUEST'] });
  return { success: true };
}

export async function listLeaves(viewer, { status, userId, from, to, queue }) {
  const isApprover = can(viewer, 'approveLeave');
  const filter = {};

  if (queue && isApprover) {
    // all requests (the approval queue)
  } else if (userId && isApprover) {
    filter.user = userId;
  } else {
    filter.user = viewer._id; // privacy default
  }

  if (status) filter.status = status;
  if (from || to) {
    filter.startYMD = {};
    if (from) filter.startYMD.$gte = from;
    if (to) filter.startYMD.$lte = to;
  }

  const requests = await LeaveRequest.find(filter)
    .sort({ appliedAt: -1 })
    .limit(200)
    .populate('user', 'name employeeId role department')
    .populate('decidedBy', 'name');

  // Attach each requester's current remaining (for the inline queue display).
  const year = currentLeaveYear();
  const userIds = [...new Set(requests.map((r) => String(r.user?._id ?? r.user)))];
  const balances = await LeaveBalance.find({ user: { $in: userIds }, year });
  const balByUser = new Map(balances.map((b) => [String(b.user), b]));
  // A WFH request is decided against the yearly WFH allowance, not the leave balance —
  // showing "12 of 18 left" beside one would be the wrong number entirely. Counted only
  // for the people who actually have a WFH request in this list.
  const wfhUserIds = [...new Set(requests.filter((r) => isWFH(r.type)).map((r) => String(r.user?._id ?? r.user)))];
  const wfhByUser = new Map(
    await Promise.all(wfhUserIds.map(async (uid) => [uid, await wfhUsage(uid, year)])),
  );

  return requests.map((r) => {
    const obj = r.toJSON();
    const uid = String(r.user?._id ?? r.user);
    const bal = balByUser.get(uid);
    obj.requesterRemaining = bal ? bal.remaining : null;
    obj.requesterQuota = bal ? bal.totalQuota : null;
    if (isWFH(r.type)) {
      const w = wfhByUser.get(uid);
      obj.requesterWfhRemaining = w ? w.remaining : null;
      obj.requesterWfhCap = w ? w.cap : null;
    }
    return obj;
  });
}

/**
 * POORI TEAM KI CHHUTTI, MAHINE-BA-MAHINE — ek leave year (1 Apr → 31 Mar) ke 12 mahine.
 *
 * KYUN BANI (owner, 1 Dec 2026): "kis mahine sabse zyada log chhutti par hote hain" ka
 * jawab aaj kahin nahi tha. Leaves page par sirf apna balance hai, Calendar par sirf
 * chhuttiyan (holidays), Reports me ek din ki ginti. Clash ki chetavni (overlappingApproved)
 * tabhi dikhti hai jab koi request approve karne jaate hain — yaani pattern pehle se nahi,
 * baad me pata chalta hai. Isse December me paanch logon ka ek saath chhutti maangna
 * pehle hi nazar aa jaata hai.
 *
 * MAUJOODA listLeaves se ye kaam KYUN NAHI HO SAKTA (aur isliye nayi cheez banani padi):
 * wo 200 rows par ruk jaati hai (13 log × 18 chhutti = saal bhar me usse zyada), har row
 * par balance aur WFH usage alag se nikalti hai (chart ko inki zaroorat hi nahi), aur
 * sabse ahem — wo `startYMD` par chhaanti hai, to 30 Nov se 3 Dec tak ki chhutti POORI
 * November me gin jaati. Yahan har request ko mahine ke hisaab se KAAT kar gina jaata hai.
 *
 * DIN WAHI JO LEDGER GINTA HAI: `computeWorkingDays` — wahi function jo apply/approve par
 * balance kaat-ta hai, bas mahine ki hadd me clip karke. Isliye chart ka aankda aur bande
 * ke ledger ka aankda kabhi alag nahi bol sakte. Har bande ke apne weekend aur uske apne
 * holidays hi gine jaate hain (userWeekendDays), kyunki quota bhi waise hi kat-ta hai.
 *
 * WFH ALAG GINA JAATA HAI, aur jaan-boojh kar: wo chhutti hai hi nahi (uska `workingDays`
 * 0 hota hai — banda kaam kar raha hota hai, bas ghar se). Use chhutti me jodne par "aaj
 * office khaali hai" wala jhootha aankda banta.
 */
export async function teamLeaveByMonth(year = currentLeaveYear()) {
  const y = Number(year) || currentLeaveYear();
  const from = `${y}-04-01`;
  const to = `${y + 1}-03-31`;
  const todayYMD = ymdInTz(new Date());

  // Jo bhi APPROVED chhutti is window ko CHHOOTI hai (overlap, sirf shuru hone wali nahi).
  const rows = await LeaveRequest.find({
    status: 'APPROVED',
    startYMD: { $lte: to },
    endYMD: { $gte: from },
  })
    .populate('user', 'name employmentType schedule')
    .lean();

  const settings = await Setting.getSingleton();
  const holidays = await holidayYMDSet(from, to);

  // 12 khaane, Apr se Mar. `people` Set me isliye ki ek banda ek mahine me do baar chhutti
  // le to wo DO nahi, EK gina jaaye.
  const months = [];
  for (let i = 0; i < 12; i += 1) {
    const m = ((3 + i) % 12) + 1; // 4..12, phir 1..3
    const cy = m >= 4 ? y : y + 1;
    const ym = `${cy}-${String(m).padStart(2, '0')}`;
    months.push({ ym, days: 0, casual: 0, sick: 0, other: 0, wfhDays: 0, people: new Set(), wfhPeople: new Set() });
  }
  const byYM = new Map(months.map((x) => [x.ym, x]));

  for (const r of rows) {
    if (!r.user) continue; // jiska account hat chuka hai
    const weekendDays = userWeekendDays(r.user, settings);
    for (const bucket of months) {
      // Is mahine ki hadd, request ki hadd se kaat kar.
      const mStart = `${bucket.ym}-01`;
      const [cy, cm] = bucket.ym.split('-').map(Number);
      const mEnd = `${bucket.ym}-${String(new Date(Date.UTC(cy, cm, 0)).getUTCDate()).padStart(2, '0')}`;
      const s = r.startYMD > mStart ? r.startYMD : mStart;
      const e = r.endYMD < mEnd ? r.endYMD : mEnd;
      if (e < s) continue;

      if (isWFH(r.type)) {
        const { count } = computeWorkingDays({ fromYMD: s, toYMD: e, weekendDays, holidays });
        if (count > 0) { bucket.wfhDays += count; bucket.wfhPeople.add(String(r.user._id)); }
        continue;
      }
      const { count } = computeWorkingDays({ fromYMD: s, toYMD: e, halfDay: r.halfDay, weekendDays, holidays });
      if (count <= 0) continue;
      bucket.days += count;
      bucket.people.add(String(r.user._id));
      if (r.type === 'CASUAL') bucket.casual += count;
      else if (r.type === 'SICK') bucket.sick += count;
      else bucket.other += count; // retire ho chuke PAID/UNPAID — purane rows me mil sakte hain
    }
  }

  const headcount = await User.countDocuments({ isActive: true });
  return {
    year: y,
    label: `Apr ${y} – Mar ${y + 1}`,
    headcount,
    months: months.map((b) => ({
      ym: b.ym,
      // Chart ko pata hona chahiye ki konsa mahina GUZAR chuka hai aur konsa AAGE ka hai:
      // guzre mahine ka aankda "jo hua", aage ka "jo abhi se approved hai" — ye do alag
      // baatein hain aur ek hi rang me dikhana jhooth hoga.
      future: b.ym > todayYMD.slice(0, 7),
      days: Math.round(b.days * 2) / 2, // aadha din bhi ginta hai
      casual: Math.round(b.casual * 2) / 2,
      sick: Math.round(b.sick * 2) / 2,
      other: Math.round(b.other * 2) / 2,
      people: b.people.size,
      wfhDays: b.wfhDays,
      wfhPeople: b.wfhPeople.size,
    })),
  };
}
