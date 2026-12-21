import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { db } from '../../utils/firebase';
import type { Registration, OfferLetter } from '../../types';

// ============================================================
// Needs Attention — itemized actionable list. Complements
// AdminCockpit (which shows COUNTS) with the specific rows an
// admin should resolve today. Each row taps through to its
// detail surface so the admin can act in one tap.
//
// Phase 1 scope (3 categories):
//   - Registrations unpaid > 48h
//   - Offers sent > 72h without a response
//   - Active teams missing a head coach
//
// Later phases can layer: tasks overdue, forms unsigned past
// deadline, medical forms missing on paid players, etc.
// ============================================================

type Props = {
  clubId: string;
};

type Item = {
  key: string;
  tone: 'money' | 'offer' | 'team';
  label: string;
  detail: string;
  ageDays: number;
  to: string;
};

const DAYS_MS = 24 * 60 * 60 * 1000;

export const NeedsAttentionFeed: React.FC<Props> = ({ clubId }) => {
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (!clubId) { setItems([]); setLoading(false); return; }
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        const now = Date.now();
        const [regsSnap, offersSnap, teamsSnap] = await Promise.all([
          getDocs(query(
            collection(db, 'registrations'),
            where('clubId', '==', clubId),
            where('status', '==', 'pending_payment'),
          )),
          getDocs(query(
            collection(db, 'offers'),
            where('clubId', '==', clubId),
          )),
          getDocs(query(
            collection(db, 'teams'),
            where('clubId', '==', clubId),
            where('isActive', '==', true),
          )),
        ]);
        if (cancelled) return;

        const next: Item[] = [];

        // Unpaid registrations older than 48h.
        for (const d of regsSnap.docs) {
          const r = { id: d.id, ...(d.data() as any) } as Registration;
          const created = toDate((r as any).createdAt);
          if (!created) continue;
          const ageDays = Math.floor((now - created.getTime()) / DAYS_MS);
          if (ageDays < 2) continue;
          const name = `${r.player?.firstName || ''} ${r.player?.lastName || ''}`.trim() || 'Family';
          next.push({
            key: `reg:${r.id}`,
            tone: 'money',
            label: `${name} unpaid`,
            detail: `${ageDays} days since signup`,
            ageDays,
            to: '/club/registrations',
          });
        }

        // Offers sent > 72h with no response. Filter status + age in JS
        // to avoid a composite index for this low-cardinality query.
        for (const d of offersSnap.docs) {
          const o = { id: d.id, ...(d.data() as any) } as OfferLetter;
          if (o.status !== 'sent') continue;
          const created = toDate((o as any).createdAt);
          if (!created) continue;
          const ageDays = Math.floor((now - created.getTime()) / DAYS_MS);
          if (ageDays < 3) continue;
          const name = o.playerName || o.parentEmail || 'Offer';
          next.push({
            key: `offer:${o.id}`,
            tone: 'offer',
            label: `${name} offer waiting`,
            detail: `Sent ${ageDays} days ago${o.teamName ? ` for ${o.teamName}` : ''}`,
            ageDays,
            to: `/offer/${o.id}`,
          });
        }

        // Active teams missing a head coach. Head is a scalar; empty
        // string + undefined both mean "no head."
        for (const d of teamsSnap.docs) {
          const t = { id: d.id, ...(d.data() as any) };
          if (typeof t.headCoachId === 'string' && t.headCoachId) continue;
          const name = t.name || 'Team';
          next.push({
            key: `team:${t.id}`,
            tone: 'team',
            label: `${name} has no head coach`,
            detail: 'Assign one on the team cockpit',
            ageDays: 999, // always sort these toward the top
            to: '/admin/teams',
          });
        }

        next.sort((a, b) => b.ageDays - a.ageDays);
        setItems(next);
      } catch (err) {
        console.warn('[needs-attention] load failed', err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [clubId]);

  // Idle state — collapse the section when nothing is pending so it
  // doesn't take up vertical space on quiet days.
  const empty = !loading && items.length === 0;
  const visible = useMemo(() => items.slice(0, collapsed ? 0 : 50), [items, collapsed]);

  if (empty) return null;

  return (
    <section className="bg-surface-elevated rounded-2xl ring-1 ring-amber-500/30 overflow-hidden">
      <header className="px-4 pt-4 pb-3 flex items-start justify-between gap-3">
        <div>
          <div className="text-[10px] font-extrabold tracking-widest uppercase text-amber-500">Needs attention</div>
          <h2 className="text-lg font-black text-ink-primary leading-tight">
            {loading ? 'Checking…' : items.length === 1 ? '1 thing to resolve' : `${items.length} things to resolve`}
          </h2>
          <p className="text-[11px] text-ink-primary/50 mt-0.5">
            Oldest first — tap any row to take action.
          </p>
        </div>
        {items.length > 0 && (
          <button
            type="button"
            onClick={() => setCollapsed(c => !c)}
            className="text-[10px] font-extrabold uppercase tracking-widest text-ink-primary/50 hover:text-ink-primary px-2 py-1"
          >
            {collapsed ? 'Expand' : 'Collapse'}
          </button>
        )}
      </header>
      {!collapsed && (
        <ul className="divide-y divide-line-default/5">
          {visible.map(item => (
            <li key={item.key}>
              <Link
                to={item.to}
                className="flex items-start gap-3 px-4 py-2.5 hover:bg-line-default/[0.04] transition"
              >
                <span className={`mt-0.5 shrink-0 w-6 h-6 rounded-full inline-flex items-center justify-center text-[10px] font-extrabold ring-1 ${toneClasses(item.tone)}`} aria-hidden="true">
                  {toneGlyph(item.tone)}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-xs font-bold text-ink-primary truncate">{item.label}</span>
                  <span className="block text-[11px] text-ink-primary/60 truncate">{item.detail}</span>
                </span>
                <svg className="mt-1 w-3 h-3 text-ink-primary/30 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                  <polyline points="9 6 15 12 9 18"/>
                </svg>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

function toneClasses(t: Item['tone']): string {
  switch (t) {
    case 'money': return 'bg-emerald-500/15 text-emerald-600 ring-emerald-400/30';
    case 'offer': return 'bg-violet-500/15 text-violet-500 ring-violet-400/30';
    case 'team':  return 'bg-amber-500/15 text-amber-600 ring-amber-400/30';
  }
}

function toneGlyph(t: Item['tone']): string {
  switch (t) {
    case 'money': return '$';
    case 'offer': return 'O';
    case 'team':  return 'T';
  }
}

function toDate(v: any): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof v?.toDate === 'function') return v.toDate();
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

export default NeedsAttentionFeed;
