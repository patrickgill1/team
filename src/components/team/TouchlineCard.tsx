// @ts-nocheck
/**
 * Touchline — coach's state-of-the-team card on CoachCockpit.
 *
 * Three panels, atomic reveal, each self-suppressing when empty:
 *
 *   1. Who hasn't answered — next upcoming event, roster-size vs
 *      playerRsvps count. Same math as CoachAccordionBar (the
 *      source of truth for "pending RSVPs"): count players where
 *      teamIds array-contains teamId vs Object.keys(playerRsvps).
 *   2. Chatter — last 24h chat_messages where teamId=T and senderId
 *      != me. Reuses CoachAccordionBar's pattern; top 3 previews by
 *      thread. Keep in sync with that component if either changes.
 *   3. Last whistle — most recent completed event. Attendance% from
 *      playerRsvps 'going' / roster. Tap opens EventDetail for the
 *      fuller recap.
 *
 * If all three panels empty, the whole card hides (null return) so
 * quiet days don't fill the cockpit with "nothing to show" cards.
 */

import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  collection,
  getCountFromServer,
  getDocs,
  limit,
  orderBy,
  query,
  Timestamp,
  where,
} from 'firebase/firestore';
import { db } from '../../utils/firebase';

interface Props {
  teamId: string;
  userUid: string | null;
}

interface RsvpPanel {
  eventId: string;
  eventTitle: string;
  missing: number;
  rosterSize: number;
  hoursUntil: number;
}

interface ChatPreview {
  threadId: string;
  senderName: string;
  snippet: string;
  timestamp: Date;
}

interface LastWhistlePanel {
  eventId: string;
  eventTitle: string;
  eventDate: Date;
  attendance: number;
  rosterSize: number;
}

const TouchlineCard: React.FC<Props> = ({ teamId, userUid }) => {
  const [loaded, setLoaded] = useState(false);
  const [rsvp, setRsvp] = useState<RsvpPanel | null>(null);
  const [chat, setChat] = useState<ChatPreview[]>([]);
  const [last, setLast] = useState<LastWhistlePanel | null>(null);

  useEffect(() => {
    if (!teamId) { setLoaded(true); return; }
    let cancelled = false;

    (async () => {
      const now = new Date();
      const windowBack = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const weekAhead = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const weekBack = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);

      try {
        const [upcomingSnap, pastSnap, chatSnap, rosterCountSnap] = await Promise.all([
          getDocs(query(
            collection(db, 'events'),
            where('teamId', '==', teamId),
            where('date', '>=', Timestamp.fromDate(now)),
            where('date', '<=', Timestamp.fromDate(weekAhead)),
            orderBy('date', 'asc'),
            limit(5),
          )).catch(() => ({ docs: [] as any[] })),
          getDocs(query(
            collection(db, 'events'),
            where('teamId', '==', teamId),
            where('date', '>=', Timestamp.fromDate(weekBack)),
            where('date', '<', Timestamp.fromDate(now)),
            orderBy('date', 'desc'),
            limit(5),
          )).catch(() => ({ docs: [] as any[] })),
          getDocs(query(
            collection(db, 'chat_messages'),
            where('teamId', '==', teamId),
            orderBy('timestamp', 'desc'),
            limit(15),
          )).catch(() => ({ docs: [] as any[] })),
          getCountFromServer(query(
            collection(db, 'players'),
            where('teamIds', 'array-contains', teamId),
          )).catch(() => ({ data: () => ({ count: 0 }) })),
        ]);
        if (cancelled) return;

        const rosterSize = rosterCountSnap.data().count;

        // RSVP gap: first active upcoming event
        const nextEv = upcomingSnap.docs.find(d => (d.data() as any).isActive !== false);
        if (nextEv && rosterSize > 0) {
          const d: any = nextEv.data();
          const dt = d.date?.toDate?.() || new Date(d.date);
          const responded = Object.keys(d.playerRsvps || {}).length;
          const missing = Math.max(0, rosterSize - responded);
          if (missing > 0) {
            setRsvp({
              eventId: nextEv.id,
              eventTitle: d.title || 'Next event',
              missing,
              rosterSize,
              hoursUntil: Math.max(0, (dt.getTime() - now.getTime()) / 3600000),
            });
          }
        }

        // Chatter: last-24h messages from someone other than me
        const recent = chatSnap.docs.filter((d) => {
          const data: any = d.data();
          const ts = data.timestamp?.toDate?.() || new Date(data.timestamp || 0);
          const fromOther = data.senderId && data.senderId !== userUid;
          return fromOther && ts >= windowBack;
        });
        if (recent.length > 0) {
          const byThread = new Map<string, ChatPreview>();
          for (const d of recent) {
            const data: any = d.data();
            if (data.threadId && byThread.has(data.threadId)) continue;
            const ts = data.timestamp?.toDate?.() || new Date(data.timestamp || 0);
            const snippet = (data.content || '')
              .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
              .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
              .replace(/[#*_`>~]+/g, '')
              .replace(/\s+/g, ' ')
              .trim();
            byThread.set(data.threadId || d.id, {
              threadId: data.threadId || d.id,
              senderName: data.senderName || 'Member',
              snippet: snippet || '(no text)',
              timestamp: ts,
            });
            if (byThread.size >= 3) break;
          }
          setChat(Array.from(byThread.values()));
        }

        // Last whistle: most recent active past event
        const lastEv = pastSnap.docs.find(d => (d.data() as any).isActive !== false);
        if (lastEv && rosterSize > 0) {
          const d: any = lastEv.data();
          const dt = d.date?.toDate?.() || new Date(d.date);
          const playerRsvps = d.playerRsvps || {};
          const going = Object.values(playerRsvps).filter((r: any) => r?.status === 'going').length;
          setLast({
            eventId: lastEv.id,
            eventTitle: d.title || 'Last session',
            eventDate: dt,
            attendance: going,
            rosterSize,
          });
        }
      } catch {
        // Fail silent — individual panels already fall back on their own.
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();

    return () => { cancelled = true; };
  }, [teamId, userUid]);

  const empty = !rsvp && chat.length === 0 && !last;
  if (!loaded) {
    // Atomic fade-in: brief empty slot, no skeleton.
    return <div className="h-0" aria-hidden="true" />;
  }
  if (empty) return null;

  return (
    <section
      className="rounded-2xl bg-surface-elevated ring-1 ring-line-default/10 p-4 transition-opacity duration-300 opacity-100"
      aria-label="Touchline — team pulse"
    >
      <div className="flex items-center justify-between mb-3">
        <div>
          <p className="text-[10px] font-extrabold tracking-widest uppercase text-brand-primary-soft">On the touchline</p>
          <h2 className="text-base font-black text-ink-primary leading-tight mt-0.5">What's up with your team</h2>
        </div>
      </div>

      <div className="space-y-3">
        {rsvp && (
          <Link
            to={`/events/${rsvp.eventId}`}
            className="group flex items-start gap-3 rounded-xl bg-surface-base ring-1 ring-line-default/10 hover:ring-brand-primary/30 transition p-3"
          >
            <span className="shrink-0 w-8 h-8 rounded-full bg-amber-500/15 text-amber-500 flex items-center justify-center" aria-hidden="true">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.4} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4m0 4h.01M4.93 4.93a10 10 0 1014.14 0" />
              </svg>
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/60">Who hasn't answered</p>
              <p className="text-sm font-bold text-ink-primary mt-0.5 truncate">
                {rsvp.missing} of {rsvp.rosterSize} haven't RSVP'd
              </p>
              <p className="text-[11px] text-ink-primary/55 mt-0.5 truncate">
                {rsvp.eventTitle}
                {rsvp.hoursUntil < 48 ? ` · in ${Math.max(1, Math.round(rsvp.hoursUntil))}h` : ''}
              </p>
            </div>
            <svg className="w-4 h-4 text-ink-primary/35 group-hover:text-brand-primary mt-1 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.4} viewBox="0 0 24 24">
              <polyline points="9 6 15 12 9 18" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </Link>
        )}

        {chat.length > 0 && (
          <Link
            to="/chat"
            className="group block rounded-xl bg-surface-base ring-1 ring-line-default/10 hover:ring-brand-primary/30 transition p-3"
          >
            <div className="flex items-center justify-between">
              <p className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/60">Chatter</p>
              <span className="text-[11px] font-bold text-brand-primary-soft tabular-nums">
                {chat.length} new
              </span>
            </div>
            <div className="mt-2 space-y-1.5">
              {chat.map((m) => (
                <div key={m.threadId} className="flex items-baseline gap-2 min-w-0">
                  <span className="text-xs font-bold text-ink-primary shrink-0">{m.senderName.split(/\s+/)[0]}</span>
                  <span className="text-xs text-ink-primary/70 truncate min-w-0 flex-1">{m.snippet}</span>
                </div>
              ))}
            </div>
          </Link>
        )}

        {last && (
          <Link
            to={`/events/${last.eventId}`}
            className="group flex items-start gap-3 rounded-xl bg-surface-base ring-1 ring-line-default/10 hover:ring-brand-primary/30 transition p-3"
          >
            <span className="shrink-0 w-8 h-8 rounded-full bg-emerald-500/15 text-emerald-500 flex items-center justify-center" aria-hidden="true">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.4} viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-[11px] font-extrabold tracking-widest uppercase text-ink-primary/60">Last whistle</p>
              <p className="text-sm font-bold text-ink-primary mt-0.5 truncate">
                {last.attendance} of {last.rosterSize} marked going
              </p>
              <p className="text-[11px] text-ink-primary/55 mt-0.5 truncate">
                {last.eventTitle} · {last.eventDate.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}
              </p>
            </div>
            <svg className="w-4 h-4 text-ink-primary/35 group-hover:text-brand-primary mt-1 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.4} viewBox="0 0 24 24">
              <polyline points="9 6 15 12 9 18" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </Link>
        )}
      </div>
    </section>
  );
};

export default TouchlineCard;
