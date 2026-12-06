/** The source numbers an answer cites: `[3]`, `[1, 2]`, `[2-4]`. */
export function citedNumbers(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of text.matchAll(/\[(\d+(?:\s*[,–-]\s*\d+)*)\]/g)) {
    for (const part of m[1].split(",")) {
      const [a, b] = part.split(/[–-]/).map((x) => parseInt(x, 10));
      for (let n = a; n <= Math.min(b ?? a, a + 50); n++) out.add(n);
    }
  }
  return out;
}
