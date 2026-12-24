import React, { useState, useEffect, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { useFirestore } from '../hooks/useFirestore';
import { useTeam } from '../contexts/TeamContext';
import { useStorage } from '../hooks/useStorage';
import { Player, PlayerMedia as PlayerMediaType, MomentType, MOMENT_TYPES } from '../types';
import { isCoachOfTeam, isStaffOfTeam, canManageTeamMedia, formatDate } from '../utils/helpers';
import YouTubeSmartEmbed from '../components/common/YouTubeSmartEmbed';
import { isXpSourceEnabled } from '../utils/xpSource';
import { useTeamAudience } from '../hooks/useTeamAudience';
import { autoPostVideoToWall } from '../utils/autoPostToWall';
import { useTrialGate } from '../hooks/useTrialGate';
import TrialGateModal from '../components/common/TrialGateModal';
import DataGate from '../components/common/DataGate';
import { compressVideo, canCompressVideo, CompressionProgress } from '../utils/videoCompression';
import { uploadToR2 } from '../utils/r2Upload';
import { uploadToStream, streamThumbnailUrl, getStreamDownloadUrl, checkVideoLimit } from '../utils/streamUpload';
import CloudflareStreamIframe from '../components/common/CloudflareStreamIframe';
import { checkUploadQuota, probeVideoDuration, incrementTeamVideoUsage, TIER_LIMITS, getTierFor, type QuotaCheck } from '../utils/videoQuota';
import VideoQuotaModal from '../components/common/VideoQuotaModal';
import { downloadFile } from '../utils/downloadFile';
import { getShareOrigin } from '../utils/origin';
import StreamPlayer, { loadStreamSdk, StreamSdkPlayer } from '../components/common/StreamPlayer';
import EmbedMediaModal from '../components/player/EmbedMediaModal';
import FullGames from './FullGames';
import PhotosTab from '../components/gallery/PhotosTab';
import HighlightsNetflixTab from '../components/highlights/HighlightsNetflixTab';
import MediaGamesTab from '../components/media/MediaGamesTab';
import { collection, query as fsQuery, where as fsWhere, getDocs as fsGetDocs } from 'firebase/firestore';
import { db } from '../utils/firebase';

const ACTIVITY_TAGS = ['Goal', 'Own Goal', 'Assist', 'Save', 'Skill', 'Practice', 'Highlight', 'Celebration', 'Tournament', 'Training'];
const ITEMS_PER_PAGE = 20;

/** Monoline SVG icons for each momentType. 2px stroke, currentColor —
 *  matches the existing icon aesthetic throughout the upload modal. */
const MomentIcon: React.FC<{ kind: MomentType; className?: string }> = ({ kind, className = 'w-5 h-5' }) => {
  const stroke = { strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  if (kind === 'goal') {
    // Goal-mouth silhouette: crossbar + posts + a hint of net.
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
        <path d="M3 6h18" />
        <path d="M5 6v14" />
        <path d="M19 6v14" />
        <path d="M5 10h14" />
        <path d="M5 14h14" />
        <path d="M5 20l14 0" />
      </svg>
    );
  }
  if (kind === 'assist') {
    // Curved arrow — the pass that made it.
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
        <path d="M4 17 Q 12 4, 20 12" />
        <path d="M15 11 L 20 12 L 19 17" />
      </svg>
    );
  }
  if (kind === 'save') {
    // Keeper glove — palm + fingers.
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
        <path d="M7 20V10a2 2 0 0 1 4 0v2" />
        <path d="M11 10V6a2 2 0 0 1 4 0v6" />
        <path d="M15 8a2 2 0 0 1 4 0v8a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4v-3" />
      </svg>
    );
  }
  if (kind === 'defense') {
    // Shield — the classic defensive symbol.
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
        <path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z" />
      </svg>
    );
  }
  if (kind === 'attack') {
    // Two forward-arrows — attacking press / team forward move.
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
        <path d="M6 6l6 6-6 6" />
        <path d="M13 6l6 6-6 6" />
      </svg>
    );
  }
  if (kind === 'shot') {
    // Target — concentric circles + center dot.
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
        <circle cx="12" cy="12" r="9" />
        <circle cx="12" cy="12" r="5" />
        <circle cx="12" cy="12" r="1.5" fill="currentColor" />
      </svg>
    );
  }
  if (kind === 'skill') {
    // Star — the moment of magic.
    return (
      <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
        <path d="M12 3l2.6 5.3 5.9.9-4.3 4.2 1 5.8-5.2-2.8-5.2 2.8 1-5.8-4.3-4.2 5.9-.9z" />
      </svg>
    );
  }
  // big_play — legacy, lightning bolt. Renders for pre-2026-09-13 clips.
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" {...stroke} aria-hidden>
      <path d="M13 3 L 4 14 L 11 14 L 10 21 L 19 10 L 13 10 Z" />
    </svg>
  );
};

/** Warm short label for a momentType — used on the pill overlay. */
function momentLabel(kind: MomentType): string {
  if (kind === 'goal') return 'Goal';
  if (kind === 'assist') return 'Assist';
  if (kind === 'save') return 'Save';
  if (kind === 'defense') return 'Defense';
  if (kind === 'attack') return 'Attack';
  if (kind === 'shot') return 'Shot';
  if (kind === 'skill') return 'Skill';
  return 'Big play';
}

const PlayerMediaPage: React.FC = () => {
  const { userData } = useAuth();
  const { selectedTeamId, selectedTeam } = useTeam();
  const { isAdult: isAdultTeam } = useTeamAudience(selectedTeam);
  const navigate = useNavigate();
  const canManageMedia = canManageTeamMedia(userData, selectedTeam);
  const { getDocuments, addPlayerMedia, getPlayerMediaByPlayer, getPlayerMediaByTeam, getPhotosByTeam, getPlayersByTeam, getUsersByTeam, getEventsByTeam, deleteDocument, updateDocument, updatePlayerStats, addGameStat } = useFirestore();
  const { uploadFile } = useStorage();

  const [players, setPlayers] = useState<Player[]>([]);
  const [media, setMedia] = useState<PlayerMediaType[]>([]);
  const [selectedPlayerId, setSelectedPlayerId] = useState<string>('all');
  const [showUploadModal, setShowUploadModal] = useState(false);
  const { gated: trialGated, reason: trialReason } = useTrialGate();
  const [trialGateOpen, setTrialGateOpen] = useState(false);
  const [showEmbedModal, setShowEmbedModal] = useState(false);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  // Storage quota modal — opens when an upload attempt hits the
  // team's video tier cap (clip count, per-clip duration, or
  // total storage). Phase 1 is informational; Phase 2 wires the
  // upgrade CTA to Stripe Checkout.
  const [quotaBlocked, setQuotaBlocked] = useState<QuotaCheck | null>(null);
  // Warm "near the cap" prompt — fires on the coach's tap of the
  // Upload button when their free-tier team is within 3 clips of
  // the limit (or already over). Different from quotaBlocked, which
  // is the hard stop mid-upload. State is the remaining-clip count
  // so the modal body reads "N clips left" without recomputing.
  const [nearLimitState, setNearLimitState] = useState<{ remaining: number; tierLabel: string } | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [compressionStatus, setCompressionStatus] = useState<string>('');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [selectedMedia, setSelectedMedia] = useState<PlayerMediaType | null>(null);
  const [editingTags, setEditingTags] = useState<string[] | null>(null); // null = not editing
  const [editingGoalScorerId, setEditingGoalScorerId] = useState<string>('');
  const [editingAssistByIds, setEditingAssistByIds] = useState<string[]>([]);
  // Coach-only: whether this clip is pinned to "From Your Coach" on the
  // Highlights tab. Written alongside tags in handleSaveTags. Undefined
  // on legacy clips reads as unfeatured.
  const [editingFeaturedByCoach, setEditingFeaturedByCoach] = useState<boolean>(false);
  // 2026-09-13 reframe: Games becomes the default primary lens on the
  // Media page ("this really needs to be main focus of media" —
  // Patrick). Existing tabs preserved so the flat wall / full-games
  // list / photos surfaces are one tap away.
  const [activeTab, setActiveTab] = useState<'games' | 'highlights' | 'fullgames' | 'photos' | 'collections'>('games');
  // For parents — their linked player. Once loaded, the page auto-
  // selects that player so opening Media drops them straight onto their
  // kid's clips.
  const [parentLinkedPlayerId, setParentLinkedPlayerId] = useState<string | null>(null);
  const [hasAutoSelectedParent, setHasAutoSelectedParent] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [replaceProgress, setReplaceProgress] = useState(0);
  const replaceFileInputRef = useRef<HTMLInputElement>(null);
  const [usersMap, setUsersMap] = useState<Record<string, string>>({}); // uid -> display name
  const [showLikersFor, setShowLikersFor] = useState<PlayerMediaType | null>(null);
  const [showViewersFor, setShowViewersFor] = useState<PlayerMediaType | null>(null);
  const [showDownloadersFor, setShowDownloadersFor] = useState<PlayerMediaType | null>(null);
  const [showSharersFor, setShowSharersFor] = useState<PlayerMediaType | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadPercent, setDownloadPercent] = useState<number>(0);

  // Upload form
  const [uploadPlayerId, setUploadPlayerId] = useState('');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadFiles, setUploadFiles] = useState<File[]>([]);
  const [uploadTags, setUploadTags] = useState<string[]>([]);
  // Coach-only display tag. NEVER a stat entry, NEVER an XP grant,
  // NEVER a badge trigger — the whole point of the feature.
  const [uploadMomentType, setUploadMomentType] = useState<MomentType | ''>('');
  const [uploadTaggedPlayers, setUploadTaggedPlayers] = useState<string[]>([]);
  const [uploadGoalScorerId, setUploadGoalScorerId] = useState<string>('');
  const [uploadAssistByIds, setUploadAssistByIds] = useState<string[]>([]);
  // Coach-only toggle. Default ON preserves prior behavior (every credited clip
  // bumped stats + XP + badges). When OFF, we still write goalScorerId +
  // assistByIds to the doc so highlight captions show who scored/assisted, but
  // skip applyStatsDiff, attachClipCreditsToGame, updatePlayerStats, and
  // maybeGrantFirstStatBadges. Practice-game / friendly / demo scenarios.
  const [uploadCountsForStats, setUploadCountsForStats] = useState<boolean>(true);
  const [uploadGameId, setUploadGameId] = useState<string>('');
  const [editingGameId, setEditingGameId] = useState<string>('');
  const [recentGames, setRecentGames] = useState<{ id: string; label: string }[]>([]);
  // All team events (games + practices + events) for the Photos tab's
  // "link to event" dropdown + filter. Populated from the same events
  // fetch below so we don't double-query.
  const [allTeamEvents, setAllTeamEvents] = useState<any[]>([]);
  // Full-game recordings for the team. Piped into HighlightsNetflixTab
  // so each per-game section can prepend a "Full Game" tile linking to
  // the recording. Fetched alongside media so we hit Firestore once
  // per team switch, not per section render. 2026-09-13.
  const [fullGames, setFullGames] = useState<any[]>([]);
  // Match-of-the-match votings for the team. Piped into MediaGamesTab
  // so each per-game card can render the POTM winner as a hero moment
  // instead of the redundant "View All Clips" CTA (the clip strip is
  // already scrollable inline). Keyed on gameId (calendar event id).
  const [matchVotings, setMatchVotings] = useState<any[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isUserCoach = isStaffOfTeam(userData, selectedTeam);

  const [searchParams, setSearchParams] = useSearchParams();
  const deepLinkConsumedRef = useRef<string | null>(null);
  // Stream player SDK plumbing — lets us read currentTime from the lightbox
  // iframe so the coach can pick the exact frame as a custom thumbnail.
  const lightboxIframeRef = useRef<HTMLIFrameElement | null>(null);
  const lightboxStreamPlayerRef = useRef<StreamSdkPlayer | null>(null);
  const [savingThumbnail, setSavingThumbnail] = useState(false);

  useEffect(() => {
    loadData();
  }, [selectedTeamId, selectedPlayerId]);

  // Lookup the parent's linked player on this team so we can auto-
  // select them when they open the page. Coaches skip this entirely.
  useEffect(() => {
    if (!userData?.uid || !selectedTeamId) return;
    if (isStaffOfTeam(userData, selectedTeam)) return;
    (async () => {
      try {
        const q = fsQuery(
          collection(db, 'players'),
          fsWhere('parentIds', 'array-contains', userData.uid),
          fsWhere('isActive', '==', true),
        );
        const snap = await fsGetDocs(q);
        const linked = snap.docs.map(d => ({ id: d.id, ...(d.data() as any) }))
          .find((p: any) =>
            (Array.isArray(p.teamIds) && p.teamIds.includes(selectedTeamId)) ||
            p.teamId === selectedTeamId
          );
        if (linked) setParentLinkedPlayerId(linked.id);
      } catch (err) {
        console.error('Linked player lookup failed:', err);
      }
    })();
  }, [userData?.uid, userData?.role, selectedTeamId]);

  // Once we know the parent's linked player AND the player roster has
  // loaded, drop them onto their kid's view automatically. Only happens
  // once per session so a parent who manually switches to "All" doesn't
  // get bounced back.
  useEffect(() => {
    if (hasAutoSelectedParent) return;
    if (!parentLinkedPlayerId) return;
    if (players.length === 0) return;
    if (!searchParams.get('clip') && selectedPlayerId === 'all') {
      setSelectedPlayerId(parentLinkedPlayerId);
    }
    setHasAutoSelectedParent(true);
  }, [parentLinkedPlayerId, players.length, hasAutoSelectedParent, selectedPlayerId, searchParams]);

  // Deep-link: open ?clip=<id> once media has loaded.
  useEffect(() => {
    const clipId = searchParams.get('clip');
    if (!clipId || media.length === 0 || deepLinkConsumedRef.current === clipId) return;
    const target = media.find(m => m.id === clipId);
    if (target) {
      setSelectedMedia(target);
      deepLinkConsumedRef.current = clipId;
      const next = new URLSearchParams(searchParams);
      next.delete('clip');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, media, setSearchParams]);

  const loadData = async () => {
    if (!selectedTeamId) { setLoading(false); return; }
    try {
      setLoading(true);

      // Load all team media every time so the BROWSE BY PLAYER counts and
      // per-player views can include clips where the player is only a
      // *tagged* secondary player (not the subject). We filter client-side.
      const mediaPromise = getPlayerMediaByTeam(selectedTeamId);

      const galleryPromise = (!selectedPlayerId || selectedPlayerId === 'all')
        ? getPhotosByTeam(selectedTeamId).catch(err => { console.error('Error loading gallery photos:', err); return []; })
        : Promise.resolve([]);

      const [teamPlayersRaw, mediaData, galleryPhotos, usersData] = await Promise.all([
        getPlayersByTeam(selectedTeamId).catch(() => []),
        mediaPromise,
        galleryPromise,
        getUsersByTeam(selectedTeamId).catch(() => []),
      ]);

      // Build uid -> name lookup for likes/views display
      const uMap: Record<string, string> = {};
      (usersData as any[]).forEach((u: any) => {
        const uid = u.uid || u.id;
        if (uid) uMap[uid] = u.name || u.email || 'Unknown';
      });
      setUsersMap(uMap);

      const teamPlayers = teamPlayersRaw.map((p: any) => ({
        ...p,
        createdAt: p.createdAt?.toDate ? p.createdAt.toDate() : new Date(p.createdAt),
      })) as Player[];
      setPlayers(teamPlayers);

      // Recent games for the optional "Link to game" dropdown (used to dedup
      // stat credits between coach live-tap and parent clip uploads).
      try {
        const allEvents = await getEventsByTeam(selectedTeamId);
        const cutoffPast = Date.now() - 60 * 24 * 3600 * 1000;
        const cutoffFuture = Date.now() + 7 * 24 * 3600 * 1000;
        // Photos tab: give it every team-scoped GAME (+ non-recurring
        // 'event' entries — tournaments, banquets, etc). Practices are
        // omitted — coaches almost never link a photo to a specific
        // Monday practice, and including them buries the games under a
        // year of weekly noise (Patrick's report). Window trimmed to 6
        // months so last-season's practices don't leak into this-season's
        // list either.
        const photosWindowMs = 180 * 24 * 3600 * 1000;
        const teamEvents = (allEvents as any[])
          .filter(e => e.type === 'game' || e.type === 'event')
          .map(e => {
            const d: Date = e.date?.toDate ? e.date.toDate() : new Date(e.date);
            const rawTitle = String(e.title || '').trim();
            const opponent = String(e.opponent || '').trim();
            // Games without a title read as "vs {opponent}" so the picker
            // doesn't just show a bare "Event".
            const displayTitle = rawTitle
              || (e.type === 'game' && opponent ? `vs ${opponent}` : (opponent || 'Event'));
            return { id: e.id, title: displayTitle, date: d, type: e.type as any, opponent };
          })
          .filter(e => e.date instanceof Date && !isNaN(e.date.getTime()) && Math.abs(Date.now() - e.date.getTime()) <= photosWindowMs)
          .sort((a, b) => b.date.getTime() - a.date.getTime());
        setAllTeamEvents(teamEvents);
        const games = (allEvents as any[])
          .filter(e => e.teamId === selectedTeamId && e.type === 'game' && e.isActive !== false)
          .map(e => {
            const d: Date = e.date?.toDate ? e.date.toDate() : new Date(e.date);
            return { id: e.id, ts: d.getTime(), date: d, opponent: e.opponent || e.title || 'Game' };
          })
          .filter(g => g.ts >= cutoffPast && g.ts <= cutoffFuture)
          .sort((a, b) => b.ts - a.ts)
          .map(g => ({
            id: g.id,
            label: `${g.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} — vs ${g.opponent}`,
          }));
        setRecentGames(games);
      } catch (err) {
        console.warn('Could not load games for dedup link', err);
        setRecentGames([]);
      }

      // Full-game recordings — fetched once per team switch. Piped
      // into HighlightsNetflixTab so each per-game section can prepend
      // a "Full Game" tile that links to the recording.
      try {
        const { where: fsW } = await import('firebase/firestore');
        const fgDocs = await getDocuments('full_games', [fsW('teamId', '==', selectedTeamId)]);
        // Skip soft-deleted full games (isActive: false). Same client-
        // side filter FullGames.tsx uses — see that file for why we
        // don't push this into the Firestore query.
        const normalized = (fgDocs as any[])
          .filter(g => g.isActive !== false)
          .map((g: any) => ({
            ...g,
            gameDate: g.gameDate?.toDate ? g.gameDate.toDate() : new Date(g.gameDate),
          }));
        setFullGames(normalized);
      } catch (err) {
        console.warn('Could not load full_games', err);
        setFullGames([]);
      }

      // Match-of-the-match votings — one query, filtered to closed
      // (has a winner) client-side. Keyed on gameId for the join in
      // MediaGamesTab. Skips soft-deleted votings.
      try {
        const { where: fsW } = await import('firebase/firestore');
        const mvDocs = await getDocuments('match_votings', [fsW('teamId', '==', selectedTeamId)]);
        const closedWithWinner = (mvDocs as any[])
          .filter(v => v.isActive === false && !v.deletedAt && (v.winner || (Array.isArray(v.winners) && v.winners.length > 0)));
        setMatchVotings(closedWithWinner);
      } catch (err) {
        console.warn('Could not load match_votings', err);
        setMatchVotings([]);
      }

      const formattedMedia = mediaData.map((m: any) => ({
        ...m,
        createdAt: m.createdAt?.toDate ? m.createdAt.toDate() : new Date(m.createdAt),
      })) as PlayerMediaType[];

      // Merge gallery photos
      if (!selectedPlayerId || selectedPlayerId === 'all') {
        const convertedGallery = (galleryPhotos as any[]).map((g: any) => ({
          id: `gallery_${g.id}`,
          playerId: '',
          playerName: 'Team Gallery',
          teamId: g.teamId || selectedTeamId,
          url: g.url,
          type: 'photo' as const,
          caption: g.caption || g.title || g.description || '',
          uploadedBy: g.uploadedBy || '',
          uploadedByName: g.uploadedByName || 'Unknown',
          fileSize: g.fileSize || 0,
          fileName: g.fileName || '',
          contentType: g.contentType || 'image/jpeg',
          tags: g.tags || [],
          createdAt: g.createdAt?.toDate ? g.createdAt.toDate() : new Date(g.createdAt),
        } as PlayerMediaType));
        formattedMedia.push(...convertedGallery);
      }

      // Sort all media by date, newest first
      formattedMedia.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

      setMedia(formattedMedia);
    } catch (error) {
      console.error('Error loading media:', error);
    } finally {
      setLoading(false);
    }
  };

  // Apply a stats credit diff: takes "before" and "after" credit fields and adjusts
  // the impacted players' stats.goals / stats.assists accordingly.
  // - On create:  oldCredits = {}            newCredits = filled-in
  // - On edit:    oldCredits = previous doc  newCredits = updated doc
  // - On delete:  oldCredits = stored doc    newCredits = {}
  const applyStatsDiff = async (
    oldCredits: { goalScorerId?: string; assistByIds?: string[] },
    newCredits: { goalScorerId?: string; assistByIds?: string[] },
    // Optional — when the clip is linked to a real game, we pass its
    // eventId so the hat-trick check (post-write) can query the game's
    // per-player goal count. Left unset for unlinked clips (no game =
    // no hat-trick attribution possible).
    linkedGameId?: string,
  ) => {
    const delta = new Map<string, { goals: number; assists: number }>();
    const bump = (pid: string, key: 'goals' | 'assists', amount: number) => {
      const cur = delta.get(pid) || { goals: 0, assists: 0 };
      cur[key] += amount;
      delta.set(pid, cur);
    };
    if (oldCredits.goalScorerId) bump(oldCredits.goalScorerId, 'goals', -1);
    for (const a of oldCredits.assistByIds || []) bump(a, 'assists', -1);
    if (newCredits.goalScorerId) bump(newCredits.goalScorerId, 'goals', +1);
    for (const a of newCredits.assistByIds || []) bump(a, 'assists', +1);

    // Resolve tripId ONCE for this batch — every clip credit in a diff
    // shares the same tagging moment, so a single resolver hit covers
    // all pids. Trip-attributed clip credits skip the season aggregate
    // mirror and first-stat badges (same rule as GameDay endGame).
    let clipTripId: string | undefined;
    if (selectedTeamId) {
      try {
        const { resolveTripIdForGame } = await import('../utils/tripAttribution');
        const r = await resolveTripIdForGame({ teamId: selectedTeamId, gameDate: new Date() });
        clipTripId = r.tripId;
      } catch { /* non-fatal — stays season-scoped */ }
    }

    // 2026-09-09: gamesPlayed bump on clip credit. Patrick 2026-09-09:
    // "when I put in a stat for a specific game, it should auto count
    // there is a game." He coaches + runs two cameras, can't always
    // drive GameDay end-to-end, so clip credits are his primary stat
    // entry path — but the old flow bumped goals/assists without
    // bumping gamesPlayed. Fix: when the clip is linked to a real
    // game (linkedGameId), check if this player has an existing stat
    // row for that game. If not, count it as a new game for them.
    // Query is per-player per-batch — cheap, and only when linkedGameId
    // is provided (unlinked clips still skip the bump; over-counting
    // pickup / off-team credits is worse than under-counting the
    // occasional linked game).
    const alreadyCountedForGame = new Set<string>();
    if (linkedGameId) {
      try {
        const existing = await getDocuments('stats', [
          fsWhere('gameId', '==', linkedGameId),
        ]);
        for (const row of existing as any[]) {
          if (row?.playerId) alreadyCountedForGame.add(String(row.playerId));
        }
      } catch (err) {
        console.warn('[applyStatsDiff] linkedGame dedupe failed', err);
      }
    }

    for (const [pid, d] of Array.from(delta.entries())) {
      if (d.goals === 0 && d.assists === 0) continue;
      const player = players.find(p => p.id === pid);
      if (!player) continue;
      const cur = player.stats || { gamesPlayed: 0, goals: 0, assists: 0, yellowCards: 0, redCards: 0, minutesPlayed: 0 };
      // Bump gamesPlayed only when the clip is linked to a real game
      // AND this player hasn't already been counted for that game.
      // Prevents over-count when a coach credits multiple clips to the
      // same game for the same player (4 goals scored, 4 clips = still
      // 1 game).
      const shouldBumpGames = !!linkedGameId && !alreadyCountedForGame.has(pid);
      const next = {
        ...cur,
        goals: Math.max(0, (cur.goals || 0) + d.goals),
        assists: Math.max(0, (cur.assists || 0) + d.assists),
        gamesPlayed: (cur.gamesPlayed || 0) + (shouldBumpGames ? 1 : 0),
      };
      // Mark counted so subsequent iterations in the same batch don't
      // double-bump (rare, but possible if two players in the same
      // delta share the same linkedGameId).
      if (shouldBumpGames) alreadyCountedForGame.add(pid);
      try {
        // Season-aggregate mirror still skips trip-scoped credits
        // (keeps season totals regulation-only).
        if (!clipTripId) {
          await updatePlayerStats(pid, next as any);
        }
      } catch (err) {
        console.error('Failed to update stats for player', pid, err);
      }
      // First-stat badge grant fires for EVERY clip credit now, trip
      // or not. 2026-12-24: Patrick's directive — "any player that
      // deserved a badge gets a badge." A kid whose first credited
      // goal lands on a tournament clip still earns first_goal.
      try {
        const { maybeGrantFirstStatBadges } = await import('../utils/badgeGrants');
        void maybeGrantFirstStatBadges(
          pid,
          cur,
          next,
          {
            existingBadges: (player as any).badges,
            context: 'Clip credit',
            team: selectedTeam as any,
          },
        );
      } catch { /* non-fatal */ }
      // Also write a team-scoped 'stats' collection record so the per-team
      // aggregator (getTeamPlayerStatsMap) sees clip-credited goals/assists
      // for SHARED players. Without this, shared players get +1 to the
      // global aggregate but 0 to the per-team total.
      // Trip-scoped credits still write the row (with tripId stamped)
      // so the Tournaments card sums them; they just skip the season
      // aggregate above.
      if (selectedTeamId && (d.goals !== 0 || d.assists !== 0)) {
        try {
          await addGameStat({
            playerId: pid,
            playerName: player.name,
            gameId: `clip_${Date.now()}_${pid}`,
            gameDate: new Date(),
            opponent: 'Clip credit',
            minutesPlayed: 0,
            goals: d.goals,
            assists: d.assists,
            yellowCards: 0,
            redCards: 0,
            saves: 0,
            recordedBy: userData?.uid,
            recordedByName: userData?.name || 'Coach',
            teamId: selectedTeamId,
            ...(clipTripId ? { tripId: clipTripId } : {}),
          } as any);
        } catch (err) {
          console.error('Failed to write per-team clip stat for player', pid, err);
        }
      }
    }
    // Update local players cache so subsequent diffs see fresh stats
    setPlayers(prev => prev.map(p => {
      const d = delta.get(p.id);
      if (!d) return p;
      const cur = p.stats || { gamesPlayed: 0, goals: 0, assists: 0, yellowCards: 0, redCards: 0, minutesPlayed: 0 };
      return {
        ...p,
        stats: {
          ...cur,
          goals: Math.max(0, (cur.goals || 0) + d.goals),
          assists: Math.max(0, (cur.assists || 0) + d.assists),
        },
      };
    }));

    // Hat trick check — only when the credit was tied to a real
    // linked game (unlinked clips can't hat-trick because there's no
    // shared gameId to count against). Runs on the NEW scorer only;
    // pulls the count from the stats collection itself so it stays
    // consistent with what the aggregator sees, even across shared
    // players and legacy rows.
    // 2026-12-24: trip-scoped clip credits NO LONGER suppress hat
    // tricks. A tournament hat trick deserves the badge the same way
    // a regular-season one does.
    if (
      linkedGameId
      && newCredits.goalScorerId
      && !linkedGameId.startsWith('clip_')
      && !linkedGameId.startsWith('adjust_')
    ) {
      try {
        const scorer = players.find(p => p.id === newCredits.goalScorerId);
        const { maybeGrantHatTrick } = await import('../utils/badgeGrants');
        void maybeGrantHatTrick(newCredits.goalScorerId, linkedGameId, null, {
          existingBadges: (scorer as any)?.badges,
          team: selectedTeam as any,
          gameTitle: 'Clip credit hat trick',
        });
      } catch { /* non-fatal */ }
    }
  };

  // Entry point for the coach's + Upload button. Runs the trial
  // gate first (unchanged behavior), then a soft quota check so we
  // can surface the "N clips left" upsell BEFORE the coach picks
  // files. Well within limits = straight through to the picker;
  // near or over = warm modal with an Upgrade / Not yet split.
  //
  // The hard cap still fires inside handleUpload once the coach
  // has actually chosen a file (probes duration too, which we
  // can't do until they've picked). This is the "you've seen how
  // good this is" shift Patrick asked for.
  const openUploadFlow = () => {
    if (trialGated) { setTrialGateOpen(true); return; }
    const tier = getTierFor(selectedTeam);
    const limits = TIER_LIMITS[tier];
    const clipCount = selectedTeam?.videoClipCount || 0;
    const remaining = Number.isFinite(limits.maxClips)
      ? Math.max(0, limits.maxClips - clipCount)
      : Infinity;
    // Only free tier has a finite maxClips today (addon/pro are
    // Infinity). Trigger when they've got 3 or fewer clips left,
    // OR they've already exceeded the cap.
    if (Number.isFinite(remaining) && (remaining as number) <= 3) {
      setNearLimitState({ remaining: remaining as number, tierLabel: limits.label });
      return;
    }
    resetUploadForm();
    setShowUploadModal(true);
  };

  const handleUpload = async () => {
    if (!userData || !uploadPlayerId || uploadFiles.length === 0) return;
    if (!canManageMedia) {
      alert('Only staff can upload clips for this team. Ask your coach to grant you upload access.');
      return;
    }

    // Team-highlight mode: no per-player attribution, no stats. This
    // is the "curated compilation reel" path (defense montage, saves
    // reel, etc). Everything below that touches player.stats / XP /
    // badges is short-circuited by isTeamHighlight below. The clip
    // still gets teamId + gameId + momentType so it surfaces in the
    // per-game Highlights section alongside individual clips.
    const isTeamHighlight = uploadPlayerId === '__team__';
    const player = isTeamHighlight ? null : players.find(p => p.id === uploadPlayerId);
    if (!isTeamHighlight && !player) return;

    // Stats-accuracy guard: if the clip carries credits (a goal
    // scorer, an assist, or the 'Goal' tag) BUT the user didn't
    // link it to a game, the upload path bumps player.stats
    // directly with a synthetic gameId — so if the coach also
    // tapped the same goal in Game Day, the player ends up +2.
    // Confirm the tradeoff explicitly. Not a block; just a nudge.
    // Skipped entirely in team-highlight mode (no stats path).
    const isOwnGoalTag = uploadTags.includes('Own Goal');
    const isGoalTag = uploadTags.includes('Goal') || isOwnGoalTag;
    const hasScorer = !isTeamHighlight && isGoalTag && !isOwnGoalTag && !!(uploadGoalScorerId || uploadPlayerId);
    const hasAssists = !isTeamHighlight && isGoalTag && uploadAssistByIds.length > 0;
    const hasCredits = hasScorer || hasAssists;
    if (hasCredits && !uploadGameId && recentGames.length > 0) {
      const scorerName = hasScorer
        ? (players.find(p => p.id === (uploadGoalScorerId || uploadPlayerId))?.name || 'a player')
        : null;
      const msg = hasScorer && hasAssists
        ? `This clip credits ${scorerName} with a goal plus ${uploadAssistByIds.length} assist${uploadAssistByIds.length === 1 ? '' : 's'} but isn't linked to a game.\n\nLink it to a game to avoid double-counting if the goal was already tapped in GameDay. Upload anyway?`
        : hasScorer
          ? `This clip credits ${scorerName} with a goal but isn't linked to a game.\n\nLink it to a game to avoid double-counting if the goal was already tapped in GameDay. Upload anyway?`
          : `This clip carries assist credits but isn't linked to a game.\n\nLink it to a game to avoid double-counting if the play was already tapped in GameDay. Upload anyway?`;
      if (!window.confirm(msg)) return;
    }

    try {
      setUploading(true);
      const totalFiles = uploadFiles.length;

      for (let i = 0; i < uploadFiles.length; i++) {
        let file = uploadFiles[i];
        setUploadProgress(Math.round(((i) / totalFiles) * 100));

        const isVideo = file.type.startsWith('video/');
        
        // Compress videos before upload (reduces 50MB phone videos to ~5MB)
        if (isVideo && canCompressVideo()) {
          const originalSize = file.size;
          setCompressionStatus(`Compressing video ${i + 1}/${totalFiles}...`);
          file = await compressVideo(file, (p) => {
            if (p.phase === 'compressing') {
              setCompressionStatus(`Compressing video ${i + 1}/${totalFiles}... ${p.percent}%`);
            }
          });
          if (file.size < originalSize) {
            const saved = ((1 - file.size / originalSize) * 100).toFixed(0);
            console.log(`Video compressed: ${(originalSize / 1024 / 1024).toFixed(1)}MB → ${(file.size / 1024 / 1024).toFixed(1)}MB (${saved}% smaller)`);
          }
          setCompressionStatus('');
        }
        
        // Compress images before upload
        if (!isVideo) {
          file = await compressImage(file);
        }

        // Videos go to Cloudflare Stream (adaptive bitrate HLS, smooth on
        // cellular). Photos stay on Firebase Storage.
        let url: string;
        let streamUid: string | undefined;
        let videoDurationSec: number | null = null;
        if (isVideo) {
          // Probe duration BEFORE uploading so we can reject over-cap
          // clips without burning bandwidth. Then check the team's
          // tier quota. Either failure pops the upgrade modal and
          // aborts the rest of the batch.
          videoDurationSec = await probeVideoDuration(file);
          const quota = await checkUploadQuota(selectedTeamId!, { durationSeconds: videoDurationSec ?? undefined });
          if (!quota.allowed) {
            setQuotaBlocked(quota);
            setUploading(false);
            setUploadProgress(0);
            return;
          }
          const result = await uploadToStream(
            file,
            { name: uploadCaption || file.name, playerId: isTeamHighlight ? 'team' : uploadPlayerId, teamId: selectedTeamId },
            (pct) => {
              const overall = ((i + pct / 100) / totalFiles) * 100;
              setUploadProgress(Math.round(overall));
            }
          );
          streamUid = result.uid;
          // Keep a Stream HLS URL in `url` so existing players that just read
          // `m.url` still work (Safari will play HLS natively, and we render
          // the Stream iframe explicitly when streamUid is present).
          url = result.hlsUrl;
          // Counter bump moved to AFTER addPlayerMedia below. Prior
          // shape fired incrementTeamVideoUsage here (right after
          // Stream upload succeeded) which was wrong: if the
          // subsequent Firestore player_media create was rejected
          // (Jeff Rudinsky's case — hasActiveSub tripped on his null
          // subscriptionExpiresAt, every retry incremented the counter
          // AND orphaned a CF Stream video), the counter drifted
          // higher than the actual doc count forever. Now the counter
          // only increments when we know the doc landed.
        } else {
          const storagePath = `player_media/${selectedTeamId}/${isTeamHighlight ? 'team' : uploadPlayerId}/${Date.now()}_${file.name}`;
          url = await uploadFile(file, storagePath);
        }

        // Build tags: activity tags + tagged player names
        const taggedPlayerNames = uploadTaggedPlayers
          .map(pid => players.find(p => p.id === pid)?.name)
          .filter(Boolean) as string[];
        const allTags = [...uploadTags, ...taggedPlayerNames];

        // Determine stats credits — 'Goal' tag means we credit a scorer; 'Own Goal'
        // tag means the team scored but no player on our roster gets the goal
        // credit (assists may still apply to the kicker who forced it).
        // Team highlights never carry credits — the whole point of that path
        // is a curated compilation reel that doesn't touch stats.
        const isOwnGoal = !isTeamHighlight && uploadTags.includes('Own Goal');
        const isGoalClip = !isTeamHighlight && (uploadTags.includes('Goal') || isOwnGoal);
        const scorerId = (isGoalClip && !isOwnGoal) ? (uploadGoalScorerId || uploadPlayerId) : undefined;
        const assistIds = isGoalClip ? uploadAssistByIds.filter(id => id !== scorerId) : [];

        // We need the new media doc id BEFORE bumping stats so we can pass it
        // into the live-game dedup helper. Build the doc payload first, add it,
        // then apply credits.
        // Coach-only momentType. Parents can upload media but can't
        // classify it as a highlight — the tag is coach-authored
        // curation, not user-generated. If a non-coach ever reaches
        // this code path (they shouldn't; the picker is gated), the
        // value gets stripped here as belt-and-suspenders.
        const momentTypeToSave: MomentType | undefined =
          isUserCoach && uploadMomentType ? (uploadMomentType as MomentType) : undefined;

        // Attribution fields ride with the doc from the initial write. Even when
        // countsForStats is false, we want the scorer/assist chips to render on
        // the clip so highlight captions read correctly. Only the stat side
        // effects (applyStatsDiff / attach / updatePlayerStats / badges) get
        // skipped by the toggle below.
        const mediaPayload: any = {
          // Team highlights: keep the playerId slot filled with a stable
          // sentinel so downstream queries that assume the field exists
          // don't blow up, but flag the doc so consumers can group /
          // badge it as a team compilation. playerName is left off so
          // hero UIs (which render playerName as the subject) don't
          // show "team" as a person.
          playerId: isTeamHighlight ? 'team' : uploadPlayerId,
          playerName: isTeamHighlight ? undefined : player!.name,
          ...(isTeamHighlight ? { teamHighlight: true } : {}),
          teamId: selectedTeamId,
          url,
          type: isVideo ? 'video' : 'photo',
          caption: uploadCaption.trim() || undefined,
          uploadedBy: userData.uid,
          uploadedByName: userData.name,
          fileSize: file.size,
          fileName: file.name,
          contentType: file.type,
          tags: allTags.length > 0 ? allTags : undefined,
          taggedPlayerIds: uploadTaggedPlayers.length > 0 ? uploadTaggedPlayers : undefined,
          gameId: uploadGameId || undefined,
          isOwnGoal: isOwnGoal ? true : undefined,
          ...(isGoalClip && scorerId ? { goalScorerId: scorerId } : {}),
          ...(isGoalClip && assistIds.length > 0 ? { assistByIds: assistIds } : {}),
          ...(isGoalClip ? { countsForStats: uploadCountsForStats } : {}),
          ...(momentTypeToSave ? { momentType: momentTypeToSave } : {}),
          ...(streamUid ? { streamUid } : {}),
          updatedAt: new Date(),
        };

        // Stamp the active season so this clip filters into the right season bucket.
        const { withSeasonId } = await import('../utils/seasons');
        const stampedMedia = await withSeasonId(mediaPayload);

        const newMediaId = await addPlayerMedia(stampedMedia);

        // NOW bump the team's video usage counters — only reached
        // if addPlayerMedia succeeded (no rules rejection, no network
        // error). Moved here from immediately after Stream upload so
        // failed writes don't leak the counter (see comment above the
        // uploadToStream call for the full history). Video only —
        // photo uploads don't touch these counters.
        if (isVideo && streamUid) {
          void incrementTeamVideoUsage(selectedTeamId!, videoDurationSec);
        }

        // Auto-post videos to the team wall. Photos skipped silently
        // inside the helper — too high frequency to make sense pinned.
        // First-file-only to avoid spam when a coach drops in 5 angles.
        if (i === 0 && userData?.uid && stampedMedia.type === 'video') {
          // Auto-post fires for both per-player and team-highlight
          // clips. The wall post's playerName is undefined for team
          // highlights so the copy reads without a specific kid name
          // (see autoPostToWall for the teamHighlight branch).
          void autoPostVideoToWall(
            { id: newMediaId, ...(stampedMedia as any) },
            { uid: userData.uid, name: userData.name || 'Coach', role: isStaffOfTeam(userData, selectedTeam) ? 'coach' : 'parent' }
          );
        }

        // We only credit the FIRST file of a multi-file upload to avoid double-
        // counting when a coach drops in 5 angles of the same goal.
        // Trigger when there's a scorer OR (own-goal case) when assists exist.
        // When countsForStats is false, we preserve attribution (goalScorerId +
        // assistByIds on the doc, written above in mediaPayload) so highlight
        // cards can still show who scored and assisted, but skip every stat
        // side effect: no attach, no season bump, no XP, no badges.
        if (i === 0 && (scorerId || assistIds.length > 0) && uploadCountsForStats) {
          let attachedScorer = false;
          let attachedAssistIds: string[] = [];
          let needsBumpScorer = true;
          let needsBumpAssistIds = [...assistIds];

          if (uploadGameId && newMediaId) {
            try {
              // Peek at the live_games doc first to decide the dedup strategy.
              // Status determines whether we defer to finalize (live/halftime)
              // or bump immediately (scheduled / never-started / final).
              const { doc: fsDoc, getDoc: fsGetDoc } = await import('firebase/firestore');
              const { db: fsDb } = await import('../utils/firebase');
              const gameSnap = await fsGetDoc(fsDoc(fsDb, 'live_games', uploadGameId));
              const gameData: any = gameSnap.exists() ? gameSnap.data() : null;
              const gameStatus: string = gameData?.status || 'no-doc';

              if (gameStatus === 'live' || gameStatus === 'halftime' || gameStatus === 'final') {
                // Actively played, halftimed, or already finalized. Ride the
                // timeline dedup path — attach or add a source='clip' entry,
                // and let attach's return value decide bump behavior.
                const { attachClipCreditsToGame } = await import('../utils/clipGameLink');
                const scorer = players.find(p => p.id === scorerId);
                const assistsById: Record<string, { name?: string; jersey?: number }> = {};
                for (const aid of assistIds) {
                  const ap = players.find(pp => pp.id === aid);
                  if (ap) assistsById[aid] = { name: ap.name, jersey: ap.jerseyNumber };
                }
                const res = await attachClipCreditsToGame({
                  gameId: uploadGameId,
                  mediaId: newMediaId,
                  clipUrl: url,
                  scorerId,
                  scorerName: scorer?.name,
                  scorerJersey: scorer?.jerseyNumber,
                  assistIds,
                  assistsById,
                  recordedBy: userData.uid,
                  recordedByName: userData.name,
                });
                attachedScorer = res.attachedScorer;
                attachedAssistIds = res.attachedAssistIds;
                if (res.status === 'final') {
                  // Finalize won't re-run; bump only the credits we ADDED.
                  needsBumpScorer = res.addedScorer && res.countsToStats;
                  needsBumpAssistIds = res.countsToStats ? res.addedAssistIds : [];
                } else {
                  // live / halftime — defer to the imminent finalize.
                  needsBumpScorer = false;
                  needsBumpAssistIds = [];
                }
              }
              // else: status === 'scheduled' or 'no-doc'. Skip the timeline
              // attach entirely — writing a source='clip' entry now would
              // double-count if the coach later plays this game live and
              // taps the goal themselves. Just bump immediately by leaving
              // needsBumpScorer/needsBumpAssistIds at their initial true
              // values. The clip's gameId stamp still lets "clips for this
              // game" queries find it.
            } catch (err) {
              console.warn('clip-game dedup failed; falling back to direct stat bump', err);
            }
          }

          const willBumpScorer = needsBumpScorer && !attachedScorer;
          const willBumpAssistIds = needsBumpAssistIds.filter(a => !attachedAssistIds.includes(a));
          if (willBumpScorer || willBumpAssistIds.length > 0) {
            await applyStatsDiff({}, {
              goalScorerId: willBumpScorer ? scorerId : undefined,
              assistByIds: willBumpAssistIds,
            }, uploadGameId || undefined);
          }

          // Persist the credit-tracking fields on the media doc. statsCredited
          // reflects what *this clip* directly bumped (used to roll back on
          // delete/edit). goalScorerId + assistByIds already rode with the
          // initial write (mediaPayload above) so display attribution survives
          // when countsForStats is toggled off.
          try {
            await updateDocument('player_media', newMediaId, {
              statsCredited: !!(willBumpScorer && scorerId),
              statsCreditedAssistIds: willBumpAssistIds,
            } as any);
          } catch (e) { console.warn('failed to persist credit fields', e); }
        }
      }

      setUploadProgress(100);

      // Email + push parents of subject player + any tagged players
      try {
        const { getParentEmailsForPlayer, tplClipUploaded, sendEmailBatch, sendPushToPlayerParents } = await import('../utils/notify');
        const isVideo = Array.from(uploadFiles).some((f: File) => f.type.startsWith('video/'));
        const playerIdsToNotify = Array.from(new Set([uploadPlayerId, ...uploadTaggedPlayers]));
        const messages: any[] = [];
        const sentTo = new Set<string>();
        for (const pid of playerIdsToNotify) {
          const player = players.find(pp => pp.id === pid);
          if (!player) continue;
          const parents = await getParentEmailsForPlayer(pid, 'clip');
          const { subject, html } = tplClipUploaded({
            playerName: player.name,
            uploaderName: userData.name,
            isVideo,
            caption: uploadCaption.trim() || undefined,
            signature: {
              name: userData.name,
              role: isUserCoach ? ((userData as any).coachLevel === 'assistant_coach' ? 'Assistant Coach' : 'Coach') : undefined,
              teamName: selectedTeam?.name,
              email: userData.email,
              avatarUrl: (userData as any).photoURL || (userData as any).profilePhotoUrl,
            },
          });
          for (const p of parents) {
            if (sentTo.has(p.email)) continue;
            sentTo.add(p.email);
            messages.push({ to: p.email, subject, html });
          }
          // Push to parents who have the app — silent for those who don't.
          sendPushToPlayerParents(pid, {
            title: `${player.name}: new ${isVideo ? 'clip' : 'photo'}`,
            body: uploadCaption.trim() || `Uploaded by ${userData.name}`,
            path: `/player/${pid}`,
          }, 'clip');
        }
        if (messages.length > 0) sendEmailBatch(messages);
      } catch (e) { console.warn('clip notify failed', e); }

      resetUploadForm();
      setShowUploadModal(false);
      loadData();
    } catch (error: any) {
      console.error('Error uploading media:', error);
      // Surface the real error text so we can actually diagnose upload
      // failures from user-side reports (previously swallowed as a
      // generic message). Truncate long stacks to keep the alert
      // readable, but always include SOMETHING actionable.
      const raw = String(error?.message || error || 'Unknown error');
      const shown = raw.length > 240 ? raw.slice(0, 240) + '…' : raw;
      alert(`Upload failed:\n\n${shown}\n\nIf this keeps happening, screenshot this message and send to Patrick.`);
    } finally {
      setUploading(false);
      setUploadProgress(0);
      setCompressionStatus('');
    }
  };

  const handleDelete = async (mediaItem: PlayerMediaType) => {
    if (!window.confirm('Delete this media? This cannot be undone.')) return;
    try {
      const m = mediaItem as any;

      // If this clip was linked to a game, scrub our markers from the live
      // timeline. The detach result tells us which credits had been "added"
      // (vs merely attached) so we know what season-stat bumps are ours.
      let creditedAssistIds: string[] = m.statsCreditedAssistIds || (m.statsCredited ? (m.assistByIds || []) : []);
      let creditedScorer = !!(m.statsCredited && m.goalScorerId);
      if (m.gameId) {
        try {
          const { detachClipCreditsFromGame } = await import('../utils/clipGameLink');
          const det = await detachClipCreditsFromGame(m.gameId, mediaItem.id);
          // Trust the detach result over the stale doc fields.
          creditedScorer = det.removedScorer;
          creditedAssistIds = det.removedAssistIds;
        } catch (e) { console.warn('detachClipCreditsFromGame failed', e); }
      }

      if (creditedScorer || creditedAssistIds.length > 0) {
        await applyStatsDiff(
          {
            goalScorerId: creditedScorer ? m.goalScorerId : undefined,
            assistByIds: creditedAssistIds,
          },
          {},
        );
      }

      // Soft-delete pattern (memory: never hard-delete user-facing
      // records — PITR isn't on). Set isActive:false + deletedAt so the
      // doc stays reversible. Queries filter isActive===false so the
      // user sees the item disappear immediately. Prior shape hard-
      // deleted, which also violated the pattern.
      const now = new Date();
      const { updateDocument } = { updateDocument: async (col: string, docId: string, patch: any) => {
        const { doc: fsDoc, updateDoc: fsUpdate } = await import('firebase/firestore');
        const { db: fsDb } = await import('../utils/firebase');
        await fsUpdate(fsDoc(fsDb, col, docId), patch);
      }};
      if (mediaItem.id.startsWith('gallery_')) {
        await updateDocument('gallery', mediaItem.id.replace('gallery_', ''), {
          isActive: false,
          deletedAt: now,
          deletedBy: userData?.uid || null,
        });
      } else {
        await updateDocument('player_media', mediaItem.id, {
          isActive: false,
          deletedAt: now,
          deletedBy: userData?.uid || null,
        });
      }

      // Delete the underlying blobs too — prior shape left every
      // deleted clip's Stream video AND R2 file as paid orphans
      // indefinitely. Fire-and-forget so an API failure doesn't
      // strand the Firestore soft-delete.
      const streamUid = m.streamUid;
      if (streamUid) {
        void (async () => {
          try {
            const { deleteStreamVideo } = await import('../utils/streamUpload');
            const res = await deleteStreamVideo(streamUid);
            if (!res.ok) console.warn('[media] Stream delete failed', streamUid, res.error);
          } catch (err) {
            console.warn('[media] Stream delete threw', err);
          }
        })();
      }
      const r2Url = m.url || m.videoUrl || m.thumbnailUrl;
      if (r2Url && typeof r2Url === 'string' && /^https?:\/\//i.test(r2Url)) {
        void (async () => {
          try {
            const { deleteR2Object } = await import('../utils/r2Upload');
            const res = await deleteR2Object(r2Url);
            if (!res.ok) console.warn('[media] R2 delete failed', r2Url, res.error);
          } catch (err) {
            console.warn('[media] R2 delete threw', err);
          }
        })();
      }
      // Photos may have a separate thumbnail — clean that too.
      if (m.thumbnailUrl && m.thumbnailUrl !== r2Url && typeof m.thumbnailUrl === 'string' && /^https?:\/\//i.test(m.thumbnailUrl)) {
        void (async () => {
          try {
            const { deleteR2Object } = await import('../utils/r2Upload');
            await deleteR2Object(m.thumbnailUrl);
          } catch { /* non-fatal */ }
        })();
      }

      loadData();
    } catch (error) {
      console.error('Error deleting media:', error);
      alert("Couldn't delete that media. Try again.");
    }
  };

  const recordView = async (mediaItem: PlayerMediaType) => {
    if (!userData) return;
    const views = mediaItem.views || [];
    if (views.includes(userData.uid)) return; // already counted
    // Don't count the uploader's own views
    if (mediaItem.uploadedBy === userData.uid) return;
    const newViews = [...views, userData.uid];

    setMedia(prev => prev.map(m =>
      m.id === mediaItem.id ? { ...m, views: newViews, viewCount: newViews.length } : m
    ));
    setSelectedMedia(prev => prev && prev.id === mediaItem.id
      ? { ...prev, views: newViews, viewCount: newViews.length }
      : prev);

    try {
      const collection = mediaItem.id.startsWith('gallery_') ? 'gallery' : 'player_media';
      const docId = mediaItem.id.startsWith('gallery_') ? mediaItem.id.replace('gallery_', '') : mediaItem.id;
      await updateDocument(collection, docId, {
        views: newViews,
        viewCount: newViews.length,
      });
    } catch (error) {
      console.error('Error recording view:', error);
    }
  };

  // Record a view whenever the lightbox opens on a new item
  useEffect(() => {
    if (selectedMedia) recordView(selectedMedia);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMedia?.id]);

  // Generic counter bump for downloads / shares.
  // Counts every tap (so 3 downloads from the same person = 3) but also
  // tracks unique user IDs in an array so we can show *who* did it.
  const bumpEngagement = async (
    mediaItem: PlayerMediaType,
    field: 'downloads' | 'shares',
  ) => {
    if (!userData) return;
    const countField = field === 'downloads' ? 'downloadCount' : 'shareCount';
    const arr = (mediaItem[field] as string[] | undefined) || [];
    const newArr = arr.includes(userData.uid) ? arr : [...arr, userData.uid];
    const newCount = ((mediaItem[countField] as number | undefined) || 0) + 1;

    setMedia(prev => prev.map(m =>
      m.id === mediaItem.id ? { ...m, [field]: newArr, [countField]: newCount } : m
    ));
    setSelectedMedia(prev => prev && prev.id === mediaItem.id
      ? { ...prev, [field]: newArr, [countField]: newCount }
      : prev);

    try {
      const collection = mediaItem.id.startsWith('gallery_') ? 'gallery' : 'player_media';
      const docId = mediaItem.id.startsWith('gallery_') ? mediaItem.id.replace('gallery_', '') : mediaItem.id;
      await updateDocument(collection, docId, {
        [field]: newArr,
        [countField]: newCount,
      });
    } catch (error) {
      console.error(`Error recording ${field}:`, error);
    }
  };

  const handleDownload = async (m: PlayerMediaType) => {
    if (downloadingId) return; // one at a time
    const filename = m.fileName || `${m.playerName}-${m.type}.${m.type === 'video' ? 'mp4' : 'jpg'}`;
    setDownloadingId(m.id);
    setDownloadPercent(0);
    bumpEngagement(m, 'downloads');

    // Resolve the URL to download from.
    // - Stream videos: ask Stream to render an MP4 and grab that URL.
    // - Anything else (photos, legacy R2 videos): the existing `url` field.
    let sourceUrl = m.url;
    if (m.streamUid) {
      try {
        const dl = await getStreamDownloadUrl(m.streamUid);
        if (dl.ready) {
          sourceUrl = dl.url;
        } else {
          setDownloadingId(null);
          alert(`Your high-quality download is still being prepared (${dl.percent}% rendered). Try again in ~30 seconds.`);
          return;
        }
      } catch (err) {
        console.error('Stream download URL failed, falling back to HLS:', err);
        // Fall through with the HLS URL — useless as a download but at least
        // the helper will surface a clean error to the user.
      }
    }

    const result = await downloadFile(sourceUrl, filename, {
      onProgress: p => setDownloadPercent(p.percent),
    });
    setDownloadingId(null);
    setDownloadPercent(0);
    if (result.ok === false && result.reason === 'fetch-failed') {
      // Helper has already opened the file in a new tab as a fallback.
      // Let the user know why their save dialog didn't appear.
      alert("Your browser couldn't save this directly. The file opened in a new tab — long-press (mobile) or right-click (desktop) to save it.");
    }
  };

  // Attach the Cloudflare Stream SDK to the lightbox iframe so we can read
  // currentTime for the "set thumbnail to this frame" action. Re-runs whenever
  // the open clip changes.
  useEffect(() => {
    if (!selectedMedia?.streamUid || !lightboxIframeRef.current) {
      lightboxStreamPlayerRef.current = null;
      return;
    }
    let cancelled = false;
    loadStreamSdk()
      .then(() => {
        if (cancelled || !window.Stream || !lightboxIframeRef.current) return;
        lightboxStreamPlayerRef.current = window.Stream(lightboxIframeRef.current);
      })
      .catch(err => console.warn('Stream SDK load failed — Set Thumbnail disabled', err));
    return () => {
      cancelled = true;
      lightboxStreamPlayerRef.current = null;
    };
  }, [selectedMedia?.streamUid]);

  const handleSetThumbnailFromCurrentFrame = async () => {
    if (!selectedMedia?.streamUid) return;
    if (!canManageMedia) return;
    const player = lightboxStreamPlayerRef.current;
    if (!player) {
      alert('Player is still loading. Wait a moment, then try again.');
      return;
    }
    const t = Math.max(0, Math.floor(Number(player.currentTime) || 0));
    setSavingThumbnail(true);
    try {
      await updateDocument('player_media', selectedMedia.id, {
        posterTimeSeconds: t,
        updatedAt: new Date(),
      });
      // Optimistic local update so the UI flips immediately.
      setMedia(prev => prev.map(m => m.id === selectedMedia.id ? { ...m, posterTimeSeconds: t } : m));
      setSelectedMedia(prev => prev && prev.id === selectedMedia.id ? { ...prev, posterTimeSeconds: t } : prev);
      alert(`Thumbnail set to ${t}s into the clip.`);
    } catch (err) {
      console.error('Failed to set custom thumbnail', err);
      alert('Could not save the thumbnail. Please try again.');
    } finally {
      setSavingThumbnail(false);
    }
  };

  const handleLike = async (mediaItem: PlayerMediaType) => {
    if (!userData) return;
    const likes = mediaItem.likes || [];
    const alreadyLiked = likes.includes(userData.uid);
    const newLikes = alreadyLiked
      ? likes.filter(id => id !== userData.uid)
      : [...likes, userData.uid];

    // Optimistic update
    setMedia(prev => prev.map(m =>
      m.id === mediaItem.id ? { ...m, likes: newLikes, likeCount: newLikes.length } : m
    ));
    if (selectedMedia?.id === mediaItem.id) {
      setSelectedMedia({ ...mediaItem, likes: newLikes, likeCount: newLikes.length });
    }

    try {
      const collection = mediaItem.id.startsWith('gallery_') ? 'gallery' : 'player_media';
      const docId = mediaItem.id.startsWith('gallery_') ? mediaItem.id.replace('gallery_', '') : mediaItem.id;
      await updateDocument(collection, docId, {
        likes: newLikes,
        likeCount: newLikes.length,
      });
    } catch (error) {
      console.error('Error toggling like:', error);
      // Revert on error
      setMedia(prev => prev.map(m =>
        m.id === mediaItem.id ? { ...m, likes, likeCount: likes.length } : m
      ));
    }
  };

  const handleShare = async (mediaItem: PlayerMediaType) => {
    // Use the real Firestore doc ID (strip gallery_ prefix for gallery items)
    const docId = mediaItem.id.startsWith('gallery_') ? mediaItem.id.replace('gallery_', '') : mediaItem.id;
    const shareUrl = `${getShareOrigin()}/media/${encodeURIComponent(docId)}`;
    const shareData = {
      title: mediaItem.caption || `${mediaItem.playerName} - ${mediaItem.type}`,
      url: shareUrl,
    };
    let shared = false;
    try {
      if (navigator.share) {
        await navigator.share(shareData);
        shared = true;
      } else {
        await navigator.clipboard.writeText(shareUrl);
        alert('Link copied to clipboard!');
        shared = true;
      }
    } catch (error) {
      // User cancelled share or error
      if ((error as any)?.name !== 'AbortError') {
        try {
          await navigator.clipboard.writeText(shareUrl);
          alert('Link copied to clipboard!');
          shared = true;
        } catch {
          console.error('Error sharing:', error);
        }
      }
    }
    if (shared) bumpEngagement(mediaItem, 'shares');
  };

  const resetUploadForm = () => {
    setUploadPlayerId('');
    setUploadCaption('');
    setUploadFiles([]);
    setUploadTags([]);
    setUploadTaggedPlayers([]);
    setUploadGoalScorerId('');
    setUploadAssistByIds([]);
    setUploadGameId('');
    setUploadMomentType('');
    setUploadCountsForStats(true);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // Replace a video in-place: keeps Firestore doc ID, likes, tags, caption — only swaps the URL.
  // Works for migrating old Firebase videos to R2 AND for swapping in a re-edited cut later.
  const handleReplaceVideo = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedMedia) return;
    if (!canManageMedia) {
      alert('Only staff can replace clips for this team.');
      return;
    }
    if (!file.type.startsWith('video/')) {
      alert('Please choose a video file.');
      return;
    }
    const decision = checkVideoLimit(file);
    if (!decision.ok) {
      alert(decision.message);
      if (replaceFileInputRef.current) replaceFileInputRef.current.value = '';
      return;
    }
    // Warm-warn zone: mention the size once, up front. The confirm below
    // still fires with the replace-specific "likes/tags preserved" wording,
    // so we don't double-prompt if the file is under the warn threshold.
    if (decision.warn && decision.message) {
      if (!window.confirm(decision.message)) {
        if (replaceFileInputRef.current) replaceFileInputRef.current.value = '';
        return;
      }
    }

    const ok = window.confirm(
      `Replace this video with "${file.name}"?\n\nLikes, tags, and caption will be preserved.`
    );
    if (!ok) {
      if (replaceFileInputRef.current) replaceFileInputRef.current.value = '';
      return;
    }

    try {
      setReplacing(true);
      setReplaceProgress(0);
      const result = await uploadToStream(
        file,
        { name: selectedMedia.caption || file.name, playerId: selectedMedia.playerId, teamId: selectedMedia.teamId },
        (pct) => setReplaceProgress(pct),
      );

      const collection = selectedMedia.id.startsWith('gallery_') ? 'gallery' : 'player_media';
      const docId = selectedMedia.id.startsWith('gallery_') ? selectedMedia.id.replace('gallery_', '') : selectedMedia.id;
      await updateDocument(collection, docId, {
        url: result.hlsUrl,
        streamUid: result.uid,
        fileName: file.name,
        fileSize: file.size,
        contentType: file.type,
        storageProvider: 'stream',
        previousUrl: selectedMedia.url,
        replacedAt: new Date(),
      });

      // Update local state so lightbox + grid reflect new URL immediately
      const updated = { ...selectedMedia, url: result.hlsUrl, streamUid: result.uid, fileName: file.name, fileSize: file.size, contentType: file.type } as PlayerMediaType;
      setSelectedMedia(updated);
      setMedia(prev => prev.map(m => m.id === selectedMedia.id ? updated : m));
      alert('Video replaced.');
    } catch (err: any) {
      console.error('Replace failed:', err);
      alert(`Replace failed: ${err.message || err}`);
    } finally {
      setReplacing(false);
      setReplaceProgress(0);
      if (replaceFileInputRef.current) replaceFileInputRef.current.value = '';
    }
  };

  const toggleUploadTag = (tag: string) => {
    setUploadTags(prev => {
      if (prev.includes(tag)) return prev.filter(t => t !== tag);
      // Goal and Own Goal are mutually exclusive
      const without = (tag === 'Goal' || tag === 'Own Goal')
        ? prev.filter(t => t !== 'Goal' && t !== 'Own Goal')
        : prev;
      return [...without, tag];
    });
  };

  const toggleTaggedPlayer = (playerId: string) => {
    setUploadTaggedPlayers(prev => prev.includes(playerId) ? prev.filter(id => id !== playerId) : [...prev, playerId]);
  };

  const toggleEditTag = (tag: string) => {
    setEditingTags(prev => {
      if (!prev) return [tag];
      if (prev.includes(tag)) return prev.filter(t => t !== tag);
      const without = (tag === 'Goal' || tag === 'Own Goal')
        ? prev.filter(t => t !== 'Goal' && t !== 'Own Goal')
        : prev;
      return [...without, tag];
    });
  };

  const handleSaveTags = async () => {
    if (!selectedMedia || editingTags === null) return;
    if (!canManageMedia) return;
    const collection = selectedMedia.id.startsWith('gallery_') ? 'gallery' : 'player_media';
    const docId = selectedMedia.id.startsWith('gallery_') ? selectedMedia.id.replace('gallery_', '') : selectedMedia.id;

    // Same guard as handleUpload: if edited credits exist and there
    // is no game linked, warn about the double-count risk. Only
    // triggers on transitions INTO the risky state (adding credits
    // without a game); un-tagging or removing credits doesn't nag.
    {
      const isOwnGoalEdit = editingTags.includes('Own Goal');
      const isGoalTagEdit = editingTags.includes('Goal') || isOwnGoalEdit;
      const editHasScorer = isGoalTagEdit && !isOwnGoalEdit && !!(editingGoalScorerId || selectedMedia.playerId);
      const editHasAssists = isGoalTagEdit && editingAssistByIds.length > 0;
      const editHasCredits = editHasScorer || editHasAssists;
      if (editHasCredits && !editingGameId && recentGames.length > 0) {
        const scorerName = editHasScorer
          ? (players.find(p => p.id === (editingGoalScorerId || selectedMedia.playerId))?.name || 'a player')
          : null;
        const msg = editHasScorer && editHasAssists
          ? `This clip credits ${scorerName} with a goal plus ${editingAssistByIds.length} assist${editingAssistByIds.length === 1 ? '' : 's'} but isn't linked to a game.\n\nLink it to a game to avoid double-counting if the goal was already tapped in GameDay. Save anyway?`
          : editHasScorer
            ? `This clip credits ${scorerName} with a goal but isn't linked to a game.\n\nLink it to a game to avoid double-counting if the goal was already tapped in GameDay. Save anyway?`
            : `This clip carries assist credits but isn't linked to a game.\n\nLink it to a game to avoid double-counting if the play was already tapped in GameDay. Save anyway?`;
        if (!window.confirm(msg)) return;
      }
    }

    try {
      // Derive taggedPlayerIds from player name tags
      const taggedPlayerIds = players
        .filter(p => editingTags.includes(p.name) && p.id !== selectedMedia.playerId)
        .map(p => p.id);

      // Stats credits: only meaningful when 'Goal' tag is on
      const m = selectedMedia as any;
      // countsForStats respects the upload-time toggle. Undefined = true
      // for backwards-compat with pre-toggle docs. When the coach uploaded
      // with the toggle OFF, we preserve attribution + never bump stats,
      // regardless of what the edit modal does to tags/scorer/assists.
      const mediaCountsForStats = m.countsForStats !== false;
      const wasGoalClip = !!m.statsCredited && !!m.goalScorerId;
      const wasCreditedAssistIds: string[] = m.statsCreditedAssistIds || (wasGoalClip ? (m.assistByIds || []) : []);
      const isOwnGoal = editingTags.includes('Own Goal');
      const isGoalClip = editingTags.includes('Goal') || isOwnGoal;
      const newScorerId = (isGoalClip && !isOwnGoal) ? (editingGoalScorerId || selectedMedia.playerId) : undefined;
      const newAssistIds = isGoalClip ? editingAssistByIds.filter(id => id !== newScorerId) : [];

      const oldGameId: string | undefined = m.gameId;
      const newGameId = editingGameId || undefined;

      // 1. If the clip was previously linked to a game, scrub our markers off
      //    that game's timeline. Returns which credits had been "added" so we
      //    can roll back season stats if the game was already final.
      let priorAddedScorer = false;
      let priorAddedAssistIds: string[] = [];
      if (oldGameId) {
        try {
          const { detachClipCreditsFromGame } = await import('../utils/clipGameLink');
          const det = await detachClipCreditsFromGame(oldGameId, docId);
          priorAddedScorer = det.removedScorer;
          priorAddedAssistIds = det.removedAssistIds;
        } catch (e) { console.warn('detachClipCreditsFromGame failed', e); }
      }

      // 2. Compute the "old" stats footprint we need to undo. With a gameId
      //    link the clip itself only owns the credits that were *added*
      //    (attached credits never bumped season stats); without a link the
      //    clip owns everything it credited.
      const undoCredits = oldGameId
        ? {
            goalScorerId: priorAddedScorer ? m.goalScorerId : undefined,
            assistByIds: priorAddedAssistIds,
          }
        : (wasGoalClip
            ? { goalScorerId: m.goalScorerId, assistByIds: wasCreditedAssistIds }
            : {});

      // 3. Apply credits forward. Skip the whole forward path when the doc
      // was uploaded with countsForStats=false — attribution rides on the
      // doc for display, but the coach opted out of stats/XP/badges at
      // upload time and a no-op resave must not silently credit them.
      let willBumpScorerId: string | undefined;
      let willBumpAssistIds: string[] = [];
      if (mediaCountsForStats && (newScorerId || newAssistIds.length > 0) && newGameId) {
        try {
          // 2026-08-19 mirror of upload-path fix (3.9.419). Peek at
          // the game's live_games status FIRST — only attach to the
          // timeline for live/halftime/final. For scheduled or
          // never-started games, bump directly and skip the timeline
          // write. Otherwise the finalize step never runs and the
          // credit sits uncounted; if the coach later plays that
          // scheduled game live, the timeline clip entry would
          // double-count against their live tap.
          const { doc: fsDoc, getDoc: fsGetDoc } = await import('firebase/firestore');
          const { db: fsDb } = await import('../utils/firebase');
          const gameSnap = await fsGetDoc(fsDoc(fsDb, 'live_games', newGameId));
          const gameStatus: string = gameSnap.exists() ? String((gameSnap.data() as any).status || 'scheduled') : 'no-doc';

          if (gameStatus === 'live' || gameStatus === 'halftime' || gameStatus === 'final') {
            const { attachClipCreditsToGame } = await import('../utils/clipGameLink');
            const scorer = newScorerId ? players.find(p => p.id === newScorerId) : undefined;
            const assistsById: Record<string, { name?: string; jersey?: number }> = {};
            for (const aid of newAssistIds) {
              const ap = players.find(pp => pp.id === aid);
              if (ap) assistsById[aid] = { name: ap.name, jersey: ap.jerseyNumber };
            }
            const res = await attachClipCreditsToGame({
              gameId: newGameId,
              mediaId: docId,
              clipUrl: selectedMedia.url,
              scorerId: newScorerId,
              scorerName: scorer?.name,
              scorerJersey: scorer?.jerseyNumber,
              assistIds: newAssistIds,
              assistsById,
              recordedBy: userData?.uid,
              recordedByName: userData?.name,
            });
            if (res.status === 'final') {
              // Finalize won't re-run; bump only what we newly ADDED
              // to the timeline (attached credits were already counted).
              willBumpScorerId = (res.addedScorer && res.countsToStats) ? newScorerId : undefined;
              willBumpAssistIds = res.countsToStats ? res.addedAssistIds : [];
            }
            // live / halftime → defer to imminent finalize.
          } else {
            // scheduled or no-doc → bump immediately, don't touch timeline.
            willBumpScorerId = newScorerId;
            willBumpAssistIds = newAssistIds;
          }
        } catch (e) {
          console.warn('clip-edit game link failed; falling back to direct bump', e);
          willBumpScorerId = newScorerId;
          willBumpAssistIds = newAssistIds;
        }
      } else if (mediaCountsForStats && (newScorerId || newAssistIds.length > 0)) {
        willBumpScorerId = newScorerId;
        willBumpAssistIds = newAssistIds;
      }

      await applyStatsDiff(
        undoCredits,
        (willBumpScorerId || willBumpAssistIds.length > 0)
          ? { goalScorerId: willBumpScorerId, assistByIds: willBumpAssistIds }
          : {},
        newGameId,
      );

      // Coach-only "Feature in From Your Coach" toggle. Coaches can
      // flip it inside the tag editor; non-coaches never see the row
      // so their save round-trip must preserve whatever value already
      // lives on the doc (don't stomp a coach's pin because a manager
      // fixed a tag).
      const prevFeatured = (m as any).featuredByCoach === true;
      const shouldWriteFeatured = isUserCoach && (editingFeaturedByCoach !== prevFeatured);
      const featuredPatch = shouldWriteFeatured
        ? (editingFeaturedByCoach
            ? { featuredByCoach: true, featuredByCoachAt: new Date() }
            : { featuredByCoach: null, featuredByCoachAt: null })
        : {};

      const update: any = {
        tags: editingTags,
        taggedPlayerIds: taggedPlayerIds.length > 0 ? taggedPlayerIds : [],
        goalScorerId: newScorerId || null,
        assistByIds: newAssistIds.length > 0 ? newAssistIds : [],
        statsCredited: !!(willBumpScorerId),
        statsCreditedAssistIds: willBumpAssistIds,
        gameId: newGameId || null,
        isOwnGoal: isOwnGoal ? true : null,
        // Preserve the upload-time toggle when it was explicitly set. An
        // explicit false stays false so the next edit-save round-trip
        // keeps skipping the stat bump; legacy undefined stays undefined
        // (reads as true, matches pre-toggle behavior).
        ...(m.countsForStats === false ? { countsForStats: false } : {}),
        ...featuredPatch,
      };
      await updateDocument(collection, docId, update);

      // Email + push parents of NEWLY tagged players only
      try {
        const prevTaggedIds: string[] = (selectedMedia as any).taggedPlayerIds || [];
        const newlyTagged = taggedPlayerIds.filter(id => !prevTaggedIds.includes(id));
        if (newlyTagged.length > 0 && userData) {
          const { getParentEmailsForPlayer, tplClipUploaded, sendEmailBatch, sendPushToPlayerParents } = await import('../utils/notify');
          const isVideo = (selectedMedia as any).type === 'video';
          const messages: any[] = [];
          const sentTo = new Set<string>();
          for (const pid of newlyTagged) {
            const tp = players.find(pp => pp.id === pid);
            if (!tp) continue;
            const parents = await getParentEmailsForPlayer(pid, 'clip');
            const { subject, html } = tplClipUploaded({
              playerName: tp.name,
              uploaderName: userData.name,
              isVideo,
              caption: (selectedMedia as any).caption || undefined,
              signature: {
                name: userData.name,
                role: isUserCoach ? ((userData as any).coachLevel === 'assistant_coach' ? 'Assistant Coach' : 'Coach') : undefined,
                teamName: selectedTeam?.name,
                email: userData.email,
                avatarUrl: (userData as any).photoURL || (userData as any).profilePhotoUrl,
              },
            });
            for (const p of parents) {
              if (sentTo.has(p.email)) continue;
              sentTo.add(p.email);
              messages.push({ to: p.email, subject, html });
            }
            sendPushToPlayerParents(pid, {
              title: `${tp.name} tagged in a ${isVideo ? 'clip' : 'photo'}`,
              body: (selectedMedia as any).caption || `Tagged by ${userData.name}`,
              path: `/player/${pid}`,
            }, 'clip');
          }
          if (messages.length > 0) sendEmailBatch(messages);
        }
      } catch (e) { console.warn('tag-add notify failed', e); }

      // Update local state
      const localFeaturedPatch: any = shouldWriteFeatured
        ? (editingFeaturedByCoach
            ? { featuredByCoach: true, featuredByCoachAt: new Date() }
            : { featuredByCoach: undefined, featuredByCoachAt: undefined })
        : {};
      const localPatch: any = { tags: editingTags, taggedPlayerIds, goalScorerId: newScorerId, assistByIds: newAssistIds, statsCredited: !!willBumpScorerId, statsCreditedAssistIds: willBumpAssistIds, gameId: newGameId, isOwnGoal, ...localFeaturedPatch };
      setMedia(prev => prev.map(m2 => m2.id === selectedMedia.id ? { ...m2, ...localPatch } as PlayerMediaType : m2));
      setSelectedMedia({ ...selectedMedia, ...localPatch } as PlayerMediaType);
      setEditingTags(null);
      setEditingGoalScorerId('');
      setEditingAssistByIds([]);
      setEditingGameId('');
      setEditingFeaturedByCoach(false);
    } catch (err) {
      console.error('Error saving tags:', err);
      alert('Failed to save tags.');
    }
  };

  // NOTE: All highlights-tab derived data (filter chains, per-player
  // counts, top-plays, recent-highlights, etc) moved into the Netflix
  // rows component (HighlightsNetflixTab) as part of the redesign.
  // Only the upload-flow helpers below remain here.

  // Video size cap lives in src/utils/streamUpload.ts (checkVideoLimit).
  const MAX_IMAGE_SIZE = 10 * 1024 * 1024; // 10MB

  const compressImage = (file: File): Promise<File> => {
    return new Promise((resolve) => {
      if (file.size <= 1024 * 1024) { resolve(file); return; } // Skip if under 1MB
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const canvas = document.createElement('canvas');
        const MAX_DIM = 1920;
        let { width, height } = img;
        if (width > MAX_DIM || height > MAX_DIM) {
          const ratio = Math.min(MAX_DIM / width, MAX_DIM / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => {
          if (blob && blob.size < file.size) {
            resolve(new File([blob], file.name, { type: 'image/jpeg' }));
          } else {
            resolve(file);
          }
        }, 'image/jpeg', 0.8);
      };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    });
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    // Filter valid types
    const valid = files.filter(f =>
      f.type.startsWith('image/') || f.type.startsWith('video/')
    );
    if (valid.length !== files.length) {
      alert('Some files were skipped. Only images and videos are allowed.');
    }
    // Videos over the hard cap: block each with warm copy, drop from the
    // batch, and keep going so a bulk pick with multiple oversized clips
    // doesn't leave any staged. Images still get their local 10 MB cap.
    const tooBigVideos = new Set<File>();
    for (const v of valid.filter(f => f.type.startsWith('video/'))) {
      const decision = checkVideoLimit(v);
      if (!decision.ok) {
        alert(decision.message);
        tooBigVideos.add(v);
      }
    }
    let kept = valid.filter(f => !tooBigVideos.has(f));

    const oversizedImages = kept.filter(f =>
      f.type.startsWith('image/') && f.size > MAX_IMAGE_SIZE
    );
    if (oversizedImages.length > 0) {
      alert(`${oversizedImages.length} photo(s) are too large. Photos must be under 10 MB.`);
      kept = kept.filter(f => !oversizedImages.includes(f));
    }

    // Warm-warn zone (100-500 MB): confirm per video. Canceling drops just
    // that clip from the batch, not the entire pick — so a small photo
    // selected alongside a long video still stages when the coach bails.
    const skippedWarnVideos = new Set<File>();
    for (const v of kept.filter(f => f.type.startsWith('video/'))) {
      const decision = checkVideoLimit(v);
      if (decision.ok && decision.warn && decision.message) {
        if (!window.confirm(decision.message)) skippedWarnVideos.add(v);
      }
    }
    setUploadFiles(kept.filter(f => !skippedWarnVideos.has(f)));
  };

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  if (loading) return <DataGate when="loading" />;

  return (
    <div className="min-h-screen bg-surface-base">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {/* Page title — v5 header polish: bigger title (text-4xl
            font-black), drop the HIGHLIGHTS · MOMENTS · MEMORIES
            eyebrow (redundant with the tab bar directly below), add
            a subtle red accent stripe so the header has weight
            without volume. */}
        <div className="mb-4">
          <h1 className="text-3xl sm:text-4xl font-black text-ink-primary leading-tight">Media</h1>
          <span className="mt-2 block w-12 h-0.5 bg-brand-primary rounded-full" aria-hidden />
        </div>

        {/* ── TABS + LINK + UPLOAD ──────────────────────────────────
            v6 iteration: segmented-control chrome. Old bare-text + floating
            underline had no visual weight and read as 4 pieces of copy with
            a pencil line under one. New shape is a recessed rounded track
            (bg-surface-raised inside a ring) with an elevated pill for the
            active tab (bg-surface-elevated + shadow-sm + inner ring). CTAs
            now live on their own row so the tab strip has clean edges and
            the underline no longer dilutes into the Link/Upload buttons.
            Works in both themes because bg-surface-raised / -elevated flip
            per token layer.

            Note on order: ReelKickr sits inline but is NAVIGATION not a
            tab state — tap fires navigate('/highlights'). It never renders
            as "active" here because /media never sets activeTab to it. */}
        <div className="flex items-center justify-between flex-wrap gap-3 mb-6">
          {/* 2026-09-13 reframe: 4-tab primary — Games (default) /
              Players (per-player experience) / Highlights (flat wall
              + game-grouped view) / Collections (placeholder for
              curated coach playlists). Full Games + Photos + Reelkickr
              still reachable — Full Games stays as its own view mode
              accessed from a game card's full-game tile, Photos via
              the 5th "Photos" chip below the primary tabs on wide
              screens, Reelkickr via the tab-bar route unchanged. */}
          {/* Tab row — Patrick 2026-09-14: "clean up the pills so it
              shows all across the top." At 375px the wrapped 2-row
              layout was ugly; now single-row via smaller padding +
              tighter font + trimmed labels ("Full Games" → "Full"),
              with an overflow-x-auto safety valve for edge cases
              (400% zoom, older iPhone SE at ~320px). */}
          <div
            role="tablist"
            aria-label="Media sections"
            className="flex items-center gap-0.5 p-1 rounded-2xl bg-surface-raised ring-1 ring-line-default/15 shadow-inner overflow-x-auto scrollbar-hide"
          >
            {([
              { key: 'games',       label: 'Games' },
              { key: 'highlights',  label: 'Reels' },
              { key: 'fullgames',   label: 'Full' },
              { key: 'photos',      label: 'Photos' },
              { key: 'collections', label: 'Sets' },
            ] as const).map(t => (
              <button
                key={t.key}
                role="tab"
                aria-selected={activeTab === t.key}
                onClick={() => setActiveTab(t.key)}
                className={`shrink-0 px-2.5 py-1.5 rounded-xl text-xs font-black uppercase tracking-wide transition-all ${
                  activeTab === t.key
                    ? 'bg-brand-primary text-white shadow-sm'
                    : 'text-ink-secondary hover:text-ink-primary'
                }`}
              >
                {t.label}
              </button>
            ))}
            {/* ReelKickr — navigates to the fullscreen TikTok-style
                feed at /highlights. Distinct tint so it reads as a
                launch point rather than an in-page section. Play
                glyph reinforces "opens another surface." */}
            <button
              role="tab"
              aria-selected={false}
              onClick={() => navigate('/highlights')}
              className="shrink-0 ml-auto px-2.5 py-1.5 rounded-xl text-xs font-black uppercase tracking-wide transition-all bg-brand-primary/10 text-brand-primary hover:bg-brand-primary/20 flex items-center gap-1"
              title="Open the fullscreen ReelKickr feed"
              aria-label="Open ReelKickr"
            >
              <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <polygon points="6 4 20 12 6 20 6 4" />
              </svg>
              Reel
            </button>
          </div>
          <div className="flex items-center gap-2">
            {(activeTab === 'highlights' || activeTab === 'games') && canManageMedia && (
              <>
                <button
                  onClick={() => setShowEmbedModal(true)}
                  className="bg-surface-elevated text-ink-primary ring-1 ring-line-default/15 hover:bg-line-default/[0.08] px-3 py-2 rounded-lg text-sm font-bold transition-colors flex items-center gap-1.5"
                  title="Paste a YouTube or Trace link"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                  <span className="hidden sm:inline">Link</span>
                </button>
                <button
                  onClick={openUploadFlow}
                  className="bg-brand-primary hover:bg-brand-primary-soft text-ink-primary px-4 py-2 rounded-lg text-sm font-bold transition-colors flex items-center gap-1.5"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                  </svg>
                  <span className="hidden sm:inline">Upload</span>
                </button>
              </>
            )}
          </div>
        </div>

        {activeTab === 'games' ? (
          <MediaGamesTab
            media={media}
            players={players}
            events={allTeamEvents}
            fullGames={fullGames}
            matchVotings={matchVotings}
            selectedTeam={selectedTeam}
            onOpenLightbox={(clipId: string) => {
              const target = media.find(m => m.id === clipId);
              if (target) setSelectedMedia(target);
            }}
            onOpenFullGame={(fgId: string) => navigate(`/full-games?game=${fgId}`)}
          />
        ) : activeTab === 'collections' ? (
          <div className="text-center py-16 bg-surface-elevated rounded-2xl ring-1 ring-line-default/10">
            <div className="mx-auto w-14 h-14 rounded-2xl bg-brand-primary/15 ring-1 ring-brand-primary-soft/30 text-brand-primary-soft flex items-center justify-center mb-4">
              <svg className="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
            </div>
            <h3 className="text-lg font-black text-ink-primary">Collections</h3>
            <p className="text-sm text-ink-primary/60 mt-1.5 max-w-xs mx-auto leading-snug">
              Coach-curated named playlists — "Season Best Goals," "Defensive Masterclass," etc. Coming soon.
            </p>
          </div>
        ) : activeTab === 'fullgames' ? (
          <div className="bg-surface-elevated rounded-2xl overflow-hidden">
            <FullGames />
          </div>
        ) : activeTab === 'photos' ? (
          <div className="-mx-4 sm:-mx-6 lg:-mx-8">
            <PhotosTab
              players={players}
              events={allTeamEvents}
            />
          </div>
        ) : (
          <HighlightsNetflixTab
            media={media}
            players={players}
            events={allTeamEvents}
            fullGames={fullGames}
            canManageMedia={canManageMedia}
            isUserCoach={isUserCoach}
            selectedTeam={selectedTeam}
            parentKidPlayerId={parentLinkedPlayerId}
            onOpenLightbox={(clipId: string) => {
              // Mirror the deep-link handler above: look up the clip
              // by id and open the existing inline lightbox. Card taps
              // must never leave the Media page (no navigate to
              // /highlights); ReelKickr is a separate tab-bar entry.
              const target = media.find(m => m.id === clipId);
              if (target) setSelectedMedia(target);
            }}
            onFeatureClip={isUserCoach ? async (clipId: string) => {
              // One-tap "Feature this" from the grid card. Optimistic:
              // flip local state first so the ghost pill hides
              // immediately, then persist. On failure, roll back and
              // yell — the card re-renders with the ghost pill back.
              const target = media.find(m => m.id === clipId);
              if (!target) return;
              const now = new Date();
              setMedia(prev => prev.map(m => m.id === clipId
                ? ({ ...m, featuredByCoach: true, featuredByCoachAt: now } as PlayerMediaType)
                : m));
              try {
                const collectionName = clipId.startsWith('gallery_') ? 'gallery' : 'player_media';
                const docId = clipId.startsWith('gallery_') ? clipId.replace('gallery_', '') : clipId;
                await updateDocument(collectionName, docId, {
                  featuredByCoach: true,
                  featuredByCoachAt: now,
                });
              } catch (err) {
                console.error('Failed to feature clip:', err);
                setMedia(prev => prev.map(m => m.id === clipId
                  ? ({ ...m, featuredByCoach: (target as any).featuredByCoach, featuredByCoachAt: (target as any).featuredByCoachAt } as PlayerMediaType)
                  : m));
                alert('Could not feature that clip. Try again from the clip’s edit menu.');
              }
            } : undefined}
          />
        )}

        <EmbedMediaModal
          isOpen={showEmbedModal}
          onClose={() => setShowEmbedModal(false)}
          players={players.map(p => ({ id: p.id, name: p.name }))}
          onSubmit={async (payload) => {
            if (!userData || !selectedTeamId) throw new Error('Missing context');
            // YouTube has predictable thumbnail URLs — pull them from
            // img.youtube.com so the gallery card has something to show
            // instead of a black square. Trace doesn't expose a public
            // thumbnail URL pattern, so its thumbnails stay placeholder.
            let thumbnailUrl: string | undefined;
            if (payload.source === 'youtube') {
              // Match nocookie OR standard host — EmbedMediaModal now
              // bakes nocookie into new writes.
              const m = payload.embedUrl.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]{11})/);
              if (m) thumbnailUrl = `https://img.youtube.com/vi/${m[1]}/hqdefault.jpg`;
            }
            const isTeamHl = (payload as any).teamHighlight === true;
            const mediaDoc: any = {
              playerId: payload.playerId,
              playerName: payload.playerName,
              ...(isTeamHl ? { teamHighlight: true } : {}),
              teamId: selectedTeamId,
              url: payload.url,
              embedUrl: payload.embedUrl,
              source: payload.source,
              thumbnailUrl,
              type: 'video',
              caption: payload.caption || undefined,
              uploadedBy: userData.uid,
              uploadedByName: userData.name || 'Coach',
              fileSize: 0,
              fileName: payload.source === 'youtube' ? 'YouTube link' : payload.source === 'trace' ? 'Trace highlight' : 'External video',
              contentType: 'video/embed',
              tags: ['Highlight'],
              // Team highlights don't carry a tagged-players list —
              // the sentinel 'team' id would show up as a broken
              // avatar chip on downstream cards.
              ...(isTeamHl ? {} : { taggedPlayerIds: [payload.playerId] }),
            };
            await addPlayerMedia(mediaDoc);
            // Push parents — same template as a real upload so the
            // notification carries the same weight.
            // Team highlights: skip the per-player parent notification
            // path. Parents will see the compilation on the game detail
            // page (EventHighlights) + the team wall auto-post. A push
            // for every kid's parent on every team-wide reel would be
            // noise; a general "team highlight posted" broadcast is
            // future work if needed.
            if (!isTeamHl) {
              try {
                const { getParentEmailsForPlayer, tplClipUploaded, sendEmailBatch, sendPushToPlayerParents } = await import('../utils/notify');
                const parents = await getParentEmailsForPlayer(payload.playerId, 'clip');
                if (parents.length > 0) {
                  const { subject, html } = tplClipUploaded({
                    playerName: payload.playerName,
                    uploaderName: userData.name || 'Coach',
                    isVideo: true,
                    caption: payload.caption,
                    signature: {
                      name: userData.name || 'Coach',
                      role: isUserCoach ? ((userData as any).coachLevel === 'assistant_coach' ? 'Assistant Coach' : 'Coach') : undefined,
                      teamName: selectedTeam?.name,
                      email: userData.email,
                      avatarUrl: (userData as any).photoURL || (userData as any).profilePhotoUrl,
                    },
                  });
                  sendEmailBatch(parents.map(p => ({ to: p.email, subject, html })));
                }
                sendPushToPlayerParents(payload.playerId, {
                  title: `${payload.playerName}: new clip`,
                  body: payload.caption || `Shared by ${userData.name || 'Coach'}`,
                  path: `/player/${payload.playerId}`,
                }, 'clip');
              } catch (e) { console.warn('embed notify failed', e); }
            }
          }}
        />

        {/* Upload Modal */}
        {showUploadModal && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-surface-elevated rounded-xl shadow-xl max-w-lg w-full max-h-[calc(100vh-2rem)] overflow-y-auto overscroll-contain">
              <div className="p-6">
                <h2 className="text-xl font-bold text-ink-primary mb-4">Upload Player Media</h2>
                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-ink-primary/85 mb-1">Player *</label>
                    <select
                      value={uploadPlayerId}
                      onChange={e => setUploadPlayerId(e.target.value)}
                      className="w-full px-3 py-2 bg-surface-input text-ink-primary border border-line-default/15 rounded-lg focus:ring-2 focus:ring-brand-primary"
                    >
                      <option value="">Select player...</option>
                      {/* Team option — for compilation reels (defense
                          montage, saves reel, etc). No stats, no XP —
                          just a categorized clip tied to the whole
                          squad. Kept at the top so it reads as a
                          first-class option, not a footnote. */}
                      <option value="__team__">Team (whole squad, no stats)</option>
                      {players.map(p => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-ink-primary/85 mb-1">Files (Photos & Videos)</label>
                    <input
                      ref={fileInputRef}
                      type="file"
                      multiple
                      accept="image/*,video/*"
                      onChange={handleFileSelect}
                      className="w-full text-sm text-ink-primary/65"
                    />
                    {uploadFiles.length > 0 && (
                      <p className="text-xs text-ink-primary/50 mt-1">
                        {uploadFiles.length} file{uploadFiles.length !== 1 ? 's' : ''} selected ({
                          formatFileSize(uploadFiles.reduce((s, f) => s + f.size, 0))
                        })
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-ink-primary/85 mb-1">Caption</label>
                    <input
                      type="text"
                      value={uploadCaption}
                      onChange={e => setUploadCaption(e.target.value)}
                      className="w-full px-3 py-2 bg-surface-input text-ink-primary placeholder:text-ink-primary/45 border border-line-default/15 rounded-lg focus:ring-2 focus:ring-brand-primary"
                      placeholder="Optional caption..."
                    />
                  </div>
                  {/* Highlight picker — coach-only display tag.
                      Explicitly NOT a stat entry: no XP, no badges,
                      no live-game write. Copy calls this out so a
                      coach never confuses it with the Goal/Assist
                      tag row below (which DOES bump stats). */}
                  {isUserCoach && (
                    <div className="rounded-2xl bg-surface-elevated ring-1 ring-line-default/15 p-3 sm:p-4">
                      <div className="flex items-baseline justify-between mb-1">
                        <label className="text-sm font-bold text-ink-primary">Tag this moment</label>
                        <span className="text-[10px] font-black tracking-widest uppercase text-ink-primary/45">Display only</span>
                      </div>
                      <p className="text-xs text-ink-primary/60 mb-3 leading-snug">
                        Optional. This tags the clip so it surfaces under the Moments filter. It does not count as a stat or grant XP. Use the Goal or Assist tag below for stats.
                      </p>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {([
                          { key: '' as const,        label: 'None',      hint: 'Just a clip' },
                          ...MOMENT_TYPES.map(m => ({ key: m.key, label: m.short, hint: m.hint })),
                        ]).map(opt => {
                          const on = uploadMomentType === (opt.key as MomentType | '');
                          return (
                            <button
                              key={opt.key || 'none'}
                              type="button"
                              onClick={() => setUploadMomentType(opt.key as MomentType | '')}
                              className={`flex flex-col items-center justify-center gap-1.5 rounded-xl p-3 text-center transition ring-1 ${
                                on
                                  ? 'bg-brand-primary/15 ring-brand-primary-soft/60 text-ink-primary'
                                  : 'bg-transparent ring-line-default/15 text-ink-primary/70 hover:bg-line-default/[0.05]'
                              }`}
                            >
                              <span className={on ? 'text-brand-primary-soft' : 'text-ink-primary/55'}>
                                {opt.key === '' ? (
                                  <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                                    <path d="M4 4l16 16" />
                                    <circle cx="12" cy="12" r="9" />
                                  </svg>
                                ) : (
                                  <MomentIcon kind={opt.key as 'goal' | 'assist' | 'big_play'} />
                                )}
                              </span>
                              <span className="text-xs font-bold leading-none">{opt.label}</span>
                              <span className="text-[10px] text-ink-primary/45 leading-tight">{opt.hint}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  <div>
                    <label className="block text-sm font-medium text-ink-primary/85 mb-1">Tags</label>
                    <div className="flex flex-wrap gap-1.5">
                      {ACTIVITY_TAGS.map(tag => (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => toggleUploadTag(tag)}
                          className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                            uploadTags.includes(tag)
                              ? 'bg-brand-primary text-white'
                              : 'bg-line-default/[0.08] text-ink-primary/65 hover:bg-line-default/[0.1]'
                          }`}
                        >
                          {tag}
                        </button>
                      ))}
                    </div>
                  </div>
                  {(uploadTags.includes('Goal') || uploadTags.includes('Own Goal')) && players.length > 0 && (
                    <div className="rounded-lg border border-brand-primary-soft/30 bg-brand-primary/10 p-3 space-y-3">
                      {uploadTags.includes('Own Goal') && (
                        <div className="text-xs text-rose-300 bg-rose-500/15 border border-rose-400/30 rounded px-2 py-1.5">
                          🥅 <strong>Own goal:</strong> team gets +1, no scorer credit. Award the assist below if applicable.
                        </div>
                      )}
                      {!uploadTags.includes('Own Goal') && (
                        <div>
                          <label className="block text-sm font-medium text-ink-primary/85 mb-1">⚽ Goal scorer</label>
                          <div className="flex flex-wrap gap-1.5">
                            {players.map(p => {
                              const isSel = (uploadGoalScorerId || uploadPlayerId) === p.id;
                              return (
                                <button
                                  key={p.id}
                                  type="button"
                                  onClick={() => setUploadGoalScorerId(p.id)}
                                  className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                                    isSel ? 'bg-brand-primary text-white' : 'bg-surface-elevated text-ink-primary/65 border border-line-default/10 hover:bg-line-default/[0.05]'
                                  }`}
                                >
                                  {p.name}
                                </button>
                              );
                            })}
                          </div>
                          <p className="text-xs text-ink-primary/50 mt-1">Defaults to the player this clip is for. +1 to their goals.</p>
                        </div>
                      )}
                      <div>
                        <label className="block text-sm font-medium text-ink-primary/85 mb-1">🅰️ Assisted by <span className="text-ink-primary/40 font-normal">(optional)</span></label>
                        <div className="flex flex-wrap gap-1.5">
                          {players
                            .filter(p => uploadTags.includes('Own Goal') || p.id !== (uploadGoalScorerId || uploadPlayerId))
                            .map(p => {
                              const isSel = uploadAssistByIds.includes(p.id);
                              return (
                                <button
                                  key={p.id}
                                  type="button"
                                  onClick={() => setUploadAssistByIds(prev => isSel ? prev.filter(x => x !== p.id) : [...prev, p.id])}
                                  className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                                    isSel ? 'bg-violet-600 text-white' : 'bg-surface-elevated text-ink-primary/65 border border-line-default/10 hover:bg-line-default/[0.05]'
                                  }`}
                                >
                                  {p.name}
                                </button>
                              );
                            })}
                        </div>
                        <p className="text-xs text-ink-primary/50 mt-1">Each pick gets +1 to their assists.</p>
                      </div>
                      {isUserCoach && (
                        <div className="flex items-start gap-3 pt-3 border-t border-line-default/15">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={uploadCountsForStats}
                            aria-label="Count toward stats"
                            onClick={() => setUploadCountsForStats(v => !v)}
                            className={`shrink-0 relative inline-flex h-6 w-11 items-center rounded-full transition ${
                              uploadCountsForStats ? 'bg-brand-primary' : 'bg-line-default/25'
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 rounded-full bg-white shadow transform transition ${
                                uploadCountsForStats ? 'translate-x-6' : 'translate-x-1'
                              }`}
                            />
                          </button>
                          <div className="flex-1 min-w-0">
                            <div className="text-sm font-bold text-ink-primary leading-tight">Count toward stats</div>
                            <p className="text-xs text-ink-primary/60 mt-0.5 leading-snug">
                              {uploadCountsForStats
                                ? 'Adds to their season stats. Earns XP, may unlock a badge.'
                                : 'Just a highlight. No stats change, and the scorer chip still shows on the clip.'}
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {recentGames.length > 0 && (
                    <div>
                      <label className="block text-sm font-medium text-ink-primary/85 mb-1">
                        Link to game <span className="text-ink-primary/40 font-normal">(optional, prevents double-counting)</span>
                      </label>
                      <select
                        value={uploadGameId}
                        onChange={e => setUploadGameId(e.target.value)}
                        className="w-full px-3 py-2 bg-surface-input text-ink-primary rounded-xl border border-line-default/15 focus:border-brand-primary focus:ring-2 focus:ring-brand-primary/20 text-sm"
                      >
                        <option value="">— Not linked —</option>
                        {recentGames.map(g => <option key={g.id} value={g.id}>{g.label}</option>)}
                      </select>
                      <p className="text-xs text-ink-primary/50 mt-1">If the coach already tapped this goal on Game Day, linking attaches your clip without doubling stats.</p>
                    </div>
                  )}
                  {players.length > 1 && (
                    <div className="rounded-xl bg-brand-primary/[0.05] ring-1 ring-brand-primary-soft/20 p-3">
                      <div className="flex items-baseline justify-between mb-2">
                        <label className="text-sm font-bold text-ink-primary/85">
                          Who's in this clip?
                          {uploadTaggedPlayers.length > 0 && (
                            <span className="ml-2 text-[10px] font-black text-brand-primary-soft tabular-nums">{uploadTaggedPlayers.length}</span>
                          )}
                        </label>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setUploadTaggedPlayers(players.filter(p => p.id !== uploadPlayerId).map(p => p.id))}
                            className="text-[10px] font-black tracking-widest uppercase text-brand-primary-soft hover:text-brand-primary px-2 py-1"
                          >
                            Tag all
                          </button>
                          <span className="text-ink-primary/25">·</span>
                          <button
                            type="button"
                            onClick={() => setUploadTaggedPlayers([])}
                            className="text-[10px] font-black tracking-widest uppercase text-ink-primary/50 hover:text-ink-primary px-2 py-1"
                          >
                            Clear
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-4 sm:grid-cols-6 gap-1.5">
                        {players
                          .filter(p => p.id !== uploadPlayerId)
                          .map(p => {
                            const on = uploadTaggedPlayers.includes(p.id);
                            return (
                              <button
                                key={p.id}
                                type="button"
                                onClick={() => toggleTaggedPlayer(p.id)}
                                className={`flex flex-col items-center gap-1 p-1.5 rounded-lg transition ring-1 ${
                                  on
                                    ? 'bg-brand-primary/20 ring-brand-primary-soft/60'
                                    : 'bg-transparent ring-line-default/10 hover:bg-line-default/[0.05]'
                                }`}
                              >
                                <div className={`relative w-11 h-11 rounded-full overflow-hidden flex-shrink-0 ${on ? 'ring-2 ring-brand-primary-soft' : 'ring-1 ring-line-default/15'}`}>
                                  {(p as any).profilePhotoUrl ? (
                                    <img loading="lazy" decoding="async" src={(p as any).profilePhotoUrl} alt="" className="w-full h-full object-cover" />
                                  ) : (
                                    <div className="w-full h-full bg-line-default/10 flex items-center justify-center">
                                      <span className="text-[13px] font-black text-ink-primary/70">
                                        {(p.jerseyNumber != null) ? `#${p.jerseyNumber}` : (p.name || '?').charAt(0).toUpperCase()}
                                      </span>
                                    </div>
                                  )}
                                  {on && (
                                    <div className="absolute inset-0 bg-brand-primary/30 flex items-center justify-center">
                                      <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                                        <polyline points="20 6 9 17 4 12" />
                                      </svg>
                                    </div>
                                  )}
                                </div>
                                <span className={`text-[10px] font-bold leading-tight truncate w-full text-center ${on ? 'text-ink-primary' : 'text-ink-primary/60'}`}>
                                  {(p.name || '').split(' ')[0]}
                                </span>
                              </button>
                            );
                          })}
                      </div>
                      <p className="text-[10px] text-ink-primary/40 mt-2">Tap a face to tag them in this clip. Each tagged player's family gets a push.</p>
                    </div>
                  )}
                  {uploading && (
                    <div>
                      {compressionStatus && (
                        <div className="mb-2 flex items-center space-x-2">
                          <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-charcoal-600"></div>
                          <p className="text-sm text-ink-primary/85 font-medium">{compressionStatus}</p>
                        </div>
                      )}
                      <div className="w-full bg-line-default/15 rounded-full h-2">
                        <div className="h-2 rounded-full bg-brand-primary transition-all" style={{ width: `${uploadProgress}%` }} />
                      </div>
                      <p className="text-xs text-ink-primary/50 mt-1">
                        {compressionStatus ? 'Optimizing for mobile playback...' : `Uploading... ${uploadProgress}%`}
                      </p>
                    </div>
                  )}
                </div>
                <div className="flex justify-end space-x-3 mt-6">
                  <button
                    onClick={() => { resetUploadForm(); setShowUploadModal(false); }}
                    disabled={uploading}
                    className="px-4 py-2 border border-line-default/15 rounded-lg text-ink-primary/85 hover:bg-line-default/[0.05] disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handleUpload}
                    disabled={uploading || !uploadPlayerId || uploadFiles.length === 0}
                    className="px-4 py-2 bg-brand-primary text-white rounded-lg hover:bg-brand-primary-dim disabled:opacity-50"
                  >
                    {uploading ? 'Uploading...' : 'Upload'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Lightbox */}
        {selectedMedia && (
          <div
            className="fixed inset-0 bg-black/95 flex flex-col items-center justify-center z-50 p-2 sm:p-4"
            onClick={() => { setSelectedMedia(null); setEditingTags(null); }}
          >
            {/* Close button. w-14 h-14 (56px) exceeds Apple HIG 44pt
                minimum comfortably. Safe-area-inset-top keeps it clear
                of the iOS notch on Capacitor shells. bg-black/70 + ring
                gives real contrast against the dim-video background so
                the target is visible even mid-playback. */}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); setSelectedMedia(null); setEditingTags(null); }}
              aria-label="Close"
              className="absolute right-3 z-[60] w-14 h-14 flex items-center justify-center rounded-full bg-black/70 hover:bg-black/85 active:bg-black text-white ring-1 ring-white/25 shadow-lg transition"
              style={{ top: 'max(0.75rem, env(safe-area-inset-top))' }}
            >
              <svg className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
            <div className="max-w-4xl w-full flex flex-col items-center" onClick={e => e.stopPropagation()}>
              {selectedMedia.type === 'video' ? (
                (selectedMedia as any).source === 'youtube' ? (() => {
                  // Try inline via SmartEmbed; falls back to poster-
                  // card + external open if YouTube's iframe API
                  // posts a fatal error (100/101/150/153) or never
                  // signals ready. Restores in-app playback for the
                  // videos that DO work in Capacitor's WebView (most)
                  // without ever leaking YouTube's error UI on the
                  // ones that don't.
                  const raw = String((selectedMedia as any).embedUrl || selectedMedia.url || '');
                  const idMatch = raw.match(/\/embed\/([a-zA-Z0-9_-]{11})/) || raw.match(/v=([a-zA-Z0-9_-]{11})/);
                  const youtubeId = (selectedMedia as any).youtubeId || (idMatch ? idMatch[1] : '');
                  if (!youtubeId) return null;
                  return (
                    <div className="w-full max-w-[min(100%,calc((60vh)*16/9))] sm:max-w-[min(100%,calc((70vh)*16/9))]">
                      <YouTubeSmartEmbed
                        youtubeId={youtubeId}
                        title={selectedMedia.caption || selectedMedia.playerName}
                        className="relative w-full aspect-video rounded-lg overflow-hidden bg-black theme-ok"
                      />
                    </div>
                  );
                })() : (selectedMedia as any).source === 'trace' ? (
                  // Trace iframe stays — Trace's player works in the
                  // WebView and their own iframe handles autoplay/chrome.
                  <div className="w-full max-w-[min(100%,calc((60vh)*16/9))] sm:max-w-[min(100%,calc((70vh)*16/9))] aspect-video rounded-lg overflow-hidden bg-black theme-ok">
                    <iframe
                      key={selectedMedia.id}
                      src={(selectedMedia as any).embedUrl || selectedMedia.url}
                      title={selectedMedia.caption || selectedMedia.playerName}
                      loading="lazy"
                      allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture; fullscreen"
                      allowFullScreen
                      className="w-full h-full block border-0"
                    />
                  </div>
                ) : selectedMedia.streamUid ? (
                  <div className="w-full max-w-[min(100%,calc((60vh)*16/9))] sm:max-w-[min(100%,calc((70vh)*16/9))] aspect-video rounded-lg overflow-hidden bg-black">
                    <CloudflareStreamIframe
                      ref={lightboxIframeRef}
                      key={selectedMedia.streamUid}
                      uid={selectedMedia.streamUid}
                      streamReady={selectedMedia.streamReady === true}
                      autoplay
                      title={selectedMedia.caption || selectedMedia.playerName}
                      onReady={async () => {
                        // First viewer to see transcode-complete: stamp
                        // streamReady:true on the doc so every future
                        // viewer skips the readiness poll entirely.
                        if (selectedMedia.streamReady === true) return;
                        try {
                          await updateDocument('player_media', selectedMedia.id, {
                            streamReady: true,
                            streamReadyAt: new Date(),
                          });
                        } catch (err) {
                          console.warn('stamp streamReady failed', err);
                        }
                      }}
                    />
                  </div>
                ) : (
                  <video
                    src={selectedMedia.url}
                    controls
                    autoPlay
                    playsInline
                    preload="metadata"
                    className="max-w-full max-h-[60vh] sm:max-h-[70vh] rounded-lg"
                  />
                )
              ) : (
                <img loading="lazy" decoding="async"
                  src={selectedMedia.url}
                  alt={selectedMedia.caption || selectedMedia.playerName}
                  className="max-w-full max-h-[60vh] sm:max-h-[70vh] rounded-lg object-contain"
                />
              )}
              {/* Action bar */}
              <div className="w-full flex items-center justify-between mt-3 px-1">
                <div className="flex items-center space-x-4">
                  <button
                    onClick={() => handleLike(selectedMedia)}
                    className="flex items-center space-x-1.5 text-white hover:scale-110 transition-transform"
                  >
                    {selectedMedia.likes?.includes(userData?.uid || '') ? (
                      <svg className="w-6 h-6 text-rose-300" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
                    ) : (
                      <svg className="w-6 h-6" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>
                    )}
                  </button>
                  {(selectedMedia.likeCount || 0) > 0 ? (
                    <button
                      onClick={() => setShowLikersFor(selectedMedia)}
                      className="-ml-3 text-white text-sm font-medium hover:underline"
                      title="See who liked"
                    >
                      {selectedMedia.likeCount}
                    </button>
                  ) : (
                    <span className="-ml-3 text-white/70 text-sm font-medium">0</span>
                  )}
                  <button
                    onClick={() => setShowViewersFor(selectedMedia)}
                    className="flex items-center space-x-1.5 text-white hover:scale-110 transition-transform"
                    title="See who viewed"
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.964-7.178z" />
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    </svg>
                    <span className="text-sm font-medium">{selectedMedia.viewCount || 0}</span>
                  </button>
                  <button
                    onClick={() => handleShare(selectedMedia)}
                    className="flex items-center space-x-1.5 text-white hover:scale-110 transition-transform"
                  >
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"/></svg>
                    <span className="text-sm font-medium">Share</span>
                  </button>
                  {(selectedMedia.shareCount || 0) > 0 && (
                    <button
                      onClick={() => setShowSharersFor(selectedMedia)}
                      className="-ml-3 text-white text-sm font-medium hover:underline"
                      title="See who shared"
                    >
                      {selectedMedia.shareCount}
                    </button>
                  )}
                  <button
                    onClick={() => handleDownload(selectedMedia)}
                    disabled={downloadingId === selectedMedia.id}
                    className="flex items-center space-x-1.5 text-white hover:scale-110 transition-transform disabled:opacity-70 disabled:cursor-wait"
                    title="Save to your device"
                  >
                    {downloadingId === selectedMedia.id ? (
                      <>
                        <div className="w-5 h-5 rounded-full border-2 border-line-default/30 border-t-white animate-spin" />
                        <span className="text-sm font-medium tabular-nums">
                          {downloadPercent > 0 ? `${downloadPercent}%` : 'Saving…'}
                        </span>
                      </>
                    ) : (
                      <>
                        <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
                        <span className="text-sm font-medium">Download</span>
                      </>
                    )}
                  </button>
                  {(selectedMedia.downloadCount || 0) > 0 && (
                    <button
                      onClick={() => setShowDownloadersFor(selectedMedia)}
                      className="-ml-3 text-white text-sm font-medium hover:underline"
                      title="See who downloaded"
                    >
                      {selectedMedia.downloadCount}
                    </button>
                  )}
                </div>
                {(canManageMedia || userData?.uid === selectedMedia.uploadedBy) && (
                  <div className="flex items-center gap-3">
                    {selectedMedia.type === 'video' && canManageMedia && (
                      <>
                        <input
                          ref={replaceFileInputRef}
                          type="file"
                          accept="video/*"
                          className="hidden"
                          onChange={handleReplaceVideo}
                        />
                        {selectedMedia.streamUid && (
                          <button
                            onClick={handleSetThumbnailFromCurrentFrame}
                            disabled={savingThumbnail}
                            title="Pause the video at the frame you want, then tap this to use it as the thumbnail"
                            className="flex items-center space-x-1.5 text-ink-primary/35 hover:text-brand-primary-soft disabled:opacity-50 transition-colors"
                          >
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"/><path strokeLinecap="round" strokeLinejoin="round" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
                            <span className="text-sm font-medium hidden sm:inline">
                              {savingThumbnail ? 'Saving…' : 'Set thumbnail'}
                            </span>
                          </button>
                        )}
                        <button
                          onClick={() => replaceFileInputRef.current?.click()}
                          disabled={replacing}
                          title="Replace video (preserves likes, tags, caption)"
                          className="flex items-center space-x-1.5 text-ink-primary/35 hover:text-brand-primary-soft disabled:opacity-50 transition-colors"
                        >
                          <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
                          <span className="text-sm font-medium hidden sm:inline">{replacing ? `${replaceProgress}%` : 'Replace'}</span>
                        </button>
                      </>
                    )}
                    <button
                      onClick={() => { handleDelete(selectedMedia); setSelectedMedia(null); }}
                      disabled={replacing}
                      className="flex items-center space-x-1.5 text-ink-primary/40 hover:text-red-400 disabled:opacity-50 transition-colors"
                    >
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                    </button>
                  </div>
                )}
              </div>
              {selectedMedia.caption && (
                <p className="text-white text-center mt-2 text-sm">{selectedMedia.caption}</p>
              )}
              {replacing && (
                <div className="w-full mt-2 px-1">
                  <div className="text-brand-primary-soft text-xs font-medium mb-1">Replacing video... {replaceProgress}%</div>
                  <div className="w-full bg-line-default/10 rounded-full h-1.5">
                    <div className="h-1.5 rounded-full bg-brand-primary-soft transition-all" style={{ width: `${replaceProgress}%` }} />
                  </div>
                </div>
              )}
              {/* Tag display / editor */}
              {editingTags !== null ? (
                <div className="mt-3 bg-line-default/10 rounded-lg p-3 backdrop-blur-sm">
                  <div className="flex flex-wrap justify-center gap-1.5 mb-2">
                    {ACTIVITY_TAGS.map(tag => (
                      <button
                        key={tag}
                        onClick={() => toggleEditTag(tag)}
                        className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                          editingTags.includes(tag)
                            ? 'bg-brand-primary text-white'
                            : 'bg-line-default/20 text-white/70 hover:bg-line-default/30'
                        }`}
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                  {/* Player name tags */}
                  <div className="flex flex-wrap justify-center gap-1.5 mb-2">
                    {players.map(p => (
                      <button
                        key={p.id}
                        onClick={() => toggleEditTag(p.name)}
                        className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                          editingTags.includes(p.name)
                            ? 'bg-green-500 text-white'
                            : 'bg-line-default/20 text-white/70 hover:bg-line-default/30'
                        }`}
                      >
                        {p.name}
                      </button>
                    ))}
                  </div>
                  {(editingTags.includes('Goal') || editingTags.includes('Own Goal')) && players.length > 0 && (
                    <div className="mt-2 mb-2 rounded-lg bg-black/30 border border-line-default/10 p-2.5 space-y-2">
                      {editingTags.includes('Own Goal') && (
                        <div className="text-[11px] text-rose-200 bg-rose-500/15 border border-rose-400/30 rounded px-2 py-1.5">
                          🥅 <strong>Own goal:</strong> no scorer credit. Assists still allowed.
                        </div>
                      )}
                      {!editingTags.includes('Own Goal') && (
                        <div>
                          <p className="text-[11px] uppercase tracking-wide text-white/50 mb-1.5">⚽ Goal scorer</p>
                          <div className="flex flex-wrap justify-center gap-1.5">
                            {players.map(p => {
                              const isSel = (editingGoalScorerId || selectedMedia.playerId) === p.id;
                              return (
                                <button
                                  key={p.id}
                                  onClick={() => setEditingGoalScorerId(p.id)}
                                  className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                                    isSel ? 'bg-brand-primary text-white' : 'bg-line-default/15 text-white/70 hover:bg-line-default/25'
                                  }`}
                                >
                                  {p.name}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      <div>
                        <p className="text-[11px] uppercase tracking-wide text-white/50 mb-1.5">🅰️ Assisted by</p>
                        <div className="flex flex-wrap justify-center gap-1.5">
                          {players
                            .filter(p => editingTags.includes('Own Goal') || p.id !== (editingGoalScorerId || selectedMedia.playerId))
                            .map(p => {
                              const isSel = editingAssistByIds.includes(p.id);
                              return (
                                <button
                                  key={p.id}
                                  onClick={() => setEditingAssistByIds(prev => isSel ? prev.filter(x => x !== p.id) : [...prev, p.id])}
                                  className={`px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                                    isSel ? 'bg-violet-500 text-white' : 'bg-line-default/15 text-white/70 hover:bg-line-default/25'
                                  }`}
                                >
                                  {p.name}
                                </button>
                              );
                            })}
                        </div>
                      </div>
                    </div>
                  )}
                  {recentGames.length > 0 && (
                    <div className="px-2">
                      <p className="text-[11px] uppercase tracking-wide text-white/50 mb-1.5">🔗 Link to game</p>
                      <select
                        value={editingGameId}
                        onChange={e => setEditingGameId(e.target.value)}
                        className="w-full bg-line-default/10 ring-1 ring-line-default/20 rounded-lg px-2 py-1.5 text-xs text-white"
                      >
                        <option value="" className="text-ink-primary">— Not linked —</option>
                        {recentGames.map(g => <option key={g.id} value={g.id} className="text-ink-primary">{g.label}</option>)}
                      </select>
                      <p className="text-[10px] text-white/40 mt-1">Linking dedupes against the coach’s live taps so stats aren’t doubled.</p>
                    </div>
                  )}
                  {isUserCoach && (
                    <div className="px-2 mt-2">
                      <label className="flex items-start gap-2.5 cursor-pointer select-none rounded-lg bg-cyan-500/10 ring-1 ring-cyan-400/30 px-2.5 py-2 hover:bg-cyan-500/15 transition-colors">
                        <input
                          type="checkbox"
                          checked={editingFeaturedByCoach}
                          onChange={e => setEditingFeaturedByCoach(e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded accent-cyan-400 cursor-pointer"
                        />
                        <span className="min-w-0 leading-tight">
                          <span className="block text-xs font-black uppercase tracking-wider text-cyan-100">Feature in From Your Coach</span>
                          <span className="block text-[10px] text-cyan-100/60 mt-0.5">Pins this clip to the coach rail on every family’s Media page.</span>
                        </span>
                      </label>
                    </div>
                  )}
                  <div className="flex justify-center gap-2">
                    <button onClick={() => { setEditingTags(null); setEditingGoalScorerId(''); setEditingAssistByIds([]); setEditingGameId(''); setEditingFeaturedByCoach(false); }} className="px-3 py-1 text-xs text-white/60 hover:text-white">Cancel</button>
                    <button onClick={handleSaveTags} className="px-3 py-1 bg-brand-primary text-white text-xs rounded-full hover:bg-brand-primary-dim">Save Tags</button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap justify-center items-center gap-1.5 mt-2">
                  {selectedMedia.tags && selectedMedia.tags.length > 0 && selectedMedia.tags.map(tag => (
                    <span key={tag} className="px-2 py-0.5 bg-line-default/15 text-white/80 rounded-full text-xs">{tag}</span>
                  ))}
                  {canManageMedia && (
                    <button
                      onClick={() => {
                        setEditingTags(selectedMedia.tags || []);
                        const m = selectedMedia as any;
                        setEditingGoalScorerId(m.goalScorerId || selectedMedia.playerId || '');
                        setEditingAssistByIds(m.assistByIds || []);
                        setEditingGameId(m.gameId || '');
                        setEditingFeaturedByCoach(m.featuredByCoach === true);
                      }}
                      className="px-2 py-0.5 border border-line-default/20 text-white/50 rounded-full text-xs hover:text-white/80 hover:border-line-default/40 transition-colors"
                    >
                      {selectedMedia.tags && selectedMedia.tags.length > 0 ? 'Edit tags' : '+ Tags'}
                    </button>
                  )}
                </div>
              )}
              <p className="text-ink-primary/40 text-center mt-1 text-xs">
                {selectedMedia.playerName} • Uploaded by {selectedMedia.uploadedByName}
              </p>
            </div>
          </div>
        )}

        {/* Likers / Viewers / Downloaders / Sharers panel */}
        {(showLikersFor || showViewersFor || showDownloadersFor || showSharersFor) && (() => {
          const item = (showLikersFor || showViewersFor || showDownloadersFor || showSharersFor) as PlayerMediaType;
          let uids: string[] = [];
          let title = '';
          let empty = '';
          // 2026-09-05: dropped emoji prefixes from these titles per
          // feedback_no_emojis (no emojis in UI code). The dialog
          // header carries the label alone; the numbers speak.
          if (showLikersFor) { uids = item.likes || []; title = `Liked by ${uids.length}`; empty = 'No likes on this clip yet.'; }
          else if (showViewersFor) { uids = item.views || []; title = `Viewed by ${uids.length}`; empty = 'Nobody has opened this one yet.'; }
          else if (showDownloadersFor) { uids = item.downloads || []; title = `Downloaded by ${uids.length} (${item.downloadCount || 0} total)`; empty = 'No downloads yet.'; }
          else if (showSharersFor) { uids = item.shares || []; title = `Shared by ${uids.length} (${item.shareCount || 0} total)`; empty = 'No shares yet — send it to family with the share button.'; }
          const close = () => { setShowLikersFor(null); setShowViewersFor(null); setShowDownloadersFor(null); setShowSharersFor(null); };
          return (
            <div
              className="fixed inset-0 bg-black/80 flex items-center justify-center z-[70] p-4"
              onClick={close}
            >
              <div
                className="bg-surface-elevated rounded-2xl shadow-2xl max-w-sm w-full max-h-[70vh] overflow-hidden flex flex-col"
                onClick={e => e.stopPropagation()}
              >
                <div className="px-4 py-3 border-b border-line-default/5 flex items-center justify-between">
                  <h3 className="font-semibold text-ink-primary/90">{title}</h3>
                  <button onClick={close} className="text-ink-primary/40 hover:text-ink-primary/65 text-xl leading-none">✕</button>
                </div>
                <div className="overflow-y-auto flex-1">
                  {uids.length === 0 ? (
                    <p className="px-4 py-6 text-center text-sm text-ink-primary/50">{empty}</p>
                  ) : (
                    <ul className="divide-y divide-line-default/5">
                      {uids.map(uid => (
                        <li key={uid} className="px-4 py-2.5 flex items-center space-x-3">
                          <div className="w-8 h-8 rounded-full bg-gradient-to-br from-brand-primary-soft to-brand-primary flex items-center justify-center text-white text-xs font-bold">
                            {(usersMap[uid] || '?').charAt(0).toUpperCase()}
                          </div>
                          <span className="text-sm text-ink-primary/90">
                            {usersMap[uid] || 'Unknown user'}
                            {uid === userData?.uid && <span className="text-ink-primary/40 ml-1">(you)</span>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          );
        })()}
      </div>
      <TrialGateModal
        open={trialGateOpen}
        onClose={() => setTrialGateOpen(false)}
        action="upload media"
        reason={trialReason}
      />
      <VideoQuotaModal
        open={!!quotaBlocked}
        quota={quotaBlocked}
        onClose={() => setQuotaBlocked(null)}
        teamId={selectedTeamId || undefined}
      />
      {/* Warm near-cap prompt on upload tap. Fired from
          openUploadFlow before the picker opens. "Not yet, keep
          going" dismisses AND opens the upload so a coach can
          burn their last clip without a second tap. */}
      {nearLimitState && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center sm:p-4 animate-fade-in"
          onClick={() => setNearLimitState(null)}
        >
          <div
            className="bg-surface-elevated w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl shadow-2xl overflow-hidden animate-sheet-up sm:animate-pop-in"
            style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="bg-gradient-to-b from-surface-base to-surface-elevated px-5 py-3">
              <p className="text-[11px] font-extrabold tracking-widest uppercase text-brand-primary-soft">Video storage</p>
            </div>
            <div className="p-5">
              <h2 className="text-lg font-black text-ink-primary leading-tight">
                {nearLimitState.remaining <= 0
                  ? `You're at the ${nearLimitState.tierLabel} clip cap`
                  : `You have ${nearLimitState.remaining} clip${nearLimitState.remaining === 1 ? '' : 's'} left on the ${nearLimitState.tierLabel} plan`}
              </h2>
              <p className="mt-3 text-sm text-ink-primary/85 leading-relaxed">
                Upgrade to keep dropping game moments. Unlimited 60s clips, no more picking which memory has to go.
              </p>
              <button
                type="button"
                onClick={() => { setNearLimitState(null); navigate('/upgrade/video'); }}
                className="w-full mt-5 px-4 py-3 rounded-lg bg-brand-primary hover:bg-brand-primary-soft text-white text-sm font-black uppercase tracking-wider transition-colors"
              >
                Upgrade
              </button>
              <button
                type="button"
                onClick={() => {
                  setNearLimitState(null);
                  // Only proceed if they still have room. At the cap, the
                  // hard quota gate would fire mid-upload anyway; skip
                  // the picker so it doesn't look like nothing happened.
                  if (nearLimitState.remaining > 0) {
                    resetUploadForm();
                    setShowUploadModal(true);
                  }
                }}
                className="w-full mt-2 px-4 py-2.5 rounded-lg bg-surface-input hover:bg-surface-raised ring-1 ring-line-default/10 text-ink-primary text-xs font-extrabold tracking-widest uppercase"
              >
                {nearLimitState.remaining > 0 ? 'Not yet, keep going' : 'Close'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ─── Media Grid ──────────────────────────────────────────────────────────────
interface MediaGridProps {
  items: PlayerMediaType[];
  onView: (item: PlayerMediaType) => void;
  onDelete: (item: PlayerMediaType) => void;
  onLike: (item: PlayerMediaType) => void;
  onShare: (item: PlayerMediaType) => void;
  userData: any;
  viewMode: 'grid' | 'list';
  isUserCoach: boolean;
}

const MediaGrid: React.FC<MediaGridProps> = ({ items, onView, onDelete, onLike, onShare, userData, viewMode, isUserCoach }) => {
  if (items.length === 0) {
    return (
      <div className="text-center py-8 text-ink-primary/50">
        No media uploaded yet.
      </div>
    );
  }

  const isLiked = (item: PlayerMediaType) => item.likes?.includes(userData?.uid || '') || false;
  const canDelete = (item: PlayerMediaType) => userData?.uid === item.uploadedBy || isUserCoach;

  if (viewMode === 'list') {
    return (
      <div className="space-y-2">
        {items.map(item => (
          <div key={item.id} className="flex items-center space-x-4 bg-surface-elevated rounded-lg border border-line-default/10 p-3 hover:bg-line-default/[0.05]">
            <div
              className="w-16 h-16 rounded-lg overflow-hidden bg-line-default/[0.08] flex-shrink-0 cursor-pointer"
              onClick={() => onView(item)}
            >
              {item.type === 'video' ? (
                <div className="w-full h-full flex items-center justify-center bg-surface-input text-ink-primary text-2xl">▶</div>
              ) : (
                <img src={item.url} alt={item.caption || ''} className="w-full h-full object-cover" loading="lazy" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-ink-primary truncate">{item.caption || item.fileName}</p>
              <p className="text-xs text-ink-primary/50">{item.playerName} • {item.type} • {item.uploadedByName}</p>
              {item.tags && item.tags.length > 0 && (
                <div className="flex flex-wrap gap-1 mt-1">
                  {item.tags.map(tag => (
                    <span key={tag} className="px-1.5 py-0.5 bg-brand-primary/15 text-ink-primary/65 rounded text-[10px] font-medium">{tag}</span>
                  ))}
                </div>
              )}
            </div>
            <div className="flex items-center space-x-3 flex-shrink-0">
              <button onClick={(e) => { e.stopPropagation(); onLike(item); }} className="flex items-center space-x-1 text-ink-primary/50 hover:text-rose-300 transition-colors">
                {isLiked(item) ? (
                  <svg className="w-4 h-4 text-rose-300" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>
                )}
                <span className="text-xs">{item.likeCount || 0}</span>
              </button>
              <button onClick={(e) => { e.stopPropagation(); onShare(item); }} className="text-ink-primary/40 hover:text-brand-primary transition-colors">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"/></svg>
              </button>
              {canDelete(item) && (
                <button onClick={(e) => { e.stopPropagation(); onDelete(item); }} className="text-ink-primary/40 hover:text-rose-300 transition-colors">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
      {items.map(item => (
        <div key={item.id} className="group relative aspect-square bg-line-default/[0.08] rounded-lg overflow-hidden">
          <div className="cursor-pointer w-full h-full" onClick={() => onView(item)}>
            {item.type === 'video' ? (
              <>
                <div className="w-full h-full bg-surface-input flex items-center justify-center">
                  <div className="w-10 h-10 bg-black bg-opacity-50 rounded-full flex items-center justify-center">
                    <svg className="w-5 h-5 text-white ml-0.5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
                  </div>
                </div>
                <span className="absolute top-2 left-2 text-xs bg-black bg-opacity-60 text-white px-1.5 py-0.5 rounded">
                  Video
                </span>
              </>
            ) : (
              <img src={item.url} alt={item.caption || ''} className="w-full h-full object-cover" loading="lazy" />
            )}
          </div>

          {/* Bottom action bar */}
          <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/70 via-black/40 to-transparent pt-6 pb-2 px-2.5">
            {item.caption && (
              <p className="text-white text-xs truncate mb-1.5 opacity-0 group-hover:opacity-100 transition-opacity">{item.caption}</p>
            )}
            {item.tags && item.tags.length > 0 && (
              <div className="flex flex-wrap gap-0.5 mb-1 opacity-0 group-hover:opacity-100 transition-opacity">
                {item.tags.slice(0, 3).map(tag => (
                  <span key={tag} className="px-1.5 py-0.5 bg-line-default/20 text-white rounded text-[9px] font-medium backdrop-blur-sm">{tag}</span>
                ))}
                {item.tags.length > 3 && <span className="text-white/60 text-[9px]">+{item.tags.length - 3}</span>}
              </div>
            )}
            <div className="flex items-center justify-between">
              <div className="flex items-center space-x-3">
                <button
                  onClick={(e) => { e.stopPropagation(); onLike(item); }}
                  className="flex items-center space-x-1 transition-transform hover:scale-110"
                >
                  {isLiked(item) ? (
                    <svg className="w-4 h-4 text-rose-300 drop-shadow" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
                  ) : (
                    <svg className="w-4 h-4 text-white/90 drop-shadow" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z"/></svg>
                  )}
                  {(item.likeCount || 0) > 0 && (
                    <span className="text-white text-xs font-medium drop-shadow">{item.likeCount}</span>
                  )}
                </button>
                <button
                  onClick={(e) => { e.stopPropagation(); onShare(item); }}
                  className="transition-transform hover:scale-110"
                >
                  <svg className="w-4 h-4 text-white/90 drop-shadow" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"/></svg>
                </button>
              </div>
              {canDelete(item) && (
                <button
                  onClick={(e) => { e.stopPropagation(); onDelete(item); }}
                  className="opacity-0 group-hover:opacity-100 transition-all hover:scale-110"
                >
                  <svg className="w-4 h-4 text-white/70 hover:text-red-400 drop-shadow transition-colors" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                </button>
              )}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};

export default PlayerMediaPage;

// ─── Small helpers ───────────────────────────────────────────────────────────
function timeAgo(date: Date): string {
  const now = Date.now();
  const diff = Math.floor((now - date.getTime()) / 1000);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  if (diff < 2592000) return `${Math.floor(diff / 604800)}w ago`;
  return `${Math.floor(diff / 2592000)}mo ago`;
}

const ACCENT_BG: Record<string, string> = {
  cyan: 'from-brand-primary/20 to-brand-primary/5 border-brand-primary/30',
  blue: 'from-brand-primary/20 to-brand-primary/5 border-brand-primary/30',
  purple: 'from-purple-500/20 to-purple-500/5 border-purple-500/30',
  orange: 'from-orange-500/20 to-orange-500/5 border-orange-500/30',
};

const StatCard: React.FC<{ icon: string; label: string; value: string; accent: string }> = ({ icon, label, value, accent }) => (
  <div className={`relative overflow-hidden rounded-xl bg-gradient-to-br ${ACCENT_BG[accent] || ACCENT_BG.cyan} border p-3 sm:p-4`}>
    <div className="flex items-center gap-3">
      <div className="text-2xl sm:text-3xl">{icon}</div>
      <div className="min-w-0">
        <div className="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-ink-primary/40">{label}</div>
        <div className="text-base sm:text-xl font-black text-ink-primary truncate">{value}</div>
      </div>
    </div>
  </div>
);

const SectionHeader: React.FC<{ title: string; action?: { label: string; onClick: any } }> = ({ title, action }) => (
  <div className="flex items-center justify-between mb-4">
    <h2 className="text-sm sm:text-base font-bold uppercase tracking-[0.15em] text-ink-primary">{title}</h2>
    {action && (
      <button onClick={action.onClick} className="text-xs sm:text-sm text-brand-primary-soft hover:text-brand-primary-soft font-medium">
        {action.label} →
      </button>
    )}
  </div>
);

interface FeaturedCardProps {
  item: PlayerMediaType;
  player?: Player;
  timeAgo: string;
  onClick: () => void;
}
const FeaturedCard: React.FC<FeaturedCardProps> = ({ item, player, timeAgo, onClick }) => {
  const primaryTag = (item.tags || []).find(t => ['Goal', 'Assist', 'Save', 'Skill', 'Highlight'].includes(t));
  const tagColor: Record<string, string> = {
    Goal: 'bg-yellow-400 text-yellow-950',
    Assist: 'bg-green-400 text-green-950',
    Save: 'bg-brand-primary-soft text-ink-primary',
    Skill: 'bg-purple-400 text-purple-950',
    Highlight: 'bg-pink-400 text-pink-950',
  };
  return (
    <button
      onClick={onClick}
      className="group relative aspect-video w-full bg-surface-elevated rounded-xl overflow-hidden border border-line-default/5 hover:border-brand-primary/50 transition-all hover:shadow-2xl hover:shadow-brand-primary/10 text-left"
    >
      {item.type === 'video' ? (
        ((item as any).source === 'youtube' || (item as any).source === 'trace') ? (
          item.thumbnailUrl ? (
            <img src={item.thumbnailUrl} alt={item.caption || ''} loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-brand-primary to-brand-primary-dim text-white text-[11px] font-extrabold uppercase tracking-widest">
              {(item as any).source}
            </div>
          )
        ) : item.streamUid ? (
          <img
            src={streamThumbnailUrl(item.streamUid, { height: 360, time: item.posterTimeSeconds != null ? `${item.posterTimeSeconds}s` : undefined })}
            alt={item.caption || ''}
            loading="lazy"
            className="absolute inset-0 w-full h-full object-cover"
          />
        ) : (
          <video
            src={`${item.url}#t=0.5`}
            preload="metadata"
            muted
            playsInline
            className="absolute inset-0 w-full h-full object-cover"
          />
        )
      ) : (
        <img src={item.url} alt={item.caption || ''} loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
      )}
      {/* Play icon overlay for videos */}
      {item.type === 'video' && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="w-14 h-14 bg-black/50 backdrop-blur-sm rounded-full flex items-center justify-center group-hover:scale-110 transition-transform">
            <svg className="w-6 h-6 text-white ml-1" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
          </div>
        </div>
      )}
      {/* Highlight overlay — coach-tagged moment. Display only. */}
      {item.momentType && (
        <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1.5 rounded-full bg-brand-primary text-white pl-2 pr-2.5 py-1 shadow ring-1 ring-black/10">
          <MomentIcon kind={item.momentType} className="w-4 h-4" />
          <span className="text-[10px] font-black uppercase tracking-widest">
            {momentLabel(item.momentType)}
          </span>
        </div>
      )}
      {/* Bottom info gradient */}
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black via-black/70 to-transparent p-3 pt-10">
        <div className="flex items-center gap-2">
          {player?.profilePhotoUrl ? (
            <img loading="lazy" decoding="async" src={player.profilePhotoUrl} alt="" className="w-8 h-8 rounded-full object-cover ring-2 ring-brand-primary/40" />
          ) : (
            <div className="w-8 h-8 rounded-full bg-gradient-to-br from-surface-raised to-surface-elevated flex items-center justify-center text-white text-xs font-bold ring-2 ring-brand-primary/40">
              {player?.jerseyNumber || item.playerName?.charAt(0)}
            </div>
          )}
          <div className="flex-1 min-w-0">
            <div className="text-white text-sm font-bold truncate uppercase tracking-wide">{item.playerName}</div>
            <div className="text-ink-primary/35 text-xs truncate">{timeAgo}{item.caption ? ` · ${item.caption}` : ''}</div>
          </div>
          {primaryTag && (
            <span className={`px-2 py-0.5 rounded text-[10px] font-black uppercase tracking-wider flex-shrink-0 ${tagColor[primaryTag]}`}>
              {primaryTag}
            </span>
          )}
        </div>
      </div>
    </button>
  );
};

interface RankedCardProps {
  rank: number;
  item: PlayerMediaType;
  onClick: () => void;
}
const RankedCard: React.FC<RankedCardProps> = ({ rank, item, onClick }) => {
  const rankColor = rank === 1 ? 'from-yellow-400 to-orange-500' : rank === 2 ? 'from-gray-300 to-gray-500' : 'from-orange-400 to-orange-700';
  return (
    <button
      onClick={onClick}
      className="group relative aspect-video w-full bg-surface-elevated rounded-xl overflow-hidden border border-line-default/5 hover:border-brand-primary/50 transition-all text-left"
    >
      {item.type === 'video' ? (
        ((item as any).source === 'youtube' || (item as any).source === 'trace') ? (
          item.thumbnailUrl ? (
            <img src={item.thumbnailUrl} alt={item.caption || ''} loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-brand-primary to-brand-primary-dim text-white text-[11px] font-extrabold uppercase tracking-widest">
              {(item as any).source}
            </div>
          )
        ) : item.streamUid ? (
          <img
            src={streamThumbnailUrl(item.streamUid, { height: 360, time: item.posterTimeSeconds != null ? `${item.posterTimeSeconds}s` : undefined })}
            alt={item.caption || ''}
            loading="lazy"
            className="absolute inset-0 w-full h-full object-cover"
          />
        ) : (
          <video
            src={`${item.url}#t=0.5`}
            preload="metadata"
            muted
            playsInline
            className="absolute inset-0 w-full h-full object-cover"
          />
        )
      ) : (
        <img src={item.url} alt={item.caption || ''} loading="lazy" className="absolute inset-0 w-full h-full object-cover" />
      )}
      <div className={`absolute top-2 left-2 w-9 h-9 rounded-lg bg-gradient-to-br ${rankColor} flex items-center justify-center text-white font-black text-lg shadow-lg`}>
        {rank}
      </div>
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black via-black/70 to-transparent p-3 pt-10">
        <div className="text-white text-sm font-bold truncate uppercase">{item.playerName}</div>
        <div className="flex items-center justify-between text-xs text-ink-primary/35 mt-0.5">
          <span className="truncate">{item.caption || (item.tags && item.tags[0]) || 'Highlight'}</span>
          <span className="flex items-center gap-1 flex-shrink-0 ml-2">
            <svg className="w-3 h-3 text-red-400" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" /></svg>
            {item.likeCount || 0}
          </span>
        </div>
      </div>
    </button>
  );
};

// Dark-themed thumbnail grid for the new layout
interface DarkMediaGridProps {
  items: PlayerMediaType[];
  onView: (item: PlayerMediaType) => void;
  onDelete: (item: PlayerMediaType) => void;
  onLike: (item: PlayerMediaType) => void;
  onShare: (item: PlayerMediaType) => void;
  userData: any;
  isUserCoach: boolean;
  emptyLabel?: string;
}
const DarkMediaGrid: React.FC<DarkMediaGridProps> = ({ items, onView, onDelete, onLike, onShare, userData, isUserCoach, emptyLabel }) => {
  if (items.length === 0) {
    return <div className="text-center py-8 text-ink-primary/50 text-sm">{emptyLabel || 'No clips here.'}</div>;
  }
  const isLiked = (item: PlayerMediaType) => item.likes?.includes(userData?.uid || '') || false;
  const canDelete = (item: PlayerMediaType) => userData?.uid === item.uploadedBy || isUserCoach;
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
      {items.map(item => (
        <div key={item.id} className="group relative aspect-square bg-surface-elevated rounded-xl overflow-hidden border border-line-default/5 hover:border-brand-primary/40 transition-colors">
          <button onClick={() => onView(item)} className="w-full h-full block">
            {item.type === 'video' ? (
              ((item as any).source === 'youtube' || (item as any).source === 'trace') ? (
                item.thumbnailUrl ? (
                  <img src={item.thumbnailUrl} alt={item.caption || ''} loading="lazy" className="w-full h-full object-cover" />
                ) : (
                  <div className="w-full h-full flex items-center justify-center bg-gradient-to-br from-brand-primary to-brand-primary-dim text-white text-[11px] font-extrabold uppercase tracking-widest">
                    {(item as any).source}
                  </div>
                )
              ) : item.streamUid ? (
                <img
                  src={streamThumbnailUrl(item.streamUid, { height: 360, time: item.posterTimeSeconds != null ? `${item.posterTimeSeconds}s` : undefined })}
                  alt={item.caption || ''}
                  loading="lazy"
                  className="w-full h-full object-cover"
                />
              ) : (
                <video
                  src={`${item.url}#t=0.5`}
                  preload="metadata"
                  muted
                  playsInline
                  className="w-full h-full object-cover"
                />
              )
            ) : (
              <img src={item.url} alt={item.caption || ''} loading="lazy" className="w-full h-full object-cover" />
            )}
          </button>
          {item.type === 'video' && (
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div className="w-10 h-10 bg-black/50 rounded-full flex items-center justify-center">
                <svg className="w-4 h-4 text-white ml-0.5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" /></svg>
              </div>
            </div>
          )}
          {item.momentType && (
            <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1 rounded-full bg-brand-primary text-white pl-1.5 pr-2 py-1 shadow-sm ring-1 ring-black/10">
              <MomentIcon kind={item.momentType} className="w-3.5 h-3.5" />
              <span className="text-[9px] font-black uppercase tracking-widest">Highlight</span>
            </div>
          )}
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-2">
            <div className="flex items-center justify-between">
              <button onClick={(e) => { e.stopPropagation(); onLike(item); }} className="flex items-center gap-1 hover:scale-110 transition-transform">
                {isLiked(item) ? (
                  <svg className="w-4 h-4 text-rose-300" fill="currentColor" viewBox="0 0 24 24"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" /></svg>
                ) : (
                  <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M4.318 6.318a4.5 4.5 0 000 6.364L12 20.364l7.682-7.682a4.5 4.5 0 00-6.364-6.364L12 7.636l-1.318-1.318a4.5 4.5 0 00-6.364 0z" /></svg>
                )}
                {(item.likeCount || 0) > 0 && <span className="text-white text-xs font-medium">{item.likeCount}</span>}
              </button>
              <div className="flex items-center gap-2">
                <button onClick={(e) => { e.stopPropagation(); onShare(item); }} className="hover:scale-110 transition-transform">
                  <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z" /></svg>
                </button>
                {canDelete(item) && (
                  <button onClick={(e) => { e.stopPropagation(); onDelete(item); }} className="opacity-0 group-hover:opacity-100 hover:scale-110 transition-all">
                    <svg className="w-4 h-4 text-white/80 hover:text-red-400" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" /></svg>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};

