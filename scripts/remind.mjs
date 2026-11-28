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

const TEST = process.env.TEST_SEND === 'true';
const users = await db.collection('users').get();
if (TEST) {
  // Test mode: one sample notification to whoever switched reminders on most recently.
  let best = null;
  for (const u of users.docs) { const s = await db.doc(`users/${u.id}/private/push`).get(); if (s.exists && s.data().on && s.data().token && (!best || (s.data().updated || 0) > (best.updated || 0))) best = s.data(); }
  if (!best) { console.log('no one has reminders on'); process.exit(0); }
  await admin.messaging().send({ token: best.token, notification: { title: '.eXe', body: 'Test: this is what your evening reminder looks like. ✅' }, webpush: { fcmOptions: { link: APP_URL }, notification: { icon: APP_URL + 'icon-192.png' } } });
  console.log('test sent'); process.exit(0);
}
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
// ---- reaction pings: bundled every run, quiet 11 pm – 8 am ----
const EMO = { fire: '🔥', clap: '🙌', flex: '💪', lol: '😂', gem: '💎', flag: '🚩' };
let rxSent = 0;
for (const u of users.docs) {
  const ref = db.doc(`users/${u.id}/private/push`);
  const snap = await ref.get();
  if (!snap.exists) continue;
  const p = snap.data();
  if (!p.on || !p.token || p.reactPings === false) continue;
  if (!p.lastReactPing) { await ref.update({ lastReactPing: Date.now() }); continue; }
  let hour; try { hour = localParts(p.tz || 'America/Toronto').hour; } catch { hour = localParts('America/Toronto').hour; }
  if (hour >= 23 || hour < 8) continue;
  const crews = Array.isArray(u.data().crews) ? u.data().crews : [];
  const hits = [];
  for (const cid of crews) {
    const members = await db.collection(`crews/${cid}/members`).get();
    if (!members.docs.some(m => m.id === u.id)) continue;
    for (const m of members.docs) {
      if (m.id === u.id) continue;
      const rx = await db.collection(`crews/${cid}/members/${m.id}/reacts`).where('o', '==', u.id).get();
      for (const d of rx.docs) {
        const x = d.data();
        if ((x.at || 0) > p.lastReactPing && x.lastOn && x[x.lastOn] === true) hits.push({ who: m.data().name || 'Someone', e: EMO[x.lastOn] || '', tid: x.tid, at: x.at });
      }
    }
  }
  if (!hits.length) continue;
  hits.sort((a, b) => b.at - a.at);
  let body;
  if (hits.length === 1) {
    const t = await db.doc(`users/${u.id}/tasks/${hits[0].tid}`).get();
    const name = t.exists ? String(t.data().t || '').slice(0, 60) : 'your task';
    body = `${hits[0].who} ${hits[0].e} “${name}”`;
  } else {
    body = `${hits.length} new reactions on your board: ${[...new Set(hits.map(h => h.e))].join(' ')}`;
  }
  try {
    await admin.messaging().send({ token: p.token, notification: { title: '.eXe', body }, webpush: { fcmOptions: { link: APP_URL }, notification: { icon: APP_URL + 'icon-192.png', tag: 'exe-reactions' } } });
    rxSent++;
  } catch (e) { console.warn('rx push failed', u.id, e.code); }
  await ref.update({ lastReactPing: Math.max(...hits.map(h => h.at)) });
}
console.log(`checked ${users.size} users, sent ${sent} reminders, ${rxSent} reaction pings`);
