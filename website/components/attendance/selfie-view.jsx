'use client';

import * as React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Camera, ExternalLink, ImageOff, Loader2, MapPin } from 'lucide-react';
import { api } from '@/lib/api';
import { formatFullDate } from '@/lib/time';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { ZoomableImage } from '@/components/ui/zoomable-image';

/**
 * Attendance table se selfie dekhna.
 *
 * Link SIRF kholne par maanga jaata hai (`enabled: open`), pehle se nahi: har row ke liye
 * pehle se link banana matlab har baar table khulte hi darjanon signed URL — bekaar ka
 * kaam, aur wo 5 minute me mar bhi jaate. Link bucket se seedha aata hai; bucket private
 * rehta hai.
 *
 * Kaun dekh sakta hai, ye server tay karta hai (apni row hamesha, baaki tabhi jab
 * viewEveryone ho) — client sirf button dikhata hai.
 */
/**
 * Jahan se selfie li gayi thi — padhne layak, aur ek tap me map par.
 *
 * PEHLE KYA KARNA PADTA THA (owner, 26 Nov 2026): selfie kholo, photo par CHHAPE hue
 * lat/lng padho, haath se copy karo, map kholo, wahan paste karo — tab jaa kar pata
 * chalta tha ki banda tha kahan. Har ek selfie ke liye.
 *
 * Aankde photo ke pixel me to hain hi (selfie-attendance.jsx wahan stamp karta hai), par
 * wo record par bhi sach me save hote hain — `checkInMeta.lat/lng`. Wahi yahan dikhaye
 * ja rahe hain; KOI BACKEND BADLAAV NAHI, ye data pehle se aa raha tha, bas kisi ne
 * use dikhaya nahi tha.
 *
 * SELFIE PAR "OFFICE SE KITNI DOOR" NAHI DIKHA SAKTE: selfie wale raaste par geo-fence
 * jaan-bujh kar skip hoti hai (site walon ke liye hi to hai), isliye attendance.service
 * ka selfieGeoMeta() sirf lat/lng/accuracy likhta hai — `distance` likhta hi nahi. Isliye
 * jawab map hi hai, koi ek aankda nahi.
 *
 * LINK HAI, EMBEDDED MAP NAHI: embed karne par har dialog khulte hi coordinates bahar
 * chale jaate, chahe dekhne wale ko zaroorat ho ya na ho. Link par wo tabhi jaate hain
 * jab koi jaan-bujh kar tap kare.
 */
/**
 * Ek coordinate padho — ya `NaN` lauta do.
 *
 * Seedha `Number(x)` kaafi NAHI hai: `Number(null)` **0** hota hai, aur 0 ek poori tarah
 * jaayaz latitude hai. Yaani khaali field wala record "0.000000°, 0.000000°" dikha deta
 * aur Maps ka link Guinea ki khadi me le jaata — jhooth, aur bhroshe layak dikhne wala.
 */
const coord = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

/**
 * Is record par sach me jagah likhi hai ya nahi.
 *
 * SelfieWhere aur SelfieGone DONO isi se poochhte hain, jaan-bujh kar. Card par likha
 * hota hai "exact location below" — agar wo wakya aur neeche ka block alag-alag hisaab
 * lagayen, to ek din card wada karega aur neeche kuch nahi hoga.
 */
const hasCoords = (meta) => Number.isFinite(coord(meta?.lat)) && Number.isFinite(coord(meta?.lng));

function SelfieWhere({ meta }) {
  if (!hasCoords(meta)) return null;
  const lat = coord(meta.lat);
  const lng = coord(meta.lng);
  // Google ka documented format — laptop par site, phone par seedha Maps app.
  const url = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
  const acc = Number(meta?.accuracy);
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-foreground/[0.04] px-3 py-2">
      <span className="inline-flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <MapPin className="size-3.5 shrink-0" />
        <span className="min-w-0 tabular-nums">
          {lat.toFixed(6)}°, {lng.toFixed(6)}°
          {Number.isFinite(acc) ? <span className="ml-1.5">±{Math.round(acc)} m</span> : null}
        </span>
      </span>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-primary ring-1 ring-primary/30 transition-colors hover:bg-primary/10"
      >
        Open in Maps
        <ExternalLink className="size-3.5" />
      </a>
    </div>
  );
}

/**
 * "Kitne din pehle" — padhne layak, ginti nahi.
 *
 * Yahan `Math.round` nahi `Math.floor` hai: 1.9 din ko "2 days ago" kehna aage ki taraf
 * jhooth hai (abhi do din hue hi nahi). Neeche ki taraf galti maaf hai, upar ki nahi.
 */
function sinceLabel(iso) {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return '';
  const days = Math.floor((Date.now() - then.getTime()) / 86_400_000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  // Mahine 30 din ke hain par saal 365 ke — isliye SIRHAD EK HI honi chahiye, warna beech
  // me ek khaali gali ban jaati hai. Pehle banti thi: 360 din par `days/30` 12 ho jaata
  // (to "months" wali line chhoot jaati) par `days/365` abhi 0 hi hota, aur card seedha
  // "deleted 0 years ago (360 days)" chhap deta — 360 se 364 tak, har record par.
  //
  // Ab faisla ek hi jagah hai: 365 se neeche hamesha mahine (360 din = "12 months ago",
  // jo sach bhi hai aur poora bhi), 365 se saal. Upar ki taraf abhi bhi kabhi nahi
  // badhata — 729 din "1 year ago" hi rehta hai, "2 years" nahi.
  if (days < 365) {
    const months = Math.floor(days / 30);
    return `${months} month${months === 1 ? '' : 's'} ago (${days} days)`;
  }
  const years = Math.floor(days / 365);
  return `${years} year${years === 1 ? '' : 's'} ago (${days} days)`;
}

/**
 * Photo ja chuki hai — par baaki sab bacha hua hai.
 *
 * Owner ka faisla (4 Dec 2026): selfie ke din se saal bhar baad photo S3 se hat jaati
 * hai, taaki bucket bharta na rahe. Us haalat me ye page KHAALI NAHI hona chahiye —
 * owner ne teen cheezein maangi thin aur teeno yahan hain: us din selfie se lagayi thi,
 * photo kitne din pehle hati, aur coordinates (jo isi dialog me neeche `SelfieWhere` se
 * aate hain, hamesha ki tarah).
 *
 * JAGAH KA ZIKR SHARTIYA HAI. Selfie wale raaste par geo-fence jaan-bujh kar skip hoti
 * hai, isliye phone ne location na di ho (permission band, ya GPS na laga) to check-in
 * PHIR BHI ho jaata hai — bas lat/lng likhe hi nahi jaate (attendance.service.js ka
 * selfieGeoMeta khaali `{}` lautata hai). Pehle is card par bina shart likha tha
 * "...the exact location below are kept permanently", aur neeche `SelfieWhere` chup-chaap
 * kuch render hi nahi karta tha — card wada karta tha, page nibhata nahi tha. Ab dono
 * `hasCoords()` se ek hi jawab lete hain.
 *
 * TAREEKH POORI — SAAL KE SAATH. Baaki page par "Mon 20 Oct" kaafi hai kyunki wo hamesha
 * chale hue mahine ka hota hai; par ye card hai hi un dino ke liye jo SAAL BHAR se zyada
 * purane hain. Bina saal ke "Mon 20 Oct" padh kar koi bhi samjhega ki pichhle mahine ki
 * baat hai, aur "deleted 1 year ago" ke saath wo seedha ulta lagta hai.
 *
 * YE KHARABI NAHI HAI, isliye laal rang nahi. Ye tay-shuda safai hai, aur page ko wahi
 * bolna chahiye — warna dekhne wala samjhega ki kuch kho gaya.
 */
function SelfieGone({ deletedAt, takenOn, meta }) {
  const where = hasCoords(meta);
  return (
    <div className="grid place-items-center gap-3 rounded-xl bg-foreground/[0.04] px-5 py-10 text-center">
      <div className="grid size-12 place-items-center rounded-full bg-foreground/[0.06]">
        <ImageOff className="size-5 text-muted-foreground" />
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium">Photo deleted</p>
        <p className="text-xs text-muted-foreground">
          {takenOn ? <>Selfie taken on <span className="font-medium text-foreground">{formatFullDate(takenOn)}</span> · </> : null}
          deleted {sinceLabel(deletedAt)}
        </p>
      </div>
      <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
        Attendance photos are removed from storage one year after the day they were taken.
        {where
          ? ' The day, the times and the exact location below are kept permanently.'
          : ' The day and the times are kept permanently. No location was recorded for this one.'}
      </p>
    </div>
  );
}

export function SelfieView({ attendanceId, which = 'in', label, meta, takenOn }) {
  const [open, setOpen] = React.useState(false);
  // Saal poora hone par photo S3 se hat chuki hai. Ye baat record par hi likhi hai, to
  // server se poochhne ki zaroorat hi nahi — `enabled` me isi se rok di gayi hai. Bina
  // iske har aisi purani selfie par ek request jaati jiska jawab pakka 410 hota.
  const gone = meta?.selfieDeletedAt || null;

  const { data, isLoading, error } = useQuery({
    queryKey: ['attendance', 'selfie', attendanceId, which],
    queryFn: () => api.get(`/attendance/${attendanceId}/selfie/${which}`),
    enabled: open && !gone,
    staleTime: 4 * 60 * 1000, // link 5 minute chalta hai
    retry: false,
  });

  // Admin wali table (Everyone tab) me POORI ROW par `onRowClick` laga hota hai jo time-edit
  // wala dialog kholta hai (data-table.jsx ka <tr> aur mobile card). Ye component usi row ke
  // andar baithta hai, to yahan ka har click upar chal kar row tak pahunch jaata hai.
  //
  // Sirf button par rokna KAAFI NAHI nikla: React me portal se khula dialog bhi COMPONENT
  // TREE ke hisaab se isi row ke andar hota hai (DOM me bhale body par ho), isliye dialog
  // band karne wala click — X ho ya bahar ka — bhi row tak pahunch jaata tha aur selfie band
  // hote hi edit dialog khul jaata tha.
  //
  // Isliye rok poore wrapper par hai: button ka click bhi, aur dialog ke andar ka har click
  // bhi yahin ruk jaata hai. `pointerdown` bhi isliye ki Radix dialog bahar wale click ko
  // usi se sunta hai.
  const stop = (e) => e.stopPropagation();

  return (
    <span onClick={stop} onPointerDown={stop} onMouseDown={stop}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={(e) => { e.stopPropagation(); setOpen(true); }}
        className="h-7 gap-1 px-2 text-xs"
        title={gone
          ? `Photo deleted — the ${which === 'out' ? 'check-out' : 'check-in'} time ${hasCoords(meta) ? 'and location are' : 'is'} still on record`
          : `View the ${which === 'out' ? 'check-out' : 'check-in'} selfie`}
      >
        {gone ? <ImageOff className="size-3.5 opacity-60" /> : <Camera className="size-3.5" />}
        <span className={gone ? 'opacity-60' : undefined}>{label ?? (which === 'out' ? 'Out' : 'In')}</span>
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogTitle>{which === 'out' ? 'Check-out selfie' : 'Check-in selfie'}</DialogTitle>
          <DialogDescription className="sr-only">Attendance photo</DialogDescription>
          {gone ? (
            <SelfieGone deletedAt={gone} takenOn={takenOn} meta={meta} />
          ) : isLoading ? (
            <div className="grid h-64 place-items-center">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : error ? (
            <p className="py-8 text-center text-sm text-destructive">
              {error?.message || 'Could not open the photo'}
            </p>
          ) : data?.url ? (
            // Zoom yahan zaroori hai: admin phone par chehra aur jagah verify karta hai (sahi
            // banda hai ya proxy), aur 24 Oct 2026 se phone par page ka zoom band hai.
            // Pinch / double-tap se badi karke dekh sakte hain. Tap par kuch band nahi hota.
            <div className="h-[60vh] w-full overflow-hidden rounded-xl bg-black/5">
              <ZoomableImage src={data.url} alt="Attendance selfie" />
            </div>
          ) : null}
          {/* Photo ke neeche, kyunki chehra pehle dekha jaata hai aur jagah uske baad. */}
          <SelfieWhere meta={meta} />
        </DialogContent>
      </Dialog>
    </span>
  );
}
