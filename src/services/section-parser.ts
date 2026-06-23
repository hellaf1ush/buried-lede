export type SectionDraft = {
  id: string;
  idx: number;
  title: string;
  level: number;
  markdown: string;
  startOffset: number;
  endOffset: number;
  sectionSource: "markdown_heading" | "fallback_split";
};

export function parseSections(markdown: string): SectionDraft[] {
  const matches = [...markdown.matchAll(/^##\s+(.+)$/gm)];
  if (matches.length === 0) return fallbackSplit(markdown);

  return matches.map((match, idx) => {
    const start = match.index ?? 0;
    const end = matches[idx + 1]?.index ?? markdown.length;
    const title = match[1].trim();

    return {
      id: sectionId(idx, title),
      idx,
      title,
      level: 2,
      markdown: markdown.slice(start, end).trim(),
      startOffset: start,
      endOffset: end,
      sectionSource: "markdown_heading"
    };
  });
}

function fallbackSplit(markdown: string): SectionDraft[] {
  const paragraphs = markdown.split(/\n{2,}/).filter(Boolean);
  const body = paragraphs.join("\n\n");
  return [
    {
      id: "sec_0_fallback",
      idx: 0,
      title: "全文要点",
      level: 2,
      markdown: body,
      startOffset: 0,
      endOffset: markdown.length,
      sectionSource: "fallback_split"
    }
  ];
}

function sectionId(index: number, title: string): string {
  let hash = 2166136261;
  for (const char of title) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `sec_${index}_${(hash >>> 0).toString(16).slice(0, 8)}`;
}
