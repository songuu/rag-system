import type {RagCitationPageImage} from './types';

/** Browser-side projection: images are bounded raster data, never arbitrary
 * source URLs, SVG, filesystem references or client-supplied CSS. */
export function parseCitationPageImage(value: unknown): RagCitationPageImage | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid citation page image.');
  const page = value as Record<string,unknown>;
  if (!Number.isSafeInteger(page.pageNumber) || Number(page.pageNumber)<1 || Number(page.pageNumber)>100
    || !Number.isSafeInteger(page.width) || Number(page.width)<1 || Number(page.width)>960
    || !Number.isSafeInteger(page.height) || Number(page.height)<1 || Number(page.height)>1536
    || Number(page.width)*Number(page.height)>1_474_560
    || typeof page.dataUrl !== 'string' || page.dataUrl.length>1_400_000
    || !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(page.dataUrl)
    || !Array.isArray(page.boxes) || !page.boxes.length || page.boxes.length>64) throw new Error('Invalid citation page image.');
  const boxes = page.boxes.map(raw=>{
    if (!raw || typeof raw!=='object' || Array.isArray(raw)) throw new Error('Invalid citation page box.');
    const b=raw as Record<string,unknown>;
    if (!['left','top','width','height'].every(key=>typeof b[key]==='number'&&Number.isFinite(b[key]))
      || Number(b.left)<0 || Number(b.top)<0 || Number(b.width)<=0 || Number(b.height)<=0
      || Number(b.left)+Number(b.width)>1+1e-9 || Number(b.top)+Number(b.height)>1+1e-9) throw new Error('Invalid citation page box.');
    return {left:Number(b.left),top:Number(b.top),width:Number(b.width),height:Number(b.height)};
  });
  return {pageNumber:Number(page.pageNumber),width:Number(page.width),height:Number(page.height),dataUrl:page.dataUrl,boxes};
}
