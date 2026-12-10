import splitterPackage from '@langchain/textsplitters/package.json' with { type: 'json' };
import { RecursiveCharacterTextSplitter, type RecursiveCharacterTextSplitterParams } from '@langchain/textsplitters';
import { types as nodeTypes } from 'node:util';

/** Keep the library's recursive separator selection; only its unit-character
 * merge has fixed lengths and can avoid per-character Promise tracking. */
export class PublicationTextSplitter extends RecursiveCharacterTextSplitter {
  private readonly characterLengthFunction: RecursiveCharacterTextSplitter['lengthFunction'] | undefined;

  constructor(fields?: Partial<RecursiveCharacterTextSplitterParams>) {
    // Inspect descriptors without reading a metric a second time. Accessors
    // and proxies can change its value while the parent constructor runs.
    const plainDefaults = fields === undefined || (fields !== null && typeof fields === 'object'
      && !nodeTypes.isProxy(fields)
      && (Object.getPrototypeOf(fields) === null || Object.getPrototypeOf(fields) === Object.prototype)
      && !('lengthFunction' in fields)
      && Object.values(Object.getOwnPropertyDescriptors(fields)).every(descriptor => Object.hasOwn(descriptor, 'value'))
      && Object.entries(Object.getOwnPropertyDescriptors(Object.prototype))
        .every(([key, descriptor]) => key === '__proto__' || Object.hasOwn(descriptor, 'value')));
    super(fields);
    this.characterLengthFunction = plainDefaults ? this.lengthFunction : undefined;
  }

  override async mergeSplits(splits: string[], separator: string): Promise<string[]> {
    const { chunkSize, chunkOverlap } = this;
    if (splitterPackage.version !== '1.0.1' || !this.characterLengthFunction
      || this.lengthFunction !== this.characterLengthFunction || separator !== ''
      || !Number.isSafeInteger(chunkSize) || chunkSize < 2 || !Number.isSafeInteger(chunkOverlap)
      || chunkOverlap < 0 || chunkOverlap >= chunkSize) return super.mergeSplits(splits, separator);
    for (const piece of splits) {
      if (typeof piece !== 'string' || piece.length !== 1) return super.mergeSplits(splits, separator);
    }
    const text = splits.join(''), chunks: string[] = [];
    for (let start = 0; start < text.length; start += chunkSize - chunkOverlap) {
      const end = Math.min(text.length, start + chunkSize);
      // Match joinDocs trimming after the raw character windows are selected;
      // trimming before window selection changes persisted offsets and IDs.
      const chunk = text.slice(start, end).trim();
      if (chunk) chunks.push(chunk);
      if (end === text.length) break;
    }
    return chunks;
  }
}

/** Undefined means that the existing recursive splitter must handle this input. */
export function splitSeparatorFreeText(text: string, config: {
  chunkSize: number; chunkOverlap: number; separators: readonly string[];
}): string[] | undefined {
  const {chunkSize,chunkOverlap,separators}=config;
  // Equivalence is checked against this installed algorithm. An upgrade safely uses its own path.
  if (splitterPackage.version !== '1.0.1' || !text || !Number.isSafeInteger(chunkSize) || chunkSize < 2
    || !Number.isSafeInteger(chunkOverlap) || chunkOverlap < 0 || chunkOverlap >= chunkSize
    || !separators.length || separators[separators.length-1] !== ''
    || /[\s\uD800-\uDFFF]/.test(text)
    || separators.slice(0,-1).some(separator=>!separator || text.includes(separator))) return undefined;

  // With no separators, whitespace or surrogate code units, every library split has length one.
  // Direct windows avoid allocating and repeatedly awaiting one item for each source character.
  const chunks: string[]=[];
  for (let start=0;start<text.length;start+=chunkSize-chunkOverlap) {
    const end=Math.min(text.length,start+chunkSize);
    chunks.push(text.slice(start,end));
    if (end===text.length) break;
  }
  return chunks;
}
