// Finds the files a CLAUDE.md pulls in with @path, the same way Claude Code follows them.
import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath, expandHome, isInside } from './store.js';

const MAX_DEPTH = 5;
const MAX_IMPORT_BYTES = 1024 * 1024;
const FENCED_BLOCK = /^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm;
const INLINE_CODE = /`[^`\n]*`/g;
const IMPORT_TOKEN = /(?:^|[\s(>])@([^\s`<>]+)/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]'"]+$/;

/** Every @token outside code blocks and code spans, with the place where it starts. */
function locateImportTokens(text) {
  const blank = (code) => code.replace(/[^\n]/g, ' ');
  const prose = text.replace(FENCED_BLOCK, blank).replace(INLINE_CODE, blank);
  return [...prose.matchAll(IMPORT_TOKEN)]
    .map((match) => ({ token: match[1].replace(TRAILING_PUNCTUATION, ''), start: match.index + match[0].length - match[1].length }))
    .filter(({ token }) => token);
}

/** Returns the raw @tokens of a markdown text, skipping code blocks and code spans. */
export function findImportTokens(text) {
  return locateImportTokens(text).map(({ token }) => token);
}

/** The text with each token replaced by what `replace` returns for it. All other bytes stay. */
export function rewriteImportTokens(text, replace) {
  return locateImportTokens(text).reverse().reduce(
    (result, { token, start }) => result.slice(0, start) + replace(token) + result.slice(start + token.length),
    text,
  );
}

export function resolveImport(token, fromFile) {
  // resolve also removes ".." from absolute paths, so none reaches an archive file name.
  return path.resolve(path.dirname(fromFile), expandHome(token));
}

function isImportableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size <= MAX_IMPORT_BYTES;
  } catch {
    return false;
  }
}

/**
 * Every file reachable from the target through @imports, up to five hops.
 * A token that does not name an existing file (an @mention, a package name) is ignored.
 * An import outside the target's folder that `isApproved` refuses is collected in
 * `unauthorized` without opening or traversing it.
 */
export function collectImports(targetPath, { isApproved = () => true } = {}) {
  const resolvedTarget = path.resolve(targetPath);
  const folder = canonicalPath(path.dirname(resolvedTarget));
  const seen = new Set([resolvedTarget]);
  const found = [];
  const unauthorized = [];
  let frontier = [resolvedTarget];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth += 1) {
    const next = [];
    for (const file of frontier) {
      const text = fs.readFileSync(file, 'utf8');
      for (const token of findImportTokens(text)) {
        const resolved = resolveImport(token, file);
        if (seen.has(resolved) || !isImportableFile(resolved)) continue;
        seen.add(resolved);
        const canonical = canonicalPath(resolved);
        if (!isInside(folder, canonical) && !isApproved(canonical)) {
          unauthorized.push(canonical);
          continue;
        }
        found.push(resolved);
        next.push(resolved);
      }
    }
    frontier = next;
  }
  return { imports: found, unauthorized };
}
