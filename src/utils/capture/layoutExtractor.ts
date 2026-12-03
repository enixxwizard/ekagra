import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  createFileRangeReader,
  createLazyPdfRangeTransport,
} from '../../services/storage/blobStore';
import type {
  ExtractedPdfPage,
  ExtractedPdfTable,
  ExtractedPdfToken,
  PdfPageImagePayload,
} from '../../types/pdfSchedule';
import {
  computeDocumentHash,
  expandWeekdayRange,
  normalizeWeekdayNumber,
  parseTimeRangeString,
  WEEKDAY_FULL_NAMES,
} from '../pdfSchemaValidator';
import { classifyPdfLoadError } from './captureValidator';

if (typeof window !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
    import.meta.url
  ).toString();
}

export interface SpatialTableColumnAnchor {
  colIndex: number;
  label: string;
  centerX: number;
  leftBound: number;
  rightBound: number;
  kind: 'index' | 'time' | 'weekday' | 'subject';
  weekdays?: number[];
  subject?: string;
}

export interface SpatialLayoutExtractionResult {
  fileName: string;
  fileSize: number;
  documentHash: string;
  pageCount: number;
  processedPages: number;
  failedPages: number[];
  pages: ExtractedPdfPage[];
  totalCharacters: number;
  hasComplexTables: boolean;
  isScannedOrEmpty: boolean;
  scannedReason?: string;
  orientationSummary: 'portrait' | 'landscape' | 'mixed';
}

export interface RawPdfTextItem {
  str: string;
  transform?: number[];
  width?: number;
  height?: number;
}

const KNOWN_DAY_INDEX_HEADER_RE =
  /^(?:day|study\s*day|day\s*(?:#|no\.?|index)?|date|week(?:\s*\/\s*day)?|schedule\s*day|session|slot|period|time)$/i;

const NON_SUBJECT_PROSE_HEADER_RE =
  /^(?:notes?|remarks?|summary|description|rules?|instructions?|page\s*\d+|weekly\s+schedule|week\s+\d+)$/i;

function isLikelyDayOrWeekRowMarker(text: string): boolean {
  const clean = text.trim();
  return (
    /^(?:week\s*\d+\b|day\s*\d+\b|recovery\s*day\b|rest\s*day\b|d\d{1,3}\b|w\d{1,2}d\d)/i.test(
      clean
    ) ||
    Boolean(parseTimeRangeString(clean)) ||
    /^(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i.test(
      clean
    ) ||
    /\b\d{4}-\d{2}-\d{2}\b/.test(clean)
  );
}

function isTableSectionStopLine(text: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  return /^(?:monthly\s+(?:goals?|roadmap|priorities|plan|technical)|technical\s+roadmap|roadmap\s+milestones|deadlines?|assignments?|important\s+dates|quotations?|global\s+rules|sunday\s*[:\-–—]|duration\s*[:\-–—]|study\s+(?:days|hours)\s*[:\-–—]|recovery\s+(?:day|policy)\s*[:\-–—]|notes?\s+and\s+guidelines)/i.test(
    clean
  );
}

export function clusterRawItemsIntoRows(rawItems: RawPdfTextItem[]): ExtractedPdfToken[][] {
  const tokens: ExtractedPdfToken[] = [];

  for (const item of rawItems) {
    const clean = item.str.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const x = Array.isArray(item.transform) ? Number(item.transform[4]) || 0 : 0;
    const y = Array.isArray(item.transform) ? Number(item.transform[5]) || 0 : 0;
    const height =
      typeof item.height === 'number' && item.height > 0
        ? item.height
        : Array.isArray(item.transform)
        ? Math.max(8, Math.abs(Number(item.transform[0]) || 10))
        : 10;
    const estWidth =
      typeof item.width === 'number' && item.width > 0
        ? item.width
        : clean.length * Math.max(3.8, height * 0.48);

    tokens.push({
      text: clean,
      x,
      endX: x + estWidth,
      y,
      height,
    });
  }

  if (tokens.length === 0) return [];

  tokens.sort((a, b) => {
    if (Math.abs(b.y - a.y) > 4.2) return b.y - a.y;
    return a.x - b.x;
  });

  const rawRows: ExtractedPdfToken[][] = [];
  for (const tok of tokens) {
    const lastRow = rawRows[rawRows.length - 1];
    const rowY = lastRow ? lastRow[0].y : 0;
    const yTol = lastRow ? Math.max(4.2, Math.min(7.5, lastRow[0].height * 0.45)) : 4.5;
    if (!lastRow || Math.abs(rowY - tok.y) > yTol) {
      rawRows.push([tok]);
    } else {
      lastRow.push(tok);
    }
  }

  // Merge small word gaps within each row while keeping column gaps intact
  return rawRows.map((row) => {
    const sorted = [...row].sort((a, b) => a.x - b.x);
    const merged: ExtractedPdfToken[] = [];
    for (const tok of sorted) {
      const prev = merged[merged.length - 1];
      if (!prev) {
        merged.push({ ...tok });
        continue;
      }
      const gap = tok.x - prev.endX;
      const wordSpaceThreshold = Math.max(4.5, Math.min(7.5, prev.height * 0.55));
      const prevIsTimeOnly =
        parseTimeRangeString(prev.text) !== null &&
        !/^(?:am|pm|hrs?|hours?)\b/i.test(tok.text.trim());
      if (gap <= wordSpaceThreshold && !prevIsTimeOnly) {
        prev.text = `${prev.text} ${tok.text}`.replace(/\s+/g, ' ').trim();
        prev.endX = Math.max(prev.endX, tok.endX);
        prev.height = Math.max(prev.height, tok.height);
      } else {
        merged.push({ ...tok });
      }
    }
    return merged;
  });
}

function buildColumnAnchorsFromCells(
  cells: ExtractedPdfToken[],
  kinds: Array<{
    kind: SpatialTableColumnAnchor['kind'];
    label: string;
    weekdays?: number[];
    subject?: string;
  }>
): SpatialTableColumnAnchor[] {
  const indexed = cells.map((cell, idx) => ({ cell, meta: kinds[idx] }));
  indexed.sort((a, b) => a.cell.x - b.cell.x);

  return indexed.map((entry, idx) => {
    const centerX = (entry.cell.x + entry.cell.endX) / 2;
    const prevCenter =
      idx > 0
        ? (indexed[idx - 1].cell.x + indexed[idx - 1].cell.endX) / 2
        : centerX - 95;
    const nextCenter =
      idx < indexed.length - 1
        ? (indexed[idx + 1].cell.x + indexed[idx + 1].cell.endX) / 2
        : centerX + 95;

    return {
      colIndex: idx,
      label: entry.meta.label,
      centerX,
      leftBound: idx === 0 ? Math.min(entry.cell.x - 16, (prevCenter + centerX) / 2) : (prevCenter + centerX) / 2,
      rightBound:
        idx === indexed.length - 1
          ? Math.max(entry.cell.endX + 40, (centerX + nextCenter) / 2)
          : (centerX + nextCenter) / 2,
      kind: entry.meta.kind,
      ...(entry.meta.weekdays ? { weekdays: entry.meta.weekdays } : {}),
      ...(entry.meta.subject ? { subject: entry.meta.subject } : {}),
    };
  });
}

function detectHeaderAnchors(row: ExtractedPdfToken[]): {
  tableType: 'weekday' | 'subject';
  anchors: SpatialTableColumnAnchor[];
} | null {
  if (row.length < 2) return null;

  // 1. Check for weekday-column header (Mon, Tue, Wed... or Mon-Sat)
  const weekdayCells: Array<{ cell: ExtractedPdfToken; weekdays: number[]; label: string }> = [];
  for (const cell of row) {
    const rangeColMatch =
      /^\s*(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s*(?:-|–|—|to)\s*(mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s*$/i.exec(
        cell.text
      );
    if (rangeColMatch) {
      const sDay = normalizeWeekdayNumber(rangeColMatch[1]);
      const eDay = normalizeWeekdayNumber(rangeColMatch[2]);
      if (sDay !== null && eDay !== null) {
        const expanded = expandWeekdayRange(sDay, eDay);
        weekdayCells.push({ cell, weekdays: expanded, label: cell.text });
        continue;
      }
    }

    const words = cell.text.split(/[\s/|]+/).filter(Boolean);
    if (words.length <= 2) {
      const foundDays = words
        .map((w) => normalizeWeekdayNumber(w))
        .filter((d): d is number => d !== null);
      if (foundDays.length > 0) {
        weekdayCells.push({
          cell,
          weekdays: foundDays,
          label: foundDays.length === 1 ? WEEKDAY_FULL_NAMES[foundDays[0]] : cell.text,
        });
      }
    }
  }

  const totalWeekdays = weekdayCells.reduce((sum, wc) => sum + wc.weekdays.length, 0);
  if (totalWeekdays >= 2) {
    const timeColCell = row.find(
      (c) => !weekdayCells.some((wc) => wc.cell === c) && /^(?:time|slot|hours?|period)$/i.test(c.text.trim())
    );
    const cellsToUse = timeColCell ? [timeColCell, ...weekdayCells.map((w) => w.cell)] : weekdayCells.map((w) => w.cell);
    const metas = [
      ...(timeColCell ? [{ kind: 'time' as const, label: 'Time' }] : []),
      ...weekdayCells.map((w) => ({
        kind: 'weekday' as const,
        label: w.label,
        weekdays: w.weekdays,
      })),
    ];
    const anchors = buildColumnAnchorsFromCells(cellsToUse, metas);
    if (!timeColCell) {
      // Shift colIndex by 1 when synthesizing virtual Time column 0
      return {
        tableType: 'weekday',
        anchors: [
          {
            colIndex: 0,
            label: 'Time',
            centerX: Math.max(0, anchors[0].leftBound - 45),
            leftBound: -100,
            rightBound: anchors[0].leftBound,
            kind: 'time',
          },
          ...anchors.map((a, idx) => ({ ...a, colIndex: idx + 1 })),
        ],
      };
    }
    return { tableType: 'weekday', anchors };
  }

  // 2. Check for Subject-column header (e.g. "Day | Mathematics | DSA - Java | Software Engineering | Night Study")
  if (row.length >= 3) {
    const sorted = [...row].sort((a, b) => a.x - b.x);
    const first = sorted[0];
    const rest = sorted.slice(1);
    const firstIsDayOrIndex =
      KNOWN_DAY_INDEX_HEADER_RE.test(first.text.trim()) ||
      /^(?:week\s*\/?\s*day|day\s*\/?\s*date|day\s*&\s*date|day\s*no)/i.test(first.text.trim());

    const restValidSubjects = rest.every(
      (c) =>
        c.text.trim().length >= 2 &&
        c.text.trim().length <= 44 &&
        !NON_SUBJECT_PROSE_HEADER_RE.test(c.text.trim()) &&
        !/\d{1,2}:\d{2}/.test(c.text)
    );

    if (firstIsDayOrIndex && rest.length >= 2 && restValidSubjects) {
      const anchors = buildColumnAnchorsFromCells(sorted, [
        { kind: 'index', label: first.text.trim() },
        ...rest.map((c) => ({
          kind: 'subject' as const,
          label: c.text.trim(),
          subject: c.text.trim(),
        })),
      ]);
      return { tableType: 'subject', anchors };
    }
  }

  return null;
}

function assignCellToAnchor(cell: ExtractedPdfToken, anchors: SpatialTableColumnAnchor[]): number {
  const midX = (cell.x + cell.endX) / 2;
  for (let i = 0; i < anchors.length; i++) {
    if (midX >= anchors[i].leftBound && midX <= anchors[i].rightBound) {
      return i;
    }
  }
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < anchors.length; i++) {
    const dist = Math.abs(midX - anchors[i].centerX);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export interface PageLayoutOptions {
  inheritedTable?: {
    tableType: 'weekday' | 'subject';
    anchors: SpatialTableColumnAnchor[];
  } | null;
}

export function buildSpatialPageLayout(
  rawItems: RawPdfTextItem[],
  pageNumber: number,
  options?: PageLayoutOptions
): {
  plainText: string;
  layoutText: string;
  cellRows: ExtractedPdfToken[][];
  tables: ExtractedPdfTable[];
  trailingTableState: {
    tableType: 'weekday' | 'subject';
    anchors: SpatialTableColumnAnchor[];
  } | null;
} {
  const cellRows = clusterRawItemsIntoRows(rawItems);
  if (cellRows.length === 0) {
    return {
      plainText: '',
      layoutText: '',
      cellRows: [],
      tables: [],
      trailingTableState: null,
    };
  }

  const plainLines = cellRows.map((r) => r.map((c) => c.text).join(' ').trim()).filter(Boolean);
  const layoutLines = cellRows
    .map((r) => (r.length > 1 ? r.map((c) => c.text).join(' | ') : r[0]?.text ?? ''))
    .filter(Boolean);

  const tables: ExtractedPdfTable[] = [];
  let rowIdx = 0;
  let trailingTableState: PageLayoutOptions['inheritedTable'] = null;

  const consumeTableBody = (
    tableType: 'weekday' | 'subject',
    anchors: SpatialTableColumnAnchor[],
    startCursor: number
  ): { rows: string[][]; nextCursor: number; endedCleanly: boolean } => {
    const tableRows: string[][] = [];
    let currentRowCells: string[] | null = null;
    let cursor = startCursor;
    let lastRowY = cursor > 0 && cellRows[cursor - 1]?.[0] ? cellRows[cursor - 1][0].y : Infinity;
    let endedCleanly = false;

    while (cursor < cellRows.length) {
      const candidateRow = cellRows[cursor];
      const rowJoined = candidateRow.map((c) => c.text).join(' ').trim();
      const rowY = candidateRow[0]?.y ?? lastRowY;

      if (isTableSectionStopLine(rowJoined)) {
        endedCleanly = true;
        break;
      }

      if (detectHeaderAnchors(candidateRow)) {
        endedCleanly = true;
        break;
      }

      // If single wide prose paragraph appears, end table unless currently wrapping
      if (candidateRow.length === 1 && rowJoined.length > 90 && !isLikelyDayOrWeekRowMarker(rowJoined)) {
        const anchorIdx = assignCellToAnchor(candidateRow[0], anchors);
        if (anchorIdx === 0 && !currentRowCells) {
          endedCleanly = true;
          break;
        }
      }

      if (tableType === 'weekday') {
        const timeCell = candidateRow.find((c) => parseTimeRangeString(c.text) !== null);
        if (timeCell) {
          if (currentRowCells) tableRows.push(currentRowCells);
          currentRowCells = new Array(anchors.length).fill('');
          const trMatch =
            /\b(\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?\s*(?:-|–|—|to)\s*\d{1,2}(?::[0-5]\d)?\s*(?:am|pm)?)\b/i.exec(
              timeCell.text
            );
          const remainder = trMatch
            ? timeCell.text.replace(trMatch[1], '').replace(/^[:\-–—|\s]+/, '').trim()
            : '';
          if (remainder && anchors.length > 1 && timeCell.endX > anchors[1].leftBound) {
            currentRowCells[0] = (trMatch?.[1] ?? timeCell.text).trim();
            currentRowCells[1] = remainder;
          } else {
            currentRowCells[0] = timeCell.text.trim();
          }
        }
        if (currentRowCells) {
          for (const cell of candidateRow) {
            if (cell === timeCell) continue;
            const idx = assignCellToAnchor(cell, anchors);
            if (idx === 0) continue;
            const prev = currentRowCells[idx];
            currentRowCells[idx] = prev ? `${prev} ${cell.text}`.trim() : cell.text.trim();
          }
        }
      } else {
        // Subject-column table: check if first column has a new Day/Week marker or Recovery marker
        const sortedRow = [...candidateRow].sort((a, b) => a.x - b.x);
        const colAssignments = sortedRow.map((cell) => ({
          cell,
          idx: assignCellToAnchor(cell, anchors),
        }));

        const firstColTokens = colAssignments.filter((ca) => ca.idx === 0).map((ca) => ca.cell.text);
        const firstColText = firstColTokens.join(' ').trim();
        const startsNewRecord =
          firstColText.length > 0 &&
          (isLikelyDayOrWeekRowMarker(firstColText) ||
            (colAssignments.some((ca) => ca.idx > 0) && /^(?:\d{1,3}|w\d+|day)/i.test(firstColText)));

        // Handle full-width "Week X: ..." or "Recovery Day" banner inside subject tables
        const isWeekBanner =
          /^week\s*\d+\b/i.test(rowJoined) &&
          colAssignments.every((ca) => ca.idx === 0 || ca.cell.x < anchors[1].leftBound + 40);

        if (isWeekBanner) {
          if (currentRowCells) {
            tableRows.push(currentRowCells);
            currentRowCells = null;
          }
          const bannerRow = new Array(anchors.length).fill('');
          bannerRow[0] = rowJoined;
          tableRows.push(bannerRow);
          lastRowY = rowY;
          cursor++;
          continue;
        }

        if (startsNewRecord) {
          if (currentRowCells) tableRows.push(currentRowCells);
          currentRowCells = new Array(anchors.length).fill('');
          currentRowCells[0] = firstColText;
          for (const { cell, idx } of colAssignments) {
            if (idx === 0) continue;
            const prev = currentRowCells[idx];
            currentRowCells[idx] = prev ? `${prev} ${cell.text}`.trim() : cell.text.trim();
          }
        } else if (currentRowCells) {
          // Wrapped multi-line continuation row belonging to the active Day record
          const yGap = Math.abs(lastRowY - rowY);
          const avgH = Math.max(8, candidateRow[0]?.height ?? 10);
          if (yGap > avgH * 4.5 && firstColText && colAssignments.length === 1) {
            endedCleanly = true;
            break;
          }
          for (const { cell, idx } of colAssignments) {
            const prev = currentRowCells[idx];
            currentRowCells[idx] = prev ? `${prev}\n${cell.text}`.trim() : cell.text.trim();
          }
        }
      }

      lastRowY = rowY;
      cursor++;
    }

    if (currentRowCells) {
      tableRows.push(currentRowCells);
    }

    return { rows: tableRows, nextCursor: cursor, endedCleanly };
  };

  // Support cross-page continuation if the top rows on this page immediately continue a prior page's table
  if (options?.inheritedTable && rowIdx < cellRows.length) {
    const firstRow = cellRows[rowIdx];
    const hasOwnHeader = detectHeaderAnchors(firstRow) !== null;
    const firstJoined = firstRow.map((c) => c.text).join(' ').trim();
    const looksLikeContinuationRow =
      !hasOwnHeader &&
      !isTableSectionStopLine(firstJoined) &&
      (isLikelyDayOrWeekRowMarker(firstJoined) || firstRow.length >= 2);

    if (looksLikeContinuationRow) {
      const { tableType, anchors } = options.inheritedTable;
      const body = consumeTableBody(tableType, anchors, rowIdx);
      if (body.rows.length > 0) {
        const weekdayColumns: ExtractedPdfTable['weekdayColumns'] = [];
        const subjectColumns: ExtractedPdfTable['subjectColumns'] = [];
        anchors.forEach((a) => {
          if (a.kind === 'weekday' && a.weekdays) {
            for (const wd of a.weekdays) {
              weekdayColumns.push({
                colIndex: a.colIndex,
                weekday: wd,
                label: WEEKDAY_FULL_NAMES[wd],
              });
            }
          }
          if (a.kind === 'subject' && a.subject) {
            subjectColumns.push({
              colIndex: a.colIndex,
              subject: a.subject,
              label: a.label,
            });
          }
        });
        tables.push({
          pageNumber,
          tableType,
          headers: anchors.map((a) => a.label),
          weekdayColumns,
          ...(subjectColumns.length > 0 ? { subjectColumns } : {}),
          rows: body.rows,
        });
        rowIdx = body.nextCursor;
        if (!body.endedCleanly && body.nextCursor >= cellRows.length) {
          trailingTableState = { tableType, anchors };
        }
      }
    }
  }

  while (rowIdx < cellRows.length) {
    const header = detectHeaderAnchors(cellRows[rowIdx]);
    if (header) {
      const body = consumeTableBody(header.tableType, header.anchors, rowIdx + 1);
      if (body.rows.length > 0) {
        const weekdayColumns: ExtractedPdfTable['weekdayColumns'] = [];
        const subjectColumns: ExtractedPdfTable['subjectColumns'] = [];
        header.anchors.forEach((a) => {
          if (a.kind === 'weekday' && a.weekdays) {
            for (const wd of a.weekdays) {
              weekdayColumns.push({
                colIndex: a.colIndex,
                weekday: wd,
                label: WEEKDAY_FULL_NAMES[wd],
              });
            }
          }
          if (a.kind === 'subject' && a.subject) {
            subjectColumns.push({
              colIndex: a.colIndex,
              subject: a.subject,
              label: a.label,
            });
          }
        });

        tables.push({
          pageNumber,
          tableType: header.tableType,
          headers: header.anchors.map((a) => a.label),
          weekdayColumns,
          ...(subjectColumns.length > 0 ? { subjectColumns } : {}),
          rows: body.rows,
        });
        rowIdx = body.nextCursor;
        if (!body.endedCleanly && body.nextCursor >= cellRows.length) {
          trailingTableState = { tableType: header.tableType, anchors: header.anchors };
        } else {
          trailingTableState = null;
        }
        continue;
      }
    }
    rowIdx++;
  }

  return {
    plainText: plainLines.join('\n').trim(),
    layoutText: layoutLines.join('\n').trim(),
    cellRows,
    tables,
    trailingTableState,
  };
}

/**
 * Strips identical repeating top/bottom header/footer boilerplate across >= 3 pages
 * while preserving real schedule headers and table data.
 */
function suppressRepeatingHeadersAndFooters(pages: ExtractedPdfPage[]): void {
  if (pages.length < 3) return;
  const topCounts = new Map<string, number>();
  const bottomCounts = new Map<string, number>();

  const normalizeBoilerplate = (line: string): string =>
    line
      .replace(/\bpage\s*\d+(?:\s*(?:of|\/)\s*\d+)?\b/gi, 'PAGE_NUM')
      .replace(/^\d{1,3}$/, 'PAGE_NUM')
      .trim()
      .toLowerCase();

  for (const page of pages) {
    const lines = page.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const topKey = normalizeBoilerplate(lines[0]);
    const bottomKey = normalizeBoilerplate(lines[lines.length - 1]);
    if (topKey && !isLikelyDayOrWeekRowMarker(lines[0])) {
      topCounts.set(topKey, (topCounts.get(topKey) ?? 0) + 1);
    }
    if (bottomKey && !isLikelyDayOrWeekRowMarker(lines[lines.length - 1])) {
      bottomCounts.set(bottomKey, (bottomCounts.get(bottomKey) ?? 0) + 1);
    }
  }

  const threshold = Math.max(3, Math.ceil(pages.length * 0.6));
  const repeatedTops = new Set(
    Array.from(topCounts.entries())
      .filter(([, count]) => count >= threshold)
      .map(([k]) => k)
  );
  const repeatedBottoms = new Set(
    Array.from(bottomCounts.entries())
      .filter(([, count]) => count >= threshold)
      .map(([k]) => k)
  );

  if (repeatedTops.size === 0 && repeatedBottoms.size === 0) return;

  for (const page of pages) {
    const filterLines = (raw: string): string => {
      const lines = raw.split(/\r?\n/);
      const filtered = lines.filter((line, idx) => {
        const key = normalizeBoilerplate(line);
        if (idx === 0 && repeatedTops.has(key)) return false;
        if (idx === lines.length - 1 && repeatedBottoms.has(key)) return false;
        if (key === 'page_num') return false;
        return true;
      });
      return filtered.join('\n').trim();
    };
    page.text = filterLines(page.text);
    page.layoutText = filterLines(page.layoutText);
  }
}

export async function extractPdfDocument(
  input: File | { data: Uint8Array; fileName: string; fileSize?: number },
  options?: {
    maxPages?: number;
    onProgress?: (processed: number, total: number) => void;
    signal?: AbortSignal;
  }
): Promise<SpatialLayoutExtractionResult> {
  const isBrowserFile = (
    val: File | { data: Uint8Array; fileName: string; fileSize?: number }
  ): val is File => typeof File !== 'undefined' && val instanceof File;

  const fileName = isBrowserFile(input) ? input.name : input.fileName;
  const fileSize = isBrowserFile(input) ? input.size : input.fileSize ?? input.data.byteLength;

  let loadingTask: ReturnType<typeof pdfjsLib.getDocument>;
  if (isBrowserFile(input)) {
    loadingTask = pdfjsLib.getDocument({
      range: createLazyPdfRangeTransport(input.size, createFileRangeReader(input)),
      rangeChunkSize: 131072,
      disableAutoFetch: input.size > 16 * 1024 * 1024,
      disableStream: false,
      useSystemFonts: true,
    });
  } else {
    // Copy buffer so pdfjs worker transfer never mutates caller's Uint8Array
    const copy = new Uint8Array(input.data.byteLength);
    copy.set(input.data);
    loadingTask = pdfjsLib.getDocument({
      data: copy,
      useSystemFonts: true,
      disableWorker: typeof window === 'undefined',
      verbosity: 0,
    } as Parameters<typeof pdfjsLib.getDocument>[0]);
  }

  let pdf: Awaited<typeof loadingTask.promise>;
  try {
    pdf = await loadingTask.promise;
  } catch (err) {
    await loadingTask.destroy().catch(() => undefined);
    const classified = classifyPdfLoadError(err, fileName);
    const wrapped = new Error(classified.message) as Error & { code?: string };
    wrapped.code = classified.kind;
    throw wrapped;
  }

  const totalPages = pdf.numPages;
  const limit = Math.min(totalPages, options?.maxPages ?? 250);
  const pages: ExtractedPdfPage[] = [];
  const failedPages: number[] = [];
  let totalNonWhitespace = 0;
  let detectedTableCount = 0;
  let inheritedTable: PageLayoutOptions['inheritedTable'] = null;
  let portraitCount = 0;
  let landscapeCount = 0;

  try {
    for (let p = 1; p <= limit; p++) {
      if (options?.signal?.aborted) {
        throw new Error('PDF extraction cancelled by user.');
      }

      try {
        const page = await pdf.getPage(p);
        const viewport = page.getViewport({ scale: 1 });
        const orientation: 'portrait' | 'landscape' =
          viewport.width > viewport.height ? 'landscape' : 'portrait';
        if (orientation === 'landscape') landscapeCount++;
        else portraitCount++;

        const content = await page.getTextContent();
        const rawItems = content.items.filter(
          (item): item is Extract<(typeof content.items)[number], { str: string }> => 'str' in item
        );

        const layout = buildSpatialPageLayout(rawItems, p, { inheritedTable });
        inheritedTable = layout.trailingTableState;

        totalNonWhitespace += layout.plainText.replace(/\s+/g, '').length;
        detectedTableCount += layout.tables.length;

        pages.push({
          pageNumber: p,
          text: layout.plainText,
          layoutText: layout.layoutText,
          tables: layout.tables,
          width: Math.round(viewport.width),
          height: Math.round(viewport.height),
          rotation: viewport.rotation ?? 0,
          orientation,
          rows: layout.cellRows.map((row) => row.map((tok) => tok.text)),
        });
      } catch (pageErr) {
        failedPages.push(p);
        inheritedTable = null;
        pages.push({
          pageNumber: p,
          text: '',
          layoutText: '',
          tables: [],
          failed: true,
          error: pageErr instanceof Error ? pageErr.message : 'Failed to parse page text',
        });
      }

      options?.onProgress?.(p, limit);

      // Yield briefly every 10 pages so large multi-page PDFs keep UI responsive
      if (p % 10 === 0 && typeof window !== 'undefined') {
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      }
    }
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }

  suppressRepeatingHeadersAndFooters(pages);

  const avgPerPage = limit > 0 ? totalNonWhitespace / limit : 0;
  const isScannedOrEmpty =
    failedPages.length < limit &&
    (totalNonWhitespace < 30 || (limit >= 2 && avgPerPage < 12));
  const hasComplexTables =
    detectedTableCount > 0 || pages.some((p) => (p.layoutText.match(/\|/g) ?? []).length >= 6);
  const orientationSummary =
    portraitCount > 0 && landscapeCount > 0
      ? 'mixed'
      : landscapeCount > 0
      ? 'landscape'
      : 'portrait';

  return {
    fileName,
    fileSize,
    documentHash: computeDocumentHash(fileName, pages, fileSize),
    pageCount: totalPages,
    processedPages: limit,
    failedPages,
    pages,
    totalCharacters: totalNonWhitespace,
    hasComplexTables,
    isScannedOrEmpty,
    scannedReason: isScannedOrEmpty
      ? 'No selectable text was found in this PDF. It appears to be a scanned or image-based document—try optional Gemini Multimodal Scan or save it to Library.'
      : undefined,
    orientationSummary,
  };
}

export async function renderPdfPagesAsSnapshots(
  file: File,
  maxPages = 4
): Promise<PdfPageImagePayload[]> {
  const loadingTask = pdfjsLib.getDocument({
    range: createLazyPdfRangeTransport(file.size, createFileRangeReader(file)),
    rangeChunkSize: 131072,
    disableAutoFetch: file.size > 16 * 1024 * 1024,
    disableStream: false,
    useSystemFonts: true,
  });

  const pdf = await loadingTask.promise;
  const limit = Math.min(pdf.numPages, maxPages);
  const images: PdfPageImagePayload[] = [];

  try {
    for (let p = 1; p <= limit; p++) {
      const page = await pdf.getPage(p);
      const baseViewport = page.getViewport({ scale: 1 });
      const targetScale = Math.min(1.6, Math.max(1.0, 1100 / Math.max(1, baseViewport.width)));
      const viewport = page.getViewport({ scale: targetScale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport, canvas } as never).promise;
      const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      const base64Data = dataUrl.split(',')[1] ?? '';
      if (base64Data) {
        images.push({
          pageNumber: p,
          mimeType: 'image/jpeg',
          base64Data,
        });
      }
    }
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }

  return images;
}
