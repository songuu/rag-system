import {renderPdfPageImages, type PdfPageImageRendererOptions, type PdfPageScreenshotResult} from '../multimodal/pdf-page-image-renderer';
import type {RagCitationPageImage} from './types';
import type {CitationPageRegions} from './page-regions';
import {spawn, type ChildProcess} from 'node:child_process';
import {CITATION_PAGE_PROCESS_SOURCE} from './page-image-worker';

/** Render only one authorized page, in memory. No URL, original PDF, active
 * document content or persistent image cache crosses the browser boundary. */
export async function renderCitationPageImage(source: Uint8Array, pageCount: number, regions: CitationPageRegions,
  signal: AbortSignal, rendererFactory?: PdfPageImageRendererOptions['rendererFactory']): Promise<RagCitationPageImage> {
  if (source.byteLength > 8*1024*1024 || Buffer.from(source.subarray(0,5)).toString('ascii') !== '%PDF-'
    || !Number.isSafeInteger(pageCount) || pageCount < 1 || pageCount > 100 || regions.pageNumber > pageCount) {
    throw new Error('Citation PDF source exceeds preview limits.');
  }
  const [width,height]=regions.pageSize;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width<=0 || height<=0 || width>20000 || height>20000)
    throw new Error('Citation page geometry is invalid.');
  const desiredWidth=Math.min(960,Math.floor(1536*width/height),Math.floor(Math.sqrt(1_474_560*width/height)));
  if (desiredWidth<1) throw new Error('Citation page geometry cannot be safely rendered.');
  const boundedFactory: NonNullable<PdfPageImageRendererOptions['rendererFactory']> = bytes=>{
    let worker:ChildProcess|undefined;
    return {
      getScreenshot:()=>new Promise((resolve,reject)=>{
        // A native canvas fault must not terminate the web process. Only the
        // fixed trusted program is executable; PDF bytes travel over binary IPC.
        worker=spawn(process.execPath,['--max-old-space-size=128','--max-semi-space-size=32','--eval',CITATION_PAGE_PROCESS_SOURCE],{
          stdio:['ignore','pipe','pipe','ipc'],serialization:'advanced',windowsHide:true,
        });
        // Discard private diagnostics without retaining unbounded output.
        worker.stdout?.resume();worker.stderr?.resume();
        type ChildResult = ({ok:true}&PdfPageScreenshotResult)|{ok:false;code?:string;rasterStarted?:boolean};
        let received:ChildResult|undefined;
        worker.on('message',message=>{
          if(message&&typeof message==='object'&&'ok' in message)received=message as ChildResult;
        });
        worker.once('close',(exitCode,exitSignal)=>{
          // A PNG sent just before a native crash is not a successful render.
          if(exitCode===0&&!exitSignal&&received?.ok===true)resolve(received);
          else reject(new Error('Citation PDF page could not be rendered completely.',{
            cause:received?.ok===false?received:{code:'render',exitCode,exitSignal},
          }));
        });
        worker.once('error',error=>reject(new Error('Citation PDF renderer failed.',{cause:error})));
        worker.send({source:bytes,pageCount,pageNumber:regions.pageNumber,pageSize:regions.pageSize,desiredWidth},error=>{
          if(error)reject(new Error('Citation PDF renderer input failed.',{cause:error}));
        });
      }),
      async destroy(){
        if(!worker||worker.exitCode!==null||worker.signalCode!==null)return;
        const child=worker;
        await new Promise<void>(resolve=>{child.once('close',()=>resolve());child.kill('SIGKILL');});
      },
    };
  };
  const result = await renderPdfPageImages({source,pageCount,pageNumbers:[regions.pageNumber],signal}, {
    desiredWidth,maxConcurrentRenders:2,maxInFlightSourceBytes:16*1024*1024,rendererFactory:rendererFactory??boundedFactory,
    limits:{maxPages:100,maxPageWidth:960,maxPageHeight:1536,maxPixelsPerPage:1_474_560,
      maxTotalPixels:1_474_560,maxImageBytes:1024*1024,maxTotalImageBytes:1024*1024},
  });
  const page = result.pages[0];
  // Incorrect rotation/crop/dimensions must not be stretched into a plausible
  // location. Pixel rounding is allowed; incompatible aspect ratios fail closed.
  if (Math.abs(page.width/page.height-regions.pageSize[0]/regions.pageSize[1]) > 0.005)
    throw new Error('Citation page geometry does not match the parsed page.');
  return {pageNumber:page.pageNumber,width:page.width,height:page.height,
    dataUrl:`data:${page.mimeType};base64,${Buffer.from(page.data).toString('base64')}`,boxes:regions.boxes};
}
