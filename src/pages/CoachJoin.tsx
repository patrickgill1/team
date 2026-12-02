import React from 'react';
import { Navigate } from 'react-router-dom';

// Legacy /coach-join route. All invites now live on /join/:inviteId
// (see InviteJoin.tsx + utils/invites.ts). Stale links from before
// that migration redirect silently to /auth so nobody lands on a
// dead-end stub. Keep this file (not the route) deletable in a
// future sweep once analytics show no /coach-join traffic in 90 days.
const CoachJoin: React.FC = () => <Navigate to="/auth" replace />;

export default CoachJoin;
