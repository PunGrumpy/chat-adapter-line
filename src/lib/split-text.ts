import { segmentGraphemes } from "./graphemes.js";

const SEPARATORS = ["\n\n", "\n", " "] as const;

const MAX_SINGLE_UNIT_CODE_POINT = 65_535;

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

interface Break {
  end: number;
  nextStart: number;
}

interface SegmentCache {
  getGraphemes: () => Intl.Segments;
  getWords: () => Intl.Segments;
}

const startsSurrogatePair = (text: string, index: number): boolean =>
  (text.codePointAt(index) ?? 0) > MAX_SINGLE_UNIT_CODE_POINT;

const findBreak = (
  text: string,
  offset: number,
  limit: number,
  segments: SegmentCache
): Break => {
  const windowEnd = offset + limit;
  const minEnd = offset + limit / 2;
  const minIndex = Math.ceil(minEnd);

  for (const separator of SEPARATORS) {
    const localIndex = text
      .slice(minIndex, windowEnd + separator.length)
      .lastIndexOf(separator);
    if (localIndex !== -1) {
      const index = minIndex + localIndex;
      return { end: index, nextStart: index + separator.length };
    }
  }

  const wordEnd = segments.getWords().containing(windowEnd)?.index ?? offset;
  if (wordEnd >= minEnd) {
    return { end: wordEnd, nextStart: wordEnd };
  }

  const graphemeEnd =
    segments.getGraphemes().containing(windowEnd)?.index ?? offset;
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
  let wordSegments: Intl.Segments | undefined;
  let graphemeSegments: Intl.Segments | undefined;

  const segments: SegmentCache = {
    getGraphemes: () => {
      graphemeSegments ??= segmentGraphemes(text);
      return graphemeSegments;
    },
    getWords: () => {
      wordSegments ??= wordSegmenter.segment(text);
      return wordSegments;
    },
  };

  while (text.length - offset > limit) {
    const { end, nextStart } = findBreak(text, offset, limit, segments);
    parts.push(text.slice(offset, end));
    offset = nextStart;
  }

  parts.push(text.slice(offset));
  return parts.filter((part) => part.trim() !== "");
};
