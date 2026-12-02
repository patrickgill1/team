// @ts-nocheck
import * as admin from 'firebase-admin';
import * as path from 'path';
admin.initializeApp({ credential: admin.credential.cert(path.resolve(__dirname, 'firebase-service-account.json')) });
const db = admin.firestore();

// Dec 2026 XP audit follow-up: find every team whose name matches
// /rudinsky/i and dump xpConfig state. If enabled:false, that
// explains why Ava's 22 goals produced zero stat-derived XP grants
// — every call to maybeGrant* short-circuits at the master gate
// (badgeGrants.ts:61) before touching the worker. Fix: flip
// xpConfig.enabled on the team then run /xp/backfill-commit.

(async () => {
  const snap = await db.collection('teams').get();
  const matches = snap.docs.filter(d => /rudinsky/i.test(String(d.data()?.name || '')));
  console.log(`Teams matching /rudinsky/i: ${matches.length}\n`);
  for (const t of matches) {
    const d: any = t.data();
    console.log(`== ${d.name}  id=${t.id}`);
    console.log(`   clubId=${d.clubId || '(none)'}`);
    console.log(`   isActive=${d.isActive !== false}`);
    console.log(`   xpSystemEnabled=${d.xpSystemEnabled}`);
    console.log(`   xpConfig.enabled      = ${d.xpConfig?.enabled}`);
    console.log(`   xpConfig.backfilledAt = ${d.xpConfig?.backfilledAt ? d.xpConfig.backfilledAt.toDate?.()?.toISOString?.() || d.xpConfig.backfilledAt : '(none)'}`);
    console.log(`   xpConfig.enabledAt    = ${d.xpConfig?.enabledAt ? d.xpConfig.enabledAt.toDate?.()?.toISOString?.() || d.xpConfig.enabledAt : '(none)'}`);
    const sources = d.xpConfig?.sources || {};
    const keys = Object.keys(sources).sort();
    if (keys.length === 0) {
      console.log(`   xpConfig.sources      = (defaults)`);
    } else {
      console.log(`   xpConfig.sources:`);
      for (const k of keys) console.log(`     ${k.padEnd(22)} ${JSON.stringify(sources[k])}`);
    }
    console.log('');
  }
  process.exit(0);
})();
