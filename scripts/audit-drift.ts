// @ts-nocheck
/**
 * Read-only consistency audit across teams / users / players.
 *
 * Classes checked (each item is a line of output):
 *
 *  STAFF
 *   - ghost-staff:        uid on team.coachIds/asst/mgr but not on user.teamIds
 *   - unmirrored-coach:   user.role=coach|team_manager, teamId in user.teamIds,
 *                         but uid absent from team.coachIds (security gate fails)
 *   - head-without-coach: team.headCoachId set but not in team.coachIds
 *   - missing-user-doc:   uid referenced by team.* but users/{uid} doesn't exist
 *
 *  PLAYERS
 *   - orphan-playerId:    id on team.playerIds but players/{id} doesn't exist
 *   - unlinked-player:    players/{id}.teamIds has T but teams/T.playerIds missing id
 *   - stale-team-member:  id on team.playerIds but player doc's teamIds doesn't
 *                         include this team (reverse of unlinked-player)
 *
 * Writes nothing. Prints a per-class tally + a capped sample of each.
 * Pass --verbose to dump every finding instead of the first 15.
 */
import * as admin from 'firebase-admin';
import * as path from 'path';
admin.initializeApp({ credential: admin.credential.cert(path.resolve(__dirname, 'firebase-service-account.json')) });
const db = admin.firestore();

const VERBOSE = process.argv.includes('--verbose');
const SAMPLE = VERBOSE ? Infinity : 15;

type Finding = { kind: string; team?: string; user?: string; player?: string; detail?: string };
const findings: Finding[] = [];
const push = (f: Finding) => findings.push(f);

(async () => {
  const t0 = Date.now();
  console.log('\nLoading teams, users, players…');

  const [teamsSnap, usersSnap, playersSnap] = await Promise.all([
    db.collection('teams').get(),
    db.collection('users').get(),
    db.collection('players').get(),
  ]);

  const teams = teamsSnap.docs.map(d => ({ id: d.id, data: d.data() as any }));
  const users = new Map<string, any>();
  for (const u of usersSnap.docs) users.set(u.id, u.data());
  const players = new Map<string, any>();
  for (const p of playersSnap.docs) players.set(p.id, p.data());

  console.log(`  teams=${teams.length}  users=${users.size}  players=${players.size}  (${(Date.now() - t0) / 1000}s)\n`);

  const activeTeams = teams.filter(t => t.data?.isActive !== false);
  console.log(`Scanning ${activeTeams.length} active teams (skipping ${teams.length - activeTeams.length} archived)…\n`);

  // ── STAFF CHECKS ────────────────────────────────────────────────
  for (const t of activeTeams) {
    const coachIds: string[] = Array.isArray(t.data.coachIds) ? t.data.coachIds : [];
    const asstIds: string[] = Array.isArray(t.data.assistantCoachIds) ? t.data.assistantCoachIds : [];
    const mgrIds: string[] = Array.isArray(t.data.managerIds) ? t.data.managerIds : [];
    const headId: string | null = t.data.headCoachId || null;
    const allStaff = new Set<string>([...coachIds, ...asstIds, ...mgrIds, ...(headId ? [headId] : [])].filter(Boolean));

    // head-without-coach: headCoachId set but not on coachIds
    if (headId && !coachIds.includes(headId)) {
      push({ kind: 'head-without-coach', team: t.id, user: headId });
    }

    for (const uid of allStaff) {
      const u = users.get(uid);
      if (!u) {
        push({ kind: 'missing-user-doc', team: t.id, user: uid });
        continue;
      }
      const userTeamIds: string[] = Array.isArray(u.teamIds) ? u.teamIds : (u.teamId ? [u.teamId] : []);
      if (!userTeamIds.includes(t.id)) {
        push({ kind: 'ghost-staff', team: t.id, user: uid, detail: `role=${u.role}` });
      }
    }
  }

  // ── UNMIRRORED-COACH (reverse direction) ────────────────────────
  for (const [uid, u] of users) {
    const role = u?.role || '';
    if (role !== 'coach' && role !== 'team_manager') continue;
    const teamIds: string[] = Array.isArray(u.teamIds) ? u.teamIds : (u.teamId ? [u.teamId] : []);
    for (const tid of teamIds) {
      const t = teams.find(x => x.id === tid);
      if (!t) continue; // team deleted — separate drift class, ignore here
      if (t.data?.isActive === false) continue; // archived teams allowed to lag
      const coachIds: string[] = Array.isArray(t.data.coachIds) ? t.data.coachIds : [];
      const asstIds: string[] = Array.isArray(t.data.assistantCoachIds) ? t.data.assistantCoachIds : [];
      const mgrIds: string[] = Array.isArray(t.data.managerIds) ? t.data.managerIds : [];
      // team_managers legitimately sit in managerIds only, not coachIds
      const expectedArr = role === 'team_manager' ? mgrIds : coachIds;
      if (!expectedArr.includes(uid)) {
        // Allow asst-only drift to be a separate flag? For now bucket
        // asst-not-in-coachIds under unmirrored-coach since coachIds
        // is the security gate.
        if (role === 'coach' && (asstIds.includes(uid) || t.data.headCoachId === uid) && !coachIds.includes(uid)) {
          push({ kind: 'unmirrored-coach', team: tid, user: uid, detail: 'in asst/head but not coachIds' });
        } else if (!asstIds.includes(uid) && !mgrIds.includes(uid) && t.data.headCoachId !== uid) {
          push({ kind: 'unmirrored-coach', team: tid, user: uid, detail: `role=${role} but absent from every staff array` });
        }
      }
    }
  }

  // ── PLAYER CHECKS ───────────────────────────────────────────────
  for (const t of activeTeams) {
    const playerIds: string[] = Array.isArray(t.data.playerIds) ? t.data.playerIds : [];
    for (const pid of playerIds) {
      const p = players.get(pid);
      if (!p) {
        push({ kind: 'orphan-playerId', team: t.id, player: pid });
        continue;
      }
      const pTeamIds: string[] = Array.isArray(p.teamIds) ? p.teamIds : (p.teamId ? [p.teamId] : []);
      if (!pTeamIds.includes(t.id)) {
        push({ kind: 'stale-team-member', team: t.id, player: pid, detail: `player.teamIds=${JSON.stringify(pTeamIds)}` });
      }
    }
  }

  for (const [pid, p] of players) {
    if (p?.isActive === false) continue;
    const pTeamIds: string[] = Array.isArray(p.teamIds) ? p.teamIds : (p.teamId ? [p.teamId] : []);
    for (const tid of pTeamIds) {
      const t = teams.find(x => x.id === tid);
      if (!t || t.data?.isActive === false) continue;
      const teamPlayerIds: string[] = Array.isArray(t.data.playerIds) ? t.data.playerIds : [];
      if (!teamPlayerIds.includes(pid)) {
        push({ kind: 'unlinked-player', team: tid, player: pid });
      }
    }
  }

  // ── REPORT ──────────────────────────────────────────────────────
  const byKind = new Map<string, Finding[]>();
  for (const f of findings) {
    const arr = byKind.get(f.kind) || [];
    arr.push(f);
    byKind.set(f.kind, arr);
  }

  console.log('━'.repeat(72));
  console.log('DRIFT AUDIT');
  console.log('━'.repeat(72));
  console.log(`Total findings: ${findings.length}\n`);
  if (findings.length === 0) {
    console.log('  (clean)\n');
    process.exit(0);
  }

  const order = [
    'head-without-coach', 'unmirrored-coach', 'ghost-staff', 'missing-user-doc',
    'orphan-playerId', 'unlinked-player', 'stale-team-member',
  ];
  const teamName = new Map<string, string>(teams.map(t => [t.id, t.data?.name || '(no name)']));
  const userLabel = (uid: string) => {
    const u = users.get(uid);
    if (!u) return uid;
    return `${u.name || u.email || '?'} (${uid.slice(0, 8)})`;
  };
  const playerLabel = (pid: string) => {
    const p = players.get(pid);
    if (!p) return pid;
    return `${p.name || '?'} (${pid.slice(0, 8)})`;
  };

  for (const kind of order) {
    const arr = byKind.get(kind);
    if (!arr || arr.length === 0) continue;
    console.log(`▸ ${kind}  (${arr.length})`);
    const shown = arr.slice(0, SAMPLE);
    for (const f of shown) {
      const parts: string[] = [];
      if (f.team) parts.push(`team="${teamName.get(f.team) || '?'}" (${f.team.slice(0, 8)})`);
      if (f.user) parts.push(`user=${userLabel(f.user)}`);
      if (f.player) parts.push(`player=${playerLabel(f.player)}`);
      if (f.detail) parts.push(f.detail);
      console.log(`    ${parts.join('  ')}`);
    }
    if (arr.length > shown.length) {
      console.log(`    … and ${arr.length - shown.length} more (pass --verbose to see all)`);
    }
    console.log('');
  }

  console.log('━'.repeat(72));
  console.log(`Scan time: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  process.exit(0);
})();
