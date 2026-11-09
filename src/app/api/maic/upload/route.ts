import { createLegacyRagRouteResponse } from '@/lib/security/legacy-route-policy';
import { NextRequest, NextResponse } from 'next/server';
import { parseSlides } from '@/lib/maic/slide-parser';
import { getMaicStore } from '@/lib/maic/course-store';
import {
  getMaicPrepareCacheIdentity,
  loadPreparedFromCache,
} from '@/lib/maic/prepare-cache';
import {
  getMaicParsedSlidesCacheIdentity,
  loadParsedSlidesFromCache,
  saveParsedSlidesToCache,
} from '@/lib/maic/parsed-slides-cache';
import { mirrorMaicCourseToRagUploads } from '@/lib/maic/rag-bridge';
import { getUnifiedPublicationWriteBlock } from '@/lib/security/unified-publication-write-guard';
import {
  MAIC_SUPPORTED_EXTENSIONS,
  isMaicSupportedFile,
} from '@/lib/maic/upload-validation';

export const runtime = 'nodejs';

export async function POST(req: NextRequest): Promise<Response> {
  const unavailable = createLegacyRagRouteResponse();
  if (unavailable) return unavailable;
  const publicationBlock = getUnifiedPublicationWriteBlock();
  if (publicationBlock) return NextResponse.json({ success: false, error: publicationBlock.message, code: publicationBlock.code }, { status: publicationBlock.status });
  try {
    const form = await req.formData();
    const file = form.get('file');
    const titleField = form.get('title');

    if (!(file instanceof File)) {
      return NextResponse.json({ success: false, error: '未提供文件' }, { status: 400 });
    }

    const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
    if (file.size > MAX_UPLOAD_BYTES) {
      return NextResponse.json(
        { success: false, error: `文件过大,超过 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB` },
        { status: 413 }
      );
    }

    // 早期扩展名校验：避免让 parseSlides 内部抛 "PPTX 中未找到 slide XML" 等模糊错误
    if (!isMaicSupportedFile(file.name)) {
      return NextResponse.json(
        {
          success: false,
          error: `不支持的文件类型，支持的扩展名: ${MAIC_SUPPORTED_EXTENSIONS.join(', ')}`,
        },
        { status: 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const parsedCacheIdentity = getMaicParsedSlidesCacheIdentity({ buffer, filename: file.name });
    const cachedParsed = await loadParsedSlidesFromCache(parsedCacheIdentity);
    const parsed = cachedParsed ?? await parseSlides(buffer, file.name);
    if (!cachedParsed) {
      await saveParsedSlidesToCache(parsedCacheIdentity, parsed);
    }
    const cacheIdentity = getMaicPrepareCacheIdentity({
      sourceText: parsed.raw_text,
      pages: parsed.pages,
    });
    const ragAsset = await mirrorMaicCourseToRagUploads({
      sourceText: parsed.raw_text,
      sourceFilename: file.name,
      sourceHash: cacheIdentity.source_hash,
      pageCount: parsed.pages.length,
    });

    const course_id = `course_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const title =
      typeof titleField === 'string' && titleField.trim()
        ? titleField.trim()
        : file.name.replace(/\.[^.]+$/, '');
    const titleSource = typeof titleField === 'string' && titleField.trim() ? 'user' : 'filename';

    const course = await getMaicStore().createCourse({
      course_id,
      title,
      title_source: titleSource,
      source_filename: file.name,
      source_text: parsed.raw_text,
      source_pages: parsed.pages,
      source_hash: cacheIdentity.source_hash,
      rag_asset: ragAsset,
    });

    const cached = await loadPreparedFromCache(cacheIdentity);
    if (cached) {
      await getMaicStore().setCoursePrepared(course.course_id, cached.prepared);
    }

    return NextResponse.json({
      success: true,
      data: {
        course_id: course.course_id,
        title: course.title,
        pages: parsed.pages.length,
        cached: !!cached,
        parsed_cached: !!cachedParsed,
        rag_asset: ragAsset,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'upload failed';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
