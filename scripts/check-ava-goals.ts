// @ts-nocheck
import * as admin from 'firebase-admin';
import * as path from 'path';
admin.initializeApp({ credential: admin.credential.cert(path.resolve(__dirname, 'firebase-service-account.json')) });
const db = admin.firestore();

(async () => {
  // 1) Find the player: Ava Rudinsky
  const allPlayers = await db.collection('players').get();
  const avas = allPlayers.docs.filter(d => /ava.*rudinsky/i.test(String(d.data()?.name || '')));
  console.log(`Ava Rudinsky docs: ${avas.length}`);

  for (const p of avas) {
    const pd = p.data() || {};
    console.log(`\n== ${pd.name}  id=${p.id}`);
    console.log(`   teamId=${pd.teamId}  teamIds=${JSON.stringify(pd.teamIds || [])}`);
    console.log(`   stats:`, JSON.stringify(pd.stats));
    console.log(`   badges:`, JSON.stringify(pd.badges || {}));

    // Team doc — check xpSource config + name
    const teamIds = Array.isArray(pd.teamIds) && pd.teamIds.length ? pd.teamIds : (pd.teamId ? [pd.teamId] : []);
    for (const tid of teamIds) {
      const t = await db.collection('teams').doc(tid).get();
      if (!t.exists) continue;
      const td: any = t.data() || {};
      console.log(`\n   TEAM ${tid}: name="${td.name}"  xpSystemEnabled=${td.xpSystemEnabled}`);
      const xpSources = td.xpSources || {};
      console.log(`     xpSources.hatTrick=${JSON.stringify(xpSources.hatTrick)}`);
    }

    // 2) All stats rows grouped by gameId
    const stats = await db.collection('stats').where('playerId', '==', p.id).get();
    console.log(`\n   stats rows: ${stats.size}`);
    const byGame = new Map<string, any>();
    for (const s of stats.docs) {
      const r: any = s.data() || {};
      const gid = r.gameId || '(none)';
      const cur = byGame.get(gid) || {
        goals: 0, rows: 0, opponent: r.opponent,
        isClip: gid.startsWith('clip_'),
        isAdjust: gid.startsWith('adjust_'),
        gameDate: r.gameDate,
        tripId: r.tripId,
        isCorrection: r.isCorrection,
        pendingTrip: r.pendingTripAttribution,
      };
      cur.goals += Number(r.goals || 0);
      cur.rows += 1;
      byGame.set(gid, cur);
    }
    const sorted = [...byGame.entries()].sort((a, b) => {
      const da: any = a[1].gameDate?.toDate ? a[1].gameDate.toDate() : new Date(a[1].gameDate || 0);
      const dbb: any = b[1].gameDate?.toDate ? b[1].gameDate.toDate() : new Date(b[1].gameDate || 0);
      return dbb.getTime() - da.getTime();
    });
    for (const [gid, info] of sorted) {
      const flag = info.isClip ? 'CLIP' : info.isAdjust ? 'ADJUST' : 'REAL';
      const dd = info.gameDate?.toDate ? info.gameDate.toDate() : (info.gameDate ? new Date(info.gameDate) : null);
      const dateStr = dd ? dd.toISOString().slice(0, 10) : 'n/a';
      const trip = info.tripId ? ` trip=${info.tripId}` : '';
      const corr = info.isCorrection ? ' CORRECTION' : '';
      const pend = info.pendingTrip ? ' PENDING_TRIP' : '';
      console.log(`     ${dateStr}  ${String(gid).slice(0, 24).padEnd(26)}  ${flag.padEnd(7)}  g=${info.goals}  rows=${info.rows}  opp=${info.opponent}${trip}${corr}${pend}`);
    }

    // 3) For each REAL gameId where goals > 0, inspect the live_games timeline + any player_media clips
    const realGameIds = [...byGame.keys()].filter(g => !g.startsWith('clip_') && !g.startsWith('adjust_') && g !== '(none)');
    console.log(`\n   Inspecting ${realGameIds.length} real game ids for timeline + media goal counts…`);
    for (const gid of realGameIds) {
      const [lg, media] = await Promise.all([
        db.collection('live_games').doc(gid).get(),
        db.collection('player_media').where('gameId', '==', gid).get(),
      ]);
      let tlGoals = 0;
      if (lg.exists) {
        const tl: any[] = Array.isArray((lg.data() as any)?.timeline) ? (lg.data() as any).timeline : [];
        tlGoals = tl.filter(t => t?.kind === 'goal' && t?.playerId === p.id).length;
      }
      let mediaGoals = 0;
      media.forEach(m => {
        const md: any = m.data() || {};
        if (md.goalScorerId !== p.id) return;
        if (md.countsForStats === false) return;
        if (md.isActive === false) return;
        mediaGoals += 1;
      });
      const statsRow = byGame.get(gid);
      const statsGoals = statsRow?.goals || 0;
      const combined = Math.max(tlGoals, mediaGoals, statsGoals);
      const flag = combined >= 3 ? '  ← HAT-TRICK-ELIGIBLE' : '';
      console.log(`     ${gid}  timeline=${tlGoals}  media=${mediaGoals}  stats=${statsGoals}  combined=${combined}${flag}`);
      // Pull the event too for context (date, opponent, title)
      const ev = await db.collection('events').doc(gid).get();
      if (ev.exists) {
        const ed: any = ev.data() || {};
        const ddE = ed.date?.toDate ? ed.date.toDate() : (ed.date ? new Date(ed.date) : null);
        console.log(`       event: title="${ed.title || ''}"  opp="${ed.opponent || ''}"  date=${ddE ? ddE.toISOString().slice(0, 10) : 'n/a'}  result="${ed.result || ''}"  seasonId=${ed.seasonId || 'n/a'}`);
      }
    }
  }

  process.exit(0);
})();
