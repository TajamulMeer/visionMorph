/**
 * Users Page — admin/app/users/page.tsx
 * Server Component + Client interactions via server actions
 */

import React from 'react';
import { getAdminUsers } from '@/lib/firebase-admin';
import { UsersClient } from './UsersClient';

interface SearchParams { plan?: string; status?: string; cursor?: string; search?: string }

export const revalidate = 0;

export default async function UsersPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const { users, nextCursor, total } = await getAdminUsers({
    limit:        25,
    planFilter:   searchParams.plan,
    statusFilter: searchParams.status,
    cursor:       searchParams.cursor,
  });

  return <UsersClient users={users} nextCursor={nextCursor} total={total} />;
}
