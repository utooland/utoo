const SOURCE_URL_DIRECTIVE_RE = /^[ \t]*\/\/[#@][ \t]+sourceURL=\S+[ \t]*$/u;

const hasTrailingSourceUrlDirective = (code: string): boolean => {
  const lines = code.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.trim()) {
      continue;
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
  const safeId = filename.replace(/[\r\n]+/g, "");
  if (!safeId) {
    return code;
  }
  return `${code}\n//# sourceURL=${safeId}`;
};
