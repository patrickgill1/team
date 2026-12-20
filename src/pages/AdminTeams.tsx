// @ts-nocheck
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, getDocs, query, where, doc, updateDoc, serverTimestamp, addDoc, orderBy, limit, Timestamp } from 'firebase/firestore';
import { db } from '../utils/firebase';
import { useAuth } from '../hooks/useAuth';
import { useClubId as useClubIdHook } from '../hooks/useClubId';
import { isClubAdmin as checkIsClubAdmin } from '../utils/helpers';
import TeamFunnelStepper from '../components/team/TeamFunnelStepper';
import AddPlayerModal from '../components/people/AddPlayerModal';
import Sheet from '../components/ui/Sheet';
import Button from '../components/ui/Button';
import type { Team, TeamFunnelStageKey } from '../types';

const FORMAT_OPTIONS = ['4v4', '7v7', '9v9', '11v11'] as const;
const EVENT_TYPES = ['practice', 'game', 'event'] as const;

function formatNextEvent(e: any): string {
  if (!e) return '';
  const d = e.date?.toDate?.() || (e.date ? new Date(e.date) : null);
  if (!d || isNaN(d.getTime())) return e.title || 'Upcoming event';
  const day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const time = e.time || d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const label = e.type ? e.type.charAt(0).toUpperCase() + e.type.slice(1) : 'Event';
  return `${day} · ${time} · ${label}${e.title ? ` — ${e.title}` : ''}`;
}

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

  // Inline team-detail editor state. Patrick 2026-12-19: 'if i go to
  // teams, there is nothing i can really do past the activation of a
  // team. I should be able to edit a team, modify, add players from
  // the teams menu.' Inline edits land name/ageGroup/format/season/
  // league directly on the team doc via the client SDK (same security
  // rules the coach-facing /teams page uses). Deeper edits (colors,
  // homeField, audience type) still live on /teams for now.
  const [editingDetailsId, setEditingDetailsId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{ name: string; ageGroup: string; format: string; season: string; league: string }>({ name: '', ageGroup: '', format: '7v7', season: '', league: '' });
  const [savingDetails, setSavingDetails] = useState(false);
  // AddPlayerModal mount guard — only mount when a team id is set so
  // the modal's internal state resets cleanly per-team.
  const [addPlayerTeamId, setAddPlayerTeamId] = useState<string | null>(null);
  // Per-team roster cache. Lazy-loaded when a team is expanded so we
  // don't pay to pull every club's roster on page mount. Patrick
  // 2026-12-19: 'It would be nice to look into teams and see the
  // players. I would be looking there for players if I saw a button
  // that said teams.'
  const [rosters, setRosters] = useState<Record<string, Array<{ id: string; name: string; jerseyNumber?: string; profilePhotoUrl?: string; parentIds?: string[]; isAdultPlayer?: boolean }>>>({});
  const [loadingRoster, setLoadingRoster] = useState<Record<string, boolean>>({});
  // Staff + next-event caches, same lazy-load-per-expand pattern as
  // the roster. Patrick 2026-12-20: 'go ahead and move forward with
  // those changes' (Phase B of the cockpit — show staff + next event
  // inline so the admin doesn't deep-link out just to see state).
  const [staffByTeam, setStaffByTeam] = useState<Record<string, Array<{ uid: string; name: string; role: 'head' | 'asst' | 'manager' }>>>({});
  const [loadingStaff, setLoadingStaff] = useState<Record<string, boolean>>({});
  const [nextEvents, setNextEvents] = useState<Record<string, any | null>>({});
  const [loadingNextEvent, setLoadingNextEvent] = useState<Record<string, boolean>>({});
  // Inline Quick-Schedule form state. Shown only when the admin clicks
  // + Quick schedule on a team's "Next event" row.
  const [quickScheduleTeamId, setQuickScheduleTeamId] = useState<string | null>(null);
  const [quickDraft, setQuickDraft] = useState<{ title: string; type: string; date: string; time: string }>({ title: '', type: 'practice', date: '', time: '' });
  const [savingQuickEvent, setSavingQuickEvent] = useState(false);
  // "New team" quick create. Patrick 2026-12-20: Full 5-step wizard
  // would be scaffolding on scaffolding — the cockpit itself prompts
  // the admin to fill in staff / roster / next event via its empty
  // sections. The Create modal just needs name + the core shape; on
  // success we auto-expand the new team's card so the admin sees the
  // cockpit ready to fill.
  const [showCreateTeam, setShowCreateTeam] = useState(false);
  const [createDraft, setCreateDraft] = useState<{ name: string; ageGroup: string; format: string; season: string; audienceType: 'youth' | 'adult' }>({ name: '', ageGroup: '', format: '7v7', season: '', audienceType: 'youth' });
  const [creatingTeam, setCreatingTeam] = useState(false);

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

  // Pull the roster for a single team. Separate from the team-list
  // fetch so a new player added via the cockpit modal refreshes just
  // that team's list without re-fetching every team doc.
  const loadRosterFor = async (teamId: string) => {
    setLoadingRoster((s) => ({ ...s, [teamId]: true }));
    try {
      const snap = await getDocs(query(
        collection(db, 'players'),
        where('teamIds', 'array-contains', teamId),
      ));
      const list = snap.docs
        .map((d) => ({ id: d.id, ...(d.data() as any) }))
        .filter((p: any) => p.isActive !== false)
        .map((p: any) => ({
          id: p.id,
          name: p.name || 'Unnamed player',
          jerseyNumber: p.jerseyNumber || undefined,
          profilePhotoUrl: p.profilePhotoUrl || undefined,
          parentIds: Array.isArray(p.parentIds) ? p.parentIds : [],
          isAdultPlayer: p.isAdultPlayer === true,
        }))
        .sort((a, b) => {
          const aJ = parseInt(a.jerseyNumber || '', 10);
          const bJ = parseInt(b.jerseyNumber || '', 10);
          const aHas = !isNaN(aJ);
          const bHas = !isNaN(bJ);
          if (aHas && bHas) return aJ - bJ;
          if (aHas) return -1;
          if (bHas) return 1;
          return (a.name || '').localeCompare(b.name || '');
        });
      setRosters((r) => ({ ...r, [teamId]: list }));
    } catch (err) {
      console.warn(`[admin-teams] roster load for ${teamId} failed`, err);
    } finally {
      setLoadingRoster((s) => ({ ...s, [teamId]: false }));
    }
  };

  // Resolve staff uids on a team into display names. Head coach from
  // the scalar headCoachId, assistants from assistantCoachIds,
  // managers from managerIds. Managers aren't on coachIds by design
  // (coach-id mirror memory). One users-in query per team (batched to
  // 30, Firestore cap) so a 50-coach club is still a single round-trip.
  const loadStaffFor = async (team: Team) => {
    setLoadingStaff((s) => ({ ...s, [team.id]: true }));
    try {
      const headUid = String((team as any).headCoachId || '');
      const asstUids: string[] = Array.isArray((team as any).assistantCoachIds) ? (team as any).assistantCoachIds.filter(Boolean) : [];
      const mgrUids: string[] = Array.isArray((team as any).managerIds) ? (team as any).managerIds.filter(Boolean) : [];
      const all = Array.from(new Set([headUid, ...asstUids, ...mgrUids].filter(Boolean)));
      if (all.length === 0) {
        setStaffByTeam((m) => ({ ...m, [team.id]: [] }));
        return;
      }
      const { documentId } = await import('firebase/firestore');
      const chunks: string[][] = [];
      for (let i = 0; i < all.length; i += 30) chunks.push(all.slice(i, i + 30));
      const snaps = await Promise.all(chunks.map((chunk) => getDocs(query(collection(db, 'users'), where(documentId(), 'in', chunk)))));
      const names: Record<string, string> = {};
      snaps.forEach((snap) => snap.forEach((d) => {
        const data: any = d.data();
        names[d.id] = data.name || data.displayName || data.email || 'Unknown';
      }));
      const rows: Array<{ uid: string; name: string; role: 'head' | 'asst' | 'manager' }> = [];
      if (headUid) rows.push({ uid: headUid, name: names[headUid] || 'Unknown', role: 'head' });
      asstUids.forEach((u) => { if (u !== headUid) rows.push({ uid: u, name: names[u] || 'Unknown', role: 'asst' }); });
      mgrUids.forEach((u) => { if (u !== headUid && !asstUids.includes(u)) rows.push({ uid: u, name: names[u] || 'Unknown', role: 'manager' }); });
      setStaffByTeam((m) => ({ ...m, [team.id]: rows }));
    } catch (err) {
      console.warn(`[admin-teams] staff load for ${team.id} failed`, err);
    } finally {
      setLoadingStaff((s) => ({ ...s, [team.id]: false }));
    }
  };

  // Next upcoming event for a team — single doc, cheap. Query: events
  // for this team with a date >= now, ordered ascending, limit 1.
  const loadNextEventFor = async (teamId: string) => {
    setLoadingNextEvent((s) => ({ ...s, [teamId]: true }));
    try {
      const now = Timestamp.now();
      const snap = await getDocs(query(
        collection(db, 'events'),
        where('teamId', '==', teamId),
        where('date', '>=', now),
        orderBy('date', 'asc'),
        limit(1),
      ));
      const e = snap.docs[0] ? { id: snap.docs[0].id, ...(snap.docs[0].data() as any) } : null;
      setNextEvents((m) => ({ ...m, [teamId]: e }));
    } catch (err) {
      // Likely a missing composite index on first use. Soft-fail — the
      // card just shows "No upcoming events" rather than crashing the
      // page. Admin can still click the Quick schedule button.
      console.warn(`[admin-teams] next event for ${teamId} failed (missing index?)`, err);
      setNextEvents((m) => ({ ...m, [teamId]: null }));
    } finally {
      setLoadingNextEvent((s) => ({ ...s, [teamId]: false }));
    }
  };

  // Lazy-fetch the roster + staff + next event the first time a team
  // is expanded. All three cached across expands so re-opening is
  // instant.
  useEffect(() => {
    if (!expandedTeamId) return;
    const team = teams.find((t) => t.id === expandedTeamId);
    if (!rosters[expandedTeamId] && !loadingRoster[expandedTeamId]) loadRosterFor(expandedTeamId);
    if (team && !staffByTeam[expandedTeamId] && !loadingStaff[expandedTeamId]) loadStaffFor(team);
    if (!nextEvents.hasOwnProperty(expandedTeamId) && !loadingNextEvent[expandedTeamId]) loadNextEventFor(expandedTeamId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandedTeamId]);

  // Open the Quick schedule form for a team. Defaults date to today
  // and time blank so the admin picks both explicitly.
  const openQuickSchedule = (teamId: string) => {
    const today = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const dateStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    setQuickDraft({ title: '', type: 'practice', date: dateStr, time: '' });
    setQuickScheduleTeamId(teamId);
  };

  const openCreateTeam = () => {
    setCreateDraft({ name: '', ageGroup: '', format: '7v7', season: '', audienceType: 'youth' });
    setShowCreateTeam(true);
  };
  const submitCreateTeam = async () => {
    const name = createDraft.name.trim();
    if (!name) { alert('Team name is required.'); return; }
    setCreatingTeam(true);
    try {
      const { workerFetch } = await import('../utils/workerFetch');
      const body: Record<string, any> = {
        name,
        ageGroup: createDraft.ageGroup.trim(),
        season: createDraft.season.trim(),
        format: createDraft.format,
      };
      if (createDraft.audienceType === 'adult') body.audienceType = 'adult';
      // Prefer the first available club so the new team joins the
      // admin's club immediately. If none (edge case), fall through to
      // the worker's clubless create — admin can still manage the team
      // and the healing passes pick up club assignment later.
      if (availableClubIds[0]) body.clubId = availableClubIds[0];
      const res = await workerFetch('/teams/create', { method: 'POST', body: JSON.stringify(body) });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `create-${res.status}`);
      const newTeamId = data.teamId;
      setShowCreateTeam(false);
      refreshList();
      // Auto-expand the new team's cockpit so the admin lands on the
      // very thing they just created with empty Staff / Roster / Next
      // event sections prompting the next step.
      if (newTeamId) setExpandedTeamId(newTeamId);
    } catch (err) {
      console.error('[admin-teams] create team failed', err);
      alert('Could not create the team. Try again.');
    } finally {
      setCreatingTeam(false);
    }
  };

  const saveQuickEvent = async (teamId: string) => {
    const title = quickDraft.title.trim();
    const date = quickDraft.date;
    const time = quickDraft.time;
    if (!title) { alert('Event title is required.'); return; }
    if (!date || !time) { alert('Date and time are required.'); return; }
    const dt = new Date(`${date}T${time}`);
    if (isNaN(dt.getTime())) { alert('Invalid date or time.'); return; }
    setSavingQuickEvent(true);
    try {
      const created = await addDoc(collection(db, 'events'), {
        teamId,
        title,
        type: quickDraft.type,
        date: Timestamp.fromDate(dt),
        time,
        createdAt: serverTimestamp(),
        createdBy: (userData as any)?.uid || null,
      });
      setQuickScheduleTeamId(null);
      // Refresh the next-event card so it immediately reflects what
      // the admin just scheduled.
      setNextEvents((m) => {
        const copy = { ...m };
        delete copy[teamId];
        return copy;
      });
      loadNextEventFor(teamId);
      void created;
    } catch (err) {
      console.error('[admin-teams] quick event create failed', err);
      alert('Could not save the event. Try again.');
    } finally {
      setSavingQuickEvent(false);
    }
  };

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

  const startEditDetails = (team: Team) => {
    setEditingDetailsId(team.id);
    setEditDraft({
      name: team.name || '',
      ageGroup: (team as any).ageGroup || '',
      format: FORMAT_OPTIONS.includes((team as any).format) ? (team as any).format : '7v7',
      season: (team as any).season || '',
      league: (team as any).league || '',
    });
  };
  const cancelEditDetails = () => { setEditingDetailsId(null); setSavingDetails(false); };
  const saveDetails = async (teamId: string) => {
    const name = editDraft.name.trim();
    if (!name) { alert('Team name is required.'); return; }
    setSavingDetails(true);
    try {
      await updateDoc(doc(db, 'teams', teamId), {
        name,
        ageGroup: editDraft.ageGroup.trim(),
        format: editDraft.format,
        season: editDraft.season.trim(),
        league: editDraft.league.trim(),
        updatedAt: serverTimestamp(),
      });
      setEditingDetailsId(null);
      refreshList();
    } catch (err) {
      console.error('[admin-teams] save details failed', err);
      alert('Could not save the changes. Try again.');
    } finally {
      setSavingDetails(false);
    }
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
        <button
          type="button"
          onClick={openCreateTeam}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary text-brand-primary-fg text-sm font-bold shadow-md"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
          <span className="hidden sm:inline">New team</span>
        </button>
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
            <button
              type="button"
              onClick={openCreateTeam}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary text-brand-primary-fg text-sm font-bold"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
              New team
            </button>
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
                      {/* Team details: display + inline edit. Patrick
                          2026-12-19: this surface used to dead-end at
                          activation / archive. Inline editor covers the
                          80% case (name, age, format, season, league).
                          Kit colors, home field, audience type still
                          live on /teams for now. */}
                      {editingDetailsId === team.id ? (
                        <div className="rounded-xl bg-surface-base/60 ring-1 ring-line-default/10 p-3 space-y-2">
                          <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50 mb-1">Edit team</div>
                          <label className="block">
                            <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Name</span>
                            <input
                              type="text"
                              value={editDraft.name}
                              onChange={(e) => setEditDraft((d) => ({ ...d, name: e.target.value }))}
                              className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                              placeholder="Team name"
                            />
                          </label>
                          <div className="grid grid-cols-2 gap-2">
                            <label className="block">
                              <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Age group</span>
                              <input
                                type="text"
                                value={editDraft.ageGroup}
                                onChange={(e) => setEditDraft((d) => ({ ...d, ageGroup: e.target.value }))}
                                className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                                placeholder="U13"
                              />
                            </label>
                            <label className="block">
                              <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Format</span>
                              <select
                                value={editDraft.format}
                                onChange={(e) => setEditDraft((d) => ({ ...d, format: e.target.value }))}
                                className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                              >
                                {FORMAT_OPTIONS.map((f) => <option key={f} value={f}>{f}</option>)}
                              </select>
                            </label>
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <label className="block">
                              <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Season</span>
                              <input
                                type="text"
                                value={editDraft.season}
                                onChange={(e) => setEditDraft((d) => ({ ...d, season: e.target.value }))}
                                className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                                placeholder="Fall 2026"
                              />
                            </label>
                            <label className="block">
                              <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">League</span>
                              <input
                                type="text"
                                value={editDraft.league}
                                onChange={(e) => setEditDraft((d) => ({ ...d, league: e.target.value }))}
                                className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                                placeholder="UYSA"
                              />
                            </label>
                          </div>
                          <div className="flex items-center gap-2 pt-1">
                            <button
                              type="button"
                              onClick={() => saveDetails(team.id)}
                              disabled={savingDetails}
                              className="flex-1 inline-flex items-center justify-center px-3 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary text-brand-primary-fg text-xs font-bold uppercase tracking-wider transition-colors disabled:opacity-50"
                            >
                              {savingDetails ? 'Saving…' : 'Save'}
                            </button>
                            <button
                              type="button"
                              onClick={cancelEditDetails}
                              disabled={savingDetails}
                              className="px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-ink-primary/80 text-xs font-bold uppercase tracking-wider hover:bg-line-default/5 transition-colors disabled:opacity-50"
                            >
                              Cancel
                            </button>
                          </div>
                          <p className="text-[10px] text-ink-primary/40 pt-1">For kit colors, home field, or audience type, open the full team page.</p>
                        </div>
                      ) : (
                        <div className="rounded-xl bg-surface-base/60 ring-1 ring-line-default/10 p-3">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50">Team</div>
                              <div className="text-[13px] font-bold text-ink-primary mt-0.5 truncate">{team.name}</div>
                              <div className="text-[11px] text-ink-primary/55 mt-0.5">
                                {(team as any).ageGroup || 'No age set'} · {(team as any).format || '—'} · {(team as any).season || 'No season'}
                                {(team as any).league ? ` · ${(team as any).league}` : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={(e) => { e.stopPropagation(); startEditDetails(team); }}
                              className="shrink-0 px-2.5 py-1.5 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-ink-primary/80 text-[11px] font-bold uppercase tracking-wider hover:bg-line-default/5 transition-colors"
                            >
                              Edit
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Staff. Shows head coach, assistants, and
                          managers inline so an admin doesn't have to
                          deep-link just to see WHO runs the team.
                          Full staff edits (invite coach, transfer
                          head, remove) stay on /team/staff — bringing
                          that picker inline would bloat the card. */}
                      {(() => {
                        const staff = staffByTeam[team.id];
                        const loading = loadingStaff[team.id];
                        return (
                          <div className="rounded-xl bg-surface-base/60 ring-1 ring-line-default/10 p-3">
                            <div className="flex items-center justify-between mb-2">
                              <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50">
                                Staff{staff ? ` · ${staff.length}` : ''}
                              </div>
                              <Link
                                to="/team/staff"
                                onClick={(e) => { e.stopPropagation(); try { localStorage.setItem('selectedTeamId', team.id); } catch {} }}
                                className="text-[10px] font-extrabold tracking-widest uppercase text-brand-primary-soft hover:text-brand-primary transition-colors"
                              >
                                Manage
                              </Link>
                            </div>
                            {loading && !staff ? (
                              <div className="text-xs text-ink-primary/40">Loading…</div>
                            ) : !staff ? null : staff.length === 0 ? (
                              <div className="text-xs text-ink-primary/55">No staff yet. Use Manage to invite a head coach.</div>
                            ) : (
                              <ul className="space-y-1">
                                {staff.map((s) => (
                                  <li key={`${s.uid}-${s.role}`} className="flex items-center gap-2">
                                    <span className={`shrink-0 text-[9px] font-extrabold tracking-widest uppercase px-1.5 py-0.5 rounded ring-1 ${
                                      s.role === 'head' ? 'bg-brand-primary/15 text-brand-primary-soft ring-brand-primary/30' :
                                      s.role === 'asst' ? 'bg-surface-elevated text-ink-primary/70 ring-line-default/15' :
                                      'bg-amber-500/10 text-amber-300/85 ring-amber-400/20'
                                    }`}>
                                      {s.role === 'head' ? 'Head' : s.role === 'asst' ? 'Asst' : 'Mgr'}
                                    </span>
                                    <span className="text-[13px] font-semibold text-ink-primary/90 truncate">{s.name}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        );
                      })()}

                      {/* Roster. Patrick 2026-12-19: 'It would be
                          nice to look into teams and see the players.
                          I would be looking there for players if I saw
                          a button that said teams.' Compact list, each
                          row taps to the player profile. "No parent"
                          hint when a youth player has an empty
                          parentIds (invite not claimed yet). */}
                      {(() => {
                        const roster = rosters[team.id];
                        const loading = loadingRoster[team.id];
                        return (
                          <div className="rounded-xl bg-surface-base/60 ring-1 ring-line-default/10 p-3">
                            <div className="flex items-center justify-between mb-2">
                              <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50">
                                Roster{roster ? ` · ${roster.length}` : ''}
                              </div>
                            </div>
                            {loading && !roster ? (
                              <div className="text-xs text-ink-primary/40">Loading players…</div>
                            ) : !roster ? null : roster.length === 0 ? (
                              <div className="text-xs text-ink-primary/55">No players yet. Use Add player below.</div>
                            ) : (
                              <ul className="divide-y divide-line-default/5 -mx-1">
                                {roster.map((p) => {
                                  const needsParent = !p.isAdultPlayer && (!p.parentIds || p.parentIds.length === 0);
                                  return (
                                    <li key={p.id}>
                                      <Link
                                        to={`/player/${p.id}`}
                                        onClick={(e) => e.stopPropagation()}
                                        className="flex items-center gap-2.5 py-1.5 px-1 rounded hover:bg-line-default/[0.04] transition-colors"
                                      >
                                        {p.jerseyNumber ? (
                                          <span className="shrink-0 w-7 h-7 rounded-full bg-brand-primary/15 text-brand-primary-soft text-[11px] font-black inline-flex items-center justify-center tabular-nums ring-1 ring-brand-primary/30">{p.jerseyNumber}</span>
                                        ) : p.profilePhotoUrl ? (
                                          <img src={p.profilePhotoUrl} alt="" className="shrink-0 w-7 h-7 rounded-full object-cover ring-1 ring-line-default/15" />
                                        ) : (
                                          <span className="shrink-0 w-7 h-7 rounded-full bg-surface-elevated ring-1 ring-line-default/15 inline-flex items-center justify-center text-[10px] font-bold text-ink-primary/40">{(p.name || '?').slice(0, 1).toUpperCase()}</span>
                                        )}
                                        <span className="text-[13px] font-semibold text-ink-primary/90 truncate flex-1">{p.name}</span>
                                        {needsParent && (
                                          <span className="shrink-0 text-[9px] font-extrabold tracking-widest uppercase px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-300/85 ring-1 ring-amber-400/20">No parent</span>
                                        )}
                                      </Link>
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </div>
                        );
                      })()}

                      {/* Next event + inline Quick Schedule. Quick
                          Schedule covers the 80% case (title + type +
                          date + time); for recurring events, location,
                          RSVP cap, fees, carpool etc. the admin opens
                          the full calendar via "Open calendar". */}
                      {(() => {
                        const next = nextEvents[team.id];
                        const loading = loadingNextEvent[team.id];
                        const showingForm = quickScheduleTeamId === team.id;
                        return (
                          <div className="rounded-xl bg-surface-base/60 ring-1 ring-line-default/10 p-3">
                            <div className="flex items-center justify-between mb-2">
                              <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50">Next event</div>
                              {!showingForm && (
                                <button
                                  type="button"
                                  onClick={(e) => { e.stopPropagation(); openQuickSchedule(team.id); }}
                                  className="text-[10px] font-extrabold tracking-widest uppercase text-brand-primary-soft hover:text-brand-primary transition-colors"
                                >
                                  + Quick schedule
                                </button>
                              )}
                            </div>
                            {!showingForm && (
                              loading && next === undefined ? (
                                <div className="text-xs text-ink-primary/40">Loading…</div>
                              ) : !next ? (
                                <div className="text-xs text-ink-primary/55">No upcoming events for this team.</div>
                              ) : (
                                <Link
                                  to={`/events/${next.id}`}
                                  onClick={(e) => e.stopPropagation()}
                                  className="block text-[13px] font-semibold text-ink-primary/90 hover:text-ink-primary transition-colors"
                                >
                                  {formatNextEvent(next)}
                                </Link>
                              )
                            )}
                            {showingForm && (
                              <div className="space-y-2">
                                <label className="block">
                                  <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Title</span>
                                  <input
                                    type="text"
                                    value={quickDraft.title}
                                    onChange={(e) => setQuickDraft((d) => ({ ...d, title: e.target.value }))}
                                    className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                                    placeholder="Thursday practice"
                                  />
                                </label>
                                <div className="grid grid-cols-3 gap-2">
                                  <label className="block">
                                    <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Type</span>
                                    <select
                                      value={quickDraft.type}
                                      onChange={(e) => setQuickDraft((d) => ({ ...d, type: e.target.value }))}
                                      className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                                    >
                                      {EVENT_TYPES.map((t) => <option key={t} value={t}>{t.charAt(0).toUpperCase() + t.slice(1)}</option>)}
                                    </select>
                                  </label>
                                  <label className="block">
                                    <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Date</span>
                                    <input
                                      type="date"
                                      value={quickDraft.date}
                                      onChange={(e) => setQuickDraft((d) => ({ ...d, date: e.target.value }))}
                                      className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                                    />
                                  </label>
                                  <label className="block">
                                    <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Time</span>
                                    <input
                                      type="time"
                                      value={quickDraft.time}
                                      onChange={(e) => setQuickDraft((d) => ({ ...d, time: e.target.value }))}
                                      className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                                    />
                                  </label>
                                </div>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => saveQuickEvent(team.id)}
                                    disabled={savingQuickEvent}
                                    className="flex-1 inline-flex items-center justify-center px-3 py-2 rounded-lg bg-brand-primary hover:bg-brand-primary text-brand-primary-fg text-xs font-bold uppercase tracking-wider transition-colors disabled:opacity-50"
                                  >
                                    {savingQuickEvent ? 'Saving…' : 'Save event'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => { setQuickScheduleTeamId(null); }}
                                    disabled={savingQuickEvent}
                                    className="px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-ink-primary/80 text-xs font-bold uppercase tracking-wider hover:bg-line-default/5 transition-colors disabled:opacity-50"
                                  >
                                    Cancel
                                  </button>
                                </div>
                                <Link
                                  to="/calendar"
                                  onClick={(e) => { e.stopPropagation(); try { localStorage.setItem('selectedTeamId', team.id); } catch {} }}
                                  className="block text-[10px] text-ink-primary/40 hover:text-ink-primary/60 text-center"
                                >
                                  Need recurrence, location, or RSVPs? Open the full calendar.
                                </Link>
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {/* Add player tile — the only remaining quick
                          action in its own row now that Staff and
                          Schedule have inline sections with their own
                          action affordances. */}
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); setAddPlayerTeamId(team.id); }}
                        className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-surface-base/60 ring-1 ring-line-default/15 hover:bg-line-default/5 transition-colors"
                        title="Add a player to this team"
                      >
                        <svg className="w-4 h-4 text-brand-primary-soft" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" /></svg>
                        <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/80">Add player</span>
                      </button>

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

        {/* Create team modal — opens from "New team" in the header.
            On success, auto-expands the newly-created team's card so
            the admin sees the cockpit with empty Staff / Roster /
            Next event sections prompting next steps. */}
        <Sheet
          open={showCreateTeam}
          onClose={() => { if (!creatingTeam) setShowCreateTeam(false); }}
          kicker="Club admin"
          title="New team"
          subtitle="Name your team and get going. You can edit everything after."
          size="md"
          footer={
            <>
              <Button variant="ghost" onClick={() => setShowCreateTeam(false)} disabled={creatingTeam}>Cancel</Button>
              <Button variant="primary" onClick={submitCreateTeam} disabled={creatingTeam}>{creatingTeam ? 'Creating…' : 'Create team'}</Button>
            </>
          }
        >
          <div className="space-y-3">
            <label className="block">
              <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Name</span>
              <input
                type="text"
                value={createDraft.name}
                onChange={(e) => setCreateDraft((d) => ({ ...d, name: e.target.value }))}
                className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                placeholder="Pride U13"
                autoFocus
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Age group</span>
                <input
                  type="text"
                  value={createDraft.ageGroup}
                  onChange={(e) => setCreateDraft((d) => ({ ...d, ageGroup: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                  placeholder="U13"
                />
              </label>
              <label className="block">
                <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Format</span>
                <select
                  value={createDraft.format}
                  onChange={(e) => setCreateDraft((d) => ({ ...d, format: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                >
                  {FORMAT_OPTIONS.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Season</span>
                <input
                  type="text"
                  value={createDraft.season}
                  onChange={(e) => setCreateDraft((d) => ({ ...d, season: e.target.value }))}
                  className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                  placeholder="Fall 2026"
                />
              </label>
              <label className="block">
                <span className="text-[11px] font-bold uppercase tracking-wider text-ink-primary/60">Audience</span>
                <select
                  value={createDraft.audienceType}
                  onChange={(e) => setCreateDraft((d) => ({ ...d, audienceType: e.target.value as 'youth' | 'adult' }))}
                  className="mt-1 w-full px-3 py-2 rounded-lg bg-surface-elevated ring-1 ring-line-default/15 text-sm text-ink-primary focus:outline-none focus:ring-2 focus:ring-brand-primary"
                >
                  <option value="youth">Youth</option>
                  <option value="adult">Adult</option>
                </select>
              </label>
            </div>
            <p className="text-[11px] text-ink-primary/50">After you create, the team opens with empty Staff, Roster, and Next event sections so you can fill them in from one place.</p>
          </div>
        </Sheet>

        {/* Add player modal — mounts only when a team is targeted.
            Patrick 2026-12-19: 'I should be able to add players from
            the teams menu.' Uses the shared AddPlayerModal so the
            flow matches /people exactly (parent invite, guest window,
            adult-team self-signup toggle). Refreshes the team list on
            close to pick up roster-affected funnel stages. */}
        {addPlayerTeamId && (
          <AddPlayerModal
            clubTeams={teams.map((t) => ({ id: t.id, name: t.name, clubId: (t as any).clubId, audienceType: (t as any).audienceType }))}
            defaultTeamId={addPlayerTeamId}
            currentUid={(userData as any)?.uid || ''}
            onClose={() => setAddPlayerTeamId(null)}
            onCreated={() => {
              // Invalidate THIS team's roster cache so the new player
              // shows up on the card without a full page reload.
              // refreshList() also bumps the funnel stepper counts.
              const tid = addPlayerTeamId;
              if (tid) loadRosterFor(tid);
              refreshList();
            }}
          />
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
