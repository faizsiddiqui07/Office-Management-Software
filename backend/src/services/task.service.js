import { randomUUID } from 'node:crypto';
import { Task } from '../models/Task.js';
import { User } from '../models/User.js';
import { Setting } from '../models/Setting.js';
import { Notification, notify, clearNotificationsFor } from '../models/Notification.js';
import { roleLabel, isOwnerRole } from '../lib/roles.js';
import {
  approverIdsFor, canReviewTask, chainOwnersOf, chainOwnersByRoot,
  canSignOffEarly, unsignedBelow, unsignedBelowByRoot,
} from '../lib/taskApprovers.js';
import { can } from '../lib/permissions.js';
import { companyDayFromYMD, ymdInTz, dayInWords, COMPANY_TZ } from '../lib/time.js';
import { onAssignedTaskDone, onAssignedTaskUndone, rebuildOverdueForTask } from './bonus.service.js';

function httpError(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A notification link that opens the EXACT task, not just the To-Do page. The client
 * reads `?task=<id>` and pops that task's detail dialog on the right tab. `assigned` picks
 * the "Assigned by me" tab (for the person who handed the work out); everyone else lands
 * on "My tasks". A removed task has no id to open, so it falls back to the plain page.
 */
export const todoLink = (id, assigned = false) =>
  (id ? `/todo?${assigned ? 'tab=assigned&' : ''}task=${id}` : assigned ? '/todo?tab=assigned' : '/todo');

/**
 * The same link for a TAGGED colleague. Their task lives on its own tab now, and each
 * tab loads its own list — without the tab the notification would land on "My tasks",
 * whose list no longer contains the task, and the detail dialog would never open.
 */
export const taggedLink = (id) => (id ? `/todo?tab=tagged&task=${id}` : '/todo?tab=tagged');

/** The "please approve this" bell, to the assigner AND every tagged colleague. */
async function notifyApprovers(task, title) {
  // The chain sweep matters here: an assignee can forward the work to the very colleague
  // who was tagged to approve it, and telling that person to "approve this" would send
  // them to a button that refuses them.
  const chain = await chainOwnersOf(task._id);
  for (const uid of approverIdsFor(task, chain)) {
    const mine = String(uid) === String(task.assignedBy);
    // eslint-disable-next-line no-await-in-loop
    await notify({
      user: uid,
      // Its own type (not TASK_ASSIGNED, which also means "new task"/"tagged you") so
      // withdrawing/deciding can clear THIS without touching the assignment notice.
      type: 'TASK_APPROVAL',
      ...taskNews(task.title, title),
      // Each person's own tab: the assigner's copy lives under "Assigned by me", a tagged
      // colleague's under "Shared with me". The wrong tab opens a list the task isn't in
      // and the dialog never appears.
      link: mine ? todoLink(task._id, true) : taggedLink(task._id),
      entityType: 'Task',
      entityId: task._id,
    });
  }
}

/**
 * The end-of-day round-up: who finished what TODAY, person by person.
 *
 * Read live off the tasks every time it's asked for — nothing is stored, nothing is
 * kept. The owners see it once in the evening and it is gone; the only thing recorded
 * anywhere is a flag in their own browser saying they've closed today's.
 *
 * A task counts on the day the person actually DID it — for an approval task that's the
 * day they submitted, not the day it was signed off — the same rule the leaderboard and
 * the bonus system use, so the three never tell different stories. Copies that were
 * forwarded onward are left out: finishing at the bottom of a chain marks every copy
 * above it done as well, and one piece of work should appear once.
 */
/**
 * A task's news, shaped for where it is actually read.
 *
 * Android puts a notification's first line in bold and greys the second, and the app's own
 * bell list does exactly the same — both cut each to ONE line. The sentence used to go
 * first ("New task from ADMIN. CONTROLLER") and the task's own name second, so the part
 * that never changes was bold and truncated while the actual news sat small and grey
 * underneath. Owner showed a screenshot of it (2 Nov 2026). Now the task leads and the
 * sentence explains it.
 *
 * `due` goes through dayInWords, so it reads "due tomorrow" rather than "due 2026-11-04":
 * a date somebody has to decode is a date they skim past.
 */
export const taskNews = (taskTitle, sentence, { due, note } = {}) => ({
  title: taskTitle,
  message: [sentence, due ? `due ${dayInWords(due)}` : '', note].filter(Boolean).join(' \u00b7 '),
});

/**
 * Deadline khiskne ki khabar — EK hi jagah se, taaki assigner, assignee aur tag kiye hue
 * log teeno ek hi baat padhein (owner ka faisla, 26 Nov 2026).
 *
 * "Kab se kab" dono likhe jaate hain. Sirf nayi date likhne se bande ko ye pata nahi
 * chalta ki use aage khiskaya gaya hai ya peechhe — aur wahi sabse ahem baat hai.
 * Date poori tarah hata di gayi ho to "removed", aur pehle koi date thi hi nahi to
 * "was" wala hissa aata hi nahi.
 */
export const dueMoveNews = (taskTitle, actorName, from, to) =>
  taskNews(
    taskTitle,
    to ? `${actorName} moved the deadline` : `${actorName} removed the deadline`,
    { due: to, note: from ? `was ${dayInWords(from)}` : '' },
  );

export async function eodDigest(dateYMD) {
  const forwardedParentIds = await Task.distinct('forwardedFrom', { forwardedFrom: { $ne: null } });
  const rows = await Task.aggregate([
    { $match: { status: 'DONE', completedAt: { $ne: null }, _id: { $nin: forwardedParentIds } } },
    { $addFields: { doneYMD: { $dateToString: { date: '$completedAt', format: '%Y-%m-%d', timezone: COMPANY_TZ } } } },
    { $match: { doneYMD: dateYMD } },
    { $group: { _id: { $ifNull: ['$completedBy', '$owner'] }, titles: { $push: '$title' } } },
  ]);
  if (!rows.length) return { dateYMD, people: [], total: 0 };

  const users = await User.find({ _id: { $in: rows.map((r) => r._id) } }).select('name employeeId').lean();
  const byId = new Map(users.map((u) => [String(u._id), u]));
  const people = rows
    .map((r) => ({
      name: byId.get(String(r._id))?.name ?? '—',
      employeeId: byId.get(String(r._id))?.employeeId ?? '',
      tasks: r.titles,
    }))
    .filter((p) => p.name !== '—')
    // Most done first, then alphabetically — the list reads as a ranking, not a dump.
    .sort((a, b) => b.tasks.length - a.tasks.length || a.name.localeCompare(b.name));

  return { dateYMD, people, total: people.reduce((s, p) => s + p.tasks.length, 0) };
}

/**
 * Can `actor` delegate a task to `target`? Purely per-person: leadership sets
 * each user's taskAssign access (Users → Edit) — NONE / ALL / SELECTED people.
 */
export function canAssignTo(actor, target) {
  if (String(actor._id) === String(target._id)) return false;
  const ta = actor.taskAssign || {};
  if (ta.mode === 'ALL') return true;
  if (ta.mode === 'SELECTED') return (ta.users || []).some((id) => String(id) === String(target._id));
  return false;
}

/** Whether the actor can assign work to anyone at all (drives the UI button). */
export function canAssignAny(actor) {
  const ta = actor.taskAssign || {};
  return ta.mode === 'ALL' || (ta.mode === 'SELECTED' && (ta.users || []).length > 0);
}

/** Active users the actor may assign tasks to (per canAssignTo above). */
export async function assignableUsers(actor) {
  const users = await User.find({ isActive: true, _id: { $ne: actor._id } }).select('name designation role').sort({ name: 1 });
  return users
    .filter((u) => canAssignTo(actor, u))
    .map((u) => ({ id: u.id, name: u.name, designation: u.designation || '', role: u.role, roleLabel: roleLabel(u.role), isOwner: isOwnerRole(u.role) }));
}

/**
 * Everyone in the office, for tagging — anyone can be a colleague on a task.
 * `isOwner` marks the CEO & President tier, so the assign dialog can tell the assigner
 * whether the task will count for points (resolved by ROLE here, never by a role name
 * hard-coded in the client).
 */
export async function taggableUsers(actor) {
  const users = await User.find({ isActive: true, _id: { $ne: actor._id } }).select('name designation role').sort({ name: 1 });
  return users.map((u) => ({ id: u.id, name: u.name, designation: u.designation || '', role: u.role, roleLabel: roleLabel(u.role), isOwner: isOwnerRole(u.role) }));
}

/**
 * Validate & normalise a list of colleague ids the actor wants to tag on their own
 * task. Deliberately NOT the delegation ACL: tagging says "this person is working on
 * this with me", which is a fact about who is involved, not an instruction — so anyone
 * in the office can be tagged, while handing work TO someone still needs assign access.
 * Drops self, dedupes, and rejects the whole set if an id isn't a real active person.
 *
 * `alreadyOn` — people already tagged on this task. They stay even if they have since
 * been deactivated: an edit dialog sends the whole list back, so demanding that every
 * name still be active meant one departed colleague froze the task forever ("one of the
 * people you tagged was not found", with nothing on screen to tell you who). Same rule
 * the reassignment path already uses for existing assignees. Newly added names must of
 * course be real and active.
 */
async function resolveCollaborators(actor, ids, alreadyOn = []) {
  if (!Array.isArray(ids) || !ids.length) return [];
  const uniq = [...new Set(ids.map(String))].filter((id) => id !== String(actor._id));
  if (!uniq.length) return [];
  const users = await User.find({ _id: { $in: uniq } }).select('_id isActive');
  const keep = new Set(alreadyOn.map(String));
  if (users.length !== uniq.length || users.some((u) => !u.isActive && !keep.has(String(u._id)))) {
    throw httpError(404, 'NOT_FOUND', 'One of the people you tagged was not found');
  }
  return users.map((u) => u._id);
}

/**
 * Create a task. Returns `{ tasks: [...] }` — one entry, except when delegating the
 * same work to several people at once (then one independent task per person).
 */
/**
 * Reminder ka saaf hissa, jo seedha Task par likha ja sake.
 *
 * Key BHEJI GAYI hai ya nahi, uska farak rakha jaata hai (`!== undefined`): update par
 * jo bheja hi nahi gaya use chhedna nahi hai, warna ek field ka save doosre ko uda deta.
 */
function reminderPatch(data) {
  const out = {};
  if (data.remindTimes !== undefined) {
    // Dedupe + sort + 3 ki hadd (owner ki chuni hui). Sort isliye ki chip hamesha
    // subah-se-shaam ke kram me dikhein, jis kram me type kiya us kram me nahi.
    out.remindTimes = [...new Set((data.remindTimes || []).filter(Boolean))].sort().slice(0, 3);
  }
  if (data.remindDayBefore !== undefined) out.remindDayBefore = !!data.remindDayBefore;
  return out;
}

export async function createTask(actor, data) {
  const reminders = reminderPatch(data);
  // `assignTo` may be a single id or a list. Delegating to one or more people creates
  // an independent task each (each person owns and completes their own copy).
  const rawAssign = Array.isArray(data.assignTo) ? data.assignTo : data.assignTo ? [data.assignTo] : [];
  const assigneeIds = [...new Set(rawAssign.map(String))].filter((id) => id && id !== String(actor._id));

  if (assigneeIds.length) {
    const targets = await User.find({ _id: { $in: assigneeIds }, isActive: true });
    if (targets.length !== assigneeIds.length) throw httpError(404, 'NOT_FOUND', 'One of the selected people was not found');
    for (const t of targets) {
      if (!canAssignTo(actor, t)) {
        throw httpError(403, 'FORBIDDEN', 'You don’t have access to assign work to one of the selected people — ask leadership to grant it');
      }
    }

    // Link the copies only when there are 2+ — so the assigner can later edit them
    // all at once. A lone delegate has no siblings, so no batch.
    const batch = targets.length > 1 ? randomUUID() : '';

    // Tagged colleagues are for awareness, not for doing the work — anyone in the
    // office can be tagged (a CEO too), same rule as a personal task. They ride on
    // every copy so a tagged person sees the work whoever it was handed to.
    const collaborators = (await resolveCollaborators(actor, data.collaborators))
      .filter((cid) => !assigneeIds.includes(String(cid))); // an assignee isn't also a bystander

    const created = [];
    for (const target of targets) {
      const task = await Task.create({
        title: data.title,
        notes: data.notes || '',
        dueYMD: data.dueYMD || '',
        owner: target._id,
        assignedBy: actor._id,
        collaborators,
        assignBatch: batch,
        requiresApproval: !!data.requiresApproval,
        status: 'PENDING',
        // Kaam dete waqt hi yaad ka waqt set ho jaata hai (owner, 19 Nov 2026).
        // Yaad JISKO kaam mila usi ke phone par jaati hai, dene wale ke nahi.
        ...reminders,
      });
      await notify({
        user: target._id,
        type: 'TASK_ASSIGNED',
        ...taskNews(data.title, `New task from ${actor.name}`, { due: data.dueYMD }),
        link: todoLink(task._id),
      });
      await task.populate('owner', 'name');
      await task.populate('assignedBy', 'name');
      created.push(task.toJSON());
    }
    // Tell each tagged person ONCE, not once per assignee copy. They see it in "Shared
    // with me"; open the first copy (the tag rides every copy of a multi-assign batch).
    for (const cid of collaborators) {
      await notify({
        user: cid,
        type: 'TASK_ASSIGNED',
        ...taskNews(data.title, `${actor.name} tagged you`),
        link: taggedLink(created[0]?.id),
      });
    }
    return { tasks: created };
  }

  // A personal task the actor keeps in their own to-do can tag teammates who are
  // also working on it (shared task) — they'll see it in "assigned to me".
  const collaborators = await resolveCollaborators(actor, data.collaborators);
  const task = await Task.create({
    title: data.title,
    notes: data.notes || '',
    dueYMD: data.dueYMD || '',
    owner: actor._id,
    assignedBy: null,
    collaborators,
    status: 'PENDING',
    ...reminders,
  });
  for (const cid of collaborators) {
    await notify({
      user: cid,
      type: 'TASK_ASSIGNED',
      ...taskNews(data.title, `${actor.name} tagged you`, { due: data.dueYMD }),
      link: taggedLink(task._id),
    });
  }

  await task.populate('owner', 'name');
  await task.populate('assignedBy', 'name');
  await task.populate('collaborators', 'name');
  return { tasks: [task.toJSON()] };
}

async function populated(task) {
  await task.populate('owner', 'name');
  await task.populate('assignedBy', 'name');
  await task.populate('collaborators', 'name');
  // Bina iske task par sirf ek id aati hai aur "kisne badli" likha hi nahi ja sakta.
  await task.populate('dueChange.by', 'name');
  await task.populate('completedBy', 'name');
  await task.populate('approvedBy', 'name');
  await task.populate('originalAssignedBy', 'name');
  return task.toJSON();
}

/**
 * One task, fully populated, for a detail view (e.g. clicking a task on the Rewards
 * page). Readable by anyone connected to the task — its owner, assigner, a collaborator,
 * whoever completed or approved it, the person who first set it in motion — or by
 * leadership who can see everyone's work. Everyone else is refused, so a task id can't be
 * probed for someone else's private notes.
 */
export async function getTaskDetail(actor, id) {
  const task = await Task.findById(id);
  if (!task) throw httpError(404, 'NOT_FOUND', 'Task not found');
  const me = String(actor._id);
  const linked = [task.owner, task.assignedBy, task.completedBy, task.approvedBy, task.originalAssignedBy]
    .filter(Boolean)
    .map(String);
  const isCollaborator = (task.collaborators || []).some((c) => String(c) === me);
  const canSeeAll = can(actor, 'viewEveryone') || can(actor, 'manageSettings');
  if (!linked.includes(me) && !isCollaborator && !canSeeAll) {
    throw httpError(403, 'FORBIDDEN', 'You don’t have access to this task');
  }
  return populated(task);
}

/**
 * One job handed to several people is several copies, and each person ticks their own.
 * That is deliberate — but it used to happen in silence. A teammate would finish, the
 * work looked handled, and the copy still sitting open kept collecting its daily
 * overdue penalty for someone who believed it had been dealt with. So whenever any
 * copy in a batch closes, tell whoever is still holding an open one.
 *
 * Best-effort, and deliberately once-per-copy: "done" is a toggle, and a bell that
 * refills every time somebody taps it twice is noise, not a reminder.
 */
async function nudgeBatchSiblings(task, doerName) {
  if (!task.assignBatch) return;
  const open = await Task.find({
    assignBatch: task.assignBatch,
    assignedBy: task.assignedBy,
    _id: { $ne: task._id },
    status: 'PENDING',
  }).select('_id owner title status requiresApproval submittedAt');
  // A copy that was passed further down is no longer its holder's to deliver — it costs
  // them nothing and closes when the person below finishes, so nudging them would be
  // chasing the wrong desk.
  const passedOn = new Set((await Task.find({ forwardedFrom: { $in: open.map((t) => t._id) } }).select('forwardedFrom').lean())
    .map((k) => String(k.forwardedFrom)));
  for (const sib of open) {
    // Submitted and waiting on the assigner is not "still to do" — that person has
    // finished their part, and nudging them would be blaming them for someone else's queue.
    if (sib.awaitingApproval) continue;
    if (passedOn.has(String(sib._id))) continue;
    const already = await Notification.exists({
      user: sib.owner, entityType: 'Task', entityId: sib._id, type: 'TASK_BATCH_PENDING',
    });
    if (already) continue;
    await notify({
      user: sib.owner,
      type: 'TASK_BATCH_PENDING',
      ...taskNews(task.title, `${doerName} finished — yours is still open`),
      // Their OWN copy, never the one that just closed: the link has to land on the
      // thing they can actually tick.
      link: todoLink(sib._id),
      entityType: 'Task',
      entityId: sib._id,
    });
  }
}

export async function setStatus(actor, id, status) {
  const task = await Task.findById(id);
  if (!task) throw httpError(404, 'NOT_FOUND', 'Task not found');
  const isOwner = String(task.owner) === String(actor._id);
  const isCollaborator = (task.collaborators || []).some((c) => String(c) === String(actor._id));
  const isAssigner = task.assignedBy && String(task.assignedBy) === String(actor._id);
  // On a shared PERSONAL task (no assigner) a tagged teammate co-owns it — whoever
  // finishes it closes it for everyone. But on a DELEGATED task, tagging is only for
  // awareness: the assignee does the work, so a collaborator must NOT be able to
  // complete it (bypassing the assignee and the approval gate) or reopen it.
  const sharedPersonal = !task.assignedBy;
  if (!isOwner && !(isCollaborator && sharedPersonal)) {
    throw httpError(403, 'FORBIDDEN', 'Only the task owner can update this task');
  }

  const wantDone = status === 'DONE';

  // ── No-op guard ──────────────────────────────────────────
  // Asking for the status it already has is not a state change, and it must not be
  // treated as one. Two real bugs lived here:
  //  - PENDING -> PENDING fell through to the "reopen" branch and ran
  //    onAssignedTaskUndone, which DELETES the task's point entries. An assignee could
  //    call it daily to wipe their own accumulated overdue drips (the daily scan only
  //    re-writes the mark and TODAY's drip, so the older days were gone for good).
  //  - DONE -> DONE overwrote completedAt/completedBy, so a retry or double-tap after
  //    the deadline re-scored an on-time award into a late penalty, and on a forwarded
  //    copy it replaced the real doer with whoever tapped.
  // A submitted task is excluded: "done" on it is the withdraw/resubmit flow below.
  if (!task.awaitingApproval && ((wantDone && task.status === 'DONE') || (!wantDone && task.status === 'PENDING'))) {
    return populated(task);
  }

  // ── Work handed further down ─────────────────────────────
  // A copy that was forwarded is not this person's to finish: the chain closes when the
  // person they forwarded to finishes (settleParent walks it up). Without this guard the
  // forwarder could mark their own copy done and the payout would pay the WHOLE tree,
  // including a junior whose copy is still pending — points for work nobody did.
  if (wantDone) {
    const openChild = await Task.findOne({ forwardedFrom: task._id, status: { $ne: 'DONE' } }).select('_id');
    if (openChild) {
      throw httpError(409, 'FORWARDED_OPEN', 'You forwarded this task — it closes when the person you forwarded it to finishes');
    }
  }

  // Approval gate: when the assigner required approval, the assignee marking "done"
  // SUBMITS for review instead of closing it. It sits as "awaiting approval" until the
  // assigner approves/rejects (reviewTask). The submit time is the on-time reference so
  // a slow approval never turns on-time work into "late".
  if (wantDone && task.requiresApproval && task.assignedBy && isOwner && task.status !== 'DONE') {
    // Already submitted? Re-submitting would reset its place in the approver's queue and
    // send them a duplicate notification.
    if (task.submittedAt) return populated(task);
    task.submittedAt = new Date();
    task.rejectionReason = '';
    await task.save();
    await notifyApprovers(task, `${actor.name} submitted work for approval`);
    return populated(task);
  }

  // Withdraw a pending submission (assignee pulls it back before it's reviewed).
  if (!wantDone && task.awaitingApproval) {
    task.submittedAt = null;
    await task.save();
    // Pulled back before review — take "approve this" out of the assigner's bell.
    await clearNotificationsFor('Task', task._id, { types: ['TASK_APPROVAL'] });
    return populated(task);
  }

  task.status = wantDone ? 'DONE' : 'PENDING';
  task.completedAt = wantDone ? new Date() : null;
  task.completedBy = wantDone ? actor._id : null;
  if (!wantDone) { task.submittedAt = null; task.approvedBy = null; } // reopening clears the submission/approval trail

  await task.save();

  if (task.status === 'DONE') {
    if (task.assignedBy && !isAssigner) {
      await notify({ user: task.assignedBy, type: 'TASK_DONE', ...taskNews(task.title, `${actor.name} completed it`), link: todoLink(task._id, true), entityType: 'Task', entityId: task._id });
    }
    // Legacy shared "collaborator" task (single doc, tagged teammates) → tell the others.
    const involved = new Set([String(task.owner), ...(task.collaborators || []).map(String)]);
    involved.delete(String(actor._id));
    for (const uid of involved) {
      await notify({ user: uid, type: 'TASK_DONE', ...taskNews(task.title, `${actor.name} completed this shared task`), link: todoLink(task._id), entityType: 'Task', entityId: task._id });
    }
    // This copy is closed — its own "yours is still open" has nothing left to point at.
    await clearNotificationsFor('Task', task._id, { types: ['TASK_BATCH_PENDING'] });
    try { await nudgeBatchSiblings(task, actor.name); } catch (e) { console.error('batch nudge failed', e?.message); }
  } else {
    /**
     * DOBARA KHOL DIYA — "ho gaya" wali khabar ab jhooth hai, bell se hatao.
     * (Owner ne pakda, 1 Dec 2026.)
     *
     * KYA HO RAHA THA: apne personal task par kisi ko TAG kiya ho, aur use "done" kar do —
     * to har tagged bande ko "X completed this shared task" wali khabar jaati hai (aur
     * phone par push bhi). Phir Undo dabao — task wapas khul jaata, par wo khabar unki
     * bell me PADI REH JAATI. UI Undo ka vaada karta hai (`canUndo: !t.assignedBy`) par wo
     * vaada aadha hi nibhta tha.
     *
     * YE AKELE KAAFI NAHI THA: un do notify calls par task ka NISHAAN (entityType/entityId)
     * laga hi nahi tha, to `clearNotificationsFor` unhe dhoondh hi nahi sakta tha. Dono
     * (aur baaki TASK_DONE wali jagah bhi) ab nishaan ke saath jaati hain — wahi tareeka jo
     * TASK_APPROVAL aur TASK_BATCH_PENDING par pehle se chal raha hai.
     *
     * Push ka `tag` bhi isi nishaan se banta hai, aur wo FAYDE ka hai: ek hi task ke baare
     * me agli khabar purani ko badal deti hai, aur `renotify: true` hone se phone phir bhi
     * bajta hai (dekho models/Notification.js). Jo ja chuki wo wapas nahi aati — ye sirf
     * bell saaf karta hai, phone ki purani notification nahi.
     */
    await clearNotificationsFor('Task', task._id, { types: ['TASK_DONE'] });
  }

  // Bonus points: award/penalise the assignee (best-effort — a points hiccup must never
  // block the task update).
  try {
    if (task.status === 'DONE') await onAssignedTaskDone(task);
    else await onAssignedTaskUndone(task._id);
  } catch (e) {
    console.error('bonus hook (setStatus) failed', e?.message);
  }

  // Finishing forwarded work settles the copy it came from — through that person's
  // own approval if one was asked for. Best-effort: their chain must never block this.
  if (task.status === 'DONE') {
    try { await settleParent(task); } catch (e) { console.error('forward settle failed', e?.message); }
  }

  return populated(task);
}


/**
 * The assigner reviews an approval-required task the assignee has submitted:
 * approve → it's DONE (credited to the assignee, on-time judged from the approval day),
 * reject → back to the assignee's to-do with the reason.
 */
export async function reviewTask(actor, id, approve, reason) {
  // NEVER load this with a projection. The scoring hook below reads `assignBatch` off this
  // very document to pay the assigner once per delegation rather than once per copy — a
  // .select() that drops it turns one +3 into one +3 PER PERSON the work went to.
  const task = await Task.findById(id);
  if (!task) throw httpError(404, 'NOT_FOUND', 'Task not found');
  const isAssigner = task.assignedBy && String(task.assignedBy) === String(actor._id);
  // Tagged colleagues can sign off too (owner's rule, 8 Sep 2026): the point of tagging
  // someone senior is that the work doesn't sit waiting when the assigner is away. The
  // whole rule — including who is excluded for having done the work themselves — lives
  // in lib/taskApprovers.js, so this guard, the bell and the Approve button cannot drift.
  const chain = await chainOwnersOf(task._id);
  const mayReview = approverIdsFor(task, chain).includes(String(actor._id));
  if (!mayReview) {
    // Separate the two refusals, because they mean very different things to the person
    // reading them: "this isn't yours to sign" versus "you can't sign your own work".
    const didIt = String(task.owner) === String(actor._id)
      || (task.completedBy && String(task.completedBy) === String(actor._id))
      || chain.has(String(actor._id));
    throw didIt
      ? httpError(403, 'FORBIDDEN', 'You did this work — somebody else has to sign it off')
      : httpError(403, 'FORBIDDEN', 'Only the person who assigned this task, or someone tagged on it, can review it');
  }
  /**
   * ── CEO & President signing off over a stuck middle link (owner's rule, 27 Oct 2026) ──
   *
   * Kalpana → Priyanshi → Mariya, approval on at both steps. Mariya submits; until
   * Priyanshi signs, settleParent leaves Kalpana's copy un-submitted, so she has nothing
   * to approve and the job waits on one person. A CEO & President may now sign the whole
   * run themselves. The WORK still has to be finished — `unsignedBelow` returns null the
   * moment anyone below is actually working, and we fall through to the old refusals.
   */
  let signedEarly = [];
  if (approve && !task.awaitingApproval && canSignOffEarly(task, actor, chain)) {
    const pending = await unsignedBelow(task._id);
    if (pending?.length) {
      // Deepest first, so each sign-off's own settleParent lifts the copy above it — the
      // same path a real approval takes, rather than a second way of closing a chain.
      for (const node of pending) {
        // eslint-disable-next-line no-await-in-loop
        const copy = await Task.findById(node._id);
        if (!copy || copy.status === 'DONE') continue; // a parent the cascade already closed
        copy.status = 'DONE';
        copy.completedAt = new Date();
        copy.completedBy = copy.completedBy || copy.owner; // credit stays with whoever did it
        copy.approvedBy = actor._id;
        copy.rejectionReason = '';
        /* eslint-disable no-await-in-loop */
        await copy.save();
        await clearNotificationsFor('Task', copy._id, { types: ['TASK_APPROVAL'] });
        signedEarly.push(copy);
        await notify({ user: copy.owner, type: 'TASK_DONE', ...taskNews(copy.title, `${actor.name} approved it`), link: todoLink(copy._id), entityType: 'Task', entityId: copy._id });
        // The signature we skipped belongs to this copy's assigner — tell them plainly,
        // or they would keep an approval in their queue for work already closed above
        // them and never learn their decision was taken out of their hands.
        if (copy.assignedBy && String(copy.assignedBy) !== String(actor._id)) {
          await notify({
            user: copy.assignedBy,
            type: 'TASK_DONE',
            ...taskNews(copy.title, `${actor.name} approved this without waiting for you`),
            link: todoLink(copy._id, true),
            entityType: 'Task',
            entityId: copy._id,
          });
        }
        try { await onAssignedTaskDone(copy); } catch (e) { console.error('bonus hook (early sign-off) failed', e?.message); }
        try { await settleParent(copy); } catch (e) { console.error('forward settle failed', e?.message); }
        /* eslint-enable no-await-in-loop */
      }
      // settleParent has now submitted THIS copy (its approval gate is on), so the
      // ordinary flow below signs it exactly as it would any other submitted task.
      const refreshed = await Task.findById(task._id);
      task.submittedAt = refreshed?.submittedAt ?? task.submittedAt;
      task.completedBy = refreshed?.completedBy ?? task.completedBy;
      task.status = refreshed?.status ?? task.status;
    }
  }

  if (!task.awaitingApproval) throw httpError(400, 'NOT_AWAITING', 'This task isn’t waiting for approval');
  // Approving a copy that was forwarded onward would settle (and pay) the whole chain
  // while the person below is still working — the same overpayment the DONE guard in
  // setStatus blocks. The submission has to wait for the work underneath it.
  if (approve) {
    const openChild = await Task.findOne({ forwardedFrom: task._id, status: { $ne: 'DONE' } }).select('_id');
    if (openChild) {
      throw httpError(409, 'FORWARDED_OPEN', 'This was forwarded onward — it can be approved once the person below finishes');
    }
  }

  // Reviewing it (either way) spends the "approve this" — clear it so it doesn't linger
  // in the assigner's own bell after they've acted.
  await clearNotificationsFor('Task', task._id, { types: ['TASK_APPROVAL'] });

  if (approve) {
    task.status = 'DONE';
    task.completedAt = new Date();
    // Normally the assignee did it. For forwarded work the real doer was already
    // recorded further down the chain, so never overwrite it.
    task.completedBy = task.completedBy || task.owner;
    task.approvedBy = actor._id;
    task.rejectionReason = '';
    await task.save();
    await notify({ user: task.owner, type: 'TASK_DONE', ...taskNews(task.title, `${actor.name} approved it`), link: todoLink(task._id), entityType: 'Task', entityId: task._id });
    await clearNotificationsFor('Task', task._id, { types: ['TASK_BATCH_PENDING'] });
    // `actor` is the assigner who approved it, not the person who did the work — name
    // the owner, or the others would be told their boss had finished their task.
    try {
      const owner = await User.findById(task.owner).select('name').lean();
      await nudgeBatchSiblings(task, owner?.name || 'A teammate');
    } catch (e) { console.error('batch nudge failed', e?.message); }
    try { await onAssignedTaskDone(task); } catch (e) { console.error('bonus hook (approve) failed', e?.message); }
    // An approval can be the last link needed to settle the copy above it.
    try { await settleParent(task); } catch (e) { console.error('forward settle failed', e?.message); }
    // Approval wale task ke liye "sach me poora hua" ka lamha YAHI hai, submit nahi.
  } else {
    task.submittedAt = null; // back to plain pending, with the reason attached
    task.rejectionReason = String(reason || '').trim();
    await task.save();
    await notify({
      user: task.owner,
      type: 'TASK_ASSIGNED',
      ...taskNews(task.title, `${actor.name} sent it back`, { note: task.rejectionReason }),
      link: todoLink(task._id),
    });
  }

  // Somebody else signed off work THIS person handed out. Their own +3 lands (or their
  // instruction gets overruled) without them touching it, and deciding it clears their
  // "approve this" bell too — so without this they would simply never find out.
  if (!isAssigner && task.assignedBy) {
    await notify({
      user: task.assignedBy,
      type: approve ? 'TASK_DONE' : 'TASK_ASSIGNED',
      ...taskNews(
        task.title,
        approve ? `${actor.name} approved work you assigned` : `${actor.name} sent back work you assigned`,
        { note: approve ? '' : task.rejectionReason },
      ),
      link: todoLink(task._id, true),
      entityType: 'Task',
      entityId: task._id,
    });
  }
  // How many copies below were signed along with this one, so the client can say what
  // actually happened ("also signed off 1 pending approval") rather than a bare "Approved".
  return { ...(await populated(task)), signedOver: signedEarly.length };
}

/**
 * The assignee has opened and read a task they were given. Recorded once, the first
 * time — a "read receipt" so the person who assigned it can tell the difference
 * between work that was delivered and work that was actually seen.
 *
 * Only the person it was assigned TO can mark it, and only on delegated work: marking
 * your own note as read would mean nothing. Silent no-op otherwise, since this fires
 * from simply opening a task and must never interrupt anyone.
 */
export async function markSeen(actor, id) {
  const task = await Task.findById(id);
  if (!task) throw httpError(404, 'NOT_FOUND', 'Task not found');
  const isOwner = String(task.owner) === String(actor._id);
  // Not yours to read. This used to fall through to the silent no-op below and hand
  // back the fully populated task, so anyone could read any task — title, notes (which
  // can carry client and site detail), and the whole chain — just by asking to mark it
  // seen. Every other task endpoint checks ownership; this one has to as well.
  if (!isOwner) throw httpError(403, 'FORBIDDEN', 'You cannot open a task that was not assigned to you');
  // Yours, but nothing to record: your own note, or a receipt already stamped.
  if (!task.assignedBy || task.seenAt) return populated(task);
  task.seenAt = new Date();
  await task.save();
  return populated(task);
}

/**
 * The same read receipt for a whole screenful at once — seeing a task listed counts as
 * having seen it, so the list marks everything it just showed you in one request
 * instead of one per task.
 *
 * The filter is the guard: only tasks assigned TO this person, only delegated ones, and
 * only those not already seen — so passing extra ids can never mark someone else's work
 * or rewrite a timestamp.
 */
export async function markSeenBulk(actor, ids) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean).slice(0, 10000);
  if (!list.length) return { seen: 0 };
  const res = await Task.updateMany(
    { _id: { $in: list }, owner: actor._id, assignedBy: { $ne: null }, seenAt: null },
    { $set: { seenAt: new Date() } },
  );
  return { seen: res.modifiedCount || 0 };
}

/**
 * Pass work you were given further down, without dropping it. The copy you were
 * assigned stays in your list — you're still answerable for it to whoever gave it to
 * you — and it closes only when the person you forwarded to finishes AND every
 * approval up the chain is satisfied (see settleParent).
 *
 * Forwarding is delegating, so it needs the same access as assigning. The original
 * source is carried down so the new owner can always see where the work came from.
 */
export async function forwardTask(actor, id, { assignTo, requiresApproval, notes } = {}) {
  const parent = await Task.findById(id);
  if (!parent) throw httpError(404, 'NOT_FOUND', 'Task not found');
  if (String(parent.owner) !== String(actor._id)) {
    throw httpError(403, 'FORBIDDEN', 'You can only forward a task that was given to you');
  }
  if (parent.status === 'DONE') throw httpError(409, 'ALREADY_DONE', 'This task is already done');
  // A personal to-do has no chain to settle into: the copy would be delegated work that
  // can never be paid (the payout is judged on the ROOT, and a personal root pays
  // nobody), while the junior still collects overdue penalties on it. Give it away as a
  // real assignment instead.
  if (!parent.assignedBy) {
    throw httpError(400, 'PERSONAL_TASK', 'This is your own to-do — assign it as a task instead of forwarding it');
  }
  // Submitted work is already with the approver. Forwarding it would leave the same task
  // sitting in their queue AND live below, and approving it would pay a chain whose
  // bottom is still pending. Pull the submission back first.
  if (parent.submittedAt) {
    throw httpError(409, 'AWAITING_APPROVAL', 'This is waiting for approval — withdraw the submission before forwarding it');
  }

  const target = await User.findById(assignTo);
  if (!target || !target.isActive) throw httpError(404, 'NOT_FOUND', 'That person was not found');
  if (!canAssignTo(actor, target)) {
    throw httpError(403, 'FORBIDDEN', 'You don’t have access to assign work to this person — ask leadership to grant it');
  }
  // Never hand the work back up the line it came down. Sending it to the person who
  // gave it to you (or to whoever started it) isn't delegating, it's a loop.
  const upstream = [parent.assignedBy, parent.originalAssignedBy].filter(Boolean).map(String);
  if (upstream.includes(String(target._id))) {
    throw httpError(403, 'FORBIDDEN', 'You can’t forward this back to the person who gave it to you');
  }
  const already = await Task.findOne({ forwardedFrom: parent._id, owner: target._id, status: { $ne: 'DONE' } });
  if (already) throw httpError(409, 'ALREADY_FORWARDED', 'You have already forwarded this task to them');

  const child = await Task.create({
    title: parent.title,
    notes: notes !== undefined ? notes : parent.notes,
    dueYMD: parent.dueYMD,
    owner: target._id,
    assignedBy: actor._id,
    forwardedFrom: parent._id,
    originalAssignedBy: parent.originalAssignedBy || parent.assignedBy || null,
    requiresApproval: !!requiresApproval,
    status: 'PENDING',
  });

  // The parent copy is now a forwarder, not a doer — drop any overdue penalty it had picked
  // up while it sat in their list. Their reward now comes from the chain settling (a
  // forwarder bonus), scored on the root when the whole chain is finally approved.
  try { await onAssignedTaskUndone(parent._id); } catch (e) { console.error('bonus hook (forward) failed', e?.message); }

  await notify({
    user: target._id,
    type: 'TASK_ASSIGNED',
    ...taskNews(parent.title, `${actor.name} forwarded it to you`, { due: parent.dueYMD }),
    link: todoLink(child._id),
  });
  return populated(child);
}

/**
 * A forwarded task just closed — carry that up to the copy it came from.
 *
 * The parent doesn't simply close: if its own assigner asked for approval it goes to
 * them for review first, exactly as if the parent's owner had finished it themselves.
 * So a chain settles one link at a time, honouring each approval that was switched on
 * and skipping the ones that weren't. Credit for the work stays with whoever actually
 * did it, all the way up.
 */
async function settleParent(childTask, depth = 0) {
  if (!childTask.forwardedFrom || depth > 10) return; // depth guard: never loop a chain
  const parent = await Task.findById(childTask.forwardedFrom);
  if (!parent || parent.status === 'DONE') return;

  // Any other live forward of the same parent still outstanding? Then it isn't finished.
  const siblingOpen = await Task.findOne({
    forwardedFrom: parent._id,
    _id: { $ne: childTask._id },
    status: { $ne: 'DONE' },
  });
  if (siblingOpen) return;

  const doer = childTask.completedBy || childTask.owner;

  if (parent.requiresApproval && parent.assignedBy) {
    // Their assigner wanted to approve — hand it over rather than closing it.
    if (!parent.submittedAt) {
      parent.submittedAt = new Date();
      parent.rejectionReason = '';
      // Record who actually did it now, so approving it later can't rewrite the credit
      // to the person who merely forwarded it.
      parent.completedBy = doer;
      await parent.save();
      await notifyApprovers(parent, 'Forwarded work is ready for your approval');
    }
    return;
  }

  parent.status = 'DONE';
  parent.completedAt = new Date();
  parent.completedBy = doer; // credit stays with whoever actually did the work
  await parent.save();
  try { await onAssignedTaskDone(parent); } catch (e) { console.error('bonus hook (forward settle) failed', e?.message); }
  if (parent.assignedBy) {
    await notify({
      user: parent.assignedBy,
      type: 'TASK_DONE',
      ...taskNews(parent.title, 'A task you assigned is done'),
      link: todoLink(parent._id, true),
      entityType: 'Task',
      entityId: parent._id,
    });
  }
  await settleParent(parent, depth + 1);
}

/**
 * Every task forwarded down from these — children, grandchildren, and so on. Used to
 * carry an assigner's edit or delete all the way down the hand-off chain, so a junior
 * and a super-junior never end up holding a version the sir has since changed or
 * removed. Depth-guarded against a malformed loop.
 */
async function collectForwardDescendants(rootIds) {
  const out = [];
  const seen = new Set(rootIds.map(String));
  let frontier = rootIds.map(String);
  let depth = 0;
  while (frontier.length && depth < 12) {
    const kids = await Task.find({ forwardedFrom: { $in: frontier } });
    const fresh = kids.filter((k) => !seen.has(String(k._id)));
    if (!fresh.length) break;
    for (const k of fresh) seen.add(String(k._id));
    out.push(...fresh);
    frontier = fresh.map((k) => String(k._id));
    depth += 1;
  }
  return out;
}

export async function updateTask(actor, id, data) {
  const task = await Task.findById(id);
  if (!task) throw httpError(404, 'NOT_FOUND', 'Task not found');
  const isOwner = String(task.owner) === String(actor._id);
  const isAssigner = task.assignedBy && String(task.assignedBy) === String(actor._id);
  /**
   * A TAGGED CEO & President, on work somebody ELSE handed out (owner's rule, 25 Oct 2026).
   *
   * They may move the DEADLINE and nothing else. The wording, who it sits with, the
   * approval gate and deleting it all stay with the person who handed the work out. That
   * narrow door is the whole point: tagging the top boss is how a deadline gets moved when
   * the assigner can't or won't, not a way to hand over the task.
   *
   * Resolved by ROLE (top rank, see lib/roles.js isOwnerRole), never by name, so renaming
   * the role or promoting somebody carries it along. They must be tagged on THIS task —
   * being a CEO is not on its own a key to every task in the company.
   */
  const isTaggedBoss = !!task.assignedBy && !isAssigner && isOwnerRole(actor.role)
    && (task.collaborators || []).some((c) => String(c) === String(actor._id));
  /**
   * Jisko kaam MILA hai, wo apni YAAD ka waqt badal sakta hai — aur bilkul kuch nahi.
   *
   * Owner ka faisla (19 Nov 2026): reminder sirf karne wale ko jaati hai — to uske
   * waqt uske apne hain. Baaki sab (kya kaam hai, kab tak, kiska hai, approval chahiye
   * ya nahi) wahin rehta hai jahan tha: jisne kaam diya uske paas.
   */
  // ...aur SIRF tab jab request me waqai yaad ka waqt ho. Bina iske assignee ka saada
  // `{ dueYMD }` wala patch is raaste me aa jaata aur purana ASSIGNED_TASK error badal kar
  // REMINDER_ONLY ho jaata — rok wahi rehti, par error ka naam badal jaata, jis par
  // test-due-date-edit tika hua hai (aur kal ko frontend bhi tik sakta hai).
  const touchesReminder = data.remindTimes !== undefined || data.remindDayBefore !== undefined;
  const isAssigneeTuning = !!task.assignedBy && isOwner && !isAssigner && !isTaggedBoss && touchesReminder;
  // A delegated task can only be edited by the person who assigned it (plus the tagged
  // boss above) — the assignee completes it (or asks), but can't change what was asked.
  if (task.assignedBy) {
    if (!isAssigner && !isTaggedBoss && !isAssigneeTuning) throw httpError(403, 'ASSIGNED_TASK', 'This task was assigned to you — only the person who assigned it can edit it');
  } else if (!isOwner) {
    throw httpError(403, 'FORBIDDEN', 'You cannot edit this task');
  }

  const contentFields = ['title', 'notes', 'dueYMD'];
  const patch = {};
  for (const f of contentFields) if (data[f] !== undefined) patch[f] = data[f];

  // Assignee: VALUES jaancho, sirf key hona kaafi nahi — form poora task wapas bhejta hai,
  // to apne hi anchhue title par save bounce ho jaata (wahi jaal jo tagged-boss wali
  // branch par likha hai).
  if (isAssigneeTuning) {
    const idKey = (list) => [...new Set((list || []).map((v) => String(v?._id ?? v?.id ?? v)))].sort().join(',');
    const wouldChange = (patch.title !== undefined && patch.title !== task.title)
      || (patch.notes !== undefined && patch.notes !== task.notes)
      || (patch.dueYMD !== undefined && patch.dueYMD !== task.dueYMD)
      || data.assignTo !== undefined
      || (data.requiresApproval !== undefined && !!data.requiresApproval !== !!task.requiresApproval)
      || (data.collaborators !== undefined && idKey(data.collaborators) !== idKey(task.collaborators));
    if (wouldChange) {
      throw httpError(403, 'REMINDER_ONLY', 'This task was assigned to you — you can set your own reminder times, but the rest belongs to whoever assigned it');
    }
    delete patch.title;
    delete patch.notes;
    delete patch.dueYMD;
  }

  // Yaad ka waqt — dono branch se PEHLE, kyunki ye dono jagah ek jaisa lagta hai.
  const reminders = reminderPatch(data);
  // Jisko kaam mila hai: bas yahi badlega, aur isi ek copy par. Neeche ka batch/cascade
  // wala poora rasta uska hai hi nahi — wo kisi aur ke kaam ko chhoo nahi sakta.
  if (isAssigneeTuning) {
    Object.assign(task, reminders);
    await task.save();
    return populated(task);
  }

  // Tagged boss: the deadline, and strictly nothing else. Compares VALUES rather than just
  // looking for the key, because the edit form posts the whole task back — a save would
  // otherwise bounce on its own untouched title.
  if (isTaggedBoss) {
    const idKey = (list) => [...new Set((list || []).map((v) => String(v?._id ?? v?.id ?? v)))].sort().join(',');
    const wouldChange = (patch.title !== undefined && patch.title !== task.title)
      || (patch.notes !== undefined && patch.notes !== task.notes)
      || data.assignTo !== undefined
      || (data.requiresApproval !== undefined && !!data.requiresApproval !== !!task.requiresApproval)
      || (data.collaborators !== undefined && idKey(data.collaborators) !== idKey(task.collaborators));
    if (wouldChange) {
      throw httpError(403, 'DUE_DATE_ONLY', 'You were tagged on this — you can move the deadline, but the rest belongs to whoever assigned it');
    }
    delete patch.title;
    delete patch.notes;
  }

  // ── Assigner (or tagged boss) editing a delegated task: may re-assign it, toggle
  //    approval, and edit the content of one copy or every copy of a multi-assign
  //    batch. A tagged boss reaches only the due-date parts — see isTaggedBoss. ─────
  //
  // The deadline USED to be frozen here once the work was handed out (rule of 2026-08-24),
  // because moving it re-prices the task. The owner withdrew that on 25 Oct 2026: the
  // assigner may move it again. The re-pricing it was protecting against is handled
  // properly further down — a changed due date re-scores a finished task and rebuilds the
  // overdue charges — so a wrong deadline is now correctable instead of permanent.
  if (isAssigner || isTaggedBoss) {
    // Scoped by the task's OWN assigner, not the actor: the tagged boss did not hand this
    // work out, and `assignedBy: actor._id` would match none of the copies for them.
    const batchQuery = task.assignBatch ? { assignBatch: task.assignBatch, assignedBy: task.assignedBy } : { _id: task._id };
    let members = await Task.find(batchQuery);

    // Resolved up front because a reassignment creates fresh copies below, and those need
    // the tag list too — they used to be created with `collaborators: []`, quietly
    // dropping everyone who was tagged the moment the work was reassigned.
    // `isAssigner` only: a tagged boss can't reach here (the guard above throws if their
    // list differs), and resolving an identical list would still rewrite every copy.
    const nextCollabs = data.collaborators !== undefined && isAssigner
      ? await resolveCollaborators(actor, data.collaborators, task.collaborators || [])
      : null;

    // (a) Reassignment — make the set of people match `assignTo` (add / remove copies).
    if (data.assignTo !== undefined) {
      const desired = [...new Set((Array.isArray(data.assignTo) ? data.assignTo : [data.assignTo]).map(String))].filter((x) => x && x !== String(actor._id));
      if (!desired.length) throw httpError(400, 'INVALID', 'Pick at least one person to assign this to');
      // Only the NEWLY-added people need to be active & assignable — people already on
      // the batch stay put even if they've since been deactivated (so an inactive member
      // can never dead-end editing the rest of the batch).
      const currentIds = new Set(members.map((mm) => String(mm.owner)));
      const addedIds = desired.filter((id) => !currentIds.has(id));
      let addedUsers = [];
      if (addedIds.length) {
        addedUsers = await User.find({ _id: { $in: addedIds }, isActive: true });
        if (addedUsers.length !== addedIds.length) throw httpError(404, 'NOT_FOUND', 'One of the selected people was not found');
        for (const t of addedUsers) if (!canAssignTo(actor, t)) throw httpError(403, 'FORBIDDEN', 'You can only assign to people you’re allowed to assign work to');
      }

      // Always identify this assignment's copies by a batch id (even a single one), so
      // reconciliation stays reliable after copies are added or removed.
      const batch = task.assignBatch || randomUUID();
      for (const mm of members) {
        if (desired.includes(String(mm.owner))) {
          if (mm.assignBatch !== batch) { mm.assignBatch = batch; await mm.save(); } // retained → keep, stamp
        } else if (mm.status === 'DONE' || mm.awaitingApproval) {
          // Preserve completed / submitted work rather than destroying history & bonus.
          if (mm.assignBatch !== batch) { mm.assignBatch = batch; await mm.save(); }
        } else {
          // Take their forward chain with them, exactly as deleting the task does.
          // Without this, someone they had passed the work down to kept a copy pointing
          // at a parent that no longer existed: finishing it settled nothing, so the
          // assigner never saw it and that person was stuck holding orphaned work.
          // Collected BEFORE the delete, while the links are still intact.
          // Finished or submitted work down the chain is somebody else's record, and it
          // is kept for exactly the reason the branch above keeps the member's own
          // completed copy: deleting it would erase their history and take back the
          // points they earned, for a removal two hand-offs away from them.
          const orphans = (await collectForwardDescendants([mm._id])).filter(
            (d) => d.status !== 'DONE' && !d.awaitingApproval,
          );
          await mm.deleteOne(); // drop a not-yet-started copy for someone taken off the task
          try { await onAssignedTaskUndone(mm._id); } catch (e) { console.error('bonus hook (reassign remove) failed', e?.message); }
          await notify({ user: mm.owner, type: 'TASK_ASSIGNED', ...taskNews(mm.title, `${actor.name} removed it`), link: '/todo' });
          for (const d of orphans) {
            const ownerId = d.owner;
            const title = d.title;
            const wasOpen = d.status !== 'DONE';
            await d.deleteOne();
            try { await onAssignedTaskUndone(d._id); } catch (e) { console.error('bonus hook (reassign cascade) failed', e?.message); }
            if (wasOpen && String(ownerId) !== String(actor._id)) {
              await notify({ user: ownerId, type: 'TASK_ASSIGNED', ...taskNews(title, `${actor.name} removed it`), link: '/todo' });
            }
          }
        }
      }
      const base = {
        title: patch.title ?? task.title,
        notes: patch.notes ?? task.notes,
        dueYMD: patch.dueYMD ?? task.dueYMD,
        requiresApproval: data.requiresApproval !== undefined ? !!data.requiresApproval : task.requiresApproval,
      };
      const baseCollabs = (nextCollabs ?? task.collaborators ?? []).filter((cid) => !desired.includes(String(cid)));
      for (const t of addedUsers) {
        const nt = await Task.create({ ...base, owner: t._id, assignedBy: actor._id, collaborators: baseCollabs, assignBatch: batch, status: 'PENDING' });
        await notify({ user: t._id, type: 'TASK_ASSIGNED', ...taskNews(base.title, `New task from ${actor.name}`, { due: base.dueYMD }), link: todoLink(nt._id) });
      }
      members = await Task.find({ assignBatch: batch, assignedBy: actor._id });
    }

    // (a2) Tagged people. Tags describe the piece of WORK, not one person's copy —
    //      createTask puts the same list on every copy so a tagged colleague sees the job
    //      whoever it was handed to. Editing follows that rule: the tag list applies to
    //      the whole batch even when a content edit is scoped to a single copy.
    if (nextCollabs) {
      const ownerIds = new Set(members.map((mm) => String(mm.owner)));
      const finalTags = nextCollabs.filter((cid) => !ownerIds.has(String(cid))); // an assignee isn't also a bystander
      const before = new Set((task.collaborators || []).map(String));
      const key = (list) => [...new Set(list.map(String))].sort().join(',');
      for (const mm of members) {
        if (key(mm.collaborators || []) !== key(finalTags)) {
          mm.collaborators = finalTags;
          await mm.save();
        }
      }
      // Once per newly tagged person, not once per copy of the task.
      for (const cid of finalTags) {
        if (before.has(String(cid))) continue;
        await notify({
          user: cid,
          type: 'TASK_ASSIGNED',
          ...taskNews(task.title, `${actor.name} tagged you`, { due: task.dueYMD }),
          link: taggedLink(members[0]?._id),
        });
      }
    }

    // (b) Content + approval edits — to every copy when scoped to all (applyToAll or a
    //     reassignment just happened), otherwise only the copy that was opened.
    const applyAll = !!data.applyToAll || data.assignTo !== undefined;
    const editSet = applyAll ? members : members.filter((mm) => String(mm._id) === String(id));
    let changedCount = 0;
    let dueMoved = false; // for the "your deadline was moved" note to the assigner, below
    let dueWas = ''; // jo date PEHLE thi — tag kiye hue logon ke message ke liye
    const cascadeRoots = []; // copies whose CONTENT changed → push the same content down their forward chains
    for (const mm of editSet) {
      let changed = false;
      let contentChanged = false;
      let dueChanged = false;
      // Purani date ISSE PEHLE pakdo ki patch use dhak de — stamp aur dono message, teeno
      // ko "pehle kya thi" chahiye.
      const dueBefore = mm.dueYMD || '';
      for (const f of contentFields) if (patch[f] !== undefined && mm[f] !== patch[f]) { if (f === 'dueYMD') dueChanged = true; mm[f] = patch[f]; changed = true; contentChanged = true; }
      if (dueChanged) mm.dueChange = { by: actor._id, from: dueBefore, to: mm.dueYMD || '', at: new Date() };
      // Yaad ka waqt har us copy par jo is edit ke dayre me hai. Ye CONTENT nahi hai —
      // isliye `contentChanged` nahi chhedte: na receipt mitti hai, na ye forward chain
      // me neeche jaata hai (har copy ki apni baari, apna reminder).
      for (const f of ['remindTimes', 'remindDayBefore']) {
        if (reminders[f] !== undefined) { mm[f] = reminders[f]; changed = true; }
      }
      // Rewriting the work makes an old receipt a lie — "Seen 20 Jul" would refer to
      // wording nobody has read. Clear it so it goes back to "delivered" and earns a
      // fresh receipt the next time the assignee's list loads.
      if (contentChanged && mm.assignedBy && mm.seenAt) mm.seenAt = null;
      if (contentChanged) cascadeRoots.push(mm._id);
      // `isAssigner` only. The guard above checks the tagged boss's flag against the copy
      // they OPENED; a batch sibling the assigner had edited on its own could still differ,
      // and an applyToAll save would then silently flip that sibling's approval gate.
      if (isAssigner && data.requiresApproval !== undefined && mm.requiresApproval !== !!data.requiresApproval) {
        mm.requiresApproval = !!data.requiresApproval;
        // Turning the gate OFF: drop any pending submission trail so no orphaned
        // submittedAt survives to mis-score bonus or hide the task from the overdue scan.
        if (!mm.requiresApproval) { mm.submittedAt = null; mm.approvedBy = null; }
        changed = true;
      }
      if (changed) {
        await mm.save();
        changedCount += 1;
        if (dueChanged) { dueMoved = true; dueWas = dueBefore; }
        // Moving the due date must re-price the bonus for THIS copy. A finished task is
        // re-scored against its new deadline (a due date pushed past the completion day
        // turns a late −score into an on-time +score, and vice-versa); an unfinished one
        // has any now-stale overdue penalty cleared, and the daily scan re-adds it only if
        // it's still overdue. Without this, correcting a wrong due date left the old
        // points frozen.
        if (dueChanged && mm.assignedBy) {
          try {
            if (mm.status === 'DONE') {
              await onAssignedTaskDone(mm);
              // The result is re-priced above; the per-day overdue charges have to follow
              // the new deadline too, or a finished task keeps days it was never late for.
              await rebuildOverdueForTask(mm._id);
            } else await onAssignedTaskUndone(mm._id);
          } catch (e) { console.error('bonus hook (due-date edit) failed', e?.message); }
        }
        if (mm.status !== 'DONE' && String(mm.owner) !== String(actor._id)) {
          await notify({
            user: mm.owner,
            type: 'TASK_ASSIGNED',
            // Deadline khiski ho to NAAM lekar batao. Pehle yahan bhi sirf "updated it"
            // jaata tha — jisse kaam karne wale ko ye pata hi nahi chalta tha ki uski
            // tareekh badal gayi hai, jabki uske liye wahi sabse badi khabar hai.
            ...(dueChanged
              ? dueMoveNews(mm.title, actor.name, dueBefore, mm.dueYMD)
              : taskNews(mm.title, `${actor.name} updated it`, { due: mm.dueYMD })),
            link: todoLink(mm._id),
          });
        }
      }
    }

    // Carry the content edit down every forward chain hanging off an edited copy. Only
    // CONTENT travels — never status, approval or who it's assigned to; those belong to
    // each person's own copy. A DONE copy still gets the corrected wording, but keeps
    // its completion.
    if (cascadeRoots.length && Object.keys(patch).length) {
      const descendants = await collectForwardDescendants(cascadeRoots);
      for (const d of descendants) {
        let dChanged = false;
        let dueChanged = false;
        const dueBefore = d.dueYMD || '';
        for (const f of contentFields) if (patch[f] !== undefined && d[f] !== patch[f]) { if (f === 'dueYMD') dueChanged = true; d[f] = patch[f]; dChanged = true; }
        if (dueChanged) d.dueChange = { by: actor._id, from: dueBefore, to: d.dueYMD || '', at: new Date() };
        if (dChanged) {
          if (d.seenAt) d.seenAt = null; // rewritten under them → earn a fresh receipt
          await d.save();
          changedCount += 1;
          // Same re-pricing as above, for a copy further down the forward chain.
          if (dueChanged && d.assignedBy) {
            try {
              if (d.status === 'DONE') await onAssignedTaskDone(d);
              else await onAssignedTaskUndone(d._id);
            } catch (e) { console.error('bonus hook (due-date cascade) failed', e?.message); }
          }
          if (d.status !== 'DONE') {
            await notify({
              user: d.owner,
              type: 'TASK_ASSIGNED',
              ...(dueChanged
                ? dueMoveNews(d.title, actor.name, dueBefore, d.dueYMD)
                : taskNews(d.title, `${actor.name} updated it`, { due: d.dueYMD })),
              link: todoLink(d._id),
            });
          }
        }
      }
    }

    // Somebody else moved the deadline on work I handed out — I have to hear about it.
    // The loop above only tells the people DOING the task; for them the assigner is the
    // one who set the date, and nothing would otherwise reach them. Once per save, not
    // once per copy, and never when the boss is also the assignee's own notification.
    if (isTaggedBoss && dueMoved && task.assignedBy) {
      await notify({
        user: task.assignedBy,
        type: 'TASK_ASSIGNED',
        ...dueMoveNews(task.title, actor.name, dueWas, patch.dueYMD),
        link: todoLink(id),
      });
    }

    // TAG KIYE HUE LOGON KO BHI (owner ka faisla, 26 Nov 2026).
    //
    // Upar ke dono loop sirf KAAM KARNE WALON ko batate hain, aur upar wala block sirf
    // assigner ko. Jise sirf TAG kiya gaya hai — wo na owner hai na assigner — uske paas
    // deadline khiskne ki khabar kisi bhi raaste se nahi pahunchti thi. Niyam ULTA laga
    // hua tha: tag kiya hua CEO date badle to assigner ko pata chal jaata tha, par
    // assigner badle to tag kiye hue ko kuch nahi — jabki wahi banda is task par nazar
    // rakhe baitha hai, aur (lib/taskApprovers.js ke mutabiq) use approve bhi karna pad
    // sakta hai.
    //
    // Ek baar per save, har copy par nahi — tag poori batch par ek hi hota hai, aur upar
    // wale tag-block ne wahi list har copy par likh di hai.
    if (dueMoved) {
      const tagged = members[0]?.collaborators || [];
      const dueNow = patch.dueYMD !== undefined ? patch.dueYMD : (members[0]?.dueYMD || '');
      for (const cid of tagged) {
        if (String(cid) === String(actor._id)) continue; // jisne khud badli, use nahi
        await notify({
          user: cid,
          type: 'TASK_ASSIGNED',
          ...dueMoveNews(task.title, actor.name, dueWas, dueNow),
          link: taggedLink(members[0]?._id),
        });
      }
    }

    const rep = (await Task.findById(id)) || members[0];
    const out = rep ? await populated(rep) : {};
    return { ...out, batchCount: members.length, changedCount };
  }

  // ── Owner editing their own (personal) task ──────────────────────────────────────
  // Apna task bhi TAG kiya ja sakta hai (shared "project" task). Us soorat me deadline
  // khiskne par tag walon ka haal wahi hai jo assigned task me tha — unhe kuch pata nahi
  // chalta tha. Stamp aur khabar dono yahan bhi (owner ka faisla, 26 Nov 2026).
  const dueBefore = task.dueYMD || '';
  // Jo pehle se tag the — unhi ko deadline wali khabar jaani chahiye. Jo ISI save me naye
  // tag hue unhe neeche "tagged you" mil hi raha hai, aur usmein nayi date likhi hoti hai;
  // dono bhejna ek hi baat do baar hai.
  const taggedBefore = (task.collaborators || []).map(String);
  for (const f of contentFields) if (patch[f] !== undefined) task[f] = patch[f];
  const ownDueChanged = (task.dueYMD || '') !== dueBefore;
  if (ownDueChanged) task.dueChange = { by: actor._id, from: dueBefore, to: task.dueYMD || '', at: new Date() };
  Object.assign(task, reminders);
  if (data.collaborators !== undefined && isOwner && !task.assignedBy) {
    const before = new Set(taggedBefore);
    const resolved = await resolveCollaborators(actor, data.collaborators, task.collaborators || []);
    task.collaborators = resolved;
    for (const cid of resolved) {
      if (!before.has(String(cid))) {
        await notify({ user: cid, type: 'TASK_ASSIGNED', ...taskNews(task.title, `${actor.name} tagged you`, { due: task.dueYMD }), link: taggedLink(task._id) });
      }
    }
  }
  await task.save();
  if (ownDueChanged) {
    const stillTagged = new Set((task.collaborators || []).map(String));
    for (const cid of taggedBefore) {
      if (!stillTagged.has(cid)) continue; // isi save me tag se hata diya gaya
      if (cid === String(actor._id)) continue;
      await notify({
        user: cid,
        type: 'TASK_ASSIGNED',
        ...dueMoveNews(task.title, actor.name, dueBefore, task.dueYMD),
        link: taggedLink(task._id),
      });
    }
  }
  return populated(task);
}

export async function deleteTask(actor, id) {
  const task = await Task.findById(id);
  if (!task) throw httpError(404, 'NOT_FOUND', 'Task not found');
  const isOwner = String(task.owner) === String(actor._id);
  const isAssigner = task.assignedBy && String(task.assignedBy) === String(actor._id);
  // Delegated tasks can only be deleted by the person who assigned them — the
  // assignee must complete it (or ask the assigner), not make it disappear.
  if (task.assignedBy && !isAssigner) {
    throw httpError(403, 'ASSIGNED_TASK', 'This task was assigned to you — only the person who assigned it can delete it');
  }
  if (!isOwner && !isAssigner) throw httpError(403, 'FORBIDDEN', 'You cannot delete this task');

  // Take the whole forward chain with it: if the sir removes a task, the junior and the
  // super-junior it was passed to shouldn't be left holding a copy of work that no
  // longer exists. Collected BEFORE the delete so the links are still intact.
  const descendants = await collectForwardDescendants([task._id]);

  await task.deleteOne();
  try { await onAssignedTaskUndone(task._id); } catch (e) { console.error('bonus hook (delete) failed', e?.message); }

  for (const d of descendants) {
    const ownerId = d.owner;
    const title = d.title;
    const wasOpen = d.status !== 'DONE';
    await d.deleteOne();
    try { await onAssignedTaskUndone(d._id); } catch (e) { console.error('bonus hook (cascade delete) failed', e?.message); }
    if (wasOpen && String(ownerId) !== String(actor._id)) {
      await notify({ user: ownerId, type: 'TASK_ASSIGNED', ...taskNews(title, `${actor.name} removed it`), link: '/todo' });
    }
  }

  // Named for the activity log, which is read AFTER the row is gone — an id that
  // resolves to nothing tells whoever is looking back precisely nothing.
  const ownerDoc = await User.findById(task.owner).select('name').lean();
  return { success: true, cascaded: descendants.length, title: task.title, owner: ownerDoc?.name || '' };
}

/**
 * "Last N days" counted in WHOLE COMPANY DAYS — today plus the N-1 before it, from
 * midnight IST. A rolling `Date.now() - N*86400000` window cut the earliest day in
 * half, so a task added on the 7th-day morning fell outside "Last 7 days" while one
 * added that afternoon stayed in. The custom from/to branch below already works in
 * whole days; this keeps both readings of the same control identical.
 */
function periodMatch(period, field = 'createdAt') {
  const days = period === 'week' ? 7 : period === 'month' ? 30 : period === 'year' ? 365 : 0;
  if (!days) return {};
  const start = new Date(companyDayFromYMD(ymdInTz(new Date())).getTime() - (days - 1) * 86400000);
  return { [field]: { $gte: start } };
}

/** Shift a YYYY-MM-DD by whole days, staying in the company day grid. */
function shiftYMD(ymd, days) {
  return new Date(companyDayFromYMD(ymd).getTime() + days * 86400000).toISOString().slice(0, 10);
}

/**
 * A window on the DEADLINE, for the two tabs that are about work still to be done.
 *
 * `dueYMD` is a plain YYYY-MM-DD, so a lexical range is exact and index-friendly. Every
 * branch carries `$gt: ''` because an unset deadline is stored as the empty string, and
 * '' compares BELOW every real date — so a plain `$lt: today` would quietly pull in every
 * task that has no deadline at all.
 */
function dueMatch(period, status) {
  const today = ymdInTz(new Date());
  if (period === 'overdue') {
    // Only work that is still OPEN can be late. A finished task with a deadline in the
    // past was delivered — listing it under "Overdue" buried the three things actually
    // outstanding under sixteen that were already done.
    return { dueYMD: { $gt: '', $lt: today }, ...(status ? {} : { status: 'PENDING' }) };
  }
  const days = period === 'next7' ? 7 : period === 'next30' ? 30 : 0;
  if (!days) return {};
  return { dueYMD: { $gt: '', $gte: today, $lte: shiftYMD(today, days - 1) } };
}

export async function listTasks(actor, { scope = 'mine', status, search, period, from, to, dateBasis, awaiting, page = 1, limit = 200 }) {
  const and = [];
  // Three distinct kinds of work, never mixed:
  //   assigned — work I handed to someone else,
  //   tagged   — somebody else's task I was only tagged on (kept in the loop): it is
  //              NOT mine to do and must never count towards my task figures,
  //   mine     — what I actually own: my own to-dos plus work delegated TO me.
  // "mine" used to include tagged rows, which is what made a colleague's task show up
  // as the viewer's own and inflate every count built on this list.
  if (scope === 'assigned') and.push({ assignedBy: actor._id });
  else if (scope === 'tagged') {
    // Owner-guard matters: without it a legacy row where somebody is in their own
    // collaborators list would appear as "tagged on their own task".
    and.push({ collaborators: actor._id, owner: { $ne: actor._id } });
  } else {
    and.push({ owner: actor._id });
    // Work I have PASSED ON is no longer mine to do, so it leaves my own list. It shows
    // up under "Assigned by me" instead — as the copy I handed over, which is the one
    // carrying the live status — and that copy's hand-off trail says the work came from
    // above me and where I sent it. Keeping the old copy here too made one job appear
    // as both my task and my delegated work.
    //
    // The children I created by forwarding are exactly the tasks whose assigner is me,
    // so their `forwardedFrom` values are precisely my own passed-on copies.
    const passedOn = await Task.distinct('forwardedFrom', { assignedBy: actor._id, forwardedFrom: { $ne: null } });
    if (passedOn.length) and.push({ _id: { $nin: passedOn } });
  }
  if (status && ['PENDING', 'DONE'].includes(status)) and.push({ status });
  // WHICH date a range means. The caller says so explicitly, because the answer differs
  // per tab and guessing it was the bug: a list whose every visible date is a DEADLINE
  // was being filtered on when each row happened to be created, so picking "27–30 July"
  // dropped work that was plainly due on the 27th. Older callers that say nothing keep
  // the previous behaviour — completed work by completion, open work by creation.
  const basis = ['due', 'added', 'completed'].includes(dateBasis)
    ? dateBasis
    : (status === 'DONE' ? 'completed' : 'added');
  const onDue = basis === 'due';
  const dateField = basis === 'completed' ? 'completedAt' : 'createdAt';
  // Kept so the caller can say how many rows a deadline window pushed out of sight.
  let noDueHidden = 0;
  let dateClauseApplied = false;
  const andBeforeDate = [...and];

  // The approval queue is work sitting and waiting on the actor — it is never "out of
  // range". A date filter that hid a submission from three weeks ago would leave the
  // assignee blocked with no way for the assigner to notice, so this scope ignores it.
  if (awaiting) {
    const submitted = { requiresApproval: true, status: 'PENDING', submittedAt: { $ne: null } };
    // A CEO & President also needs to see the copies that are stuck on somebody ELSE's
    // signature, since they may sign those off themselves (owner's rule, 27 Oct 2026).
    // Those are NOT submitted, so the plain filter above can never reach them.
    //
    // Narrowed to copies that were actually forwarded onward — "has an unsigned
    // descendant" is not a filter Mongo can express, so the real test runs in JS further
    // down (unsignedBelowByRoot). Without this narrowing the queue would first load every
    // open approval-gated task the person ever handed out.
    if (isOwnerRole(actor.role)) {
      const forwardedParents = await Task.distinct('forwardedFrom', { forwardedFrom: { $ne: null }, status: { $ne: 'DONE' } });
      and.push(forwardedParents.length
        ? { $or: [submitted, { requiresApproval: true, status: 'PENDING', submittedAt: null, _id: { $in: forwardedParents } }] }
        : submitted);
    } else {
      and.push(submitted);
    }
  } else if (from || to) {
    // A custom date range (x → y) takes precedence over the preset period.
    dateClauseApplied = true;
    if (onDue) {
      const r = { $gt: '' }; // never let an unset deadline slip in through a one-sided range
      if (from) r.$gte = from;
      if (to) r.$lte = to;
      and.push({ dueYMD: r });
    } else {
      const r = {};
      if (from) r.$gte = companyDayFromYMD(from);
      if (to) r.$lt = new Date(companyDayFromYMD(to).getTime() + 86400000); // through end of `to` day
      and.push({ [dateField]: r });
    }
  } else {
    const pm = onDue ? dueMatch(period, status) : periodMatch(period, dateField);
    if (Object.keys(pm).length) {
      and.push(pm);
      dateClauseApplied = true;
      // "Overdue" also narrows to open work; the undated count below has to narrow the
      // same way, or it would offer to show finished work as "hidden".
      const { dueYMD: _dueRange, ...rest } = pm;
      if (Object.keys(rest).length) andBeforeDate.push(rest);
    }
  }
  // A deadline window is in force only if the date clause actually narrowed anything.
  const dueWindowOn = onDue && !awaiting && dateClauseApplied;

  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    // Match the PEOPLE too, not just the words. My tasks and Assigned search the loaded
    // list client-side and there a name counts as a hit ("show me everything Priyanshi
    // gave me"); History and the PDF go through here, so typing a name had to mean the
    // same thing in all three places or the same query gave different answers per tab.
    const people = await User.find({ name: rx }).select('_id').lean();
    const ids = people.map((p) => p._id);
    const or = [{ title: rx }, { notes: rx }];
    if (ids.length) or.push({ owner: { $in: ids } }, { assignedBy: { $in: ids } }, { collaborators: { $in: ids } });
    and.push({ $or: or });
    andBeforeDate.push({ $or: or });
  }
  const filter = and.length === 1 ? and[0] : { $and: and };

  // Work with no deadline at all can't sit inside a deadline window, so it drops out.
  // Count it, so the page can say "2 with no due date hidden" instead of letting a task
  // disappear with no explanation — which is how a filter earns a reputation for eating
  // things.
  if (dueWindowOn) {
    const noDueFilter = { $and: [...andBeforeDate, { $or: [{ dueYMD: '' }, { dueYMD: null }, { dueYMD: { $exists: false } }] }] };
    noDueHidden = await Task.countDocuments(noDueFilter);
  }

  const skip = (page - 1) * limit;
  const [tasks, total] = await Promise.all([
    // Order by whatever the date filter narrowed on. History filtered on `completedAt`
    // but listed by `createdAt`, so picking a range reshuffled nothing visible and the
    // filter read as dead. A deadline window sorts soonest-first; `submittedAt` first for
    // the approval queue, so the longest wait is on top.
    Task.find(filter).sort(awaiting ? { submittedAt: 1 } : onDue ? { dueYMD: 1 } : { [dateField]: -1 }).skip(skip).limit(limit).populate('owner', 'name').populate('assignedBy', 'name').populate('collaborators', 'name').populate('completedBy', 'name').populate('approvedBy', 'name').populate('originalAssignedBy', 'name').populate('dueChange.by', 'name'),
    Task.countDocuments(filter),
  ]);

  const out = tasks.map((t) => t.toJSON());

  // Attach teammates' progress on multi-assign batches, so each person can see who else
  // is on the task and whether they've done it (per-person completion).
  const batchIds = [...new Set(out.map((t) => t.assignBatch).filter(Boolean))];
  if (batchIds.length) {
    const sibs = await Task.find({ assignBatch: { $in: batchIds } }).select('assignBatch owner status submittedAt requiresApproval').populate('owner', 'name');
    const byBatch = new Map();
    for (const s of sibs) {
      const arr = byBatch.get(s.assignBatch) || [];
      arr.push({
        id: s.id,
        owner: s.owner ? { id: s.owner.id, name: s.owner.name } : null,
        status: s.status,
        awaitingApproval: s.awaitingApproval,
      });
      byBatch.set(s.assignBatch, arr);
    }
    for (const t of out) {
      if (t.assignBatch && byBatch.has(t.assignBatch)) {
        t.siblings = byBatch.get(t.assignBatch).filter((s) => s.id !== t.id);
      }
    }
  }

  // Who a task was passed on to, so a forwarded copy shows where the work now sits
  // rather than looking like it's been sitting untouched.
  const parentIds = out.filter((t) => !t.forwardedFrom).map((t) => t.id);
  if (parentIds.length) {
    const kids = await Task.find({ forwardedFrom: { $in: parentIds } })
      .select('forwardedFrom owner status submittedAt requiresApproval')
      .populate('owner', 'name');
    if (kids.length) {
      const byParent = new Map();
      for (const k of kids) {
        const key = String(k.forwardedFrom);
        const arr = byParent.get(key) || [];
        arr.push({ id: k.id, owner: k.owner ? { id: k.owner.id, name: k.owner.name } : null, status: k.status, awaitingApproval: k.awaitingApproval });
        byParent.set(key, arr);
      }
      for (const t of out) {
        const kidsOf = byParent.get(String(t.id));
        if (kidsOf) t.forwardedTo = kidsOf;
      }
    }
  }

  // Who may sign a submitted task off, decided on the SERVER for this viewer.
  //
  // The To-Do page used to infer it — "I'm on the Assigned-by-me tab, so I can approve" —
  // which stopped being true the moment tagged colleagues gained sign-off rights. Sending
  // the answer means the button and the guard in reviewTask can never disagree, so nobody
  // is shown an Approve that 403s and nobody with the right is left without a button.
  // Answered by the SAME predicate the guard uses (lib/taskApprovers.js): the assigner
  // plus anyone tagged, minus whoever did the work — their own copy, the credited doer,
  // or a copy they hold anywhere further down a forward chain.
  const meId = String(actor._id);
  const awaitingRows = out.filter((t) => t.awaitingApproval);
  if (awaitingRows.length) {
    // One sweep for the whole page. The earlier version read `forwardedTo`, which only
    // carries a row's IMMEDIATE children and is only built for un-forwarded rows — so a
    // colleague two hand-offs down still saw an Approve button that refused them.
    const chains = await chainOwnersByRoot(awaitingRows.map((t) => t.id));
    for (const t of awaitingRows) t.canReview = canReviewTask(t, meId, chains.get(String(t.id)) || new Set());
  }
  for (const t of out) t.canReview = !!t.canReview;

  /**
   * Work below is finished but a middle link hasn't signed it — and this viewer is a
   * CEO & President who may sign it anyway (owner's rule, 27 Oct 2026; the rule itself
   * lives in lib/taskApprovers.js so the button and reviewTask's guard cannot drift).
   *
   * Only asked for rows that could possibly qualify: this viewer's own approval-gated,
   * still-open, not-yet-submitted copies. On any ordinary page that is a handful of rows
   * or none, so the descendant sweep below costs a couple of queries, not one per row.
   */
  const maybeEarly = out.filter((t) => !t.awaitingApproval && t.status !== 'DONE' && t.requiresApproval && !t.forwardedFrom);
  let earlyCandidates = [];
  if (maybeEarly.length && isOwnerRole(actor.role)) {
    // Same chain sweep the Approve button uses, so somebody who holds a copy further
    // down is excluded here exactly as they are from an ordinary sign-off.
    const earlyChains = await chainOwnersByRoot(maybeEarly.map((t) => t.id));
    earlyCandidates = maybeEarly.filter((t) => canSignOffEarly(t, actor, earlyChains.get(String(t.id)) || new Set()));
  }
  if (earlyCandidates.length) {
    const pendingByRoot = await unsignedBelowByRoot(earlyCandidates.map((t) => t.id));
    const names = new Map();
    const needed = [...new Set([...pendingByRoot.values()].filter(Boolean).flat()
      .map((n) => String(n.assignedBy)).filter(Boolean))];
    if (needed.length) {
      for (const u of await User.find({ _id: { $in: needed } }).select('name').lean()) names.set(String(u._id), u.name);
    }
    for (const t of earlyCandidates) {
      const pending = pendingByRoot.get(String(t.id));
      if (!pending?.length) continue;
      t.canSignOffEarly = true;
      // Whose signature is being skipped — the assigner of each copy still waiting. Shown
      // in the warning, so the CEO knows exactly whose decision they are taking over.
      t.awaitingSignatureFrom = [...new Set(pending.map((n) => names.get(String(n.assignedBy))).filter(Boolean))];
    }
  }

  // The full hand-off chain for a forwarded task: who started it, everyone it passed
  // through, and where it sits now — e.g. Khaan Aamir → Priyanshi Patel → You. The row
  // only stores its immediate parent (forwardedFrom) and the root originator
  // (originalAssignedBy), so the middle links are rebuilt by walking up the parents.
  const forwardedRows = out.filter((t) => t.forwardedFrom);
  if (forwardedRows.length) {
    const nodeCache = new Map(); // taskId → { ownerId, ownerName, assignerId, assignerName, forwardedFrom }
    const loadNode = async (tid) => {
      const key = String(tid);
      if (nodeCache.has(key)) return nodeCache.get(key);
      const doc = await Task.findById(tid).select('owner assignedBy forwardedFrom').populate('owner', 'name').populate('assignedBy', 'name');
      const n = doc
        ? {
            ownerId: doc.owner ? String(doc.owner._id) : null,
            ownerName: doc.owner?.name || null,
            assignerId: doc.assignedBy ? String(doc.assignedBy._id) : null,
            assignerName: doc.assignedBy?.name || null,
            forwardedFrom: doc.forwardedFrom || null,
          }
        : null;
      nodeCache.set(key, n);
      return n;
    };

    for (const t of forwardedRows) {
      // The originator is authoritative on the row itself (originalAssignedBy is stamped
      // at forward time), so it's correct no matter how deep the chain — never derived
      // from the walk, which is only used to collect the OWNERS in between.
      const originator = { id: t.originalAssignedBy?.id ? String(t.originalAssignedBy.id) : null, name: t.originalAssignedBy?.name || null };
      const handlers = [{ id: t.owner?.id ? String(t.owner.id) : null, name: t.owner?.name || null }];
      let parentId = t.forwardedFrom;
      let depth = 0;
      while (parentId && depth < 12) {
        const parent = await loadNode(parentId); // eslint-disable-line no-await-in-loop
        if (!parent) break;
        handlers.unshift({ id: parent.ownerId, name: parent.ownerName });
        parentId = parent.forwardedFrom;
        depth += 1;
      }
      const chain = [originator, ...handlers].filter((n) => n.name);
      // Only worth showing once it's genuinely a chain (originator + ≥2 handlers).
      if (chain.length >= 3) t.forwardChain = chain;
    }
  }

  // The bonus grace days ride along so the UI can say exactly when a task stops counting
  // as on-time (the same number scanOverdueTasks and the completion scoring use). It is a
  // single cached settings read, and it is 0 unless leadership sets one.
  const gSettings = await Setting.getSingleton();
  const graceDays = Math.max(0, gSettings.bonus?.graceDays ?? 0);

  // The approval queue widened its DB filter above to reach copies stuck on somebody
  // else's signature; only the JS pass can tell which of those really qualify, so the
  // ones that don't are dropped here rather than padding the caller's inbox.
  const rows = awaiting ? out.filter((t) => t.awaitingApproval || t.canSignOffEarly) : out;
  return { tasks: rows, total: awaiting ? rows.length : total, page, limit, noDueHidden, graceDays };
}

export async function taskSummary(actor) {
  // The same exclusion listTasks applies: work I passed on isn't counted as mine, or the
  // badge would promise more rows than the list shows.
  const passedOn = await Task.distinct('forwardedFrom', { assignedBy: actor._id, forwardedFrom: { $ne: null } });
  const [mine, assigned, tagged] = await Promise.all([
    // Mine = what I OWN (my own to-dos + work delegated to me). Tagged rows are somebody
    // else's work and are counted separately below, never here — these are the figures
    // the stat boxes and the header badge show.
    Task.aggregate([
      { $match: { owner: actor._id, ...(passedOn.length ? { _id: { $nin: passedOn } } : {}) } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
    Task.aggregate([{ $match: { assignedBy: actor._id } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Task.aggregate([
      { $match: { collaborators: actor._id, owner: { $ne: actor._id } } },
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]),
  ]);
  const pick = (agg, st) => agg.find((a) => a._id === st)?.n ?? 0;
  const box = (agg) => ({ pending: pick(agg, 'PENDING'), done: pick(agg, 'DONE'), total: pick(agg, 'PENDING') + pick(agg, 'DONE') });
  return { mine: box(mine), assigned: box(assigned), tagged: box(tagged) };
}
