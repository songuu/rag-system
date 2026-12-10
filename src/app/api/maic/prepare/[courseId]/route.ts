import { createLegacyRagRouteResponse } from '@/lib/security/legacy-route-policy';
import { NextRequest, NextResponse } from 'next/server';
import { createSseResponse } from '@/lib/maic/sse-utils';
import {
  getPrepareRunner,
  resolvePrepareStartStatus,
} from '@/lib/maic/pipeline/prepare-runner';
import { getMaicStore } from '@/lib/maic/course-store';
import type { PrepareEvent } from '@/lib/maic/types';

export const runtime = 'nodejs';

export async function POST(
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
  if (course.status === 'ready' && course.prepared) {
    return NextResponse.json({ success: true, data: { status: 'ready' } });
  }

  const runner = getPrepareRunner();
  const startStatus = resolvePrepareStartStatus(course.status, runner.isRunning(courseId));
  if (startStatus === 'running') {
    return NextResponse.json({ success: true, data: { status: 'running' } });
  }

  void runner.start(courseId);
  return NextResponse.json({ success: true, data: { status: startStatus } });
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
): Promise<Response> {
  const unavailable = createLegacyRagRouteResponse();
  if (unavailable) return unavailable;
  const { courseId } = await params;

  return createSseResponse<PrepareEvent>(async emitter => {
    const runner = getPrepareRunner();
    const unsubscribe = runner.subscribe(courseId, event => {
      emitter.emit(event);
      if (event.type === 'prepare:done' || event.type === 'prepare:error') {
        emitter.close();
      }
    });

    const course = await getMaicStore().getCourse(courseId);
    if (course?.status === 'ready') {
      emitter.emit({
        type: 'prepare:done',
        data: { course_id: courseId, message: '课程已就绪', progress: 1 },
      });
      emitter.close();
    } else if (course?.status === 'failed' && !runner.isRunning(courseId)) {
      emitter.emit({
        type: 'prepare:error',
        data: { course_id: courseId, error: course.error || '课程准备失败', message: course.error || '课程准备失败' },
      });
      emitter.close();
    }

    return { cleanup: unsubscribe };
  });
}
