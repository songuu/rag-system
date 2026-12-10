// Deliberately mirrors legacy type-only usage without an `import type` marker.
import {CorpusBuildScope} from '../corpus-build-protocol';
/** The real Ask dependency graph still contains TS parameter properties. */
export class CorpusQueryTypeScriptLoaderProbe {
  constructor(private readonly value:number,private readonly scope?:CorpusBuildScope) {}
  read():number {return this.value;}
  readScope():CorpusBuildScope|undefined {return this.scope;}
}
