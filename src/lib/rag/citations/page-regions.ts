export interface CitationPageBox {left: number; top: number; width: number; height: number}
export interface CitationPageRegions {pageNumber: number; pageSize: readonly [number,number]; boxes: CitationPageBox[]}

/** Block-level locations, never invented character-level precision. The first
 * page with intersecting source text is shown; absent geometry stays absent. */
export function selectCitationPageRegions(value: unknown, start: number, end: number): CitationPageRegions | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 64 || !Number.isSafeInteger(start)
    || !Number.isSafeInteger(end) || start < 0 || end <= start) return;
  let result: CitationPageRegions | undefined;
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const item = raw as Record<string,unknown>;
    if (!Number.isSafeInteger(item.startOffset) || !Number.isSafeInteger(item.endOffset)
      || Number(item.startOffset) < 0 || Number(item.endOffset) <= Number(item.startOffset)) return;
    if (Number(item.endOffset) <= start || Number(item.startOffset) >= end) continue;
    const size = item.pageSize, box = item.boundingBox;
    if (!Number.isSafeInteger(item.pageNumber) || Number(item.pageNumber) < 1 || Number(item.pageNumber) > 1000
      || !Array.isArray(size) || size.length !== 2 || !size.every(v=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=20000)
      || !Array.isArray(box) || box.length !== 4 || !box.every(v=>typeof v==='number'&&Number.isFinite(v))
      || typeof item.coordinateOrigin !== 'string' || !['TOPLEFT','BOTTOMLEFT'].includes(item.coordinateOrigin)) return;
    const [w,h] = size as [number,number], [l,t,r,b] = box as [number,number,number,number];
    const top = item.coordinateOrigin === 'TOPLEFT' ? t : h-t;
    const bottom = item.coordinateOrigin === 'TOPLEFT' ? b : h-b;
    if (l < 0 || r > w || top < 0 || bottom > h || r <= l || bottom <= top) return;
    if (!result) result = {pageNumber:Number(item.pageNumber),pageSize:[w,h],boxes:[]};
    if (result.pageNumber !== item.pageNumber) continue;
    if (result.pageSize[0] !== w || result.pageSize[1] !== h) return;
    const projected = {left:l/w,top:top/h,width:(r-l)/w,height:(bottom-top)/h};
    if (!result.boxes.some(box=>JSON.stringify(box)===JSON.stringify(projected))) result.boxes.push(projected);
  }
  return result;
}
