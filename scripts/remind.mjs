// .eXe evening reminder: run by GitHub Actions every 15 minutes.
// Sends a push to anyone whose reminder hour has arrived (in their own time zone),
// who hasn't been reminded today, and who still has open tasks on today's board.
import admin from 'firebase-admin';

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
if (!sa.project_id) { console.log('FIREBASE_SERVICE_ACCOUNT secret not set yet: skipping'); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const APP_URL = 'https://akem-droid.github.io/EXE/';

const localParts = (tz) => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour };
};

const users = await db.collection('users').get();
let sent = 0;
for (const u of users.docs) {
  const ref = db.doc(`users/${u.id}/private/push`);
  const snap = await ref.get();
  if (!snap.exists) continue;
  const p = snap.data();
  if (!p.on || !p.token || typeof p.hour !== 'number') continue;
  let now;
  try { now = localParts(p.tz || 'America/Toronto'); } catch { now = localParts('America/Toronto'); }
  if (now.hour < p.hour || now.hour > p.hour + 1 || p.lastSent === now.date) continue;
  const tasks = await db.collection(`users/${u.id}/tasks`).where('d', '==', now.date).get();
  const open = tasks.docs.filter(d => d.data().done !== true).length;
  if (!open) { await ref.update({ lastSent: now.date }); continue; }
  try {
    await admin.messaging().send({
      token: p.token,
      notification: { title: '.eXe', body: `${open} task${open === 1 ? '' : 's'} still on your board. Tomorrow doesn’t exist.` },
      webpush: { fcmOptions: { link: APP_URL }, notification: { icon: APP_URL + 'icon-192.png' } },
    });
    await ref.update({ lastSent: now.date });
    sent++;
  } catch (e) {
    console.warn('push failed', u.id, e.code);
    if (e.code === 'messaging/registration-token-not-registered' || e.code === 'messaging/invalid-argument') await ref.update({ on: false });
  }
}
console.log(`checked ${users.size} users, sent ${sent} reminders`);
