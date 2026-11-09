import { createLegacyRagRouteResponse } from '@/lib/security/legacy-route-policy';
import { NextRequest, NextResponse } from 'next/server';
import { getMaicStore } from '@/lib/maic/course-store';

export const runtime = 'nodejs';

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
): Promise<Response> {
  const unavailable = createLegacyRagRouteResponse();
  if (unavailable) return unavailable;
  const { courseId } = await params;
  const course = await getMaicStore().getCourse(courseId);
  if (!course) {
    return NextResponse.json({ success: false, error: '课程不存在' }, { status: 404 });
  }
  return NextResponse.json({ success: true, data: course });
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
): Promise<Response> {
  const unavailable = createLegacyRagRouteResponse();
  if (unavailable) return unavailable;
  const { courseId } = await params;
  const ok = await getMaicStore().deleteCourse(courseId);
  return NextResponse.json({ success: ok });
}
