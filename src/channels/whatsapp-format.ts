// Keep the canonical reply for memory, the web interface and speech. WhatsApp has its own text markup.
function inline(text: string): string {
  return text.replace(/`[^`\n]*`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/\S+|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~/gu,
    (match, linkText, url, strong, strongAlt, struck) => {
      if (url) return linkText === url ? url : linkText + " (" + url + ")";
      if (strong || strongAlt) return "*" + (strong || strongAlt) + "*";
      return struck ? "~" + struck + "~" : match;
    });
}

function cells(line: string): string[] {
  return line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/u)
    .map(cell => cell.trim().replace(/\\\|/gu, "|"));
}

export function formatWhatsAppText(text: string): string {
  const lines = text.split(/\r?\n/u);
  const output: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      output.push("```");
      continue;
    }
    if (fenced) { output.push(line); continue; }
    if (line.includes("|") && lines[i + 1]?.includes("|")) {
      const headers = cells(line);
      const separators = cells(lines[i + 1]);
      if (headers.length >= 2 && headers.length === separators.length &&
          separators.every(c => /^:?-+:?$/.test(c)) && lines[i + 2]?.includes("|")) {
        let end = i + 2;
        while (end < lines.length && lines[end].includes("|")) {
          const values = cells(lines[end]);
          if (values.length !== headers.length) break;
          const parts = values.map((value, j) => (j && headers.length > 2 ? headers[j] + " " : "") + value);
          output.push("• " + inline(parts.join(" · ")));
          end++;
        }
        if (end > i + 2) { i = end - 1; continue; }
      }
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+)$/u.exec(line);
    output.push(heading ? "*" + inline(heading[1]).replace(/^\*|\*$/g, "") + "*" : inline(line));
  }
  return output.join("\n");
}
