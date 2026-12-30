// The one place that says where a line ends, so rule line numbers mean the same everywhere.

/** Each line with its own ending. A line ends at LF or CRLF; a lone CR is part of the line. */
export function splitLinesWithEol(text) {
  return [...text.matchAll(/([^\n]*?)(\r?\n)|([^\n]+)$/g)]
    .map((match) => ({ text: match[1] ?? match[3], eol: match[2] ?? '' }));
}

export function splitLines(text) {
  return splitLinesWithEol(text).map((entry) => entry.text);
}
