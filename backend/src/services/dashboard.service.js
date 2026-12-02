import { Attendance } from '../models/Attendance.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { Expense } from '../models/Expense.js';
import { User } from '../models/User.js';
import { Role } from '../models/Role.js';
import { Task } from '../models/Task.js';
import { Setting } from '../models/Setting.js';
import { AuditLog } from '../models/AuditLog.js';
import { Regularization } from '../models/Regularization.js';
import { can } from '../lib/permissions.js';
import { roleLabel } from '../lib/roles.js';
import { companyDayFromYMD, ymdInTz } from '../lib/time.js';
import { joinedYMD } from '../lib/joining.js';
import { APP_LIVE_YMD } from '../lib/appLive.js';
import { leaveYearOf } from '../lib/leaveYear.js';
import { getTodayPayload, attendanceOverview } from './attendance.service.js';
import { listHolidays, maybeAnnounceBirthdays } from './holiday.service.js';
import { balanceJSONReadOnly } from './leave.service.js';
import { listVisible } from './announcement.service.js';
import { expenseSummary } from './expense.service.js';
import { computePeriod } from './report.service.js';

const COMPANY_TZ = 'Asia/Kolkata';

/**
 * The active users in the top-rank role — "CEO & President". Resolved by RANK, not by
 * a hardcoded key, so renaming the role never breaks it. A task only counts on the
 * task leaderboard if one of these people is involved in it (see taskLeaderboard).
 */
async function ownerTierUserIds() {
  const roles = await Role.find({}).select('key rank').lean();
  if (!roles.length) return [];
  // If NO role carries a numeric rank (a corrupted/hand-edited roles collection), every
  // role would tie at the default and the owner gate would silently widen to everyone.
  // An honest empty board beats a silently wrong one.
  if (!roles.some((r) => typeof r.rank === 'number')) return [];
  const minRank = Math.min(...roles.map((r) => (typeof r.rank === 'number' ? r.rank : 100)));
  const topKeys = roles.filter((r) => (typeof r.rank === 'number' ? r.rank : 100) === minRank).map((r) => r.key);
  // Deliberately NO isActive filter: owner involvement is a property of the TASK, not of
  // the person's current status. Deactivating the sole CEO account (a handover) used to
  // blank the whole task leaderboard including history.
  const users = await User.find({ role: { $in: topKeys } }).select('_id').lean();
  return users.map((u) => u._id);
}

/** [{ name, minutes }] — most overtime first, within a window of company-day instants. */
async function overtimeLeaderboard(fromDay, toDay) {
  // Over-fetch, then keep only ACTIVE users (withNames drops the rest) and take 5 — a
  // departed employee must not occupy a slot on a board the whole office sees.
  const agg = await Attendance.aggregate([
    { $match: { date: { $gte: fromDay, $lte: toDay }, overtimeMinutes: { $gt: 0 } } },
    { $group: { _id: '$user', overtimeMinutes: { $sum: '$overtimeMinutes' } } },
    { $sort: { overtimeMinutes: -1 } },
    { $limit: 10 },
  ]);
  return (await withNames(agg, (o) => ({ overtimeMinutes: o.overtimeMinutes }))).slice(0, 5);
}

/**
 * [{ name, count }] — who finished the most delegated work ON TIME.
 *
 * A completion counts only when ALL of these hold, and this is deliberately strict so
 * the board can't be gamed by handing out easy busywork:
 *   - the task was DELEGATED (assignedBy set) — your own to-dos don't count;
 *   - it had a due date, and was finished on or before it (a task with no deadline
 *     can't be "on time", so it's out);
 *   - a CEO & President is involved — they assigned it, originally assigned it before
 *     it was forwarded, or were TAGGED on it. A delegated task can now carry tagged
 *     colleagues (a CEO among them), so "leadership is in the loop" includes work they
 *     were tagged on — a senior still can't inflate a junior's rank with private
 *     busywork the leadership never sees.
 * Credit goes to whoever actually did it (completedBy), falling back to the owner.
 *
 * `range` is { from, to } YMD (this month) or null (all-time). Only the leaderboard
 * uses any of this — nothing else about tasks changes.
 *
 * `forwardedParentIds` are the tasks that were passed further down a chain. When a
 * junior finishes forwarded work, settleParent marks EVERY copy above it done and
 * credits the same doer — so counting each copy would score one piece of work two or
 * three times. Excluding the passed-on copies leaves only the copy actually worked, so
 * each real task counts once.
 */
async function taskLeaderboard(ceoIds, forwardedParentIds, range, graceDays = 0) {
  if (!ceoIds.length) return [];
  const agg = await Task.aggregate([
    {
      $match: {
        status: 'DONE',
        assignedBy: { $ne: null },
        dueYMD: { $ne: '' },
        completedAt: { $ne: null },
        _id: { $nin: forwardedParentIds }, // not a copy that was forwarded onward
        $or: [
          { assignedBy: { $in: ceoIds } },
          { originalAssignedBy: { $in: ceoIds } },
          { collaborators: { $in: ceoIds } }, // a CEO tagged on the delegated task
        ],
      },
    },
    // The day the work was DONE, in company time — the completion/approval day. For an
    // approval task that's when the assigner approved it, so a task approved after its due
    // date + grace counts as late, exactly how the bonus system and reports judge it.
    // `duePlus` shifts the due date forward by the grace days so the comparison is a plain
    // string ≤. IST throughout so it lines up with the due date's calendar, never a UTC day.
    {
      $addFields: {
        doneYMD: { $dateToString: { date: '$completedAt', format: '%Y-%m-%d', timezone: COMPANY_TZ } },
        duePlus: {
          $dateToString: {
            date: { $dateAdd: { startDate: { $dateFromString: { dateString: '$dueYMD', timezone: COMPANY_TZ } }, unit: 'day', amount: graceDays } },
            format: '%Y-%m-%d',
            timezone: COMPANY_TZ,
          },
        },
      },
    },
    {
      $match: {
        $expr: {
          $and: [
            { $lte: ['$doneYMD', '$duePlus'] }, // on or before the deadline + grace
            ...(range?.from ? [{ $gte: ['$doneYMD', range.from] }] : []),
            ...(range?.to ? [{ $lte: ['$doneYMD', range.to] }] : []),
          ],
        },
      },
    },
    { $group: { _id: { $ifNull: ['$completedBy', '$owner'] }, count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: 10 },
  ]);
  return (await withNames(agg, (o) => ({ count: o.count }))).slice(0, 5);
}

/**
 * Attach display names to an aggregation of { _id: userId, ... } — and drop rows whose
 * user is deactivated or gone. A leaderboard slot belongs to the current team; a departed
 * employee's history stays in reports, not on the board everyone sees.
 */
async function withNames(agg, extra) {
  if (!agg.length) return [];
  const users = await User.find({ _id: { $in: agg.map((o) => o._id) } }).select('name isActive').lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  return agg
    .filter((o) => byId.get(String(o._id))?.isActive !== false && byId.has(String(o._id)))
    .map((o) => ({ name: byId.get(String(o._id)).name, ...extra(o) }));
}

/**
 * Who is out today + who's about to be — approved leave and WFH only. Shown to EVERYONE
 * on the dashboard so "is X in today?" needs no page hop. Absent (an unplanned no-show)
 * is deliberately excluded: it's derived, noisy before the day ends, and a management
 * concern leadership already sees on Team / analytics.
 */
export async function whosOut(todayYMD, settings) {
  const plus7 = new Date(`${todayYMD}T00:00:00Z`);
  plus7.setUTCDate(plus7.getUTCDate() + 7);
  const in7 = plus7.toISOString().slice(0, 10);

  const [leaveToday, wfhToday, upcoming] = await Promise.all([
    LeaveRequest.find({ status: 'APPROVED', type: { $ne: 'WFH' }, startYMD: { $lte: todayYMD }, endYMD: { $gte: todayYMD } }).populate('user', 'name isActive').sort({ startYMD: 1 }),
    LeaveRequest.find({ status: 'APPROVED', type: 'WFH', startYMD: { $lte: todayYMD }, endYMD: { $gte: todayYMD } }).populate('user', 'name isActive'),
    LeaveRequest.find({ status: 'APPROVED', type: { $ne: 'WFH' }, startYMD: { $gt: todayYMD, $lte: in7 } }).populate('user', 'name isActive').sort({ startYMD: 1 }).limit(10),
  ]);

  // Deactivating someone does not cancel their already-approved leaves, so without this
  // an ex-employee kept showing to the whole company as "on leave today". Also dedupes:
  // two overlapping approved requests must not list the same person twice.
  const activeOnce = (docs) => {
    const seen = new Set();
    return docs.filter((l) => {
      if (!l.user || l.user.isActive === false) return false;
      const id = String(l.user._id);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  };

  const officeWfh = (settings.wfhDays || []).some((d) => d.ymd === todayYMD);
  return {
    onLeave: activeOnce(leaveToday).map((l) => ({ name: l.user.name, type: l.type })),
    // On an office-wide WFH day everyone is home — say it once, don't list 15 names.
    wfh: officeWfh ? [] : activeOnce(wfhToday).map((l) => l.user.name),
    officeWfh,
    upcoming: activeOnce(upcoming).map((l) => ({ name: l.user.name, type: l.type, startYMD: l.startYMD })),
  };
}

/**
 * Task + overtime leaders for one period, so each dashboard card can be browsed
 * independently. `scope`: 'all' (all-time) or 'month' (a specific 'YYYY-MM', default the
 * current month). Same shape the dashboard's own leaderboards use.
 */
export async function leadersForPeriod({ scope = 'month', month } = {}) {
  const settings = await Setting.getSingleton();
  const graceDays = Math.max(0, settings.bonus?.graceDays ?? 1);
  const ceoIds = await ownerTierUserIds();
  const forwardedParentIds = await Task.distinct('forwardedFrom', { forwardedFrom: { $ne: null } });

  if (scope === 'all') {
    const [task, overtime] = await Promise.all([
      taskLeaderboard(ceoIds, forwardedParentIds, null, graceDays),
      overtimeLeaderboard(companyDayFromYMD(APP_LIVE_YMD), companyDayFromYMD(ymdInTz(new Date()))),
    ]);
    return { scope: 'all', label: 'All time', task, overtime };
  }

  const target = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : ymdInTz(new Date()).slice(0, 7);
  const p = computePeriod('monthly', `${target}-15`);
  const [task, overtime] = await Promise.all([
    taskLeaderboard(ceoIds, forwardedParentIds, { from: p.from, to: p.to }, graceDays),
    overtimeLeaderboard(companyDayFromYMD(p.from), companyDayFromYMD(p.to)),
  ]);
  return { scope: 'month', month: target, label: p.label, task, overtime };
}

export async function buildDashboard(user) {
  const settings = await Setting.getSingleton();
  const now = new Date();
  const todayYMD = ymdInTz(now);
  const year = leaveYearOf(todayYMD); // fiscal leave year (Apr 1 – Mar 31)
  const role = user.role;

  const out = { role, roleLabel: roleLabel(role), generatedAt: now.toISOString(), company: { name: settings.companyName, currency: settings.currency } };

  // Once a day (claimed atomically), push the team a birthday wish — best-effort, and
  // must never hold up or break the dashboard.
  maybeAnnounceBirthdays().catch((e) => console.error('birthday announce failed', e?.message));

  // ── Common (everyone) ─────────────────────────────────────
  out.today = await getTodayPayload(user);
  // READ-ONLY balance, and only for roles that actually self-track: a dashboard open
  // must never CREATE a LeaveBalance row (that froze the new fiscal year's quota at
  // whatever the setting was on that person's first login), and leadership — who can
  // neither check in nor take leave — shouldn't pay these queries at all.
  const selfTracksAttendance = can(user, 'markAttendance');
  const selfTracksLeave = can(user, 'applyLeave');
  out.balance = selfTracksAttendance || selfTracksLeave ? await balanceJSONReadOnly(user, year) : null;
  /**
   * NAYE BANDE KO PEHLE DIN DEEWAR NAHI (owner, 2 Dec 2026).
   *
   * Owner ka kehna: "jo bhi new user add ho, kholte hi use itna sab ek saath saamne aa
   * jayega to wo dar jaega." Naapa gaya: ek naye TEAM bande ko paanch announcements
   * milti thin aur sabse NAYI bhi do mahine purani — jaise "Today ALL MUST WEAR BUILDIFIE
   * T-SHIRT" aur "Work from home — 2026-09-28", jo padh kar aaj ki lagti hain.
   *
   * Isliye DASHBOARD par wahi announcements aati hain jo uske juDne ke BAAD ki hain.
   *
   * JAAN-BOOJH KAR SIRF DASHBOARD: Announcements wale page par sab kuch jyon ka tyon
   * dikhta hai. Wajah ahem hai — announcement aksar KHADA NIYAM hoti hai ("har Saturday
   * T-shirt", "Pick & Drop"), khabar nahi; purani hone se wo bemaani nahi ho jaati. Use
   * poori tarah chhupa dena theek us bande se wo baat chhupa deta jise uski sabse zyada
   * zaroorat hai. Dashboard pehli nazar hai — wahan sirf uske waqt ki baat; padhna ho to
   * poori list ek tap door hai.
   *
   * `announcedAt` pehle, `createdAt` baad me: ek dohrane wali post jo aaj hi dobara gayi
   * hai wo NAYI hai, chaahe likhi mahino pehle gayi ho.
   */
  const joinedFrom = joinedYMD(user);
  out.announcements = (await listVisible(user))
    .filter((a) => {
      if (!joinedFrom) return true; // joining date hi nahi — kuch mat chhupao
      const when = a.announcedAt || a.publishAt || a.createdAt;
      return !when || ymdInTz(when) >= joinedFrom;
    })
    .slice(0, 5);
  // Goes through the service so yearly repeats are expanded. Querying the table
  // directly showed a repeating 15 August only in its anchor year and then never again,
  // because the stored endYMD stays in the past forever. A year's horizon keeps
  // "the next five, whenever they are" true without an unbounded scan.
  out.upcomingHolidays = (await listHolidays({ from: todayYMD, to: `${Number(todayYMD.slice(0, 4)) + 1}-12-31` })).slice(0, 5);
  out.myPendingLeaves = selfTracksLeave
    ? (await LeaveRequest.find({ user: user._id, status: 'PENDING' }).sort({ appliedAt: -1 })).map((l) => l.toJSON())
    : [];
  // Everyone sees who's on leave / WFH today (and who's out soon) — no role gate.
  out.whosOut = await whosOut(todayYMD, settings);

  const month = computePeriod('monthly', todayYMD);
  const monthStart = companyDayFromYMD(month.from);
  const monthEnd = companyDayFromYMD(month.to);

  // ── Leaderboards — shown to EVERYONE, no restriction ──────
  // Overtime is this month; task completions come both ways so the card can toggle
  // between this month and all-time without another request.
  const ceoIds = await ownerTierUserIds();
  const graceDays = Math.max(0, settings.bonus?.graceDays ?? 1);
  // Copies that were forwarded onward — excluded from the board so one forwarded piece
  // of work isn't counted once per link in its chain.
  const forwardedParentIds = await Task.distinct('forwardedFrom', { forwardedFrom: { $ne: null } });
  const [overtimeLeaders, taskLeadersMonth, taskLeadersAll] = await Promise.all([
    overtimeLeaderboard(monthStart, monthEnd),
    taskLeaderboard(ceoIds, forwardedParentIds, { from: month.from, to: month.to }, graceDays),
    taskLeaderboard(ceoIds, forwardedParentIds, null, graceDays),
  ]);
  out.leaderboards = {
    monthLabel: month.label,
    overtime: overtimeLeaders,
    taskMonth: taskLeadersMonth,
    taskAll: taskLeadersAll,
  };

  // Leadership holds BOTH viewEveryone and leadershipDashboard, and each block below
  // wanted the same roster — so the whole thing (every active user, the day's records,
  // settings, holidays) was built twice on the app's most-opened screen. Built once
  // here, only when somebody actually needs it.
  const needsOverview = can(user, 'viewEveryone') || can(user, 'leadershipDashboard');
  const overview = needsOverview ? await attendanceOverview(todayYMD) : null;

  // ── Manager+ (view everyone): team snapshot ───────────────
  if (can(user, 'viewEveryone')) {
    out.team = {
      total: overview.summary.total,
      // Everyone who showed up — including those working from home, who are working.
      // Without them an office-wide WFH day reads as nobody at work.
      present: overview.summary.present + overview.summary.late + (overview.summary.wfh || 0),
      late: Math.max(0, overview.summary.late - (overview.summary.excused || 0)), // excused = on-duty, not late
      absent: overview.summary.absent,
      onLeave: overview.summary.onLeave,
      wfh: overview.summary.wfh || 0,
      // Not yet arrived, but their office day isn't over either — neither present nor
      // absent. Without this the morning numbers looked like half the office vanished.
      awaited: overview.summary.awaited || 0,
      pendingApprovals: await LeaveRequest.countDocuments({ status: 'PENDING' }),
    };
    /**
     * TEAM KA OVERTIME — AAJ KA, AUR MAHINE KA BHI (owner, 2 Dec 2026).
     *
     * Owner ne pakda: "jab yahan 'Team today' likha hai to stat me 'this month' kyun
     * dikh raha hai." Baat sahi thi — is dabbe ka har doosra aankda (present, late,
     * absent, on leave, from home, not in yet) AAJ ka hai, sirf overtime mahine ka tha.
     *
     * Ab dono aate hain: card par AAJ ka, aur mahine wala uske hint me — taaki jo number
     * owner pehle se dekh rahe the wo khoye nahi. (Bande ke hisaab se mahine ka overtime
     * neeche "Overtime leaders" me pehle se hai.)
     *
     * Dono ek hi $facet me, do alag aggregate se nahi: ye poore office ki rows par chalta
     * hai, aur ek hi baar scan karna sasta hai.
     */
    const todayStart = companyDayFromYMD(todayYMD);
    const [teamOt] = await Attendance.aggregate([
      { $match: { date: { $gte: monthStart, $lte: monthEnd } } },
      {
        $facet: {
          month: [{ $group: { _id: null, overtime: { $sum: '$overtimeMinutes' } } }],
          // `date` company-day ka midnight instant hai, to aaj ki rows ki `date` theek
          // isi ek value ke barabar hoti hai — range ki zaroorat nahi.
          today: [{ $match: { date: todayStart } }, { $group: { _id: null, overtime: { $sum: '$overtimeMinutes' } } }],
        },
      },
    ]);
    out.team.overtimeMinutes = teamOt?.today?.[0]?.overtime ?? 0;
    out.team.overtimeMinutesMonth = teamOt?.month?.[0]?.overtime ?? 0;
  }

  // ── Expense viewers: month expense rollup ─────────────────
  if (can(user, 'viewExpenses')) {
    const sum = await expenseSummary({ from: month.from, to: month.to });
    out.expenses = { monthTotal: sum.total, count: sum.count, byCategory: sum.byCategory.slice(0, 6), currency: settings.currency };
  }

  // ── Leadership: rich analytics ────────────────────────────
  if (can(user, 'leadershipDashboard')) {
    const [headcount, dailySpend, openTasks, pendingApprovals, pendingApprovalsCount, recent] = await Promise.all([
      User.countDocuments({ isActive: true }),
      // This month's spend DAY BY DAY (the chart plots a line over the dates). A full
      // calendar year grouped by month left the chart all-but-empty — only the live
      // month has data — so it's the current month at daily resolution instead.
      // Gated on viewExpenses, NOT on the leadership dashboard: this is the expense
      // register at daily resolution, and the two are deliberately separate toggles. A
      // role given analytics but explicitly refused the register was still handed the
      // company's month-to-date spend, day by day, from here — while the sidebar, the
      // /expenses page and the report's expense section all correctly refused it.
      can(user, 'viewExpenses')
        ? Expense.aggregate([
          { $match: { dateYMD: { $gte: month.from, $lte: todayYMD } } },
          { $group: { _id: '$dateYMD', total: { $sum: '$amount' } } },
        ])
        : Promise.resolve(null),
      // Open DELEGATED work only — personal to-dos are private reminders leadership can
      // neither see nor act on, and they were inflating this KPI.
      Task.countDocuments({ status: 'PENDING', assignedBy: { $ne: null } }),
      LeaveRequest.find({ status: 'PENDING' }).sort({ appliedAt: -1 }).limit(6).populate('user', 'name employeeId'),
      LeaveRequest.countDocuments({ status: 'PENDING' }),
      // Recent activity is the audit feed — only fetch it for users who may view the activity log.
      can(user, 'viewAudit')
        ? AuditLog.find().sort({ createdAt: -1 }).limit(10).populate('actor', 'name')
        : Promise.resolve([]),
    ]);

    // Fill every day from the 1st to today so the line is continuous, not a dot per day
    // that happened to have an expense.
    // null (not an empty array) when they may not see expenses — an empty trend would
    // draw a flat zero line, which reads as "the office spent nothing", not "not for you".
    let dailyExpenseTrend = null;
    if (dailySpend) {
      const spentByDay = new Map(dailySpend.map((d) => [d._id, d.total]));
      dailyExpenseTrend = [];
      for (let t = Date.parse(`${month.from}T00:00:00Z`); ; t += 86400000) {
        const ymd = new Date(t).toISOString().slice(0, 10);
        if (ymd > todayYMD) break;
        dailyExpenseTrend.push({ ymd, total: spentByDay.get(ymd) ?? 0 });
      }
    }

    out.analytics = {
      headcount,
      // Working from home is working — counted in the rate, shown as its own slice.
      attendanceRate: overview.summary.total
        ? Math.round(((overview.summary.present + overview.summary.late + (overview.summary.wfh || 0)) / overview.summary.total) * 100)
        : 0,
      breakdown: {
        present: overview.summary.present + (overview.summary.excused || 0), // on-duty counts as present
        late: Math.max(0, overview.summary.late - (overview.summary.excused || 0)),
        absent: overview.summary.absent,
        onLeave: overview.summary.onLeave,
        wfh: overview.summary.wfh || 0,
        // "Not in yet" — so the donut's slices sum to the real headcount and the centre
        // %-figure stops contradicting the visible slices every morning.
        awaited: overview.summary.awaited || 0,
        // Part-timers' own off-days (HOLIDAY rows) — in summary.total but previously in
        // no slice. Derived here so the shared attendanceOverview stays untouched.
        offToday: Math.max(
          0,
          overview.summary.total -
            overview.summary.present -
            overview.summary.late -
            overview.summary.absent -
            (overview.summary.awaited || 0) -
            overview.summary.onLeave -
            (overview.summary.wfh || 0),
        ),
      },
      // The same list the common leaderboard already computed — no second query.
      overtimeLeaders: out.leaderboards.overtime,
      openTasks,
      dailyExpenseTrend,
      // Only alongside the trend, so the card can't render a title over nothing.
      expenseMonthLabel: dailyExpenseTrend ? month.label : null, // the UI titles the chart from this
      pendingApprovalsCount, // real total (the list below is capped at 6 for preview)
      /**
       * ATTENDANCE-CORRECTION KI KATAAR (owner, 2 Dec 2026) — "Attendance rate" wale card
       * ki jagah. Wo card neeche wale donut ko hi dohra raha tha (dono aaj ki hazri).
       *
       * SIRF UNHE JO FAISLA KAR SAKTE HAIN: ye kataar `approveRegularization` se khulti hai,
       * jo `leadershipDashboard` se ALAG ijaazat hai. Bina is shart ke, aisa banda ginti
       * dekhta jiske liye wo kataar khulti hi nahi — aur is file me yahi seekh pehle se
       * likhi hai (pendingApprovals wali list par): aisi ginti jiska button mana kar de,
       * koi ginti na hone se BURI hai. Jiske paas ijaazat nahi, uske payload me ye key
       * aati hi nahi, aur UI us card ko render hi nahi karta.
       *
       * Mahine ka "attendance rate" JAAN-BOOJH KAR nahi liya: gair-hazri ki row DB me hoti
       * hi nahi, to use ginne ke liye har bande ke apne working days nikaalne padte hain —
       * naapa gaya, 680-1870 ms prati dashboard load. Ye ginti 52 ms hai.
       */
      ...(can(user, 'approveRegularization')
        ? { correctionsPending: await Regularization.countDocuments({ status: 'PENDING' }) }
        : {}),
      pendingApprovals: pendingApprovals.map((l) => ({
        id: l.id,
        name: l.user?.name ?? '—',
        type: l.type,
        startYMD: l.startYMD,
        endYMD: l.endYMD,
        days: l.workingDays,
      })),
      // Only present when the user may view the activity log (see fetch above).
      ...(can(user, 'viewAudit')
        ? {
            recentActivity: recent.map((a) => ({
              action: a.action,
              actor: a.actor?.name ?? 'System',
              entityType: a.entityType,
              createdAt: a.createdAt,
            })),
          }
        : {}),
    };
  }

  return out;
}
