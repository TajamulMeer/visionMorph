import { NextRequest, NextResponse } from 'next/server';
import { approveGeneration, rejectGeneration } from '@/lib/firebase-admin';
import { headers } from 'next/headers';

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id }    = await context.params;
  const { action } = await req.json() as { action: 'approve' | 'reject' };
  const h         = await headers();
  const adminUid  = h.get('x-admin-uid') ?? 'admin';

  if (!id || !action) {
    return NextResponse.json({ error: 'Missing id or action' }, { status: 400 });
  }

  if (action === 'approve') {
    await approveGeneration(id, adminUid);
  } else {
    await rejectGeneration(id, adminUid);
  }

  return NextResponse.json({ success: true });
}
