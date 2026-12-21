// @ts-nocheck
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { collection, doc, getDoc, getDocs, query, where } from 'firebase/firestore';
import { db } from '../utils/firebase';
import { useAuth } from '../hooks/useAuth';
import { useTeam } from '../contexts/TeamContext';
import { useFirestore } from '../hooks/useFirestore';
import { useClubId } from '../hooks/useClubId';
import ClubCommandFeed from '../components/club/ClubCommandFeed';
import NeedsAttentionFeed from '../components/club/NeedsAttentionFeed';
import { useClubScopes } from '../hooks/useClubScopes';
import { isClubAdmin, getPlayerPositionsLabel, formatDateTime } from '../utils/helpers';
import Header from '../components/common/Header';
import DataGate from '../components/common/DataGate';
import TransferPlayerModal from '../components/club/TransferPlayerModal';
import BroadcastModal from '../components/club/BroadcastModal';
import AdminCockpit from '../components/admin/AdminCockpit';

/**
 * Club-wide admin area. Gated by user.isClubAdmin. Day-to-day, the
 * admin still acts like a regular coach on their own teams — this page
 * is the separate "admin mode" that spans every team in the database.
 *
 * Tabs (top-level state, not URL-routed for simplicity):
 *   • Overview  — teams summary
 *   • Players   — roster pool, transfer/share player across teams
 *   • Coaches   — every coach + which teams they're on
 *   • Calendar  — chronological event feed across the club
 *   • Stats     — aggregate + leaderboards
 *
 * Header has a "Broadcast" button that opens a modal to send a
 * cross-team announcement (email + optional push).
 */
// Club record-type nav (Dec 2026 restructure per /club two-tab +
// record-type CRM shape). Six top-level destinations, each a CRM
// record type or workflow bucket:
//   - today         what needs attention + quick actions
//   - people        wraps /people directory
//   - teams         wraps /admin/teams funnel
//   - registrations wraps /club/registrations funnel
//   - payments      inline PaymentsTab (owner/financials scope only)
//   - config        catalog index: branding, forms, products, seasons, etc.
// Legacy keys ('overview' / 'calendar' / 'stats') are still accepted
// via ?tab= for a few releases to keep in-flight deep links working;
// they coerce to 'today' on next render so the state stays clean.
type TabKey = 'today' | 'people' | 'teams' | 'registrations' | 'payments' | 'config';
const LEGACY_TAB_KEYS: Record<string, TabKey> = {
  overview: 'today',
  calendar: 'today',
  stats: 'today',
};

const ClubOverview: React.FC = () => {
  const navigate = useNavigate();
  const { userData, currentUser } = useAuth();
  const { setSelectedTeamId } = useTeam();
  const { getDocuments, getPlayersByTeam, getUsersByTeam, getEventsByTeam } = useFirestore();
  const { clubId: scopedClubId } = useClubId();
  const { has: hasClubScope } = useClubScopes(scopedClubId);

  const allowed = isClubAdmin(userData);
  // Financials tab hides for any admin without the 'financials'
  // scope. Owners always have it (implicit), legacy isClubAdmin
  // users without explicit scopes still see it (back-compat).
  const canSeeFinancials = hasClubScope('financials');

  const [teams, setTeams] = useState<any[]>([]);
  const [players, setPlayers] = useState<any[]>([]);
  const [events, setEvents] = useState<any[]>([]);
  const [users, setUsers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  // Club doc for the setup checklist — branding, stripe, and admin
  // counts all live here. Loaded once at the top so the checklist
  // can compute progress without each item querying separately.
  const [clubDoc, setClubDoc] = useState<any | null>(null);

  const [search, setSearch] = useState('');
  const [transferPlayer, setTransferPlayer] = useState<any | null>(null);
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  // Auto-open the BroadcastModal when arriving via ?broadcast=open
  // (deep-link from the AdminCockpit's Broadcast quick-action tile
  // on the dashboard). Consumes the param so a refresh doesn't
  // re-open the modal.
  const [searchParams, setSearchParams] = useSearchParams();
  useEffect(() => {
    if (searchParams.get('broadcast') === 'open') {
      setBroadcastOpen(true);
      const next = new URLSearchParams(searchParams);
      next.delete('broadcast');
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Tab persists in the URL (?tab=xxx) so refresh, back/forward, and
  // deep-links all work. Legacy tab keys (overview/calendar/stats)
  // coerce to 'today' — the old chip-strip surfaces moved into Config
  // and the old tab content is folded into Today as a snapshot.
  const rawTab = (searchParams.get('tab') || '').toLowerCase();
  const tab: TabKey = (['today','people','teams','registrations','payments','config'] as TabKey[]).includes(rawTab as TabKey)
    ? (rawTab as TabKey)
    : (LEGACY_TAB_KEYS[rawTab] || 'today');
  const setTab = (next: TabKey) => {
    // External tabs (people / teams / registrations) route to the
    // standalone page — those pages keep their current chrome in
    // this ship. A follow-up phase can wrap them in the Club tab
    // shell for a single-surface feel.
    if (next === 'people')        { navigate('/people'); return; }
    if (next === 'teams')         { navigate('/admin/teams'); return; }
    if (next === 'registrations') { navigate('/club/registrations'); return; }
    const sp = new URLSearchParams(searchParams);
    if (next === 'today') sp.delete('tab'); else sp.set('tab', next);
    setSearchParams(sp, { replace: true });
  };

  // Stripe Connect OAuth return handler. Lifted OUT of PaymentsTab
  // (which only mounts when tab==='payments') so the exchange fires
  // regardless of which tab the coach lands on. Stripe redirects to
  //   /club?stripe_connected=1&code=AUTH&state=<base64url {clubId,returnTo}>
  // We decode state, verify clubId is one this user is legitimately
  // acting for (their scoped club OR their personal_{uid} shell for
  // solo coaches), POST the code to the worker, then navigate.
  const [connectFinishing, setConnectFinishing] = useState(false);
  const [connectResult, setConnectResult] = useState<
    { kind: 'success' } | { kind: 'error'; message: string } | null
  >(null);
  // Guard against a stale ?code=&state= re-firing the exchange on any
  // re-render (e.g. scopedClubId resolves late from useClubId's async
  // fallback and drifts across renders). Once we've kicked off the
  // POST for a given code, we're done — a second POST would spend the
  // same auth code twice and Stripe would 400 with invalid_grant.
  const finishedRef = useRef<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    const flag = params.get('stripe_connected');
    if (!code || !state || !flag) return;
    if (finishedRef.current === code) return;

    // Decode state — new format is base64url({clubId,returnTo}), legacy
    // is the raw clubId string. Normalize base64url to base64 first
    // (atob only accepts standard base64), then try JSON. Falls back to
    // plain string so any in-flight OAuth code from the pre-encoding
    // rollout still completes cleanly.
    let stateClubId = '';
    let returnTo = '';
    try {
      const b64 = state.replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
      const parsed = JSON.parse(atob(b64 + pad));
      if (parsed && typeof parsed === 'object') {
        stateClubId = String(parsed.clubId || '');
        returnTo = typeof parsed.returnTo === 'string' ? parsed.returnTo : '';
      }
    } catch {
      stateClubId = state;
    }
    if (!stateClubId) return;

    // Accept the state's clubId if it matches EITHER the admin's
    // scoped club (Fire FC head coach connecting their real club) OR
    // the current user's personal_{uid} shell (solo coach whose team
    // was never linked to a real club — useTeamClubStripeStatus uses
    // that shape as its uid fallback). useClubId doesn't know about
    // the personal_{uid} shape, so we can't rely on scopedClubId
    // alone here without breaking the solo-coach flow.
    const personalId = currentUser?.uid ? `personal_${currentUser.uid}` : '';
    const isScoped = !!scopedClubId && stateClubId === scopedClubId;
    const isPersonalShell = !!personalId && stateClubId === personalId;
    // If neither identity matches, don't POST. When scopedClubId or
    // currentUser is still loading, one of these is undefined and the
    // effect will re-fire once it resolves (both are in the dep array).
    if (!isScoped && !isPersonalShell) return;

    finishedRef.current = code;
    let cancelled = false;
    setConnectFinishing(true);
    setConnectResult(null);
    (async () => {
      try {
        const { workerFetch, hasWorkerConfig } = await import('../utils/workerFetch');
        if (!hasWorkerConfig()) {
          if (!cancelled) setConnectResult({ kind: 'error', message: "Payments backend isn't configured on this environment yet. Ping patrick.gill@goalkickr.com and we'll sort it." });
          return;
        }
        const r = await workerFetch('/stripe/connect/finish', {
          method: 'POST',
          body: JSON.stringify({ code, clubId: stateClubId }),
        });
        const data: any = await r.json().catch(() => ({}));
        if (!r.ok) {
          if (!cancelled) setConnectResult({ kind: 'error', message: "Stripe couldn't finish the handoff. Try 'Set up payments' again, and if it keeps missing, ping patrick.gill@goalkickr.com." });
          console.warn('[stripe/connect/finish] failed', r.status, data?.error);
          // Strip the spent code from the URL so a refresh doesn't
          // retry with the same (now-invalid) auth code.
          window.history.replaceState({}, '', '/club');
          return;
        }
        // Refresh the local club doc so the checklist + PaymentsTab
        // read the newly-populated stripeAccountId immediately.
        try {
          const snap = await getDoc(doc(db, 'clubs', stateClubId));
          if (!cancelled && snap.exists()) setClubDoc({ id: snap.id, ...(snap.data() as any) });
        } catch { /* ignore */ }
        if (cancelled) return;
        setConnectResult({ kind: 'success' });

        // Route back to where the coach started, or auto-flip to the
        // Payments tab so they see the fresh connected state. Preserve
        // stripe_connected=1 on the destination URL so any downstream
        // hook (useTeamClubStripeStatus) can detect the return and
        // force a refetch of its own.
        const safeReturn = (returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.startsWith('/\\'))
          ? returnTo
          : '';
        if (safeReturn && safeReturn !== '/club') {
          navigate(`${safeReturn}${safeReturn.includes('?') ? '&' : '?'}stripe_connected=1`, { replace: true });
        } else {
          // Keep the flag on the URL so any hooks looking for it still
          // fire, but strip the sensitive code/state so a refresh
          // doesn't re-exchange a spent auth code.
          window.history.replaceState({}, '', '/club?stripe_connected=1');
          setTab('payments');
        }
      } catch (err: any) {
        if (!cancelled) setConnectResult({ kind: 'error', message: "Lost the network mid-handoff. Try 'Set up payments' again once you're back online." });
        console.warn('[stripe/connect/finish] network error', err);
        window.history.replaceState({}, '', '/club');
      } finally {
        if (!cancelled) setConnectFinishing(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedClubId, currentUser?.uid]);

  // Auto-dismiss the success confirmation after a beat so it doesn't
  // hang out forever. Errors stay put — the coach may want to read the
  // suggestion.
  useEffect(() => {
    if (connectResult?.kind !== 'success') return;
    const t = setTimeout(() => setConnectResult(null), 6000);
    return () => clearTimeout(t);
  }, [connectResult]);

  // Rendered above the allowed/!allowed gate below so the coach sees
  // status even if the restricted-area render branch takes over (e.g.
  // isClubAdmin hasn't hydrated yet, or admin flag was flipped off
  // between click and callback). Warm, soccer-native copy.
  const connectStatusBanner = (connectFinishing || connectResult) ? (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 pt-4">
      {connectFinishing && (
        <div className="rounded-xl bg-brand-primary/10 ring-1 ring-brand-primary/30 px-4 py-3 text-sm text-ink-primary flex items-center gap-2">
          <svg className="w-4 h-4 animate-spin text-brand-primary" fill="none" viewBox="0 0 24 24" aria-hidden>
            <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
            <path d="M22 12a10 10 0 0 1-10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
          </svg>
          Finishing your payments setup...
        </div>
      )}
      {!connectFinishing && connectResult?.kind === 'success' && (
        <div className="rounded-xl bg-emerald-500/10 ring-1 ring-emerald-400/40 px-4 py-3 text-sm text-ink-primary flex items-start gap-2">
          <svg className="w-4 h-4 mt-0.5 text-emerald-500 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" aria-hidden>
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <div>
            <div className="font-bold">Payments are on. Nice.</div>
            <div className="text-ink-primary/70 text-[12px] mt-0.5">You can start collecting from families right away. Payouts land in the bank account you gave Stripe.</div>
          </div>
        </div>
      )}
      {!connectFinishing && connectResult?.kind === 'error' && (
        <div className="rounded-xl bg-amber-500/10 ring-1 ring-amber-400/40 px-4 py-3 text-sm text-ink-primary flex items-start gap-2">
          <svg className="w-4 h-4 mt-0.5 text-amber-500 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" aria-hidden>
            <path d="M12 9v4M12 17h.01M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          </svg>
          <div className="flex-1">
            <div className="font-bold">Setup didn't finish.</div>
            <div className="text-ink-primary/70 text-[12px] mt-0.5">{connectResult.message}</div>
          </div>
          <button
            type="button"
            onClick={() => setConnectResult(null)}
            className="text-ink-primary/50 hover:text-ink-primary text-xs font-bold"
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  ) : null;

  const reload = async () => {
    setLoading(true);
    try {
      // Multi-tenant lock (2026-06-24): admin's Club view used to
      // pull EVERY team in the database. Patrick: "still seeing this
      // team in my team selection and it was made from another
      // account." Now scoped to the admin's clubIds[]. Also drops
      // archived teams (isActive: false) from the list.
      //
      // Fallback (2026-06-25): for admin user docs that pre-date the
      // multi-tenant work and have no clubIds field, derive the club
      // scope from the user's own teamIds — load those teams, take
      // the unique clubIds, then expand to every team in those clubs.
      // Patrick: 'it shows i have no teams in my main club page.'
      let clubIds: string[] = Array.isArray((userData as any)?.clubIds)
        ? (userData as any).clubIds
        : (userData as any)?.clubId ? [(userData as any).clubId] : [];

      if (clubIds.length === 0 && (userData as any)?.teamIds?.length) {
        try {
          const ownIds: string[] = ((userData as any).teamIds as string[]).slice(0, 30);
          const ownSnap = await getDocs(query(
            collection(db, 'teams'),
            where('__name__', 'in', ownIds),
          ));
          const derived = new Set<string>();
          ownSnap.forEach((d) => {
            const cid = (d.data() as any)?.clubId;
            if (cid && typeof cid === 'string') derived.add(cid);
          });
          clubIds = Array.from(derived);
        } catch (err) {
          console.warn('[club] clubId fallback derive failed', err);
        }
      }

      // Filter clubIds to only those the user ACTUALLY admins. Patrick
      // 2026-10-25: "my adult teams shouldnt be part of my club...they
      // are run by someone else." applyMembership arrayUnion's team.
      // clubId onto user.clubIds whenever a coach joins a team in
      // another club (lines 1422/1523/1896 in writeGuards.ts), so
      // user.clubIds includes clubs the user merely COACHES in, not
      // just clubs they admin. /club is the admin surface — scope
      // strictly to ownership + explicit adminUids. One club doc read
      // per candidate clubId; small set per user.
      const uid = (userData as any)?.uid;
      if (uid && clubIds.length > 0) {
        const verified: string[] = [];
        await Promise.all(clubIds.slice(0, 30).map(async (cid) => {
          try {
            const cSnap = await getDoc(doc(db, 'clubs', cid));
            if (!cSnap.exists()) return;
            const cd: any = cSnap.data() || {};
            const isOwner = cd.ownerUid === uid;
            const isAdmin = Array.isArray(cd.adminUids) && cd.adminUids.includes(uid);
            if (isOwner || isAdmin) verified.push(cid);
          } catch { /* skip on error */ }
        }));
        clubIds = verified;
      }

      // Teams: scope to clubIds, exclude archived.
      let teamDocs: any[] = [];
      if (clubIds.length > 0) {
        const snap = await getDocs(query(
          collection(db, 'teams'),
          where('clubId', 'in', clubIds.slice(0, 30)),
        ));
        teamDocs = snap.docs
          .map(d => ({ id: d.id, ...(d.data() as any) }))
          .filter((t: any) => t.isActive !== false);
      }
      const teamIdSet = new Set<string>(teamDocs.map(t => t.id));

      // Players + users + events are team-scoped now. Fan out across
      // every team in the club, dedupe by id (shared players roster'd
      // to two teams show once, coaches on multiple teams the same,
      // and an event that somehow lives on two teams shows once).
      // Previous events LIST scanned the whole collection then dropped
      // 99% client-side; per-team fan-out uses the same indexed
      // teamId== path every other tab already relies on.
      const teamIdList = teamDocs.map(t => t.id).filter(Boolean);
      const [playerSets, eventSets, userSets] = await Promise.all([
        Promise.all(teamIdList.map(id => getPlayersByTeam(id).catch(() => []))),
        Promise.all(teamIdList.map(id => getEventsByTeam(id).catch(() => []))),
        Promise.all(teamIdList.map(id => getUsersByTeam(id).catch(() => []))),
      ]);
      const seenE = new Set<string>();
      const e: any[] = [];
      for (const set of eventSets) {
        for (const ev of set as any[]) {
          if (!ev?.id || seenE.has(ev.id)) continue;
          seenE.add(ev.id);
          e.push(ev);
        }
      }
      const seenP = new Set<string>();
      const p: any[] = [];
      for (const set of playerSets) {
        for (const pl of set as any[]) {
          if (seenP.has(pl.id)) continue;
          seenP.add(pl.id);
          p.push(pl);
        }
      }
      const seenU = new Set<string>();
      const u: any[] = [];
      for (const set of userSets) {
        for (const usr of set as any[]) {
          const key = usr.uid || usr.id;
          if (!key || seenU.has(key)) continue;
          seenU.add(key);
          u.push(usr);
        }
      }
      setTeams(teamDocs);

      // Load the club doc itself for the setup checklist (stripeAccountId,
      // brandColor, logoUrl, admin counts). Prefers the shared active-
      // club pick (audit M6) over the first-of-array fallback so a
      // multi-club admin's picker choice drives which club this page
      // actually shows.
      const clubToLoad = (scopedClubId && clubIds.includes(scopedClubId)) ? scopedClubId : clubIds[0];
      if (clubToLoad) {
        try {
          const clubSnap = await getDoc(doc(db, 'clubs', clubToLoad));
          if (clubSnap.exists()) setClubDoc({ id: clubSnap.id, ...(clubSnap.data() as any) });
        } catch (err) {
          console.warn('[club] club doc load failed', err);
        }
      }

      setPlayers((p as any[])
        .filter((pl) => pl && pl.isActive !== false)
        .filter((pl) => {
          const tids: string[] = Array.isArray(pl.teamIds) && pl.teamIds.length
            ? pl.teamIds
            : (pl.teamId ? [pl.teamId] : []);
          return tids.some((id) => teamIdSet.has(id));
        }));
      setEvents((e as any[])
        .filter((ev) => teamIdSet.has(ev.teamId) && ev.isActive !== false)
        .map((ev: any) => ({
          ...ev,
          date: ev.date?.toDate ? ev.date.toDate() : new Date(ev.date),
        })));
      setUsers(u as any[]);
    } catch (err) {
      console.error('[club] load failed', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!allowed) { setLoading(false); return; }
    reload();
  }, [allowed]);

  // Indexes used across tabs.
  const teamById = useMemo(() => {
    const m = new Map<string, any>();
    for (const t of teams) m.set(t.id, t);
    return m;
  }, [teams]);

  const userByUid = useMemo(() => {
    const m = new Map<string, any>();
    for (const u of users) {
      if (u?.uid) m.set(u.uid, u);
      else if (u?.id) m.set(u.id, u);
    }
    return m;
  }, [users]);

  const playerTeamIds = (p: any): string[] =>
    Array.isArray(p.teamIds) && p.teamIds.length > 0 ? p.teamIds : (p.teamId ? [p.teamId] : []);

  // Per-team stats used in overview + stats tabs.
  const teamStats = useMemo(() => {
    const out: Record<string, { players: number; upcoming: number; goals: number; assists: number; lastActivity?: Date }> = {};
    for (const t of teams) out[t.id] = { players: 0, upcoming: 0, goals: 0, assists: 0 };
    const now = new Date();
    for (const p of players) {
      const tIds = playerTeamIds(p);
      for (const id of tIds) {
        if (!out[id]) continue;
        out[id].players += 1;
        out[id].goals += p.stats?.goals || 0;
        out[id].assists += p.stats?.assists || 0;
      }
    }
    for (const ev of events) {
      if (!out[ev.teamId]) continue;
      const d = ev.date instanceof Date ? ev.date : new Date(ev.date);
      if (d >= now) out[ev.teamId].upcoming += 1;
      const cur = out[ev.teamId].lastActivity;
      if (!cur || d > cur) out[ev.teamId].lastActivity = d;
    }
    return out;
  }, [teams, players, events]);

  // Members (with team-resolved teamIds + age groups) for broadcast
  // recipients. ageGroups is the union of:
  //   - any player.ageGroup (or player.team.ageGroup) for a player
  //     whose parentIds include this uid (parent side)
  //   - any team.ageGroup for teams this uid coaches (coach side)
  // Powers the age-group filter chips in BroadcastModal — "U10 parents"
  // is the single most-asked club-admin segment per the 2026-10-21
  // audit (M3).
  const members = useMemo(() => {
    const uidToAges = new Map<string, Set<string>>();
    const teamAgeById = new Map<string, string>();
    for (const t of teams) {
      if ((t as any).ageGroup) teamAgeById.set(t.id, (t as any).ageGroup);
    }
    for (const p of players) {
      const parentIds: string[] = Array.isArray((p as any).parentIds)
        ? (p as any).parentIds
        : ((p as any).parentId ? [(p as any).parentId] : []);
      const ag = (p as any).ageGroup || teamAgeById.get((p as any).teamId) || '';
      if (!ag) continue;
      for (const pid of parentIds) {
        if (!uidToAges.has(pid)) uidToAges.set(pid, new Set());
        uidToAges.get(pid)!.add(ag);
      }
    }
    for (const t of teams) {
      const coachIds: string[] = Array.isArray((t as any).coachIds) ? (t as any).coachIds : [];
      const ag = (t as any).ageGroup;
      if (!ag) continue;
      for (const uid of coachIds) {
        if (!uidToAges.has(uid)) uidToAges.set(uid, new Set());
        uidToAges.get(uid)!.add(ag);
      }
    }
    return users
      .map((u: any) => {
        const uid = u.uid || u.id;
        if (!uid) return null;
        const teamIds: string[] = Array.isArray(u.teamIds) && u.teamIds.length > 0
          ? u.teamIds
          : (u.teamId ? [u.teamId] : []);
        return {
          uid,
          name: u.name || u.email || 'Member',
          email: (u.email || '').trim() || undefined,
          role: u.role,
          teamIds,
          ageGroups: Array.from(uidToAges.get(uid) || []),
        };
      })
      .filter(Boolean) as any[];
  }, [users, players, teams]);

  const goToTeam = (id: string) => {
    setSelectedTeamId(id);
    navigate('/dashboard');
  };

  if (!allowed) {
    return (
      <div>
        <Header title="Club" subtitle="Restricted area" />
        {connectStatusBanner}
        <div className="max-w-3xl mx-auto p-6">
          <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 p-6 text-center">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="w-10 h-10 mx-auto mb-2 text-ink-primary/40">
              <rect x="3" y="11" width="18" height="11" rx="2" />
              <path d="M7 11V7a5 5 0 0110 0v4" />
            </svg>
            <p className="font-bold text-ink-primary">Club admin only</p>
            <p className="text-sm text-ink-primary/50 mt-1">
              Ask your club admin to flip <code className="bg-line-default/[0.08] px-1 rounded text-xs">isClubAdmin</code> on
              your user record to gain access.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-surface-base">
      <Header
        title="Club"
        subtitle={`${teams.length} team${teams.length === 1 ? '' : 's'} · ${players.length} player${players.length === 1 ? '' : 's'} · ${users.length} member${users.length === 1 ? '' : 's'}`}
      />
      {connectStatusBanner}
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 space-y-3">
        <ClubPickerBar />

        {/* Setup checklist — first-launch coaching for fresh club
            admins who land here right after the OnboardingGate
            "Start a club" flow. Surfaces the four things they need
            to do to make the club usable. Dismissable, auto-hides
            once everything is checked. */}
        <ClubSetupChecklist club={clubDoc} teams={teams} users={users} navigate={navigate} />

        {/* Record-type nav — Dec 2026 restructure. Replaces four
            stacked surfaces (cockpit chips + two tile grids + chip
            strip + content tabs) with ONE top nav. Each tab is a
            record type or workflow bucket, matching the CRM pattern
            the admin was reaching for. People / Teams / Registrations
            route to their standalone pages in this phase; a later
            phase can wrap them in a shared shell. */}
        <div className="flex items-center gap-1 overflow-x-auto -mx-1 px-1 pt-1">
          {([
            { k: 'today' as TabKey,          label: 'Today' },
            { k: 'people' as TabKey,         label: 'People' },
            { k: 'teams' as TabKey,          label: 'Teams' },
            { k: 'registrations' as TabKey,  label: 'Registrations' },
            ...(canSeeFinancials ? [{ k: 'payments' as TabKey, label: 'Payments' }] : []),
            { k: 'config' as TabKey,         label: 'Config' },
          ]).map((t) => (
            <button
              key={t.k}
              onClick={() => setTab(t.k)}
              className={`px-3 py-1.5 rounded-md text-[11px] font-extrabold tracking-widest uppercase whitespace-nowrap border ${
                tab === t.k
                  ? 'bg-brand-primary/15 text-brand-primary-soft border-brand-primary-soft/30'
                  : 'bg-surface-elevated text-ink-primary/50 border-line-default/10 hover:text-ink-primary/90'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {loading ? (
          <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 p-8 text-center text-sm text-ink-primary/50">
            Loading club data…
          </div>
        ) : (
          <>
            {tab === 'today' && (
              <TodayTab
                teams={teams}
                teamStats={teamStats}
                clubId={scopedClubId || ''}
                coachNameByUid={(uid: string) => userByUid.get(uid)?.name || ''}
                search={search}
                setSearch={setSearch}
                onTeamClick={goToTeam}
                onBroadcast={() => setBroadcastOpen(true)}
                onNewTeam={() => navigate('/teams')}
                onSendOffer={() => navigate('/club/offer-templates')}
              />
            )}
            {tab === 'payments' && canSeeFinancials && (
              <PaymentsTab />
            )}
            {tab === 'payments' && !canSeeFinancials && (
              <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 p-6 text-center text-sm text-ink-primary/60">
                You don't have access to Payments. Ask the club owner for the 'financials' scope.
              </div>
            )}
            {tab === 'config' && (
              <ConfigTab navigate={navigate} />
            )}
          </>
        )}
      </div>

      <TransferPlayerModal
        isOpen={!!transferPlayer}
        onClose={() => setTransferPlayer(null)}
        player={transferPlayer}
        teams={teams.map((t) => ({ id: t.id, name: t.name || 'Team', ageGroup: t.ageGroup }))}
        onTransferred={reload}
      />

      <BroadcastModal
        isOpen={broadcastOpen}
        onClose={() => setBroadcastOpen(false)}
        teams={teams.map((t) => ({ id: t.id, name: t.name || 'Team' }))}
        members={members}
      />
    </div>
  );
};

// ===========================================================================
// Tabs
// ===========================================================================

// Bucket an ageGroup string into a sort key + label. Handles common
// variants Patrick's club has seen so far: "U10", "u10", "Under 10",
// "10U", "Adult", missing/blank. Anything unknown buckets under "Other"
// so we never silently drop a team.
function ageBucket(raw: string | undefined): { key: string; label: string; sort: number } {
  const s = (raw || '').trim();
  if (!s) return { key: 'unspecified', label: 'No age group', sort: 9999 };
  const m = s.match(/(\d{1,2})/);
  if (m) {
    const n = parseInt(m[1], 10);
    return { key: `u${n}`, label: `U${n}`, sort: n };
  }
  if (/adult/i.test(s)) return { key: 'adult', label: 'Adult', sort: 1000 };
  return { key: s.toLowerCase(), label: s, sort: 5000 };
}

// ============================================================
// TodayTab — operational "what needs attention" surface. Keeps
// AdminCockpit as the primary signal (teams-to-activate, incomplete
// coach certs, inactive/missing data) with quick actions below.
// A full "needs attention" feed + recent-activity timeline lands in
// a follow-up phase; for now the existing OverviewTab snapshot
// (teams-by-age-group) follows so admins can still eyeball the club
// from one place.
// ============================================================
const TodayTab: React.FC<{
  teams: any[];
  teamStats: any;
  clubId: string;
  coachNameByUid: (uid: string) => string;
  search: string;
  setSearch: (s: string) => void;
  onTeamClick: (teamId: string) => void;
  onBroadcast: () => void;
  onNewTeam: () => void;
  onSendOffer: () => void;
}> = ({ teams, teamStats, clubId, coachNameByUid, search, setSearch, onTeamClick, onBroadcast, onNewTeam, onSendOffer }) => (
  <div className="space-y-3">
    {/* Needs-attention summary (existing cockpit — richer feed lands
        in the next phase). AdminCockpit already pulls the real
        counts for teams-to-activate, inactive teams, etc. */}
    <AdminCockpit />

    {/* Needs Attention — specific overdue items to resolve (unpaid
        regs > 48h, offers waiting > 72h, teams missing a head coach).
        Collapses itself when nothing needs the admin's attention. */}
    {clubId && <NeedsAttentionFeed clubId={clubId} />}

    {/* Quick actions — three durable club-wide actions. Kept simple
        because the new tab bar carries everything else; these are the
        verbs an admin reaches for from the Today surface specifically. */}
    <div className="grid grid-cols-3 gap-2">
      <button
        onClick={onNewTeam}
        className="bg-surface-elevated border border-line-default/10 rounded-xl px-3 py-3 text-left hover:border-brand-primary-soft transition group"
        title="Create a new team"
      >
        <svg className="w-5 h-5 text-brand-primary mb-1" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        <div className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/85">New team</div>
        <div className="text-[10px] text-ink-primary/50 mt-0.5">Create + invite coach</div>
      </button>
      <button
        onClick={onBroadcast}
        className="bg-gradient-to-br from-amber-500 to-amber-700 text-white border border-amber-700 rounded-xl px-3 py-3 text-left hover:from-amber-400 hover:to-amber-600 transition group"
        title="Email + push to every family in the club"
      >
        <svg className="w-5 h-5 mb-1" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
        <div className="text-[11px] font-extrabold tracking-widest uppercase">Broadcast</div>
        <div className="text-[10px] opacity-90 mt-0.5">Club-wide message</div>
      </button>
      <button
        onClick={onSendOffer}
        className="bg-surface-elevated border border-line-default/10 rounded-xl px-3 py-3 text-left hover:border-brand-primary-soft transition group"
        title="Send a roster offer to a registered family"
      >
        <svg className="w-5 h-5 text-violet-600 mb-1" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        <div className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/85">Send offer</div>
        <div className="text-[10px] text-ink-primary/50 mt-0.5">Roster + pricing</div>
      </button>
    </div>

    {/* Club Command — unified live activity feed. One stream of every
        meaningful signal across the whole club, filterable by kind,
        each row tapping through to the appropriate detail surface.
        Answers "what happened since yesterday" without 6 page opens. */}
    {clubId && <ClubCommandFeed clubId={clubId} />}

    {/* Teams snapshot — folded in from the retired Overview tab so
        the age-group summary stays reachable from the Today surface.
        Deeper per-team work lives on the Teams tab (/admin/teams). */}
    <OverviewTab
      teams={teams}
      teamStats={teamStats}
      coachNameByUid={coachNameByUid}
      search={search}
      setSearch={setSearch}
      onTeamClick={onTeamClick}
    />
  </div>
);

// ============================================================
// ConfigTab — index of every /club/* catalog page. Groups the old
// chip strip + tile grid items into three semantic buckets:
//   - Public-facing: what parents/players see
//   - Season setup: what runs the roster cycle
//   - Admin tools: what the admin needs internally
// Each row is a labeled card linking to its standalone page.
// ============================================================
const ConfigTab: React.FC<{ navigate: (to: string) => void }> = ({ navigate }) => {
  const Row: React.FC<{ to: string; label: string; desc: string }> = ({ to, label, desc }) => (
    <button
      onClick={() => navigate(to)}
      className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-line-default/[0.03] transition-colors"
    >
      <div className="flex-1 min-w-0">
        <div className="text-[14px] font-bold text-ink-primary truncate">{label}</div>
        <div className="text-[11px] text-ink-primary/50 truncate">{desc}</div>
      </div>
      <svg className="w-4 h-4 text-ink-primary/35 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
        <polyline points="9 6 15 12 9 18" />
      </svg>
    </button>
  );
  const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
    <div className="rounded-2xl bg-surface-elevated ring-1 ring-line-default/10 overflow-hidden">
      <div className="px-4 pt-3 pb-1 text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50">{title}</div>
      <div className="divide-y divide-line-default/5">{children}</div>
    </div>
  );
  return (
    <div className="space-y-3">
      <Section title="Public-facing">
        <Row to="/club/branding"          label="Branding"           desc="Logo, colors, and how invites look to parents" />
        <Row to="/club/registration-form" label="Registration form"  desc="Custom questions on the public sign-up form" />
        <Row to="/club/products"          label="Products & pricing" desc="Tiers, coupons, and what families pay" />
      </Section>
      <Section title="Season setup">
        <Row to="/club/seasons"           label="Seasons"            desc="Open, close, and switch active seasons" />
        <Row to="/club/tryouts"           label="Tryouts"            desc="Age groups, dates, and tryout rosters" />
        <Row to="/club/offer-templates"   label="Offer templates"    desc="Pre-written roster offers ready to send" />
      </Section>
      <Section title="Admin tools">
        <Row to="/club/forms"             label="Family forms"       desc="Waivers and surveys sent to every family" />
        <Row to="/club/tasks"             label="Tasks"              desc="Checklist of club work to track to done" />
        <Row to="/club/reports"           label="Reports"            desc="Export rosters, payments, and attendance" />
        <Row to="/club/admins"            label="Admins"             desc="Who else can run this club" />
      </Section>
    </div>
  );
};

const OverviewTab: React.FC<{
  teams: any[];
  teamStats: any;
  coachNameByUid: (uid: string) => string;
  search: string;
  setSearch: (s: string) => void;
  onTeamClick: (id: string) => void;
}> = ({ teams, teamStats, coachNameByUid, search, setSearch, onTeamClick }) => {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const matching = teams.filter((t) =>
      !q || (t.name || '').toLowerCase().includes(q) || (t.ageGroup || '').toLowerCase().includes(q));
    // Bucket by age group.
    const buckets = new Map<string, { label: string; sort: number; teams: any[] }>();
    for (const t of matching) {
      const b = ageBucket(t.ageGroup);
      if (!buckets.has(b.key)) buckets.set(b.key, { label: b.label, sort: b.sort, teams: [] });
      buckets.get(b.key)!.teams.push(t);
    }
    const list = Array.from(buckets.entries()).map(([key, v]) => ({ key, ...v }));
    list.sort((a, b) => a.sort - b.sort);
    for (const g of list) {
      g.teams.sort((a: any, b: any) => (a.name || '').localeCompare(b.name || ''));
    }
    return list;
  }, [teams, search]);

  const totalMatching = useMemo(() => groups.reduce((s, g) => s + g.teams.length, 0), [groups]);
  const showGrouped = teams.length > 6 && !search.trim();
  const toggle = (key: string) => setCollapsed((s) => ({ ...s, [key]: !s[key] }));

  const renderTeamLi = (t: any) => {
    const s = teamStats[t.id] || { players: 0, upcoming: 0 };
    const headCoach = t.headCoachId ? coachNameByUid(t.headCoachId) : '';
    return (
      <li key={t.id}>
        <button
          onClick={() => onTeamClick(t.id)}
          className="w-full text-left flex items-center gap-3 px-5 py-3.5 hover:bg-line-default/[0.05] transition"
        >
          <div className="flex-shrink-0 w-11 h-11 rounded-xl bg-gradient-to-br from-brand-primary to-surface-raised text-white flex items-center justify-center font-black text-lg shadow-sm">
            {(t.name || '?').charAt(0).toUpperCase()}
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-bold text-ink-primary truncate">{t.name || 'Untitled team'}</span>
              {t.ageGroup && (
                <span className="text-[10px] font-bold uppercase tracking-wider text-ink-primary/65 bg-line-default/[0.08] px-1.5 py-0.5 rounded">
                  {t.ageGroup}
                </span>
              )}
            </div>
            <p className="text-xs text-ink-primary/50 truncate mt-0.5">
              {s.players} player{s.players === 1 ? '' : 's'}
              {headCoach ? ` · Head coach: ${headCoach}` : ''}
              {s.upcoming > 0 ? ` · ${s.upcoming} upcoming` : ''}
            </p>
          </div>
          <svg className="w-5 h-5 text-ink-primary/35 flex-shrink-0" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </button>
      </li>
    );
  };

  return (
    <div className="space-y-3">
      <SearchBar value={search} onChange={setSearch} placeholder="Search teams…" />
      {totalMatching === 0 ? (
        <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
          <div className="p-8 text-center text-sm text-ink-primary/50">
            {teams.length === 0 ? 'No teams in your club yet.' : 'No teams match your search.'}
          </div>
        </div>
      ) : showGrouped ? (
        // Many teams + no active search -> grouped accordion by age.
        <div className="space-y-2.5">
          {groups.map((g) => {
            const isCollapsed = !!collapsed[g.key];
            return (
              <div key={g.key} className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
                <button
                  type="button"
                  onClick={() => toggle(g.key)}
                  className="w-full px-5 py-3 border-b border-line-default/5 flex items-center justify-between gap-3 hover:bg-line-default/[0.03] transition"
                >
                  <div className="flex items-center gap-2.5">
                    <svg className={`w-4 h-4 text-ink-primary/55 transition-transform ${isCollapsed ? '-rotate-90' : ''}`} fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24"><polyline points="6 9 12 15 18 9" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    <h2 className="font-bold text-ink-primary">{g.label}</h2>
                  </div>
                  <span className="text-xs text-ink-primary/50">{g.teams.length} team{g.teams.length === 1 ? '' : 's'}</span>
                </button>
                {!isCollapsed && (
                  <ul className="divide-y divide-line-default/5">
                    {g.teams.map(renderTeamLi)}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        // Few teams OR active search -> single flat list.
        <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
          <div className="px-5 py-3 border-b border-line-default/5 flex items-center justify-between">
            <h2 className="font-bold text-ink-primary">{search.trim() ? 'Matching teams' : 'All teams'}</h2>
            <span className="text-xs text-ink-primary/50">
              {totalMatching === teams.length ? `${teams.length} total` : `${totalMatching} of ${teams.length}`}
            </span>
          </div>
          <ul className="divide-y divide-line-default/5">
            {groups.flatMap((g) => g.teams).map(renderTeamLi)}
          </ul>
        </div>
      )}
    </div>
  );
};


const CalendarTab: React.FC<{
  events: any[];
  teamById: Map<string, any>;
}> = ({ events, teamById }) => {
  const [teamFilter, setTeamFilter] = useState<string>('');
  const teamOptions = useMemo(() => Array.from(teamById.values()), [teamById]);
  const upcoming = useMemo(() => {
    const now = new Date();
    return events
      .filter((e) => (teamFilter ? e.teamId === teamFilter : true))
      .filter((e) => (e.date instanceof Date ? e.date : new Date(e.date)) >= now)
      .sort((a, b) => (new Date(a.date)).getTime() - (new Date(b.date)).getTime())
      .slice(0, 50);
  }, [events, teamFilter]);

  const teamColor = (id: string): string => {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    const palette = ['bg-rose-500/150', 'bg-amber-500/150', 'bg-emerald-500/150', 'bg-brand-primary/150', 'bg-violet-500/150', 'bg-brand-primary/150', 'bg-teal-500', 'bg-fuchsia-500/150'];
    return palette[h % palette.length];
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 overflow-x-auto scrollbar-hide -mx-1 px-1">
        <FilterChip active={!teamFilter} onClick={() => setTeamFilter('')}>All teams</FilterChip>
        {teamOptions.map((t: any) => (
          <FilterChip key={t.id} active={teamFilter === t.id} onClick={() => setTeamFilter(t.id)}>{t.name}</FilterChip>
        ))}
      </div>

      <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
        <div className="px-5 py-3 border-b border-line-default/5 flex items-center justify-between">
          <h2 className="font-bold text-ink-primary">Upcoming across the club</h2>
          <span className="text-xs text-ink-primary/50">{upcoming.length} event{upcoming.length === 1 ? '' : 's'}</span>
        </div>
        {upcoming.length === 0 ? (
          <div className="p-8 text-center text-sm text-ink-primary/50">No upcoming events.</div>
        ) : (
          <ul className="divide-y divide-line-default/5">
            {upcoming.map((ev: any) => {
              const t = teamById.get(ev.teamId);
              return (
                <li key={ev.id} className="px-5 py-3 flex items-center gap-3">
                  {/* Monoline SVG glyph instead of emoji (per
                      [no emojis] memory). Game = ball outline,
                      practice = runner, other = calendar. */}
                  <div className={`flex-shrink-0 w-10 h-10 rounded-xl ${teamColor(ev.teamId || '')} text-white flex items-center justify-center shadow-sm`}>
                    {ev.type === 'game' ? (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <circle cx="12" cy="12" r="9" />
                        <path d="m12 3 3 4-1.5 5L8.5 12 7 7zM12 21l-3-4 1.5-5 5 0 1.5 5z" />
                      </svg>
                    ) : ev.type === 'practice' ? (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <circle cx="13" cy="4" r="2" />
                        <path d="M4 22l4-4 2-6 4 4-2 6M14 9l2-2 3 1-2 4 4 2" />
                      </svg>
                    ) : (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <rect x="3" y="4" width="18" height="18" rx="2" />
                        <line x1="16" y1="2" x2="16" y2="6" />
                        <line x1="8" y1="2" x2="8" y2="6" />
                        <line x1="3" y1="10" x2="21" y2="10" />
                      </svg>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-bold text-ink-primary truncate">{ev.title || 'Event'}</span>
                      {t && (
                        <span className="text-[10px] font-bold uppercase tracking-wider text-ink-primary/65 bg-line-default/[0.08] px-1.5 py-0.5 rounded">
                          {t.name}
                        </span>
                      )}
                      <span className="text-[10px] font-bold uppercase tracking-wider text-ink-primary/40">
                        {ev.type}
                      </span>
                    </div>
                    <p className="text-xs text-ink-primary/50 truncate mt-0.5">
                      {formatDateTime(ev.date)}{ev.location ? ` · ${ev.location}` : ''}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
};

const StatsTab: React.FC<{
  players: any[];
  teams: any[];
  teamStats: any;
}> = ({ players, teams, teamStats }) => {
  const totals = useMemo(() => {
    let goals = 0, assists = 0, games = 0, saves = 0;
    for (const p of players) {
      goals += p.stats?.goals || 0;
      assists += p.stats?.assists || 0;
      games = Math.max(games, p.stats?.gamesPlayed || 0);
      saves += p.stats?.saves || 0;
    }
    return { goals, assists, games, saves };
  }, [players]);

  const teamLeaders = useMemo(() => {
    return [...teams].sort((a, b) => (teamStats[b.id]?.goals || 0) - (teamStats[a.id]?.goals || 0));
  }, [teams, teamStats]);

  const topScorers = useMemo(() =>
    [...players]
      .filter((p) => (p.stats?.goals || 0) > 0)
      .sort((a, b) => (b.stats?.goals || 0) - (a.stats?.goals || 0))
      .slice(0, 10), [players]);

  const topAssisters = useMemo(() =>
    [...players]
      .filter((p) => (p.stats?.assists || 0) > 0)
      .sort((a, b) => (b.stats?.assists || 0) - (a.stats?.assists || 0))
      .slice(0, 10), [players]);

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <BigStat icon="goal" label="Total goals" value={totals.goals} accent="emerald" />
        <BigStat icon="target" label="Total assists" value={totals.assists} accent="cyan" />
        <BigStat icon="shield" label="Total saves" value={totals.saves} accent="amber" />
        <BigStat icon="users" label="Total players" value={players.length} accent="violet" />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <LeaderboardCard title="Top scorers (club-wide)" rows={topScorers.map((p) => ({
          name: p.name, sub: teamLabel(p, teams), value: p.stats?.goals || 0, photoUrl: p.profilePhotoUrl, id: p.id,
        }))} />
        <LeaderboardCard title="Top assist providers" rows={topAssisters.map((p) => ({
          name: p.name, sub: teamLabel(p, teams), value: p.stats?.assists || 0, photoUrl: p.profilePhotoUrl, id: p.id,
        }))} />
      </div>

      <div className="bg-surface-elevated rounded-xl border border-line-default/10 shadow-sm overflow-hidden">
        <div className="px-4 py-3 border-b border-line-default/5">
          <h2 className="text-xs font-extrabold tracking-widest uppercase text-ink-primary/65">Team leaderboard</h2>
          <p className="text-[11px] text-ink-primary/40 mt-0.5">Ranked by goals scored</p>
        </div>
        <ul className="divide-y divide-line-default/5">
          {teamLeaders.map((t, i) => {
            const s = teamStats[t.id] || { players: 0, goals: 0, assists: 0 };
            return (
              <li key={t.id} className="px-5 py-3 flex items-center gap-3">
                <div className="w-7 h-7 rounded-full bg-line-default/[0.08] text-ink-primary/85 font-bold flex items-center justify-center text-sm">
                  {i + 1}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-bold text-ink-primary truncate">{t.name}</p>
                  <p className="text-xs text-ink-primary/50">{s.players} player{s.players === 1 ? '' : 's'} · {s.assists} assists</p>
                </div>
                <div className="text-right">
                  <p className="font-black text-emerald-300 leading-tight">{s.goals}</p>
                  <p className="text-[10px] uppercase tracking-wider text-ink-primary/50 font-bold">goals</p>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
};

// ===========================================================================
// Small shared bits
// ===========================================================================

const SearchBar: React.FC<{ value: string; onChange: (v: string) => void; placeholder?: string }> = ({ value, onChange, placeholder }) => (
  <input
    type="text"
    value={value}
    onChange={(e) => onChange(e.target.value)}
    placeholder={placeholder}
    className="w-full bg-surface-elevated border border-line-default/15 rounded-xl px-4 py-2.5 focus:outline-none focus:ring-2 focus:ring-brand-primary-soft text-[15px]"
    style={{ fontSize: '16px' }}
  />
);

const FilterChip: React.FC<{ active: boolean; onClick: () => void; children: React.ReactNode }> = ({ active, onClick, children }) => (
  <button
    onClick={onClick}
    className={`text-xs font-semibold px-3 py-1.5 rounded-full whitespace-nowrap ring-1 transition ${
      active ? 'bg-brand-primary text-white ring-brand-primary' : 'bg-surface-elevated text-ink-primary/85 ring-line-default/15 hover:bg-line-default/[0.05]'
    }`}
  >
    {children}
  </button>
);

// Monoline icon set used by BigStat tiles (consistent with the rest
// of the new chrome — no emoji).
const STAT_ICONS: Record<string, JSX.Element> = {
  goal: (
    <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" className="w-4 h-4"><circle cx="12" cy="12" r="9"/><path d="M12 3v18M3 12h18M5.5 5.5l13 13M18.5 5.5l-13 13"/></svg>
  ),
  target: (
    <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" className="w-4 h-4"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/></svg>
  ),
  shield: (
    <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" className="w-4 h-4"><path d="M12 2L4 5v6c0 5 3.5 9.5 8 11 4.5-1.5 8-6 8-11V5l-8-3z"/></svg>
  ),
  users: (
    <svg fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" className="w-4 h-4"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
  ),
};

const BigStat: React.FC<{ icon: string; label: string; value: number; accent: 'emerald' | 'cyan' | 'amber' | 'violet' }> = ({ icon, label, value, accent }) => {
  const accents: Record<string, string> = {
    emerald: 'text-emerald-300 bg-emerald-500/15 border-emerald-400/30',
    cyan: 'text-brand-primary-soft bg-brand-primary/15 border-brand-primary-soft/30',
    amber: 'text-amber-300 bg-amber-500/15 border-amber-400/30',
    violet: 'text-violet-300 bg-violet-500/15 border-violet-400/30',
  };
  return (
    <div className={`rounded-xl px-3 py-2.5 border ${accents[accent]}`}>
      <div className="flex items-center gap-1.5 text-[10px] font-extrabold tracking-widest uppercase opacity-80">
        {STAT_ICONS[icon]}
        {label}
      </div>
      <div className="text-2xl sm:text-3xl font-black leading-tight mt-1">{value}</div>
    </div>
  );
};

const LeaderboardCard: React.FC<{ title: string; rows: { id: string; name: string; sub: string; value: number; photoUrl?: string }[] }> = ({ title, rows }) => (
  <div className="bg-surface-elevated rounded-xl border border-line-default/10 shadow-sm overflow-hidden">
    <div className="px-4 py-3 border-b border-line-default/5">
      <h3 className="text-xs font-extrabold tracking-widest uppercase text-ink-primary/65">{title}</h3>
    </div>
    {rows.length === 0 ? (
      <div className="p-6 text-center text-sm text-ink-primary/50">No data yet.</div>
    ) : (
      <ul className="divide-y divide-line-default/5">
        {rows.map((r, i) => (
          <li key={r.id}>
            <Link to={`/player/${r.id}`} className="px-5 py-2.5 flex items-center gap-3 hover:bg-line-default/[0.05]">
              <div className={`w-7 h-7 rounded-full text-sm font-black flex items-center justify-center ${
                i === 0 ? 'bg-amber-500/20 text-amber-200' : i === 1 ? 'bg-line-default/15 text-ink-primary/85' : i === 2 ? 'bg-orange-500/20 text-orange-200' : 'bg-line-default/[0.08] text-ink-primary/65'
              }`}>
                {i + 1}
              </div>
              <div className="flex-1 min-w-0">
                <p className="font-bold text-ink-primary truncate">{r.name}</p>
                <p className="text-xs text-ink-primary/50 truncate">{r.sub}</p>
              </div>
              <div className="font-black text-ink-primary">{r.value}</div>
            </Link>
          </li>
        ))}
      </ul>
    )}
  </div>
);

function teamLabel(player: any, teams: any[]): string {
  const tIds: string[] = Array.isArray(player.teamIds) && player.teamIds.length > 0 ? player.teamIds : (player.teamId ? [player.teamId] : []);
  return tIds.map((id) => teams.find((t) => t.id === id)?.name || '').filter(Boolean).join(' · ');
}

// Payments tab — surfaces Stripe Connect status + recent invoices for
// this club. Multi-club model: each club holds their own connected
// Stripe account, funds go directly to them, Fire FC the platform
// never touches the money. Scaffolded UI here; the actual /stripe/*
// worker endpoints (OAuth start/finish, checkout, webhook) are stubbed
// in worker/src/stripe.ts and need to be wired before the connect
// button does anything live.
const PaymentsTab: React.FC = () => {
  // Resolves clubId from userData.clubId → first team's clubId →
  // any single club doc. See src/hooks/useClubId.ts for why.
  const { clubId } = useClubId();
  const [club, setClub] = React.useState<any | null>(null);
  const [loading, setLoading] = React.useState(true);

  // OAuth return handling was hoisted to the top-level ClubOverview
  // component (see the connectFinishing effect there). PaymentsTab
  // only mounts when tab==='payments', so if we kept the exchange
  // here the coach would land on the default 'overview' tab after
  // Stripe redirects and nothing would happen.

  React.useEffect(() => {
    if (!clubId) { setLoading(false); return; }
    let cancelled = false;
    (async () => {
      try {
        const { doc, getDoc } = await import('firebase/firestore');
        const { db } = await import('../utils/firebase');
        const snap = await getDoc(doc(db, 'clubs', clubId));
        if (cancelled) return;
        setClub(snap.exists() ? { id: snap.id, ...(snap.data() as any) } : null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [clubId]);

  const connected = !!club?.stripeAccountId;
  const chargesEnabled = !!club?.stripeChargesEnabled;

  if (loading) return <DataGate when="loading" />;

  return (
    <div className="space-y-3">
      {/* The "Finalizing payments setup..." banner is rendered at the
          top-level ClubOverview scope now, since the OAuth return
          effect was lifted there. */}
      {/* GoalKickr Payments status card */}
      <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
        <div className="px-5 py-4 border-b border-line-default/5 flex items-center justify-between">
          <div>
            <h2 className="font-bold text-ink-primary">GoalKickr Payments</h2>
            <p className="text-[11px] text-ink-primary/50 mt-0.5">Direct payouts to the club's own bank account. 2.9% + 30¢ card-processing fee per transaction.</p>
          </div>
          <span className={`text-[10px] font-extrabold tracking-widest uppercase px-2.5 py-1 rounded ${
            chargesEnabled ? 'bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-300'
              : connected ? 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-300'
              : 'bg-surface-base text-ink-primary/65 ring-1 ring-line-default/15'
          }`}>
            {chargesEnabled ? 'Active' : connected ? 'Onboarding' : 'Not connected'}
          </span>
        </div>
        <div className="p-5">
          {!connected ? (
            <>
              <p className="text-sm text-ink-primary/85 mb-3">
                Turn on payments to accept team-fee, tournament-entry, and uniform-order payments
                directly from parents. Funds settle straight to your bank account — GoalKickr never
                touches the money.
              </p>
              {/* Disclosure of the platform-fee rate the worker will pass
                  as application_fee_amount. Pulled from the club doc so
                  the rate is always accurate to what's actually
                  configured for THIS club. */}
              <div className="mb-3 rounded-lg bg-line-default/[0.04] ring-1 ring-line-default/10 p-3 text-[12px] text-ink-primary/85 leading-relaxed">
                <div className="font-bold text-ink-primary mb-1">What this costs</div>
                <div>
                  <b>Card-processing fee:</b> 2.9% + 30¢ per transaction (industry-standard rate, deducted before payout).
                </div>
                <div className="mt-1">
                  <b>GoalKickr platform fee:</b>{' '}
                  {(club?.platformFeeBps ?? 0) > 0
                    ? <>{((club!.platformFeeBps as number) / 100).toFixed(2)}% per transaction — helps cover the app, hosting, and email infrastructure.</>
                    : <>0% — none for this club.</>
                  }
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  if (!clubId) {
                    alert("Couldn't find your club. Your user doc isn't linked to a clubId — set it in Firestore (users/<uid>.clubId) or join a team first.");
                    return;
                  }
                  try {
                    const NOTIFY_URL = process.env.REACT_APP_NOTIFY_URL;
                    if (!NOTIFY_URL) {
                      alert('Worker URL not configured (REACT_APP_NOTIFY_URL).');
                      return;
                    }
                    // returnTo=/club so after the Stripe round-trip
                    // the top-level handler auto-flips back to this
                    // Payments tab (see ClubOverview OAuth effect).
                    const url = `${NOTIFY_URL}/stripe/connect/start?clubId=${encodeURIComponent(clubId)}&returnTo=${encodeURIComponent('/club')}`;
                    const r = await fetch(url);
                    const data: any = await r.json().catch(() => ({}));
                    if (r.ok && data?.url) {
                      window.location.assign(data.url);
                      return;
                    }
                    if (data?.error === 'stripe-connect-not-configured') {
                      alert('Payments isn\'t configured on this environment yet. Contact patrick.gill@goalkickr.com.');
                      return;
                    }
                    alert(`Connect start failed (${r.status}): ${data?.error || 'unknown error'}\n\nWorker URL: ${url}`);
                  } catch (err: any) {
                    alert(`Network error reaching the worker: ${err?.message || err}\n\nThis usually means REACT_APP_NOTIFY_URL is wrong or the worker isn't reachable from this device.`);
                  }
                }}
                disabled={!clubId}
                className="px-4 py-2 rounded-lg bg-violet-600 hover:bg-violet-500/150 disabled:opacity-50 text-white text-sm font-bold"
              >
                {clubId ? 'Turn on payments' : 'Resolving club…'}
              </button>
            </>
          ) : (
            <div className="space-y-2 text-sm text-ink-primary/85">
              <div className="flex items-center justify-between">
                <span>Payments account ID</span>
                <code className="text-[11px] text-ink-primary/50">{club.stripeAccountId}</code>
              </div>
              <div className="flex items-center justify-between">
                <span>Charges enabled</span>
                <span className={chargesEnabled ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>
                  {chargesEnabled ? 'Yes' : 'Pending KYC'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span>Payouts enabled</span>
                <span className={club.stripePayoutsEnabled ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>
                  {club.stripePayoutsEnabled ? 'Yes' : 'Pending'}
                </span>
              </div>
              {/* Read-only platform fee disclosure for the club.
                  Settable only by the platform owner at /platform/clubs
                  — surfaced here so the club always knows their rate.
                  Audit note (2026-10-21 M8): when the fee is 0 we
                  render "Service fee" + "waived" so a sales demo
                  doesn't invite the "wait, so you can raise this?"
                  question. The row only disappears entirely when
                  there's no fee doc, not when it's zero. */}
              <div className="flex items-center justify-between pt-2 mt-1 border-t border-line-default/5">
                <span>Service fee</span>
                <span className="font-bold text-ink-primary">
                  {!club.platformFeeBps
                    ? 'Waived'
                    : `${((club.platformFeeBps) / 100).toFixed(2)}%`}
                </span>
              </div>
              <p className="text-[10px] text-ink-primary/50">
                Plus the standard 2.9% + 30¢ card-processing fee per transaction.
              </p>
              <div className="pt-3 mt-2 border-t border-line-default/5">
                <button
                  type="button"
                  onClick={async () => {
                    if (!clubId) return;
                    const confirm = window.confirm(
                      `Turn off payments for this club?\n\nThis stops new payments from working until you reconnect. Past transactions and refund history are NOT affected.`
                    );
                    if (!confirm) return;
                    try {
                      const { workerFetch, hasWorkerConfig } = await import('../utils/workerFetch');
                      if (!hasWorkerConfig()) { alert('Worker not configured.'); return; }
                      const r = await workerFetch('/stripe/connect/disconnect', {
                        method: 'POST',
                        body: JSON.stringify({ clubId }),
                      });
                      const data: any = await r.json().catch(() => ({}));
                      if (!r.ok) {
                        alert(data?.error || 'Disconnect failed.');
                        return;
                      }
                      // Refresh the club doc so the UI flips back to
                      // "Not connected" state.
                      const { doc, getDoc } = await import('firebase/firestore');
                      const { db } = await import('../utils/firebase');
                      const snap = await getDoc(doc(db, 'clubs', clubId));
                      if (snap.exists()) setClub({ id: snap.id, ...(snap.data() as any) });
                    } catch (err: any) {
                      alert(err?.message || 'Network error.');
                    }
                  }}
                  className="text-[10px] font-extrabold tracking-widest uppercase text-rose-300 hover:text-rose-900"
                >
                  Turn off payments
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Invoices list — hidden entirely until invoice creation lands.
          Previous shape rendered an empty card with a "+ Create" button
          that always alerted "Available once payments are turned on."
          even when charges were already enabled. Audit note B3: the
          button lied; removing both the button and the card so clubs
          don't form expectations around a feature that doesn't exist
          yet. Re-add when the worker can actually mint Checkout
          Sessions for ad-hoc invoices. */}
    </div>
  );
};

// Setup checklist shown at the top of /club. Hidden once all items
// are complete OR the admin manually dismisses (per-club localStorage
// key so each club gets its own checklist state). Drives a fresh
// admin from "just signed up" to "club is usable" without having to
// hunt through the rest of the page.
const ClubSetupChecklist: React.FC<{
  club: any | null;
  teams: any[];
  users: any[];
  navigate: (path: string) => void;
}> = ({ club, teams, users, navigate }) => {
  const dismissKey = club?.id ? `gk_club_checklist_dismissed_${club.id}` : null;
  const [dismissed, setDismissed] = React.useState<boolean>(() => {
    if (!dismissKey) return false;
    try { return localStorage.getItem(dismissKey) === '1'; } catch { return false; }
  });
  React.useEffect(() => {
    if (!dismissKey) return;
    try { setDismissed(localStorage.getItem(dismissKey) === '1'); } catch { /* ignore */ }
  }, [dismissKey]);

  if (!club) return null;

  // Each item is "done" when the underlying state is set up. The
  // checklist hides automatically once every item is true, even if
  // the admin never tapped dismiss.
  const ownerUid = club.ownerUid;
  const adminUids: string[] = Array.isArray(club.adminUids) ? club.adminUids : [];
  const otherAdmins = adminUids.filter((uid) => uid !== ownerUid);
  // "Has a coach" — any coach user attached to a team in this club
  // beyond the owner themselves. Skips solo owners who haven't
  // brought anyone else in yet.
  const teamCoachIds = new Set<string>();
  for (const t of teams) {
    if (t.headCoachId && t.headCoachId !== ownerUid) teamCoachIds.add(t.headCoachId);
    for (const c of (Array.isArray(t.coachIds) ? t.coachIds : [])) {
      if (c !== ownerUid) teamCoachIds.add(c);
    }
  }

  const items = [
    {
      key: 'team',
      done: teams.length > 0,
      label: 'Add your first team',
      hint: teams.length === 0 ? 'Spin up a team so coaches have somewhere to land.' : `${teams.length} team${teams.length === 1 ? '' : 's'} in this club.`,
      go: () => navigate('/teams'),
    },
    {
      key: 'coach',
      done: teamCoachIds.size > 0,
      label: 'Invite a head coach',
      hint: teamCoachIds.size === 0 ? 'Send the invite link from any team page so a coach can take over.' : `${teamCoachIds.size} coach${teamCoachIds.size === 1 ? '' : 'es'} attached.`,
      go: () => navigate('/people'),
    },
    {
      key: 'admin',
      done: otherAdmins.length > 0,
      label: 'Add a co-admin',
      hint: otherAdmins.length === 0 ? 'Treasurer, registrar, or director — grant scoped club access.' : `${otherAdmins.length} co-admin${otherAdmins.length === 1 ? '' : 's'}.`,
      go: () => navigate('/club/admins'),
    },
    {
      key: 'stripe',
      done: !!club.stripeAccountId,
      label: 'Connect Stripe for payments',
      hint: club.stripeAccountId ? 'Stripe connected.' : 'Required to collect dues, tournament fees, and merch.',
      go: () => navigate('/club?tab=payments'),
    },
    {
      key: 'branding',
      done: !!(club.brandColor || club.logoUrl),
      label: 'Customize your branding',
      hint: (club.brandColor || club.logoUrl) ? 'Logo or color set.' : 'Logo + accent color show up across every team in the club.',
      go: () => navigate('/club/branding'),
    },
  ];

  const doneCount = items.filter((i) => i.done).length;
  // Auto-hide once every item is checked (don't make the admin tap
  // dismiss in that case — silence is the reward). Manual dismiss
  // covers the case where they don't care about Stripe yet.
  if (doneCount === items.length) return null;
  if (dismissed) return null;

  return (
    <div className="bg-gradient-to-br from-brand-primary/15 to-surface-elevated border border-brand-primary/30 rounded-2xl p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3 mb-3">
        <div>
          <p className="text-[10px] font-extrabold tracking-widest uppercase text-brand-primary-soft mb-1">Welcome to {club.name || 'your club'}</p>
          <h2 className="text-ink-primary text-lg font-black leading-tight">Set up your club</h2>
          <p className="text-ink-primary/55 text-xs mt-1">{doneCount} of {items.length} done. Knock these out and you&apos;re ready to invite families.</p>
        </div>
        <button
          type="button"
          onClick={() => {
            setDismissed(true);
            try { if (dismissKey) localStorage.setItem(dismissKey, '1'); } catch { /* ignore */ }
          }}
          className="text-ink-primary/40 hover:text-ink-primary/85 text-xs font-bold tracking-wide"
        >
          Dismiss
        </button>
      </div>
      <ul className="space-y-2">
        {items.map((item) => (
          <li key={item.key}>
            <button
              type="button"
              onClick={item.go}
              className="w-full flex items-start gap-3 text-left bg-surface-base/50 hover:bg-surface-base ring-1 ring-line-default/5 hover:ring-brand-primary/30 rounded-xl p-3 transition-colors group"
            >
              <span className={`flex-shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center mt-0.5 ${item.done ? 'bg-emerald-500 border-emerald-500' : 'border-line-default/25'}`}>
                {item.done && (
                  <svg className="w-3 h-3 text-white" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                )}
              </span>
              <div className="flex-1 min-w-0">
                <p className={`font-bold text-sm ${item.done ? 'text-ink-primary/55 line-through' : 'text-ink-primary'}`}>{item.label}</p>
                <p className="text-ink-primary/45 text-xs mt-0.5">{item.hint}</p>
              </div>
              <svg className={`w-4 h-4 mt-1 flex-shrink-0 ${item.done ? 'text-ink-primary/20' : 'text-ink-primary/40 group-hover:text-brand-primary'}`} fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};

// Multi-club picker. Only renders when the signed-in admin belongs to
// 2+ clubs. Audit M6: before this shipped every admin page silently
// locked to clubIds[0] and a director with multiple clubs could not
// switch between them. Setter writes to localStorage via useClubId and
// broadcasts a same-tab custom event so every mounted useClubId reader
// (Reports / AdminCockpit / SeasonWizard / Tryouts / Helpdesk / etc.)
// re-renders with the new scope.
const ClubPickerBar: React.FC = () => {
  const { clubId, availableClubIds, setActiveClubId } = useClubId();
  const [names, setNames] = useState<Record<string, string>>({});

  useEffect(() => {
    if (availableClubIds.length < 2) return;
    let cancelled = false;
    (async () => {
      try {
        const entries: Array<[string, string]> = [];
        for (const id of availableClubIds) {
          const snap = await getDoc(doc(db, 'clubs', id));
          if (snap.exists()) entries.push([id, (snap.data() as any)?.name || id]);
          else entries.push([id, id]);
        }
        if (!cancelled) setNames(Object.fromEntries(entries));
      } catch (err) {
        console.warn('[club-picker] name resolve failed', err);
      }
    })();
    return () => { cancelled = true; };
  }, [availableClubIds]);

  if (availableClubIds.length < 2) return null;

  return (
    <div className="bg-surface-elevated rounded-xl ring-1 ring-line-default/10 px-3 py-2 flex items-center gap-2">
      <span className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/55 shrink-0">Active club</span>
      <select
        value={clubId || ''}
        onChange={(e) => setActiveClubId(e.target.value)}
        className="flex-1 bg-surface-base ring-1 ring-line-default/10 rounded-md px-2 py-1.5 text-sm text-ink-primary"
      >
        {availableClubIds.map((id) => (
          <option key={id} value={id}>{names[id] || id}</option>
        ))}
      </select>
    </div>
  );
};

export default ClubOverview;
