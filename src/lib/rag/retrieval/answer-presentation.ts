import { RequestValidationError } from '../../security/request-validation';
import { parseCitationReferences } from '../citations/reference-parser';

/** Checks presentation, not whether a passage semantically supports a claim.
 * Never repair attribution by moving a reference to a different claim. */
export function assertGroundedAnswerPresentation(answer: string, evidenceCount: number): void {
  if (evidenceCount < 1) return;
  const parsed = parseCitationReferences(answer, Math.min(evidenceCount, 1000));
  const references = parsed.ranges.filter(range => range.numbers.some(number => number >= 1 && number <= evidenceCount));
  if (!references.length) return; // Missing/unknown references retain the existing citation diagnostics.
  const fail = () => { throw new RequestValidationError('RAG_ANSWER_PRESENTATION_INVALID',
    '回答的引用格式不符合要求，未返回该答案，请重试。', 502); };
  for (const range of references) {
    // Match a copied header beside a parsed citation, not score facts elsewhere in prose/code.
    if (/^\s*[(（]\s*score\s*:\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?\s*[)）]/iu.test(answer.slice(range.end, range.end + 128))) fail();
  }
  const onlySourceLines = references.every(range => {
    const start = answer.lastIndexOf('\n', range.start - 1) + 1;
    const newline = answer.indexOf('\n', range.end), end = newline < 0 ? answer.length : newline;
    let remainder = '', offset = start;
    for (const reference of parsed.ranges) {
      if (reference.start < start || reference.end > end) continue;
      remainder += answer.slice(offset, reference.start); offset = reference.end;
    }
    remainder += answer.slice(offset, end);
    const label = remainder.trimStart().replace(/^(?:>\s*)+/, '')
      .replace(/^(?:#{1,6}\s+|[-+*]\s+|\d+[.)]\s+)/, '').replace(/[*_]/g, '').trim();
    return /^(?:(?:引用|来源|参考资料|参考文献|sources?|references?|citations?)\s*[:：]?\s*)?[,，;；.。]*$/iu.test(label);
  });
  if (onlySourceLines) fail();
}
