import { NextRequest, NextResponse } from 'next/server';
import { getAdminUsers } from '@/lib/firebase-admin';

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const result = await getAdminUsers({
    limit:        parseInt(searchParams.get('limit') ?? '25', 10),
    cursor:       searchParams.get('cursor') ?? undefined,
    search:       searchParams.get('search') ?? undefined,
    planFilter:   searchParams.get('plan') ?? undefined,
    statusFilter: searchParams.get('status') ?? undefined,
    sortBy:       searchParams.get('sortBy') ?? 'createdAt',
    sortDir:      (searchParams.get('sortDir') as 'asc' | 'desc') ?? 'desc',
  });
  return NextResponse.json(result);
}
