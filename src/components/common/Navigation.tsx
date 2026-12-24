import React, { useState, useEffect, useMemo, useSyncExternalStore } from 'react';
import { VOCAB } from '../../vocab';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { SEARCHABLE_ACTIONS, filterActions, resolveRoute, type SearchCtx } from '../../utils/searchableActions';

// Subscribe to body class changes so React can re-render when TeamChat
// toggles `chat-conversation` (we want to fully unmount the bottom nav
// rather than rely on CSS specificity to hide it).
function useBodyClass(cls: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const obs = new MutationObserver(cb);
      obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      return () => obs.disconnect();
    },
    () => document.body.classList.contains(cls),
    () => false
  );
}
import { collection, query, where, getDocs, doc, getDoc } from 'firebase/firestore';
import { db } from '../../utils/firebase';
import { useAuth } from '../../hooks/useAuth';
// WallHeaderButton retired 2026-07-08 — Wall is a primary bottom tab.
import ProfileMenuSheet from './ProfileMenuSheet';
import NotificationsHeaderBar from './NotificationsHeaderBar';
import GlobalSearchSheet from './GlobalSearchSheet';
import { useTeam } from '../../contexts/TeamContext';
import { useSidebar } from '../../contexts/SidebarContext';
import { useClubStore } from '../../hooks/useClubStore';
import { isCoachOfTeam, isStaffOfTeam, isClubAdmin } from '../../utils/helpers';
import { useTheme } from '../../contexts/ThemeContext';
// Legacy InviteSystem import removed — invites now live on /people.
import AppIcon from './AppIcon';

const Navigation: React.FC = () => {
  const { userData, logout, deleteAccount } = useAuth();
  const { teams, archivedTeams, selectedTeamId, selectedTeam, setSelectedTeamId } = useTeam();
  const { hasStore } = useClubStore((selectedTeam as any)?.clubId || null);
  // Youth-only nav entries drop out for adult teams. Development
  // Pathway is the current offender; more may join as the adult
  // audience grows.
  const isAdultTeam = (selectedTeam as any)?.audienceType === 'adult';
  const { resolved: resolvedTheme } = useTheme();
  const location = useLocation();
  // isInviteOpen state removed with the legacy modal.
  const [isMoreOpen, setIsMoreOpen] = useState(false);
  const [isProfileSheetOpen, setIsProfileSheetOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [teamSwitcherOpen, setTeamSwitcherOpen] = useState(false);
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  // Recent-teams history for the switcher sheet. Universal QoL - any
  // user with 3+ teams (Patrick with 5+ youth + 1 adult; parents with
  // sibs on different teams; club admins with many) switches faster
  // when the last 3 land as one-tap chips at the top of the sheet
  // instead of scrolling through the alphabetized list. Persisted per
  // user in localStorage; capped at 3.
  const [recentTeamIds, setRecentTeamIds] = useState<string[]>([]);
  const RECENT_TEAMS_KEY = `gk.recentTeams.${(userData as any)?.uid || 'anon'}`;
  useEffect(() => {
    try {
      const raw = localStorage.getItem(RECENT_TEAMS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setRecentTeamIds(parsed.filter((x: any) => typeof x === 'string').slice(0, 3));
      }
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [(userData as any)?.uid]);
  useEffect(() => {
    if (!selectedTeamId) return;
    setRecentTeamIds((prev) => {
      const next = [selectedTeamId, ...prev.filter((id) => id !== selectedTeamId)].slice(0, 3);
      try { localStorage.setItem(RECENT_TEAMS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTeamId]);
  const { collapsed: sidebarCollapsed, toggle: toggleSidebar } = useSidebar();
  const [showDeleteAccount, setShowDeleteAccount] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [wordmarkFailed, setWordmarkFailed] = useState(false);
  const [moreSearch, setMoreSearch] = useState('');
  const navigate = useNavigate();

  useEffect(() => {
    setWordmarkFailed(false);
  }, [resolvedTheme]);

  const wordmarkSrc = resolvedTheme === 'light'
    ? '/images/logo-wordmark-light.png'
    : '/images/logo-wordmark.png';

  const handleDeleteAccount = async () => {
    if (deleteConfirmText.trim().toLowerCase() !== 'delete') {
      setDeleteError('Type DELETE to confirm.');
      return;
    }
    setDeletingAccount(true);
    setDeleteError(null);
    try {
      await deleteAccount();
      // user object cleared in context; ProtectedRoute will boot us to /auth.
    } catch (err: any) {
      setDeleteError(err?.message || 'Could not delete account. Please try again.');
    } finally {
      setDeletingAccount(false);
    }
  };

  // 2026-09-08: widened from isCoachOfTeam so team managers get the
  // Coach cockpit tab + related staff surfaces they were granted.
  // team_manager users live on team.managerIds, not team.coachIds -
  // the narrower gate silently hid Coach / Game Day / Practice Plan /
  // Drills / Player XP from them under More. isStaffOfTeam accepts
  // either. Feature-level per-permission gates still apply via
  // hasStaffPermission where they matter.
  const isUserCoach = isStaffOfTeam(userData, selectedTeam);
  const isUserClubAdmin = isClubAdmin(userData);
  // When inside a chat conversation, TeamChat sets body.chat-conversation.
  // We unmount the bottom tab bar entirely so the composer can dock at the
  // viewport edge without the tab bar rising with the keyboard.
  const inChatConversation = useBodyClass('chat-conversation');

  // Fetch every player linked to this user (parents of multi-kid
  // families have, well, multiple). We surface all of them in the More
  // sheet + Settings so a parent never has to "switch contexts" just
  // to see their second kid.
  const [linkedPlayers, setLinkedPlayers] = useState<Array<{ id: string; name: string; teamName?: string; teamId?: string }>>([]);
  useEffect(() => {
    if (!userData?.uid) { setLinkedPlayers([]); return; }
    (async () => {
      try {
        const q = query(
          collection(db, 'players'),
          where('parentIds', 'array-contains', userData.uid),
          where('isActive', '==', true)
        );
        const snap = await getDocs(q);
        // Dedup by document id — defensive. Only one Firestore doc
        // should ever appear per id, but Patrick was seeing duplicate
        // player tiles in the More sheet, so we lock it down here.
        const rawById = new Map<string, { id: string; name: string; teamId: any }>();
        for (const d of snap.docs) {
          if (rawById.has(d.id)) continue;
          rawById.set(d.id, {
            id: d.id,
            name: (d.data() as any).name || 'Player',
            teamId: (d.data() as any).teamId,
          });
        }
        const raws = Array.from(rawById.values());
        // Resolve team names so duplicate-name players (e.g. two
        // "Hunter Gill" docs from a re-registration) can be told
        // apart in the More sheet. Without this, parents see two
        // identical "Hunter" tiles and tap blind.
        const teamIds = Array.from(new Set(raws.map(r => r.teamId).filter(Boolean) as string[]));
        const teamNameById = new Map<string, string>();
        await Promise.all(teamIds.map(async (tid) => {
          try {
            // Direct doc read — was `where('__name__', '==', tid)`
            // which silently returns empty in the Firestore Web SDK,
            // so the team-name suffix never showed up.
            const tSnap = await getDoc(doc(db, 'teams', tid));
            if (tSnap.exists()) teamNameById.set(tid, (tSnap.data() as any).name || '');
          } catch { /* ignore */ }
        }));
        // Detect duplicate names — we'll suffix the team name only
        // when there's an ambiguity, so single-kid families don't
        // get noisy labels.
        const nameCounts = new Map<string, number>();
        for (const r of raws) nameCounts.set(r.name, (nameCounts.get(r.name) || 0) + 1);
        const rows = raws.map(r => ({
          id: r.id,
          name: r.name,
          teamName: (nameCounts.get(r.name) || 0) > 1 ? teamNameById.get(r.teamId || '') : undefined,
          teamId: r.teamId as string | undefined,
        }));
        setLinkedPlayers(rows);
      } catch (err) {
        console.error('Error fetching linked players:', err);
      }
    })();
  }, [userData?.uid]);
  // Scope the linked-player tiles to the currently-selected team so
  // Patrick (coach on Fire FC, adult player on Crushers) doesn't see
  // his son's Fire FC tile leaking into the Crushers More sheet.
  // Falls back to the full list only when no team is selected —
  // otherwise every switch would show a kid who isn't on this team.
  const linkedPlayersForTeam = useMemo(
    () => (selectedTeamId
      ? linkedPlayers.filter(p => !p.teamId || p.teamId === selectedTeamId)
      : linkedPlayers),
    [linkedPlayers, selectedTeamId],
  );
  const linkedPlayer = linkedPlayersForTeam[0] || null; // back-compat for old refs

  // Close more menu on route change
  useEffect(() => {
    setIsMoreOpen(false);
  }, [location.pathname]);

  // Clear search when the More sheet closes so the next open starts
  // on the section list, not stale results.
  useEffect(() => {
    if (!isMoreOpen) setMoreSearch('');
  }, [isMoreOpen]);

  // Build the search context once per relevant change. The registry's
  // visibleTo gates read from this object so parents never see coach
  // actions, non-admins never see club-admin actions, etc.
  const searchCtx: SearchCtx = useMemo(() => ({
    userData: (userData as any) || null,
    selectedTeam: (selectedTeam as any) || null,
    isCoachOfTeam: isStaffOfTeam(userData, selectedTeam),
    isClubAdmin: isClubAdmin(userData),
    isParentMode: (userData as any)?.role === 'parent',
    isAdultTeam,
    myPlayer: linkedPlayersForTeam[0] ? ({ id: linkedPlayersForTeam[0].id, name: linkedPlayersForTeam[0].name } as any) : null,
  }), [userData, selectedTeam, isAdultTeam, linkedPlayersForTeam]);

  const searchResults = useMemo(
    () => filterActions(SEARCHABLE_ACTIONS, moreSearch, searchCtx),
    [moreSearch, searchCtx],
  );
  const searchActive = moreSearch.trim().length > 0;

  const handleLogout = async () => {
    try {
      await logout();
    } catch (error) {
      console.error('Logout error:', error);
      alert("Sign-out failed. Please try again. You're still signed in.");
    }
  };

  // Bottom tab items for mobile. Active state is conveyed by color +
  // a slightly heavier stroke — no fill-swap (which caused the Media
  // icon to render as a solid blob because Lucide image paths have
  // interior shapes that disappear when filled).
  const bottomTabs: Array<{ name: string; path: string; icon: import('./AppIcon').AppIconName }> = [
    { name: 'Home', path: '/dashboard', icon: 'home' },
    { name: 'Events', path: '/calendar', icon: 'calendar' },
    // Team Wall lives in the middle — the thumb-sweet-spot on the
    // bottom bar. This is deliberate: it's the culture spine (game
    // recaps, POTM crowns, tagged clips, votes, coach news) and its
    // spatial position signals that.
    { name: 'Team Wall', path: '/wall', icon: 'news' },
    { name: 'Chat', path: '/chat', icon: 'chat' },
    { name: 'More', path: '#more', icon: 'menu' },
  ];

  // All app items for the sidebar and "More" sheet. `icon` is an
  // AppIcon name — kept consistent (single stroke weight, outline)
  // across nav and Settings to match the cleaner Ollie-style look.
  //
  // `description` is a one-liner shown under the name in the mobile
  // More sheet so users can discover what a feature does without
  // tapping in and hunting. Keep short (~50 chars) and audience-
  // neutral (universal: same copy works for youth families and
  // adult self-players unless the feature itself is role-specific).
  const allNavItems: Array<{ name: string; path: string; icon: any; group: 'main' | 'apps' | 'account'; description?: string }> = [
    { name: VOCAB.teamHq, path: '/dashboard', icon: 'home', group: 'main', description: 'Home for this team' },
    { name: VOCAB.squad, path: '/players', icon: 'players', group: 'main', description: 'Roster with profiles, stats, and photos' },
    // People directory is staff-only — parents don't see it surfaced
    // in the nav (and the page itself enforces the same guard).
    ...(isUserCoach || isUserClubAdmin
      ? [{ name: 'People', path: '/people', icon: 'phone' as const, group: 'main' as const, description: 'Roster + accounts in one directory' }]
      : []),
    { name: 'Media', path: '/player-media', icon: 'media', group: 'main', description: 'Clips, photos, and full games' },
    { name: 'Vote', path: '/player-of-match', icon: 'trophy', group: 'main', description: 'Player of the Match voting after games' },
    // Multi-kid: each linked player gets their own shortcut. Use full
    // name (not split) so two kids with the same first name still
    // disambiguate (rare but happens — siblings nicknames overlap).
    ...linkedPlayersForTeam.map(p => ({
      // When two linked players share a first name (the duplicate-
      // Hunter case), suffix the team name so each tile is
      // distinguishable. Single-kid families keep the clean name.
      name: p.teamName ? `${p.name.split(' ')[0]} · ${p.teamName}` : p.name.split(' ')[0],
      path: `/player/${p.id}`,
      icon: 'soccer' as const,
      group: 'main' as const,
    })),
    { name: 'Chat', path: '/chat', icon: 'chat', group: 'apps', description: 'Team threads and direct messages' },
    { name: 'Mentions', path: '/mentions', icon: 'highlight', group: 'apps', description: 'Messages where someone tagged you' },
    { name: 'Team Wall', path: '/wall', icon: 'news', group: 'apps', description: 'Goals, clips, and shoutouts' },
    // Team Store only shows when the active club has a storeUrl set.
    // Empty-state-as-nav-entry felt like clutter on clubs that don't
    // run a store. Patrick 2026-06-25.
    ...(hasStore ? [{ name: 'Team Store', path: '/store', icon: 'soccer' as const, group: 'apps' as const, description: 'Jerseys, warmups, team gear' }] : []),
    { name: 'Events', path: '/calendar', icon: 'calendar', group: 'apps', description: 'Games, practices, and RSVPs' },
    { name: 'Stats', path: '/stats', icon: 'stats', group: 'apps', description: 'Season and career numbers' },
    { name: 'Full Games', path: '/full-games', icon: 'film', group: 'apps', description: 'Watch or upload a whole match' },
    // Highlights (ReelKickr fullscreen reel) intentionally NOT in the
    // nav — reel is only accessible via the ReelKickr button on the
    // Media page, per Patrick 2026-07-26.
    { name: 'Attendance', path: '/attendance', icon: 'check', group: 'apps', description: 'Who was at each session' },
    { name: 'Volunteers', path: '/volunteers', icon: 'handshake', group: 'apps', description: 'Snack schedule, field setup, sign-ups' },
    { name: 'Directory', path: '/directory', icon: 'phone', group: 'apps', description: 'Contact info for teammates and families' },
    ...(isAdultTeam ? [] : [{ name: 'Development', path: '/development', icon: 'chart' as const, group: 'apps' as const, description: 'Training goals, streaks, and plans' }]),
    ...(isUserCoach ? [{ name: 'Game Day', path: `/game-day/quick_${Date.now()}`, icon: 'whistle' as const, group: 'apps' as const, description: 'Live-tap subs, minutes, goals during a match' }] : []),
    ...(isUserCoach ? [{ name: 'Practice Plan', path: '/practice-plan', icon: 'clipboard' as const, group: 'apps' as const, description: 'Build and share the session plan' }] : []),
    ...(isUserCoach ? [{ name: 'Surveys', path: '/surveys', icon: 'survey' as const, group: 'apps' as const, description: 'Ask the team a question, see answers' }] : []),
    ...(isUserCoach ? [{ name: 'Equipment', path: '/equipment', icon: 'check' as const, group: 'apps' as const, description: 'Track balls, bibs, and gear' }] : []),
    ...(isUserCoach ? [{ name: 'Drills', path: '/drills', icon: 'clipboard' as const, group: 'apps' as const, description: 'Library of practice drills' }] : []),
    // Regular coaches (not club admins) keep "Teams" as their direct
    // entry point to edit/create their own teams. Club admins reach the
    // same page from inside /club, so we hide this entry for them to
    // avoid two ways into the same flow.
    ...(isUserCoach && !isUserClubAdmin ? [{ name: 'Teams', path: '/teams', icon: 'wrench' as const, group: 'apps' as const, description: 'Create, edit, or archive teams' }] : []),
    // Coach cockpit — scaffold landing for coaches, mirror of /club
    // for admins. Patrick 2026-06-21: 'as a coach, I would love
    // options to manage my team from one page.' Visible to anyone
    // with the coach role (including coach+admin multi-role users).
    ...(isUserCoach ? [{ name: 'Coach', path: '/coach', icon: 'wrench' as const, group: 'apps' as const, description: 'One page for team management' }] : []),
    // Player XP settings — coach controls which XP sources fire for
    // their squad (master toggle + per-source Participation/Badges).
    ...(isUserCoach ? [{ name: 'Player XP', path: '/coach/xp', icon: 'trophy' as const, group: 'apps' as const, description: 'Turn XP and badges on or off per source' }] : []),
    // Club admin's single entry point for everything cross-team.
    ...(isUserClubAdmin ? [{ name: 'Club', path: '/club', icon: 'club' as const, group: 'apps' as const, description: 'Registrations, payments, teams' }] : []),
    // Consolidated 2026-07-08: single Support entry point routes
    // to /tickets. /helpdesk still mounted for direct URLs and
    // legacy tickets, but no nav or Settings link points at it.
    { name: 'Support', path: '/tickets', icon: 'help', group: 'account', description: 'Get help or report a bug' },
    { name: 'Settings', path: '/settings', icon: 'gear', group: 'account', description: 'Notifications, privacy, and account' },
  ];

  const mainItems = allNavItems.filter(i => i.group === 'main');
  const appItems = allNavItems.filter(i => i.group === 'apps');

  // The mobile "More" sheet groups everything NOT already in the bottom
  // tab bar into logical sections so a parent looking for "Stats" or a
  // coach looking for "Practice Plan" can find them by category, not
  // by scanning a wall of 16 tiles.
  const bottomTabPaths = new Set(['/dashboard', '/wall', '/calendar', '/chat', '#more']);
  const inSheet = (path: string) => !bottomTabPaths.has(path);
  // Lookup tolerates renames: a moreSections entry that uses an old
  // label (e.g. 'Players' after renaming to 'Squad') falls back to
  // matching the path so it doesn't silently drop out of the menu.
  // Patrick caught this when the vocab swagger rename made Players
  // vanish from More.
  const PATH_ALIASES: Record<string, string> = {
    'Players':   '/players',
    'Dashboard': '/dashboard',
    'Calendar':  '/calendar',
    'Vote':      '/player-of-match',
    'Stats':     '/stats',
    'Wall':      '/wall',
    'Team Wall': '/wall',
    'Sideline':  '/wall',      // legacy alias — surface was briefly named 'The Sideline'
  };
  const findItem = (name: string) => {
    const direct = allNavItems.find(i => i.name === name);
    if (direct) return direct;
    const aliasPath = PATH_ALIASES[name];
    if (aliasPath) return allNavItems.find(i => i.path === aliasPath);
    return undefined;
  };

  const moreSections: { label: string; items: typeof allNavItems }[] = [
    {
      label: 'Schedule',
      items: ['Events', 'Attendance']
        .map(findItem).filter(Boolean).filter((i: any) => inSheet(i.path)) as typeof allNavItems,
    },
    {
      label: 'Players & stats',
      items: [
        // Each linked kid gets their own entry — multi-kid families
        // see both, not just the first one Firestore returned.
        ...linkedPlayersForTeam.map(p => p.name.split(' ')[0]),
        VOCAB.squad, 'Vote', 'Stats', 'Development',
      ].map((n) => findItem(n as string)).filter(Boolean).filter((i: any) => inSheet(i.path)) as typeof allNavItems,
    },
    {
      // Media library is a lens into the same media that surfaces on
      // Wall (the primary media destination). Kept in More for the
      // 'give me the grid of everything, by kid' navigation intent.
      label: 'Media',
      items: ['Media', 'Full Games']
        .map(findItem).filter(Boolean).filter((i: any) => inSheet(i.path)) as typeof allNavItems,
    },
    {
      // Wall was promoted to a primary bottom tab 2026-07-08; remove
      // it from Communications so it doesn't appear twice.
      label: 'Communications',
      items: ['Surveys', 'Volunteers', 'Directory']
        .map(findItem).filter(Boolean).filter((i: any) => inSheet(i.path)) as typeof allNavItems,
    },
    {
      label: 'Team',
      items: ['Team Store']
        .map(findItem).filter(Boolean).filter((i: any) => inSheet(i.path)) as typeof allNavItems,
    },
    {
      // Renamed 'Coach tools' → 'Coach' so the new cockpit landing
      // entry can sit at the top of the section alongside the granular
      // tools beneath it. Patrick 2026-06-21 reported 'not seeing the
      // coach option' — the mobile More drawer renders moreSections
      // (hand-curated), not appItems, so adding to appItems alone was
      // insufficient. Including 'Coach' here surfaces it in the drawer.
      label: 'Coach',
      items: ['Coach', 'Game Day', 'Practice Plan', 'Drills', 'Equipment']
        .map(findItem).filter(Boolean).filter((i: any) => inSheet(i.path)) as typeof allNavItems,
    },
    {
      label: 'Admin',
      items: ['Teams', 'Club']
        .map(findItem).filter(Boolean).filter((i: any) => inSheet(i.path)) as typeof allNavItems,
    },
  ].filter(s => s.items.length > 0);

  const isActive = (path: string) => location.pathname === path;

  return (
    <>
      {/* ===== DESKTOP SIDEBAR ===== */}
      <aside className={`hidden lg:flex lg:flex-col lg:fixed lg:inset-y-0 z-40 transition-all duration-300 ${sidebarCollapsed ? 'lg:w-20' : 'lg:w-64'} bg-surface-base`}>
        {/* Logo + Collapse Toggle */}
        <div className="flex items-center justify-between px-4 pt-5 pb-3">
          <Link to="/dashboard" className="flex items-center space-x-3">
            <img loading="lazy" decoding="async" src="/images/logo.png" alt="GoalKickr" className="h-10 w-10 object-contain" />
            {!sidebarCollapsed && (
              <span className="text-ink-primary font-bold text-lg tracking-wide">GoalKickr</span>
            )}
          </Link>
          <button
            onClick={toggleSidebar}
            className="text-brand-primary-soft hover:text-ink-primary p-1 rounded-lg hover:bg-line-default/10 transition-colors"
          >
            <svg className={`w-5 h-5 transition-transform ${sidebarCollapsed ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
            </svg>
          </button>
        </div>

        {/* Team Selector — same active/archived split as mobile.
            `teams` is already active-only (TeamContext filter); the
            archived list is only populated for club admins, and even
            then is hidden behind the "Show archived" toggle. Parents
            and players never see archived entries here. */}
        {!sidebarCollapsed && (() => {
          const currentIsArchived = archivedTeams.some(t => t.id === selectedTeamId);
          const visibleTeams = (archivedExpanded || currentIsArchived)
            ? [...teams, ...archivedTeams]
            : teams;
          if (visibleTeams.length <= 1 && archivedTeams.length === 0) {
            return selectedTeam ? (
              <div className="px-4 pb-4">
                <div className="text-sm text-brand-primary-soft px-1">{selectedTeam.name}</div>
              </div>
            ) : null;
          }
          return (
            <div className="px-4 pb-4 space-y-1">
              <select
                value={selectedTeamId}
                onChange={e => setSelectedTeamId(e.target.value)}
                className="w-full text-sm bg-line-default/10 text-ink-primary border border-line-default/10 rounded-lg px-3 py-2 focus:ring-2 focus:ring-brand-primary-soft focus:border-transparent"
              >
                {visibleTeams.map(t => (
                  <option key={t.id} value={t.id} className="bg-surface-base text-ink-primary">
                    {(t as any).isActive === false ? `${t.name} (archived)` : t.name}
                  </option>
                ))}
              </select>
              {archivedTeams.length > 0 && !currentIsArchived && (
                <button
                  type="button"
                  onClick={() => setArchivedExpanded(v => !v)}
                  className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50 hover:text-ink-primary/80 px-1"
                >
                  {archivedExpanded ? 'Hide archived teams' : `Show ${archivedTeams.length} archived`}
                </button>
              )}
            </div>
          );
        })()}

        {/* Scrollable Nav */}
        <nav className="flex-1 overflow-y-auto px-3 space-y-1">
          {/* Main section */}
          {!sidebarCollapsed && (
            <div className="px-2 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-brand-primary">
              Main
            </div>
          )}
          {mainItems.map(item => (
            <Link
              key={item.path}
              to={item.path}
              title={sidebarCollapsed ? item.name : undefined}
              className={`flex items-center ${sidebarCollapsed ? 'justify-center' : ''} space-x-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-200 ${
                isActive(item.path)
                  ? 'bg-brand-primary/20 text-brand-primary-soft shadow-lg shadow-brand-primary/10'
                  : 'text-brand-primary-soft hover:bg-line-default/5 hover:text-ink-primary'
              }`}
            >
              <AppIcon name={item.icon as any} className="w-5 h-5 flex-shrink-0" strokeWidth={1.75} />
              {!sidebarCollapsed && <span>{item.name}</span>}
            </Link>
          ))}

          {/* Apps section */}
          {!sidebarCollapsed && (
            <div className="px-2 pt-5 pb-1 text-[11px] font-semibold uppercase tracking-wider text-brand-primary">
              Apps
            </div>
          )}
          {sidebarCollapsed && <div className="border-t border-line-default/10 my-3" />}
          {appItems.map(item => (
            <Link
              key={item.path}
              to={item.path}
              title={sidebarCollapsed ? item.name : undefined}
              className={`flex items-center ${sidebarCollapsed ? 'justify-center' : ''} space-x-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-200 ${
                isActive(item.path)
                  ? 'bg-brand-primary/20 text-brand-primary-soft shadow-lg shadow-brand-primary/10'
                  : 'text-brand-primary-soft hover:bg-line-default/5 hover:text-ink-primary'
              }`}
            >
              <AppIcon name={item.icon as any} className="w-5 h-5 flex-shrink-0" strokeWidth={1.75} />
              {!sidebarCollapsed && <span>{item.name}</span>}
            </Link>
          ))}
        </nav>

        {/* Invite + User at bottom */}
        <div className="p-3 border-t border-line-default/10 space-y-2">
          {isUserCoach && (
            <Link
              to="/people"
              className={`w-full flex items-center ${sidebarCollapsed ? 'justify-center' : ''} space-x-2 px-3 py-2.5 rounded-xl text-sm font-medium bg-brand-primary hover:bg-brand-primary-soft text-white transition-colors`}
              title="Add a player or invite someone"
            >
              <svg className="w-5 h-5 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 6v6m0 0v6m0-6h6m-6 0H6" />
              </svg>
              {!sidebarCollapsed && <span>Add / Invite</span>}
            </Link>
          )}
          <div className={`flex items-center ${sidebarCollapsed ? 'justify-center' : ''} space-x-3 px-3 py-2`}>
            <Link
              to="/settings"
              aria-label="Settings"
              className="h-9 w-9 rounded-full overflow-hidden bg-brand-primary-soft flex items-center justify-center text-ink-primary font-bold text-sm flex-shrink-0"
            >
              {userData?.photoURL ? (
                <img loading="lazy" decoding="async" src={userData.photoURL} alt="" className="w-full h-full object-cover" />
              ) : (
                userData?.name?.charAt(0).toUpperCase()
              )}
            </Link>
            {!sidebarCollapsed && (
              <div className="flex-1 min-w-0">
                <Link to="/settings" className="text-sm font-medium text-ink-primary truncate block hover:text-brand-primary-soft transition-colors">
                  {userData?.name}
                </Link>
                <div className="flex items-center gap-3 mt-0.5">
                  <Link to="/settings" className="text-xs text-brand-primary-soft hover:text-ink-primary transition-colors">
                    Settings
                  </Link>
                  <span className="text-ink-primary/45">·</span>
                  <button onClick={handleLogout} className="text-xs text-brand-primary-soft hover:text-red-400 transition-colors">
                    Sign out
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* ===== MOBILE TOP BAR ===== */}
      {/* No safe-top here on purpose: the native shell (Capacitor
          StatusBar.setOverlaysWebView({overlay:false}) on iOS +
          MainActivity inset padding on Android) already positions
          the WebView BELOW the system bar, so env(safe-area-inset-top)
          inside the WebView is 0 on iOS / unreliable on Android.
          Doubling it here produced a tall empty navy strip above
          the logo on Samsung tablets. */}
      {/* Mobile top header — solid fire-950. We tried frosted-blur
          (bleed-through over the hero photo on dashboard) but on
          other tabs (chat, etc) where there's no photo behind it,
          the blur over the page bg reads as washed-out grey, which
          Patrick called out. Solid navy bleeds into the dark hero
          photos naturally AND looks correct on every other tab. */}
      {/* On the dashboard, the chrome blends into the stadium hero
          photo instead of stamping a solid dark band on top of it.
          Patrick: "after login it looks like the app is incomplete
          because it is so dark on top. bleed the soccer photo up."
          Other pages keep the solid bg so chat / wall / events
          still have a defined chrome edge. */}
      {/* Flat charcoal-800 chrome on every route. The next-event
          photo no longer lives behind the chrome — it's the bg of
          the NextEventPoster card BELOW the chrome — so there's no
          "let the photo bleed through" tension. Chrome reads as
          iOS chrome, end of debate. */}
      <header className="lg:hidden fixed top-0 inset-x-0 z-40 safe-top bg-surface-input">
        {/* Inline paddingRight (not the .safe-right utility) because
            this row is inside a POSITION:FIXED header — body-level
            padding-right (applied when ios-side-pill is on for iPhone
            Fold cover / iPhone Duo) doesn't push fixed descendants, and
            the .safe-right utility is nulled when body padding is
            active to avoid double-padding flow children. Reading the
            CSS var directly keeps the icons clear of iOS's vertical
            status pill on foldables, and is a no-op on every regular
            iPhone where --gk-safe-right resolves to 0. */}
        <div
          className="flex items-center gap-2 pl-3 h-14 bg-surface-input"
          style={{ paddingRight: 'max(0.75rem, var(--gk-safe-right))' }}
        >
          {/* Brand — use only checked-in official art. A separate
              light-mode wordmark can be dropped in once the exported
              SVG/PNG contains visible paths/pixels. */}
          <Link to="/dashboard" className="shrink-0 inline-flex items-center" aria-label="GoalKickr home">
            <img loading="lazy" decoding="async"
              src={wordmarkFailed ? '/images/logo.png' : wordmarkSrc}
              alt="GoalKickr"
              className={wordmarkFailed ? 'h-8 w-8 object-contain' : 'h-7 w-auto max-w-[150px] object-contain'}
              onError={() => setWordmarkFailed(true)}
            />
          </Link>

          {/* Team switcher — compact text-only chip pinned next to
              the wordmark. Was previously flex-1 which made the chip
              fill the entire center of the nav like an oversized
              pill; the trigger felt bigger than the dropdown it
              opened. Now it's a content-sized chevron-only affordance
              that reads as "(currently on) U10 Boys" without claiming
              the whole header. The vertical divider in front
              separates brand from team context. */}
          {selectedTeam && (
            <>
              <span className="h-5 w-px bg-line-default/15 shrink-0" aria-hidden />
              {teams.length > 1 ? (
                <button
                  type="button"
                  onClick={() => setTeamSwitcherOpen(true)}
                  className="min-w-0 inline-flex items-center gap-1 text-ink-primary/85 hover:text-ink-primary transition"
                  aria-label="Switch team"
                >
                  <span className="font-semibold text-sm truncate max-w-[180px] sm:max-w-[260px]">{selectedTeam.name}</span>
                  <svg className="w-3 h-3 text-ink-primary/60 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
              ) : (
                <span className="min-w-0 font-semibold text-sm text-ink-primary/85 truncate max-w-[180px] sm:max-w-[260px]">{selectedTeam.name}</span>
              )}
            </>
          )}

          <div className="ml-auto shrink-0 flex items-center gap-2">
            {/* Global search — cross-surface find (players, events,
                wall) scoped to the currently-selected team. Chat
                search stays inside the Chat tab where results can
                deep-link to a specific message. */}
            {selectedTeamId && (
              <button
                type="button"
                onClick={() => setIsSearchOpen(true)}
                aria-label="Search this team"
                className="h-8 w-8 rounded-full flex items-center justify-center text-ink-primary/70 hover:text-ink-primary hover:bg-line-default/10 transition"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                  <circle cx="11" cy="11" r="7" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </button>
            )}
            {/* Unified header notification bar (2026-07-09). Was two
                separate icons (chat + wall) with their own red dots;
                Patrick called that redundant with the surface tabs
                and asked for one compact strip that surfaces new
                activity across Events / Chats / Wall. The bar hides
                entirely when nothing is new — no phantom chrome. */}
            <NotificationsHeaderBar />
            <button
              type="button"
              onClick={() => setIsProfileSheetOpen(true)}
              aria-label="Profile menu"
              className="h-8 w-8 rounded-full overflow-hidden flex items-center justify-center text-ink-primary font-bold text-xs bg-brand-primary-soft ring-1 ring-line-default/20 hover:ring-line-default/40 transition"
            >
              {userData?.photoURL ? (
                <img loading="lazy" decoding="async" src={userData.photoURL} alt="" className="w-full h-full object-cover" />
              ) : (
                userData?.name?.charAt(0).toUpperCase()
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Team-switcher sheet — drops down from the top of the screen
          so it visually attaches to the chip in the nav that opens
          it. Was originally sliding up from the bottom, which felt
          disconnected from the tap target. */}
      {teamSwitcherOpen && (
        <div
          className="lg:hidden fixed inset-0 z-50 bg-black/55 flex items-start justify-center animate-fade-in"
          onClick={() => setTeamSwitcherOpen(false)}
        >
          <div
            className="bg-surface-elevated w-full rounded-b-2xl shadow-2xl overflow-hidden animate-sheet-down"
            style={{ paddingTop: 'env(safe-area-inset-top)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="bg-gradient-to-b from-surface-base to-surface-elevated px-4 py-3 flex items-center justify-between">
              <span className="w-12" aria-hidden />
              <div className="text-xs font-extrabold tracking-widest uppercase text-brand-primary-soft">Switch team</div>
              <button
                type="button"
                onClick={() => setTeamSwitcherOpen(false)}
                className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/60 hover:text-ink-primary"
              >
                Close
              </button>
            </div>
            {(() => {
              const activeTeams = teams;
              const currentIsArchived = archivedTeams.some(t => t.id === selectedTeamId);
              const showArchived = archivedExpanded || !!currentIsArchived;
              const renderRow = (t: typeof teams[number], archived: boolean) => {
                const isCurrent = t.id === selectedTeamId;
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedTeamId(t.id);
                        setTeamSwitcherOpen(false);
                      }}
                      className={`w-full flex items-center justify-between gap-3 px-4 py-3.5 text-left hover:bg-line-default/5 active:bg-line-default/10 transition-colors ${
                        isCurrent ? 'bg-brand-primary/10' : ''
                      } ${archived && !isCurrent ? 'opacity-55' : ''}`}
                    >
                      <span className={`text-[15px] font-bold truncate flex items-center gap-2 ${isCurrent ? 'text-brand-primary-soft' : 'text-ink-primary'}`}>
                        {t.name}
                        {archived && (
                          <span className="text-[9px] font-extrabold tracking-widest uppercase px-1.5 py-0.5 rounded bg-line-default/[0.08] text-ink-primary/55 ring-1 ring-line-default/10">Archived</span>
                        )}
                      </span>
                      {isCurrent && (
                        <svg className="w-5 h-5 text-brand-primary-soft shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      )}
                    </button>
                  </li>
                );
              };
              // Recent chips row — top of the sheet, one-tap switch
              // for the last 3 teams the user opened. Only surfaces
              // when the user has more than 3 total teams (below that,
              // the full list is already fast); excludes the current
              // team (no self-swap tap); falls back gracefully if a
              // stored recent id no longer resolves to an active team.
              const recentChipTeams = activeTeams.length > 3
                ? recentTeamIds
                    .filter((id) => id !== selectedTeamId)
                    .map((id) => activeTeams.find((t) => t.id === id))
                    .filter(Boolean)
                    .slice(0, 3) as typeof teams
                : [];
              return (
                <div className="max-h-[60vh] overflow-y-auto">
                  {recentChipTeams.length > 0 && (
                    <div className="px-4 pt-3 pb-2 border-b border-line-default/5">
                      <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/45 mb-2">Recent</div>
                      <div className="flex flex-wrap gap-2">
                        {recentChipTeams.map((t) => (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => {
                              setSelectedTeamId(t.id);
                              setTeamSwitcherOpen(false);
                            }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-brand-primary/15 hover:bg-brand-primary/25 ring-1 ring-brand-primary-soft/40 text-ink-primary text-[12px] font-bold max-w-[220px] transition"
                          >
                            <span className="truncate">{t.name}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <ul className="divide-y divide-line-default/5">
                    {activeTeams.map(t => renderRow(t, false))}
                  </ul>
                  {archivedTeams.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setArchivedExpanded(v => !v)}
                        className="w-full flex items-center justify-between px-4 py-3 text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/50 hover:bg-line-default/5"
                      >
                        <span>
                          {archivedTeams.length === 1 ? '1 archived team' : `${archivedTeams.length} archived teams`}
                        </span>
                        <svg
                          className={`w-4 h-4 transition-transform ${showArchived ? 'rotate-180' : ''}`}
                          fill="none" stroke="currentColor" strokeWidth={2.5}
                          strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"
                        >
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                      </button>
                      {showArchived && (
                        <ul className="divide-y divide-line-default/5">
                          {archivedTeams.map(t => renderRow(t, true))}
                        </ul>
                      )}
                    </>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* ===== MOBILE BOTTOM TAB BAR ===== */}
      {!inChatConversation && (
      <nav
        className="lg:hidden fixed bottom-0 inset-x-0 z-50 bg-gradient-to-b from-surface-base to-surface-elevated border-t border-line-default/10"
        // paddingBottom: HALF the safe-area inset (not the full inset)
        //   so the tab icons sit close to the home indicator instead
        //   of floating above a tall empty strip. The home indicator
        //   lives OVER the tab bar on iOS, not inside it.
        // paddingRight: --gk-safe-right so on foldable iOS devices
        //   (iPhone Fold cover + iPhone Duo) the rightmost tab ("More")
        //   is pushed left of the vertical status pill. Fixed element,
        //   so body padding-right doesn't help it — needs inline.
        style={{
          paddingBottom: 'max(0px, calc(env(safe-area-inset-bottom) / 2))',
          paddingRight: 'var(--gk-safe-right)',
        }}
      >
        <div className="flex justify-around items-center h-11 max-w-md mx-auto">
          {bottomTabs.map(tab => {
            const active = tab.path === '#more' ? isMoreOpen : isActive(tab.path);
            if (tab.path === '#more') {
              return (
                <button
                  key={tab.name}
                  onClick={() => {
                    void import('../../utils/nativeShell').then(m => m.tapHaptic('light'));
                    setIsMoreOpen(!isMoreOpen);
                  }}
                  className={`flex flex-col items-center justify-center flex-1 h-full transition-colors ${
                    active ? 'text-brand-primary-soft' : 'text-ink-primary/45 hover:text-ink-primary/80'
                  }`}
                >
                  <AppIcon name={tab.icon} className="w-6 h-6" strokeWidth={active ? 2.25 : 1.75} />
                  <span className="text-[10px] mt-0.5 font-medium">{tab.name}</span>
                </button>
              );
            }
            return (
              <Link
                key={tab.name}
                to={tab.path}
                onClick={() => void import('../../utils/nativeShell').then(m => m.tapHaptic('light'))}
                className={`flex flex-col items-center justify-center flex-1 h-full transition-colors ${
                  active ? 'text-brand-primary-soft' : 'text-ink-primary/45 hover:text-ink-primary/80'
                }`}
              >
                <AppIcon name={tab.icon} className="w-6 h-6" strokeWidth={active ? 2.25 : 1.75} />
                <span className="text-[10px] mt-0.5 font-medium">{tab.name}</span>
              </Link>
            );
          })}
        </div>
      </nav>
      )}

      {/* ===== MOBILE "MORE" SHEET ===== */}
      {isMoreOpen && (
        <div className="lg:hidden fixed inset-0 z-50">
          {/* Backdrop */}
          <div
            className="absolute inset-0 bg-surface-base/60 backdrop-blur-sm"
            onClick={() => setIsMoreOpen(false)}
          />
          {/* Sheet — dark navy now that the app picked the dark lane.
              Matches dashboard + bottom nav so there's no light-sheet
              flash when tapping More.
              left:0 + inline right so the sheet clears the vertical
              status pill on iPhone Duo / Fold cover (absolute inside
              a fixed inset-0 backdrop, so body padding-right doesn't
              reach it). No-op on regular iPhones. */}
          <div
            className="absolute bottom-0 left-0 bg-gradient-to-b from-surface-base to-surface-elevated rounded-t-3xl max-h-[85vh] overflow-y-auto animate-slide-up safe-bottom"
            style={{ right: 'var(--gk-safe-right)' }}
          >
            {/* Handle */}
            <div className="flex justify-center pt-3 pb-1">
              <div className="w-10 h-1 rounded-full bg-line-default/20" />
            </div>

            {/* Header */}
            <div className="flex items-center justify-between px-6 py-3">
              <div className="flex items-center space-x-3">
                <img loading="lazy" decoding="async" src="/images/logo.png" alt="GoalKickr" className="h-8 w-8 object-contain" />
                <div>
                  <div className="font-bold text-ink-primary">{selectedTeam?.name || 'GoalKickr'}</div>
                  <div className="text-xs text-ink-primary/60">{userData?.name}</div>
                </div>
              </div>
              <button
                onClick={() => setIsMoreOpen(false)}
                className="p-2 rounded-full hover:bg-line-default/10 text-ink-primary/55 hover:text-ink-primary"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Team Selector — active teams by default. Archived teams
                only appear if one is currently selected OR the user
                taps the archived footer to unhide them. Keeps daily
                switching uncluttered while still reachable. */}
            {(() => {
              const currentIsArchived = archivedTeams.some(t => t.id === selectedTeamId);
              const visibleTeams = (archivedExpanded || currentIsArchived)
                ? [...teams, ...archivedTeams]
                : teams;
              if (visibleTeams.length <= 1 && archivedTeams.length === 0) return null;
              return (
                <div className="px-6 pb-3 space-y-1">
                  <select
                    value={selectedTeamId}
                    onChange={e => setSelectedTeamId(e.target.value)}
                    className="w-full text-sm border border-line-default/10 rounded-xl px-3 py-2.5 bg-line-default/5 text-ink-primary focus:ring-2 focus:ring-brand-primary-soft"
                  >
                    {visibleTeams.map(t => (
                      <option key={t.id} value={t.id} className="bg-surface-elevated">
                        {(t as any).isActive === false ? `${t.name} (archived)` : t.name}
                      </option>
                    ))}
                  </select>
                  {archivedTeams.length > 0 && !currentIsArchived && (
                    <button
                      type="button"
                      onClick={() => setArchivedExpanded(v => !v)}
                      className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50 hover:text-ink-primary/80 px-1"
                    >
                      {archivedExpanded ? 'Hide archived teams' : `Show ${archivedTeams.length} archived`}
                    </button>
                  )}
                </div>
              );
            })()}

            {/* Search — top of the More sheet only. When there's a
                query, results replace the sectioned list. Warm copy in
                the placeholder so it reads as helpful, not techy. */}
            <div className="sticky top-0 z-10 bg-surface-elevated/95 backdrop-blur-sm px-4 pt-2 pb-3">
              <div className="relative">
                <span className="absolute inset-y-0 left-3 flex items-center text-ink-primary/45 pointer-events-none">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                    <circle cx="11" cy="11" r="7" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  </svg>
                </span>
                <input
                  type="search"
                  value={moreSearch}
                  onChange={(e) => setMoreSearch(e.target.value)}
                  placeholder="Search settings and features"
                  aria-label="Search settings and features"
                  className="w-full bg-line-default/[0.06] text-ink-primary placeholder-ink-primary/45 rounded-xl pl-9 pr-9 py-2.5 text-[15px] focus:outline-none focus:ring-2 focus:ring-brand-primary-soft border border-line-default/10"
                  style={{ fontSize: '16px' }}
                />
                {searchActive && (
                  <button
                    type="button"
                    onClick={() => setMoreSearch('')}
                    aria-label="Clear search"
                    className="absolute inset-y-0 right-2 flex items-center px-1 text-ink-primary/50 hover:text-ink-primary"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                )}
              </div>
            </div>

            {searchActive ? (
              <div className="px-4 pb-2">
                <div className="text-[10px] font-bold uppercase tracking-wider text-ink-primary/45 mb-2 px-2">
                  {searchResults.length === 0 ? 'No matches' : `${searchResults.length} result${searchResults.length === 1 ? '' : 's'}`}
                </div>
                {searchResults.length === 0 ? (
                  <div className="bg-line-default/[0.04] rounded-2xl ring-1 ring-line-default/10 px-4 py-6 text-center">
                    <p className="text-sm text-ink-primary/60">
                      Nothing matched that. Try a different word, or scroll the sections below.
                    </p>
                  </div>
                ) : (
                  <div className="bg-line-default/[0.04] rounded-2xl ring-1 ring-line-default/10 overflow-hidden divide-y divide-line-default/5">
                    {searchResults.map((a) => {
                      const to = resolveRoute(a, searchCtx);
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() => {
                            setIsMoreOpen(false);
                            setMoreSearch('');
                            navigate(to);
                          }}
                          className="w-full flex items-center justify-between gap-3 px-4 py-3 hover:bg-line-default/5 transition text-left"
                        >
                          <span className="flex items-center gap-3 min-w-0">
                            <span className="w-9 h-9 rounded-lg bg-brand-primary/10 text-brand-primary-soft flex items-center justify-center shrink-0">
                              <AppIcon name={(a.icon || 'gear') as any} className="w-5 h-5" />
                            </span>
                            <span className="min-w-0">
                              <span className="block text-[15px] font-semibold text-ink-primary truncate">{a.label}</span>
                              {a.description && (
                                <span className="block text-[12px] text-ink-primary/55 truncate">{a.description}</span>
                              )}
                            </span>
                          </span>
                          <AppIcon name="arrow-right" className="w-4 h-4 text-ink-primary/30 shrink-0" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
            <>
            {/* Sectioned list — consistent outline icons in a tinted
                square, single-column rows like Ollie's Tools page.
                Sections are filtered to only render when they actually
                have items for this user's role. */}
            <div className="px-4 py-2 space-y-5">
              {moreSections.map((section) => (
                <div key={section.label}>
                  <div className="text-[10px] font-bold uppercase tracking-wider text-ink-primary/45 mb-2 px-2">
                    {section.label}
                  </div>
                  <div className="bg-line-default/[0.04] rounded-2xl ring-1 ring-line-default/10 overflow-hidden divide-y divide-line-default/5">
                    {section.items.map((item) => {
                      const active = isActive(item.path);
                      return (
                        <Link
                          key={item.path}
                          to={item.path}
                          onClick={() => setIsMoreOpen(false)}
                          className={`flex items-center justify-between px-4 py-3 transition ${active ? 'bg-brand-primary/15' : 'hover:bg-line-default/5'}`}
                        >
                          <span className="flex items-center gap-3 min-w-0">
                            <span className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${active ? 'bg-brand-primary/25 text-ink-primary' : 'bg-brand-primary/10 text-brand-primary-soft'}`}>
                              <AppIcon name={item.icon as any} className="w-5 h-5" />
                            </span>
                            <span className="min-w-0">
                              <span className={`block text-[15px] font-semibold truncate ${active ? 'text-brand-primary-soft' : 'text-ink-primary'}`}>{item.name}</span>
                              {(item as any).description && (
                                <span className="block text-[11.5px] text-ink-primary/55 truncate leading-snug">
                                  {(item as any).description}
                                </span>
                              )}
                            </span>
                          </span>
                          <AppIcon name="arrow-right" className="w-4 h-4 text-ink-primary/30 shrink-0" />
                        </Link>
                      );
                    })}
                  </div>
                </div>
              ))}

              {/* Account section */}
              <div>
                <div className="text-[10px] font-bold uppercase tracking-wider text-ink-primary/45 mb-2 px-2">
                  Account
                </div>
                <div className="bg-line-default/[0.04] rounded-2xl ring-1 ring-line-default/10 overflow-hidden divide-y divide-line-default/5">
                  <Link
                    to="/tickets"
                    onClick={() => setIsMoreOpen(false)}
                    className="flex items-center justify-between px-4 py-3 hover:bg-line-default/5 transition"
                  >
                    <span className="flex items-center gap-3 min-w-0">
                      <span className="w-9 h-9 rounded-lg bg-brand-primary/10 text-brand-primary-soft flex items-center justify-center shrink-0">
                        <AppIcon name="help" className="w-5 h-5" />
                      </span>
                      <span className="text-[15px] font-semibold text-ink-primary">Support</span>
                    </span>
                    <AppIcon name="arrow-right" className="w-4 h-4 text-ink-primary/30" />
                  </Link>
                  <Link
                    to="/settings"
                    onClick={() => setIsMoreOpen(false)}
                    className="flex items-center justify-between px-4 py-3 hover:bg-line-default/5 transition"
                  >
                    <span className="flex items-center gap-3 min-w-0">
                      <span className="w-9 h-9 rounded-lg bg-brand-primary/10 text-brand-primary-soft flex items-center justify-center shrink-0">
                        <AppIcon name="gear" className="w-5 h-5" />
                      </span>
                      <span className="text-[15px] font-semibold text-ink-primary">Settings</span>
                    </span>
                    <AppIcon name="arrow-right" className="w-4 h-4 text-ink-primary/30" />
                  </Link>
                  <button
                    onClick={() => { handleLogout(); setIsMoreOpen(false); }}
                    className="w-full flex items-center justify-between px-4 py-3 hover:bg-line-default/5 transition text-left"
                  >
                    <span className="flex items-center gap-3 min-w-0">
                      <span className="w-9 h-9 rounded-lg bg-line-default/10 text-ink-primary/70 flex items-center justify-center shrink-0">
                        <AppIcon name="logout" className="w-5 h-5" />
                      </span>
                      <span className="text-[15px] font-semibold text-ink-primary">Sign Out</span>
                    </span>
                    <AppIcon name="arrow-right" className="w-4 h-4 text-ink-primary/30" />
                  </button>
                  <button
                    onClick={() => { setShowDeleteAccount(true); setDeleteConfirmText(''); setDeleteError(null); setIsMoreOpen(false); }}
                    className="w-full flex items-center justify-between px-4 py-3 hover:bg-rose-500/10 transition text-left"
                  >
                    <span className="flex items-center gap-3 min-w-0">
                      <span className="w-9 h-9 rounded-lg bg-rose-500/15 text-rose-300 flex items-center justify-center shrink-0">
                        <AppIcon name="trash" className="w-5 h-5" />
                      </span>
                      <span className="text-[15px] font-semibold text-rose-200">Delete account</span>
                    </span>
                    <AppIcon name="arrow-right" className="w-4 h-4 text-rose-400/40" />
                  </button>
                </div>
              </div>
            </div>
            </>
            )}

            {/* Bottom spacer for safe area */}
            <div className="h-20" />
          </div>
        </div>
      )}

      {/* InviteSystem modal removed — the unified flow now lives on
          /people (+ chooser → Add player / Invite someone). The
          desktop sidebar "Add / Invite" button + the mobile More-sheet
          "People" link both route there. */}

      {/* Delete Account confirmation modal — required by App Store guideline 5.1.1(v) */}
      {showDeleteAccount && (
        <div
          className="fixed inset-0 z-[60] bg-black/70 flex items-center justify-center p-4"
          onClick={() => !deletingAccount && setShowDeleteAccount(false)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden theme-ok"
            onClick={e => e.stopPropagation()}
          >
            <div className="bg-red-50 border-b border-red-100 px-5 py-4">
              <h2 className="text-lg font-bold text-red-900 flex items-center gap-2">
                <span>⚠️</span> Delete your account?
              </h2>
            </div>
            <div className="p-5 space-y-3 text-sm text-ink-primary/90">
              <p>
                This will permanently delete your <strong>GoalKickr account</strong>:
              </p>
              <ul className="list-disc pl-5 space-y-1 text-ink-primary/80">
                <li>Your profile, name, email, and phone number are removed.</li>
                <li>You'll be signed out and unable to access this team.</li>
                <li>You can sign up again with the same email later.</li>
              </ul>
              <p className="text-xs text-ink-primary/65">
                Team-shared content you uploaded (photos, messages, RSVPs) stays
                visible to the team — that's content the team owns. Contact your
                coach if you want it removed too.
              </p>

              <div className="pt-2">
                <label className="block text-xs font-bold uppercase tracking-wider text-ink-primary/80 mb-1.5">
                  Type DELETE to confirm
                </label>
                <input
                  type="text"
                  value={deleteConfirmText}
                  onChange={e => setDeleteConfirmText(e.target.value)}
                  placeholder="DELETE"
                  autoCapitalize="characters"
                  className="w-full px-3 py-2 rounded-lg border-2 border-gray-200 text-sm focus:outline-none focus:border-red-400 disabled:opacity-50"
                  disabled={deletingAccount}
                />
                {deleteError && (
                  <p className="text-red-600 text-xs mt-2">{deleteError}</p>
                )}
              </div>
            </div>
            <div className="bg-gray-50 px-5 py-3 flex justify-end gap-2 border-t border-gray-100 theme-ok">
              <button
                onClick={() => setShowDeleteAccount(false)}
                disabled={deletingAccount}
                className="px-4 py-2 rounded-lg text-sm font-medium text-slate-800 bg-white border border-gray-200 hover:bg-gray-50 disabled:opacity-50 theme-ok"
              >
                Cancel
              </button>
              <button
                onClick={handleDeleteAccount}
                disabled={deletingAccount || deleteConfirmText.trim().toLowerCase() !== 'delete'}
                className="px-4 py-2 rounded-lg text-sm font-bold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {deletingAccount ? 'Deleting…' : 'Delete my account'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Profile + view-mode bottom-sheet — opened from the top-
          right avatar. Renders via portal so it overlays the entire
          app, not just the nav. */}
      <ProfileMenuSheet open={isProfileSheetOpen} onClose={() => setIsProfileSheetOpen(false)} />
      <GlobalSearchSheet
        open={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        teamId={selectedTeamId}
        teamName={selectedTeam?.name}
      />
    </>
  );
};

export default Navigation;