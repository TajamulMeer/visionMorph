import { NextRequest, NextResponse } from 'next/server';
import { updateTemplate, deleteTemplate } from '@/lib/firebase-admin';

export async function PATCH(
  req:     NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const body   = await req.json() as Record<string, unknown>;
  await updateTemplate(id, body);
  return NextResponse.json({ success: true });
}

export async function DELETE(
  _req:    NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  await deleteTemplate(id);
  return NextResponse.json({ success: true });
}
