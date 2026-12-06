
import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const expectedToken = process.env.DIAGNOSTIC_TOKEN;
  const receivedToken = request.headers.get('x-diagnostic-token');

  if (!expectedToken || receivedToken !== expectedToken) {
    return NextResponse.json(
      { success: false, error: 'Unauthorized' },
      { status: 401 }
    );
  }

  const backendUrl = process.env.PYTHON_API_URL;

  if (!backendUrl) {
    return NextResponse.json({
      success: false,
      error: 'PYTHON_API_URL is missing',
    }, { status: 500 });
  }

  const started = Date.now();

  try {
    const response = await fetch(`${backendUrl.replace(/\/$/, '')}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });

    const body = await response.text();

    return NextResponse.json({
      success: response.ok,
      status: response.status,
      response: body,
      elapsed_ms: Date.now() - started,
      backend_host: new URL(backendUrl).host,
    });
  } catch (error: any) {
    return NextResponse.json({
      success: false,
      error: error?.message || String(error),
      cause: error?.cause?.message || null,
      code: error?.cause?.code || null,
      elapsed_ms: Date.now() - started,
      backend_host: new URL(backendUrl).host,
    }, { status: 502 });
  }
}
