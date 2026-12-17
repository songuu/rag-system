/**
 * Hardened spreadsheet parser.
 *
 * - `.csv`: parsed natively via a bounded RFC-4180 parser (zero SheetJS execution).
 * - `.xlsx` / `.xlsm` / `.xltx`: validated with `assertSafeZipArchive` and parsed
 *   natively using audited `fflate` + `saxes` OOXML XML streaming (zero formula
 *   evaluation, zero external entity / hyperlink resolution, zero SheetJS execution).
 * - `.xls` (legacy BIFF8 binary): isolated lazy dynamic import of `xlsx` with strict
 *   row/sheet/cell budgets and disabled formula/HTML/VBA parsing.
 */

import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';
import { assertSafeZipArchive } from '../security/zip-safety';
import { DocumentPreparationError } from './document-preparation-error';

export const SPREADSHEET_LIMITS = Object.freeze({
  maxSheets: 50,
  maxRowsPerSheet: 10_000,
  maxTotalCells: 250_000,
  maxTotalCharacters: 2_000_000,
});

export interface ParsedSpreadsheetSheet {
  name: string;
  rows: unknown[][];
}

export interface ParsedSpreadsheetWorkbook {
  sheets: string[];
  parsedSheets: ParsedSpreadsheetSheet[];
  engine: 'csv-native' | 'ooxml-native' | 'biff8-legacy';
}

function decodeColumnLetters(letters: string): number {
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    col = col * 26 + (code - 64);
  }
  return col - 1;
}

function decodeCellRef(ref: string): { row: number; col: number } | null {
  const match = /^([A-Z]{1,4})([1-9][0-9]{0,6})$/.exec(ref.toUpperCase());
  if (!match) return null;
  const col = decodeColumnLetters(match[1]);
  const row = Number(match[2]) - 1;
  if (col < 0 || !Number.isSafeInteger(row) || row < 0) return null;
  return { row, col };
}

function decodeRange(ref: string): { s: { r: number; c: number }; e: { r: number; c: number } } | null {
  const parts = ref.split(':');
  const start = decodeCellRef(parts[0] ?? '');
  if (!start) return null;
  const end = parts.length > 1 ? decodeCellRef(parts[1] ?? '') : start;
  if (!end) return null;
  return {
    s: { r: start.row, c: start.col },
    e: { r: end.row, c: end.col },
  };
}

function parseCsvWorkbook(buffer: Buffer): ParsedSpreadsheetWorkbook {
  let text = buffer.toString('utf-8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  const rows: unknown[][] = [];
  let currentRow: unknown[] = [];
  let currentField = '';
  let inQuotes = false;
  let fieldWasQuoted = false;
  let totalCells = 0;

  const pushField = () => {
    totalCells++;
    if (totalCells > SPREADSHEET_LIMITS.maxTotalCells) {
      throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
    }
    if (!fieldWasQuoted && currentField === '') {
      currentRow.push(undefined);
    } else if (!fieldWasQuoted && /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(currentField)) {
      const numeric = Number(currentField);
      currentRow.push(Number.isFinite(numeric) ? numeric : currentField);
    } else {
      currentRow.push(currentField);
    }
    currentField = '';
    fieldWasQuoted = false;
  };

  const pushRow = () => {
    // Trim trailing undefined slots produced by empty cells at row end, matching SheetJS sheet_to_json({ header: 1 }).
    while (currentRow.length > 0 && currentRow[currentRow.length - 1] === undefined) {
      currentRow.pop();
    }
    if (currentRow.length > 0) {
      rows.push(currentRow);
      if (rows.length > SPREADSHEET_LIMITS.maxRowsPerSheet) {
        throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
      }
    }
    currentRow = [];
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"' && currentField === '') {
      inQuotes = true;
      fieldWasQuoted = true;
    } else if (ch === ',') {
      pushField();
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      pushField();
      pushRow();
    } else if (ch === '\n') {
      pushField();
      pushRow();
    } else {
      currentField += ch;
    }
  }

  if (fieldWasQuoted || currentField !== '' || currentRow.length > 0) {
    pushField();
    pushRow();
  }

  return {
    sheets: ['Sheet1'],
    parsedSheets: [{ name: 'Sheet1', rows }],
    engine: 'csv-native',
  };
}

function normalizeZipPath(target: string): string {
  const cleaned = target.replaceAll('\\', '/').replace(/^\/+/, '');
  if (cleaned.startsWith('xl/')) return cleaned;
  const parts = `xl/${cleaned}`.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return resolved.join('/');
}

function parseXmlString(xml: string, handlers: {
  onOpenTag?: (name: string, attrs: Record<string, string>) => void;
  onText?: (text: string) => void;
  onCloseTag?: (name: string) => void;
}): void {
  const parser = new SaxesParser({ xmlns: false });
  if (handlers.onOpenTag) {
    parser.on('opentag', tag => {
      const attrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(tag.attributes)) {
        attrs[k] = typeof v === 'string' ? v : String(v);
      }
      handlers.onOpenTag!(tag.name, attrs);
    });
  }
  if (handlers.onText) {
    parser.on('text', text => handlers.onText!(text));
  }
  if (handlers.onCloseTag) {
    parser.on('closetag', tag => handlers.onCloseTag!(tag.name));
  }
  parser.write(xml).close();
}

function localTagName(name: string): string {
  const colon = name.indexOf(':');
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function parseSharedStrings(xmlBytes: Uint8Array | undefined): string[] {
  if (!xmlBytes) return [];
  const xml = new TextDecoder('utf-8').decode(xmlBytes);
  const strings: string[] = [];
  let inSi = false;
  let inT = false;
  let inPhonetic = false;
  let current = '';

  parseXmlString(xml, {
    onOpenTag(name) {
      const local = localTagName(name);
      if (local === 'si') {
        inSi = true;
        current = '';
      } else if (inSi && local === 'rPh') {
        inPhonetic = true;
      } else if (inSi && !inPhonetic && local === 't') {
        inT = true;
      }
    },
    onText(text) {
      if (inSi && inT && !inPhonetic) current += text;
    },
    onCloseTag(name) {
      const local = localTagName(name);
      if (local === 't') inT = false;
      else if (local === 'rPh') inPhonetic = false;
      else if (local === 'si') {
        inSi = false;
        strings.push(current);
      }
    },
  });
  return strings;
}

function parseOoxmlWorkbook(buffer: Buffer): ParsedSpreadsheetWorkbook {
  assertSafeZipArchive(buffer);

  const entries = unzipSync(new Uint8Array(buffer), {
    filter(file) {
      const name = file.name.replaceAll('\\', '/');
      return (
        name === 'xl/workbook.xml'
        || name === 'xl/_rels/workbook.xml.rels'
        || name === 'xl/sharedStrings.xml'
        || name.startsWith('xl/worksheets/')
      );
    },
  });

  const decoder = new TextDecoder('utf-8');
  const workbookBytes = entries['xl/workbook.xml'];
  if (!workbookBytes) {
    throw new Error('Missing xl/workbook.xml in OOXML spreadsheet.');
  }

  const sheetSpecs: Array<{ name: string; relId: string }> = [];
  parseXmlString(decoder.decode(workbookBytes), {
    onOpenTag(name, attrs) {
      if (localTagName(name) === 'sheet') {
        const sheetName = attrs.name ?? '';
        const relId = attrs['r:id'] ?? attrs.id ?? '';
        if (sheetName && relId) {
          sheetSpecs.push({ name: sheetName, relId });
        }
      }
    },
  });

  if (sheetSpecs.length > SPREADSHEET_LIMITS.maxSheets) {
    throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
  }

  const relTargets = new Map<string, string>();
  const relsBytes = entries['xl/_rels/workbook.xml.rels'];
  if (relsBytes) {
    parseXmlString(decoder.decode(relsBytes), {
      onOpenTag(name, attrs) {
        if (localTagName(name) === 'Relationship' && attrs.Id && attrs.Target) {
          relTargets.set(attrs.Id, normalizeZipPath(attrs.Target));
        }
      },
    });
  }

  const sharedStrings = parseSharedStrings(entries['xl/sharedStrings.xml']);
  const sheets = sheetSpecs.map(spec => spec.name);
  const parsedSheets: ParsedSpreadsheetSheet[] = [];
  let cumulativeBudgetCells = 0;

  for (let sheetIndex = 0; sheetIndex < sheetSpecs.length; sheetIndex++) {
    const spec = sheetSpecs[sheetIndex];
    const targetPath = relTargets.get(spec.relId) ?? `xl/worksheets/sheet${sheetIndex + 1}.xml`;
    const sheetBytes = entries[targetPath];
    if (!sheetBytes) {
      parsedSheets.push({ name: spec.name, rows: [] });
      continue;
    }

    const rowMap = new Map<number, Map<number, unknown>>();
    let maxRowIndex = -1;
    let currentRowIndex = -1;
    let nextImplicitCol = 0;
    let currentCellCol = -1;
    let currentCellType = '';
    let inValue = false;
    let inInlineString = false;
    let inInlineText = false;
    let valueBuffer = '';

    parseXmlString(decoder.decode(sheetBytes), {
      onOpenTag(name, attrs) {
        const local = localTagName(name);
        if (local === 'dimension' && attrs.ref) {
          const range = decodeRange(attrs.ref);
          if (range) {
            const rowCount = range.e.r - range.s.r + 1;
            const colCount = range.e.c - range.s.c + 1;
            if (
              range.e.r >= SPREADSHEET_LIMITS.maxRowsPerSheet
              || rowCount * colCount > SPREADSHEET_LIMITS.maxTotalCells - cumulativeBudgetCells
            ) {
              throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
            }
          }
        } else if (local === 'row') {
          const explicitRow = attrs.r ? Number(attrs.r) - 1 : currentRowIndex + 1;
          currentRowIndex = Number.isSafeInteger(explicitRow) && explicitRow >= 0
            ? explicitRow
            : currentRowIndex + 1;
          if (currentRowIndex >= SPREADSHEET_LIMITS.maxRowsPerSheet) {
            throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
          }
          nextImplicitCol = 0;
        } else if (local === 'c') {
          const decoded = attrs.r ? decodeCellRef(attrs.r) : null;
          if (decoded) {
            currentRowIndex = decoded.row;
            currentCellCol = decoded.col;
            nextImplicitCol = decoded.col + 1;
          } else {
            currentCellCol = nextImplicitCol++;
          }
          if (currentRowIndex >= SPREADSHEET_LIMITS.maxRowsPerSheet) {
            throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
          }
          currentCellType = attrs.t ?? '';
          valueBuffer = '';
          inValue = false;
          inInlineString = false;
          inInlineText = false;
        } else if (local === 'v' && currentCellCol >= 0) {
          inValue = true;
          valueBuffer = '';
        } else if (local === 'is' && currentCellCol >= 0) {
          inInlineString = true;
          valueBuffer = '';
        } else if (local === 't' && inInlineString) {
          inInlineText = true;
        }
      },
      onText(text) {
        if (inValue || (inInlineString && inInlineText)) {
          valueBuffer += text;
        }
      },
      onCloseTag(name) {
        const local = localTagName(name);
        if (local === 'v') {
          inValue = false;
        } else if (local === 't' && inInlineString) {
          inInlineText = false;
        } else if (local === 'is') {
          inInlineString = false;
        } else if (local === 'c' && currentCellCol >= 0) {
          let cellValue: unknown = undefined;
          if (currentCellType === 's') {
            const idx = Number(valueBuffer);
            cellValue = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length
              ? sharedStrings[idx]
              : valueBuffer;
          } else if (currentCellType === 'inlineStr' || currentCellType === 'str' || currentCellType === 'e') {
            cellValue = valueBuffer;
          } else if (currentCellType === 'b') {
            cellValue = valueBuffer === '1' || valueBuffer.toLowerCase() === 'true';
          } else if (valueBuffer !== '') {
            const numeric = Number(valueBuffer);
            cellValue = Number.isFinite(numeric) ? numeric : valueBuffer;
          }

          if (cellValue !== undefined) {
            cumulativeBudgetCells++;
            if (cumulativeBudgetCells > SPREADSHEET_LIMITS.maxTotalCells) {
              throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
            }
            let cols = rowMap.get(currentRowIndex);
            if (!cols) {
              cols = new Map<number, unknown>();
              rowMap.set(currentRowIndex, cols);
            }
            cols.set(currentCellCol, cellValue);
            if (currentRowIndex > maxRowIndex) maxRowIndex = currentRowIndex;
          }
          currentCellCol = -1;
          currentCellType = '';
          valueBuffer = '';
        }
      },
    });

    const rows: unknown[][] = [];
    if (maxRowIndex >= 0) {
      const sortedRowIndices = [...rowMap.keys()].sort((a, b) => a - b);
      const minRowIndex = sortedRowIndices[0];
      for (let r = minRowIndex; r <= maxRowIndex; r++) {
        const cols = rowMap.get(r);
        if (!cols || cols.size === 0) {
          rows.push([]);
          continue;
        }
        const maxCol = Math.max(...cols.keys());
        const arr: unknown[] = new Array(maxCol + 1);
        for (const [colIdx, val] of cols) {
          arr[colIdx] = val;
        }
        rows.push(arr);
      }
    }

    parsedSheets.push({ name: spec.name, rows });
  }

  return {
    sheets,
    parsedSheets,
    engine: 'ooxml-native',
  };
}

async function parseLegacyBiffWorkbook(buffer: Buffer): Promise<ParsedSpreadsheetWorkbook> {
  const XLSX = await import('xlsx');
  const workbook = XLSX.read(buffer, {
    type: 'buffer',
    sheetRows: SPREADSHEET_LIMITS.maxRowsPerSheet + 1,
    cellFormula: false,
    cellHTML: false,
    cellStyles: false,
    cellNF: false,
    bookVBA: false,
  });

  const sheets: string[] = workbook.SheetNames;
  if (sheets.length > SPREADSHEET_LIMITS.maxSheets) {
    throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
  }

  let totalCells = 0;
  const parsedSheets: ParsedSpreadsheetSheet[] = [];
  for (const sheetName of sheets) {
    const worksheet = workbook.Sheets[sheetName];
    const rangeText = worksheet['!fullref'] ?? worksheet['!ref'];
    if (rangeText) {
      const range = XLSX.utils.decode_range(rangeText);
      const rowCount = range.e.r - range.s.r + 1;
      const colCount = range.e.c - range.s.c + 1;
      if (
        range.e.r >= SPREADSHEET_LIMITS.maxRowsPerSheet
        || rowCount * colCount > SPREADSHEET_LIMITS.maxTotalCells - totalCells
      ) {
        throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
      }
    }
    const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1 }) as unknown[][];
    for (const row of rows) {
      totalCells += row.length;
      if (totalCells > SPREADSHEET_LIMITS.maxTotalCells) {
        throw new DocumentPreparationError('DOCUMENT_BUDGET_EXCEEDED');
      }
    }
    parsedSheets.push({ name: sheetName, rows });
  }

  return {
    sheets,
    parsedSheets,
    engine: 'biff8-legacy',
  };
}

export async function parseSpreadsheetWorkbook(
  buffer: Buffer,
  filename: string
): Promise<ParsedSpreadsheetWorkbook> {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.csv')) {
    return parseCsvWorkbook(buffer);
  }
  if (/\.(?:xlsx|xlsm|xltx)$/i.test(lower)) {
    return parseOoxmlWorkbook(buffer);
  }
  // Legacy BIFF8 `.xls` binary format: only path that touches SheetJS.
  return parseLegacyBiffWorkbook(buffer);
}
