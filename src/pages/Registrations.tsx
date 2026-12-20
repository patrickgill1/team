import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { collection, getDocs, orderBy, query, where, doc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { db } from '../utils/firebase';
import { useAuth } from '../contexts/AuthContext';
import { isClubAdmin } from '../utils/helpers';
import { logActivity } from '../utils/activityLog';
import { sendPushToParentEmails } from '../utils/notify';
import type { Registration, Activity } from '../types';
import RegistrationBlastModal from '../components/club/RegistrationBlastModal';
import BulkEmailModal from '../components/club/BulkEmailModal';
import { useClubId } from '../hooks/useClubId';
import { useClubScopes } from '../hooks/useClubScopes';

// Admin view of every registration in the club's pipeline. Filter by
// season, age group, gender, status. Each row opens a panel for editing
// status (mark paid / invite to tryout / accept offer / decline). The
// real CRM-grade detail view comes in Module 2; this is the minimum
// for the admin to see who's registered and move them through stages.

type StatusKey = Registration['status'];

const STATUS_TONES: Record<StatusKey, { bg: string; text: string; ring: string; label: string }> = {
  pending_payment: { bg: 'bg-amber-500/20', text: 'text-amber-200', ring: 'ring-amber-300', label: 'Pending payment' },
  paid: { bg: 'bg-emerald-500/20', text: 'text-emerald-200', ring: 'ring-emerald-300', label: 'Paid' },
  tryout_invited: { bg: 'bg-brand-primary/20', text: 'text-brand-primary-soft', ring: 'ring-brand-primary-soft', label: 'Tryout invited' },
  offer_sent: { bg: 'bg-violet-500/20', text: 'text-violet-200', ring: 'ring-violet-300', label: 'Offer sent' },
  accepted: { bg: 'bg-emerald-500/20', text: 'text-emerald-100', ring: 'ring-emerald-400', label: 'Accepted' },
  declined: { bg: 'bg-rose-500/20', text: 'text-rose-800', ring: 'ring-rose-300', label: 'Declined' },
  withdrawn: { bg: 'bg-surface-base', text: 'text-ink-primary/85', ring: 'ring-line-default/15', label: 'Withdrawn' },
};

const Registrations: React.FC = () => {
  const { userData } = useAuth();
  const { clubId } = useClubId();
  const { has: hasClubScope } = useClubScopes(clubId);
  // Page-level gate: 'registrations' scope OR legacy isClubAdmin
  // (back-compat for admins set up before v3.5.8 scope system).
  const allowed = hasClubScope('registrations') || isClubAdmin(userData);

  const [seasons, setSeasons] = useState<any[]>([]);
  const [seasonId, setSeasonId] = useState<string>('all');
  const [registrations, setRegistrations] = useState<Registration[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [filterStatus, setFilterStatus] = useState<StatusKey | 'all'>('all');
  const [filterAge, setFilterAge] = useState<string>('all');
  const [filterGender, setFilterGender] = useState<string>('all');
  const [showBlast, setShowBlast] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkRunning, setBulkRunning] = useState(false);
  const [showBulkEmail, setShowBulkEmail] = useState(false);

  // Cockpit expansion — one row at a time. Lazy-load activity timeline
  // per registration; small N per reg so a single query is fine.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [actsByReg, setActsByReg] = useState<Record<string, Activity[]>>({});
  const [loadingActs, setLoadingActs] = useState<Record<string, boolean>>({});
  const [noteDraft, setNoteDraft] = useState<Record<string, string>>({});
  const [savingNote, setSavingNote] = useState<string | null>(null);

  useEffect(() => {
    if (!allowed) { setLoading(false); return; }
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        const seasonsSnap = clubId
          ? await getDocs(query(collection(db, 'seasons'), where('clubId', '==', clubId), orderBy('createdAt', 'desc')))
          : { docs: [] as any[] };
        if (cancelled) return;
        const ss = seasonsSnap.docs.map((d: any) => ({ id: d.id, ...(d.data() as any) }));
        setSeasons(ss);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [allowed, clubId]);

  const reload = async () => {
    if (!allowed || !clubId) return;
    try {
      setLoading(true);
      // 2026-07-14: registrations LIST rule requires clubId scope.
      let q;
      if (seasonId === 'all') {
        q = query(collection(db, 'registrations'), where('clubId', '==', clubId), orderBy('createdAt', 'desc'));
      } else {
        q = query(collection(db, 'registrations'), where('clubId', '==', clubId), where('seasonId', '==', seasonId), orderBy('createdAt', 'desc'));
      }
      const snap = await getDocs(q);
      const list = snap.docs.map(d => {
        const data = d.data() as any;
        return {
          id: d.id,
          ...data,
          createdAt: data.createdAt?.toDate?.() || new Date(data.createdAt || Date.now()),
        };
      }) as Registration[];
      setRegistrations(list);
    } catch (err) {
      console.warn('registrations load failed', err);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void reload(); }, [seasonId, allowed, clubId]); // eslint-disable-line react-hooks/exhaustive-deps

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return registrations.filter(r => {
      if (filterStatus !== 'all' && r.status !== filterStatus) return false;
      if (filterAge !== 'all' && r.player.ageGroup !== filterAge) return false;
      if (filterGender !== 'all' && r.player.gender !== filterGender) return false;
      if (q) {
        const hay = `${r.player.firstName} ${r.player.lastName} ${r.parents.map(p => `${p.firstName} ${p.lastName} ${p.email}`).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [registrations, search, filterStatus, filterAge, filterGender]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { total: registrations.length, pending_payment: 0, paid: 0, accepted: 0, declined: 0 };
    for (const r of registrations) {
      if (r.status in c) c[r.status]++;
    }
    return c;
  }, [registrations]);

  const ageGroups = useMemo(() => {
    const set = new Set<string>();
    registrations.forEach(r => r.player.ageGroup && set.add(r.player.ageGroup));
    return Array.from(set).sort();
  }, [registrations]);

  // Bulk: apply a status transition to every selected registration that
  // can validly take it. Skips ones already past the target so we don't
  // re-fire activities. Sequential to keep activity ordering sane and
  // avoid hammering Firestore writes — small N in practice.
  const handleBulkStatus = async (next: StatusKey) => {
    if (selected.size === 0) return;
    if (!window.confirm(`Apply "${STATUS_TONES[next].label}" to ${selected.size} registration${selected.size === 1 ? '' : 's'}?`)) return;
    setBulkRunning(true);
    try {
      for (const id of Array.from(selected)) {
        const r = registrations.find(x => x.id === id);
        if (!r || r.status === next) continue;
        try {
          await updateDoc(doc(db, 'registrations', id), {
            status: next,
            updatedAt: serverTimestamp(),
            ...(next === 'paid' ? { paidAt: serverTimestamp() } : {}),
          });
          void logActivity({
            clubId: r.clubId,
            kind: next === 'paid' ? 'registration_paid' : next === 'tryout_invited' ? 'tryout_invited' : 'note_added',
            registrationId: r.id,
            playerId: r.playerId || undefined,
            parentEmail: r.parents[0]?.email,
            seasonId: r.seasonId,
            actorUid: userData?.uid,
            actorName: userData?.name,
            payload: { fromStatus: r.status, toStatus: next, bulk: true },
          });
          void notifyFunnelTransition(r, next);
        } catch (err) {
          console.warn('bulk status update failed for', id, err);
        }
      }
      setSelected(new Set());
      void reload();
    } finally {
      setBulkRunning(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const selectAllVisible = () => {
    setSelected(new Set(visible.map(r => r.id)));
  };

  const clearSelection = () => setSelected(new Set());

  const loadActivitiesFor = async (regId: string) => {
    if (actsByReg[regId]) return;
    setLoadingActs(p => ({ ...p, [regId]: true }));
    try {
      const snap = await getDocs(query(collection(db, 'activities'), where('registrationId', '==', regId)));
      const list = snap.docs.map(d => {
        const data = d.data() as any;
        return {
          id: d.id,
          ...data,
          createdAt: data.createdAt?.toDate?.() || new Date(data.createdAt || Date.now()),
        } as Activity;
      });
      list.sort((a, b) => (b.createdAt as any).getTime() - (a.createdAt as any).getTime());
      setActsByReg(p => ({ ...p, [regId]: list }));
    } catch (err) {
      console.warn('activities load failed', err);
      setActsByReg(p => ({ ...p, [regId]: [] }));
    } finally {
      setLoadingActs(p => ({ ...p, [regId]: false }));
    }
  };

  const toggleExpand = (regId: string) => {
    const next = expandedId === regId ? null : regId;
    setExpandedId(next);
    if (next) void loadActivitiesFor(next);
  };

  const saveNote = async (r: Registration) => {
    const text = (noteDraft[r.id] || '').trim();
    if (!text) return;
    setSavingNote(r.id);
    try {
      await logActivity({
        clubId: r.clubId,
        kind: 'note_added',
        registrationId: r.id,
        playerId: r.playerId || undefined,
        parentEmail: r.parents[0]?.email,
        seasonId: r.seasonId,
        actorUid: userData?.uid,
        actorName: userData?.name,
        payload: { note: text },
      });
      setNoteDraft(p => ({ ...p, [r.id]: '' }));
      // Force reload the timeline for this registration.
      setActsByReg(p => { const n = { ...p }; delete n[r.id]; return n; });
      await loadActivitiesFor(r.id);
    } finally {
      setSavingNote(null);
    }
  };

  const handleStatusChange = async (r: Registration, next: StatusKey) => {
    try {
      await updateDoc(doc(db, 'registrations', r.id), {
        status: next,
        updatedAt: serverTimestamp(),
        ...(next === 'paid' ? { paidAt: serverTimestamp() } : {}),
      });
      void logActivity({
        clubId: r.clubId,
        kind: next === 'paid' ? 'registration_paid' : next === 'tryout_invited' ? 'tryout_invited' : 'note_added',
        registrationId: r.id,
        playerId: r.playerId || undefined,
        parentEmail: r.parents[0]?.email,
        seasonId: r.seasonId,
        actorUid: userData?.uid,
        actorName: userData?.name,
        payload: { fromStatus: r.status, toStatus: next },
      });
      // Push notify the family on meaningful status transitions. Parents
      // who never made an account silently get nothing — the email-based
      // drips already cover that case.
      void notifyFunnelTransition(r, next);
      void reload();
    } catch (err) {
      console.error('status update failed', err);
      alert('Failed to update status — try again.');
    }
  };

  if (!allowed) {
    return (
      <div className="min-h-screen bg-surface-base flex items-center justify-center p-6 text-center">
        <div className="max-w-md">
          <p className="text-sm font-bold text-ink-primary/85">Club admin access only</p>
          <p className="text-xs text-ink-primary/50 mt-1">Registrations are visible to club administrators.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-surface-base">
      <section className="bg-gradient-to-b from-surface-base to-surface-elevated px-4 sm:px-6 py-5 border-b border-brand-primary/10">
        <div className="max-w-6xl mx-auto">
          <Link to="/club" className="inline-flex items-center gap-1.5 text-xs font-bold tracking-widest uppercase text-brand-primary-soft hover:text-ink-primary mb-2">
            <svg className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>
            Club
          </Link>
          <div className="flex items-start justify-between gap-3">
            <div>
              <h1 className="text-2xl sm:text-3xl font-black text-white leading-tight">Registrations</h1>
              <p className="text-sm text-ink-primary/40 mt-0.5">
                Everyone who's signed up for the season — pending, paid, in tryouts, on a team.
              </p>
            </div>
            {clubId && seasons.length > 0 && (
              <button
                type="button"
                onClick={() => setShowBlast(true)}
                className="shrink-0 px-3 py-2 rounded-lg bg-brand-primary/150 hover:bg-brand-primary-soft text-white text-xs font-extrabold uppercase tracking-widest"
              >
                Push email
              </button>
            )}
          </div>
        </div>
      </section>

      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 space-y-3">
        {/* Summary tiles */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Tile label="Total" value={counts.total} tone="slate" />
          <Tile label="Pending payment" value={counts.pending_payment || 0} tone="amber" />
          <Tile label="Paid" value={counts.paid || 0} tone="emerald" />
          <Tile label="Accepted" value={counts.accepted || 0} tone="cyan" />
        </div>

        {/* Filters */}
        <div className="bg-surface-elevated rounded-xl ring-1 ring-line-default/10 p-3 flex flex-wrap items-center gap-2">
          <select value={seasonId} onChange={(e) => setSeasonId(e.target.value)} className="text-sm border border-line-default/15 rounded-lg px-3 py-2">
            <option value="all">All seasons</option>
            {seasons.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select value={filterStatus} onChange={(e) => setFilterStatus(e.target.value as any)} className="text-sm border border-line-default/15 rounded-lg px-3 py-2">
            <option value="all">All statuses</option>
            {(Object.keys(STATUS_TONES) as StatusKey[]).map(s => <option key={s} value={s}>{STATUS_TONES[s].label}</option>)}
          </select>
          <select value={filterAge} onChange={(e) => setFilterAge(e.target.value)} className="text-sm border border-line-default/15 rounded-lg px-3 py-2">
            <option value="all">All ages</option>
            {ageGroups.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
          <select value={filterGender} onChange={(e) => setFilterGender(e.target.value)} className="text-sm border border-line-default/15 rounded-lg px-3 py-2">
            <option value="all">All genders</option>
            <option value="male">Male</option>
            <option value="female">Female</option>
            <option value="other">Other</option>
          </select>
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by player or parent…"
            className="flex-1 min-w-[180px] text-sm border border-line-default/15 rounded-lg px-3 py-2"
          />
          <button
            type="button"
            onClick={selected.size === visible.length && visible.length > 0 ? clearSelection : selectAllVisible}
            className="ml-auto text-[11px] font-bold text-ink-primary/65 hover:text-brand-primary-soft"
          >
            {selected.size === visible.length && visible.length > 0 ? 'Clear all' : 'Select all'}
          </button>
          <span className="text-xs text-ink-primary/50">{visible.length} of {registrations.length}</span>
        </div>

        {/* Table */}
        <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
          {loading ? (
            <div className="p-8 text-center text-sm text-ink-primary/50">Loading…</div>
          ) : visible.length === 0 ? (
            <div className="p-10 text-center">
              <p className="text-sm font-bold text-ink-primary/85">No registrations match.</p>
              <p className="text-xs text-ink-primary/50 mt-1">
                {registrations.length === 0
                  ? 'Once parents start submitting at /register, they show up here.'
                  : 'Try a different filter combination.'}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-line-default/5">
              {visible.map(r => {
                const tone = STATUS_TONES[r.status] || STATUS_TONES.pending_payment;
                const isExpanded = expandedId === r.id;
                return (
                  <li key={r.id} className={`hover:bg-line-default/[0.05] ${isExpanded ? 'bg-line-default/[0.03]' : ''}`}>
                    <div
                      className="px-4 py-3 cursor-pointer"
                      onClick={() => toggleExpand(r.id)}
                      role="button"
                      aria-expanded={isExpanded}
                    >
                    <div className="flex items-start gap-3">
                      <input
                        type="checkbox"
                        checked={selected.has(r.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleSelect(r.id)}
                        className="mt-1 w-4 h-4 rounded border-line-default/15 text-brand-primary focus:ring-brand-primary"
                        title="Select for bulk action"
                      />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-0.5">
                          <span className="text-sm font-bold text-ink-primary">
                            {r.player.firstName} {r.player.lastName}
                          </span>
                          <span className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50 bg-surface-base px-1.5 py-0.5 rounded">
                            {r.player.ageGroup}
                          </span>
                          {r.player.playedBefore && (
                            <span className="text-[10px] font-extrabold tracking-widest uppercase text-brand-primary-soft bg-brand-primary/15 ring-1 ring-brand-primary-soft/30 px-1.5 py-0.5 rounded">Returning</span>
                          )}
                          <span className={`ml-auto text-[10px] font-extrabold tracking-widest uppercase px-2 py-0.5 rounded ${tone.bg} ${tone.text} ring-1 ${tone.ring}`}>
                            {tone.label}
                          </span>
                          <svg
                            className={`w-4 h-4 text-ink-primary/40 transition-transform ${isExpanded ? 'rotate-180' : ''}`}
                            fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"
                            aria-hidden="true"
                          >
                            <polyline points="6 9 12 15 18 9"/>
                          </svg>
                        </div>
                        <div className="text-xs text-ink-primary/65 mb-0.5">
                          {r.player.gender} · DOB {r.player.dateOfBirth}
                          {r.player.preferredPosition ? ` · ${r.player.preferredPosition}` : ''}
                        </div>
                        <div className="text-xs text-ink-primary/50 truncate">
                          {r.parents.map(p => `${p.firstName} ${p.lastName} · ${p.email}`).join(' · ')}
                        </div>
                        {r.player.medicalNotes && (
                          <div className="mt-1 text-[11px] text-amber-300 italic">Med: {r.player.medicalNotes}</div>
                        )}
                        {r.customAnswers && Object.keys(r.customAnswers).length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {Object.entries(r.customAnswers).map(([qid, val]) => {
                              const label = r.customAnswerLabels?.[qid] || qid;
                              const display = typeof val === 'boolean' ? (val ? 'Yes' : 'No') : String(val);
                              if (!display.trim()) return null;
                              return (
                                <span key={qid} className="text-[10px] px-2 py-0.5 rounded bg-surface-base ring-1 ring-line-default/10 text-ink-primary/85">
                                  <span className="text-ink-primary/50">{label}:</span>{' '}
                                  <span className="font-bold">{display}</span>
                                </span>
                              );
                            })}
                          </div>
                        )}
                        <div className="mt-2 flex items-center gap-2 text-[11px] text-ink-primary/50">
                          <span>${((r.amountPaidCents ?? r.registrationFeeCents ?? 0) / 100).toFixed(2)}</span>
                          {r.pricingTierLabel && <span className="text-brand-primary-soft font-bold">· {r.pricingTierLabel}</span>}
                          {r.couponCode && <span className="text-violet-300 font-bold">· {r.couponCode}</span>}
                          <span>·</span>
                          <span>{(r.createdAt as any)?.toLocaleDateString?.() || ''}</span>
                        </div>
                      </div>
                    </div>
                    {/* Status actions */}
                    <div className="mt-2 flex flex-wrap items-center gap-1" onClick={(e) => e.stopPropagation()}>
                      {r.promotedToPlayerId && (
                        <Link
                          to={`/club/person/${r.promotedToPlayerId}`}
                          className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-brand-primary text-white hover:bg-brand-primary/150"
                        >
                          Profile
                        </Link>
                      )}
                      {r.parents?.[0]?.email && (
                        <Link
                          to={`/club/family/${encodeURIComponent(r.parents[0].email.toLowerCase())}`}
                          className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-line-default/[0.04] text-ink-primary/85 ring-1 ring-line-default/10 hover:bg-line-default/[0.08]"
                        >
                          Family
                        </Link>
                      )}
                      {r.status === 'pending_payment' && (
                        <button onClick={() => handleStatusChange(r, 'paid')} className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30 hover:bg-emerald-500/20">
                          Mark paid
                        </button>
                      )}
                      {(r.status === 'paid' || r.status === 'pending_payment') && (
                        <button onClick={() => handleStatusChange(r, 'tryout_invited')} className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-brand-primary/15 text-brand-primary-soft ring-1 ring-brand-primary-soft/30 hover:bg-brand-primary/20">
                          Invite to tryout
                        </button>
                      )}
                      {r.status !== 'withdrawn' && r.status !== 'declined' && r.status !== 'accepted' && (
                        <button onClick={() => handleStatusChange(r, 'withdrawn')} className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-line-default/[0.04] text-ink-primary/65 ring-1 ring-line-default/10 hover:bg-line-default/[0.08]">
                          Withdraw
                        </button>
                      )}
                    </div>
                    </div>
                    {isExpanded && (
                      <div className="px-4 pb-4 pt-1 border-t border-line-default/10 bg-surface-base/40">
                        <div className="grid gap-4 md:grid-cols-2">
                          {/* Parent contacts expanded */}
                          <div>
                            <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50 mb-1.5">
                              Parents
                            </div>
                            <ul className="space-y-1.5">
                              {r.parents.map((p, idx) => (
                                <li key={idx} className="text-xs">
                                  <div className="font-bold text-ink-primary">
                                    {p.firstName} {p.lastName}
                                    {p.relationship ? <span className="font-normal text-ink-primary/50"> · {p.relationship}</span> : null}
                                  </div>
                                  <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-ink-primary/65">
                                    {p.email && (
                                      <a
                                        href={`mailto:${p.email}`}
                                        className="text-brand-primary-soft hover:underline"
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        {p.email}
                                      </a>
                                    )}
                                    {p.phone && (
                                      <a
                                        href={`tel:${p.phone.replace(/[^0-9+]/g, '')}`}
                                        className="text-brand-primary-soft hover:underline"
                                        onClick={(e) => e.stopPropagation()}
                                      >
                                        {p.phone}
                                      </a>
                                    )}
                                  </div>
                                </li>
                              ))}
                            </ul>
                            <div className="mt-3 text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50 mb-1.5">
                              Add note
                            </div>
                            <div onClick={(e) => e.stopPropagation()}>
                              <textarea
                                value={noteDraft[r.id] || ''}
                                onChange={(e) => setNoteDraft(p => ({ ...p, [r.id]: e.target.value }))}
                                placeholder="Internal note (talked to mom, pricing question, etc)"
                                rows={2}
                                className="w-full text-xs rounded-lg border border-line-default/15 px-2 py-1.5 bg-surface-elevated text-ink-primary resize-none"
                              />
                              <div className="mt-1.5 flex justify-end">
                                <button
                                  type="button"
                                  disabled={savingNote === r.id || !(noteDraft[r.id] || '').trim()}
                                  onClick={() => void saveNote(r)}
                                  className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-brand-primary text-white hover:bg-brand-primary/150 disabled:opacity-40"
                                >
                                  {savingNote === r.id ? 'Saving…' : 'Save note'}
                                </button>
                              </div>
                            </div>
                          </div>
                          {/* Activity timeline */}
                          <div>
                            <div className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/50 mb-1.5">
                              Timeline
                            </div>
                            {loadingActs[r.id] ? (
                              <div className="text-xs text-ink-primary/50 italic">Loading…</div>
                            ) : !actsByReg[r.id] || actsByReg[r.id].length === 0 ? (
                              <div className="text-xs text-ink-primary/50 italic">
                                No activity recorded yet. Submitted {(r.createdAt as any)?.toLocaleDateString?.() || ''}.
                              </div>
                            ) : (
                              <ul className="space-y-1.5">
                                {actsByReg[r.id].map(a => {
                                  const { label, detail } = describeActivity(a);
                                  const when = (a.createdAt as any)?.toLocaleDateString?.() || '';
                                  return (
                                    <li key={a.id} className="text-xs leading-snug">
                                      <div className="flex items-baseline gap-2">
                                        <span className="font-bold text-ink-primary">{label}</span>
                                        <span className="text-[10px] text-ink-primary/40 tabular-nums">{when}</span>
                                      </div>
                                      {detail && <div className="text-ink-primary/65">{detail}</div>}
                                      {a.actorName && (
                                        <div className="text-[10px] text-ink-primary/40">by {a.actorName}</div>
                                      )}
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      {selected.size > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-40 bg-surface-elevated text-ink-primary rounded-2xl shadow-2xl ring-1 ring-brand-primary/20 px-3 py-2 flex items-center gap-2 max-w-[95vw] overflow-x-auto">
          <span className="text-[11px] font-extrabold uppercase tracking-widest text-brand-primary-soft px-2">{selected.size} selected</span>
          <span className="text-ink-primary/85">|</span>
          <button
            type="button"
            disabled={bulkRunning}
            onClick={() => handleBulkStatus('paid')}
            className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-emerald-500/150 hover:bg-emerald-400 disabled:opacity-50"
          >
            Mark paid
          </button>
          <button
            type="button"
            disabled={bulkRunning}
            onClick={() => handleBulkStatus('tryout_invited')}
            className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-brand-primary/150 hover:bg-brand-primary-soft disabled:opacity-50"
          >
            Invite to tryout
          </button>
          <button
            type="button"
            disabled={bulkRunning}
            onClick={() => handleBulkStatus('withdrawn')}
            className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-surface-raised hover:bg-surface-tint disabled:opacity-50"
          >
            Withdraw
          </button>
          <button
            type="button"
            disabled={bulkRunning}
            onClick={() => setShowBulkEmail(true)}
            className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded bg-violet-500/150 hover:bg-violet-400 disabled:opacity-50"
          >
            Email
          </button>
          <button
            type="button"
            onClick={clearSelection}
            className="text-[10px] font-extrabold uppercase tracking-widest px-2 py-1 rounded text-ink-primary/35 hover:text-white"
          >
            Clear
          </button>
        </div>
      )}

      {showBulkEmail && clubId && (
        <BulkEmailModal
          clubId={clubId}
          registrations={registrations.filter(r => selected.has(r.id))}
          signature={{
            name: userData?.name || 'Club Admin',
            role: 'Club Admin',
            email: userData?.email,
          }}
          onClose={() => setShowBulkEmail(false)}
          onSent={() => { /* stays open until Done */ }}
        />
      )}

      {showBlast && clubId && (
        <RegistrationBlastModal
          clubId={clubId}
          seasons={seasons}
          defaultSeasonId={seasonId !== 'all' ? seasonId : seasons.find(s => s.registrationOpen)?.id || seasons[0]?.id}
          signature={{
            name: userData?.name || 'Club Admin',
            role: 'Club Admin',
            email: userData?.email,
            avatarUrl: (userData as any)?.photoURL,
          }}
          onClose={() => setShowBlast(false)}
          onSent={() => { /* modal stays open to show result; close on Done */ }}
        />
      )}
    </div>
  );
};

const Tile: React.FC<{ label: string; value: number; tone: 'amber' | 'emerald' | 'cyan' | 'slate' }> = ({ label, value, tone }) => {
  const tones = {
    amber: 'bg-amber-500/15 ring-amber-400/30 text-amber-900',
    emerald: 'bg-emerald-500/15 ring-emerald-400/30 text-emerald-100',
    cyan: 'bg-brand-primary/15 ring-brand-primary-soft/30 text-brand-primary-soft',
    slate: 'bg-surface-elevated ring-line-default/10 text-ink-primary',
  } as const;
  return (
    <div className={`rounded-xl ring-1 px-4 py-3 ${tones[tone]}`}>
      <div className="text-2xl font-black tabular-nums leading-none">{value}</div>
      <div className="text-[10px] font-extrabold tracking-widest uppercase mt-1 opacity-80">{label}</div>
    </div>
  );
};

// Push notify the family of a meaningful funnel transition. Quiet-fails
// (e.g. parent never made an account) so it never blocks the admin
// action. Only fires for transitions the family cares about — not
// every admin tweak.
async function notifyFunnelTransition(r: Registration, next: StatusKey): Promise<void> {
  const parentEmails = (r.parents || []).map(p => p.email).filter(Boolean) as string[];
  if (parentEmails.length === 0) return;
  const playerName = `${r.player?.firstName || ''} ${r.player?.lastName || ''}`.trim() || 'Your kid';
  let msg: { title: string; body: string; url?: string } | null = null;
  switch (next) {
    case 'paid':
      msg = {
        title: 'Registration confirmed',
        body: `${playerName} is in the pool. Coaches review weekly — you'll hear from us.`,
        url: '/dashboard',
      };
      break;
    case 'tryout_invited':
      msg = {
        title: `${playerName} is invited to tryouts!`,
        body: 'Check your email for date, time, and field details.',
        url: '/dashboard',
      };
      break;
    // offer_sent, accepted, declined, withdrawn fire from their own
    // surfaces (SendOfferModal, Offer.tsx) — those have richer context.
    default:
      return;
  }
  if (!msg) return;
  void sendPushToParentEmails(parentEmails, msg);
}

// Compact label/detail for an Activity row in the timeline. Keep the
// label short and sortable at a glance; put freeform payload in detail.
function describeActivity(a: Activity): { label: string; detail?: string } {
  const p = a.payload || {};
  switch (a.kind) {
    case 'registration_submitted': return { label: 'Registration submitted' };
    case 'registration_paid': return { label: 'Payment received', detail: p.amount ? `$${(p.amount / 100).toFixed(2)}` : undefined };
    case 'tryout_invited': return { label: 'Invited to tryout' };
    case 'offer_sent': return { label: 'Offer sent', detail: p.teamName ? `to ${p.teamName}` : undefined };
    case 'offer_accepted': return { label: 'Offer accepted', detail: p.teamName };
    case 'offer_declined': return { label: 'Offer declined', detail: p.teamName };
    case 'player_promoted': return { label: 'Promoted to player', detail: p.teamName };
    case 'email_sent': return { label: 'Email sent', detail: p.subject };
    case 'fee_charged': return { label: 'Fee charged', detail: p.amount ? `$${(p.amount / 100).toFixed(2)}` : undefined };
    case 'coupon_redeemed': return { label: 'Coupon redeemed', detail: p.code };
    case 'note_added': {
      if (p.note) return { label: 'Note', detail: p.note };
      if (p.fromStatus && p.toStatus) return { label: 'Status change', detail: `${p.fromStatus} to ${p.toStatus}` };
      return { label: 'Note' };
    }
    case 'form_signed': return { label: 'Form signed', detail: p.formName };
    case 'form_unsigned': return { label: 'Form unsigned', detail: p.formName };
    case 'task_created': return { label: 'Task created', detail: p.title };
    case 'task_assigned': return { label: 'Task assigned', detail: p.title };
    case 'task_completed': return { label: 'Task completed', detail: p.title };
    case 'task_reopened': return { label: 'Task reopened', detail: p.title };
    case 'registration_refunded': return { label: 'Refunded', detail: p.amount ? `$${(p.amount / 100).toFixed(2)}` : undefined };
    case 'installments_split': return { label: 'Installments created', detail: p.count ? `${p.count} payments` : undefined };
    case 'installment_paid': return { label: 'Installment paid', detail: p.amount ? `$${(p.amount / 100).toFixed(2)}` : undefined };
    case 'installment_waived': return { label: 'Installment waived' };
    case 'medical_updated': return { label: 'Medical updated' };
    case 'household_linked': return { label: 'Household linked' };
    case 'household_unlinked': return { label: 'Household unlinked' };
    default: return { label: String(a.kind).replace(/_/g, ' ') };
  }
}

export default Registrations;
