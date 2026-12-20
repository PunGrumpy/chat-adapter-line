const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

export const segmentGraphemes = (text: string): Intl.Segments =>
  graphemeSegmenter.segment(text);

export const lastGraphemeBoundary = (text: string, limit: number): number => {
  if (limit <= 0) {
    return 0;
  }

  if (text.length <= limit) {
    return text.length;
  }

  return graphemeSegmenter.segment(text).containing(limit)?.index ?? 0;
};

export const truncateGraphemes = (
  text: string,
  maxGraphemes: number
): string => {
  let count = 0;
  for (const { index } of graphemeSegmenter.segment(text)) {
    if (count === maxGraphemes) {
      return text.slice(0, index);
    }
    count += 1;
  }
  return text;
};
