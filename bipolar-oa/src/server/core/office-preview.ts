/**
 * 零依赖安全 OOXML（.docx / .xlsx）结构化预览解析器：
 * - 使用 O_RDONLY | O_NOFOLLOW 打开文件防软链 TOCTOU；
 * - 严格限制原文件体积（<= 25MB）、ZIP 条目数（<= 2000）与单 XML 解压硬上限（<= 8MB，使用 zlib maxOutputLength 彻底免疫 Zip Bomb）；
 * - 全部 XML 扫描均采用严格线性 O(N) 的 indexOf 游标算法（绝不使用跨标签回溯正则，彻底免疫 ReDoS）；
 * - 仅做纯文本 XML 标签提取（无外部实体扩展），彻底免疫 XXE；
 * - 对 DOCX 与 XLSX 均施加单单元格与全局输出字符硬上限（彻底免疫 sharedStrings 引用放大炸弹与巨型单段 OOM）；
 * - 仅返回纯结构化 JSON，前端以纯 React 渲染，严禁输出原始 HTML，彻底防 XSS。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import type { NasDocxBlockDto, NasDocxPreviewDto, NasXlsxPreviewDto, NasXlsxSheetDto } from '../../shared/nas.js';
import { forbidden } from './errors.js';

const MAX_OFFICE_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2000;
const MAX_XML_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_BLOCKS = 500;
const MAX_DOCX_CHARS = 150_000;
const MAX_DOCX_TABLE_ROWS = 150;
const MAX_DOCX_TABLE_COLS = 30;
const MAX_XLSX_SHEETS = 8;
const MAX_XLSX_ROWS = 200;
const MAX_XLSX_COLS = 40;
const MAX_XLSX_CELL_CHARS = 2_000;
const MAX_XLSX_TOTAL_CHARS = 200_000;

interface ZipEntryMeta {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d{1,7});/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function isTagBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/** 从不含 <> 的短属性串提取指定属性双引号值（严格线性，无回溯风险） */
function readXmlAttr(attrs: string, attrName: string): string | null {
  let pos = 0;
  const needle = `${attrName}="`;
  while (pos < attrs.length) {
    const idx = attrs.indexOf(needle, pos);
    if (idx < 0) return null;
    if (idx === 0 || attrs[idx - 1] === ' ' || attrs[idx - 1] === '\t' || attrs[idx - 1] === '\n' || attrs[idx - 1] === '\r') {
      const valStart = idx + needle.length;
      const valEnd = attrs.indexOf('"', valStart);
      if (valEnd < 0) return null;
      return attrs.slice(valStart, valEnd);
    }
    pos = idx + needle.length;
  }
  return null;
}

/**
 * 严格线性 O(N) 非嵌套元素游标扫描器：
 * - 查找 `<tagName ...>inner</tagName>`；
 * - 若开标签未遇到 `>` 却先遇到 `<`（畸形标签），跳过到下一个 `<`，绝不跨标签回溯；
 * - 若找不到对应闭合标签 `</tagName>`，立即终止扫描，杜绝二次方扫尾 ReDoS。
 */
function forEachElement(
  xml: string,
  tagName: string,
  cb: (attrs: string, inner: string) => boolean | void,
): void {
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let pos = 0;
  let cachedGt = -1;

  while (pos < xml.length) {
    const start = xml.indexOf(openPrefix, pos);
    if (start < 0) break;
    const afterName = start + openPrefix.length;
    if (!isTagBoundaryChar(xml[afterName])) {
      pos = afterName;
      continue;
    }

    if (cachedGt < afterName) {
      cachedGt = xml.indexOf('>', afterName);
      if (cachedGt < 0) break;
    }
    const openEnd = cachedGt;

    // 畸形未闭合开标签（内部出现 `<`）：跳至该 `<` 继续，配合 cachedGt 单调缓存保证严格 O(N)
    const nextLt = xml.indexOf('<', afterName);
    if (nextLt >= 0 && nextLt < openEnd) {
      pos = nextLt;
      continue;
    }

    // 自闭合标签无 inner
    if (xml[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }

    const closeIdx = xml.indexOf(closeTag, openEnd + 1);
    if (closeIdx < 0) break;

    const attrs = xml.slice(afterName, openEnd);
    const inner = xml.slice(openEnd + 1, closeIdx);
    pos = closeIdx + closeTag.length;
    if (cb(attrs, inner) === false) break;
  }
}

/** 安全读取文件缓冲（防软链 + 限制最大 25MB） */
async function readBoundedFile(
  realFile: string,
): Promise<{ kind: 'ok'; buf: Buffer; sizeBytes: number } | { kind: 'too_large'; sizeBytes: number }> {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fh: fsp.FileHandle;
  try {
    fh = await fsp.open(realFile, openFlags);
  } catch (e: unknown) {
    if (e && typeof e === 'object' && 'code' in e && (e as { code?: string }).code === 'ELOOP') {
      throw forbidden('禁止预览符号链接文件。');
    }
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw forbidden('目标不是可预览的普通文件。');
    }
    if (st.size > MAX_OFFICE_FILE_BYTES) {
      return { kind: 'too_large', sizeBytes: st.size };
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const r = await fh.read(buf, offset, st.size - offset, offset);
      if (r.bytesRead === 0) break;
      offset += r.bytesRead;
    }
    return { kind: 'ok', buf: buf.subarray(0, offset), sizeBytes: st.size };
  } finally {
    await fh.close();
  }
}

/** 解析标准 ZIP 中央目录（仅建立索引，不解压无关条目） */
function parseZipDirectory(buf: Buffer): Map<string, ZipEntryMeta> | null {
  if (buf.length < 22) return null;
  const searchStart = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return null;

  const entryCount = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (entryCount > MAX_ZIP_ENTRIES || cdOffset + cdSize > buf.length) {
    return null;
  }

  const entries = new Map<string, ZipEntryMeta>();
  let cursor = cdOffset;
  for (let i = 0; i < entryCount && cursor + 46 <= cdOffset + cdSize; i += 1) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > buf.length) break;
    const name = buf.subarray(cursor + 46, nameEnd).toString('utf8').replace(/^\/+/, '');
    entries.set(name, {
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = nameEnd + extraLen + commentLen;
  }
  return entries;
}

/** 按需安全解压单个 XML 条目（带 Zip Bomb 硬上限） */
function extractZipEntryUtf8(buf: Buffer, entry: ZipEntryMeta | undefined): string | null {
  if (!entry) return null;
  if (entry.uncompressedSize > MAX_XML_UNCOMPRESSED_BYTES) return null;
  const lh = entry.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) return null;
  const localNameLen = buf.readUInt16LE(lh + 26);
  const localExtraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length || dataEnd < dataStart) return null;

  const compressed = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    if (compressed.length > MAX_XML_UNCOMPRESSED_BYTES) return null;
    return compressed.toString('utf8');
  }
  if (entry.compressionMethod === 8) {
    try {
      const out = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_XML_UNCOMPRESSED_BYTES });
      return out.toString('utf8');
    } catch {
      return null;
    }
  }
  return null;
}

/** 严格线性 O(N) 从单个 <w:p> 切片提取纯文本与标题/加粗样式（带字符上限截断） */
function extractWordParagraph(
  pXml: string,
  maxChars: number,
): { text: string; headingLevel: 1 | 2 | 3 | null; bold: boolean; truncated: boolean } {
  let headingLevel: 1 | 2 | 3 | null = null;
  let hasBoldOn = false;
  let hasBoldOff = false;
  let truncated = false;
  const parts: string[] = [];
  let charCount = 0;

  let pos = 0;
  let cachedGt = -1;
  while (pos < pXml.length) {
    const lt = pXml.indexOf('<', pos);
    if (lt < 0) break;
    const searchFrom = lt + 1;
    if (cachedGt < searchFrom) {
      cachedGt = pXml.indexOf('>', searchFrom);
      if (cachedGt < 0) break;
    }
    const gt = cachedGt;

    // 畸形嵌套 `<`，直接线性推进到下一个 `<`（cachedGt 单调不减，严格 O(N)）
    const innerLt = pXml.indexOf('<', searchFrom);
    if (innerLt >= 0 && innerLt < gt) {
      pos = innerLt;
      continue;
    }

    const token = pXml.slice(searchFrom, gt);
    pos = gt + 1;

    if (token.startsWith('w:pStyle') && isTagBoundaryChar(token[8])) {
      const rawVal = readXmlAttr(token.slice(8), 'w:val');
      if (rawVal) {
        const val = rawVal.trim().toLowerCase();
        if (val === 'title' || val === 'heading1' || val === '1' || val.includes('标题 1') || val === 'heading 1') {
          headingLevel = 1;
        } else if (val === 'subtitle' || val === 'heading2' || val === '2' || val.includes('标题 2') || val === 'heading 2') {
          headingLevel = 2;
        } else if (val === 'heading3' || val === '3' || val.includes('标题 3') || val === 'heading 3') {
          headingLevel = 3;
        }
      }
      continue;
    }

    if (token.startsWith('w:b') && isTagBoundaryChar(token[3])) {
      const val = readXmlAttr(token.slice(3), 'w:val')?.trim().toLowerCase();
      if (val === '0' || val === 'false' || val === 'off') hasBoldOff = true;
      else hasBoldOn = true;
      continue;
    }

    if (token.startsWith('w:tab') && isTagBoundaryChar(token[5])) {
      if (charCount < maxChars) {
        parts.push('\t');
        charCount += 1;
      } else {
        truncated = true;
      }
      continue;
    }

    if ((token.startsWith('w:br') && isTagBoundaryChar(token[4])) || (token.startsWith('w:cr') && isTagBoundaryChar(token[4]))) {
      if (charCount < maxChars) {
        parts.push('\n');
        charCount += 1;
      } else {
        truncated = true;
      }
      continue;
    }

    if (token.startsWith('w:t') && isTagBoundaryChar(token[3]) && !token.endsWith('/')) {
      const closeIdx = pXml.indexOf('</w:t>', pos);
      if (closeIdx < 0) break;
      const remain = maxChars - charCount;
      if (remain <= 0) {
        if (closeIdx > pos) truncated = true;
        pos = closeIdx + 6;
        continue;
      }
      const decoded = decodeXmlEntities(pXml.slice(pos, closeIdx));
      pos = closeIdx + 6;
      if (decoded.length > 0) {
        if (decoded.length > remain) {
          parts.push(decoded.slice(0, remain));
          charCount += remain;
          truncated = true;
        } else {
          parts.push(decoded);
          charCount += decoded.length;
        }
      }
    }
  }

  return {
    text: parts.join('').replace(/\r\n/g, '\n').trim(),
    headingLevel,
    bold: hasBoldOn && !hasBoldOff,
    truncated,
  };
}

/** 严格线性 O(N) 解析 <w:tbl> 为二维字符串表格（遵守剩余总字符配额） */
function extractWordTable(tblXml: string, remainingChars: number): { rows: string[][]; charsUsed: number; truncated: boolean } {
  const rows: string[][] = [];
  let charsUsed = 0;
  let truncated = false;

  forEachElement(tblXml, 'w:tr', (_trAttrs, trInner) => {
    if (rows.length >= MAX_DOCX_TABLE_ROWS || charsUsed >= remainingChars) {
      truncated = true;
      return false;
    }
    const rowCells: string[] = [];
    forEachElement(trInner, 'w:tc', (_tcAttrs, tcInner) => {
      if (rowCells.length >= MAX_DOCX_TABLE_COLS || charsUsed >= remainingChars) {
        truncated = true;
        return false;
      }
      const paras: string[] = [];
      forEachElement(tcInner, 'w:p', (_pAttrs, pInner) => {
        const avail = remainingChars - charsUsed;
        if (avail <= 0) {
          truncated = true;
          return false;
        }
        const res = extractWordParagraph(pInner, avail);
        if (res.truncated) truncated = true;
        if (res.text) {
          paras.push(res.text);
          charsUsed += res.text.length;
        }
      });
      rowCells.push(paras.join('\n'));
    });
    if (rowCells.some((c) => c.length > 0)) {
      rows.push(rowCells);
    }
  });

  return { rows, charsUsed, truncated };
}

/** 严格线性 O(N) 扫描 <w:body> 顶层顺序的 <w:p> 与 <w:tbl>（深度计数，绝不重复提取表格内段落，绝不回溯） */
function parseDocxBlocks(docXml: string): { blocks: NasDocxBlockDto[]; truncated: boolean } {
  let bodyXml = docXml;
  const bodyStart = docXml.indexOf('<w:body');
  if (bodyStart >= 0 && isTagBoundaryChar(docXml[bodyStart + 7])) {
    const openEnd = docXml.indexOf('>', bodyStart + 7);
    const bodyEnd = docXml.lastIndexOf('</w:body>');
    if (openEnd >= 0 && bodyEnd > openEnd) {
      bodyXml = docXml.slice(openEnd + 1, bodyEnd);
    }
  }

  const blocks: NasDocxBlockDto[] = [];
  let totalChars = 0;
  let truncated = false;

  let pos = 0;
  let cachedGt = -1;
  let depth = 0;
  let currentTag: 'w:p' | 'w:tbl' | null = null;
  let blockStart = -1;

  while (pos < bodyXml.length) {
    const lt = bodyXml.indexOf('<', pos);
    if (lt < 0) break;
    const searchFrom = lt + 1;
    if (cachedGt < searchFrom) {
      cachedGt = bodyXml.indexOf('>', searchFrom);
      if (cachedGt < 0) break;
    }
    const gt = cachedGt;

    const innerLt = bodyXml.indexOf('<', searchFrom);
    if (innerLt >= 0 && innerLt < gt) {
      pos = innerLt;
      continue;
    }

    const token = bodyXml.slice(searchFrom, gt);
    const isClose = token.startsWith('/');
    const isSelfClose = token.endsWith('/');
    const nameBody = isClose ? token.slice(1) : token;

    let tag: 'w:p' | 'w:tbl' | null = null;
    if (nameBody.startsWith('w:tbl') && isTagBoundaryChar(nameBody[5])) {
      tag = 'w:tbl';
    } else if (nameBody.startsWith('w:p') && isTagBoundaryChar(nameBody[3])) {
      tag = 'w:p';
    }

    pos = gt + 1;
    if (!tag) continue;

    if (depth === 0) {
      if (!isClose && !isSelfClose) {
        currentTag = tag;
        blockStart = lt;
        depth = 1;
      }
      continue;
    }

    if (tag === currentTag) {
      if (isClose) {
        depth -= 1;
        if (depth === 0 && blockStart >= 0) {
          const remain = MAX_DOCX_CHARS - totalChars;
          if (blocks.length >= MAX_DOCX_BLOCKS || remain <= 0) {
            truncated = true;
            break;
          }
          const slice = bodyXml.slice(blockStart, gt + 1);
          if (currentTag === 'w:p') {
            const res = extractWordParagraph(slice, remain);
            if (res.truncated) truncated = true;
            if (res.text) {
              totalChars += res.text.length;
              if (res.headingLevel) {
                blocks.push({ type: 'heading', level: res.headingLevel, text: res.text });
              } else {
                blocks.push({ type: 'paragraph', text: res.text, bold: res.bold || undefined });
              }
            }
          } else {
            const res = extractWordTable(slice, remain);
            if (res.truncated) truncated = true;
            if (res.rows.length > 0) {
              totalChars += res.charsUsed;
              blocks.push({ type: 'table', rows: res.rows });
            }
          }
          currentTag = null;
          blockStart = -1;
          if (totalChars >= MAX_DOCX_CHARS) {
            truncated = true;
            break;
          }
        }
      } else if (!isSelfClose) {
        depth += 1;
      }
    }
  }

  return { blocks, truncated };
}

/** 安全解析 DOCX 文件为纯结构化 JSON */
export async function parseDocxPreview(
  realFile: string,
  name: string,
  relativePath: string,
): Promise<{ kind: 'docx'; preview: NasDocxPreviewDto } | { kind: 'fallback'; sizeBytes: number }> {
  const fileRes = await readBoundedFile(realFile);
  if (fileRes.kind === 'too_large') {
    return { kind: 'fallback', sizeBytes: fileRes.sizeBytes };
  }
  const zip = parseZipDirectory(fileRes.buf);
  if (!zip) return { kind: 'fallback', sizeBytes: fileRes.sizeBytes };
  const docXml = extractZipEntryUtf8(fileRes.buf, zip.get('word/document.xml'));
  if (!docXml) return { kind: 'fallback', sizeBytes: fileRes.sizeBytes };

  const { blocks, truncated } = parseDocxBlocks(docXml);
  return {
    kind: 'docx',
    preview: {
      kind: 'docx',
      name,
      relativePath,
      sizeBytes: fileRes.sizeBytes,
      truncated,
      blocks,
    },
  };
}

function excelColToIndex(colLetters: string): number {
  let idx = 0;
  for (let i = 0; i < colLetters.length; i += 1) {
    idx = idx * 26 + (colLetters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/** 严格线性 O(N) 解析 xl/sharedStrings.xml，单条即按 MAX_XLSX_CELL_CHARS 截断防引用放大 OOM */
function parseSharedStrings(xml: string | null): { strings: string[]; anyTruncated: boolean } {
  if (!xml) return { strings: [], anyTruncated: false };
  const out: string[] = [];
  let anyTruncated = false;

  forEachElement(xml, 'si', (_siAttrs, siInner) => {
    const parts: string[] = [];
    let len = 0;
    forEachElement(siInner, 't', (_tAttrs, tInner) => {
      const decoded = decodeXmlEntities(tInner);
      const remain = MAX_XLSX_CELL_CHARS - len;
      if (remain <= 0) {
        anyTruncated = true;
        return false;
      }
      if (decoded.length > remain) {
        parts.push(decoded.slice(0, remain));
        len += remain;
        anyTruncated = true;
        return false;
      }
      parts.push(decoded);
      len += decoded.length;
    });
    out.push(parts.join(''));
  });

  return { strings: out, anyTruncated };
}

/** 严格线性 O(N) 解析单个工作表 XML，受全局剩余字符配额 budget.remainingChars 硬上限约束 */
function parseWorksheetRows(
  sheetXml: string,
  sharedStrings: string[],
  budget: { remainingChars: number },
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let truncated = false;

  forEachElement(sheetXml, 'row', (_rowAttrs, rowInner) => {
    if (rows.length >= MAX_XLSX_ROWS || budget.remainingChars <= 0) {
      truncated = true;
      return false;
    }
    const cells: string[] = [];
    let autoCol = 0;

    forEachElement(rowInner, 'c', (attrs, inner) => {
      if (budget.remainingChars <= 0) {
        truncated = true;
        return false;
      }
      const rawRef = readXmlAttr(attrs, 'r');
      let colIdx = autoCol;
      if (rawRef) {
        const lettersMatch = /^([A-Z]+)\d+$/i.exec(rawRef);
        if (lettersMatch) colIdx = excelColToIndex(lettersMatch[1].toUpperCase());
      }
      autoCol = colIdx + 1;
      if (colIdx < 0 || colIdx >= MAX_XLSX_COLS) {
        if (colIdx >= MAX_XLSX_COLS) truncated = true;
        return;
      }

      const cellType = readXmlAttr(attrs, 't') ?? '';
      let value = '';
      if (cellType === 'inlineStr') {
        const parts: string[] = [];
        let len = 0;
        forEachElement(inner, 't', (_tAttrs, tInner) => {
          const decoded = decodeXmlEntities(tInner);
          const cap = Math.min(MAX_XLSX_CELL_CHARS, budget.remainingChars) - len;
          if (cap <= 0) {
            truncated = true;
            return false;
          }
          if (decoded.length > cap) {
            parts.push(decoded.slice(0, cap));
            len += cap;
            truncated = true;
            return false;
          }
          parts.push(decoded);
          len += decoded.length;
        });
        value = parts.join('');
      } else {
        let rawV = '';
        forEachElement(inner, 'v', (_vAttrs, vInner) => {
          rawV = decodeXmlEntities(vInner);
          return false;
        });
        if (cellType === 's') {
          const sIdx = Number.parseInt(rawV, 10);
          value = Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : '';
        } else if (cellType === 'b') {
          value = rawV === '1' ? 'TRUE' : 'FALSE';
        } else {
          value = rawV;
        }
      }

      const maxForCell = Math.min(MAX_XLSX_CELL_CHARS, budget.remainingChars);
      if (value.length > maxForCell) {
        value = value.slice(0, maxForCell);
        truncated = true;
      }
      budget.remainingChars -= value.length;

      while (cells.length <= colIdx) cells.push('');
      cells[colIdx] = value;
    });

    while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
    if (cells.length > 0) {
      rows.push(cells);
    }
  });

  return { rows, truncated };
}

/** 安全线性提取所有指定自闭合或开标签的属性串（如 <Relationship .../> / <sheet .../>） */
function forEachOpenTagAttrs(xml: string, tagName: string, cb: (attrs: string) => boolean | void): void {
  const prefix = `<${tagName}`;
  let pos = 0;
  let cachedGt = -1;
  while (pos < xml.length) {
    const start = xml.indexOf(prefix, pos);
    if (start < 0) break;
    const afterName = start + prefix.length;
    if (!isTagBoundaryChar(xml[afterName])) {
      pos = afterName;
      continue;
    }
    if (cachedGt < afterName) {
      cachedGt = xml.indexOf('>', afterName);
      if (cachedGt < 0) break;
    }
    const gt = cachedGt;
    const nextLt = xml.indexOf('<', afterName);
    if (nextLt >= 0 && nextLt < gt) {
      pos = nextLt;
      continue;
    }
    const attrs = xml.slice(afterName, xml[gt - 1] === '/' ? gt - 1 : gt);
    pos = gt + 1;
    if (cb(attrs) === false) break;
  }
}

/** 安全解析 XLSX 文件为纯结构化工作表 JSON */
export async function parseXlsxPreview(
  realFile: string,
  name: string,
  relativePath: string,
): Promise<{ kind: 'xlsx'; preview: NasXlsxPreviewDto } | { kind: 'fallback'; sizeBytes: number }> {
  const fileRes = await readBoundedFile(realFile);
  if (fileRes.kind === 'too_large') {
    return { kind: 'fallback', sizeBytes: fileRes.sizeBytes };
  }
  const zip = parseZipDirectory(fileRes.buf);
  if (!zip) return { kind: 'fallback', sizeBytes: fileRes.sizeBytes };

  const workbookXml = extractZipEntryUtf8(fileRes.buf, zip.get('xl/workbook.xml'));
  if (!workbookXml) return { kind: 'fallback', sizeBytes: fileRes.sizeBytes };

  const relsXml = extractZipEntryUtf8(fileRes.buf, zip.get('xl/_rels/workbook.xml.rels'));
  const relMap = new Map<string, string>();
  if (relsXml) {
    forEachOpenTagAttrs(relsXml, 'Relationship', (attrs) => {
      const targetMode = readXmlAttr(attrs, 'TargetMode');
      if (targetMode && targetMode.toLowerCase() === 'external') return;
      const id = readXmlAttr(attrs, 'Id');
      const target = readXmlAttr(attrs, 'Target');
      if (id && target) {
        const joined = target.startsWith('/') ? target.slice(1) : path.posix.join('xl', target);
        const norm = path.posix.normalize(joined).replace(/^\/+/, '');
        if (norm && !norm.startsWith('..')) {
          relMap.set(id, norm);
        }
      }
    });
  }

  const sharedParsed = parseSharedStrings(extractZipEntryUtf8(fileRes.buf, zip.get('xl/sharedStrings.xml')));
  const sheets: NasXlsxSheetDto[] = [];
  let anyTruncated = sharedParsed.anyTruncated;
  const budget = { remainingChars: MAX_XLSX_TOTAL_CHARS };

  let sheetOrder = 0;
  forEachOpenTagAttrs(workbookXml, 'sheet', (attrs) => {
    sheetOrder += 1;
    if (sheets.length >= MAX_XLSX_SHEETS || budget.remainingChars <= 0) {
      anyTruncated = true;
      return false;
    }
    const rawName = readXmlAttr(attrs, 'name');
    const rid = readXmlAttr(attrs, 'r:id');
    const sheetName = rawName ? decodeXmlEntities(rawName) : `Sheet${sheetOrder}`;
    const targetPath = (rid && relMap.get(rid)) || `xl/worksheets/sheet${sheetOrder}.xml`;
    const sheetXml = extractZipEntryUtf8(fileRes.buf, zip.get(targetPath));
    if (!sheetXml) return;
    const { rows, truncated } = parseWorksheetRows(sheetXml, sharedParsed.strings, budget);
    if (truncated) anyTruncated = true;
    sheets.push({ name: sheetName, rows, truncated });
  });

  if (sheets.length === 0) {
    return { kind: 'fallback', sizeBytes: fileRes.sizeBytes };
  }

  return {
    kind: 'xlsx',
    preview: {
      kind: 'xlsx',
      name,
      relativePath,
      sizeBytes: fileRes.sizeBytes,
      truncated: anyTruncated,
      sheets,
    },
  };
}
