import { NextRequest, NextResponse } from 'next/server';
import { getTemplates, createTemplate } from '@/lib/firebase-admin';

export async function GET() {
  const templates = await getTemplates();
  return NextResponse.json(templates);
}

export async function POST(req: NextRequest) {
  const body = await req.json() as Parameters<typeof createTemplate>[0];
  const id   = await createTemplate(body);
  return NextResponse.json({ id }, { status: 201 });
}
