import { join } from "node:path";
import type { StoredToken } from "./gmail";

// Sending, kept apart from the read-only client in gmail.ts. A send token is its own sign-in
// with only these scopes: gmail.send cannot read, search, delete or label mail, and the read
// tokens cannot send. Only the gmail CLI (scripts/gmail-cli.ts) uses this; the JobDesk app
// never sends.
export const sendScope = "https://www.googleapis.com/auth/gmail.send";
const emailScope = "https://www.googleapis.com/auth/userinfo.email";
const authEndpoint = "https://accounts.google.com/o/oauth2/v2/auth";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const api = "https://gmail.googleapis.com/gmail/v1/users/me";

// Token files per account: no name is the main account, a name is another Google account
// connected with `pnpm mail:connect --account <name>`.
export function accountPaths(account: string | undefined, dataDir: string) {
  if (account === undefined)
    return {
      read: join(dataDir, "gmail-token.json"),
      send: join(dataDir, "gmail-send-token.json"),
    };
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(account))
    throw new Error(
      `"${account}" is not an account name: use lower-case letters, digits and dashes, e.g. ournigeria.`,
    );
  return {
    read: join(dataDir, `gmail-token-${account}.json`),
    send: join(dataDir, `gmail-send-token-${account}.json`),
  };
}

export function sendConsentUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
}): string {
  return `${authEndpoint}?${new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    // openid email: gmail.send cannot read the profile, so the id token names the account.
    scope: `openid email ${sendScope}`,
    access_type: "offline",
    prompt: "consent",
    state: input.state,
    code_challenge: input.challenge,
    code_challenge_method: "S256",
  })}`;
}

async function tokenRequest(
  fetcher: typeof fetch,
  params: Record<string, string>,
): Promise<any> {
  const response = await fetcher(tokenEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20000),
    redirect: "error",
    cache: "no-store",
  });
  const body: any = await response.json().catch(() => null);
  if (!response.ok || typeof body?.access_token !== "string")
    throw new Error(
      `Google sign-in returned HTTP ${response.status}${body?.error ? `: ${body.error_description ?? body.error}` : ""}`,
    );
  return body;
}

// Second half of the send sign-in. Throws, storing nothing, for anything wider than send-only.
export async function exchangeSendCode(input: {
  code: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof fetch;
}): Promise<StoredToken> {
  const granted = await tokenRequest(input.fetch ?? fetch, {
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: input.verifier,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    client_secret: input.clientSecret,
  });
  const scopes = new Set(
    String(granted.scope ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((scope) => (scope === "email" ? emailScope : scope)),
  );
  const wanted = ["openid", emailScope, sendScope];
  if (scopes.size !== wanted.length || !wanted.every((s) => scopes.has(s)))
    throw new Error(
      `Google granted "${[...scopes].join(" ")}" instead of send-only Gmail access. Nothing was stored.`,
    );
  if (typeof granted.refresh_token !== "string" || !granted.refresh_token)
    throw new Error("Google returned no refresh token. Nothing was stored.");
  // The id token came straight from Google's token endpoint over TLS, so its claims are read
  // without checking the signature (OpenID Connect Core 3.1.3.7).
  let claims: any = null;
  try {
    claims = JSON.parse(
      Buffer.from(String(granted.id_token).split(".")[1], "base64url").toString(
        "utf8",
      ),
    );
  } catch {
    claims = null;
  }
  if (
    !claims ||
    claims.aud !== input.clientId ||
    !["accounts.google.com", "https://accounts.google.com"].includes(
      claims.iss,
    ) ||
    typeof claims.email !== "string" ||
    claims.email_verified !== true
  )
    throw new Error(
      "Google did not confirm the account's email address. Nothing was stored.",
    );
  return {
    refreshToken: granted.refresh_token,
    email: claims.email.toLowerCase(),
    connectedAt: new Date().toISOString(),
  };
}

// A fresh access token for a stored send token.
export async function sendAccessToken(input: {
  token: StoredToken;
  clientId: string;
  clientSecret: string;
  account?: string;
  fetch?: typeof fetch;
}): Promise<string> {
  try {
    return (
      await tokenRequest(input.fetch ?? fetch, {
        grant_type: "refresh_token",
        refresh_token: input.token.refreshToken,
        client_id: input.clientId,
        client_secret: input.clientSecret,
      })
    ).access_token;
  } catch (error) {
    throw new Error(
      `Google refused the stored send token for ${input.token.email} (${error instanceof Error ? error.message : error}). ${reconnect(input.account)}`,
    );
  }
}
const reconnect = (account?: string) =>
  `In the JobDesk repo run: pnpm mail:connect --send${account ? ` --account ${account}` : ""}`;

const addressPattern =
  /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
// Bare addresses only, so nothing but an address can reach a header.
export function parseAddresses(value: string | string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of [value ?? []].flat().flatMap((v) => v.split(","))) {
    const address = part.trim();
    if (!address) continue;
    if (!addressPattern.test(address))
      throw new Error(
        `"${address}" is not an email address. Use bare addresses such as name@example.com, comma separated.`,
      );
    if (seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    out.push(address);
  }
  return out;
}

// Addresses inside a From/To/Reply-To header, display names (quoted or not) skipped.
function headerAddresses(value: string): string[] {
  return (
    value
      .replace(/"(?:[^"\\]|\\.)*"/g, " ")
      .match(
        /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
      ) ?? []
  );
}

// Subject, threading headers and recipient for a reply to `original` (its header values).
// `own` holds the sender's addresses, so a reply to your own sent mail goes to its recipients.
export function replyFields(
  original: {
    subject: string;
    messageId: string;
    references: string;
    from: string;
    replyTo: string;
    to: string;
    cc: string;
  },
  own: string[],
) {
  const mine = new Set(own.map((a) => a.toLowerCase()));
  const subject = original.subject.trim();
  const messageId = original.messageId.trim();
  let to = headerAddresses(original.replyTo || original.from);
  if (to.every((a) => mine.has(a.toLowerCase())))
    to = headerAddresses(`${original.to}, ${original.cc}`).filter(
      (a) => !mine.has(a.toLowerCase()),
    );
  return {
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`.trim(),
    inReplyTo: messageId || undefined,
    references:
      [original.references.trim(), messageId].filter(Boolean).join(" ") ||
      undefined,
    to: parseAddresses(to),
  };
}

const ascii = (text: string) => /^[\x20-\x7e]*$/.test(text);
// RFC 2047 encoded words of at most 36 bytes each, never splitting a character.
function encodedWords(text: string): string[] {
  const words: string[] = [];
  let chunk = "";
  for (const char of text) {
    if (Buffer.byteLength(chunk + char) > 36) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map(
    (word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`,
  );
}
// "Name: value", folded at spaces so lines stay within 78 characters where possible.
function fold(name: string, value: string): string {
  const lines: string[] = [];
  let line = `${name}:`;
  for (const word of value.split(" ")) {
    if (line.length + 1 + word.length > 78 && line.trim() !== `${name}:`) {
      lines.push(line);
      line = "";
    }
    line += ` ${word}`;
  }
  lines.push(line);
  return lines.join("\r\n");
}
function textHeader(name: string, value: string): string {
  return ascii(value)
    ? fold(name, value)
    : `${name}: ${encodedWords(value).join("\r\n ")}`;
}
function mailbox(address: string, name?: string): string {
  if (!name) return fold("From", address);
  if (ascii(name))
    return fold("From", `"${name.replace(/[\\"]/g, "\\$&")}" <${address}>`);
  return `From: ${encodedWords(name).join("\r\n ")}\r\n <${address}>`;
}

// A plain-text UTF-8 message in RFC 5322 form with CRLF line ends. Gmail adds Date and
// Message-ID, and keeps Bcc out of what the other recipients see.
export function buildMessage(input: {
  from: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}): string {
  const cc = input.cc ?? [];
  const bcc = input.bcc ?? [];
  for (const value of [
    input.from,
    input.fromName ?? "",
    input.subject,
    input.inReplyTo ?? "",
    input.references ?? "",
    ...input.to,
    ...cc,
    ...bcc,
  ])
    if (/[\r\n]/.test(value))
      throw new Error(
        "A header value contains a line break. Nothing was sent.",
      );
  parseAddresses([input.from, ...input.to, ...cc, ...bcc]);
  if (!input.to.length)
    throw new Error("The message needs at least one recipient in To.");
  if (!input.subject.trim()) throw new Error("The message needs a subject.");
  if (!input.body.trim()) throw new Error("The message needs a body.");
  const headers = [mailbox(input.from, input.fromName?.trim())];
  headers.push(fold("To", input.to.join(", ")));
  if (cc.length) headers.push(fold("Cc", cc.join(", ")));
  if (bcc.length) headers.push(fold("Bcc", bcc.join(", ")));
  headers.push(textHeader("Subject", input.subject.trim()));
  if (input.inReplyTo) headers.push(fold("In-Reply-To", input.inReplyTo));
  if (input.references) headers.push(fold("References", input.references));
  headers.push(
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  );
  const body = Buffer.from(input.body.replace(/\r?\n/g, "\r\n"), "utf8")
    .toString("base64")
    .match(/.{1,76}/g)!
    .join("\r\n");
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

// One users.messages.send call. Never retried: a retry after an unclear failure could send
// the message twice.
export async function sendRaw(input: {
  accessToken: string;
  raw: string;
  threadId?: string;
  account?: string;
  fetch?: typeof fetch;
}): Promise<{ id: string; threadId: string; labelIds?: string[] }> {
  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(`${api}/messages/send`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        raw: Buffer.from(input.raw, "utf8").toString("base64url"),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      }),
      signal: AbortSignal.timeout(30000),
      redirect: "error",
      cache: "no-store",
    });
  } catch (error) {
    throw new Error(
      `Gmail did not answer (${error instanceof Error ? error.message : error}). The message may have been sent: check the Sent folder before sending it again.`,
    );
  }
  const body: any = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = `HTTP ${response.status}${body?.error?.message ? `: ${body.error.message}` : ""}`;
    if (response.status === 401)
      throw new Error(
        `Google refused the send token (${detail}). ${reconnect(input.account)}`,
      );
    throw new Error(
      response.status >= 500
        ? `Gmail failed (${detail}). The message was probably not sent: check the Sent folder before sending it again.`
        : `Gmail refused the message (${detail}). It was not sent.`,
    );
  }
  if (typeof body?.id !== "string")
    throw new Error(
      "Gmail answered without a message id. Check the Sent folder before sending again.",
    );
  return {
    id: body.id,
    threadId: String(body.threadId ?? ""),
    ...(Array.isArray(body.labelIds) ? { labelIds: body.labelIds } : {}),
  };
}
