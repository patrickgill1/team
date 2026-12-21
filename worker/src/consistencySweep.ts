/**
 * Nightly consistency sweep — defense-in-depth for the staff-drift
 * bug class. Mirrors the healing the sign-in /users/heal-team-membership
 * endpoint does, but runs against every team on a schedule instead of
 * waiting for the user to sign in.
 *
 * Phase 1 scope: STAFF drift only.
 *   - Every uid on team.coachIds / assistantCoachIds / managerIds /
 *     headCoachId gets team.id on user.teamIds via arrayUnion.
 *   - Every uid on team.assistantCoachIds + team.headCoachId gets
 *     mirrored into team.coachIds (the security field). Managers stay
 *     off coachIds — they are not coaches for firestore.rules purposes.
 *
 * Phase 2 scope (2026-12-21): PLAYER drift reconcile.
 *   - For each active team, query players where teamIds array-contains
 *     the team id; arrayUnion any missing ids into team.playerIds.
 *     Keeps the (otherwise stale) team.playerIds field honest for the
 *     adult-player role gate (helpers.ts) and the "Roster locked"
 *     onboarding step (TeamFunnelStepper).
 *
 * NOT in scope yet:
 *   - soft-deleted player prune from team.playerIds
 *   - parentIds ↔ user.children reconcile
 *
 * Writes one summary doc per run to consistency_sweeps/{YYYY-MM-DD}.
 * Phantom-user safe: skips any uid whose users/{uid} doc is missing
 * so we never create a fields-partial user via commit transforms.
 *
 * Runs on the existing daily 10am MDT cron ("0 16 * * *") — no new
 * Cron Triggers slot consumed.
 */

import { ServiceAccount } from './fcm';
import { commitDocumentTransforms, getDocument, listDocuments, patchDocument, runQuery } from './firestore';

interface SweepEnv {
  FCM_SERVICE_ACCOUNT?: string;
  FIREBASE_PROJECT_ID?: string;
}

export interface SweepResult {
  ok: boolean;
  teamsScanned: number;
  teamsSkipped: number;
  staffSeen: number;
  userTeamIdsPatched: number;
  coachIdsMirrored: number;
  teamPlayerIdsMirrored: number;
  phantomUsersSkipped: number;
  errorCount: number;
  errors: string[];
}

export async function runConsistencySweep(env: SweepEnv): Promise<SweepResult> {
  const stats: SweepResult = {
    ok: true,
    teamsScanned: 0,
    teamsSkipped: 0,
    staffSeen: 0,
    userTeamIdsPatched: 0,
    coachIdsMirrored: 0,
    teamPlayerIdsMirrored: 0,
    phantomUsersSkipped: 0,
    errorCount: 0,
    errors: [],
  };

  if (!env.FCM_SERVICE_ACCOUNT) {
    stats.ok = false;
    stats.errors.push('no-service-account');
    stats.errorCount = 1;
    return stats;
  }

  const { parseServiceAccount } = await import('./fcm');
  let sa: ServiceAccount;
  try {
    sa = parseServiceAccount(env.FCM_SERVICE_ACCOUNT);
  } catch {
    stats.ok = false;
    stats.errors.push('invalid-service-account');
    stats.errorCount = 1;
    return stats;
  }
  const projectId = env.FIREBASE_PROJECT_ID || sa.project_id;
  if (!projectId) {
    stats.ok = false;
    stats.errors.push('no-project-id');
    stats.errorCount = 1;
    return stats;
  }

  // Walk every team. 500-cap lines up with the trial-expiry sweep;
  // well above realistic team counts for a solo club, and if we ever
  // cross it the next tick picks up the rest.
  const teams = await listDocuments(projectId, 'teams', sa, 500).catch((err: any) => {
    stats.errors.push(`list-teams: ${String(err?.message || err).slice(0, 200)}`);
    return [];
  });

  // Per-sweep caches so each user doc is read at most once and each
  // existing teamIds set is tracked as we patch.
  const userExistsCache = new Map<string, boolean>();
  const userTeamIdsCache = new Map<string, Set<string>>();

  const ensureUserLoaded = async (uid: string): Promise<boolean> => {
    if (userExistsCache.has(uid)) return userExistsCache.get(uid)!;
    const u = await getDocument(projectId, `users/${uid}`, sa).catch(() => null);
    const exists = !!u?.data;
    userExistsCache.set(uid, exists);
    if (exists) {
      const current = Array.isArray(u!.data!.teamIds) ? (u!.data!.teamIds as string[]) : [];
      userTeamIdsCache.set(uid, new Set(current));
    }
    return exists;
  };

  for (const team of teams) {
    // Skip archived / soft-deleted teams — their staff memberships are
    // already out of scope for live app surfaces.
    if (team.data?.isActive === false) {
      stats.teamsSkipped++;
      continue;
    }
    stats.teamsScanned++;

    const teamId = team.id;
    const coachIds: string[] = Array.isArray(team.data?.coachIds) ? team.data.coachIds : [];
    const asstCoachIds: string[] = Array.isArray(team.data?.assistantCoachIds) ? team.data.assistantCoachIds : [];
    const managerIds: string[] = Array.isArray(team.data?.managerIds) ? team.data.managerIds : [];
    const headCoachId: string | null = typeof team.data?.headCoachId === 'string' && team.data.headCoachId
      ? team.data.headCoachId
      : null;

    // Pass 1: every staff uid gets team.id on their user.teamIds.
    // dedupe across the four fields before touching user docs.
    const staffUids = new Set<string>();
    for (const uid of coachIds) if (uid) staffUids.add(uid);
    for (const uid of asstCoachIds) if (uid) staffUids.add(uid);
    for (const uid of managerIds) if (uid) staffUids.add(uid);
    if (headCoachId) staffUids.add(headCoachId);
    stats.staffSeen += staffUids.size;

    for (const uid of staffUids) {
      const exists = await ensureUserLoaded(uid);
      if (!exists) {
        stats.phantomUsersSkipped++;
        continue;
      }
      const existing = userTeamIdsCache.get(uid)!;
      if (existing.has(teamId)) continue;
      try {
        await commitDocumentTransforms(
          projectId,
          `users/${uid}`,
          [{ fieldPath: 'teamIds', kind: 'arrayUnion', value: [teamId] }],
          null,
          sa,
        );
        existing.add(teamId);
        stats.userTeamIdsPatched++;
      } catch (err: any) {
        stats.errors.push(`user.teamIds ${uid}@${teamId}: ${String(err?.message || err).slice(0, 150)}`);
      }
    }

    // Pass 2: asst/head uids missing from coachIds get mirrored in.
    // coachIds is the security field — requireCoachOfTeam honors only
    // this list, so a head coach that's absent from it silently loses
    // write power across the app (the U13 Indoor pattern that broke
    // for Patrick). Managers stay off intentionally.
    const coachIdsSet = new Set<string>(coachIds);
    const toMirror = new Set<string>();
    for (const uid of asstCoachIds) {
      if (uid && !coachIdsSet.has(uid)) toMirror.add(uid);
    }
    if (headCoachId && !coachIdsSet.has(headCoachId)) toMirror.add(headCoachId);

    if (toMirror.size > 0) {
      try {
        await commitDocumentTransforms(
          projectId,
          `teams/${teamId}`,
          [{ fieldPath: 'coachIds', kind: 'arrayUnion', value: Array.from(toMirror) }],
          null,
          sa,
        );
        stats.coachIdsMirrored += toMirror.size;
      } catch (err: any) {
        stats.errors.push(`team.coachIds mirror ${teamId}: ${String(err?.message || err).slice(0, 150)}`);
      }
    }

    // Pass 3: team.playerIds backfill. Ask Firestore directly for every
    // player whose teamIds includes this team, then arrayUnion any that
    // the team doc is missing. Idempotent; never removes — only unions.
    try {
      const rostered = await runQuery(
        projectId,
        'players',
        [{ field: 'teamIds', op: 'ARRAY_CONTAINS', value: teamId }],
        sa,
        500,
      );
      const teamPlayerIds: string[] = Array.isArray(team.data?.playerIds) ? team.data.playerIds : [];
      const haveSet = new Set<string>(teamPlayerIds);
      const missing: string[] = [];
      for (const p of rostered) {
        if (!p.id) continue;
        if (p.data?.isActive === false) continue;
        if (!haveSet.has(p.id)) missing.push(p.id);
      }
      if (missing.length > 0) {
        await commitDocumentTransforms(
          projectId,
          `teams/${teamId}`,
          [{ fieldPath: 'playerIds', kind: 'arrayUnion', value: missing }],
          null,
          sa,
        );
        stats.teamPlayerIdsMirrored += missing.length;
      }
    } catch (err: any) {
      stats.errors.push(`team.playerIds mirror ${teamId}: ${String(err?.message || err).slice(0, 150)}`);
    }
  }

  stats.errorCount = stats.errors.length;
  stats.ok = stats.errors.length === 0;

  // Write the audit doc. ISO date key makes the collection self-sort
  // chronologically and gives idempotency for a same-day re-run (the
  // admin can see "yesterday's sweep patched 3, today's patched 0" at
  // a glance). Cap errors so a pathological run doesn't blow the doc.
  const todayISO = new Date().toISOString().slice(0, 10);
  try {
    await patchDocument(projectId, `consistency_sweeps/${todayISO}`, {
      runAt: new Date(),
      kind: 'staff-drift-phase2',
      teamsScanned: stats.teamsScanned,
      teamsSkipped: stats.teamsSkipped,
      staffSeen: stats.staffSeen,
      userTeamIdsPatched: stats.userTeamIdsPatched,
      coachIdsMirrored: stats.coachIdsMirrored,
      teamPlayerIdsMirrored: stats.teamPlayerIdsMirrored,
      phantomUsersSkipped: stats.phantomUsersSkipped,
      errorCount: stats.errorCount,
      errors: stats.errors.slice(0, 20),
    }, sa);
  } catch (err: any) {
    stats.errors.push(`audit-write: ${String(err?.message || err).slice(0, 150)}`);
    stats.errorCount = stats.errors.length;
    stats.ok = false;
  }

  return stats;
}
