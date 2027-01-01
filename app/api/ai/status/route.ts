import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { activeAnalysisSessions } from '../state';

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const userId = session.user.id;
  const existing = activeAnalysisSessions.get(userId);

  if (!existing) {
    return NextResponse.json({ status: 'idle' });
  }

  return NextResponse.json({
    status: existing.status,
    processedCount: existing.processedCount ?? 0,
    totalCount: existing.totalCount ?? 0,
    error: existing.error ?? null,
    errors: existing.errors ?? [],
    log: existing.log ?? [],
    startedAt: existing.startedAt,
    proposalsCreated: existing.proposalsCreated ?? 0,
    autoApproved: existing.autoApproved ?? 0,
    model: existing.model ?? null,
    servedModel: existing.servedModel ?? null,
    elapsedSeconds: existing.startedAt ? Math.floor((Date.now() - existing.startedAt) / 1000) : 0,
  });
}
