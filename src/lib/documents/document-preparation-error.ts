export const DOCUMENT_PREPARATION_LIMITS = Object.freeze({ headingLength: 4096, headingDepth: 32 });
export type DocumentPreparationErrorCode = 'DOCUMENT_SOURCE_INVALID' | 'DOCUMENT_BUDGET_EXCEEDED'
  | 'DOCUMENT_OCR_REQUIRED' | 'DOCUMENT_OCR_NO_TEXT' | 'DOCUMENT_OCR_UNSUPPORTED' | 'DOCUMENT_PARSER_UNAVAILABLE';
export type DocumentOcrState = 'not-applicable' | 'not-requested' | 'not-needed' | 'required' | 'unsupported' | 'requested';
const ERRORS: Record<DocumentPreparationErrorCode, { status: number; message: string; ocrState?: DocumentOcrState }> = {
  DOCUMENT_SOURCE_INVALID: { status: 422, message: 'The parsed document source could not be verified.' },
  DOCUMENT_BUDGET_EXCEEDED: { status: 422, message: 'The document exceeds the supported parsing budget.' },
  DOCUMENT_OCR_REQUIRED: { status: 422, message: 'The PDF has no usable text and requires OCR.', ocrState: 'required' },
  DOCUMENT_OCR_NO_TEXT: { status: 422, message: 'The requested OCR pass produced no usable text.', ocrState: 'requested' },
  DOCUMENT_OCR_UNSUPPORTED: { status: 422, message: 'The configured OCR mode is not available for this parser.', ocrState: 'unsupported' },
  DOCUMENT_PARSER_UNAVAILABLE: { status: 503, message: 'The configured document parser is temporarily unavailable.' },
};
export class DocumentPreparationError extends Error {
  readonly code: DocumentPreparationErrorCode;
  readonly status: number;
  readonly ocrState?: DocumentOcrState;
  readonly retryable: boolean;
  constructor(code: DocumentPreparationErrorCode, cause?: unknown) {
    super(ERRORS[code].message, { cause });
    this.name = 'DocumentPreparationError'; this.code = code; this.status = ERRORS[code].status;
    this.ocrState = ERRORS[code].ocrState; this.retryable = this.status >= 500;
  }
}
