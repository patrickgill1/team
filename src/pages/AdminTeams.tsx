// @ts-nocheck
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../utils/firebase';
import { useAuth } from '../hooks/useAuth';
import { useClubId as useClubIdHook } from '../hooks/useClubId';
import { isClubAdmin as checkIsClubAdmin } from '../utils/helpers';
import TeamFunnelStepper from '../components/team/TeamFunnelStepper';
import type { Team, TeamFunnelStageKey } from '../types';

// Admin teams cockpit — lists every team in the club with its
// activation funnel state at a glance. The "Teams to activate" chip
// on the dashboard AdminCockpit links here. Patrick 2026-06-21:
// 'need to make sure teams have that same timeline as the player does
// (things like, tryouts -> team selected-> All players registered ->
// coaching licenses and certification criteria met -> Team Activated).'
//
// This page is the canonical place where admins drive teams through
// that workflow. Each row shows: team name + ageGroup + small inline
// funnel summary. Tap a row to expand the full TeamFunnelStepper for
// that team with the mark/undo affordances.
//
// Access is gated client-side to userData.isClubAdmin === true. The
// Firestore rules layer still enforces per-doc participation/coach
// gates on the underlying writes, so a non-admin who lands on this
// URL gets an empty list (their reads filter to nothing) AND can't
// successfully stamp anything they shouldn't.

const STAGE_ORDER: TeamFunnelStageKey[] = [
  'tryouts',
  'team_selected',
  'all_registered',
  'coaches_certified',
  'activated',
];

const AdminTeams: React.FC = () => {
  const { userData } = useAuth();
  const [teams, setTeams] = useState<Team[]>([]);
  // Archived teams live in their own list, surfaced in a collapsed
  // drawer at the bottom of this page. Club admins are the only
  // audience here; parents/players never reach this surface.
  const [archivedTeams, setArchivedTeams] = useState<Team[]>([]);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [showProgress, setShowProgress] = useState(false);
  const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);
  // Bump counter to trigger a re-fetch after TeamFunnelStepper marks
  // or undoes a stage. Keeps the activation chips in sync without a
  // full page refresh.
  const [reloadKey, setReloadKey] = useState(0);
  // Per-team action lock — disables Archive/Delete buttons while a
  // worker call is in flight so double-taps don't fire twice.
  const [busyTeamId, setBusyTeamId] = useState<string | null>(null);

  useEffect(() => {
    if (loaded) { setShowProgress(false); return; }
    const t = window.setTimeout(() => setShowProgress(true), 400);
    return () => window.clearTimeout(t);
  }, [loaded]);

  // Load every team the admin should see:
  //   (a) teams in any club they're a member of (availableClubIds)
  //   (b) teams they're directly on (userData.teamIds) — covers the
  //       case where a team was created without a clubId or belongs
  //       to a club not on the user doc yet.
  // Merged + deduped by id. Patrick 2026-10-22: /admin/teams was
  // only showing one team ("STG Liverpool Depends") because the
  // sibling team's clubId wasn't in availableClubIds. Direct-team
  // branch closes that gap without needing every team doc to carry
  // a perfect clubId backfill.
  const { availableClubIds } = useClubIdHook();
  const directTeamIds: string[] = Array.isArray((userData as any)?.teamIds)
    ? (userData as any).teamIds.filter(Boolean)
    : (userData as any)?.teamId ? [(userData as any).teamId] : [];

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Load ALL teams in the admin's scope regardless of isActive.
        // The archive filter happens in-component below so we can
        // render both active and archived lists from one load, and
        // archived restores show up immediately after a /teams/restore
        // without needing a second query that might miss by consistency
        // lag.
        const seen = new Map<string, Team>();

        // (a) By clubId. Chunked to Firestore's 30-id in-cap.
        if (availableClubIds.length > 0) {
          const chunks: string[][] = [];
          for (let i = 0; i < availableClubIds.length; i += 30) {
            chunks.push(availableClubIds.slice(i, i + 30));
          }
          const snaps = await Promise.all(chunks.map((chunk) => getDocs(query(
            collection(db, 'teams'),
            where('clubId', 'in', chunk),
          ))));
          snaps.forEach((snap) => snap.forEach((d) => {
            seen.set(d.id, { id: d.id, ...(d.data() as any) } as Team);
          }));
        }

        // (b) By direct teamIds — catches teams without a clubId or
        //     teams in a club the user doc hasn't yet denormalized.
        if (directTeamIds.length > 0) {
          const { documentId } = await import('firebase/firestore');
          const chunks: string[][] = [];
          for (let i = 0; i < directTeamIds.length; i += 30) {
            chunks.push(directTeamIds.slice(i, i + 30));
          }
          const snaps = await Promise.all(chunks.map((chunk) => getDocs(query(
            collection(db, 'teams'),
            where(documentId(), 'in', chunk),
          ))));
          snaps.forEach((snap) => snap.forEach((d) => {
            if (seen.has(d.id)) return;
            seen.set(d.id, { id: d.id, ...(d.data() as any) } as Team);
          }));
        }

        if (cancelled) return;
        const all: Team[] = Array.from(seen.values());
        const active = all.filter((t) => (t as any).isActive !== false);
        const archived = all.filter((t) => (t as any).isActive === false);
        // Active sort: un-activated first (most actionable), then by name.
        active.sort((a, b) => {
          const aDone = !!(a as any).funnelProgress?.activated?.completedAt;
          const bDone = !!(b as any).funnelProgress?.activated?.completedAt;
          if (aDone !== bDone) return aDone ? 1 : -1;
          return (a.name || '').localeCompare(b.name || '');
        });
        // Archived sort: most-recently archived first, then by name.
        archived.sort((a, b) => {
          const aT = (a as any).archivedAt?.toDate?.()?.getTime?.() || 0;
          const bT = (b as any).archivedAt?.toDate?.()?.getTime?.() || 0;
          if (aT !== bT) return bT - aT;
          return (a.name || '').localeCompare(b.name || '');
        });
        setTeams(active);
        setArchivedTeams(archived);
      } catch (err) {
        console.warn('[admin-teams] load failed', err);
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, [availableClubIds.join('|'), directTeamIds.join('|'), reloadKey]);

  const refreshList = () => setReloadKey((k) => k + 1);

  // Archive: soft-delete via worker /teams/archive. Hides the team
  // from parents, players, and the default club admin list — admins
  // can still restore it from the archived drawer. Confirms before
  // firing so a stray tap doesn't blow away a working team.
  const archiveTeam = async (team: Team) => {
    const msg = `Archive "${team.name}"?\n\nIt will be hidden from parents, players, coaches, and dashboards. Stats are preserved — you can still reach them from the archived drawer on this page, or restore the team later.`;
    if (!window.confirm(msg)) return;
    setBusyTeamId(team.id);
    try {
      const { workerFetch } = await import('../utils/workerFetch');
      const res = await workerFetch('/teams/archive', {
        method: 'POST',
        body: JSON.stringify({ teamId: team.id }),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `archive-${res.status}`);
      refreshList();
    } catch (err) {
      console.error('[admin-teams] archive failed', err);
      alert('Could not archive the team. Try again.');
    } finally {
      setBusyTeamId(null);
    }
  };

  // Restore: flip isActive back on so the team returns to every
  // active list. No confirm — restore is a safe, reversible operation.
  const restoreTeam = async (team: Team) => {
    setBusyTeamId(team.id);
    try {
      const { workerFetch } = await import('../utils/workerFetch');
      const res = await workerFetch('/teams/restore', {
        method: 'POST',
        body: JSON.stringify({ teamId: team.id }),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `restore-${res.status}`);
      refreshList();
    } catch (err) {
      console.error('[admin-teams] restore failed', err);
      alert('Could not restore the team. Try again.');
    } finally {
      setBusyTeamId(null);
    }
  };

  // Delete: HARD delete. The worker refuses when players, events, or
  // stats reference the team — in that case we steer the admin to
  // Archive instead. For the typo / unused-team case there's nothing
  // to lose, so we just confirm and fire.
  const deleteTeam = async (team: Team) => {
    setBusyTeamId(team.id);
    try {
      const { workerFetch } = await import('../utils/workerFetch');
      const res = await workerFetch('/teams/delete', {
        method: 'POST',
        body: JSON.stringify({ teamId: team.id }),
      });
      const data: any = await res.json().catch(() => ({}));
      if (res.status === 409 && data?.error === 'team_has_data') {
        const parts: string[] = [];
        if (data.hasPlayers) parts.push('players');
        if (data.hasEvents) parts.push('events');
        if (data.hasStats) parts.push('stats');
        alert(`"${team.name}" has attached ${parts.join(', ')}. You can't delete it without losing that data — archive it instead.`);
        return;
      }
      if (!res.ok || !data?.ok) throw new Error(data?.error || `delete-${res.status}`);
      refreshList();
    } catch (err) {
      console.error('[admin-teams] delete failed', err);
      alert('Could not delete the team. Try again.');
    } finally {
      setBusyTeamId(null);
    }
  };

  const confirmAndDelete = async (team: Team) => {
    const msg = `Delete "${team.name}" permanently?\n\nThis cannot be undone. If the team has any players, events, or stats you'll be offered Archive instead.`;
    if (!window.confirm(msg)) return;
    await deleteTeam(team);
  };

  // Use the helper (not the raw flag). See SeasonWizard for the full
  // reason — tl;dr: the flag is reserved for platform owners, so a
  // "Start a club, I'm not a coach" admin gets role:'club_admin' but
  // no raw flag and was bounced from their own cockpit CTA. Patrick
  // 2026-10-21 audit (B1).
  const isAdmin = checkIsClubAdmin(userData);

  if (!isAdmin) {
    return (
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-10 text-center">
        <p className="text-ink-primary/85 font-semibold mb-1">Admin only</p>
        <p className="text-ink-primary/55 text-sm mb-4">This page is for club admins.</p>
        <Link to="/dashboard" className="text-brand-primary-soft font-bold text-sm hover:text-brand-primary-soft">← Back to dashboard</Link>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8 relative">
      <div className="mb-5 sm:mb-7 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-extrabold tracking-widest uppercase text-brand-primary-soft">Club admin</p>
          <h1 className="font-display text-2xl sm:text-3xl font-black text-ink-primary mt-1">Teams</h1>
          <p className="text-sm text-ink-primary/65 mt-1.5">
            Every team in the club. Expand a row to drive its activation funnel, archive it, or delete it. Archived teams stay reachable from the drawer at the bottom for stats and restores.
          </p>
        </div>
        <Link
          to="/teams"
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary text-brand-primary-fg text-sm font-bold shadow-md"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          <span className="hidden sm:inline">New team</span>
        </Link>
      </div>

      {showProgress && !loaded && (
        <div className="h-0.5 bg-brand-primary/15 overflow-hidden rounded-full mb-3">
          <div className="h-full w-1/3 bg-brand-primary animate-progress-slide" />
        </div>
      )}

      <div className={`transition-opacity duration-300 ease-out ${loaded ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
        {teams.length === 0 && loaded ? (
          <div className="rounded-2xl bg-surface-elevated ring-1 ring-line-default/10 p-10 text-center">
            <p className="text-ink-primary/85 font-semibold mb-1">No active teams yet</p>
            <p className="text-ink-primary/50 text-sm mb-4">Create your first team to start driving it through the activation funnel.</p>
            <Link
              to="/teams"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary text-brand-primary-fg text-sm font-bold"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
              New team
            </Link>
          </div>
        ) : (
          <ul className="space-y-3 animate-fade-in">
            {teams.map((team) => {
              const progress: any = (team as any).funnelProgress || {};
              const doneCount = STAGE_ORDER.filter((k) => !!progress[k]?.completedAt).length;
              const isActivated = !!progress.activated?.completedAt;
              const isExpanded = expandedTeamId === team.id;
              return (
                <li key={team.id} className="rounded-2xl bg-surface-elevated ring-1 ring-line-default/10 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setExpandedTeamId(isExpanded ? null : team.id)}
                    className="w-full flex items-center gap-3 px-4 py-3.5 hover:bg-line-default/[0.03] transition-colors text-left"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-0.5">
                        <span className="text-[15px] font-black text-ink-primary truncate">{team.name}</span>
                        {isActivated ? (
                          <span className="text-[9px] font-extrabold tracking-widest uppercase px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30">Activated</span>
                        ) : (
                          <span className="text-[9px] font-extrabold tracking-widest uppercase px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 ring-1 ring-amber-400/30">Pending</span>
                        )}
                      </div>
                      <div className="text-[12px] text-ink-primary/55 truncate">
                        {team.ageGroup || '—'}{team.season ? ` · ${team.season}` : ''}{team.league ? ` · ${team.league}` : ''}
                      </div>
                    </div>
                    <div className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/55 tabular-nums shrink-0">
                      {doneCount} / {STAGE_ORDER.length}
                    </div>
                    <svg className={`w-4 h-4 text-ink-primary/40 shrink-0 transition-transform ${isExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </button>
                  {isExpanded && (
                    <div className="px-3 pb-4 pt-1 border-t border-line-default/5 animate-fade-in space-y-3">
                      {/* Share-the-sign-up-link affordance on the admin
                          surface too — Patrick 2026-10-22: "still not
                          seeing where to get the link to share with
                          parents to get them to join." Mirror of the
                          /teams team-card button so admins can grab the
                          link from wherever they're working. */}
                      <button
                        type="button"
                        onClick={async (e) => {
                          e.stopPropagation();
                          if (!(userData as any)?.uid) return;
                          try {
                            const isAdult = (team as any).audienceType === 'adult';
                            const { createTeamSelfServeAdultInvite, createTeamSelfServeYouthInvite } = await import('../utils/invites');
                            const { getShareOrigin } = await import('../utils/origin');
                            const inv = isAdult
                              ? await createTeamSelfServeAdultInvite({
                                  teamId: team.id,
                                  createdBy: (userData as any).uid,
                                  note: `Team join link for ${team.name}`,
                                })
                              : await createTeamSelfServeYouthInvite({
                                  teamId: team.id,
                                  createdBy: (userData as any).uid,
                                  note: `Team sign-up link for ${team.name}`,
                                });
                            const url = `${getShareOrigin()}/join/${inv.id}`;
                            try {
                              if ((navigator as any).share) {
                                await (navigator as any).share({
                                  title: isAdult ? `${team.name} — team join link` : `${team.name} — sign up`,
                                  text: isAdult
                                    ? `Join ${team.name} on GoalKickr:`
                                    : `Add your player to ${team.name} on GoalKickr:`,
                                  url,
                                });
                              } else {
                                await navigator.clipboard.writeText(url);
                                alert(`Copied — share this with ${isAdult ? 'anyone joining' : 'every parent joining'} ${team.name}:\n\n${url}`);
                              }
                            } catch {
                              await navigator.clipboard.writeText(url);
                              alert(`Copied:\n\n${url}`);
                            }
                          } catch (err) {
                            console.error('[admin-teams share-link] failed', err);
                            alert('Could not generate the link. Try again.');
                          }
                        }}
                        className="w-full inline-flex items-center justify-center gap-2 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/40 px-3 py-2 rounded-lg text-xs font-bold uppercase tracking-wider transition-colors"
                        title={(team as any).audienceType === 'adult'
                          ? 'Reusable link for anyone joining this adult team'
                          : 'Reusable link — parents sign in and add their kid to this team'}
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" /></svg>
                        {(team as any).audienceType === 'adult' ? 'Get team join link' : 'Get team sign-up link'}
                      </button>

                      <TeamFunnelStepper
                        onChange={() => setReloadKey((k) => k + 1)}
                        teamId={team.id}
                        progress={(team as any).funnelProgress}
                        canEdit
                        actorUid={(userData as any)?.uid}
                      />

                      {/* Archive / Delete row — Patrick 2026-12-02:
                          'i want an option to delete and an option to
                          archive.' Archive hides the team for everyone
                          but admins; Delete is for the typo / unused
                          case (worker refuses if there's data). */}
                      <div className="flex items-center gap-2 pt-2 border-t border-line-default/5">
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); archiveTeam(team); }}
                          disabled={busyTeamId === team.id}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/30 text-xs font-bold uppercase tracking-wider transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          title="Hide from parents, players, and dashboards. Stats are preserved."
                        >
                          Archive
                        </button>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); confirmAndDelete(team); }}
                          disabled={busyTeamId === team.id}
                          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 ring-1 ring-rose-400/30 text-xs font-bold uppercase tracking-wider transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                          title="Delete permanently. Only allowed when there is no roster, events, or stats attached."
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {/* Archived teams drawer — admin-only reach into retired teams
            for stats or restore. Collapsed by default so the active
            list stays clean. Patrick 2026-12-02: 'maybe a club admin
            should be able to go back into an archived team for data
            purposes.' */}
        {archivedTeams.length > 0 && (
          <div className="mt-8 rounded-2xl bg-surface-elevated/60 ring-1 ring-line-default/10 overflow-hidden">
            <button
              type="button"
              onClick={() => setArchivedExpanded((v) => !v)}
              className="w-full flex items-center justify-between gap-3 px-4 py-3 text-left hover:bg-line-default/[0.03] transition-colors"
            >
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/55">
                  {archivedTeams.length === 1 ? '1 archived team' : `${archivedTeams.length} archived teams`}
                </span>
                <span className="text-[11px] text-ink-primary/40">kept for stats and restores</span>
              </div>
              <svg className={`w-4 h-4 text-ink-primary/40 shrink-0 transition-transform ${archivedExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
            {archivedExpanded && (
              <ul className="divide-y divide-line-default/5">
                {archivedTeams.map((team) => {
                  const archivedAt = (team as any).archivedAt?.toDate?.();
                  const dateStr = archivedAt
                    ? archivedAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
                    : null;
                  return (
                    <li key={team.id} className="flex items-center gap-3 px-4 py-3">
                      <div className="flex-1 min-w-0">
                        <div className="text-[14px] font-bold text-ink-primary/85 truncate">{team.name}</div>
                        <div className="text-[11px] text-ink-primary/45 truncate">
                          {team.ageGroup || '—'}{team.season ? ` · ${team.season}` : ''}{dateStr ? ` · archived ${dateStr}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => restoreTeam(team)}
                        disabled={busyTeamId === team.id}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 ring-1 ring-emerald-400/30 text-[11px] font-bold uppercase tracking-wider transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        Restore
                      </button>
                      <button
                        type="button"
                        onClick={() => confirmAndDelete(team)}
                        disabled={busyTeamId === team.id}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-200 ring-1 ring-rose-400/30 text-[11px] font-bold uppercase tracking-wider transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        title="Delete permanently (refused if players, events, or stats still reference it)"
                      >
                        Delete
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default AdminTeams;
