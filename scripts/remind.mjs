// .eXe evening reminder: run by GitHub Actions every 15 minutes.
// Sends a push to anyone whose reminder hour has arrived (in their own time zone),
// who hasn't been reminded today, and who still has open tasks on today's board.
import admin from 'firebase-admin';

const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || '{}');
if (!sa.project_id) { console.log('FIREBASE_SERVICE_ACCOUNT secret not set yet: skipping'); process.exit(0); }
admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const APP_URL = 'https://akem-droid.github.io/EXE/';


// Send one notification to every device a person registered; drop tokens that are gone.
async function sendTo(ref, p, notification, extra = {}) {
  const tokens = [...new Set([...(Array.isArray(p.tokens) ? p.tokens : []), p.token].filter(Boolean))];
  if (!tokens.length) return 0;
  const res = await admin.messaging().sendEach(tokens.map(token => ({ token, notification, webpush: { fcmOptions: { link: extra.link || APP_URL }, notification: { icon: APP_URL + 'icon-192.png', ...(extra.tag ? { tag: extra.tag } : {}) } } })));
  const dead = tokens.filter((t, i) => !res.responses[i].success && ['messaging/registration-token-not-registered', 'messaging/invalid-argument', 'messaging/invalid-registration-token'].includes(res.responses[i].error?.code));
  if (dead.length) { const keep = tokens.filter(t => !dead.includes(t)); await ref.update({ tokens: keep, token: keep[0] || null }); }
  return res.successCount;
}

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
  for (const u of users.docs) { const s = await db.doc(`users/${u.id}/private/push`).get(); if (s.exists && s.data().on && (s.data().token || (s.data().tokens || []).length) && (!best || (s.data().updated || 0) > (best.updated || 0))) best = { ...s.data(), ref: s.ref }; }
  if (!best) { console.log('no one has reminders on'); process.exit(0); }
  await sendTo(best.ref, best, { title: '.eXe', body: 'Test: this is what your evening reminder looks like. ✅' });
  console.log('test sent'); process.exit(0);
}
let sent = 0;
for (const u of users.docs) {
  const ref = db.doc(`users/${u.id}/private/push`);
  const snap = await ref.get();
  if (!snap.exists) continue;
  const p = snap.data();
  if (!p.on || !(p.token || (p.tokens || []).length) || typeof p.hour !== 'number') continue;
  let now;
  try { now = localParts(p.tz || 'America/Toronto'); } catch { now = localParts('America/Toronto'); }
  if (now.hour < p.hour || p.lastSent === now.date) continue; // any time from the chosen hour until midnight
  const tasks = await db.collection(`users/${u.id}/tasks`).where('d', '==', now.date).get();
  const open = tasks.docs.filter(d => d.data().done !== true).length;
  if (!open) { await ref.update({ lastSent: now.date }); continue; }
  try {
    const n = await sendTo(ref, p, { title: '.eXe', body: `${open} task${open === 1 ? '' : 's'} still on your board. Tomorrow doesn’t exist.` });
    await ref.update({ lastSent: now.date });
    if (n) sent++;
  } catch (e) { console.warn('push failed', u.id, e.code); }
}
// ---- reaction pings: bundled every run, quiet 11 pm – 8 am ----
const EMO = { fire: '🔥', clap: '🙌', flex: '💪', lol: '😂', gem: '💎', flag: '🚩' };
let rxSent = 0;
for (const u of users.docs) {
  const ref = db.doc(`users/${u.id}/private/push`);
  const snap = await ref.get();
  if (!snap.exists) continue;
  const p = snap.data();
  if (!p.on || !(p.token || (p.tokens || []).length) || p.reactPings === false) continue;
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
    if (await sendTo(ref, p, { title: '.eXe', body }, { tag: 'exe-reactions' })) rxSent++;
  } catch (e) { console.warn('rx push failed', u.id, e.code); }
  await ref.update({ lastReactPing: Math.max(...hits.map(h => h.at)) });
}
// ---- morning #1 ping: who closed yesterday on top of each crew (8–11 am local) ----
const prevDate = (d) => { const [y, m, dd] = d.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, dd - 1)); return t.toISOString().slice(0, 10); };
const dayPts = new Map();
const ptsOn = async (uid, date) => {
  const k = uid + '|' + date; if (dayPts.has(k)) return dayPts.get(k);
  const s = await db.doc(`users/${uid}/days/${date}`).get();
  const v = s.exists && Array.isArray(s.data().ts) ? s.data().ts.reduce((a, e) => a + Math.max(0, Math.min(3, +e.p || 0)) + (e.b === 1 && +e.p > 0 ? 1 : 0), 0) : 0;
  dayPts.set(k, v); return v;
};
const crewCache = new Map();
let winSent = 0;
for (const u of users.docs) {
  const ref = db.doc(`users/${u.id}/private/push`);
  const snap = await ref.get();
  if (!snap.exists) continue;
  const p = snap.data();
  if (!p.on || !(p.token || (p.tokens || []).length) || p.dailyWinner === false) continue;
  let now; try { now = localParts(p.tz || 'America/Toronto'); } catch { now = localParts('America/Toronto'); }
  if (now.hour < 8 || now.hour >= 15 || p.lastWinnerPing === now.date) continue; // 8 am – 3 pm
  const y = prevDate(now.date), lines = [];
  for (const cid of (Array.isArray(u.data().crews) ? u.data().crews : [])) {
    if (!crewCache.has(cid)) {
      const [c, mem] = await Promise.all([db.doc(`crews/${cid}`).get(), db.collection(`crews/${cid}/members`).get()]);
      crewCache.set(cid, { name: c.exists ? c.data().name : 'your crew', members: mem.docs.map(m => ({ id: m.id, name: m.data().name || 'Someone' })) });
    }
    const crew = crewCache.get(cid);
    if (!crew.members.some(m => m.id === u.id) || crew.members.length < 2) continue;
    const scores = await Promise.all(crew.members.map(async m => ({ ...m, p: await ptsOn(m.id, y) })));
    const top = Math.max(...scores.map(s => s.p));
    if (top <= 0) continue;
    const winners = scores.filter(s => s.p === top);
    const meWon = winners.some(w => w.id === u.id);
    if (winners.length > 1) lines.push(`${winners.map(w => w.id === u.id ? 'You' : w.name).join(' & ')} tied for #1 in ${crew.name} yesterday (${top} pts).`);
    else if (meWon) lines.push(`🏆 You closed yesterday at #1 in ${crew.name} with ${top} pts. Defend it.`);
    else lines.push(`🏆 ${winners[0].name} closed yesterday at #1 in ${crew.name} with ${top} pts. Your move.`);
  }
  await ref.update({ lastWinnerPing: now.date });
  if (!lines.length) continue;
  try {
    if (await sendTo(ref, p, { title: '.eXe', body: lines.slice(0, 2).join(' ') }, { tag: 'exe-winner', link: APP_URL + '#board' })) winSent++;
  } catch (e) { console.warn('winner push failed', u.id, e.code); }
}
// ---- 9 am nudge: nothing on today's board yet ----
let amSent = 0;
for (const u of users.docs) {
  const ref = db.doc(`users/${u.id}/private/push`);
  const snap = await ref.get();
  if (!snap.exists) continue;
  const p = snap.data();
  if (!(p.token || (p.tokens || []).length)) continue; // no opt-out: an empty board at 9 am always gets nudged
  let now; try { now = localParts(p.tz || 'America/Toronto'); } catch { now = localParts('America/Toronto'); }
  if (now.hour < 9 || now.hour >= 12 || p.lastMorningNudge === now.date) continue;
  const today = await db.collection(`users/${u.id}/tasks`).where('d', '==', now.date).limit(1).get();
  await ref.update({ lastMorningNudge: now.date });
  if (!today.empty) continue;
  try {
    if (await sendTo(ref, p, { title: '.eXe', body: 'Plan a list upon waking, before acedia awakes.' }, { tag: 'exe-morning' })) amSent++;
  } catch (e) { console.warn('morning push failed', u.id, e.code); }
}
// ---- nightly cleanup: delete tasks older than 3 days for everyone, even people who stopped opening the app ----
// Runs once per day (first run after 4 am Toronto). Hall of Fame nominees are kept. Points history (days) is never touched.
let cleaned = 0;
const tor = localParts('America/Toronto');
const metaRef = db.doc('meta/cleanup');
const meta = await metaRef.get();
if (tor.hour >= 4 && (!meta.exists || meta.data().last !== tor.date)) {
  await metaRef.set({ last: tor.date, at: Date.now() });
  const d0 = new Date(tor.date + 'T12:00:00Z'); d0.setUTCDate(d0.getUTCDate() - 4); // 4 days back: safe for every time zone
  const cut = d0.toISOString().slice(0, 10);
  const f0 = new Date(tor.date + 'T12:00:00Z'); f0.setUTCDate(f0.getUTCDate() - 9);
  const flagCut = f0.toISOString().slice(0, 10);
  const del = async (refs) => { for (let i = 0; i < refs.length; i += 400) { const b = db.batch(); refs.slice(i, i + 400).forEach(r => b.delete(r)); await b.commit(); } cleaned += refs.length; };
  for (const u of users.docs) {
    try {
      const crews = Array.isArray(u.data().crews) ? u.data().crews : [];
      const keep = new Set();
      for (const cid of crews) { const n = await db.collection(`crews/${cid}/members/${u.id}/noms`).get(); n.docs.forEach(d => keep.add(d.id)); }
      const old = (await db.collection(`users/${u.id}/tasks`).where('d', '<', cut).get()).docs.filter(d => !keep.has(d.id));
      await del(old.map(d => d.ref));
      for (const cid of crews) {
        const mt = (await db.collection(`crews/${cid}/members/${u.id}/tasks`).where('d', '<', cut).get()).docs.filter(d => !keep.has(d.id));
        const rx = (await db.collection(`crews/${cid}/members/${u.id}/reacts`).where('d', '<', cut).get()).docs.filter(d => d.data().flag !== true || d.data().d < flagCut);
        await del([...mt, ...rx].map(d => d.ref));
      }
    } catch (e) { console.warn('cleanup failed', u.id, e.message); }
  }
}
console.log(`cleanup deleted ${cleaned} old docs`);
console.log(`checked ${users.size} users, sent ${sent} reminders, ${rxSent} reaction pings, ${winSent} #1 pings, ${amSent} morning nudges`);
