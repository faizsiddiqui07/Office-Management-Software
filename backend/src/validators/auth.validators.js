import { z } from 'zod';

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1, 'Password is required'),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(10, 'Invalid token'),
  newPassword: z.string().min(8, 'New password must be at least 8 characters'),
});

export const updateProfileSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  phone: z.string().max(40).optional().or(z.literal('')),
  // Date of birth (YYYY-MM-DD, company TZ); '' clears it. Kept in sync with the person's
  // BIRTHDAY calendar entry. Not-in-the-future is checked in the controller.
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD').optional().or(z.literal('')),
  // Accepts a normal URL or a small base64 data-URL (photos are downscaled
  // client-side to ~256px, same store-in-Mongo pattern as the company logos).
  avatarUrl: z.string().max(200000).optional().or(z.literal('')),
  // Profile-photo modal par "Skip for now" — server par tareekh darj hoti hai.
  skipAvatarPrompt: z.boolean().optional(),
});

/**
 * "What's new" ka modal band karte waqt: kaun-kaun si update padh li.
 *
 * PEHLE YAHAN `.max(20)` THA, AUR WO EK TIME-BOMB THA (theek kiya 1 Dec 2026).
 *
 * Purani tippani likhti thi "20 se zyada ek baar me kabhi nahi — modal sirf un-padhi
 * updates dikhata hai", yaani maan liya gaya tha ki itni updates jamaa hongi hi nahi.
 * Jamaa ho gayin: jo banda mahino app na khole, uske saamne saari un-padhi updates EK
 * HI modal me aati hain aur client un sabki id EK array me bhejta hai. Prod me ek bande
 * ke paas 19 un-padhi thin — yaani do aam update aur, aur uska ack hamesha 422 par
 * girta.
 *
 * Us haalat ka nateeja bahut bura hota: wo scroll karta, tick karta, Close dabata —
 * modal screen se hat jaata (wo local state hai) par server par KUCH DARJ NA HOTA, aur
 * koi error bhi na dikhta (mutation par na retry hai na onError). Agli baar app kholte
 * hi wahi deewar phir saamne. Hamesha ke liye. Aur modal band kiye bina app ka koi panna
 * khulta hi nahi.
 *
 * Ab hadd itni hai ki chhoo hi na sake. Client ab 20-20 ke batch me bhejta hai
 * (website/components/shell/whats-new-dialog.jsx), to ye hadd uske liye bemaani hai —
 * par wo purane bundle wale phone ke liye zaroori hai jinme nayi build abhi gayi nahi.
 * Hadd poori tarah hatai NAHI: server id ki jaanch karta hi nahi (list frontend ke code
 * me hai), to ek request me kitna kooda aa sakta hai uski seema honi chahiye.
 */
export const ackReleasesSchema = z.object({
  ids: z.array(z.string().min(1).max(80)).min(1).max(200),
});
