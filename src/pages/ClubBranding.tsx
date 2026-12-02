// @ts-nocheck
import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '../utils/firebase';
import { useAuth } from '../hooks/useAuth';
import { useClubId } from '../hooks/useClubId';
import { isClubAdmin } from '../utils/helpers';
import ClubBrandingCard from '../components/club/ClubBrandingCard';
import ClubStoreCard from '../components/club/ClubStoreCard';
import Header from '../components/common/Header';

// Standalone club-admin page for logo + brand color. Reachable from
// the Branding chip in /club's admin-tools strip. Loads the club doc
// in real-time so a save in the card immediately reflects on the
// preview surfaces below.

const ClubBranding: React.FC = () => {
  const navigate = useNavigate();
  const { userData } = useAuth();
  // useClubId returns { clubId, loading }; assigning the whole object
  // to clubId threw on doc(db, 'clubs', <object>), which surfaced as
  // 'Something went wrong'. Patrick 2026-06-25.
  const { clubId, loading: clubIdLoading } = useClubId();
  const [club, setClub] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (clubIdLoading) return;
    if (!clubId) { setLoading(false); return; }
    const unsub = onSnapshot(
      doc(db, 'clubs', clubId),
      (snap) => {
        setClub(snap.exists() ? { id: snap.id, ...(snap.data() as any) } : null);
        setLoading(false);
      },
      () => setLoading(false),
    );
    return () => unsub();
  }, [clubId, clubIdLoading]);

  if (!isClubAdmin(userData)) {
    return (
      <div className="min-h-screen bg-surface-base text-ink-primary p-6">
        <Header title="Branding" />
        <div className="max-w-md mx-auto mt-10 bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 p-6">
          <p className="text-ink-primary/80">Only club admins can change branding.</p>
          <Link to="/club" className="mt-4 inline-block text-brand-primary-soft text-sm font-bold">← Back to club</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-surface-base text-ink-primary pb-20">
      <Header title="Branding" subtitle={club?.name || 'Club'} />
      <div className="max-w-2xl mx-auto px-4 sm:px-6 py-6 space-y-5">
        {loading ? (
          <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 p-6 text-sm text-ink-primary/50">Loading…</div>
        ) : !club ? (
          <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 p-6 text-sm text-ink-primary/80">
            No active club found.
          </div>
        ) : (
          <>
            <ClubBrandingCard club={club} />

            <ClubStoreCard club={club} />

            {/* Live preview — shows the parent invite landing as it
                would appear to a new family. Only the surfaces that
                read brandColor/logoUrl render the club brand; the
                rest of the app stays on the GoalKickr palette. */}
            <div className="bg-surface-elevated rounded-2xl ring-1 ring-line-default/10 overflow-hidden">
              <div className="px-5 py-4 border-b border-line-default/5">
                <p className="text-[10px] font-extrabold tracking-widest uppercase text-ink-primary/55">Preview</p>
                <h2 className="text-ink-primary font-bold">How parents see your invite</h2>
              </div>
              <div className="p-5">
                <div
                  className="rounded-xl ring-1 ring-line-default/10 bg-surface-base p-5 flex items-center gap-4"
                  style={{ boxShadow: `inset 0 2px 0 ${club.brandColor || 'rgb(var(--brand-primary))'}` }}
                >
                  {club.logoUrl ? (
                    <img loading="lazy" decoding="async"
                      src={club.logoUrl}
                      alt={club.name}
                      className="w-14 h-14 rounded-lg object-contain bg-line-default/5 ring-1 ring-line-default/10"
                    />
                  ) : (
                    <div
                      className="w-14 h-14 rounded-lg flex items-center justify-center text-white font-black text-lg"
                      style={{ backgroundColor: club.brandColor || 'rgb(var(--brand-primary))' }}
                    >
                      {(club.name || 'C').slice(0, 1).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="text-ink-primary font-bold leading-tight">{club.name || 'Your club'}</p>
                    <p className="text-ink-primary/60 text-xs mt-1">A coach invited your family to join.</p>
                    <button
                      type="button"
                      className="mt-3 inline-flex items-center px-3 py-1.5 rounded-md text-white font-bold text-xs"
                      style={{ backgroundColor: club.brandColor || 'rgb(var(--brand-primary))' }}
                    >
                      Accept invite
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => navigate('/club')}
              className="text-ink-primary/60 text-sm hover:text-ink-primary"
            >
              ← Back to club
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export default ClubBranding;
