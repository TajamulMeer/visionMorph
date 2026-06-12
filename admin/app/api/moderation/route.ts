import { NextRequest, NextResponse } from 'next/server';
import { getFlaggedGenerations } from '@/lib/firebase-admin';

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const limit  = parseInt(searchParams.get('limit') ?? '24', 10);
  const cursor = searchParams.get('cursor') ?? undefined;

  const result = await getFlaggedGenerations({ limit, cursor });
  return NextResponse.json(result);
}
