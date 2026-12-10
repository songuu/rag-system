import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {existsSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import ts from 'typescript';
import {withCorpusSealSandbox} from '../../../deploy/publication-sandbox/corpus-seal-sandbox.mjs';
import {withCorpusProviderDispatchFixture} from '../../../scripts/tests/corpus-provider-dispatch-fixture.mjs';

registerHooks({
  load(url,context,next){
    const file=url.startsWith('file:')?fileURLToPath(url):'';
    if(file.toLowerCase().startsWith((path.resolve('src')+path.sep).toLowerCase())&&file.endsWith('.ts')){
      // Native strip-only cannot execute legacy parameter properties imported by
      // the real Ask handler. Match Next's TS erasure without mocking a module.
      // next() can strip TS before returning source, so intercept it first.
      let source=readFileSync(file,'utf8');
      if(file.toLowerCase()===path.resolve('src/app/api/ask/route.ts').toLowerCase()){
        // Observe the same catch that emits the redacted HTTP error; preserve
        // its control flow and response, including every failing assertion.
        const marker='} catch (error) {\n    const preparationCode';
        assert.equal(source.split(marker).length,2,'Ask fixture diagnostic marker must remain unambiguous');
        source=source.replace(marker,'} catch (error) {\n    globalThis.__t08ObserveQueryAskFailure?.(error);\n    const preparationCode');
      }
      return {shortCircuit:true,format:'module',source:ts.transpileModule(source,{fileName:file,compilerOptions:{
        target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext,verbatimModuleSyntax:false,
      }}).outputText};
    }
    return next(url,context);
  },
  resolve(specifier,context,next){
  if(specifier==='next/server')return next('next/server.js',context);
  if(specifier.startsWith('@/')){
    const base=path.resolve('src',specifier.slice(2)),target=existsSync(base+'.ts')?base+'.ts':path.join(base,'index.ts');
    return next(pathToFileURL(target).href,context);
  }
  if(specifier.startsWith('.')&&context.parentURL?.startsWith('file:')){
    const target=new URL(specifier,context.parentURL);
    if(!existsSync(target)&&existsSync(new URL(target.href+'.ts')))return next(target.href+'.ts',context);
    const index=new URL(target.href+'/index.ts');if(existsSync(index))return next(index.href,context);
  }
  return next(specifier,context);
}});

test('eight genuinely sealed shards serve 130 documents through production read-only query and HTTP consumers',
  {skip:process.env.T08_CORPUS_QUERY_LOCAL_DRILL!=='1',timeout:1200000},async()=>{
    const {CorpusQueryTypeScriptLoaderProbe}=await import('./test-fixtures/corpus-query-loader-fixture.ts');
    const loaderProbe=new CorpusQueryTypeScriptLoaderProbe(7,{tenantId:'fixture',corpusId:'fixture'});
    assert.equal(loaderProbe.read(),7);assert.equal(loaderProbe.readScope().corpusId,'fixture');
    await withCorpusSealSandbox(async stack=>withCorpusProviderDispatchFixture(async ctx=>{
      const {runCorpusQuerySdkDrill}=await import('./test-fixtures/corpus-query-sdk-drill.mjs');
      await runCorpusQuerySdkDrill({ctx,stack});
    },{chunks:1}));
  });
