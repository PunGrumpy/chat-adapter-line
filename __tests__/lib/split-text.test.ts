import { describe, expect, it } from "vite-plus/test";

import { splitText } from "../../src/lib/split-text.js";

const LEADING_MARK = /^\p{M}/u;
const COMBINING_ACUTE = "́";
const FAMILY = "👨‍👩‍👧";

describe(splitText, () => {
  it("returns text within the limit as one part", () => {
    expect(splitText("hello", 10)).toStrictEqual(["hello"]);
  });

  it("returns no parts for empty or blank text", () => {
    expect(splitText("", 10)).toStrictEqual([]);
    expect(splitText("   ", 10)).toStrictEqual([]);
  });

  it("breaks at a paragraph break", () => {
    expect(splitText("aaaaaa\n\nbbbbbb", 10)).toStrictEqual([
      "aaaaaa",
      "bbbbbb",
    ]);
  });

  it("prefers a paragraph break over a later line break", () => {
    expect(splitText("aaaaaa\n\nbb\ncc", 12)).toStrictEqual([
      "aaaaaa",
      "bb\ncc",
    ]);
  });

  it("falls back to a line break", () => {
    expect(splitText("aaaaaaa\nbbbbbbb", 10)).toStrictEqual([
      "aaaaaaa",
      "bbbbbbb",
    ]);
  });

  it("falls back to a space", () => {
    expect(splitText("aaaa bbbb cccc", 10)).toStrictEqual([
      "aaaa bbbb",
      "cccc",
    ]);
  });

  it("ignores a separator in the front half of the window", () => {
    expect(splitText("a bbbbbbbbbbbb", 10)).toStrictEqual([
      "a bbbbbbbb",
      "bbbb",
    ]);
  });

  it("cuts hard when there is no separator", () => {
    expect(splitText("x".repeat(25), 10)).toStrictEqual([
      "x".repeat(10),
      "x".repeat(10),
      "x".repeat(5),
    ]);
  });

  it("never splits a surrogate pair", () => {
    expect(splitText(`${"a".repeat(9)}😀b`, 10)).toStrictEqual([
      "a".repeat(9),
      "😀b",
    ]);
  });

  it("never starts a part with the vowel or tone mark of a Thai letter", () => {
    const text = `${"ก".repeat(9)}กี่`;
    const parts = splitText(text, 10);

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    expect(parts.every((part) => part.length <= 10)).toBeTruthy();
    expect(parts.some((part) => LEADING_MARK.test(part))).toBeFalsy();
  });

  it("never splits a joined emoji sequence", () => {
    expect(splitText(`${"a".repeat(5)}${FAMILY}`, 8)).toStrictEqual([
      "a".repeat(5),
      FAMILY,
    ]);
  });

  it("never splits a flag", () => {
    expect(splitText("🇹🇭🇯🇵", 6)).toStrictEqual(["🇹🇭", "🇯🇵"]);
  });

  it("never separates a letter from its combining accent", () => {
    const accented = `e${COMBINING_ACUTE}`;

    expect(splitText(accented.repeat(5), 5)).toStrictEqual([
      accented.repeat(2),
      accented.repeat(2),
      accented,
    ]);
  });

  it("still makes progress through a cluster longer than the limit", () => {
    const text = `e${COMBINING_ACUTE.repeat(12)}`;
    const parts = splitText(text, 5);

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    expect(parts.every((part) => part.length <= 5)).toBeTruthy();
  });

  it("splits Thai text without spaces inside every letter cluster", () => {
    const text = "สวัสดีครับยินดีต้อนรับ".repeat(20);
    const parts = splitText(text, 50);

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    expect(parts.every((part) => part.length <= 50)).toBeTruthy();
    expect(parts.some((part) => LEADING_MARK.test(part))).toBeFalsy();
  });

  it("keeps every part within the limit and loses only separators", () => {
    const text = "word ".repeat(3000);
    const parts = splitText(text, 5000);

    expect(parts.length).toBeGreaterThan(1);
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(
      5000
    );
    expect(parts.join(" ")).toBe(text);
  });

  it("splits long space-less Thai text without splitting any grapheme", () => {
    const text = "สวัสดีครับวันนี้เป็นวันที่ดีมาก".repeat(1200);
    const parts = splitText(text, 5000);

    expect(text.length).toBeGreaterThan(30_000);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    expect(parts.every((part) => part.length <= 5000)).toBeTruthy();
    expect(parts.some((part) => LEADING_MARK.test(part))).toBeFalsy();
  });

  it("falls back to grapheme boundaries when a long unbroken word spans across previous cuts", () => {
    const accentedWord = `e${COMBINING_ACUTE}`.repeat(15);
    const parts = splitText(accentedWord, 5);

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(accentedWord);
    expect(parts.every((part) => part.length <= 5)).toBeTruthy();
    expect(parts.some((part) => LEADING_MARK.test(part))).toBeFalsy();
  });

  it("falls back to surrogate boundaries when an unbroken cluster with surrogates spans multiple chunks", () => {
    const stem = "\u{1D165}";
    const longCluster = `e${stem.repeat(6)}`;
    const parts = splitText(longCluster, 5);

    expect(parts).toStrictEqual([
      `e${stem.repeat(2)}`,
      stem.repeat(2),
      stem.repeat(2),
    ]);
  });
});
