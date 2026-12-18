// Outgoing mail for email sign-in codes.
//
// Codes are sent through the Brevo transactional API. The API
// key comes from the server configuration and is never returned
// to a client or written to a log. When no key and sender are
// configured, sending reports unavailable and the caller answers
// 503: sign-in codes fail closed rather than pretending a code
// is on its way.
//
// The capture path is a local test delivery. When it is set,
// mail is appended to that file as JSON lines and no network
// call is made, so a test can read the exact code a user would
// receive. A real deployment never sets it.

import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import type { Config } from "./config.js";

const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";
const SEND_TIMEOUT_MS = 10_000;

export class MailUnavailableError extends Error {
  constructor() {
    super("Email delivery is not available.");
  }
}

export function mailConfigured(config: Config): boolean {
  return (
    config.mailCapturePath.length > 0 ||
    (config.mailFrom.length > 0 && (config.brevoApiKey.length > 0 || config.mailHelperCommand.length > 0))
  );
}

function codeEmail(code: string): { subject: string; text: string; html: string } {
  const line = `Your Rovlo sign-in code is ${code}. It expires in 10 minutes.`;
  return {
    subject: "Your Rovlo sign-in code",
    text: line,
    html: `<p>${line}</p>`,
  };
}

async function postToBrevo(config: Config, email: string, code: string): Promise<number> {
  const content = codeEmail(code);
  const response = await fetch(BREVO_SEND_URL, {
    method: "POST",
    headers: {
      "api-key": config.brevoApiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      sender: { name: "Rovlo", email: config.mailFrom },
      to: [{ email }],
      subject: content.subject,
      textContent: content.text,
      htmlContent: content.html,
    }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  // The response body is not read into any log or error: it can
  // echo request details, and the status alone decides the retry.
  await response.text().catch(() => "");
  return response.status;
}

// Sends through the configured local helper: one JSON message
// on stdin, exit code 0 means the provider accepted it. The
// helper holds the provider credential, so this process never
// sees it. Helper output is discarded unread beyond the exit
// code, for the same reason the API response body is.
function sendViaHelper(config: Config, email: string, code: string): Promise<boolean> {
  const content = codeEmail(code);
  const parts = config.mailHelperCommand.split(/\s+/).filter((part) => part.length > 0);
  const [program, ...args] = parts;
  return new Promise((resolve) => {
    if (!program) {
      resolve(false);
      return;
    }
    const child = spawn(program, args, { stdio: ["pipe", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill(), SEND_TIMEOUT_MS);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode === 0);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({
        to: email,
        subject: content.subject,
        text: content.text,
        html: content.html,
        from_email: config.mailFrom,
        from_name: "Rovlo",
      }),
    );
  });
}

// Sends one sign-in code. A server-side failure from the mail
// provider is retried once; a refused request is not, because
// repeating it would meet the same refusal. Any final failure
// raises MailUnavailableError so the caller can answer 503 and
// release the code for a fresh request.
export async function sendSignInCode(config: Config, email: string, code: string): Promise<void> {
  if (config.mailCapturePath.length > 0) {
    appendFileSync(config.mailCapturePath, `${JSON.stringify({ email, code })}\n`);
    return;
  }
  if (config.mailFrom.length === 0 || (config.brevoApiKey.length === 0 && config.mailHelperCommand.length === 0)) {
    throw new MailUnavailableError();
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (config.mailHelperCommand.length > 0) {
        if (await sendViaHelper(config, email, code)) return;
        continue;
      }
      const status = await postToBrevo(config, email, code);
      if (status >= 200 && status < 300) return;
      if (status < 500) break;
    } catch {
      // A network failure or timeout takes the same single retry
      // as a provider server error.
    }
  }
  throw new MailUnavailableError();
}
