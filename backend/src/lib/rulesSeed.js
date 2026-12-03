/**
 * The office Rules & Regulations the page starts with — written once, then owned by the
 * CEO & President through the page's add/edit/delete controls (this seed never runs again
 * after the first time; see ensureSeeded in rules.controller).
 *
 * {placeholders} are resolved LIVE per viewer when served: timings come from the viewer's
 * OWN shift (a part-timer sees their hours, not the office default) and every point value
 * comes from the current bonus settings — so leadership changing a value in Settings
 * updates this page by itself, and the text never goes stale.
 */
export const DEFAULT_RULE_SECTIONS = [
  {
    title: 'To-Do & Tasks',
    icon: 'ListTodo',
    rules: [
      { text: 'Everyone has a To-Do page. Add your own tasks with a due date and tick them off as you finish — this is your personal work list.' },
      { text: 'Seniors can assign tasks to their team. Only ASSIGNED tasks earn or cut points — and only if the CEO & President can see the task: they assigned it themselves, or at least one of them is TAGGED on it. If a senior assigns work to a junior WITHOUT tagging a CEO/President, that task earns no points either. Personal to-dos never affect points.' },
      { text: 'POINTS ELIGIBILITY: a task counts for points ONLY when the CEO & President can see it — either they assigned it themselves, or at least one of them is TAGGED on the task. Without that, the task is fully outside the points system: no rewards, no penalties, and it never appears on the leaderboard.' },
      { text: 'Every assigned task should carry a due date. Finish the work and submit it on or before that date. A task handed out WITHOUT a due date is outside the points system altogether — it earns nothing and costs nothing, because there is no deadline to be on time against.' },
      { text: 'Tasks that need approval count as DONE on the day they are APPROVED, not the day you submit — so submit early enough for your senior to review.' },
      { text: 'Assigned task done on time: +{onTimePoints} points.' },
      { text: 'Assigned task NOT done by the due date: −{latePoints} points are cut the very next day.' },
      { text: 'After that, −{overdueDailyPoints} point more is cut every WORKING day until the task is done and approved — Sundays, weekly-offs and holidays are skipped. The longer it sits, the more it costs.' },
      { text: 'Finishing an assigned task late gives −{latePoints} instead of the on-time reward.' },
      { text: 'Forwarding: you can pass an assigned task down to a junior. If the work finishes on time, the forwarder earns +{forwardOnTimePoints} points; if it finishes late, the forwarder loses {forwardLatePoints} points. Nobody is paid until the task is approved at the top of the chain.' },
      { text: 'Hand work to a junior and tag a CEO or President on it: when that task is completed you earn +{assignTaskDonePoints} points — whether it finished on time or late. Handing work out is never penalised. The CEO & President earn this on work they assign too. Applies to work assigned from 1 August 2026.' },
      { text: 'Once you have assigned a task, its due date is FINAL — you cannot move it, earlier or later. Only the CEO & President can change a due date. Applies to work assigned from 1 August 2026.' },
      { text: 'You can tag colleagues on a task to keep them informed — tagged people only stay in the loop; the task is not their responsibility.' },
    ],
  },
  {
    title: 'Attendance & Timing',
    icon: 'CalendarClock',
    rules: [
      { text: 'Your office hours: {workStart} to {workEnd}. This shows YOUR OWN shift — if your timing differs from the office default, your timing is what counts.' },
      { text: 'Check in when you arrive and check out when you leave, every working day, from the Attendance page.' },
      { text: 'Checking in after your start time{graceNote} counts as LATE and cuts −{lateArrivalPoints} point(s). Check in after {lateSecondMark} — more than a full hour past your start — and another −{lateArrivalPoints} is cut, −{lateMaxPoints} in all; that is the most a late morning costs, however late it gets. Even one minute past a mark counts. Applies from 13 September 2026.' },
      { text: 'Working the AFTERNOON half of a half-day leave: you are due at {afternoonStart} sharp — there is no grace. Check in after it and −{lateArrivalPoints} point(s) are cut, and −{lateArrivalPoints} more at every hour mark after that ({afternoonMarks}) until you have checked in — right up to your end time. Working the MORNING half of a half-day is never counted late. Applies from 13 September 2026.' },
      { text: 'Being on time 6 working days in a row earns +{streakPoints} points — and then the count starts again towards the next 6. A late arrival or an unexplained absence resets the count to 0, and the very next day starts a fresh one. Sundays, holidays, approved leave and WFH neither break the run nor count towards the 6.' },
      { text: 'Perfect attendance for the WHOLE month (no absents, no lates) earns +{perfectMonthPoints} bonus points when the month ends.' },
      { text: 'A working day with no attendance and no approved leave counts as ABSENT and cuts −{absentPoints} point(s). If you cannot come, apply for leave — never just skip.' },
    ],
  },
  {
    title: 'Overtime',
    icon: 'Clock',
    rules: [
      { text: 'Overtime means working past your own office end time ({workEnd}). It follows YOUR shift — if your hours differ, overtime counts after YOUR end time, not the office default.' },
      { text: 'On a normal working day overtime begins {overtimeAfterNote} — anything before that is not overtime.' },
      // Owner ka niyam, 12 Oct 2026 — 1 October se laagu. Tareekh hardcode hai kyunki
      // ruleTokens me koi date token nahi hai; late ladder ne bhi yahi kiya tha.
      { text: 'If you come in on a day you were NOT due — a company holiday, your own weekly off, or your birthday — the WHOLE day counts as overtime, from check-in to check-out. Your shift end does not apply on such a day. Applies from 1 October 2026.' },
      { text: 'Every full hour of overtime earns +{overtimeHourPoints} point(s). Overtime is totalled once for the whole month, not day by day.' },
    ],
  },
  {
    title: 'Leaves',
    icon: 'CalendarDays',
    rules: [
      { text: 'You get {annualLeaveQuota} paid leaves per financial year (1 April – 31 March).' },
      { text: 'Out of these, use up to 12 freely through the year.' },
      { text: 'The leaves above 12 — normally 6 — are your savings: whatever you do NOT use out of them by year end is paid back as a separate incentive, for exactly that many days (6 left = 6 days of incentive, 5 left = 5, and so on).' },
      { text: 'Apply for leave IN ADVANCE from the Leaves page. Leave is deducted only when it is approved.' },
      { text: 'Give at least ONE WEEK’s notice for planned leave — apply seven days or more before the first day you want off, so your work can be covered while you are away. A request made with less notice may be refused. Sudden illness or a genuine emergency is the exception: apply as soon as you can, even on the day itself. Applies from 3 December 2026.' },
      { text: 'A half-day leave costs half a day from your balance.' },
      { text: 'Take no leave in a whole month and you earn +{noLeavePoints} bonus points when that month ends.' },
    ],
  },
  {
    title: 'Work From Home',
    icon: 'Home',
    rules: [
      { text: 'WFH is for genuine need only — when coming to office is truly not possible.' },
      { text: 'You can take up to {wfhCap} work-from-home days per year (1 April – 31 March).' },
      { text: 'A WFH request needs approval like a leave. An approved WFH day counts as a WORKED day — it is neither absent nor leave.' },
    ],
  },
  {
    title: 'Birthday',
    icon: 'Cake',
    rules: [
      { text: 'Your birthday is an OPTIONAL holiday: come to office if you like, or take the day off — your choice.' },
      { text: 'A birthday day off does not touch your leave balance and never counts as absent.' },
    ],
  },
  {
    title: 'Points & Rewards',
    icon: 'Award',
    rules: [
      { text: 'Leadership sets what every action is worth in Settings. All point values on this page are LIVE — when leadership changes a value, this page updates by itself.' },
      { text: 'Points reset every month. A POSITIVE balance is paid out and does not roll over to the next month.' },
      { text: 'A NEGATIVE month stays in that month — it does NOT carry into the next month. Every month starts fresh from zero. A negative month simply pays ₹0 — pay is never cut.' },
      { text: 'Each point is worth ₹{rupeesPerPoint} right now. The per-point rate can change from month to month — the current rate always shows here and on the Rewards page.' },
      { text: 'See the Rewards page for your live balance, the full price list and your point-by-point breakdown.' },
    ],
  },
];
