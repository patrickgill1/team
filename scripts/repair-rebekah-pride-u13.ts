// @ts-nocheck
/**
 * One-off: add Rebekah K to Pride U13's coachIds array.
 *
 * Audit 2026-12-21 flagged user "7Gg4ueht…" as unmirrored-coach — her
 * user.role=coach and user.teamIds includes Pride U13, but she is on
 * NONE of the team's staff arrays (coachIds / assistantCoachIds /
 * managerIds / headCoachId). Without this fix every coach action she
 * attempts on Pride U13 would 403 silently. The nightly sweep can't
 * do this automatically — promoting a user-side belief into a staff
 * array would be a privilege escalation vector, so it only mirrors
 * head/asst drift into coachIds, never fabricates a coach role from
 * scratch. One-off manual write instead.
 *
 * Verified before patching that the user doc exists, role='coach', and
 * teamIds includes Pride U13. Idempotent (arrayUnion).
 *
 * Dry-run by default. Pass --live to apply.
 */
import * as admin from 'firebase-admin';
import * as path from 'path';
admin.initializeApp({ credential: admin.credential.cert(path.resolve(__dirname, 'firebase-service-account.json')) });
const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

const LIVE = process.argv.includes('--live');
const TEAM_ID = 'tFsSqJuCc1YegGZbsHiL'; // Pride U13 — confirm from audit output
const UID_PREFIX = '7Gg4ueht';

(async () => {
  console.log(`\nMODE: ${LIVE ? 'LIVE' : 'DRY RUN'}\n`);

  // Resolve exact team id (audit truncated to 8 chars) and find Rebekah.
  const teamsSnap = await db.collection('teams').get();
  const team = teamsSnap.docs.find((t) => t.id.startsWith('tFsSqJuC'));
  if (!team) {
    console.error('Pride U13 team not found');
    process.exit(1);
  }
  const td: any = team.data();
  console.log(`team: "${td.name}" (${team.id})`);
  console.log(`  current coachIds           = ${JSON.stringify(td.coachIds || [])}`);
  console.log(`  current assistantCoachIds  = ${JSON.stringify(td.assistantCoachIds || [])}`);
  console.log(`  current managerIds         = ${JSON.stringify(td.managerIds || [])}`);
  console.log(`  current headCoachId        = ${td.headCoachId || null}`);

  const usersSnap = await db.collection('users').get();
  const user = usersSnap.docs.find((u) => u.id.startsWith(UID_PREFIX));
  if (!user) {
    console.error(`user with uid starting ${UID_PREFIX} not found`);
    process.exit(1);
  }
  const ud: any = user.data();
  console.log(`\nuser: "${ud.name || ud.email}" (${user.id})`);
  console.log(`  role         = ${ud.role}`);
  console.log(`  teamIds      = ${JSON.stringify(ud.teamIds || [])}`);

  // Sanity: user must be a coach AND have Pride U13 in her teamIds.
  if (ud.role !== 'coach' && ud.role !== 'team_manager') {
    console.error(`ABORT: user.role=${ud.role}, not coach/team_manager`);
    process.exit(1);
  }
  const uTeamIds: string[] = Array.isArray(ud.teamIds) ? ud.teamIds : [];
  if (!uTeamIds.includes(team.id)) {
    console.error(`ABORT: user.teamIds does not include ${team.id} — refusing to add unrelated user to team`);
    process.exit(1);
  }

  if ((td.coachIds || []).includes(user.id)) {
    console.log('\nAlready on coachIds — nothing to do.');
    process.exit(0);
  }

  console.log(`\nPlanned: teams/${team.id}.coachIds arrayUnion("${user.id}")`);

  if (!LIVE) {
    console.log('\n(Dry run — no writes applied. Pass --live to execute.)');
    process.exit(0);
  }

  await db.doc(`teams/${team.id}`).update({ coachIds: FieldValue.arrayUnion(user.id) });
  console.log(`\nApplied. Rebekah now on Pride U13 coachIds. Her next coach-action attempt will succeed.`);
  process.exit(0);
})();
