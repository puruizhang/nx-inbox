export type ConfigGuardIssue = {
  line: number;
  message: string;
};

export type ConfigGuardResult = {
  ok: boolean;
  issues: ConfigGuardIssue[];
};

const SECRET_KEY_PATTERN = /(pass(word)?|secret|token|api[_-]?key|credentials)/i;
const QUOTA_KEY_PATTERN = /^\s*hourly_limit\s*:/i;
const QUOTA_ENV_PATTERN = /^\s*hourly_limit_env\s*:/i;

function isAllowedSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/^[\w.-]*_env\b/i.test(trimmed)) return true;
  if (/^[A-Z][A-Z0-9_.]*$/.test(trimmed)) return true;
  if (/^replace-me/i.test(trimmed)) return true;
  return false;
}

function stripInlineComment(value: string): string {
  const hashIndex = value.indexOf(" #");
  return hashIndex >= 0 ? value.slice(0, hashIndex) : value;
}

export function validateConfigText(text: string): ConfigGuardResult {
  const issues: ConfigGuardIssue[] = [];
  const lines = text.split(/\r?\n/);
  let sawVersion = false;
  lines.forEach((rawLine, index) => {
    const lineNumber = index + 1;
    const line = stripInlineComment(rawLine);
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    if (/^\s*version:\s*1\s*$/.test(line)) {
      sawVersion = true;
      return;
    }
    if (QUOTA_KEY_PATTERN.test(line)) {
      issues.push({
        line: lineNumber,
        message:
          "配置文件不能直写小时限额；配额只来自环境变量 NX_INBOX_SEND_HOURLY_LIMIT",
      });
      return;
    }
    if (QUOTA_ENV_PATTERN.test(line)) return;
    const colon = line.indexOf(":");
    if (colon <= 0) return;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (SECRET_KEY_PATTERN.test(key)) {
      if (!isAllowedSecretValue(value)) {
        issues.push({
          line: lineNumber,
          message: `机密类配置「${key}」的值必须是空、环境变量引用或 replace-me 占位，不能写明文`,
        });
      }
    }
  });
  if (!sawVersion) {
    issues.push({ line: 0, message: "配置文件必须包含 version: 1" });
  }
  return { ok: issues.length === 0, issues };
}

export function configFilePath(): string | null {
  const path = process.env.NX_INBOX_CONFIG;
  return path ? path : null;
}

export async function guardConfigFileAtStartup(): Promise<void> {
  const path = configFilePath();
  if (!path) return;
  const { readFile } = await import("node:fs/promises");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  const result = validateConfigText(text);
  if (result.ok) return;
  const detail = result.issues
    .map((issue) => (issue.line > 0 ? `第 ${issue.line} 行：${issue.message}` : issue.message))
    .join("；");
  throw new Error(`NX_INBOX_CONFIG 配置守卫拒绝启动：${detail}`);
}
