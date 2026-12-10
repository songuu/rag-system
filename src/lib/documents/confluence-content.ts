import { createHash } from 'node:crypto';
import { canonicalJson } from '../rag/eval/canonical-json';
import { verifyConfluencePagePayload } from './confluence-connector';

export const CONFLUENCE_TEXT_PROFILE = 'confluence-adf-text/v1';
export const CONFLUENCE_TEXT_LIMITS = Object.freeze({ nodes: 10000, depth: 16, bytes: 256 * 1024, columns: 32 });
type ContentErrorCode = 'CONFLUENCE_ADF_INVALID' | 'CONFLUENCE_ADF_UNSUPPORTED' | 'CONFLUENCE_ADF_LIMIT' | 'CONFLUENCE_ADF_EMPTY';
export class ConfluenceContentError extends Error {
  readonly code: ContentErrorCode;
  readonly nodePath: string;
  constructor(code: ContentErrorCode, nodePath: string) {
    super('Confluence content conversion failed: ' + code + ' at ' + nodePath);
    this.name = 'ConfluenceContentError'; this.code = code; this.nodePath = nodePath;
  }
}
const digest = (value: unknown) => 'sha256:' + createHash('sha256').update(canonicalJson(value)).digest('hex');
const textDigest = (value: string) => 'sha256:' + createHash('sha256').update(value, 'utf8').digest('hex');
function fail(code: ContentErrorCode, path: string): never { throw new ConfluenceContentError(code, path); }
function object(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('CONFLUENCE_ADF_INVALID', path);
  return value as Record<string, unknown>;
}
type Context = 'root' | 'block' | 'inline' | 'item' | 'row' | 'cell' | 'cell-block';
const blockTypes = ['paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'codeBlock', 'rule'];
const allowed: Record<Context, readonly string[]> = { root: ['doc'], block: [...blockTypes, 'table'], inline: ['text', 'hardBreak'],
  item: ['listItem'], row: ['tableRow'], cell: ['tableCell', 'tableHeader'], 'cell-block': blockTypes };

/** A bounded textual projection, not an ADF renderer or authorization decision. */
export function projectConfluencePage(observation: unknown, payload: unknown) {
  const verified = verifyConfluencePagePayload(observation, payload);
  const omissions = new Set<'visual-marks' | 'link-targets'>();
  let nodeCount = 0, hasVisibleText = false;
  function bounded(value: string, path: string): string {
    if (Buffer.byteLength(value, 'utf8') > CONFLUENCE_TEXT_LIMITS.bytes) fail('CONFLUENCE_ADF_LIMIT', path);
    return value;
  }
  function render(value: unknown, path: string, depth: number, context: Context): string {
    if (++nodeCount > CONFLUENCE_TEXT_LIMITS.nodes || depth > CONFLUENCE_TEXT_LIMITS.depth) fail('CONFLUENCE_ADF_LIMIT', path);
    const node = object(value, path);
    if (typeof node.type !== 'string' || !allowed[context].includes(node.type)) fail('CONFLUENCE_ADF_UNSUPPORTED', path);
    if (Object.keys(node).some(key => !['type', 'text', 'content', 'attrs', 'marks', ...(context === 'root' ? ['version'] : [])].includes(key))) fail('CONFLUENCE_ADF_INVALID', path);
    const attrs = node.attrs === undefined ? {} : object(node.attrs, path + '.attrs');
    if (node.type !== 'text' && node.text !== undefined) fail('CONFLUENCE_ADF_INVALID', path);
    if (node.type !== 'text' && node.marks !== undefined && (!Array.isArray(node.marks) || node.marks.length)) fail('CONFLUENCE_ADF_UNSUPPORTED', path);
    const children = node.content === undefined ? [] : node.content;
    if (!Array.isArray(children)) fail('CONFLUENCE_ADF_INVALID', path);
    const child = (item: unknown, index: number, childContext: Context) => render(item, `${path}.content[${index}]`, depth + 1, childContext);
    const join = (childContext: Context, separator: string) => bounded(children.map((item, index) => child(item, index, childContext)).join(separator), path);
    if (node.type === 'text') {
      if (node.content !== undefined || typeof node.text !== 'string' || !node.text.length || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(node.text)) fail('CONFLUENCE_ADF_INVALID', path);
      if (node.text.trim()) hasVisibleText = true;
      if (node.marks !== undefined) {
        if (!Array.isArray(node.marks) || node.marks.length > 16) fail('CONFLUENCE_ADF_INVALID', path);
        for (const markValue of node.marks) {
          const mark = object(markValue, path + '.marks');
          if (mark.type === 'link') omissions.add('link-targets');
          else if (typeof mark.type === 'string' && ['strong', 'em', 'strike', 'underline', 'code', 'textColor', 'backgroundColor'].includes(mark.type)) omissions.add('visual-marks');
          else fail('CONFLUENCE_ADF_UNSUPPORTED', path + '.marks');
        }
      }
      return bounded(node.text.replace(/\r\n?/g, '\n'), path);
    }
    if (node.type === 'hardBreak' || node.type === 'rule') {
      if (children.length) fail('CONFLUENCE_ADF_INVALID', path);
      return node.type === 'hardBreak' ? '\n' : '---';
    }
    if (node.type === 'doc') {
      if (node.version !== 1 || !Array.isArray(node.content)) fail('CONFLUENCE_ADF_INVALID', path);
      return join('block', '\n\n');
    }
    if (node.type === 'paragraph' || node.type === 'codeBlock') return join('inline', '');
    if (node.type === 'heading') {
      if (typeof attrs.level !== 'number' || !Number.isSafeInteger(attrs.level) || attrs.level < 1 || attrs.level > 6) fail('CONFLUENCE_ADF_INVALID', path);
      return bounded('#'.repeat(attrs.level) + ' ' + join('inline', ''), path);
    }
    if (node.type === 'listItem') return join('block', '\n');
    if (node.type === 'bulletList' || node.type === 'orderedList') {
      if (!children.length) fail('CONFLUENCE_ADF_INVALID', path);
      const start = node.type === 'orderedList' ? attrs.order ?? 1 : 1;
      if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0 || start > 1000000) fail('CONFLUENCE_ADF_INVALID', path);
      return bounded(children.map((item, index) => (node.type === 'bulletList' ? '- ' : `${start + index}. `)
        + child(item, index, 'item').replace(/\n/g, '\n  ')).join('\n'), path);
    }
    if (node.type === 'blockquote') return bounded(join('block', '\n\n').split('\n').map(line => '> ' + line).join('\n'), path);
    if (node.type === 'tableCell' || node.type === 'tableHeader') {
      if ((attrs.colspan !== undefined && attrs.colspan !== 1) || (attrs.rowspan !== undefined && attrs.rowspan !== 1)) fail('CONFLUENCE_ADF_UNSUPPORTED', path);
      if (!children.length) fail('CONFLUENCE_ADF_INVALID', path);
      const cell = join('cell-block', '\n').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
      return node.type === 'tableHeader' ? '**' + cell + '**' : cell;
    }
    if (node.type === 'tableRow') {
      if (!children.length || children.length > CONFLUENCE_TEXT_LIMITS.columns) fail('CONFLUENCE_ADF_LIMIT', path);
      return bounded('| ' + join('cell', ' | ') + ' |', path);
    }
    if (node.type === 'table') {
      if (!children.length) fail('CONFLUENCE_ADF_INVALID', path);
      let columns: number | undefined;
      for (const item of children) {
        const row = object(item, path + '.content');
        if (!Array.isArray(row.content)) fail('CONFLUENCE_ADF_INVALID', path);
        columns ??= row.content.length;
        if (row.content.length !== columns) fail('CONFLUENCE_ADF_UNSUPPORTED', path);
      }
      return join('row', '\n');
    }
    return fail('CONFLUENCE_ADF_UNSUPPORTED', path);
  }
  const body = render(verified.adf, 'root', 0, 'root');
  if (!hasVisibleText) fail('CONFLUENCE_ADF_EMPTY', 'root');
  const sourceDigest = digest(verified.source);
  const bindingDigest = digest([CONFLUENCE_TEXT_PROFILE, sourceDigest, verified.page]);
  const filename = `confluence-${verified.source.spaceId}-${verified.page.pageId}.txt`;
  const text = bounded(`Projection: ${CONFLUENCE_TEXT_PROFILE}\nSource binding: ${bindingDigest}\nPage: ${verified.page.pageId}\nVersion: ${verified.page.version}\nTitle: ${verified.page.title}\n\n${body}\n`, 'root');
  const omitted = Object.freeze([...omissions].sort());
  const renderedDigest = textDigest(text);
  return Object.freeze({ profile: CONFLUENCE_TEXT_PROFILE, filename, text, sourceDigest, bindingDigest,
    textDigest: renderedDigest, projectionDigest: digest([CONFLUENCE_TEXT_PROFILE, bindingDigest, filename, renderedDigest, omitted]),
    observationDigest: verified.observationDigest, originalBodyDigest: verified.page.bodyDigest,
    pageId: verified.page.pageId, spaceId: verified.source.spaceId, version: verified.page.version, omissions: omitted });
}
