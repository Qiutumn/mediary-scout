// Keep codes and URLs out of title searches, messages and choice labels.
const codeName = /(?:提取码|访问码|密码|pwd|passcode|password)/i;
const code = new RegExp(`(?:^|\\s)${codeName.source}\\s*[:：=]?\\s*([a-z0-9]{1,32})(?=\\s|$)`, "i");
const secret = new RegExp(`(?:${codeName.source}|cookie|token)(?:\\s*[:：=]\\s*|\\s+|(?=[a-z0-9]{4,32}\\b))\\S+`, "gi");
const link = /(?:[a-z][a-z0-9+.-]*:\/\/|(?:^|\s)(?:[a-z0-9-]+\.)+[a-z]{2,}\/|magnet:\?)\S*/gi;

export function extractShareCode(option: string) {
  const match = code.exec(option);
  return { part: match ? option.replace(match[0], "").trim() : option, password: match?.[1] };
}

export function stripSensitiveText(value: string) {
  return value.replace(link, "").replace(secret, "").trim();
}

export function displayName(value: string): string {
  return stripSensitiveText(value).replace(/[\r\n\t\u202a-\u202e\u2066-\u2069]/g, " ").slice(0, 90) || "未命名";
}
