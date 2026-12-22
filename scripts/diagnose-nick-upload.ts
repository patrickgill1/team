// @ts-nocheck
/**
 * Read-only diagnostic: Nick Barker / Pride U13 upload issue.
 *
 * Dumps everything that could gate a parent upload on Pride U13:
 *   - Nick's user doc (teamIds, approved, role)
 *   - His kid(s) via players where parentIds array-contains his uid
 *   - Pride U13 team doc (coachIds, playerIds, wallConfig)
 *   - For each kid: is kid in team.playerIds? is team in kid.teamIds?
 *
 * No writes.
 */
import * as admin from 'firebase-admin';
import * as path from 'path';
admin.initializeApp({ credential: admin.credential.cert(path.resolve(__dirname, 'firebase-service-account.json')) });
const db = admin.firestore();

(async () => {
  const PRIDE_PREFIX = 'tFsSqJuC';

  // Resolve team
  const teamsSnap = await db.collection('teams').get();
  const team = teamsSnap.docs.find(t => t.id.startsWith(PRIDE_PREFIX));
  if (!team) { console.error('Pride U13 not found'); process.exit(1); }
  const td: any = team.data();
  console.log(`\nTeam: "${td.name}" (${team.id})`);
  console.log(`  clubId        = ${td.clubId}`);
  console.log(`  isActive      = ${td.isActive}`);
  console.log(`  coachIds      = ${JSON.stringify(td.coachIds || [])}`);
  console.log(`  playerIds     = (${(td.playerIds || []).length}) ${JSON.stringify((td.playerIds || []).slice(0, 10))}${(td.playerIds || []).length > 10 ? '…' : ''}`);
  console.log(`  wallConfig    = ${JSON.stringify(td.wallConfig || {})}`);

  // Find users named Nick Barker (there could be multiple; pick Pride-linked)
  const usersSnap = await db.collection('users').get();
  const nicks = usersSnap.docs.filter(u => {
    const d: any = u.data();
    const name = String(d.name || '').toLowerCase();
    const email = String(d.email || '').toLowerCase();
    return name.includes('nick') && (name.includes('barker') || email.includes('barker'));
  });
  console.log(`\nFound ${nicks.length} user doc(s) matching "nick ... barker":`);
  for (const u of nicks) {
    const d: any = u.data();
    const uTeamIds: string[] = Array.isArray(d.teamIds) ? d.teamIds : [];
    const onTeam = uTeamIds.includes(team.id);
    console.log(`\n  uid=${u.id}`);
    console.log(`    name          = ${d.name}`);
    console.log(`    email         = ${d.email}`);
    console.log(`    role          = ${d.role}`);
    console.log(`    approved      = ${d.approved}`);
    console.log(`    isActive      = ${d.isActive}`);
    console.log(`    teamIds       = ${JSON.stringify(uTeamIds)}`);
    console.log(`    onTeam(Pride) = ${onTeam ? 'YES' : 'NO — upload rule will 403'}`);
    console.log(`    subscriptionExpiresAt = ${d.subscriptionExpiresAt?.toDate?.()?.toISOString?.() || d.subscriptionExpiresAt || 'none'}`);

    // Kids linked to him
    const kidsSnap = await db.collection('players').where('parentIds', 'array-contains', u.id).get();
    console.log(`    kids via parentIds: ${kidsSnap.size}`);
    for (const p of kidsSnap.docs) {
      const pd: any = p.data();
      const pTeamIds: string[] = Array.isArray(pd.teamIds) ? pd.teamIds : (pd.teamId ? [pd.teamId] : []);
      const kidOnPride = pTeamIds.includes(team.id);
      const kidInTeamList = (td.playerIds || []).includes(p.id);
      console.log(`      - ${pd.name} (${p.id})`);
      console.log(`          teamIds         = ${JSON.stringify(pTeamIds)}`);
      console.log(`          isActive        = ${pd.isActive}`);
      console.log(`          kid.teamIds ∋ Pride = ${kidOnPride}`);
      console.log(`          Pride.playerIds ∋ kid = ${kidInTeamList}`);
    }
  }

  // Also show the full team.playerIds resolved to names for context
  console.log('\nPride U13 team.playerIds resolved:');
  for (const pid of (td.playerIds || []).slice(0, 30)) {
    const p = await db.collection('players').doc(pid).get();
    if (!p.exists) {
      console.log(`  ${pid}  (MISSING PLAYER DOC)`);
      continue;
    }
    const pd: any = p.data();
    const parentIds: string[] = Array.isArray(pd.parentIds) ? pd.parentIds : [];
    const parentLabels = [];
    for (const uid of parentIds.slice(0, 3)) {
      const pu = usersSnap.docs.find(x => x.id === uid);
      parentLabels.push(pu ? `${(pu.data() as any).name || '?'}` : uid.slice(0, 8));
    }
    console.log(`  ${pid}  ${pd.name}  parents=[${parentLabels.join(', ')}]  isActive=${pd.isActive}`);
  }

  process.exit(0);
})();
