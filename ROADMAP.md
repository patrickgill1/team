# GoalKickr roadmap

Living document. Updated as things ship, land in audits, or get deliberately deferred. Replaces the "it's all in my head and in chat threads" problem.

Not a changelog — that's `git log`. This is "what's queued, what's in motion, what we've chosen not to do yet, and why."

---

## Active

Work in progress or next-up this week.

- **/club restructure Phase 1A shipped (4.0.49)** — six record-type tabs (Today / People / Teams / Registrations / Payments / Config) replace the old four-surface stack. Today = AdminCockpit + quick actions + teams snapshot. Config = grouped catalog index (Public-facing / Season setup / Admin tools). People / Teams / Registrations tabs still route to their standalone pages.
- **Phase 1B queued**: real Needs-Attention feed (overdue tasks, stuck funnels, pending registrations, unpaid invoices) + Recent Activity timeline on Today tab.
- **Phase 1C queued**: per-record detail views with activity history — wrap /people, /admin/teams, /club/registrations in the shared Club tab shell so switching feels like one surface.

## Up next (ranked)

In order of highest-leverage next step. Each is sized "~1 ship" (a single commit or two), not a quarter of work.

1. **Manual-correction XP grant fix** — `src/pages/Stats.tsx:432` writes `adjust_*` stat rows without calling `maybeGrantFirstStatBadges`. A coach using "Manual correction" to backfill a season silently burns the 0→1 crossing. Matches the long-standing stats-audit note. ~10 lines.
2. **Rudinsky xpConfig diagnostic** — admin SDK read to confirm whether `team.xpConfig.enabled` was false when Ava's goals landed. If so, flip it + run `/xp/backfill-commit` to retro-grant first_goal + friends. 5 min.
3. **hat_trick in retro-XP backfill** — `worker/src/xpBackfill.ts:397-402` covers first_goal / first_assist / first_save / first_clean_sheet / first_potm / streaks / perfect_attendance but NOT hat_trick. Clubs enabling XP late miss retro hat tricks.
4. **XP reward milestones ("pick a drill")** — coach configures 3-5 milestones per team (500 XP → pick next practice drill, 1000 XP → captain for a game, etc). Player card shows "N XP to [reward]"; on milestone hit, coach gets a push with one-tap acknowledge. Addresses "coaches forget XP exists" per 2026-12-02 dialogue. NOT currency (it's recognition, nothing spendable). Lives on `/coach/xp-config`. ~2 days.

## Structural (needs design dialogue before coding)

Known-shaped but not yet scoped. Each needs a wireframe pass with Patrick before any file gets touched.

- **Club-wide search** — `search` state already lives in `ClubOverview.tsx` but only wires to the Today tab's team snapshot. Lift to a global bar filtering teams + people + registrations across all tabs.
- **"New team" entry points** — /club Today quick action and /admin/teams both link to `/teams` (coach-facing TeamManagement with Edit/Transfer per team). Should be an inline modal. Decide: do admins ever want the full per-team management, or should they stay on /admin/teams?
- **Onboarding track selector** — step 1 branches "I'm a coach" vs "I'm starting a club with N teams" so admins aren't looping the 14-step wizard once per team. The wizard shape is validated (do NOT restructure it); the fix is a sibling fast-path, not a rewrite.
- **Dual-cockpit for multi-role users** — Patrick (coach + club admin) sees both `/coach` and `/club` cockpits, same shape different scope. Collapse to one cockpit with a scope switcher at top.
- **AdminTeams section split** — admin team list mixes "teams I coach" with "teams I admin for someone else." Section-header split would make role-mix explicit.

## Deferred (intentional holds)

Not forgotten — paused with a reason.

- **Light mode** (`light_mode_deferred` in memory, status LIVE per `light_mode_gated`) — Light mode now ships to ALL users. Hardcoded `text-white` / `bg-white` on themed surfaces = shipped bugs. Use `bg-surface-*` + `text-ink-primary*` tokens always. Ongoing hygiene, not a project.
- **New-club onboarding flow** (`onboarding_deferred`) — on hold until the second real club lands. Don't suggest unprompted.
- **Player widget** (`player_widget`) — home-screen widget of kid's profile (photo, streak, POTM, next event). Native iOS/Android, ~1 week, waiting on a future native bump.
- **Stripe `application_fee_amount` platform config** (`platform_fee`) — must be platform-owner-only, not in club admin UI. Deferred until the second club starts taking payments.
- **Orphan cleanup in Stream / R2** (`media_cost_followups`) — on delete, media assets stay in storage. Surface when monetization or a second club lands.
- **clubId tagging on upload** (`media_cost_followups`) — same context as orphan cleanup.
- **Coach-who-plays claim flow** (`coach_who_plays_claim`) — proper claim button + worker endpoint replaces the tier-4 name-match fallback for adult hero card resolution.
- **Self-serve post-join wizard** (`self_serve_onboarding`) — 3-step mini-wizard for `team_self_serve_adult` joiners (photo, jersey, tour). Fresh empty profile currently reads as broken.
- **Sideline Shouts phase 2+** (`sideline_shouts` + `stats_audit_pending`) — Ship 3 after Sideline Shouts: coach report that batch stat entry only grants XP/badges to one player + backfill "catch up" stats trigger live-moment hat-trick celebrations. Audit `badgeGrants.ts` call sites + add backfill mode.
- **Youth self-manage account** (`youth_self_manage_account`) — U13+ kids want their own accounts (RSVPs, chat) with parent oversight. 360Player has this. Pairs with adult-player schema work.
- **Legacy `/join?player=&code=` redirect** — 30-day server-side redirect to the new `/join/:inviteId` flow. Low urgency, old links still work via parallel route.
- **Admin portal split** (`reference_admin_portal`) — separate Next.js project at `~/dev/goalkickr-admin/` for support tooling, deploys to `admin.goalkickr.com`. Surface when support-tool scope grows past what main app can host cleanly.

## Permanently killed

Don't propose. Listed so we don't keep rediscovering the same idea.

- **Sports Affinity integration** (`reference_sports_affinity`) — never integrating. User-facing refs swept 4.0.26.
- **Public-share button** (`project_no_public_share`) — removed 2026-07-15. Grandma / etc. get Circle invites, not anon URLs.
- **Spendable XP currency mechanics** (`no_currency_mechanics`) — never propose streak-freezes, spend-to-skip, or any resource the player manages. Soccer is real; XP reflects real work.
- **Horizontal pill scrollers** (`no_horizontal_pills`) — if a row of pills/chips/tabs has to scroll sideways, the layout is wrong. Wrap, dropdown, or redesign.
- **Skeleton loaders** (`atomic_render_over_skeletons`) — never. Empty silence → 400ms progress hint → atomic fade-in. Validated pattern.

---

*Last touched: 2026-12-02. Update whenever something ships or a new deferred item comes up.*
