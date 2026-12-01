import {
  CJKDocument,
  DocumentBlock,
  DocumentPage,
  PaperFormat,
  SealData,
} from '../types/editor';
import { PAPER_GRID_SPECS, getBlockExactGridStyle } from './gridAlignment';
import { renderListMarker } from './listStyles';

export interface PagePixelSpec {
  widthPx: number;
  heightPx: number;
  marginPx: number;
  headerHeightPx: number;
  footerHeightPx: number;
  contentWidthPx: number;
  contentHeightPx: number;
}

export interface PageStats {
  charCount: number;
  maxChars: number;
  fillPercent: number;
  isGridExact: boolean;
  charsPerUnit: number;
  unitsPerPage: number;
  isOverflowing: boolean;
}

export interface CaretLocation {
  blockId: string;
  flowKey: string;
  globalCharOffset: number;
}

interface HtmlWrapperTag {
  openTag: string;
  closeTag: string;
}

export interface HtmlToken {
  text: string; // Visible text representation (for char counting & kinsoku)
  html: string; // Raw HTML snippet (for <ruby>, <br>, or escaped text)
  isBreak: boolean;
  isWhitespace: boolean;
  isRuby: boolean;
  wrappers: HtmlWrapperTag[];
}

export function getPageFormatDims(format: PaperFormat): { widthPx: number; heightPx: number } {
  switch (format) {
    case 'B5':
      return { widthPx: 665, heightPx: 945 };
    case 'Letter':
      return { widthPx: 816, heightPx: 1056 };
    case 'A4':
    default:
      return { widthPx: 794, heightPx: 1123 };
  }
}

export function getPagePixelSpec(doc: CJKDocument): PagePixelSpec {
  const { widthPx, heightPx } = getPageFormatDims(doc.paperFormat);
  const marginPx = Math.round((doc.marginMm || 20) * 3.779527559);
  const headerHeightPx = doc.headerText ? 34 : 0;
  const footerHeightPx = doc.footerText || doc.showPageNumbers ? 38 : 0;
  const contentWidthPx = Math.max(120, widthPx - marginPx * 2);
  const contentHeightPx = Math.max(160, heightPx - marginPx * 2 - headerHeightPx - footerHeightPx);
  return {
    widthPx,
    heightPx,
    marginPx,
    headerHeightPx,
    footerHeightPx,
    contentWidthPx,
    contentHeightPx,
  };
}

function getGraphemes(text: string): string[] {
  if (!text) return [];
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const SegmenterCtor = (
      Intl as unknown as {
        Segmenter: new (
          loc?: string,
          opts?: { granularity: string }
        ) => { segment: (s: string) => Iterable<{ segment: string }> };
      }
    ).Segmenter;
    const seg = new SegmenterCtor(undefined, { granularity: 'grapheme' });
    return Array.from(seg.segment(text)).map((s) => s.segment);
  }
  return Array.from(text);
}

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildOpenTag(el: HTMLElement): string {
  const tag = el.tagName.toLowerCase();
  const attrs: string[] = [];
  for (let i = 0; i < el.attributes.length; i++) {
    const attr = el.attributes[i];
    attrs.push(`${attr.name}="${escapeAttr(attr.value)}"`);
  }
  return attrs.length > 0 ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;
}

/**
 * Counts visible base characters in HTML (ignores <rt>, <rp>, tags, and line-break whitespace).
 */
export function countVisibleCharacters(html: string): number {
  if (!html) return 0;
  if (typeof document === 'undefined') {
    const stripped = html
      .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
      .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, '');
    return getGraphemes(stripped).length;
  }

  const div = document.createElement('div');
  div.innerHTML = html;
  let count = 0;
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const txt = (node.textContent || '').replace(/[\r\n]+/g, '');
      count += getGraphemes(txt).length;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (el.tagName === 'RT' || el.tagName === 'RP') return;
    for (let i = 0; i < el.childNodes.length; i++) {
      walk(el.childNodes[i]);
    }
  };
  walk(div);
  return count;
}

export function countBlockCharacters(block: DocumentBlock): number {
  switch (block.type) {
    case 'heading1':
    case 'heading2':
    case 'paragraph':
    case 'poem-stanza':
    case 'image':
      return countVisibleCharacters(block.content || '');
    case 'list':
      return (block.listData?.items || []).reduce(
        (acc, it) => acc + countVisibleCharacters(it.text || ''),
        0
      );
    case 'table':
      return (block.tableData?.cells || []).reduce(
        (rAcc, row) =>
          rAcc + row.reduce((cAcc, cell) => cAcc + countVisibleCharacters(cell.content || ''), 0),
        0
      );
    default:
      return 0;
  }
}

export function computePageStats(
  doc: CJKDocument,
  page: DocumentPage,
  measuredFillPercent?: number
): PageStats {
  const spec = getPagePixelSpec(doc);
  const isVertical = doc.writingMode === 'vertical-rl';
  const gridSpec = PAPER_GRID_SPECS[doc.paperStyle] || PAPER_GRID_SPECS.plain;

  const charCount = page.blocks.reduce((sum, b) => sum + countBlockCharacters(b), 0);

  let charsPerUnit = 20;
  let unitsPerPage = 20;
  let isGridExact = false;

  if (
    gridSpec.type === 'square' &&
    doc.paperStyle !== 'quadretti-5mm' &&
    doc.paperStyle !== 'quadretti-10mm'
  ) {
    const cols = Math.max(1, Math.floor(spec.contentWidthPx / gridSpec.pitch));
    const rows = Math.max(1, Math.floor(spec.contentHeightPx / gridSpec.pitch));
    charsPerUnit = isVertical ? rows : cols;
    unitsPerPage = isVertical ? cols : rows;
    isGridExact = true;
  } else if (doc.paperStyle === 'quadretti-5mm' || doc.paperStyle === 'quadretti-10mm') {
    const fs = doc.defaultFontSize || gridSpec.recommendedFontSize;
    const gs = getBlockExactGridStyle(doc.paperStyle, doc.writingMode, fs, doc.defaultFontFamily);
    const lineH =
      typeof gs.lineHeight === 'string'
        ? parseFloat(gs.lineHeight) || gridSpec.pitch
        : fs * (doc.lineSpacing || 1.5);
    const charAdv = Math.max(10, fs * (1 + (doc.characterSpacing ?? 0.04)));
    if (isVertical) {
      unitsPerPage = Math.max(1, Math.floor(spec.contentWidthPx / lineH));
      charsPerUnit = Math.max(1, Math.floor(spec.contentHeightPx / charAdv));
    } else {
      unitsPerPage = Math.max(1, Math.floor(spec.contentHeightPx / lineH));
      charsPerUnit = Math.max(1, Math.floor(spec.contentWidthPx / charAdv));
    }
  } else if (gridSpec.type === 'vertical-column' && isVertical) {
    const cols = Math.max(1, Math.floor(spec.contentWidthPx / gridSpec.pitch));
    const fs = doc.defaultFontSize || gridSpec.recommendedFontSize;
    const charAdv = Math.max(10, fs * (1 + (doc.characterSpacing ?? 0.1)));
    const charsPerCol = Math.max(1, Math.floor(spec.contentHeightPx / charAdv));
    charsPerUnit = charsPerCol;
    unitsPerPage = cols;
  } else if (gridSpec.type === 'horizontal-line' && !isVertical) {
    const fs = doc.defaultFontSize || gridSpec.recommendedFontSize;
    const rowsPerLine = fs <= 36 ? 1 : 2;
    const linePitch = rowsPerLine * gridSpec.pitch;
    const lines = Math.max(1, Math.floor(spec.contentHeightPx / linePitch));
    const charAdv = Math.max(10, fs * (1 + (doc.characterSpacing ?? 0.04)));
    const charsPerLine = Math.max(1, Math.floor(spec.contentWidthPx / charAdv));
    charsPerUnit = charsPerLine;
    unitsPerPage = lines;
  } else {
    const fs = doc.defaultFontSize || 20;
    const lh = doc.lineSpacing || (isVertical ? 2.0 : 1.75);
    const ls = doc.characterSpacing ?? (isVertical ? 0.1 : 0.04);
    const charAdv = Math.max(8, fs * (1 + ls));
    const linePitch = Math.max(12, fs * lh);

    if (isVertical) {
      unitsPerPage = Math.max(1, Math.floor(spec.contentWidthPx / linePitch));
      charsPerUnit = Math.max(1, Math.floor(spec.contentHeightPx / charAdv));
    } else {
      unitsPerPage = Math.max(1, Math.floor(spec.contentHeightPx / linePitch));
      charsPerUnit = Math.max(1, Math.floor(spec.contentWidthPx / charAdv));
    }
  }

  const maxChars = Math.max(1, charsPerUnit * unitsPerPage);
  const charFill = Math.round((charCount / maxChars) * 100);
  const fillPercent =
    measuredFillPercent !== undefined ? Math.max(0, Math.round(measuredFillPercent)) : charFill;

  return {
    charCount,
    maxChars,
    fillPercent,
    isGridExact,
    charsPerUnit,
    unitsPerPage,
    isOverflowing: fillPercent > 100,
  };
}

const LATIN_WORD_CHAR_RE = /[A-Za-z0-9À-ÖØ-öø-ÿ\u0100-\u024F\u1E00-\u1EFF_-]/;

/**
 * Splits a plain text segment into syllable/word/character tokens:
 * - CJK & Hangul & punctuation: 1 grapheme per token
 * - Latin/Pinyin/European words: kept together as whole-word tokens (sillabazione/no mid-word cut!)
 *   unless a single word exceeds 22 chars, in which case soft-split into chunks.
 */
function tokenizePlainText(text: string, wrappers: HtmlWrapperTag[]): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const graphemes = getGraphemes(text);
  let i = 0;

  while (i < graphemes.length) {
    const g = graphemes[i];
    if (g === '\n' || g === '\r') {
      if (g === '\r' && graphemes[i + 1] === '\n') i++;
      tokens.push({
        text: '\n',
        html: '<br>',
        isBreak: true,
        isWhitespace: true,
        isRuby: false,
        wrappers,
      });
      i++;
      continue;
    }

    if (g === ' ' || g === '\t' || g === '\u00A0') {
      tokens.push({
        text: g,
        html: escapeHtmlText(g),
        isBreak: false,
        isWhitespace: true,
        isRuby: false,
        wrappers,
      });
      i++;
      continue;
    }

    // Group Latin / Pinyin / numeric word characters together so words aren't cut in half
    if (LATIN_WORD_CHAR_RE.test(g)) {
      let word = g;
      let j = i + 1;
      while (j < graphemes.length && LATIN_WORD_CHAR_RE.test(graphemes[j]) && word.length < 22) {
        word += graphemes[j];
        j++;
      }
      tokens.push({
        text: word,
        html: escapeHtmlText(word),
        isBreak: false,
        isWhitespace: false,
        isRuby: false,
        wrappers,
      });
      i = j;
      continue;
    }

    // CJK ideograph, Hangul syllable, Kana, or punctuation -> 1 grapheme token
    tokens.push({
      text: g,
      html: escapeHtmlText(g),
      isBreak: false,
      isWhitespace: false,
      isRuby: false,
      wrappers,
    });
    i++;
  }

  return tokens;
}

const INLINE_FORMAT_TAGS = new Set([
  'SPAN',
  'B',
  'STRONG',
  'I',
  'EM',
  'U',
  'S',
  'STRIKE',
  'FONT',
  'BIG',
  'SMALL',
  'SUB',
  'SUP',
]);

/**
 * Tokenizes rich HTML inside an editable block into atomic tokens preserving
 * <ruby> units, <br> / <div> / <p> breaks, and nested formatting wrappers.
 */
export function tokenizeBlockHtml(html: string): HtmlToken[] {
  if (!html) return [];
  const root = document.createElement('div');
  root.innerHTML = html;

  const tokens: HtmlToken[] = [];

  const walk = (node: Node, wrappers: HtmlWrapperTag[]) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const txt = node.textContent || '';
      if (txt) {
        tokens.push(...tokenizePlainText(txt, wrappers));
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();

    if (tag === 'BR') {
      tokens.push({
        text: '\n',
        html: '<br>',
        isBreak: true,
        isWhitespace: true,
        isRuby: false,
        wrappers,
      });
      return;
    }

    if (tag === 'RUBY') {
      const rb = el.querySelector('rb');
      let baseText = '';
      if (rb) {
        baseText = rb.textContent || '';
      } else {
        for (let i = 0; i < el.childNodes.length; i++) {
          const ch = el.childNodes[i];
          if (ch.nodeType === Node.TEXT_NODE) {
            baseText += ch.textContent || '';
          } else if (
            ch.nodeType === Node.ELEMENT_NODE &&
            (ch as HTMLElement).tagName !== 'RT' &&
            (ch as HTMLElement).tagName !== 'RP'
          ) {
            baseText += ch.textContent || '';
          }
        }
      }
      tokens.push({
        text: baseText || '字',
        html: el.outerHTML,
        isBreak: false,
        isWhitespace: false,
        isRuby: true,
        wrappers,
      });
      return;
    }

    if (tag === 'DIV' || tag === 'P') {
      if (tokens.length > 0 && !tokens[tokens.length - 1].isBreak) {
        tokens.push({
          text: '\n',
          html: '<br>',
          isBreak: true,
          isWhitespace: true,
          isRuby: false,
          wrappers,
        });
      }
      const styleAttr = el.getAttribute('style');
      const nextWrappers = styleAttr
        ? [
            ...wrappers,
            {
              openTag: `<span style="${escapeAttr(styleAttr)}">`,
              closeTag: '</span>',
            },
          ]
        : wrappers;
      for (let i = 0; i < el.childNodes.length; i++) {
        walk(el.childNodes[i], nextWrappers);
      }
      return;
    }

    if (INLINE_FORMAT_TAGS.has(tag)) {
      const openTag = buildOpenTag(el);
      const closeTag = `</${tag.toLowerCase()}>`;
      const nextWrappers = [...wrappers, { openTag, closeTag }];
      for (let i = 0; i < el.childNodes.length; i++) {
        walk(el.childNodes[i], nextWrappers);
      }
      return;
    }

    for (let i = 0; i < el.childNodes.length; i++) {
      walk(el.childNodes[i], wrappers);
    }
  };

  for (let i = 0; i < root.childNodes.length; i++) {
    walk(root.childNodes[i], []);
  }

  return tokens;
}

export function renderTokensToHtml(tokens: HtmlToken[]): string {
  if (tokens.length === 0) return '';
  let out = '';
  let activeStack: HtmlWrapperTag[] = [];

  for (const tok of tokens) {
    // Find common prefix between activeStack and tok.wrappers
    let common = 0;
    while (
      common < activeStack.length &&
      common < tok.wrappers.length &&
      activeStack[common].openTag === tok.wrappers[common].openTag
    ) {
      common++;
    }

    // Close mismatched tags from inner to outer
    for (let i = activeStack.length - 1; i >= common; i--) {
      out += activeStack[i].closeTag;
    }

    // Open new tags from outer to inner
    for (let i = common; i < tok.wrappers.length; i++) {
      out += tok.wrappers[i].openTag;
    }

    activeStack = tok.wrappers;
    out += tok.html;
  }

  // Close remaining open wrappers
  for (let i = activeStack.length - 1; i >= 0; i--) {
    out += activeStack[i].closeTag;
  }

  return out;
}

// Kinsoku (禁則処理): characters that shouldn't start a new page or end a page orphaned
const NO_START_OF_PAGE = new Set([
  '。', '，', '、', '；', '：', '？', '！', '·', '…', '—', '～',
  '」', '』', '）', '】', '》', '〉', '〕', '〗', '”', '’',
  '.', ',', ';', ':', '?', '!', ')', ']', '}',
]);

const NO_END_OF_PAGE = new Set([
  '「', '『', '（', '【', '《', '〈', '〔', '〖', '“', '‘',
  '(', '[', '{',
]);

/**
 * Adjusts a raw split index using CJK Kinsoku rules so punctuation and brackets
 * aren't awkwardly stranded across a page break.
 */
export function applyKinsokuSplitIndex(tokens: HtmlToken[], rawSplitIdx: number): number {
  let k = Math.max(0, Math.min(tokens.length, rawSplitIdx));
  if (k === 0 || k >= tokens.length) return k;

  // Don't start next page with closing/trailing punctuation
  if (NO_START_OF_PAGE.has(tokens[k].text) && k > 1 && !tokens[k - 1].isBreak) {
    k -= 1;
  }

  // Don't end current page with opening bracket
  let guard = 0;
  while (k > 1 && NO_END_OF_PAGE.has(tokens[k - 1].text) && guard < 3) {
    k -= 1;
    guard++;
  }

  return k;
}

function getFlowKey(block: DocumentBlock): string {
  return block.flowGroupId || `fg_${block.id}`;
}

/**
 * Measures how many visible characters exist in a live editable element up to the current Selection caret.
 */
function getCaretCharOffsetInElement(el: HTMLElement, range: Range): number {
  let offset = 0;
  let found = false;

  const walk = (node: Node) => {
    if (found) return;
    if (node === range.startContainer) {
      if (node.nodeType === Node.TEXT_NODE) {
        const before = (node.textContent || '').slice(0, range.startOffset).replace(/[\r\n]+/g, '');
        offset += getGraphemes(before).length;
        found = true;
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        const children = node.childNodes;
        for (let i = 0; i < Math.min(range.startOffset, children.length); i++) {
          walkCountAll(children[i]);
        }
        found = true;
        return;
      }
    }

    if (node.nodeType === Node.TEXT_NODE) {
      const txt = (node.textContent || '').replace(/[\r\n]+/g, '');
      offset += getGraphemes(txt).length;
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const h = node as HTMLElement;
    if (h.tagName === 'RT' || h.tagName === 'RP') return;
    if (h.tagName === 'BR') {
      offset += 1;
      return;
    }

    for (let i = 0; i < h.childNodes.length; i++) {
      walk(h.childNodes[i]);
      if (found) return;
    }
  };

  const walkCountAll = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const txt = (node.textContent || '').replace(/[\r\n]+/g, '');
      offset += getGraphemes(txt).length;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const h = node as HTMLElement;
    if (h.tagName === 'RT' || h.tagName === 'RP') return;
    if (h.tagName === 'BR') {
      offset += 1;
      return;
    }
    for (let i = 0; i < h.childNodes.length; i++) {
      walkCountAll(h.childNodes[i]);
    }
  };

  walk(el);
  return offset;
}

/**
 * Sets caret inside a contentEditable element at a given visible character offset.
 */
function setCaretCharOffsetInElement(el: HTMLElement, targetOffset: number) {
  const sel = window.getSelection();
  if (!sel) return;

  let remaining = Math.max(0, targetOffset);
  const range = document.createRange();
  let placed = false;

  const placeAtEnd = () => {
    range.selectNodeContents(el);
    range.collapse(false);
    placed = true;
  };

  const walk = (node: Node) => {
    if (placed) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.textContent || '';
      const graphemes = getGraphemes(raw.replace(/[\r\n]+/g, ''));
      if (remaining <= graphemes.length) {
        // Map grapheme count back to UTF-16 code unit offset
        let utf16Offset = 0;
        let gCount = 0;
        for (const ch of getGraphemes(raw)) {
          if (gCount >= remaining) break;
          utf16Offset += ch.length;
          if (ch !== '\r' && ch !== '\n') gCount++;
        }
        range.setStart(node, Math.min(raw.length, utf16Offset));
        range.collapse(true);
        placed = true;
        return;
      }
      remaining -= graphemes.length;
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const h = node as HTMLElement;
    if (h.tagName === 'RT' || h.tagName === 'RP') return;
    if (h.tagName === 'BR') {
      if (remaining <= 1) {
        if (remaining === 0) {
          range.setStartBefore(h);
        } else {
          range.setStartAfter(h);
        }
        range.collapse(true);
        placed = true;
        return;
      }
      remaining -= 1;
      return;
    }

    for (let i = 0; i < h.childNodes.length; i++) {
      walk(h.childNodes[i]);
      if (placed) return;
    }
  };

  walk(el);
  if (!placed) {
    placeAtEnd();
  }

  sel.removeAllRanges();
  sel.addRange(range);
}

function countBlockCaretUnits(html: string): number {
  const tokens = tokenizeBlockHtml(html);
  let total = 0;
  for (const t of tokens) {
    if (t.isBreak) total += 1;
    else total += getGraphemes(t.text).length;
  }
  return total;
}

export function captureCaretLocation(doc: CJKDocument): CaretLocation | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement as HTMLElement | null;
  if (!active || !active.hasAttribute('data-block-id')) return null;

  const blockId = active.getAttribute('data-block-id');
  if (!blockId) return null;

  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!active.contains(range.startContainer)) return null;

  const allBlocks = doc.pages.flatMap((p) => p.blocks);
  const block = allBlocks.find((b) => b.id === blockId);
  if (!block) return null;

  const flowKey = getFlowKey(block);
  let priorOffset = 0;
  for (const b of allBlocks) {
    if (b.id === blockId) break;
    if (getFlowKey(b) === flowKey) {
      priorOffset += countBlockCaretUnits(b.content);
    }
  }

  const localOffset = getCaretCharOffsetInElement(active, range);
  return {
    blockId,
    flowKey,
    globalCharOffset: priorOffset + localOffset,
  };
}

export function restoreCaretLocation(
  location: CaretLocation,
  newDoc: CJKDocument
): { blockId: string; pageId: string } | null {
  let remaining = location.globalCharOffset;
  let targetBlock: DocumentBlock | null = null;
  let targetPageId: string | null = null;
  let localOffset = 0;

  outer: for (const page of newDoc.pages) {
    for (const blk of page.blocks) {
      if (getFlowKey(blk) === location.flowKey || blk.id === location.blockId) {
        const len = countBlockCaretUnits(blk.content);
        targetBlock = blk;
        targetPageId = page.id;
        if (remaining <= len) {
          localOffset = remaining;
          break outer;
        }
        remaining -= len;
        localOffset = len;
      }
    }
  }

  if (!targetBlock || !targetPageId) return null;

  const finalBlockId = targetBlock.id;
  const finalOffset = localOffset;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-block-id="${finalBlockId}"]`) as HTMLElement | null;
      if (el) {
        el.focus();
        setCaretCharOffsetInElement(el, finalOffset);
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  });

  return { blockId: finalBlockId, pageId: targetPageId };
}

// Singleton hidden DOM measurer for fast pagination checks
let measurerHost: HTMLDivElement | null = null;

function getMeasurerHost(): HTMLDivElement {
  if (measurerHost && measurerHost.isConnected) {
    return measurerHost;
  }
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-cjk-pagination-measurer', 'true');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '0px';
  host.style.visibility = 'hidden';
  host.style.pointerEvents = 'none';
  host.style.zIndex = '-1';
  document.body.appendChild(host);
  measurerHost = host;
  return host;
}

function buildSealElement(seal: SealData): HTMLElement {
  const isYin = seal.style === 'yin';
  const isRound = seal.shape === 'round';
  const isOval = seal.shape === 'oval';
  const borderRadius = isRound ? '9999px' : isOval ? '50% / 40%' : '3px';

  const box = document.createElement('div');
  box.style.display = 'inline-flex';
  box.style.alignItems = 'center';
  box.style.justifyContent = 'center';
  box.style.width = `${seal.size}px`;
  box.style.height = isOval ? `${Math.round(seal.size * 1.25)}px` : `${seal.size}px`;
  box.style.borderRadius = borderRadius;
  box.style.border = seal.borderStyle === 'double' ? `4px double ${seal.color}` : `2px solid ${seal.color}`;
  box.style.backgroundColor = isYin ? seal.color : '#ffffff';
  box.style.padding = '3px';
  box.style.boxSizing = 'border-box';
  return box;
}

function buildMeasurerBlockElement(block: DocumentBlock, doc: CJKDocument): HTMLElement {
  const isVertical = doc.writingMode === 'vertical-rl';
  const spec = PAPER_GRID_SPECS[doc.paperStyle];
  const isGrid = !!(spec && spec.type !== 'plain');
  const isHorizontalInsetBlock =
    block.type === 'table' ||
    block.type === 'list' ||
    block.type === 'seal-group' ||
    block.type === 'image';

  const wrapper = document.createElement('div');
  wrapper.setAttribute('data-measure-block', 'true');
  wrapper.className = isGrid
    ? isVertical && !isHorizontalInsetBlock
      ? 'inline-block align-top m-0 p-0 relative'
      : isVertical && block.type === 'seal-group'
      ? 'inline-block align-bottom m-0 p-0 relative'
      : 'block m-0 p-0 relative'
    : isVertical && !isHorizontalInsetBlock
    ? 'inline-block align-top my-0 px-0 relative'
    : isVertical && block.type === 'seal-group'
    ? 'inline-block align-bottom my-0 px-0 relative'
    : 'my-1 py-0.5 relative';

  if (isVertical && isHorizontalInsetBlock) {
    wrapper.style.writingMode = 'horizontal-tb';
  }

  const blockFont = block.fontFamily || doc.defaultFontFamily;
  const blockFontSize = block.fontSize || doc.defaultFontSize;
  const blockColor = block.color || doc.primaryColor;
  const blockAlign = block.textAlign || 'left';
  const gridStyle = getBlockExactGridStyle(
    doc.paperStyle,
    doc.writingMode,
    block.fontSize || doc.defaultFontSize,
    blockFont
  );
  const isGridPaper = gridStyle.isGridPaper;
  const blockLineHeight = block.lineHeight ?? doc.lineSpacing ?? 1.5;
  const isNotebookPaper =
    doc.paperStyle === 'quadretti-5mm' ||
    doc.paperStyle === 'quadretti-10mm' ||
    doc.paperStyle === 'classical-horizontal';
  const hasRuby = block.content?.includes('<ruby>');
  const effectiveLineHeight = hasRuby ? Math.max(blockLineHeight, 1.8) : blockLineHeight;
  const blockTextAlign = isVertical
    ? 'left'
    : isGridPaper && blockAlign === 'center'
    ? 'left'
    : blockAlign;

  const applyCommonTextStyle = (el: HTMLElement, extraFontSize?: number) => {
    if (isGridPaper) {
      el.style.fontFamily = blockFont;
      el.style.fontSize = `${extraFontSize || gridStyle.fontSize}px`;
      el.style.color = blockColor;
      el.style.textAlign = blockTextAlign;
      el.style.lineHeight = String(gridStyle.lineHeight);
      el.style.letterSpacing = gridStyle.letterSpacing;
      el.style.paddingLeft = gridStyle.paddingLeft || '0px';
      el.style.paddingTop = gridStyle.paddingTop || '0px';
      el.style.paddingRight = gridStyle.paddingRight || '0px';
      el.style.paddingBottom = '0px';
      el.style.margin = '0px';
      el.style.minHeight = `${gridStyle.pitch || 44}px`;
      el.style.boxSizing = 'border-box';
      el.style.fontWeight = block.fontWeight || 'normal';
      el.style.fontStyle = block.fontStyle || 'normal';
      el.style.wordBreak = isNotebookPaper ? 'break-word' : 'break-all';
      if (!isNotebookPaper) {
        el.style.fontVariantEastAsian = 'full-width';
      }
      if (isVertical) {
        el.style.textOrientation = 'upright';
      }
    } else {
      el.style.fontFamily = blockFont;
      el.style.fontSize = `${extraFontSize || blockFontSize}px`;
      el.style.color = blockColor;
      el.style.textAlign = blockAlign;
      el.style.lineHeight = String(effectiveLineHeight);
      el.style.letterSpacing = `${block.letterSpacing ?? doc.characterSpacing}em`;
      el.style.fontWeight = block.fontWeight || 'normal';
      el.style.fontStyle = block.fontStyle || 'normal';
    }

    if (isVertical) {
      el.style.minWidth = '36px';
      el.style.minHeight = '160px';
    } else {
      el.style.minHeight = '1.6em';
      el.style.width = '100%';
    }
  };

  if (
    block.type === 'heading1' ||
    block.type === 'heading2' ||
    block.type === 'paragraph' ||
    block.type === 'poem-stanza'
  ) {
    const inner = document.createElement('div');
    const customFs =
      block.type === 'heading1'
        ? block.fontSize || (isGridPaper ? gridStyle.fontSize : Math.round(doc.defaultFontSize * 1.5))
        : block.type === 'heading2'
        ? block.fontSize || (isGridPaper ? gridStyle.fontSize : Math.round(doc.defaultFontSize * 1.15))
        : undefined;
    applyCommonTextStyle(inner, customFs);
    if (block.type === 'heading1') inner.style.fontWeight = 'bold';
    if (block.type === 'heading2') inner.style.fontWeight = '600';
    if (block.type === 'poem-stanza') inner.style.fontWeight = '500';

    const padClass = isGridPaper
      ? 'p-0 m-0'
      : block.type === 'heading1'
      ? 'py-1.5'
      : block.type === 'poem-stanza'
      ? 'py-2'
      : 'py-1';
    inner.className = `whitespace-pre-wrap ${padClass} ${
      block.hasEmphasisDots ? 'cjk-emphasis-dot' : ''
    }`;
    inner.innerHTML = block.content || '&#8203;';
    wrapper.appendChild(inner);
    return wrapper;
  }

  if (block.type === 'divider') {
    if (isVertical) {
      const colWidth = isGridPaper ? gridStyle.pitch || 48 : 32;
      const div = document.createElement('div');
      div.style.width = `${colWidth}px`;
      div.style.minWidth = `${colWidth}px`;
      div.style.height = '100%';
      div.style.minHeight = '180px';
      wrapper.appendChild(div);
    } else {
      const rowHeight = isGridPaper ? gridStyle.pitch || 36 : 32;
      const div = document.createElement('div');
      div.style.width = '100%';
      div.style.height = `${rowHeight}px`;
      div.style.minHeight = `${rowHeight}px`;
      wrapper.appendChild(div);
    }
    return wrapper;
  }

  if (block.type === 'seal-group') {
    const sealWrap = document.createElement('div');
    sealWrap.style.writingMode = 'horizontal-tb';
    if (isVertical) {
      sealWrap.className = 'py-2 px-1.5 flex flex-col items-center justify-end gap-2.5';
    } else {
      sealWrap.className = 'py-2.5 flex items-center justify-end gap-3 flex-wrap';
    }
    for (const s of block.seals || []) {
      sealWrap.appendChild(buildSealElement(s));
    }
    wrapper.appendChild(sealWrap);
    return wrapper;
  }

  if (block.type === 'list' && block.listData) {
    const listWrap = document.createElement('div');
    listWrap.className = 'py-1.5 space-y-1.5 w-full pl-1';
    listWrap.style.writingMode = 'horizontal-tb';
    const listFontSize = block.fontSize || Math.min(doc.defaultFontSize || 16, 22);
    const startIdx = block.listData.startIndex || 0;

    block.listData.items.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'flex flex-row flex-nowrap items-baseline gap-2.5';

      const marker = document.createElement('span');
      marker.className = 'shrink-0 font-semibold min-w-[26px] text-right whitespace-nowrap';
      marker.style.fontFamily = blockFont;
      marker.style.fontSize = `${listFontSize}px`;
      marker.style.lineHeight = String(block.lineHeight ?? 1.6);
      marker.textContent = renderListMarker(block.listData!.style, startIdx + idx, item.checked);

      const textEl = document.createElement('div');
      textEl.className = 'flex-1 min-w-0 min-h-[1.5em] py-0.5 whitespace-pre-wrap';
      textEl.style.fontFamily = blockFont;
      textEl.style.fontSize = `${listFontSize}px`;
      textEl.style.lineHeight = String(block.lineHeight ?? 1.6);
      textEl.style.letterSpacing =
        block.letterSpacing !== undefined ? `${block.letterSpacing}em` : '0.03em';
      textEl.innerHTML = item.text || '&#8203;';

      row.appendChild(marker);
      row.appendChild(textEl);
      listWrap.appendChild(row);
    });

    wrapper.appendChild(listWrap);
    return wrapper;
  }

  if (block.type === 'table' && block.tableData) {
    const tblWrap = document.createElement('div');
    tblWrap.className = 'py-2 w-full';
    tblWrap.style.writingMode = 'horizontal-tb';

    const tbl = document.createElement('table');
    tbl.className = `w-full border-collapse ${block.tableData.bordered ? 'border border-stone-300' : ''}`;
    const tableFontFamily = block.fontFamily || block.tableData.fontFamily || doc.defaultFontFamily;
    const tableFontSize = block.fontSize || block.tableData.fontSize || doc.defaultFontSize || 16;
    tbl.style.fontFamily = tableFontFamily;
    tbl.style.fontSize = `${tableFontSize}px`;

    const tbody = document.createElement('tbody');
    block.tableData.cells.forEach((row, rIdx) => {
      const tr = document.createElement('tr');
      row.forEach((cell) => {
        const td = document.createElement('td');
        td.className = `${block.tableData!.compact ? 'p-1.5' : 'p-2.5 sm:p-3'} ${
          block.tableData!.bordered ? 'border border-stone-200' : ''
        }`;
        td.style.fontFamily = cell.fontFamily || tableFontFamily;
        td.style.fontSize = `${cell.fontSize || tableFontSize}px`;
        td.style.lineHeight = String(block.lineHeight ?? 1.4);
        td.style.fontWeight = block.fontWeight || (rIdx === 0 && block.tableData!.headers ? '600' : 'normal');
        td.innerHTML = cell.content || '&#8203;';
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });

    tbl.appendChild(tbody);
    tblWrap.appendChild(tbl);
    wrapper.appendChild(tblWrap);
    return wrapper;
  }

  if (block.type === 'image') {
    const liveBlockEl = document.querySelector(`[data-block-id="${block.id}"]`)?.closest('[data-print-block="true"]') as HTMLElement | null;
    const imgWrap = document.createElement('div');
    imgWrap.style.writingMode = 'horizontal-tb';
    if (liveBlockEl) {
      const rect = liveBlockEl.getBoundingClientRect();
      // Subtract approx 40px for no-print inline toolbar if visible
      const noPrintToolbar = liveBlockEl.querySelector('.no-print') as HTMLElement | null;
      const toolbarH = noPrintToolbar ? noPrintToolbar.getBoundingClientRect().height + 8 : 0;
      imgWrap.style.width = `${Math.max(120, Math.round(rect.width))}px`;
      imgWrap.style.height = `${Math.max(100, Math.round(rect.height - toolbarH))}px`;
    } else {
      imgWrap.style.width = '100%';
      imgWrap.style.height = block.imageData?.url ? '260px' : '100px';
    }
    wrapper.appendChild(imgWrap);
    return wrapper;
  }

  return wrapper;
}

interface PageMeasurer {
  canvasEl: HTMLElement;
  checkFit: (blocks: DocumentBlock[]) => {
    fits: boolean;
    fillPercent: number;
  };
  destroy: () => void;
}

function createPageMeasurer(doc: CJKDocument): PageMeasurer {
  const host = getMeasurerHost();
  const spec = getPagePixelSpec(doc);
  const isVertical = doc.writingMode === 'vertical-rl';

  const pageEl = document.createElement('div');
  pageEl.style.width = `${spec.widthPx}px`;
  pageEl.style.height = `${spec.heightPx}px`;
  pageEl.style.padding = `${doc.marginMm}mm`;
  pageEl.style.boxSizing = 'border-box';
  pageEl.style.display = 'flex';
  pageEl.style.flexDirection = 'column';
  pageEl.style.justifyContent = 'space-between';

  if (doc.headerText) {
    const hdr = document.createElement('div');
    hdr.className = 'text-xs font-serif tracking-widest pb-2 mb-2 border-b shrink-0';
    hdr.textContent = doc.headerText;
    pageEl.appendChild(hdr);
  }

  const inner = document.createElement('div');
  inner.className = 'relative flex-1 w-full min-h-0 flex flex-col';

  const canvasEl = document.createElement('div');
  canvasEl.setAttribute('dir', 'ltr');
  canvasEl.className = `relative w-full flex-1 min-h-0 ${
    isVertical ? 'vertical-writing-upright h-full' : 'horizontal-writing'
  }`;

  inner.appendChild(canvasEl);
  pageEl.appendChild(inner);

  if (doc.footerText || doc.showPageNumbers) {
    const ftr = document.createElement('div');
    ftr.className = 'text-xs font-serif tracking-widest pt-3 mt-2 border-t shrink-0';
    ftr.textContent = doc.footerText || 'Pagina 1';
    pageEl.appendChild(ftr);
  }

  host.innerHTML = '';
  host.appendChild(pageEl);

  const checkFit = (blocks: DocumentBlock[]): { fits: boolean; fillPercent: number } => {
    canvasEl.innerHTML = '';
    for (const blk of blocks) {
      canvasEl.appendChild(buildMeasurerBlockElement(blk, doc));
    }

    const canvasRect = canvasEl.getBoundingClientRect();
    if (canvasRect.width <= 0 || canvasRect.height <= 0) {
      return { fits: true, fillPercent: 0 };
    }

    const children = Array.from(canvasEl.children) as HTMLElement[];
    if (children.length === 0) {
      return { fits: true, fillPercent: 0 };
    }

    if (isVertical) {
      let minLeft = canvasRect.right;
      let maxBottom = canvasRect.top;
      for (const ch of children) {
        const r = ch.getBoundingClientRect();
        if (r.left < minLeft) minLeft = r.left;
        if (r.bottom > maxBottom) maxBottom = r.bottom;
        // Also check inner editable block
        const innerChild = ch.firstElementChild as HTMLElement | null;
        if (innerChild) {
          const ir = innerChild.getBoundingClientRect();
          if (ir.left < minLeft) minLeft = ir.left;
          if (ir.bottom > maxBottom) maxBottom = ir.bottom;
        }
      }

      const overflowLeft = minLeft < canvasRect.left - 2;
      const overflowScrollW = canvasEl.scrollWidth > canvasEl.clientWidth + 2;
      const overflowBottom = maxBottom > canvasRect.bottom + 2;
      const overflowScrollH = canvasEl.scrollHeight > canvasEl.clientHeight + 2;
      const fits = !overflowLeft && !overflowScrollW && !overflowBottom && !overflowScrollH;

      const usedWidth = Math.max(0, canvasRect.right - minLeft);
      const fillPercent = Math.round((usedWidth / canvasRect.width) * 100);
      return { fits, fillPercent };
    } else {
      let maxBottom = canvasRect.top;
      for (const ch of children) {
        const r = ch.getBoundingClientRect();
        if (r.bottom > maxBottom) maxBottom = r.bottom;
      }

      const overflowBottom = maxBottom > canvasRect.bottom + 2;
      const overflowScrollH = canvasEl.scrollHeight > canvasEl.clientHeight + 2;
      const fits = !overflowBottom && !overflowScrollH;

      const usedHeight = Math.max(0, maxBottom - canvasRect.top);
      const fillPercent = Math.round((usedHeight / canvasRect.height) * 100);
      return { fits, fillPercent };
    }
  };

  return {
    canvasEl,
    checkFit,
    destroy: () => {
      if (host.contains(pageEl)) {
        host.removeChild(pageEl);
      }
    },
  };
}

function isSplittableTextBlock(block: DocumentBlock): boolean {
  return (
    block.type === 'paragraph' ||
    block.type === 'poem-stanza' ||
    block.type === 'heading1' ||
    block.type === 'heading2'
  );
}

/**
 * Merges blocks belonging to the same auto-flow stream (flowGroupId) AND
 * coalesces auto-created continuation pages back into logical sections so
 * shrinking font size or deleting text pulls content back seamlessly.
 */
function coalesceFlowPages(pages: DocumentPage[]): DocumentPage[] {
  const sections: Array<{ id: string; blocks: DocumentBlock[]; isAutoPage: boolean }> = [];

  for (const page of pages) {
    if (page.isAutoPage && sections.length > 0) {
      sections[sections.length - 1].blocks.push(...page.blocks);
    } else {
      sections.push({
        id: page.id,
        blocks: [...page.blocks],
        isAutoPage: false,
      });
    }
  }

  // Within each section, merge consecutive blocks that share the same flowGroupId
  return sections.map((sec) => {
    const mergedBlocks: DocumentBlock[] = [];
    for (const blk of sec.blocks) {
      const prev = mergedBlocks[mergedBlocks.length - 1];
      if (prev && prev.flowGroupId && blk.flowGroupId && prev.flowGroupId === blk.flowGroupId) {
        if (isSplittableTextBlock(prev) && isSplittableTextBlock(blk)) {
          mergedBlocks[mergedBlocks.length - 1] = {
            ...prev,
            content: `${prev.content || ''}${blk.content || ''}`,
          };
          continue;
        }
        if (prev.type === 'list' && blk.type === 'list' && prev.listData && blk.listData) {
          mergedBlocks[mergedBlocks.length - 1] = {
            ...prev,
            listData: {
              ...prev.listData,
              items: [...prev.listData.items, ...blk.listData.items],
            },
          };
          continue;
        }
        if (prev.type === 'table' && blk.type === 'table' && prev.tableData && blk.tableData) {
          const skipHeader = blk.tableData.headers && blk.tableData.cells.length > 1;
          const appendRows = skipHeader ? blk.tableData.cells.slice(1) : blk.tableData.cells;
          mergedBlocks[mergedBlocks.length - 1] = {
            ...prev,
            tableData: {
              ...prev.tableData,
              cells: [...prev.tableData.cells, ...appendRows],
              rows: prev.tableData.cells.length + appendRows.length,
            },
          };
          continue;
        }
      }
      mergedBlocks.push(blk);
    }

    return {
      id: sec.id,
      pageNumber: 1,
      blocks: mergedBlocks,
      isAutoPage: false,
    };
  });
}

function pagesStructurallyEqual(a: DocumentPage[], b: DocumentPage[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i];
    const pb = b[i];
    if (pa.blocks.length !== pb.blocks.length) return false;
    for (let j = 0; j < pa.blocks.length; j++) {
      const ba = pa.blocks[j];
      const bb = pb.blocks[j];
      if (ba.type !== bb.type || ba.content !== bb.content) return false;
      if (ba.flowGroupId !== bb.flowGroupId) return false;
      if (ba.listData && bb.listData) {
        if (
          ba.listData.items.length !== bb.listData.items.length ||
          ba.listData.startIndex !== bb.listData.startIndex
        ) {
          return false;
        }
        for (let k = 0; k < ba.listData.items.length; k++) {
          if (ba.listData.items[k].text !== bb.listData.items[k].text) return false;
        }
      }
      if (ba.tableData && bb.tableData) {
        if (ba.tableData.cells.length !== bb.tableData.cells.length) return false;
      }
    }
  }
  return true;
}

/**
 * Automatically splits overflowing blocks/text across pages using real DOM geometry
 * and CJK-aware tokenization ("sillabazione" + Kinsoku rules).
 */
export function paginateDocumentWithDom(doc: CJKDocument): {
  doc: CJKDocument;
  changed: boolean;
  pageFillMap: Record<string, number>;
} {
  if (typeof document === 'undefined') {
    return { doc, changed: false, pageFillMap: {} };
  }

  const measurer = createPageMeasurer(doc);
  const pageFillMap: Record<string, number> = {};

  try {
    const coalescedSections = coalesceFlowPages(doc.pages);
    const resultPages: DocumentPage[] = [];
    let autoPageCounter = 0;
    const MAX_TOTAL_PAGES = 60;

    for (let secIdx = 0; secIdx < coalescedSections.length; secIdx++) {
      const section = coalescedSections[secIdx];
      let queue = [...section.blocks];
      let isFirstInSection = true;

      if (queue.length === 0) {
        const pageId = section.id;
        pageFillMap[pageId] = 0;
        resultPages.push({
          id: pageId,
          pageNumber: resultPages.length + 1,
          blocks: [],
          isAutoPage: false,
        });
        continue;
      }

      while (queue.length > 0 && resultPages.length < MAX_TOTAL_PAGES) {
        const pageId = isFirstInSection
          ? section.id
          : doc.pages[resultPages.length]?.isAutoPage
          ? doc.pages[resultPages.length].id
          : `auto_page_${Date.now()}_${++autoPageCounter}`;

        const fullCheck = measurer.checkFit(queue);
        if (fullCheck.fits) {
          pageFillMap[pageId] = fullCheck.fillPercent;
          resultPages.push({
            id: pageId,
            pageNumber: resultPages.length + 1,
            blocks: queue,
            isAutoPage: !isFirstInSection,
          });
          queue = [];
          break;
        }

        // Find first block index in `queue` that causes overflow
        let overflowIdx = 0;
        for (let idx = 0; idx < queue.length; idx++) {
          const check = measurer.checkFit(queue.slice(0, idx + 1));
          if (!check.fits) {
            overflowIdx = idx;
            break;
          }
        }

        const prefixBlocks = queue.slice(0, overflowIdx);
        const targetBlock = queue[overflowIdx];
        const remainingBlocks = queue.slice(overflowIdx + 1);

        // Attempt to split `targetBlock` if splittable
        if (isSplittableTextBlock(targetBlock)) {
          const tokens = tokenizeBlockHtml(targetBlock.content || '');
          if (tokens.length > 1) {
            // Binary search max tokens [0 .. tokens.length - 1] that fit
            let lo = 0;
            let hi = tokens.length - 1;
            let bestFit = 0;

            while (lo <= hi) {
              const mid = Math.floor((lo + hi) / 2);
              if (mid === 0) {
                lo = 1;
                continue;
              }
              const candidateHtml = renderTokensToHtml(tokens.slice(0, mid));
              const candidateBlock: DocumentBlock = {
                ...targetBlock,
                content: candidateHtml,
              };
              const check = measurer.checkFit([...prefixBlocks, candidateBlock]);
              if (check.fits) {
                bestFit = mid;
                lo = mid + 1;
              } else {
                hi = mid - 1;
              }
            }

            if (bestFit > 0 && bestFit < tokens.length) {
              let splitIdx = applyKinsokuSplitIndex(tokens, bestFit);
              // Verify Kinsoku-adjusted split still fits (or clamp to bestFit)
              if (splitIdx > bestFit) splitIdx = bestFit;
              if (splitIdx === 0 && overflowIdx === 0) splitIdx = 1;

              if (splitIdx > 0 && splitIdx < tokens.length) {
                const fgId = targetBlock.flowGroupId || `fg_${targetBlock.id}`;
                const headTokens = tokens.slice(0, splitIdx);
                let tailStart = splitIdx;
                // Avoid starting the next page with a single redundant <br> caused right at the break
                if (tokens[tailStart]?.isBreak) {
                  tailStart += 1;
                }
                const tailTokens = tokens.slice(tailStart);

                const headBlock: DocumentBlock = {
                  ...targetBlock,
                  flowGroupId: fgId,
                  content: renderTokensToHtml(headTokens),
                };

                const pageBlocks = [...prefixBlocks, headBlock];
                const finalFit = measurer.checkFit(pageBlocks);
                pageFillMap[pageId] = finalFit.fillPercent;
                resultPages.push({
                  id: pageId,
                  pageNumber: resultPages.length + 1,
                  blocks: pageBlocks,
                  isAutoPage: !isFirstInSection,
                });

                const nextQueue: DocumentBlock[] = [];
                if (tailTokens.length > 0) {
                  nextQueue.push({
                    ...targetBlock,
                    id: `${targetBlock.id}_p${resultPages.length + 1}_${++autoPageCounter}`,
                    flowGroupId: fgId,
                    content: renderTokensToHtml(tailTokens),
                  });
                }
                nextQueue.push(...remainingBlocks);
                queue = nextQueue;
                isFirstInSection = false;
                continue;
              }
            }
          }
        }

        // Split list block across pages if multiple items
        if (targetBlock.type === 'list' && targetBlock.listData && targetBlock.listData.items.length > 1) {
          const items = targetBlock.listData.items;
          let lo = 1;
          let hi = items.length - 1;
          let bestItems = 0;

          while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const candidateBlock: DocumentBlock = {
              ...targetBlock,
              listData: {
                ...targetBlock.listData,
                items: items.slice(0, mid),
              },
            };
            const check = measurer.checkFit([...prefixBlocks, candidateBlock]);
            if (check.fits) {
              bestItems = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }

          if (bestItems === 0 && overflowIdx === 0) {
            bestItems = 1;
          }

          if (bestItems > 0 && bestItems < items.length) {
            const fgId = targetBlock.flowGroupId || `fg_${targetBlock.id}`;
            const headList: DocumentBlock = {
              ...targetBlock,
              flowGroupId: fgId,
              listData: {
                ...targetBlock.listData,
                items: items.slice(0, bestItems),
              },
            };
            const tailList: DocumentBlock = {
              ...targetBlock,
              id: `${targetBlock.id}_p${resultPages.length + 1}_${++autoPageCounter}`,
              flowGroupId: fgId,
              listData: {
                ...targetBlock.listData,
                startIndex: (targetBlock.listData.startIndex || 0) + bestItems,
                items: items.slice(bestItems),
              },
            };
            const pageBlocks = [...prefixBlocks, headList];
            pageFillMap[pageId] = measurer.checkFit(pageBlocks).fillPercent;
            resultPages.push({
              id: pageId,
              pageNumber: resultPages.length + 1,
              blocks: pageBlocks,
              isAutoPage: !isFirstInSection,
            });
            queue = [tailList, ...remainingBlocks];
            isFirstInSection = false;
            continue;
          }
        }

        // Split oversized table block ONLY if it's the very first block on the page
        if (
          overflowIdx === 0 &&
          targetBlock.type === 'table' &&
          targetBlock.tableData &&
          targetBlock.tableData.cells.length > 2
        ) {
          const cells = targetBlock.tableData.cells;
          const hasHeader = targetBlock.tableData.headers;
          const minRows = hasHeader ? 2 : 1;
          let lo = minRows;
          let hi = cells.length - 1;
          let bestRows = minRows;

          while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const candidateBlock: DocumentBlock = {
              ...targetBlock,
              tableData: {
                ...targetBlock.tableData,
                rows: mid,
                cells: cells.slice(0, mid),
              },
            };
            const check = measurer.checkFit([candidateBlock]);
            if (check.fits) {
              bestRows = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }

          if (bestRows < cells.length) {
            const fgId = targetBlock.flowGroupId || `fg_${targetBlock.id}`;
            const headTable: DocumentBlock = {
              ...targetBlock,
              flowGroupId: fgId,
              tableData: {
                ...targetBlock.tableData,
                rows: bestRows,
                cells: cells.slice(0, bestRows),
              },
            };
            const tailRows = hasHeader
              ? [cells[0], ...cells.slice(bestRows)]
              : cells.slice(bestRows);
            const tailTable: DocumentBlock = {
              ...targetBlock,
              id: `${targetBlock.id}_p${resultPages.length + 1}_${++autoPageCounter}`,
              flowGroupId: fgId,
              tableData: {
                ...targetBlock.tableData,
                rows: tailRows.length,
                cells: tailRows,
              },
            };
            pageFillMap[pageId] = measurer.checkFit([headTable]).fillPercent;
            resultPages.push({
              id: pageId,
              pageNumber: resultPages.length + 1,
              blocks: [headTable],
              isAutoPage: !isFirstInSection,
            });
            queue = [tailTable, ...remainingBlocks];
            isFirstInSection = false;
            continue;
          }
        }

        // Fallback: if overflowing block is NOT first on page, push it cleanly to next page
        if (overflowIdx > 0) {
          pageFillMap[pageId] = measurer.checkFit(prefixBlocks).fillPercent;
          resultPages.push({
            id: pageId,
            pageNumber: resultPages.length + 1,
            blocks: prefixBlocks,
            isAutoPage: !isFirstInSection,
          });
          queue = [targetBlock, ...remainingBlocks];
          isFirstInSection = false;
          continue;
        }

        // Single unsplittable block bigger than 1 page: keep on this page to guarantee termination
        pageFillMap[pageId] = measurer.checkFit([targetBlock]).fillPercent;
        resultPages.push({
          id: pageId,
          pageNumber: resultPages.length + 1,
          blocks: [targetBlock],
          isAutoPage: !isFirstInSection,
        });
        queue = remainingBlocks;
        isFirstInSection = false;
      }
    }

    const changed = !pagesStructurallyEqual(doc.pages, resultPages);
    if (!changed) {
      // Preserve original page IDs and just return fill measurements
      const fillByOrigId: Record<string, number> = {};
      doc.pages.forEach((p, idx) => {
        const mapped = resultPages[idx];
        fillByOrigId[p.id] = (mapped && pageFillMap[mapped.id]) ?? 0;
      });
      return { doc, changed: false, pageFillMap: fillByOrigId };
    }

    return {
      doc: {
        ...doc,
        pages: resultPages,
      },
      changed: true,
      pageFillMap,
    };
  } finally {
    measurer.destroy();
  }
}
