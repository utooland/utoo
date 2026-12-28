export const appendSourceUrl = (code: string, filename: string): string => {
  if (!filename || /\/\/[#@]\s*sourceURL\s*=/u.test(code)) {
    return code;
  }
  const safeId = filename.replace(/[\r\n]+/g, "");
  if (!safeId) {
    return code;
  }
  return `${code}\n//# sourceURL=${safeId}`;
};
