import type {RagCitationPageImage} from '@/lib/rag/citations/types';

export default function CitationPagePreview({page}: {page:RagCitationPageImage}) {
  return <figure className="mt-4 overflow-hidden rounded-lg border border-gray-200 bg-gray-50" aria-label={`第 ${page.pageNumber} 页引用位置`}>
    <figcaption className="border-b px-3 py-2 text-xs leading-relaxed text-gray-600">
      第 {page.pageNumber} 页 · 首个可定位页面。高亮为解析块范围，可能包含相邻文字。
    </figcaption>
    <div className="relative mx-auto w-full bg-white" style={{maxWidth:page.width}}>
      {/* A validated in-memory raster is already bounded; no image proxy, URL or native PDF viewer is used. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={page.dataUrl} width={page.width} height={page.height} alt={`原文第 ${page.pageNumber} 页，引用区域以黄色标记`}
        className="block h-auto w-full" draggable={false}/>
      {page.boxes.map((box,index)=><span key={index} aria-hidden="true" data-citation-region="true"
        className="pointer-events-none absolute border-2 border-amber-500 bg-amber-300/30"
        style={{left:`${box.left*100}%`,top:`${box.top*100}%`,width:`${box.width*100}%`,height:`${box.height*100}%`}}/>)}
    </div>
  </figure>;
}
