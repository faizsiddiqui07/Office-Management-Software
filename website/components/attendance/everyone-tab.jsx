'use client';

import * as React from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CalendarOff, CalendarRange, ChartGantt, Check, Clock, Download, Home, Hourglass, List, LogOut, Pencil, TriangleAlert, UserCheck, UserPlus, Users, UserX } from 'lucide-react';
import { api, downloadFile, API_BASE_URL } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { can, roleName } from '@/lib/permissions';
import { effectiveStatus } from '@/lib/attendance';
import { DatePicker } from '@/components/ui/date-picker';
import { MonthPicker } from '@/components/ui/month-picker';
import { TimePicker } from '@/components/ui/time-picker';
import { APP_LIVE_YMD } from '@/lib/app-live';
import { formatYMD } from '@/lib/leave';
import { AttendanceStatusBadge, attendanceStatusText } from './attendance-status-badge';
import { DataTable } from '@/components/glass/data-table';
import { SelfieView } from './selfie-view';
import { DayTimeline } from './day-timeline';
import { TeamMonth } from './team-month';
import { StatTile } from '@/components/glass/stat-tile';
import { TableSkeleton } from '@/components/glass/skeletons';
import { QueryError } from '@/components/glass/query-error';
import { AppDialog } from '@/components/glass/app-dialog';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { formatTime, formatDuration, todayYMD, companyYMD } from '@/lib/time';
import { LEAVE_TYPES } from '@/lib/leave';

/**
 * MonthPicker 'this' ya 'YYYY-MM' deta hai; is tab ki ek hi `date` state hai, to use us mahine
 * ki pehli tareekh bana dete hain. Isse mahine se din par wapas aate waqt tareekh us mahine me
 * hi rehti hai, aur Month sheet ka download bhi wahi mahina leta hai.
 */
function monthStart(v) {
  const now = new Date();
  const ym = /^\d{4}-\d{2}$/.test(String(v)) ? v : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const first = `${ym}-01`;
  // Chalu mahine me aaj se aage mat jao — DatePicker ki apni hadd bhi aaj hi hai.
  const t = todayYMD();
  return first > t ? t : first;
}

/** Is there a selfie anywhere in this day's roster? */
const hasSelfie = (r) => !!(r.attendance?.checkInMeta?.selfieKey || r.attendance?.checkOutMeta?.selfieKey);

const ALL_COLUMNS = [
  {
    id: 'employee',
    header: 'Employee',
    // Search matches everything the cell displays (name, ID, department).
    accessorFn: (r) => `${r.user.name} ${r.user.employeeId} ${r.user.department || ''}`,
    cell: ({ row }) => (
      <div className="min-w-0">
        <p className="truncate font-medium">{row.original.user.name}</p>
        <p className="truncate text-xs text-muted-foreground">
          {row.original.user.employeeId} · {row.original.user.department || '—'}
        </p>
      </div>
    ),
  },
  {
    id: 'role',
    header: 'Role',
    // Editable label so searching/sorting matches what's displayed ("Nucleus Team", not TEAM).
    accessorFn: (r) => roleName(r.user),
    cell: ({ row }) => <span className="text-sm text-muted-foreground">{roleName(row.original.user)}</span>,
  },
  { id: 'in', header: 'In', accessorFn: (r) => r.attendance?.checkInAt ?? '', cell: ({ row }) => formatTime(row.original.attendance?.checkInAt) },
  { id: 'out', header: 'Out', accessorFn: (r) => r.attendance?.checkOutAt ?? '', cell: ({ row }) => formatTime(row.original.attendance?.checkOutAt) },
  { id: 'worked', header: 'Worked', accessorFn: (r) => r.attendance?.workedMinutes ?? -1, cell: ({ row }) => formatDuration(row.original.attendance?.workedMinutes) },
  {
    id: 'overtime',
    header: 'Overtime',
    accessorFn: (r) => r.attendance?.overtimeMinutes ?? -1,
    cell: ({ row }) => {
      const ot = row.original.attendance?.overtimeMinutes;
      return ot ? (
        <span className="font-medium tabular-nums text-emerald-600 dark:text-emerald-300">+{formatDuration(ot)}</span>
      ) : (
        <span className="text-xs text-muted-foreground">—</span>
      );
    },
  },
  {
    id: 'selfie',
    header: 'Selfie',
    enableSorting: false,
    // Site se laga hua check-in. Us par late nahi lagti aur geo-fence bhi nahi lagta,
    // isliye leadership ko yahan SAAF dikhna chahiye — yahi iska ikloata control hai
    // (owner ka faisla, 12 Oct 2026). "My attendance" wali table me bhi yahi column hai.
    cell: ({ row }) => {
      const a = row.original.attendance;
      const hasIn = !!a?.checkInMeta?.selfieKey;
      const hasOut = !!a?.checkOutMeta?.selfieKey;
      if (!a || (!hasIn && !hasOut)) return <span className="text-xs text-muted-foreground">—</span>;
      return (
        <span className="flex flex-col items-start gap-0.5">
          {hasIn ? <SelfieView attendanceId={a.id} which="in" meta={a.checkInMeta} takenOn={companyYMD(a.date)} /> : null}
          {hasOut ? <SelfieView attendanceId={a.id} which="out" meta={a.checkOutMeta} takenOn={companyYMD(a.date)} /> : null}
        </span>
      );
    },
  },
  {
    id: 'status',
    header: 'Status',
    accessorFn: (r) => attendanceStatusText(r.attendance, r.status),
    cell: ({ row }) => <AttendanceStatusBadge attendance={row.original.attendance} fallback={row.original.status} />,
  },
  {
    id: 'reason',
    header: 'Late reason',
    cell: ({ row }) => {
      const a = row.original.attendance;
      if (row.original.status !== 'LATE' || !a) return <span className="text-xs text-muted-foreground">—</span>;
      const cat = a.lateReason?.category;
      const note = a.lateReason?.note;
      if (!cat && !note) return <span className="text-xs italic text-muted-foreground">No reason</span>;
      return (
        <span className="block max-w-[180px] truncate text-xs text-muted-foreground" title={[cat, note].filter(Boolean).join(' · ')}>
          {cat || note}
        </span>
      );
    },
  },
];

/**
 * Table | Timeline aur Day | Month — dono ek hi shakl ke. Dhaancha Calendar page ke Month/Agenda
 * aur team-member page ke Table/Grid wala hai; ek hi app me teen tarah ke switcher nahi.
 *
 * COMPONENT KE BAHAR HONA ZAROORI HAI. Andar likha tha to har render par ek NAYA component type
 * banta tha, aur React purane button hata kar naye laga deta. Keyboard se Enter dabao to jis
 * button par focus tha wo DOM se hi gayab — focus body par chala jaata aur agla Tab page ke
 * shuru se chalta. Ye har render par hota tha: query refetch, koi filter dabao, ya dialog me
 * waqt type karo. Lint isko nahi pakadta (eslint-config-next me wo rule band hai).
 */
function Switcher({ value, onChange, options }) {
  return (
    <div className="flex rounded-lg bg-muted/40 p-0.5">
      {options.map((o) => (
        <button
          key={o.v}
          type="button"
          onClick={() => onChange(o.v)}
          aria-pressed={value === o.v}
          className={cn(
            'inline-flex min-h-10 items-center gap-1 rounded-md px-3 py-1 text-xs font-medium sm:min-h-0 sm:px-2.5',
            value === o.v ? 'bg-background shadow-sm' : 'text-muted-foreground',
          )}
        >
          <o.icon className="size-3.5" /> {o.label}
        </button>
      ))}
    </div>
  );
}

function Field({ label, value }) {
  return (
    <div className="rounded-lg bg-foreground/[0.04] p-2.5 ring-1 ring-border/50">
      <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm font-medium tabular-nums">{value}</p>
    </div>
  );
}

const API_BASE = API_BASE_URL;

/** Authenticated CSV download (day roster or month payroll matrix). */
async function downloadCsv(path, filename) {
  // One iOS-safe download path for the whole app — see downloadFile.
  await downloadFile(`${API_BASE}/api${path}`, filename);
}

/**
 * FILTER KA KEY SCREEN PAR NAHI DIKHNA CHAHIYE.
 *
 * Pehle do jagah seedha `statusFilter` chhap raha tha, to "From home" chunne par likha
 * aata tha "No wfh staff for this day." aur "Not checked out" par "No open staff for this
 * day." — ye 21 Nov 2026 se pehle bhi aisa hi tha, bas kisi ki nazar nahi padi. Us din
 * `onleave` aur `awaited` jude, aur "No onleave staff for this day." saaf dikhne laga.
 *
 * Do alag lafz chahiye the: ek chip wali adhoori baat ke liye ("showing on leave") aur ek
 * poore vaaky ke liye ("Nobody was on leave on this day.") — ek hi lafz dono me theek nahi
 * baithta. Isliye dono yahan likhe hain.
 */
const FILTER_COPY = {
  present: { chip: 'everyone working', empty: 'Nobody was working on this day.' },
  late: { chip: 'late arrivals', empty: 'Nobody arrived late on this day.' },
  absent: { chip: 'absent', empty: 'Nobody was absent on this day.' },
  wfh: { chip: 'working from home', empty: 'Nobody worked from home on this day.' },
  onleave: { chip: 'on leave', empty: 'Nobody was on leave on this day.' },
  awaited: { chip: 'not in yet', empty: 'Nobody is still expected on this day.' },
  open: { chip: 'not checked out', empty: 'Everybody who checked in also checked out on this day.' },
};

export function EveryoneTab() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const canExcuse = !!user && can(user, 'approveRegularization');
  /**
   * DASHBOARD KE TILE SE SEEDHE YAHAN (owner, 2 Dec 2026).
   *
   * "Team today" ka koi bhi tile dabao, to Attendance ka Everyone tab usi chhaanti ke
   * saath khulta hai: `?tab=everyone&status=onleave&jump=1`.
   *
   * `status` sirf SHURUAATI haalat tay karta hai — uske baad banda jo chahe chune, URL use
   * wapas nahi kheenchta (isliye `useState` ka initialiser, koi effect nahi). Warna filter
   * badalne par wo chupchaap purani jagah laut jaata.
   *
   * Naam wahi jo neeche `statusFilter` pehle se samajhta hai, taaki do shabdkosh na banein.
   */
  const params = useSearchParams();
  /**
   * `?jump=1` — aate hi neeche table tak khisak jao.
   *
   * Tile dashboard par upar hote hain aur table yahan neeche; bina iske tile dabane par
   * page to badal jaata hai par aankh ko kuch hila hua nahi dikhta (phone par to table
   * screen se hi bahar hoti hai).
   *
   * DO frame ruk kar, ek se nahi — ye seekh task-board.jsx me pehle se likhi hai: router
   * nayi route ko page ke SIRE par rakhta hai, aur pehle frame ka scroll wo khud mita deta
   * hai. Doosra frame uske baad padta hai. `scroll-mt` wrapper par hai, taaki chipki hui
   * topbar table ka sira na dhak le.
   */
  const jumpRef = React.useRef(null);
  const wantsJump = params.get('jump') === '1';
  React.useEffect(() => {
    if (!wantsJump) return undefined;
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => jumpRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    });
    return () => { cancelAnimationFrame(outer); cancelAnimationFrame(inner); };
  }, [wantsJump]);

  const [date, setDate] = React.useState(todayYMD());
  const [selected, setSelected] = React.useState(null);
  const [statusFilter, setStatusFilter] = React.useState(() => {
    const want = params.get('status');
    return ['present', 'late', 'absent', 'wfh', 'onleave', 'awaited', 'open'].includes(want) ? want : null;
  }); // null | 'present' | 'late' | 'absent' …
  const [exporting, setExporting] = React.useState(''); // '' | 'day' | 'month'
  // Default TABLE, aur chunaav yaad NAHI rakha jaata — wahi niyam jo owner ne team-member
  // page ke Table/Grid par diya tha: jo hamesha dikhta tha wahi khule, doosra roop ek tap door.
  const [view, setView] = React.useState('table'); // 'table' | 'timeline'
  // Din ka roster ya poore mahine ki jaali. DO ALAG SAWAAL hain, isliye do alag darje:
  // mahine wale roop me upar ke nau card, date picker, table aur timeline — kuch nahi dikhta.
  // Wo card EK DIN ginte hain; mahine ki jaali ke upar "Late 2" aur jaali me "Late 19" ek
  // saath chhapta, yaani ek hi lafz ke do jawab.
  const [scope, setScope] = React.useState('day'); // 'day' | 'month'

  const exportDay = async () => {
    setExporting('day');
    try {
      await downloadCsv(`/attendance/export.csv?all=true&from=${date}&to=${date}`, `attendance-${date}.csv`);
      toast.success('Day sheet downloaded');
    } catch (e) {
      toast.error(e?.message || 'Could not download');
    } finally {
      setExporting('');
    }
  };

  const exportMonth = async () => {
    const month = date.slice(0, 7);
    setExporting('month');
    try {
      await downloadCsv(`/attendance/matrix.csv?month=${month}`, `attendance-${month}.csv`);
      toast.success('Month sheet downloaded');
    } catch (e) {
      toast.error(e?.message || 'Could not download');
    } finally {
      setExporting('');
    }
  };

  const { data, dataUpdatedAt, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['attendance', 'overview', date],
    queryFn: () => api.get(`/attendance/overview?date=${date}`),
    // Mahine wale roop me ye request bhejni hi nahi: wahan iska data dikhta hi nahi, par har
    // baar mahina badalne par `date` badalti hai — yaani naya queryKey aur ek fazool request
    // EK AISE DIN ke liye jise koi dekh hi nahi raha.
    enabled: scope === 'day',
  });

  const excuseMut = useMutation({
    mutationFn: ({ id, excused }) => api.post(`/attendance/${id}/excuse`, { excused }),
    onSuccess: (_res, vars) => {
      toast.success(vars.excused ? 'Marked as on-duty / excused' : 'Excuse removed');
      setSelected((s) => (s && s.attendance ? { ...s, attendance: { ...s.attendance, excused: vars.excused } } : s));
      qc.invalidateQueries({ queryKey: ['attendance'] });
      qc.invalidateQueries({ queryKey: ['my-summary'] }); // the streak card counts today
    },
    onError: (e) => toast.error(e?.message || 'Could not update'),
  });

  // Leadership: edit a person's day — set times, mark on leave, or clear.
  const [editing, setEditing] = React.useState(false);
  const [editMode, setEditMode] = React.useState('present'); // 'present' | 'leave' | 'absent'
  const [editIn, setEditIn] = React.useState('');
  const [editOut, setEditOut] = React.useState('');
  const [leaveType, setLeaveType] = React.useState('CASUAL');
  const hhmm = (iso) => (iso ? formatTime(iso) : ''); // 24h HH:mm for the time input

  React.useEffect(() => {
    setEditing(false);
    setEditMode(selected?.attendance?.checkInAt ? 'present' : 'present');
    setEditIn(hhmm(selected?.attendance?.checkInAt));
    setEditOut(hhmm(selected?.attendance?.checkOutAt));
    setLeaveType('CASUAL');
  }, [selected]);

  const editDate = data?.date ?? date;

  const saveEditMut = useMutation({
    mutationFn: () => {
      if (editMode === 'leave') {
        return api.post('/leaves/record', {
          userId: selected.user.id,
          startYMD: editDate,
          endYMD: editDate,
          type: leaveType,
        });
      }
      return api.put('/attendance/record', {
        userId: selected.user.id,
        dateYMD: editDate,
        checkIn: editMode === 'present' ? editIn || '' : '',
        checkOut: editMode === 'present' ? editOut || '' : '',
      });
    },
    onSuccess: () => {
      toast.success(editMode === 'leave' ? 'Marked on leave' : editMode === 'absent' ? 'Marked absent' : 'Attendance updated');
      qc.invalidateQueries({ queryKey: ['attendance'] });
      qc.invalidateQueries({ queryKey: ['my-summary'] }); // the streak card counts today
      qc.invalidateQueries({ queryKey: ['leaves'] });
      setEditing(false); // reset BEFORE closing so the footer doesn't deref a null row
      setSelected(null);
    },
    onError: (e) => toast.error(e?.message || 'Could not update'),
  });

  const rows = React.useMemo(() => data?.rows ?? [], [data]);
  const summary = data?.summary;
  // People who hadn't joined on this date aren't in the roster at all — say so, so a
  // short list reads as "they weren't here yet" rather than looking like missing data.
  const joinedLater = data?.joinedLater ?? [];
  const unexcusedLate = Math.max(0, (summary?.late ?? 0) - (summary?.excused ?? 0));
  const totalOvertime = React.useMemo(
    () => rows.reduce((sum, r) => sum + (r.attendance?.overtimeMinutes || 0), 0),
    [rows],
  );
  // KYUN YE GINTI YAHAN BANTI HAI: baaki saare aankde server ke `summary` me aate hain,
  // par "off today" wahan nahi hai. Server do aisi status deta hai jo na hazri hain na
  // gair-hazri — HOLIDAY (company ki chhutti ya us bande ka apna weekly off) aur BIRTHDAY
  // (uska apna din, jo usi ke liye chhutti hai). Inhe gine bina tiles ka jod "Total staff"
  // se kabhi nahi milta, aur Sunday ko to poora roster inhi do me hota hai.
  const offToday = React.useMemo(
    () => rows.filter((r) => r.status === 'HOLIDAY' || r.status === 'BIRTHDAY').length,
    [rows],
  );

  // Selfie ka column SIRF us din dikhta hai jis din kisi ne selfie se attendance lagayi ho.
  // Site par jaane wale ginti ke log hain aur ginti ke din — baaki poore mahine ye column
  // sirf "—" ka ek khaali khamba hota tha. Ginti POORE roster par hai, filter ke baad wali
  // list par nahi: warna "Absent" chunte hi column gayab ho jata aur table hil jati.
  const showSelfie = React.useMemo(() => rows.some(hasSelfie), [rows]);
  const columns = React.useMemo(
    () => (showSelfie ? ALL_COLUMNS : ALL_COLUMNS.filter((c) => c.id !== 'selfie')),
    [showSelfie],
  );

  const toggleFilter = (key) => setStatusFilter((f) => (f === key ? null : key));
  const filteredRows = React.useMemo(() => {
    if (!statusFilter) return rows;
    return rows.filter((r) => {
      // Everyone who is working today — including from home, who are working.
      if (statusFilter === 'present') return ['PRESENT', 'LATE', 'WFH'].includes(r.status);
      if (statusFilter === 'late') return r.status === 'LATE' && !r.attendance?.excused; // excused = on-duty, not late
      if (statusFilter === 'absent') return r.status === 'ABSENT';
      if (statusFilter === 'wfh') return r.status === 'WFH';
      // Ye do case 21 Nov 2026 tak NAHI the — tile bhi nahi tha aur filter bhi nahi, to
      // "aaj kaun chhutti par hai" aur "kaun abhi tak nahi aaya" ka jawab is tab par kahin
      // nahi milta tha, jabki dono ginti server pehle se bhej raha tha.
      if (statusFilter === 'onleave') return r.status === 'ON_LEAVE';
      // "Abhi tak nahi aaya" — jiski shift khatam nahi hui, use gair-hazir maana hi nahi
      // jaata (wo aa sakta hai). Din guzarne par ye khud ABSENT ban jaate hain.
      if (statusFilter === 'awaited') return r.status === 'AWAITED';
      // Checked in but never checked out — a forgotten clock-out.
      if (statusFilter === 'open') return r.attendance?.checkInAt && !r.attendance?.checkOutAt;
      return true;
    });
  }, [rows, statusFilter]);

  const sel = selected;
  const a = sel?.attendance;
  const selStatus = sel ? effectiveStatus(a, sel.status) : null;
  const isLateRow = !!a && a.status === 'LATE';
  const cat = a?.lateReason?.category;
  const note = a?.lateReason?.note;


  // `date` se, `data.date` se NAHI: mahine wale roop me din ki query band rehti hai, to uska
  // purana jawab yahan galat mahina bata sakta tha.
  const monthKey = date.slice(0, 7);

  if (scope === 'month') {
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-medium text-muted-foreground">Everyone · month at a glance</h3>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            {/* allTime band: is jaali me ek waqt me EK hi mahina dikh sakta hai, aur
                MonthPicker ka "All time" chup-chaap chalu mahine par le jaata tha. */}
            <MonthPicker allTime={false} value={monthKey} onChange={(v) => setDate(monthStart(v))} />
            <Button variant="outline" onClick={exportMonth} disabled={!!exporting} className="h-10 sm:h-8">
              <Download className="size-4" /> {exporting === 'month' ? '…' : 'Month sheet'}
            </Button>
            <Switcher
              value={scope}
              onChange={setScope}
              options={[{ v: 'day', label: 'Day', icon: CalendarOff }, { v: 'month', label: 'Month', icon: CalendarRange }]}
            />
          </div>
        </div>
        <TeamMonth
          monthKey={monthKey}
          onOpenDay={(ymd) => {
            setDate(ymd);
            setScope('day');
          }}
        />
      </div>
    );
  }

  // Request fail ho to error AKELA dikhta hai — upar ke card "Present 0 / Late 0" kehte rehte
  // to wo us din ke baare me aisi baat kehte jo pata hi nahi hai. Par SWITCHER saath rehta hai,
  // warna error se nikalne ka koi raasta hi nahi bachta (pehle ye guard mahine wali shakha se
  // bhi upar thi, to ek fail hui din-wali request poore mahine ki jaali ko kha jaati thi).
  if (isError && !data) {
    return (
      <div className="space-y-4">
        <div className="flex justify-end">
          <Switcher
            value={scope}
            onChange={setScope}
            options={[{ v: 'day', label: 'Day', icon: CalendarOff }, { v: 'month', label: 'Month', icon: CalendarRange }]}
          />
        </div>
        <QueryError title="Couldn’t load the day’s attendance" error={error} onRetry={refetch} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Switcher
          value={scope}
          onChange={setScope}
          options={[{ v: 'day', label: 'Day', icon: CalendarOff }, { v: 'month', label: 'Month', icon: CalendarRange }]}
        />
      </div>
      {/* NAAP: 9 tile hain (pehle 7 the). `xl:grid-cols-5` + overtime ka `xl:col-span-2`
          = theek do poori kataar, koi adhoora khaana nahi. `sm` par 3 ke hisaab se teen
          kataar — pehle jitni hi. Phone par 2 ke hisaab se paanch kataar (pehle chaar thi):
          do naye tile ka yahi daam hai, aur dono bina filter ke bekaar the. */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 xl:grid-cols-5">
        <StatTile
          label="Total staff"
          value={summary?.total ?? '—'}
          icon={Users}
          hint={offToday ? `${offToday} off today` : undefined}
          onClick={() => setStatusFilter(null)}
          active={statusFilter === null}
        />
        <StatTile
          label="Present"
          value={(summary?.present ?? 0) + (summary?.late ?? 0)}
          icon={UserCheck}
          tone="success"
          hint={summary?.wfh ? `+${summary.wfh} from home` : undefined}
          onClick={() => toggleFilter('present')}
          active={statusFilter === 'present'}
        />
        <StatTile label="From home" value={summary?.wfh ?? 0} icon={Home} onClick={() => toggleFilter('wfh')} active={statusFilter === 'wfh'} />
        <StatTile
          label={summary?.excused ? `Late (${summary.excused} on-duty)` : 'Late'}
          value={unexcusedLate}
          icon={TriangleAlert}
          tone="warning"
          onClick={() => toggleFilter('late')}
          active={statusFilter === 'late'}
        />
        <StatTile label="Absent" value={summary?.absent ?? 0} icon={UserX} tone="destructive" onClick={() => toggleFilter('absent')} active={statusFilter === 'absent'} />
        <StatTile
          label="On leave"
          value={summary?.onLeave ?? 0}
          icon={CalendarOff}
          tone="info"
          onClick={() => toggleFilter('onleave')}
          active={statusFilter === 'onleave'}
        />
        {/* Tone jaan-boojh kar `default` hai, warning nahi: inka faisla hua hi nahi hai.
            Wahi soch dashboard ke donut me likhi hai — "neutral, not judged yet". */}
        <StatTile
          label="Not in yet"
          value={summary?.awaited ?? 0}
          icon={Hourglass}
          onClick={() => toggleFilter('awaited')}
          active={statusFilter === 'awaited'}
        />
        <StatTile
          label="Not checked out"
          value={summary?.openCheckIn ?? 0}
          icon={LogOut}
          tone={summary?.openCheckIn ? 'warning' : 'default'}
          onClick={() => toggleFilter('open')}
          active={statusFilter === 'open'}
        />
        <StatTile
          label="Total overtime"
          value={totalOvertime ? formatDuration(totalOvertime) : '0m'}
          icon={Clock}
          tone="success"
          className="col-span-2 sm:col-span-1 xl:col-span-2"
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-medium text-muted-foreground">
          Everyone · {new Date(`${data?.date ?? date}T00:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
        </h3>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <Label htmlFor="ov-date" className="text-sm text-muted-foreground">
            Date
          </Label>
          <DatePicker
            id="ov-date"
            value={date}
            min={APP_LIVE_YMD}
            max={todayYMD()}
            onChange={(v) => setDate(v || todayYMD())}
            className="w-full bg-background/50 sm:w-44"
          />
          <div className="flex w-full gap-2 sm:w-auto">
            <Button variant="outline" onClick={exportDay} disabled={!!exporting} className="h-10 flex-1 sm:h-8 sm:flex-none">
              <Download className="size-4" /> {exporting === 'day' ? '…' : 'Day CSV'}
            </Button>
            <Button variant="outline" onClick={exportMonth} disabled={!!exporting} className="h-10 flex-1 sm:h-8 sm:flex-none">
              <Download className="size-4" /> {exporting === 'month' ? '…' : 'Month sheet'}
            </Button>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="min-w-0 text-xs text-muted-foreground">
          Tip: tap a card to filter{statusFilter ? ` (showing ${FILTER_COPY[statusFilter]?.chip ?? statusFilter})` : ''}, tap a row for full details{canExcuse ? ' or to excuse a late' : ''}.
        </p>
        {/* Dono roop ek hi `filteredRows` se bante hain aur ek hi dialog kholte hain. */}
        <span className="ml-auto">
          <Switcher
            value={view}
            onChange={setView}
            options={[{ v: 'table', label: 'Table', icon: List }, { v: 'timeline', label: 'Timeline', icon: ChartGantt }]}
          />
        </span>
      </div>

      {joinedLater.length ? (
        <div className="flex items-start gap-2 rounded-xl bg-foreground/[0.03] p-3 text-xs text-muted-foreground ring-1 ring-border/50">
          <UserPlus className="mt-0.5 size-3.5 shrink-0" />
          <p>
            <span className="font-medium text-foreground">
              {joinedLater.length} {joinedLater.length > 1 ? 'people are' : 'person is'} not listed
            </span>{' '}
            — they hadn&apos;t joined on this date:{' '}
            {joinedLater.map((p) => `${p.name} (joined ${formatYMD(p.joinedYMD)})`).join(', ')}.
          </p>
        </div>
      ) : null}

      {/* `?jump=1` ka nishaana. `scroll-mt-20` chipki hui topbar ke liye. */}
      <div ref={jumpRef} className="scroll-mt-20">
      {isLoading ? (
        <TableSkeleton rows={6} cols={8} />
      ) : view === 'timeline' ? (
        <DayTimeline
          rows={filteredRows}
          allRows={rows}
          date={data?.date ?? date}
          isHoliday={data?.isHoliday}
          asOf={dataUpdatedAt}
          emptyMessage={statusFilter ? (FILTER_COPY[statusFilter]?.empty ?? 'No staff match this filter for this day.') : 'No staff found.'}
          onPick={setSelected}
        />
      ) : (
        <DataTable
          columns={columns}
          data={filteredRows}
          searchPlaceholder="Search staff…"
          pageSize={10}
          emptyMessage={statusFilter ? (FILTER_COPY[statusFilter]?.empty ?? 'No staff match this filter for this day.') : 'No staff found.'}
          onRowClick={setSelected}
        />
      )}
      </div>

      <AppDialog
        open={!!sel}
        onOpenChange={(o) => (!o ? setSelected(null) : null)}
        title={sel?.user?.name}
        description={
          sel ? `${sel.user.employeeId} · ${roleName(sel.user)}${sel.user.department ? ` · ${sel.user.department}` : ''}` : undefined
        }
        footer={
          canExcuse ? (
            editing ? (
              <div className="flex w-full flex-wrap items-center justify-end gap-2">
                <Button variant="outline" onClick={() => setEditing(false)} disabled={saveEditMut.isPending}>
                  Cancel
                </Button>
                {!['ON_LEAVE', 'WFH'].includes(sel?.status) ? (
                  <Button onClick={() => saveEditMut.mutate()} disabled={saveEditMut.isPending}>
                    {saveEditMut.isPending ? 'Saving…' : 'Save'}
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex w-full flex-wrap items-center justify-between gap-2">
                <Button variant="outline" onClick={() => setEditing(true)}>
                  <Pencil className="size-4" /> Edit times
                </Button>
                <div className="flex flex-wrap items-center gap-2">
                  {isLateRow ? (
                    <Button
                      variant={a?.excused ? 'outline' : 'default'}
                      disabled={excuseMut.isPending}
                      onClick={() => excuseMut.mutate({ id: a.id, excused: !a.excused })}
                    >
                      {excuseMut.isPending ? 'Saving…' : a?.excused ? 'Remove excuse' : 'Excuse (on-duty)'}
                    </Button>
                  ) : null}
                  <Button variant="ghost" onClick={() => setSelected(null)}>Close</Button>
                </div>
              </div>
            )
          ) : (
            <Button variant="outline" onClick={() => setSelected(null)}>
              Close
            </Button>
          )
        }
      >
        {sel ? (
          <div className="space-y-4 py-1">
            <div className="flex flex-wrap items-center gap-2">
              {selStatus ? <AttendanceStatusBadge attendance={a} fallback={sel.status} /> : null}
              <span className="text-xs text-muted-foreground">{data?.date ?? date}</span>
            </div>

            {canExcuse && editing ? (
              sel.status === 'ON_LEAVE' ? (
                <div className="rounded-xl bg-foreground/[0.04] p-3 text-sm text-muted-foreground ring-1 ring-border/50">
                  This day is on leave. To change it, cancel the leave from the <span className="font-medium text-foreground">Leaves</span> page first.
                </div>
              ) : sel.status === 'WFH' ? (
                <div className="rounded-xl bg-foreground/[0.04] p-3 text-sm text-muted-foreground ring-1 ring-border/50">
                  This day is <span className="font-medium text-foreground">work from home</span> — there are no office hours to record. To change it, cancel the work-from-home day from the <span className="font-medium text-foreground">Leaves</span> page first.
                </div>
              ) : (
                <div className="space-y-3 rounded-xl bg-primary/[0.05] p-3 ring-1 ring-primary/15">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Edit · {editDate}</p>
                  {/* Present (times) / On leave (type) / Absent (clear) */}
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { v: 'present', label: 'Present' },
                      { v: 'leave', label: 'On leave' },
                      { v: 'absent', label: 'Absent' },
                    ].map((o) => (
                      <button
                        key={o.v}
                        type="button"
                        onClick={() => setEditMode(o.v)}
                        className={cn(
                          'rounded-lg px-2 py-2 text-sm font-medium ring-1 transition-colors',
                          editMode === o.v
                            ? 'bg-primary text-primary-foreground ring-primary'
                            : 'bg-background/50 text-muted-foreground ring-border hover:text-foreground',
                        )}
                      >
                        {o.label}
                      </button>
                    ))}
                  </div>

                  {editMode === 'present' ? (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="space-y-1.5">
                          <Label htmlFor="ed-in">Check-in</Label>
                          <TimePicker id="ed-in" value={editIn} onChange={setEditIn} className="bg-background/50" />
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="ed-out">Check-out</Label>
                          <TimePicker id="ed-out" value={editOut} onChange={setEditOut} className="bg-background/50" />
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground">Late/overtime recompute automatically from their schedule.</p>
                    </>
                  ) : null}

                  {editMode === 'leave' ? (
                    <div className="space-y-1.5">
                      <Label htmlFor="ed-leave">Leave type</Label>
                      <Select value={leaveType} onValueChange={setLeaveType}>
                        <SelectTrigger id="ed-leave" className="w-full bg-background/50">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {LEAVE_TYPES.map((t) => (
                            <SelectItem key={t.value} value={t.value}>
                              {t.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">Creates an approved leave for this day and deducts their balance (paid types).</p>
                    </div>
                  ) : null}

                  {editMode === 'absent' ? (
                    <p className="text-xs text-muted-foreground">Clears any check-in/out for this day — the person shows as absent.</p>
                  ) : null}
                </div>
              )
            ) : (
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                <Field label="Check-in" value={formatTime(a?.checkInAt)} />
                <Field label="Check-out" value={formatTime(a?.checkOutAt)} />
                <Field label="Worked" value={formatDuration(a?.workedMinutes)} />
                <Field label="Overtime" value={a?.overtimeMinutes ? `+${formatDuration(a.overtimeMinutes)}` : '—'} />
              </div>
            )}

            {isLateRow ? (
              <div className="rounded-xl bg-foreground/[0.04] p-3 ring-1 ring-border/50">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Late reason</p>
                {cat || note ? (
                  <>
                    {cat ? <p className="mt-1 text-sm font-medium">{cat}</p> : null}
                    {note ? <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-muted-foreground">{note}</p> : null}
                  </>
                ) : (
                  <p className="mt-1 text-sm italic text-muted-foreground">No reason given.</p>
                )}
                {a?.excused ? (
                  <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-success/10 px-2 py-0.5 text-xs font-medium text-success ring-1 ring-success/20">
                    <Check className="size-3.5" /> Marked on-duty (excused)
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </AppDialog>
    </div>
  );
}
