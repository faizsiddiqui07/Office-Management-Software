/**
 * Test ke throwaway database saaf karta hai.
 *
 * KYUN: har test apna alag DB banata hai (dekho isolated-DB wala tareeka) taaki asli data
 * kabhi na chhua jaye. Test khatam hone par wo DB mitta nahi — jaan-boojh kar, taaki fail
 * hone par andar jhaank sakein. Nateeja: mahino me wo jama hote rehte hain. 4 Dec 2026 ko
 * cluster ka 85% isi kaataR ka tha, asli data se 9.5 guna zyada. Ye script wahi saaf karti hai.
 *
 * TEEN TAALE (teeno ek saath lagte hain — ek bhi toote to DB chhua nahi jaata):
 *   1. naam `office_test_` se shuru hona CHAHIYE
 *   2. naam suraksha-soochi me nahi hona chahiye (asli + demo + system DB)
 *   3. DB ya to khaali ho, ya uska sabse naya record `--days` se purana ho
 *
 * DEFAULT ME KUCH MITTA NAHI. Bina `--yes` ke ye sirf dikhati hai ki kya-kya jaayega.
 *
 *   node scripts/clean-test-dbs.js                 # sirf dikhao (safe)
 *   node scripts/clean-test-dbs.js --yes           # sach me mitao (15 din se purane + khaali)
 *   node scripts/clean-test-dbs.js --days 30 --yes # 30 din se purane hi mitao
 *   node scripts/clean-test-dbs.js --keep ui,e2e --yes   # in naamon ko chhod do
 *
 * Mitaya hua DB WAPAS NAHI aata. Isiliye default dry-run hai.
 */
import 'dotenv/config';
import { MongoClient } from 'mongodb';

/** Sirf is upsarg wale DB chhue ja sakte hain. Iske bahar ka kuch bhi — chhuo mat. */
const PREFIX = 'office_test_';

/**
 * Doosra taala. Upar wala upsarg pehle hi inhe bachaa leta hai, par ye soochi jaan-boojh kar
 * alag se likhi hai: agar kal koi PREFIX badal de ya koi asli DB ka naam `office_test_` jaisa
 * rakh de, to ye phir bhi beech me khada rahega.
 */
const PROTECTED = new Set([
  'admin', 'local', 'config',   // Mongo ke apne
  'office_management',          // ASLI data — live site
  'office_demo',                // demo site ka data — live
  'office_ui_demo',             // local demo
]);

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const val = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

const DAYS = Number(val('days', 15));
const APPLY = flag('yes');
const KEEP = String(val('keep', '')).split(',').map((s) => s.trim()).filter(Boolean);

if (!process.env.MONGODB_URI) { console.error('MONGODB_URI nahi mila (.env dekho).'); process.exit(1); }
if (!Number.isFinite(DAYS) || DAYS < 0) { console.error('--days ek sahi number hona chahiye.'); process.exit(1); }

/** Sabse naye record ka waqt — ObjectId ke andar hi banne ka time hota hai, isliye kisi
 *  schema-field (createdAt) par bharosa karne ki zaroorat nahi. */
async function lastActivity(db) {
  let newest = null;
  for (const col of await db.listCollections({}, { nameOnly: true }).toArray()) {
    try {
      const doc = await db.collection(col.name).find({}, { projection: { _id: 1 } }).sort({ _id: -1 }).limit(1).next();
      const t = doc?._id?.getTimestamp?.();
      if (t && (!newest || t > newest)) newest = t;
    } catch { /* collection padhi nahi ja saki — chhodo */ }
  }
  return newest;
}

async function main() {
  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  const { databases } = await client.db().admin().listDatabases();
  const now = new Date();

  const drop = [];
  const keep = [];
  let skippedNonTest = 0;

  for (const d of databases) {
    if (!d.name.startsWith(PREFIX) || PROTECTED.has(d.name)) { skippedNonTest += 1; continue; }
    if (KEEP.some((k) => d.name === k || d.name === PREFIX + k)) { keep.push({ ...d, why: '--keep me hai' }); continue; }

    const newest = await lastActivity(client.db(d.name));
    const age = newest ? Math.round((now - newest) / 86400000) : null;
    const mb = d.sizeOnDisk / 1048576;
    if (newest === null) drop.push({ name: d.name, mb, why: 'khaali' });
    else if (age >= DAYS) drop.push({ name: d.name, mb, why: `${age} din purana` });
    else keep.push({ name: d.name, mb, why: `sirf ${age} din purana` });
  }

  const total = drop.reduce((a, r) => a + r.mb, 0);
  console.log(`\n${APPLY ? '🗑  MITAYE JAA RAHE HAIN' : '👀 SIRF DIKHAWA (mitane ke liye --yes lagao)'}  |  hadd: ${DAYS} din\n`);
  console.log(`Chhue hi nahi gaye (asli/demo/system): ${skippedNonTest}`);

  if (keep.length) {
    console.log(`\nRAKHE JA RAHE HAIN (${keep.length}):`);
    for (const r of keep) console.log(`   ${(r.mb ?? 0).toFixed(2).padStart(7)} MB  ${r.name.padEnd(42)} ${r.why}`);
  }

  if (!drop.length) { console.log('\n✅ Mitane layak kuch nahi mila.\n'); await client.close(); return; }

  console.log(`\nMITAYE JAAYENGE (${drop.length}, kul ${total.toFixed(1)} MB):`);
  for (const r of drop) console.log(`   ${r.mb.toFixed(2).padStart(7)} MB  ${r.name.padEnd(42)} ${r.why}`);

  if (!APPLY) { console.log(`\nKuch mitaya NAHI gaya. Sach me mitane ke liye:  node scripts/clean-test-dbs.js --days ${DAYS} --yes\n`); await client.close(); return; }

  console.log('');
  let done = 0;
  for (const r of drop) {
    // Teesra taala — mitane se theek pehle naam dobara jaancho. Soochi banne aur yahan tak
    // pahunchne ke beech me kuch bhi ho sakta hai; ye ek line us khatre ko khatam karti hai.
    if (!r.name.startsWith(PREFIX) || PROTECTED.has(r.name)) { console.log(`   ⛔ ${r.name} — taala laga, chhoda`); continue; }
    await client.db(r.name).dropDatabase();
    done += 1;
    console.log(`   ✔ ${r.name}`);
  }
  console.log(`\n✅ ${done} database mitaye, ~${total.toFixed(1)} MB khaali hui.\n`);
  await client.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
