import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { collection, query, where, getDocs, doc, getDoc, Timestamp } from 'firebase/firestore';
import { db } from '../utils/firebase';
import { Team } from '../types';
import { useAuth } from '../hooks/useAuth';

/**
 * Walk a raw team doc's known nested config objects and coerce any
 * Firestore Timestamp fields to Dates. Passthrough spread pulls
 * these objects verbatim; without coercion any consumer that reads
 * e.g. `team.xpConfig.enabledAt.getTime()` (Date API) gets a
 * Timestamp-shaped object and either NaNs or throws.
 *
 * Only touches the top-level config shapes we actually use — avoids
 * a costly deep walk of the whole doc every hydration.
 */
function coerceTeamTimestamps(t: any): any {
  const walk = (obj: any) => {
    if (!obj || typeof obj !== 'object') return obj;
    const out: any = {};
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (v instanceof Timestamp) out[k] = v.toDate();
      else if (v && typeof v.toDate === 'function') { try { out[k] = v.toDate(); } catch { out[k] = v; } }
      else out[k] = v;
    }
    return out;
  };
  const patched = { ...t };
  if (t.xpConfig) patched.xpConfig = walk(t.xpConfig);
  if (t.streakConfig) patched.streakConfig = walk(t.streakConfig);
  if (t.wallDigestConfig) patched.wallDigestConfig = walk(t.wallDigestConfig);
  if (t.emailDigestConfig) patched.emailDigestConfig = walk(t.emailDigestConfig);
  return patched;
}

interface TeamContextType {
  /** Active teams visible everywhere (switcher, dashboards, routes).
   *  Archived teams are NOT here — see archivedTeams. Patrick
   *  2026-12-02: 'archive should keep stats for player, but not be
   *  accessible to parent or seen. maybe a club admin should be able
   *  to go back into an archived team for data purposes.' */
  teams: Team[];
  /** Archived teams. Empty for anyone who isn't a club admin — parents
   *  and players shouldn't see the ghost of a team that was archived.
   *  Club admins get the full list so they can restore / read stats
   *  via the AdminTeams page. The main selector ignores this list;
   *  only admin surfaces consume it. */
  archivedTeams: Team[];
  selectedTeamId: string;
  selectedTeam: Team | null;
  setSelectedTeamId: (teamId: string) => void;
  refreshTeams: () => Promise<void>;
  loading: boolean;
}

const TeamContext = createContext<TeamContextType | undefined>(undefined);

export const useTeam = () => {
  const context = useContext(TeamContext);
  if (!context) {
    throw new Error('useTeam must be used within a TeamProvider');
  }
  return context;
};

export const TeamProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { userData } = useAuth();
  const [teams, setTeams] = useState<Team[]>([]);
  const [archivedTeams, setArchivedTeams] = useState<Team[]>([]);
  const [selectedTeamId, setSelectedTeamIdState] = useState<string>('');
  const [selectedTeam, setSelectedTeam] = useState<Team | null>(null);
  const [loading, setLoading] = useState(true);

  // Ref-mirror of userData so loadTeams doesn't need userData in its
  // useCallback deps. Without this, every AuthContext live snapshot
  // (widget token bump, cert toggle, name edit, pinnedChats update)
  // handed us a fresh userData ref → loadTeams got a new function
  // ref → the memoized `value` object below got a new ref → every
  // useTeam() consumer re-rendered. Cascade defeated: loadTeams is
  // stable, always reads the latest userData at call-time, and the
  // reload-on-primitive-change effect below still fires when the
  // fields that actually justify a refetch change.
  const userDataRef = useRef(userData);
  useEffect(() => { userDataRef.current = userData; }, [userData]);

  const loadTeams = useCallback(async () => {
    const userData = userDataRef.current;
    if (!userData) {
      setTeams([]);
      setLoading(false);
      return;
    }

    try {
      setLoading(true);

      const teamDocs: Team[] = [];
      const userTeamIds = userData.teamIds?.length ? userData.teamIds : [userData.teamId];

      // Multi-tenancy fix (2026-06-23): the previous isClubAdmin
      // branch fetched EVERY team doc in the database with no
      // clubId filter. Patrick: "I created a team under a different
      // email for testing... that team is now in my dropdown list."
      // For SaaS multi-tenant, a club admin should only see teams
      // in clubs they're an admin of — never cross-club.
      //
      // If the user's doc has a clubIds[] array, fan out one query
      // per club (where clubId == X) and union the results. With no
      // clubIds set on the user, fall back to the user's own
      // teamIds[] only (the non-admin path below).
      const userClubIds: string[] = Array.isArray((userData as any).clubIds)
        ? (userData as any).clubIds
        : (userData as any).clubId ? [(userData as any).clubId] : [];
      const isAdmin = !!(userData as any).isClubAdmin;

      if (isAdmin && userClubIds.length > 0) {
        try {
          // Firestore in-query supports up to 30 values, plenty for
          // any one user's club admin scope.
          const clubSnaps = await getDocs(query(
            collection(db, 'teams'),
            where('clubId', 'in', userClubIds.slice(0, 30)),
          ));
          const seen = new Set<string>();
          clubSnaps.forEach((docSnap) => {
            const data = docSnap.data() as any;
            // Passthrough spread so every field on the team doc lands
            // on the projected object without needing a whitelist edit
            // per new field. This trap silently no-op'd audienceType
            // (2026-07-09) and xpConfig (2026-07-10) — same class of
            // bug will keep firing on every new team-level setting we
            // add unless the spread stays. Coerced fields override:
            // Timestamp → Date, default fallbacks, boolean normalization.
            teamDocs.push({
              ...data,
              id: docSnap.id,
              name: data.name || 'My Team',
              description: data.description || '',
              coachIds: data.coachIds || [],
              assistantCoachIds: data.assistantCoachIds || [],
              playerIds: data.playerIds || [],
              parentIds: data.parentIds || [],
              season: data.season || '',
              ageGroup: data.ageGroup || '',
              isActive: data.isActive !== false,
              archivedAt: data.archivedAt?.toDate?.() || undefined,
              isDemo: data.isDemo === true,
              notificationsDisabled: data.notificationsDisabled === true,
              createdAt: data.createdAt?.toDate?.() || new Date(),
              updatedAt: data.updatedAt?.toDate?.() || undefined,
            });
            seen.add(docSnap.id);
          });
          // 2026-10-25 fix: ALSO include teams the user is directly
          // on but which live in clubs they DON'T admin. Patrick:
          // "I was writing a post on the indoor team... I can no
          // longer switch at the top... when I got to club and teams,
          // I see them all there." Admin-branch previously only
          // returned teams by clubId, so Patrick's Indoor (adult team
          // run by someone else's club) and Liverpool (ditto) fell
          // out of the switcher the moment his isClubAdmin flipped
          // on. Union the user's own teamIds in on top.
          const extraTeamIds = (userTeamIds || []).filter((id) => id && !seen.has(id));
          for (const tid of extraTeamIds) {
            try {
              const tSnap = await getDoc(doc(db, 'teams', tid));
              if (!tSnap.exists()) continue;
              const data = tSnap.data() as any;
              teamDocs.push({
                ...data,
                id: tSnap.id,
                name: data.name || 'My Team',
                description: data.description || '',
                coachIds: data.coachIds || [],
                assistantCoachIds: data.assistantCoachIds || [],
                playerIds: data.playerIds || [],
                parentIds: data.parentIds || [],
                season: data.season || '',
                ageGroup: data.ageGroup || '',
                isActive: data.isActive !== false,
                archivedAt: data.archivedAt?.toDate?.() || undefined,
                isDemo: data.isDemo === true,
                notificationsDisabled: data.notificationsDisabled === true,
                createdAt: data.createdAt?.toDate?.() || new Date(),
                updatedAt: data.updatedAt?.toDate?.() || undefined,
              });
              seen.add(tSnap.id);
            } catch (err) {
              console.warn(`[teams] side-team load failed ${tid}`, err);
            }
          }
          for (let i = 0; i < teamDocs.length; i++) teamDocs[i] = coerceTeamTimestamps(teamDocs[i]) as Team;
        } catch (err) {
          console.error('Error loading club teams for admin:', err);
        }
        // Split active (publishable everywhere) from archived (admin-only
        // surfaces). Patrick 2026-12-02: 'archive should keep stats for
        // player, but not be accessible to parent or seen.' Club admins
        // still need archived teams reachable so they can pull stats or
        // restore — but they're carried in a separate field, not mixed
        // into `teams`, so the switcher and dashboards don't need to
        // know they exist.
        teamDocs.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        const activeTeamDocs = teamDocs.filter((t) => t.isActive !== false);
        const archivedTeamDocs = teamDocs.filter((t) => t.isActive === false);
        setTeams(activeTeamDocs);
        setArchivedTeams(archivedTeamDocs);
        const activeIds = activeTeamDocs.map((t) => t.id);
        if (!selectedTeamId || !activeIds.includes(selectedTeamId)) {
          const stored = localStorage.getItem('selectedTeamId');
          if (stored && activeIds.includes(stored)) {
            setSelectedTeamIdState(stored);
          } else {
            const own = userTeamIds.find((id) => activeIds.includes(id));
            setSelectedTeamIdState(own || activeIds[0] || '');
          }
        }
        return;
      }
      // If isClubAdmin but no clubIds on the user doc, fall through
      // to the personal teamIds path below. Better to show too few
      // teams than too many across clubs.

      // Non-admin: original behavior — fetch one team doc per teamId.
      for (const teamId of userTeamIds) {
        if (!teamId) continue;
        try {
          const teamDoc = await getDoc(doc(db, 'teams', teamId));
          if (teamDoc.exists()) {
            const data = teamDoc.data() as any;
            // Passthrough spread so every field on the team doc lands
            // on the projected object without needing a whitelist edit
            // per new field. See club-admin path above for the full
            // rationale — this is the mirror.
            teamDocs.push({
              ...data,
              id: teamDoc.id,
              name: data.name || 'My Team',
              description: data.description || '',
              coachIds: data.coachIds || [],
              assistantCoachIds: data.assistantCoachIds || [],
              playerIds: data.playerIds || [],
              parentIds: data.parentIds || [],
              season: data.season || '',
              ageGroup: data.ageGroup || '',
              isActive: data.isActive !== false,
              archivedAt: data.archivedAt?.toDate?.() || undefined,
              isDemo: data.isDemo === true,
              notificationsDisabled: data.notificationsDisabled === true,
              createdAt: data.createdAt?.toDate?.() || new Date(),
              updatedAt: data.updatedAt?.toDate?.() || undefined,
            });
          } else {
            // Team doc doesn't exist yet — create a placeholder entry
            teamDocs.push({
              id: teamId,
              name: 'My Team',
              description: '',
              coachIds: userData.role === 'coach' ? [userData.uid] : [],
              playerIds: [],
              parentIds: userData.role === 'parent' ? [userData.uid] : [],
              season: '',
              ageGroup: '',
              createdAt: new Date(),
            });
          }
        } catch (err) {
          console.error(`Error loading team ${teamId}:`, err);
        }
      }

      // Non-admin split:
      //   - Parents/players (not on coachIds) never see archived teams.
      //   - Coaches of an archived team still see it in the archived
      //     list so they can restore it from /teams. Patrick's rule
      //     ("not accessible to parent or seen") is scoped to parents
      //     and players; locking a solo coach out of their own retired
      //     roster would strand them.
      for (let i = 0; i < teamDocs.length; i++) teamDocs[i] = coerceTeamTimestamps(teamDocs[i]) as Team;
      teamDocs.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      const uid = (userData as any)?.uid;
      const activeTeamDocs = teamDocs.filter((t) => t.isActive !== false);
      const archivedForCoach = teamDocs.filter((t) => {
        if (t.isActive !== false) return false;
        const coachIds: string[] = Array.isArray(t.coachIds) ? t.coachIds : [];
        const managerIds: string[] = Array.isArray((t as any).managerIds) ? (t as any).managerIds : [];
        const asstIds: string[] = Array.isArray(t.assistantCoachIds) ? t.assistantCoachIds : [];
        return !!uid && (coachIds.includes(uid) || managerIds.includes(uid) || asstIds.includes(uid));
      });
      setTeams(activeTeamDocs);
      setArchivedTeams(archivedForCoach);
      const activeIds = activeTeamDocs.map((t) => t.id);

      if (!selectedTeamId || !activeIds.includes(selectedTeamId)) {
        const stored = localStorage.getItem('selectedTeamId');
        if (stored && activeIds.includes(stored)) {
          setSelectedTeamIdState(stored);
        } else if (activeIds.length > 0) {
          setSelectedTeamIdState(activeIds[0]);
        } else {
          setSelectedTeamIdState('');
        }
      }
    } catch (error) {
      console.error('Error loading teams:', error);
    } finally {
      setLoading(false);
    }
    // Only selectedTeamId belongs in deps — userData is read via ref
    // at call time (see userDataRef above). This keeps loadTeams's
    // identity stable across the noisy AuthContext user-doc snapshot
    // stream, which is the whole point of the cascade fix.
  }, [selectedTeamId]);

  useEffect(() => {
    loadTeams();
    // Include isClubAdmin so the team list reloads (now all-teams or
    // just-my-teams) the moment the flag flips, not just on next sign-in.
  }, [userData?.uid, userData?.teamId, userData?.teamIds?.length, (userData as any)?.isClubAdmin]);

  // Update selected team when selectedTeamId changes
  useEffect(() => {
    if (selectedTeamId) {
      const team = teams.find(t => t.id === selectedTeamId) || null;
      setSelectedTeam(team);
      // Tag the current team on every Sentry error report so a bug
      // that only fires on one team's data is trivial to spot. Fire-
      // and-forget dynamic import so Sentry doesn't add bootstrap
      // weight when it's disabled (dev / missing DSN).
      (async () => {
        try {
          const { setSentryTeam } = await import('../utils/sentry');
          setSentryTeam(selectedTeamId, team?.name || null);
        } catch { /* non-fatal */ }
      })();
    } else {
      setSelectedTeam(null);
    }
  }, [selectedTeamId, teams]);

  const setSelectedTeamId = (teamId: string) => {
    setSelectedTeamIdState(teamId);
    localStorage.setItem('selectedTeamId', teamId);
  };

  // Memoize the context value so consumers only re-render when a
  // field they actually read changes. Without this, every provider
  // render (any teams/selectedTeamId/loading state churn — plus
  // every AuthContext user-doc snapshot that bubbles into loadTeams)
  // handed every useTeam() consumer a NEW object reference, which
  // React treats as "value changed" → force-rerender the entire
  // subtree. On /coach that cascade re-ran CoachCockpit, the whole
  // tile grid, CoachRecentMediaCard, CoachAccordionBar's isUserCoach
  // check, and Navigation on every unrelated user-doc write. This
  // is the single biggest source of the Dugout scroll-freeze.
  const value = useMemo<TeamContextType>(() => ({
    teams,
    archivedTeams,
    selectedTeamId,
    selectedTeam,
    setSelectedTeamId,
    refreshTeams: loadTeams,
    loading,
  }), [teams, archivedTeams, selectedTeamId, selectedTeam, loadTeams, loading]);

  return (
    <TeamContext.Provider value={value}>
      {children}
    </TeamContext.Provider>
  );
};
