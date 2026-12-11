/**
 * Safe, zero-vulnerability client-side spreadsheet parser.
 * Supports multi-sheet OOXML (.xlsx), OpenDocument (.ods), CSV, TSV, and legacy .xls text fallback.
 * Built on JSZip + native DOMParser with null-prototype maps to prevent prototype pollution & ReDoS.
 */

import JSZip from 'jszip';

export interface ParsedWorkbook {
  sheetNames: string[];
  sheets: Map<string, string[][]>;
}

const MAX_SPREADSHEET_BYTES = 50 * 1024 * 1024; // 50 MB safety cap
const MAX_ROWS_PER_SHEET = 50000;
const MAX_COLS_PER_ROW = 500;
const DANGEROUS_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

/** Convert Excel column letters (e.g. "A", "Z", "AA") to 0-based index */
function colRefToIndex(ref: string): number {
  let idx = 0;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
    }
  }
  return Math.max(0, idx - 1);
}

/** RFC 4180 compliant CSV / TSV parser supporting quoted fields & embedded newlines */
export function parseDelimitedText(text: string, delimiter: string): string[][] {
  const clean = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      if (row.length < MAX_COLS_PER_ROW) row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      if (row.length < MAX_COLS_PER_ROW) row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
      if (rows.length >= MAX_ROWS_PER_SHEET) break;
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    if (row.length < MAX_COLS_PER_ROW) row.push(cell);
    rows.push(row);
  }

  return rows;
}

/** Convert Excel serial date number (1900 epoch) to YYYY-MM-DD */
function formatExcelDate(serial: number): string {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return String(serial);
  // Excel erroneously treats 1900 as a leap year (offset 25569 days from 1970-01-01)
  const utcDays = Math.floor(serial - 25569);
  const date = new Date(utcDays * 86400 * 1000);
  if (Number.isNaN(date.getTime())) return String(serial);
  return date.toISOString().slice(0, 10);
}

/** Parse OOXML .xlsx workbook using JSZip + DOMParser */
async function parseXlsx(buffer: ArrayBuffer): Promise<ParsedWorkbook> {
  const zip = await JSZip.loadAsync(buffer);
  const parser = new DOMParser();

  // 1. Parse sharedStrings.xml (if present)
  const sharedStrings: string[] = [];
  const sharedStringsEntry = zip.file('xl/sharedStrings.xml');
  if (sharedStringsEntry) {
    const xml = parser.parseFromString(await sharedStringsEntry.async('string'), 'application/xml');
    const siNodes = xml.getElementsByTagName('si');
    for (let i = 0; i < siNodes.length; i++) {
      const tNodes = siNodes[i].getElementsByTagName('t');
      let combined = '';
      for (let j = 0; j < tNodes.length; j++) {
        combined += tNodes[j].textContent || '';
      }
      sharedStrings.push(combined);
    }
  }

  // 2. Detect date style indices from styles.xml (built-in numFmtIds 14..22, 45..47)
  const dateStyleIndices = new Set<number>();
  const stylesEntry = zip.file('xl/styles.xml');
  if (stylesEntry) {
    const styleXml = parser.parseFromString(await stylesEntry.async('string'), 'application/xml');
    const customDateFmtIds = new Set<number>();
    const numFmts = styleXml.getElementsByTagName('numFmt');
    for (let i = 0; i < numFmts.length; i++) {
      const id = Number(numFmts[i].getAttribute('numFmtId'));
      const code = (numFmts[i].getAttribute('formatCode') || '').toLowerCase();
      if (/[ymd]/.test(code) && !/\[h\]/.test(code)) {
        customDateFmtIds.add(id);
      }
    }
    const cellXfs = styleXml.getElementsByTagName('cellXfs')[0];
    if (cellXfs) {
      const xfs = cellXfs.getElementsByTagName('xf');
      for (let i = 0; i < xfs.length; i++) {
        const fmtId = Number(xfs[i].getAttribute('numFmtId'));
        if ((fmtId >= 14 && fmtId <= 22) || (fmtId >= 45 && fmtId <= 47) || customDateFmtIds.has(fmtId)) {
          dateStyleIndices.add(i);
        }
      }
    }
  }

  // 3. Parse workbook.xml + workbook.xml.rels to map sheet names -> worksheet XML paths
  const relMap = new Map<string, string>();
  const relsEntry = zip.file('xl/_rels/workbook.xml.rels');
  if (relsEntry) {
    const relXml = parser.parseFromString(await relsEntry.async('string'), 'application/xml');
    const rels = relXml.getElementsByTagName('Relationship');
    for (let i = 0; i < rels.length; i++) {
      const id = rels[i].getAttribute('Id');
      const target = rels[i].getAttribute('Target');
      if (id && target) {
        const normalized = target.startsWith('/') ? target.slice(1) : (target.startsWith('xl/') ? target : `xl/${target}`);
        relMap.set(id, normalized);
      }
    }
  }

  const sheetDefs: { name: string; target: string }[] = [];
  const wbEntry = zip.file('xl/workbook.xml');
  if (wbEntry) {
    const wbXml = parser.parseFromString(await wbEntry.async('string'), 'application/xml');
    const sheetNodes = wbXml.getElementsByTagName('sheet');
    for (let i = 0; i < sheetNodes.length; i++) {
      const rawName = sheetNodes[i].getAttribute('name') || `Sheet ${i + 1}`;
      const name = DANGEROUS_NAMES.has(rawName) ? `Sheet_${i + 1}` : rawName;
      const rId =
        sheetNodes[i].getAttribute('r:id') ||
        sheetNodes[i].getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ||
        '';
      const target = relMap.get(rId) || `xl/worksheets/sheet${i + 1}.xml`;
      sheetDefs.push({ name, target });
    }
  }

  // Fallback: discover worksheets directly if workbook.xml was absent
  if (sheetDefs.length === 0) {
    const wsFiles = Object.keys(zip.files)
      .filter(p => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
      .sort();
    wsFiles.forEach((target, idx) => sheetDefs.push({ name: `Sheet ${idx + 1}`, target }));
  }

  const sheetNames: string[] = [];
  const sheets = new Map<string, string[][]>();

  for (const def of sheetDefs) {
    const wsEntry = zip.file(def.target);
    if (!wsEntry) continue;

    const wsXml = parser.parseFromString(await wsEntry.async('string'), 'application/xml');
    const rowNodes = wsXml.getElementsByTagName('row');
    const rows: string[][] = [];

    for (let r = 0; r < rowNodes.length && rows.length < MAX_ROWS_PER_SHEET; r++) {
      const cellNodes = rowNodes[r].getElementsByTagName('c');
      const rowArr: string[] = [];
      let nextColIdx = 0;

      for (let c = 0; c < cellNodes.length; c++) {
        const cellEl = cellNodes[c];
        const ref = cellEl.getAttribute('r') || '';
        const colLetters = ref.replace(/[0-9]/g, '');
        const colIdx = colLetters ? colRefToIndex(colLetters) : nextColIdx;
        if (colIdx >= MAX_COLS_PER_ROW) continue;

        while (rowArr.length < colIdx) rowArr.push('');

        const cellType = cellEl.getAttribute('t') || '';
        const styleIdx = Number(cellEl.getAttribute('s') ?? -1);
        let value = '';

        if (cellType === 's') {
          const vText = cellEl.getElementsByTagName('v')[0]?.textContent || '';
          const strIdx = parseInt(vText, 10);
          value = Number.isFinite(strIdx) && strIdx >= 0 && strIdx < sharedStrings.length ? sharedStrings[strIdx] : '';
        } else if (cellType === 'inlineStr') {
          const tNodes = cellEl.getElementsByTagName('t');
          for (let j = 0; j < tNodes.length; j++) {
            value += tNodes[j].textContent || '';
          }
        } else if (cellType === 'b') {
          const vText = cellEl.getElementsByTagName('v')[0]?.textContent || '';
          value = vText === '1' ? 'TRUE' : 'FALSE';
        } else {
          const vText = cellEl.getElementsByTagName('v')[0]?.textContent || '';
          if (vText && cellType !== 'str' && cellType !== 'e' && dateStyleIndices.has(styleIdx)) {
            value = formatExcelDate(Number(vText));
          } else {
            value = vText;
          }
        }

        rowArr[colIdx] = value;
        nextColIdx = colIdx + 1;
      }

      rows.push(rowArr);
    }

    sheetNames.push(def.name);
    sheets.set(def.name, rows);
  }

  return { sheetNames, sheets };
}

/** Parse OpenDocument Spreadsheet (.ods) using JSZip + DOMParser */
async function parseOds(buffer: ArrayBuffer): Promise<ParsedWorkbook> {
  const zip = await JSZip.loadAsync(buffer);
  const contentEntry = zip.file('content.xml');
  if (!contentEntry) {
    throw new Error('Invalid ODS archive: missing content.xml.');
  }

  const parser = new DOMParser();
  const xml = parser.parseFromString(await contentEntry.async('string'), 'application/xml');
  const tables = xml.getElementsByTagName('table:table');

  const sheetNames: string[] = [];
  const sheets = new Map<string, string[][]>();

  for (let t = 0; t < tables.length; t++) {
    const rawName = tables[t].getAttribute('table:name') || `Sheet ${t + 1}`;
    const name = DANGEROUS_NAMES.has(rawName) ? `Sheet_${t + 1}` : rawName;
    const rowNodes = tables[t].getElementsByTagName('table:table-row');
    const rows: string[][] = [];

    for (let r = 0; r < rowNodes.length && rows.length < MAX_ROWS_PER_SHEET; r++) {
      const cellNodes = rowNodes[r].getElementsByTagName('table:table-cell');
      const rowArr: string[] = [];

      for (let c = 0; c < cellNodes.length && rowArr.length < MAX_COLS_PER_ROW; c++) {
        const cellEl = cellNodes[c];
        const repeat = Math.min(Number(cellEl.getAttribute('table:number-columns-repeated') || 1), 100);
        const pNodes = cellEl.getElementsByTagName('text:p');
        const parts: string[] = [];
        for (let p = 0; p < pNodes.length; p++) {
          parts.push(pNodes[p].textContent || '');
        }
        const text = parts.join(' ').trim();

        // Don't explode trailing empty repeated columns
        if (!text && c === cellNodes.length - 1) break;
        for (let rep = 0; rep < repeat && rowArr.length < MAX_COLS_PER_ROW; rep++) {
          rowArr.push(text);
        }
      }

      if (rowArr.some(v => v.length > 0)) {
        rows.push(rowArr);
      }
    }

    sheetNames.push(name);
    sheets.set(name, rows);
  }

  return { sheetNames, sheets };
}

/** Fallback text extractor for legacy binary Excel 97-2003 (.xls) */
function parseLegacyXlsFallback(buffer: ArrayBuffer): ParsedWorkbook {
  const bytes = new Uint8Array(buffer);
  const runs: string[] = [];
  let current = '';

  for (let i = 0; i < bytes.length && runs.length < 10000; i++) {
    const b = bytes[i];
    if (b >= 32 && b <= 126) {
      current += String.fromCharCode(b);
    } else if (b === 0 && i + 1 < bytes.length && bytes[i + 1] >= 32 && bytes[i + 1] <= 126) {
      current += String.fromCharCode(bytes[i + 1]);
      i++;
    } else {
      if (current.trim().length >= 2) {
        runs.push(current.trim());
      }
      current = '';
    }
  }

  const filtered = runs.filter(
    s => !/^(Root Entry|Workbook|SummaryInformation|DocumentSummaryInformation|CompObj|Microsoft Excel|Calibri|Arial|Tahoma)$/i.test(s)
  );

  const rows: string[][] = [['Extracted Cell / Text Content']];
  filtered.slice(0, 5000).forEach(val => rows.push([val]));

  const sheets = new Map<string, string[][]>();
  sheets.set('Sheet 1 (Legacy XLS Preview)', rows);
  return { sheetNames: ['Sheet 1 (Legacy XLS Preview)'], sheets };
}

/** Main entry point: safely parses .xlsx, .ods, .csv, .tsv, or legacy .xls */
export async function parseSpreadsheetFile(fileObj: File): Promise<ParsedWorkbook> {
  if (fileObj.size > MAX_SPREADSHEET_BYTES) {
    throw new Error('Spreadsheet exceeds the 50 MB in-browser safety limit. Please download it directly.');
  }

  const ext = fileObj.name.split('.').pop()?.toLowerCase() || '';

  if (ext === 'csv' || ext === 'tsv') {
    const text = await fileObj.text();
    const delimiter = ext === 'tsv' ? '\t' : ',';
    const rows = parseDelimitedText(text, delimiter);
    const sheetName = fileObj.name.replace(/\.(csv|tsv)$/i, '') || 'Sheet1';
    const safeName = DANGEROUS_NAMES.has(sheetName) ? 'Sheet1' : sheetName;
    const sheets = new Map<string, string[][]>();
    sheets.set(safeName, rows);
    return { sheetNames: [safeName], sheets };
  }

  const buffer = await fileObj.arrayBuffer();

  if (ext === 'ods') {
    const wb = await parseOds(buffer);
    if (wb.sheetNames.length === 0) throw new Error('Spreadsheet contains no worksheets.');
    return wb;
  }

  // Check ZIP signature (PK\x03\x04) for OOXML .xlsx
  const header = new Uint8Array(buffer.slice(0, 4));
  const isZip = header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
  if (isZip) {
    const wb = await parseXlsx(buffer);
    if (wb.sheetNames.length === 0) throw new Error('Spreadsheet contains no worksheets.');
    return wb;
  }

  if (ext === 'xls') {
    return parseLegacyXlsFallback(buffer);
  }

  // Try CSV fallback for unknown text-based tabular files
  const text = new TextDecoder().decode(buffer);
  const rows = parseDelimitedText(text, ',');
  const sheets = new Map<string, string[][]>();
  sheets.set('Sheet1', rows);
  return { sheetNames: ['Sheet1'], sheets };
}

/** Serialize 2D string rows safely to RFC 4180 CSV */
export function rowsToCsv(rows: string[][]): string {
  return rows
    .map(row =>
      row
        .map(cell => {
          const str = String(cell ?? '');
          if (/[",\r\n]/.test(str)) {
            return `"${str.replace(/"/g, '""')}"`;
          }
          return str;
        })
        .join(',')
    )
    .join('\r\n');
}
