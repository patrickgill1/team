// @ts-nocheck
import * as admin from 'firebase-admin';
import * as path from 'path';
admin.initializeApp({ credential: admin.credential.cert(path.resolve(__dirname, 'firebase-service-account.json')) });
const db = admin.firestore();

const PATRICK_UID = 'Leek1JUyr2dWaUAw7Uem6XY61v22';

(async () => {
  // 1) Latest 30 chat_messages (any sender) ordered by timestamp,
  // then filter to Patrick client-side (avoids composite index).
  console.log('\n[1] chat_messages collection, scanning latest 100 to find Patrick\'s:');
  const topAll = await db.collection('chat_messages')
    .orderBy('timestamp', 'desc')
    .limit(100)
    .get()
    .catch(e => { console.log('  err', e.message); return null; });
  if (topAll) {
    const mine = topAll.docs.filter(d => (d.data() as any).senderId === PATRICK_UID).slice(0, 10);
    console.log(`  found ${mine.length} of mine in the latest 100 overall`);
    for (const m of mine) {
      const md: any = m.data();
      const ts = md.timestamp?.toDate?.() || md.timestamp;
      const atts = md.attachments;
      console.log(`  ${m.id}  ts=${ts}  threadId=${md.threadId || '-'}  teamId=${md.teamId || '-'}  content="${(md.content || '').slice(0, 30)}"  atts=${atts ? JSON.stringify(atts).slice(0, 300) : 'none'}`);
    }
  }

  // 2) chat_group_threads
  const threads = await db.collection('chat_group_threads')
    .where('participants', 'array-contains', PATRICK_UID)
    .get();
  console.log(`\n[2] Patrick is in ${threads.size} group threads`);
  for (const t of threads.docs) {
    const td: any = t.data();
    const partNames = (td.participantNames || []).join(', ');
    console.log(`  thread ${t.id} participants=${JSON.stringify(td.participants)} names="${partNames}" isDm=${td.isDm} kind=${td.kind}`);
    console.log(`\nDM thread: ${t.id}  participants=${JSON.stringify(td.participants)}  names=${partNames}`);

    // Grab last 5 messages Patrick sent
    const msgs = await db.collection('chat_group_threads').doc(t.id)
      .collection('messages')
      .orderBy('timestamp', 'desc')
      .limit(20)
      .get();
    console.log(`  last ${msgs.size} messages from Patrick:`);
    for (const m of msgs.docs) {
      const md: any = m.data();
      const ts = md.timestamp?.toDate?.() || md.timestamp;
      const atts = md.attachments;
      console.log(`  ${m.id}  ts=${ts}  content="${(md.content || '').slice(0, 40)}"  attachments=${atts ? JSON.stringify(atts).slice(0, 400) : 'none'}`);
    }
  }
  process.exit(0);
})();
