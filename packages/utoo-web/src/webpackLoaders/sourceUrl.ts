import jsTokens from "js-tokens";

const SOURCE_URL_PREFIX = /^\/\/[#@]\ssourceURL=/u;

const sanitizeSourceUrl = (filename: string): string => {
  const withoutLineBreaks = filename.replace(/[\r\n\u2028\u2029]+/gu, "");
  if (!withoutLineBreaks.trim()) {
    return "";
  }
  return withoutLineBreaks.replace(/\s/gu, (ch) => encodeURIComponent(ch));
};

const hasSourceUrlDirective = (code: string): boolean => {
  if (!code.includes("sourceURL=")) return false;

  // Directives may follow code or precede the closing line of Module.wrap().
  // V8 uses the last matching line comment, even if its value clears the URL.
  let hasUrl = false;
  for (const { type, value } of jsTokens(code)) {
    if (type !== "SingleLineComment") continue;
    const prefix = SOURCE_URL_PREFIX.exec(value);
    if (prefix) {
      hasUrl = /^\S+$/u.test(value.slice(prefix[0].length).trim());
    }
  }
  return hasUrl;
};

export const appendSourceUrl = (code: string, filename: string): string => {
  if (!filename || hasSourceUrlDirective(code)) {
    return code;
  }
  const safeId = sanitizeSourceUrl(filename);
  if (!safeId) {
    return code;
  }
  return `${code}\n//# sourceURL=${safeId}`;
};
