'use client';

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, Clock, LayoutGrid, List, TriangleAlert, Wrench } from 'lucide-react';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';
import { DataTable } from '@/components/glass/data-table';
import { StatCard } from '@/components/glass/stat-card';
import { Button } from '@/components/ui/button';
import { AttendanceStatusBadge, attendanceStatusText } from './attendance-status-badge';
import { SelfieView } from './selfie-view';
import { RegularizationDialog } from './regularization-dialog';
import { TableSkeleton } from '@/components/glass/skeletons';
import { AttendanceHeatmap } from './attendance-heatmap';
import { PeriodFilter } from '@/components/glass/period-filter';
import { resolvePeriod } from '@/lib/date-period';
import { formatTime, formatDuration, formatDayLabel, companyYMD } from '@/lib/time';

/** Is din selfie se attendance lagi thi? */
const hasSelfie = (r) => !!(r.checkInMeta?.selfieKey || r.checkOutMeta?.selfieKey);

/**
 * Is row ka din, 'YYYY-MM-DD' me.
 *
 * Server ab har row par `dateYMD` bhejta hai. Purane jawab (ya cache me pada purana
 * data) us field ke bina aa sakta hai, isliye `date` se nikaalne ka raasta bhi rakha
 * hai — par `companyYMD` se, slice se KABHI nahi: `date` company-midnight ka UTC
 * instant hai, to ISO ke pehle 10 akshar poora ek din peechhe padte hain.
 */
const rowYMD = (r) => r.dateYMD || companyYMD(r.date);

/** Khaali din par "0m" nahi — dash, jaise dossier aur PDF dikhate hain. */
const dur = (mins) => (mins ? formatDuration(mins) : <span className="text-muted-foreground">—</span>);

const ALL_COLUMNS = [
  {
    id: 'date',
    header: 'Date',
    // accessorFn YMD par, kacche `date` par nahi: ab table me asli rows (jinke paas ISO
    // `date` hai) aur bharey hue khaali din (jinke paas sirf `dateYMD` hai) saath me
    // aate hain. Dono ko ek hi roop me naapna zaroori hai, warna sorting ek din khisak
    // jaati hai aur do format aapas me ulat-pulat ho jaate hain.
    accessorFn: (r) => rowYMD(r),
    cell: ({ row }) => formatDayLabel(rowYMD(row.original)),
  },
  { accessorKey: 'checkInAt', header: 'In', cell: ({ row }) => formatTime(row.original.checkInAt) },
  { accessorKey: 'checkOutAt', header: 'Out', cell: ({ row }) => formatTime(row.original.checkOutAt) },
  { accessorKey: 'workedMinutes', header: 'Worked', cell: ({ row }) => dur(row.original.workedMinutes) },
  {
    accessorKey: 'overtimeMinutes',
    header: 'Overtime',
    cell: ({ row }) => (
      <span className={row.original.overtimeMinutes ? 'font-medium text-primary' : ''}>
        {dur(row.original.overtimeMinutes)}
      </span>
    ),
  },
  {
    id: 'status',
    header: 'Status',
    // Sort/search by the text actually shown ("Present (late)" etc.), not the raw enum.
    accessorFn: (r) => attendanceStatusText(r),
    cell: ({ row }) => <AttendanceStatusBadge attendance={row.original} />,
  },
  {
    id: 'selfie',
    header: 'Selfie',
    enableSorting: false,
    // Selfie wale check-in par late nahi lagti, isliye wo saaf dikhna CHAHIYE — chhupa hua
    // nahi. Yahi iska ikloata control hai (owner ka faisla): penalty nahi, par nazar bani
    // rahe. Photo kaun dekh sakta hai ye server tay karta hai — apni row hamesha, baaki
    // tabhi jab viewEveryone ho.
    cell: ({ row }) => {
      const r = row.original;
      const hasIn = !!r.checkInMeta?.selfieKey;
      const hasOut = !!r.checkOutMeta?.selfieKey;
      if (!hasIn && !hasOut) return null;
      return (
        <span className="flex flex-col items-start gap-0.5">
          {hasIn ? <SelfieView attendanceId={r.id} which="in" meta={r.checkInMeta} takenOn={rowYMD(r)} /> : null}
          {hasOut ? <SelfieView attendanceId={r.id} which="out" meta={r.checkOutMeta} takenOn={rowYMD(r)} /> : null}
        </span>
      );
    },
  },
  {
    id: 'fix',
    header: '',
    enableSorting: false,
    // E7: a past day with a check-in but no check-out is a forgotten checkout. Instead of
    // hunting for the correction form and re-typing the date, offer a one-tap "Fix" that
    // opens it already seeded with that day. Today's still-open shift is left alone — they
    // may yet check out.
    cell: ({ row }) => {
      const r = row.original;
      const ymd = rowYMD(r);
      // Dono taraf company ka calendar-din. Pehle yahan kaccha `r.date` tha — ek ISO
      // instant — aur uski tulna `todayYMD()` se hoti thi. Wo do tareeke se galat tha:
      // (1) `date` 18 Nov ke liye "2026-11-17T18:30:00.000Z" hota hai, to tulna EK DIN
      // peechhe se hoti thi aur AAJ ki khuli shift par bhi "Fix" aa jaata tha — jabki
      // neeche ka comment kehta hai ki nahi aana chahiye; (2) `todayYMD()` DEVICE ki
      // ghadi se banta hai, jabki poora app company time par chalta hai.
      const forgotCheckout = !!r.checkInAt && !r.checkOutAt && ymd < companyYMD(new Date());
      if (!forgotCheckout) return null;
      return (
        <RegularizationDialog
          prefill={{ dateYMD: ymd, reason: 'Forgot to check out' }}
          trigger={
            <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-xs text-amber-600 hover:text-amber-600 dark:text-amber-400">
              <Wrench className="size-3.5" /> Fix
            </Button>
          }
        />
      );
    },
  },
];

export function AttendanceHistory() {
  // This window is a SERVER query, so "All time" is deliberately not on offer: it
  // would pull every day a long-serving person has ever worked to draw ten rows.
  // Opens on the current month, exactly where the old month picker opened.
  const [period, setPeriod] = React.useState({ preset: 'this_month', from: '', to: '' });
  /**
   * TABLE YA MAHINA — owner ka faisla, 2 Dec 2026.
   *
   * "Jaise CEO & President wale role me attendance page me full month ka graph aata hai,
   * waise hi jo-jo attendance lagata hai uske page me bhi — lekin SIRF USI ka data."
   *
   * Ye wahi `AttendanceHeatmap` hai jo kisi bande ke page (dossier) par pehle se chal rahi
   * hai, aur wo WAHI array leti hai jo neeche ki table chhapti hai (`fill=true` se bhara
   * hua `days`). Isliye jaali aur table kabhi alag jawab de hi nahi sakte — na koi naya
   * request, na koi naya field, na backend me ek line.
   *
   * Table DEFAULT hai: jo roz dekhne ki cheez hai wo pehle, shakl waala jawab maang kar.
   */
  const [view, setView] = React.useState('table');
  const range = resolvePeriod(period);

  const { data, isLoading } = useQuery({
    queryKey: ['attendance', 'history', range.from, range.to],
    queryFn: () => {
      // Both sides optional: a half-filled custom range still returns something
      // instead of leaving the table stuck on its skeleton.
      //
      // 100 is the server's own ceiling (attendance.validators.js caps `limit`),
      // and asking for more is a 422, not a bigger page — which is exactly how
      // this table came back empty the first time. Three months is ~92 working
      // days, so every chip fits; only a long CUSTOM range can hit the ceiling,
      // and the line under the table says so when it does.
      // `fill=true` → server khaali din bhi bhejta hai: Sunday, company holiday, aur
      // wo din jab koi aaya hi nahi. Un dinon ki Attendance row kabhi banti hi nahi
      // (naapa: 725 rows wale DB me ABSENT = 0, HOLIDAY = 0), isliye bina iske ye table
      // sirf "Present / On leave" dikha sakti thi. Wahi calendar Team-member page
      // pehle se dikhata hai — ab dono ek hi helper se aate hain.
      //
      // Dono taraf date chahiye, warna server bharne se mana kar deta hai (kitne din
      // bharne hain ye jaane bina khaali din banta hi nahi).
      const qs = new URLSearchParams({ limit: '100' });
      if (range.from) qs.set('from', range.from);
      if (range.to) qs.set('to', range.to);
      if (range.from && range.to) qs.set('fill', 'true');
      return api.get(`/attendance?${qs.toString()}`);
    },
  });
  const records = React.useMemo(() => data?.records ?? [], [data]);
  const clipped = (data?.total ?? 0) > records.length;

  // Selfie ka column SIRF tab dikhta hai jab is window me kam se kam ek din selfie se
  // attendance lagi ho. Ye site par jaane walon ke liye hai — office me baithne wale
  // ke liye wo poore mahine ek khaali khamba tha. Ginti POORI window par hai, sirf
  // is page par nahi: warna agla page kholte hi column gayab ho jata aur table hil jati.
  const showSelfie = React.useMemo(() => records.some(hasSelfie), [records]);
  const columns = React.useMemo(
    () => (showSelfie ? ALL_COLUMNS : ALL_COLUMNS.filter((c) => c.id !== 'selfie')),
    [showSelfie],
  );

  const summary = React.useMemo(() => {
    const present = records.filter((r) => r.status === 'PRESENT' || r.status === 'LATE').length;
    const late = records.filter((r) => r.status === 'LATE' && !r.excused).length; // excused = on-duty, not late
    // Worked from home — days that would otherwise appear in no stat at all.
    const wfh = records.filter((r) => r.status === 'WFH').length;
    const overtime = records.reduce((s, r) => s + (r.overtimeMinutes || 0), 0);
    return { present, late, wfh, overtime };
  }, [records]);

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard
          label="Days present"
          value={summary.present}
          icon={CalendarDays}
          tone="success"
          hint={summary.wfh ? `+${summary.wfh} from home` : undefined}
        />
        <StatCard label="Late arrivals" value={summary.late} icon={TriangleAlert} tone="warning" />
        <StatCard label="Total overtime" value={formatDuration(summary.overtime)} icon={Clock} tone="info" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-medium text-muted-foreground">History</h3>
        <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
          {/* Switcher ka dhaancha wahi hai jo kisi bande ke page par aur Calendar ke
              Month/Agenda par hai — ek hi app me do alag tarah ke switcher nahi. */}
          <div className="flex shrink-0 rounded-lg bg-muted/40 p-0.5">
            <button
              type="button"
              onClick={() => setView('table')}
              aria-pressed={view === 'table'}
              className={cn(
                'inline-flex min-h-10 items-center gap-1 rounded-md px-3 py-1 text-xs font-medium sm:min-h-0 sm:px-2.5',
                view === 'table' ? 'bg-background shadow-sm' : 'text-muted-foreground',
              )}
            >
              <List className="size-3.5" /> Table
            </button>
            <button
              type="button"
              onClick={() => setView('month')}
              aria-pressed={view === 'month'}
              className={cn(
                'inline-flex min-h-10 items-center gap-1 rounded-md px-3 py-1 text-xs font-medium sm:min-h-0 sm:px-2.5',
                view === 'month' ? 'bg-background shadow-sm' : 'text-muted-foreground',
              )}
            >
              <LayoutGrid className="size-3.5" /> Month
            </button>
          </div>
          <PeriodFilter
            value={period}
            onChange={setPeriod}
            presets={['this_month', 'last_month', 'last_3', 'custom']}
            max={companyYMD(new Date())}
            className="w-full sm:w-auto"
          />
        </div>
      </div>

      {/* Never let a window quietly show less than it holds. */}
      {clipped ? (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          Showing the {records.length} most recent days of {data.total} in this window — pick a shorter one to see the rest.
        </p>
      ) : null}

      {isLoading ? (
        <TableSkeleton rows={6} cols={8} />
      ) : view === 'month' ? (
        /* Jaali ko POORI window chahiye, isliye `records` hi jaata hai — wahi array jo
           table chhapti hai. Khaali din (Sunday, holiday, koi nahi aaya) server pehle se
           bhej raha hai (`fill=true`), warna jaali me chhed dikhte. */
        <AttendanceHeatmap days={records} from={range.from} to={range.to} />
      ) : (
        <DataTable
          columns={columns}
          data={records}
          searchable={false}
          pageSize={12}
          emptyMessage="No attendance records this month."
        />
      )}
    </div>
  );
}
