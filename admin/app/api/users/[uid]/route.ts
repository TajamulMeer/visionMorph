import { NextRequest, NextResponse } from 'next/server';
import { banUser, unbanUser, grantCredits, getAdminUser } from '@/lib/firebase-admin';
import { headers } from 'next/headers';

export async function GET(
  _req:    NextRequest,
  context: { params: Promise<{ uid: string }> },
) {
  const { uid } = await context.params;
  const user    = await getAdminUser(uid);
  if (!user) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json(user);
}

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ uid: string }> },
) {
  const { uid }          = await context.params;
  const h                = await headers();
  const adminUid         = h.get('x-admin-uid') ?? 'admin';
  const body             = await req.json() as { action: string; reason?: string; amount?: number };

  switch (body.action) {
    case 'ban':
      await banUser(uid, body.reason ?? 'Policy violation', adminUid);
      break;
    case 'unban':
      await unbanUser(uid, adminUid);
      break;
    case 'grant_credits':
      if (body.amount != null) {
        await grantCredits(uid, body.amount, body.reason ?? 'Admin grant', adminUid);
      }
      break;
    default:
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  }

  return NextResponse.json({ success: true });
}
