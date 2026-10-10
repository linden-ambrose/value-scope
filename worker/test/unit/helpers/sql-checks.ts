// Pure helper: extracts the column-level `CHECK (col IN (...))` value lists from migration SQL,
// so they can be compared with the TypeScript enums. Values keep their documented order.

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

/** Splits at commas that are not nested inside parentheses or quotes. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let current = "";
  for (const ch of body) {
    if (ch === "'") quote = !quote;
    if (!quote) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      else if (ch === "," && depth === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim() !== "") parts.push(current);
  return parts.map((p) => p.trim());
}

/** Returns the text between the parenthesis opened at `open` and its match. */
function balancedBody(sql: string, open: number): string {
  let depth = 0;
  let quote = false;
  for (let i = open; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") quote = !quote;
    if (quote) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return sql.slice(open + 1, i);
    }
  }
  throw new Error("unbalanced parentheses in CREATE TABLE");
}

/** Maps `table.column` to the IN-list of its own column-level CHECK (quotes removed). */
export function extractCheckLists(sql: string): Record<string, string[]> {
  const clean = stripComments(sql);
  const result: Record<string, string[]> = {};
  const tableRe = /CREATE TABLE\s+(\w+)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = tableRe.exec(clean)) !== null) {
    const table = match[1] as string;
    const body = balancedBody(clean, match.index + match[0].length - 1);
    for (const item of splitTopLevel(body)) {
      const column = /^(\w+)\s+(?!IN\b)\w+/.exec(item);
      if (!column || /^(CHECK|PRIMARY|UNIQUE|FOREIGN|CONSTRAINT)$/i.test(column[1] as string)) continue;
      const name = column[1] as string;
      const check = new RegExp(`CHECK\\s*\\(\\s*${name}\\s+IN\\s*\\(([^)]*)\\)\\s*\\)`).exec(item);
      if (!check) continue;
      result[`${table}.${name}`] = (check[1] as string)
        .split(",")
        .map((v) => v.trim().replace(/^'(.*)'$/, "$1"));
    }
  }
  return result;
}
