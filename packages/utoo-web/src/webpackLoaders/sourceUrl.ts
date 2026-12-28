const SOURCE_URL_DIRECTIVE_RE = /^[ \t]*\/\/[#@][ \t]+sourceURL=\S+[ \t]*$/u;

const sanitizeSourceUrl = (filename: string): string => {
  const withoutLineBreaks = filename.replace(/[\r\n\u2028\u2029]+/gu, "");
  if (!withoutLineBreaks.trim()) {
    return "";
  }
  return withoutLineBreaks.replace(/\s/gu, (ch) => encodeURIComponent(ch));
};

const hasTrailingSourceUrlDirective = (code: string): boolean => {
  const lines = code.split(/\r?\n|\u2028|\u2029/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.trim()) {
      continue;
    }
    if (line.includes("*/")) {
      return false;
    }
    if (SOURCE_URL_DIRECTIVE_RE.test(line)) {
      return true;
    }
    if (/^[ \t]*\/\//u.test(line)) {
      continue;
    }
    return false;
  }
  return false;
};

export const appendSourceUrl = (code: string, filename: string): string => {
  if (!filename || hasTrailingSourceUrlDirective(code)) {
    return code;
  }
  const safeId = sanitizeSourceUrl(filename);
  if (!safeId) {
    return code;
  }
  return `${code}\n//# sourceURL=${safeId}`;
};
