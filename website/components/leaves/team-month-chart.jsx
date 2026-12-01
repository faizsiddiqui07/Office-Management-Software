'use client';

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bar, BarChart, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { CalendarRange } from 'lucide-react';
import { api } from '@/lib/api';
import { liteOn } from '@/lib/lite-mode';
import { GlassCard } from '@/components/glass/glass-card';

/**
 * POORI TEAM KA SAAL, MAHINE-BA-MAHINE (owner, 1 Dec 2026).
 *
 * KIS SAWAAL KA JAWAB HAI: "kis mahine sabse zyada log chhutti par hote hain." Ye aaj tak
 * kahin nahi dikhta tha — Leaves page par sirf apna balance, Calendar par sirf holidays,
 * Reports me ek din ki ginti. Clash ki chetavni tabhi aati hai jab koi request approve
 * karne jaate hain, yaani pattern BAAD me pata chalta tha. Yahan ek nazar me dikh jaata
 * hai ki December me paanch log ek saath chhutti maang rahe hain.
 *
 * ── DIKHAWAT KE FAISLE, AUR UNKI WAJAH ──
 *
 * EK HI RANG, DO SHAKLEIN. Guzre mahine ka aankda "jo hua" hai, aage ke mahine ka "jo
 * abhi se approved hai" — do alag pakkeapan ki baatein, isliye inhe ek jaisa dikhana
 * jhooth hoga. PAR ye do alag CHEEZEIN bhi nahi hain (measure wahi hai), isliye do alag
 * RANG bhi galat hote. Hal: wahi `--chart-1`, aage ke mahine tirchhi lakeeron (hatch) ke
 * saath. Ye dataviz ka niyam hai — rang cheez ka peechha karta hai, uske darje ka nahi.
 *
 * HARA RANG JAAN-BOOJH KAR NAHI (pehle WFH ke liye socha tha): skill ka validator chala
 * kar dekha — `#31ba6f` dark mode me lightness band se BAHAR hai (0.699, FAIL). Isliye
 * WFH yahan bar nahi banta, tooltip me alag se likha jaata hai.
 *
 * DIN GINE JAATE HAIN, LOG NAHI. "3 log chhutti par the" ye nahi batata ki ek banda 5 din
 * tha aur do log 1-1 din. Planning ke liye din hi asli paimana hai; kitne LOG the wo
 * tooltip me hai.
 *
 * WFH BAR ME NAHI JUDTA: wo chhutti hai hi nahi (uska `workingDays` 0 hota hai — banda kaam
 * kar raha hai, bas ghar se). Jodne par "office khaali hai" wala jhootha aankda banta.
 *
 * AANKDE BAR KE UPAR LIKHE HAIN (sirf jahan 0 se zyada ho): skill ka niyam ki har point par
 * number mat likho, par contrast ka WARN "dikhne wale label ya table" maangta hai. Khaali
 * mahine par 0 likhna shor hai, isliye wahan kuch nahi.
 *
 * LITE MODE: `liteOn()` seedha render me — ye component `dynamic(..., { ssr: false })` se
 * aata hai, to hydration ka sawaal nahi (dekho lib/lite-mode.js). Hook se karte to recharts
 * apni animation shuru kar chuka hota.
 */

const MONTH_LABEL = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortMonth = (ym) => MONTH_LABEL[Number(ym.slice(5, 7))];
const longMonth = (ym) => `${shortMonth(ym)} ${ym.slice(0, 4)}`;
const dayWord = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;

function ChartTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const m = payload[0]?.payload;
  if (!m) return null;
  const bits = [];
  if (m.casual) bits.push(`Casual ${m.casual}`);
  if (m.sick) bits.push(`Sick ${m.sick}`);
  if (m.other) bits.push(`Other ${m.other}`);
  return (
    <div className="glass-strong rounded-xl px-3 py-2 text-xs shadow-lg ring-1 ring-border/60">
      <p className="font-semibold text-foreground">{longMonth(m.ym)}{m.future ? ' · approved ahead' : ''}</p>
      <p className="mt-0.5 text-foreground">
        {m.days ? `${dayWord(m.days)} off` : 'Nobody off'}
        {m.people ? <span className="text-muted-foreground"> · {m.people} {m.people === 1 ? 'person' : 'people'}</span> : null}
      </p>
      {bits.length ? <p className="mt-0.5 text-muted-foreground">{bits.join(' · ')}</p> : null}
      {/* WFH chhutti nahi hai, isliye bar me nahi — par approver ko jaanna to chahiye. */}
      {m.wfhDays ? <p className="mt-1 border-t border-border/50 pt-1 text-muted-foreground">From home: {dayWord(m.wfhDays)}</p> : null}
    </div>
  );
}

export function TeamMonthChart() {
  const still = liteOn();
  // Phone par 12 mahine ke naam ek doosre par chadh jaate hain — 310px ke chart me har
  // naam ke liye ~23px bachta hai, aur "Apr" 11px font par ~22px leta hai. Browser me
  // chala kar yahi dikha: "Nov Dec" aur "Jan Feb" sat rahe the. Isliye patli screen par
  // ek-chhod-ek mahina (Apr, Jun, Aug, Oct, Dec, Feb) — pehla akshar dikhane se behtar
  // hai, kyunki J se Jan/Jun/Jul teeno ho sakte hain.
  //
  // CALLBACK REF (plain useRef NAHI) — ye is repo ki pehle se seekhi hui baat hai, aur
  // maine yahan dobara wahi galti ki thi: data load hone tak chart ka dabba render hota
  // hi nahi, to `useRef` wala effect pehle (khaali) render par chal kar `null` dekhta hai,
  // chup-chaap lautta hai, aur `[]` deps ki wajah se DOBARA KABHI NAHI CHALTA. Browser me
  // yahi dikha: dabba 310px ka tha phir bhi 12 ke 12 mahine chhapte rahe. Node ko STATE me
  // rakhne se effect theek us waqt chalta hai jab dabba sach me banta hai.
  // (Wahi hal components/shell/whats-new-dialog.jsx me likha hai.)
  const [box, setBox] = React.useState(null);
  const [tight, setTight] = React.useState(false);
  React.useEffect(() => {
    if (!box) return undefined;
    const measure = () => setTight(box.clientWidth > 0 && box.clientWidth < 420);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(box);
    return () => ro.disconnect();
  }, [box]);
  const { data, isLoading, isError } = useQuery({
    queryKey: ['leaves', 'team-months'],
    queryFn: () => api.get('/leaves/team-months'),
  });

  const months = data?.months ?? [];
  const busiest = months.reduce((best, m) => (!m.future && m.days > (best?.days ?? 0) ? m : best), null);
  const anyFuture = months.some((m) => m.future && m.days > 0);
  const total = months.reduce((s, m) => s + m.days, 0);

  return (
    <GlassCard className="p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <CalendarRange className="size-4 shrink-0 text-muted-foreground" />
            Team leave by month
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {data?.label ? `${data.label} · ` : ''}days the team was off — so a busy month is visible before the requests arrive.
          </p>
        </div>
        {/* Do shakleinon ki legend. Ek hi series hoti to legend ki zaroorat hi nahi hoti. */}
        {anyFuture ? (
          <div className="flex shrink-0 items-center gap-3 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-[3px]" style={{ background: 'var(--chart-1)' }} /> Taken
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-[3px] ring-1 ring-inset" style={{ background: 'var(--chart-1)', opacity: 0.45 }} /> Approved ahead
            </span>
          </div>
        ) : null}
      </div>

      {isLoading ? (
        <div className="mt-4 h-[200px] animate-pulse rounded-xl bg-foreground/[0.05]" />
      ) : isError ? (
        <p className="mt-6 text-center text-sm text-muted-foreground">Could not load the year.</p>
      ) : total === 0 ? (
        <p className="mt-6 text-center text-sm text-muted-foreground">No approved leave in this year yet.</p>
      ) : (
        <>
          <div ref={setBox} className="mt-3 h-[200px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={months} margin={{ top: 18, right: 4, bottom: 0, left: 0 }}>
                <defs>
                  {/* Aage ke mahine: wahi rang, tirchhi lakeerein — rang nahi badalta. */}
                  <pattern id="leaveAhead" width="6" height="6" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
                    <rect width="6" height="6" fill="var(--chart-1)" opacity="0.18" />
                    <line x1="0" y1="0" x2="0" y2="6" stroke="var(--chart-1)" strokeWidth="3" opacity="0.85" />
                  </pattern>
                </defs>
                {/* Patli screen par ek-chhod-ek label, aur wo FORMATTER se — recharts ke
                    `interval` se nahi: `interval={1}` is version me maana hi nahi gaya
                    (browser me chala kar dekha — 310px par bhi 12 ke 12 naam aate rahe).
                    Khaali string lautana har version me chalta hai.
                    (Tippani element ke BAAHAR hai: JSX attribute ki kataar ke beech tippani
                    likhne par build girti hai — is repo me ye galti pehle bhi ho chuki hai.) */}
                <XAxis
                  dataKey="ym"
                  tickFormatter={(v, i) => (tight && i % 2 === 1 ? '' : shortMonth(v))}
                  tickLine={false}
                  axisLine={false}
                  interval={0}
                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                />
                <YAxis
                  allowDecimals={false}
                  width={28}
                  tickLine={false}
                  axisLine={false}
                  tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }}
                />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: 'rgba(127,127,127,0.08)' }} />
                <Bar
                  isAnimationActive={still ? false : 'auto'}
                  dataKey="days"
                  radius={[4, 4, 0, 0]}
                  maxBarSize={34}
                  label={{ position: 'top', fontSize: 11, fill: 'var(--muted-foreground)', formatter: (v) => (v > 0 ? v : '') }}
                >
                  {months.map((m) => (
                    <Cell key={m.ym} fill={m.future ? 'url(#leaveAhead)' : 'var(--chart-1)'} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>

          {busiest?.days ? (
            <p className="mt-1 text-xs text-muted-foreground">
              Busiest so far: <span className="font-medium text-foreground">{longMonth(busiest.ym)}</span> — {dayWord(busiest.days)} across {busiest.people} {busiest.people === 1 ? 'person' : 'people'}.
            </p>
          ) : null}

          {/* Screen-reader ke liye wahi aankde table me (dataviz ka niyam: table hamesha
              maujood ho). Aankh se dikhne wale label aur tooltip upar hain hi.

              `sr-only` DABBE par hai, table par NAHI — aur ye zaroori hai: `sr-only` width
              1px deta hai, par `display: table` us width ko sirf NEECHE ki hadd maanta hai
              (auto table layout) aur content jitna phail jaata hai. Table par seedha lagane
              se wo 446px chaudi rahi aur phone par POORA PAGE dayein-baayein khisakne laga
              (naapa: 375px screen par scrollWidth 478). Dabba 1px ka rehta hai aur
              `overflow: hidden` andar wali table ko baahar nahi aane deta. */}
          <div className="sr-only">
          <table>
            <caption>Team leave by month, {data?.label}</caption>
            <thead>
              <tr><th scope="col">Month</th><th scope="col">Leave days</th><th scope="col">People</th><th scope="col">From home</th></tr>
            </thead>
            <tbody>
              {months.map((m) => (
                <tr key={m.ym}>
                  <th scope="row">{longMonth(m.ym)}{m.future ? ' (approved ahead)' : ''}</th>
                  <td>{m.days}</td>
                  <td>{m.people}</td>
                  <td>{m.wfhDays}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </>
      )}
    </GlassCard>
  );
}
