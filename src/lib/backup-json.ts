// Call only after JSON.parse has checked the syntax. It silently keeps just
// the last value of each name. Inspect the original names before trusting it.
// Skip quoted values (including nested JSON) and compare decoded member names.
export function uniqueJsonNames(text: string): boolean {
  const scopes: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") scopes.push(new Set());
    else if (text[i] === "}") scopes.pop();
    else if (text[i] === '"') {
      const start = ++i;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
        i++;
      }
      let next = i + 1;
      while (text.charCodeAt(next) <= 32) next++;
      if (text[next] !== ":") continue;
      const raw = text.slice(start, i);
      const name = raw.includes("\\") ? JSON.parse(text.slice(start - 1, i + 1)) : raw;
      const names = scopes[scopes.length - 1];
      if (names.has(name)) return false;
      names.add(name);
    }
  }
  return true;
}
