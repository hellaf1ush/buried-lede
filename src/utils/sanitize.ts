// 轻量 Markdown → 安全 HTML。所有文本内容先 escapeHtml，再放进我们自己生成的结构标签，
// 故不引入注入风险。支持：#–#### 标题、有序/无序列表、表格、blockquote、粗体/斜体/行内代码。
export function markdownToSafeHtml(markdown: string): string {
  const lines = markdown
    .replace(/\r\n/g, "\n")
    // 渲染兜底：去掉模型偶发的注音/旁白括注（如「（拼写为 K-i-m-i）」「（原文…）」），提示词已禁，这里再清一道。
    .replace(/[（(](?:拼写为|拼作|原文|英文原文|spelled)[^）)]{0,24}[）)]/gi, "")
    .split("\n");
  const html: string[] = [];
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    html.push(`<p>${inline(paragraph.join(" "))}</p>`);
    paragraph = [];
  };

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trim();

    if (!line) {
      flushParagraph();
      i += 1;
      continue;
    }

    // 标题 #–####
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      html.push(`<h${level}>${inline(stripWrappingBold(heading[2]))}</h${level}>`);
      i += 1;
      continue;
    }

    // 表格：本行含 | 且下一行是分隔行（|---|---|）
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushParagraph();
      const parsed = parseTable(lines, i);
      html.push(parsed.html);
      i = parsed.next;
      continue;
    }

    // 无序列表
    if (/^[-*]\s+/.test(line)) {
      flushParagraph();
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(`<li>${inline(lines[i].trim().replace(/^[-*]\s+/, ""))}</li>`);
        i += 1;
      }
      html.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // 有序列表（1. 或 1)）
    if (/^\d+[.)]\s+/.test(line)) {
      flushParagraph();
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(`<li>${inline(lines[i].trim().replace(/^\d+[.)]\s+/, ""))}</li>`);
        i += 1;
      }
      html.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // blockquote
    if (/^>\s?/.test(line)) {
      flushParagraph();
      const parts: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        parts.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      html.push(`<blockquote>${inline(parts.join(" "))}</blockquote>`);
      continue;
    }

    paragraph.push(line);
    i += 1;
  }

  flushParagraph();
  return html.join("\n");
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return t.includes("-") && /^\|?[\s:|-]+\|[\s:|-]*$/.test(t);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function parseTable(lines: string[], start: number): { html: string; next: number } {
  const header = splitTableRow(lines[start]);
  let i = start + 2; // 跳过表头 + 分隔行
  const rows: string[][] = [];
  while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
    rows.push(splitTableRow(lines[i]));
    i += 1;
  }
  const thead = `<thead><tr>${header.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>`;
  const tbody = `<tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
    .join("")}</tbody>`;
  return { html: `<table>${thead}${tbody}</table>`, next: i };
}

// 若标题整体被 **...** 包裹（导出常见），去掉外层粗体，避免 <h2><strong> 嵌套。
function stripWrappingBold(value: string): string {
  const m = /^\*\*(.+)\*\*$/.exec(value.trim());
  return m && !m[1].includes("**") ? m[1] : value;
}

function inline(value: string): string {
  return escapeHtml(value)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\\([\\`*_{}\[\]()#+\-.!>|])/g, "$1"); // 还原导出的转义符（如 GPT\-5）
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
