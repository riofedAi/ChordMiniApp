import { NextRequest, NextResponse } from 'next/server';
import { verifyAppCheckRequest } from '@/utils/serverAppCheck';
import { createR2AudioUpload } from '@/services/storage/r2StorageService';

export const runtime = 'nodejs';

const MAX_AUDIO_BYTES = 50 * 1024 * 1024;

export async function POST(request: NextRequest) {
  const appCheck = await verifyAppCheckRequest(request);
  if (!appCheck.ok) {
    return NextResponse.json(
      { success: false, error: appCheck.error },
      { status: appCheck.status || 403 },
    );
  }

  let body: { sizeBytes?: unknown; contentType?: unknown; filename?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const sizeBytes = Number(body.sizeBytes);
  const contentType = typeof body.contentType === 'string' && body.contentType.startsWith('audio/')
    ? body.contentType
    : 'audio/mpeg';
  const filename = typeof body.filename === 'string' ? body.filename.slice(0, 180) : 'audio';

  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_AUDIO_BYTES) {
    return NextResponse.json({ error: 'Maximum audio upload size is 50 MB.' }, { status: 413 });
  }

  try {
    const result = await createR2AudioUpload(sizeBytes, contentType, filename);
    return NextResponse.json({ success: true, provider: 'r2', ...result });
  } catch (error) {
    console.error('R2 upload URL generation failed:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Unable to prepare R2 upload.' },
      { status: 500 },
    );
  }
}
