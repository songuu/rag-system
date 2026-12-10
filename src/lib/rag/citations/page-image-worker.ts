/** Static trusted program. PDF bytes are data, never executable input. Keeping
 * diagnostics inside the worker avoids global logger hooks across requests. */
export const CITATION_PAGE_PROCESS_SOURCE = String.raw`
let warned=false,rasterStarted=false,parser;
console.log=(...args)=>{if(String(args[0]).startsWith('Warning:'))warned=true;};
console.warn=()=>{warned=true;};console.error=()=>{warned=true;};
process.once('message',async workerData=>{
  let response;
  try {
    const {PDFParse}=await import('pdf-parse');
    parser=new PDFParse({data:workerData.source,verbosity:1,useSystemFonts:true,
      maxImageSize:1474560,canvasMaxAreaInBytes:1474560*4,isEvalSupported:false,stopAtErrors:false});
    const info=await parser.getInfo({partial:[workerData.pageNumber],parsePageInfo:true});
    const page=info.pages[0],width=workerData.pageSize[0],height=workerData.pageSize[1],desired=workerData.desiredWidth;
    if(info.total!==workerData.pageCount||info.pages.length!==1||!page||page.pageNumber!==workerData.pageNumber
      ||!Number.isFinite(page.width)||!Number.isFinite(page.height)||page.width<=0||page.height<=0
      ||Math.abs(page.width-width)>1||Math.abs(page.height-height)>1
      ||Math.ceil(desired*page.height/page.width)>1536||desired*Math.ceil(desired*page.height/page.width)>1474560)
      throw Object.assign(new Error(),{code:'geometry'});
    if(warned)throw Object.assign(new Error(),{code:'incomplete'});
    rasterStarted=true;
    process.send({stage:'raster'},()=>{});
    const result=await parser.getScreenshot({partial:[workerData.pageNumber],desiredWidth:desired,imageBuffer:true,imageDataUrl:false});
    // Its recovering mode emits warnings for omitted images; strict mode can
    // suppress that diagnostic while still returning an incomplete operator
    // list. Reject every warning here instead of accepting recovered output.
    if(warned)throw Object.assign(new Error(),{code:'incomplete'});
    await parser.destroy();parser=undefined;
    const pageImage=result.pages[0],data=new Uint8Array(pageImage.data);
    response={ok:true,total:result.total,pages:[{pageNumber:pageImage.pageNumber,
      width:pageImage.width,height:pageImage.height,mimeType:pageImage.mimeType,data}]};
  } catch(error) {
    try{await parser?.destroy();}catch{}
    response={ok:false,code:['geometry','incomplete'].includes(error?.code)?error.code:'render',rasterStarted};
  } finally {
    process.send(response,()=>process.disconnect());
  }
});
`;
