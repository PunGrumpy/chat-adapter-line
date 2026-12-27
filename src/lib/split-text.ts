import { segmentGraphemes } from "./graphemes.js";

const LINE_SEPARATORS = ["\n\n", "\n"] as const;
const SPACE = " ";

const MAX_SINGLE_UNIT_CODE_POINT = 65_535;

// Enough text past a cut for the dictionary-based Thai and CJK word breaks.
const SEGMENT_LOOKAHEAD = 64;

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

interface Break {
  end: number;
  nextStart: number;
}

const startsSurrogatePair = (text: string, index: number): boolean =>
  (text.codePointAt(index) ?? 0) > MAX_SINGLE_UNIT_CODE_POINT;

const findBreak = (text: string, offset: number, limit: number): Break => {
  const windowEnd = offset + limit;
  const minEnd = offset + limit / 2;
  const minIndex = Math.ceil(minEnd);

  for (const separator of LINE_SEPARATORS) {
    const localIndex = text
      .slice(minIndex, windowEnd + separator.length)
      .lastIndexOf(separator);
    if (localIndex !== -1) {
      const index = minIndex + localIndex;
      return { end: index, nextStart: index + separator.length };
    }
  }

  // Segmenting the whole text here would rescan an unspaced run on every cut.
  const nearby = text.slice(offset, windowEnd + SEGMENT_LOOKAHEAD);
  const graphemes = segmentGraphemes(nearby);

  let space = nearby.lastIndexOf(SPACE, limit);
  while (offset + space >= minEnd) {
    if (graphemes.containing(space)?.segment === SPACE) {
      const index = offset + space;
      return { end: index, nextStart: index + SPACE.length };
    }
    space = nearby.lastIndexOf(SPACE, space - 1);
  }

  const wordStart = wordSegmenter.segment(nearby).containing(limit)?.index ?? 0;
  const wordEnd = offset + (graphemes.containing(wordStart)?.index ?? 0);
  if (wordEnd >= minEnd) {
    return { end: wordEnd, nextStart: wordEnd };
  }

  const graphemeEnd = offset + (graphemes.containing(limit)?.index ?? 0);
  if (graphemeEnd > offset) {
    return { end: graphemeEnd, nextStart: graphemeEnd };
  }

  const end =
    limit > 1 && startsSurrogatePair(text, windowEnd - 1)
      ? windowEnd - 1
      : windowEnd;
  return { end, nextStart: end };
};

export const splitText = (text: string, limit: number): string[] => {
  if (text.length <= limit) {
    return text.trim() === "" ? [] : [text];
  }

  const parts: string[] = [];
  let offset = 0;

  while (text.length - offset > limit) {
    const { end, nextStart } = findBreak(text, offset, limit);
    parts.push(text.slice(offset, end));
    offset = nextStart;
  }

  parts.push(text.slice(offset));
  return parts.filter((part) => part.trim() !== "");
};
