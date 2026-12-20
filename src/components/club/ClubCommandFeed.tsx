import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { collection, getDocs, limit as fsLimit, orderBy, query, where } from 'firebase/firestore';
import { db } from '../../utils/firebase';
import type { Activity } from '../../types';

// ============================================================
// Club Command Feed — one live stream of every meaningful club
// event in chronological order. Answers the "what happened since
// yesterday" question an admin would otherwise have to answer by
// opening 6 different pages (registrations, offers, forms, tasks,
// payments, whispers).
//
// All signal comes from the existing `activities` collection; this
// component is pure rendering + filtering. No new Firestore writes.
// ============================================================

type FilterKey = 'all' | 'registrations' | 'payments' | 'offers' | 'forms' | 'tasks' | 'medical';

const FILTERS: Array<{ key: FilterKey; label: string; kinds: Activity['kind'][] }> = [
  { key: 'all', label: 'All', kinds: [] },
  { key: 'registrations', label: 'Registrations', kinds: ['registration_submitted', 'registration_paid', 'tryout_invited', 'player_promoted', 'coupon_redeemed'] },
  { key: 'payments', label: 'Payments', kinds: ['registration_paid', 'fee_charged', 'registration_refunded', 'installments_split', 'installment_paid', 'installment_waived'] },
  { key: 'offers', label: 'Offers', kinds: ['offer_sent', 'offer_accepted', 'offer_declined'] },
  { key: 'forms', label: 'Forms', kinds: ['form_signed', 'form_unsigned'] },
  { key: 'tasks', label: 'Tasks', kinds: ['task_created', 'task_assigned', 'task_completed', 'task_reopened'] },
  { key: 'medical', label: 'Medical', kinds: ['medical_updated'] },
];

type Props = {
  clubId: string;
};

export const ClubCommandFeed: React.FC<Props> = ({ clubId }) => {
  const navigate = useNavigate();
  const [activities, setActivities] = useState<Activity[]>([]);
  const [loading, setLoading] = useState(true);
  const [pageLimit, setPageLimit] = useState(50);
  const [filter, setFilter] = useState<FilterKey>('all');

  useEffect(() => {
    if (!clubId) { setActivities([]); setLoading(false); return; }
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        const snap = await getDocs(query(
          collection(db, 'activities'),
          where('clubId', '==', clubId),
          orderBy('createdAt', 'desc'),
          fsLimit(pageLimit),
        ));
        if (cancelled) return;
        const list = snap.docs.map(d => {
          const data = d.data() as any;
          return {
            id: d.id,
            ...data,
            createdAt: data.createdAt?.toDate?.() || new Date(data.createdAt || Date.now()),
          } as Activity;
        });
        setActivities(list);
      } catch (err) {
        console.warn('[club-command] activities load failed', err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [clubId, pageLimit]);

  const visible = useMemo(() => {
    const def = FILTERS.find(f => f.key === filter);
    if (!def || def.kinds.length === 0) return activities;
    const kindSet = new Set(def.kinds);
    return activities.filter(a => kindSet.has(a.kind));
  }, [activities, filter]);

  const grouped = useMemo(() => groupByDay(visible), [visible]);

  return (
    <section className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
      <header className="px-4 pt-4 pb-3 flex items-start justify-between gap-3">
        <div>
          <div className="text-[10px] font-extrabold tracking-widest uppercase text-brand-primary-soft">Club Command</div>
          <h2 className="text-lg font-black text-ink-primary leading-tight">Live activity</h2>
          <p className="text-[11px] text-ink-primary/50 mt-0.5">Every signal in one feed — tap through to act.</p>
        </div>
      </header>
      <div className="px-4 pb-2 flex flex-wrap items-center gap-1.5">
        {FILTERS.map(f => (
          <button
            key={f.key}
            type="button"
            onClick={() => setFilter(f.key)}
            className={`text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded-md transition ${
              filter === f.key
                ? 'bg-brand-primary/15 text-brand-primary-soft ring-1 ring-brand-primary-soft/40'
                : 'bg-surface-base text-ink-primary/60 ring-1 ring-line-default/10 hover:text-ink-primary'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>
      <div>
        {loading && activities.length === 0 ? (
          <div className="px-4 py-8 text-center text-xs text-ink-primary/50">Loading…</div>
        ) : grouped.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className="text-sm font-bold text-ink-primary">Nothing to show yet.</p>
            <p className="text-xs text-ink-primary/50 mt-1">
              {filter === 'all'
                ? 'Activity lands here as soon as parents register, pay, or sign.'
                : 'No matching activity yet — try another filter.'}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-line-default/5">
            {grouped.map(group => (
              <li key={group.label} className="px-4 py-2.5">
                <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/40 mb-1.5">{group.label}</div>
                <ul className="space-y-1.5">
                  {group.items.map(a => <FeedRow key={a.id} activity={a} navigate={navigate} />)}
                </ul>
              </li>
            ))}
          </ul>
        )}
        {!loading && visible.length >= pageLimit && (
          <div className="px-4 py-3 border-t border-line-default/5 text-center">
            <button
              type="button"
              onClick={() => setPageLimit(n => n + 50)}
              className="text-[11px] font-extrabold uppercase tracking-widest text-brand-primary-soft hover:text-ink-primary"
            >
              Load more
            </button>
          </div>
        )}
      </div>
    </section>
  );
};

type Group = { label: string; items: Activity[] };

function groupByDay(items: Activity[]): Group[] {
  const now = new Date();
  const todayKey = ymd(now);
  const yKey = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const buckets = new Map<string, Group>();
  for (const a of items) {
    const d = (a.createdAt as any) instanceof Date ? (a.createdAt as any) as Date : new Date(a.createdAt as any);
    const key = ymd(d);
    const label = key === todayKey ? 'Today' : key === yKey ? 'Yesterday' : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    if (!buckets.has(label)) buckets.set(label, { label, items: [] });
    buckets.get(label)!.items.push(a);
  }
  return Array.from(buckets.values());
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

const FeedRow: React.FC<{ activity: Activity; navigate: (to: string) => void }> = ({ activity: a, navigate }) => {
  const { label, detail, tone } = describeActivity(a);
  const when = (a.createdAt as any)?.toLocaleTimeString?.([], { hour: 'numeric', minute: '2-digit' }) || '';
  const target = resolveTarget(a);
  const onTap = () => {
    if (target?.to) navigate(target.to);
  };
  return (
    <li>
      <button
        type="button"
        onClick={onTap}
        disabled={!target?.to}
        className="w-full text-left flex items-start gap-2.5 px-2 py-1.5 rounded-md hover:bg-line-default/[0.04] disabled:hover:bg-transparent disabled:cursor-default transition"
      >
        <span className={`mt-0.5 shrink-0 w-6 h-6 rounded-full inline-flex items-center justify-center text-[10px] font-extrabold ring-1 ${toneClasses(tone)}`} aria-hidden="true">
          {toneGlyph(tone)}
        </span>
        <span className="flex-1 min-w-0">
          <span className="flex items-baseline gap-2">
            <span className="text-xs font-bold text-ink-primary truncate">{label}</span>
            <span className="text-[10px] text-ink-primary/40 tabular-nums shrink-0">{when}</span>
          </span>
          {detail && <span className="block text-[11px] text-ink-primary/65 truncate">{detail}</span>}
          {(target?.subject || a.actorName) && (
            <span className="block text-[10px] text-ink-primary/40 truncate">
              {target?.subject}
              {target?.subject && a.actorName ? ' · ' : ''}
              {a.actorName ? `by ${a.actorName}` : ''}
            </span>
          )}
        </span>
        {target?.to && (
          <svg className="mt-1 w-3 h-3 text-ink-primary/30 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
            <polyline points="9 6 15 12 9 18"/>
          </svg>
        )}
      </button>
    </li>
  );
};

type Tone = 'register' | 'money' | 'offer' | 'form' | 'task' | 'medical' | 'note' | 'generic';

function toneClasses(t: Tone): string {
  switch (t) {
    case 'register': return 'bg-brand-primary/15 text-brand-primary-soft ring-brand-primary-soft/30';
    case 'money':    return 'bg-emerald-500/15 text-emerald-600 ring-emerald-400/30';
    case 'offer':    return 'bg-violet-500/15 text-violet-500 ring-violet-400/30';
    case 'form':     return 'bg-sky-500/15 text-sky-600 ring-sky-400/30';
    case 'task':     return 'bg-amber-500/15 text-amber-600 ring-amber-400/30';
    case 'medical':  return 'bg-rose-500/15 text-rose-600 ring-rose-400/30';
    case 'note':     return 'bg-surface-base text-ink-primary/60 ring-line-default/15';
    default:         return 'bg-surface-base text-ink-primary/60 ring-line-default/15';
  }
}

function toneGlyph(t: Tone): string {
  switch (t) {
    case 'register': return 'R';
    case 'money':    return '$';
    case 'offer':    return 'O';
    case 'form':     return 'F';
    case 'task':     return 'T';
    case 'medical':  return 'M';
    case 'note':     return 'N';
    default:         return '·';
  }
}

function describeActivity(a: Activity): { label: string; detail?: string; tone: Tone } {
  const p = a.payload || {};
  switch (a.kind) {
    case 'registration_submitted': return { label: 'Registration submitted', detail: p.playerName, tone: 'register' };
    case 'registration_paid':      return { label: 'Payment received', detail: amountDetail(p.amount, p.playerName), tone: 'money' };
    case 'tryout_invited':         return { label: 'Invited to tryout', detail: p.playerName, tone: 'register' };
    case 'offer_sent':             return { label: 'Offer sent', detail: joinDots(p.playerName, p.teamName), tone: 'offer' };
    case 'offer_accepted':         return { label: 'Offer accepted', detail: joinDots(p.playerName, p.teamName), tone: 'offer' };
    case 'offer_declined':         return { label: 'Offer declined', detail: joinDots(p.playerName, p.teamName), tone: 'offer' };
    case 'player_promoted':        return { label: 'Promoted to player', detail: joinDots(p.playerName, p.teamName), tone: 'register' };
    case 'email_sent':             return { label: 'Email sent', detail: p.subject, tone: 'note' };
    case 'fee_charged':            return { label: 'Fee charged', detail: amountDetail(p.amount), tone: 'money' };
    case 'coupon_redeemed':        return { label: 'Coupon redeemed', detail: p.code, tone: 'money' };
    case 'note_added': {
      if (p.note) return { label: 'Note', detail: p.note, tone: 'note' };
      if (p.fromStatus && p.toStatus) return { label: 'Status change', detail: `${p.fromStatus} to ${p.toStatus}`, tone: 'note' };
      return { label: 'Note', tone: 'note' };
    }
    case 'form_signed':            return { label: 'Form signed', detail: p.formName, tone: 'form' };
    case 'form_unsigned':          return { label: 'Form unsigned', detail: p.formName, tone: 'form' };
    case 'task_created':           return { label: 'Task created', detail: p.title, tone: 'task' };
    case 'task_assigned':          return { label: 'Task assigned', detail: p.title, tone: 'task' };
    case 'task_completed':         return { label: 'Task completed', detail: p.title, tone: 'task' };
    case 'task_reopened':          return { label: 'Task reopened', detail: p.title, tone: 'task' };
    case 'registration_refunded':  return { label: 'Refunded', detail: amountDetail(p.amount), tone: 'money' };
    case 'installments_split':     return { label: 'Installments created', detail: p.count ? `${p.count} payments` : undefined, tone: 'money' };
    case 'installment_paid':       return { label: 'Installment paid', detail: amountDetail(p.amount), tone: 'money' };
    case 'installment_waived':     return { label: 'Installment waived', tone: 'money' };
    case 'medical_updated':        return { label: 'Medical updated', detail: p.playerName, tone: 'medical' };
    case 'household_linked':       return { label: 'Household linked', tone: 'note' };
    case 'household_unlinked':     return { label: 'Household unlinked', tone: 'note' };
    default:                       return { label: String(a.kind).replace(/_/g, ' '), tone: 'generic' };
  }
}

function amountDetail(amount: number | undefined, suffix?: string): string | undefined {
  if (typeof amount !== 'number') return suffix;
  const money = `$${(amount / 100).toFixed(2)}`;
  return suffix ? `${money} · ${suffix}` : money;
}

function joinDots(...parts: Array<string | undefined>): string | undefined {
  const filtered = parts.filter(Boolean) as string[];
  return filtered.length > 0 ? filtered.join(' · ') : undefined;
}

// Pick the most useful deep-link destination + subject label for an
// activity. Priority: specific player profile > registration > family
// timeline. Falls back to no-link so the row renders as plain info.
function resolveTarget(a: Activity): { to?: string; subject?: string } {
  if (a.playerId) {
    return { to: `/club/person/${a.playerId}`, subject: a.payload?.playerName };
  }
  if (a.registrationId) {
    return { to: `/club/registrations`, subject: a.payload?.playerName };
  }
  if (a.parentEmail) {
    return { to: `/club/family/${encodeURIComponent(a.parentEmail.toLowerCase())}`, subject: a.parentEmail };
  }
  return {};
}

export default ClubCommandFeed;
