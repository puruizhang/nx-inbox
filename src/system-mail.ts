import { createTransport } from "nodemailer";
import type { SmtpTransport } from "./providers.js";

export type SystemSmtpConfig = {
  host: string;
  port: number;
  user?: string;
  pass?: string;
  from: string;
};

export function readSystemSmtpConfig(
  env: NodeJS.ProcessEnv = process.env,
): SystemSmtpConfig | null {
  const host = (env.SMTP_HOST ?? "").trim();
  const from = (env.SMTP_FROM ?? "").trim();
  if (!host || !from) return null;
  const port = Number(env.SMTP_PORT ?? 587) || 587;
  const user = (env.SMTP_USER ?? "").trim() || undefined;
  const pass = env.SMTP_PASS || undefined;
  return { host, port, user, pass, from };
}

type SystemTransportFactory = (config: SystemSmtpConfig) => SmtpTransport;

let transportFactoryOverride: SystemTransportFactory | null = null;

export function setSystemTransportFactory(
  factory: SystemTransportFactory | null,
): void {
  transportFactoryOverride = factory;
}

function systemTransport(config: SystemSmtpConfig): SmtpTransport {
  if (transportFactoryOverride) return transportFactoryOverride(config);
  const transporter = createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    auth:
      config.user && config.pass
        ? { user: config.user, pass: config.pass }
        : undefined,
  });
  return async (mail) => {
    const info = await transporter.sendMail({
      from: mail.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
    });
    return { providerMessageId: info.messageId };
  };
}

export async function deliverSystemMail(
  to: string,
  subject: string,
  text: string,
): Promise<boolean> {
  const config = readSystemSmtpConfig();
  if (!config) return false;
  const transport = systemTransport(config);
  await transport({ from: config.from, to: [to], cc: [], bcc: [], subject, text });
  return true;
}
