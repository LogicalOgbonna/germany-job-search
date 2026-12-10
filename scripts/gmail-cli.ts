import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MailAuthError, readToken, toRawMail } from "../src/lib/mail/gmail";
import {
  accountPaths,
  buildMessage,
  parseAddresses,
  replyFields,
  sendAccessToken,
  sendRaw,
} from "../src/lib/mail/gmail-send";

// Gmail access for any Claude or Codex session. Reading uses the read-only token JobDesk
// holds (gmail.readonly: it cannot send, delete or label mail). `send` alone uses a separate
// send-only token (gmail.send: it cannot read), made with `pnpm mail:connect --send`.
// Run through the `gmail` skill wrapper, which starts it inside the JobDesk repo.

const api = "https://gmail.googleapis.com/gmail/v1/users/me";
const usage = `gmail <command> [options]

  whoami                         Connected address and mailbox size
  search "<gmail query>" [-n 20] Messages matching Gmail search syntax, newest first
  read <messageId>               One message: headers, attachments, full text
  thread <threadId|messageId>    Whole conversation, oldest first, quoted replies trimmed
  attachments <messageId> [--dir DIR]
                                 Save the message's attachments (default: a temp folder)
  labels                         Your Gmail labels, for label:"..." queries
  send --to ADDR --subject S --body TEXT | --body-file PATH
       [--cc ADDR] [--bcc ADDR] [--from ALIAS] [--reply <messageId>] [--dry-run]
                                 Send a plain-text email from this account; it lands in
                                 its Sent folder. --to/--cc/--bcc repeat or take commas.
                                 --from takes a verified send-as address of the account.
                                 --reply threads it under that message and answers its
                                 sender (To and Subject default from it). --dry-run shows
                                 the message and sends nothing.

Options: --account NAME (another connected Google account, e.g. ournigeria),
         --json (machine output), --full (keep quoted replies in thread),
         --max-chars N (body length cap, default 20000 for read, 4000 per thread message)`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    n: { type: "string", short: "n" },
    json: { type: "boolean" },
    full: { type: "boolean" },
    dir: { type: "string" },
    "max-chars": { type: "string" },
    help: { type: "boolean", short: "h" },
    account: { type: "string" },
    to: { type: "string", multiple: true },
    cc: { type: "string", multiple: true },
    bcc: { type: "string", multiple: true },
    from: { type: "string" },
    subject: { type: "string" },
    body: { type: "string" },
    "body-file": { type: "string" },
    reply: { type: "string" },
    "dry-run": { type: "boolean" },
  },
});
const connectHint = (send = false) =>
  `In the JobDesk repo run: pnpm mail:connect${send ? " --send" : ""}${flags.account ? ` --account ${flags.account}` : ""}`;
// Set in main(): where this account's send-only token lives.
let sendPath = "";

const when = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin",
  weekday: "short",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const berlin = (date: Date) => `${when.format(date)} Berlin`;
const entities = (text: string) =>
  text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

let session: { access: string; email: string; connectedAt: string } | null =
  null;
async function connect() {
  if (session) return session;
  const token = await readToken();
  if (!token)
    throw new MailAuthError(`Gmail is not connected. ${connectHint()}`);
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret)
    throw new MailAuthError(
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing from the JobDesk .env",
    );
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const body: any = await response.json().catch(() => ({}));
  if (!response.ok || typeof body?.access_token !== "string")
    throw new MailAuthError(
      `Google refused the stored Gmail token (${response.status} ${body?.error ?? ""}). ${connectHint()}`,
    );
  session = {
    access: body.access_token,
    email: token.email,
    connectedAt: token.connectedAt,
  };
  return session;
}

class NotFound extends Error {}
async function get(path: string): Promise<any> {
  const { access } = await connect();
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${api}${path}`, {
      headers: { Authorization: `Bearer ${access}` },
      signal: AbortSignal.timeout(20000),
    });
    if (response.ok) return response.json();
    if (response.status === 404) throw new NotFound(`Not found: ${path}`);
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= 3) {
      const body: any = await response.json().catch(() => null);
      throw new Error(
        `Gmail answered ${response.status}${body?.error?.message ? `: ${body.error.message}` : ""}`,
      );
    }
    await new Promise((done) => setTimeout(done, 1000 * 2 ** attempt));
  }
}

// At most `limit` requests in flight, results in input order.
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await run(items[index]);
      }
    }),
  );
  return out;
}

const header = (message: any, name: string) =>
  String(
    (message?.payload?.headers ?? []).find(
      (h: any) => String(h?.name).toLowerCase() === name.toLowerCase(),
    )?.value ?? "",
  );

type Attachment = {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId: string;
};
function attachmentsOf(payload: any): Attachment[] {
  const found: Attachment[] = [];
  const walk = (part: any) => {
    if (!part) return;
    if (part.filename && part.body?.attachmentId)
      found.push({
        filename: String(part.filename),
        mimeType: String(part.mimeType ?? ""),
        size: Number(part.body.size) || 0,
        attachmentId: String(part.body.attachmentId),
      });
    for (const child of Array.isArray(part.parts) ? part.parts : [])
      walk(child);
  };
  walk(payload);
  return found;
}

function summary(message: any, email: string) {
  const raw = toRawMail(message, email);
  const labels: string[] = Array.isArray(message.labelIds)
    ? message.labelIds
    : [];
  return {
    id: raw.gmailId,
    threadId: raw.threadId,
    date: raw.receivedAt.toISOString(),
    from: raw.fromName
      ? `${raw.fromName} <${raw.fromAddress}>`
      : raw.fromAddress,
    to: header(message, "to"),
    subject: raw.subject,
    unread: labels.includes("UNREAD"),
    labels,
    snippet: entities(String(message.snippet ?? "")),
    raw,
  };
}

// Replies quote the whole earlier conversation; keep only the new text.
function trimQuoted(text: string) {
  const marker = text.search(
    /^(?:On .{4,200}wrote:|Am .{4,200}schrieb.{0,200}:|-{2,}\s*(?:Original Message|Ursprüngliche Nachricht)\s*-{2,}|From: .+\nSent: .+)$/im,
  );
  const kept = marker > 0 ? text.slice(0, marker) : text;
  return kept
    .split("\n")
    .filter((line) => !line.startsWith(">"))
    .join("\n")
    .trim();
}
const cap = (text: string, max: number) =>
  text.length > max
    ? `${text.slice(0, max)}\n[... ${text.length - max} more characters; use --max-chars to see more]`
    : text;
const limit = (fallback: number) => {
  const value = Number(flags.n ?? fallback);
  return Number.isFinite(value) && value > 0 ? Math.min(value, 500) : fallback;
};
const maxChars = (fallback: number) => {
  const value = Number(flags["max-chars"] ?? fallback);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));

async function whoami() {
  const { email, connectedAt } = await connect();
  const profile = await get("/profile");
  const sender = await readToken(sendPath);
  const info = {
    email,
    connectedAt,
    messagesTotal: profile.messagesTotal,
    threadsTotal: profile.threadsTotal,
    scope: "gmail.readonly",
    sendsAs: sender?.email ?? null,
  };
  if (flags.json) return print(info);
  console.log(
    `${email} (read-only), connected ${connectedAt}\n${profile.messagesTotal} messages in ${profile.threadsTotal} threads\n${
      sender
        ? `Sending: connected as ${sender.email} (send-only), ${sender.connectedAt}`
        : `Sending: not connected (${connectHint(true)})`
    }`,
  );
}

type Alias = { address: string; name: string; primary: boolean; ok: boolean };
async function sendAs(): Promise<Alias[]> {
  const data = await get("/settings/sendAs");
  return (data.sendAs ?? []).map((a: any) => ({
    address: String(a.sendAsEmail ?? "").toLowerCase(),
    name: String(a.displayName ?? ""),
    primary: a.isPrimary === true,
    // The primary address has no verification status; an alias needs "accepted".
    ok: a.isPrimary === true || a.verificationStatus === "accepted",
  }));
}

async function send() {
  // A dry run sends nothing, so it can preview from the read token before the send sign-in.
  const sender =
    (await readToken(sendPath)) ??
    (flags["dry-run"] ? await readToken() : null);
  if (!sender)
    throw new Error(
      `This account is not connected for sending. ${connectHint(true)}`,
    );
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret)
    throw new Error(
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing from the JobDesk .env",
    );
  // Read access to the same mailbox checks the From alias, reads a message replied to,
  // and confirms the sent copy.
  const reader = await readToken();
  const readable = reader?.email === sender.email;
  const aliases = readable ? await sendAs() : null;
  const needRead = (why: string) =>
    new Error(`${why} needs read access to ${sender.email}. ${connectHint()}`);

  let reply: ReturnType<typeof replyFields> | undefined;
  let threadId: string | undefined;
  let repliedTo: string[] = [];
  if (flags.reply) {
    if (!readable) throw needRead("--reply");
    const names = [
      "Subject",
      "Message-ID",
      "References",
      "From",
      "Reply-To",
      "To",
      "Cc",
    ];
    const original = await get(
      `/messages/${encodeURIComponent(flags.reply)}?format=metadata&${names.map((n) => `metadataHeaders=${n}`).join("&")}`,
    );
    const value = (name: string) => header(original, name);
    reply = replyFields(
      {
        subject: value("Subject"),
        messageId: value("Message-ID"),
        references: value("References"),
        from: value("From"),
        replyTo: value("Reply-To"),
        to: value("To"),
        cc: value("Cc"),
      },
      [sender.email, ...(aliases ?? []).map((a) => a.address)],
    );
    threadId = String(original.threadId);
    repliedTo =
      `${value("To")}, ${value("Cc")}`
        .toLowerCase()
        .match(/[^\s<>,"]+@[^\s<>,"]+/g) ?? [];
  }

  // From: --from, else the alias the replied-to message was sent to, else the account itself.
  const from = (
    flags.from ??
    aliases?.find((a) => a.ok && !a.primary && repliedTo.includes(a.address))
      ?.address ??
    sender.email
  )
    .trim()
    .toLowerCase();
  const alias = aliases?.find((a) => a.address === from);
  if (from !== sender.email) {
    if (!aliases) throw needRead(`Checking that ${from} is a send-as address`);
    if (!alias?.ok)
      throw new Error(
        `${from} is not a verified send-as address of ${sender.email}, so Gmail would send from ${sender.email} instead. Its send-as addresses: ${aliases
          .filter((a) => a.ok)
          .map((a) => a.address)
          .join(", ")}.`,
      );
  }

  if (flags.body !== undefined && flags["body-file"])
    throw new Error("Give --body or --body-file, not both.");
  const body = flags["body-file"]
    ? await readFile(
        resolve(process.env.CALLER_CWD ?? process.cwd(), flags["body-file"]),
        "utf8",
      )
    : (flags.body ?? "");
  const to = flags.to ? parseAddresses(flags.to) : (reply?.to ?? []);
  const cc = parseAddresses(flags.cc);
  const bcc = parseAddresses(flags.bcc);
  const subject = flags.subject ?? reply?.subject ?? "";
  const message = {
    from,
    fromName: alias?.name || undefined,
    to,
    cc,
    bcc,
    subject,
    body,
    inReplyTo: reply?.inReplyTo,
    references: reply?.references,
  };
  const raw = buildMessage(message);
  const shownFrom = message.fromName ? `${message.fromName} <${from}>` : from;
  const preview = [
    `Account: ${sender.email}`,
    `From: ${shownFrom}`,
    `To: ${to.join(", ")}`,
    ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []),
    ...(bcc.length ? [`Bcc: ${bcc.join(", ")}`] : []),
    `Subject: ${subject.trim()}`,
    ...(threadId ? [`Reply in thread ${threadId}`] : []),
    "",
    body.replace(/\r\n?/g, "\n").trimEnd(),
  ].join("\n");
  if (flags["dry-run"]) {
    if (flags.json) return print({ sent: false, ...message, threadId });
    return console.log(
      `Not sent (dry run). This is the message:\n\n${preview}`,
    );
  }

  const sent = await sendRaw({
    accessToken: await sendAccessToken({
      token: sender,
      clientId,
      clientSecret,
      account: flags.account,
    }),
    raw,
    threadId,
    account: flags.account,
  });
  // The message is out; a failed check below must not read as a failed send.
  let check = "";
  if (readable)
    try {
      const copy = await get(
        `/messages/${encodeURIComponent(sent.id)}?format=metadata&metadataHeaders=From`,
      );
      const inSent = (copy.labelIds ?? []).includes("SENT");
      const shown = header(copy, "From");
      check = `${inSent ? "In the Sent folder" : "Not labelled Sent"}, as ${shown}`;
      if (!shown.toLowerCase().includes(from))
        check += ` (Gmail replaced ${from})`;
    } catch (error) {
      check = `Sent, but the copy could not be checked: ${error instanceof Error ? error.message : error}`;
    }
  if (flags.json)
    return print({
      sent: true,
      id: sent.id,
      threadId: sent.threadId,
      from,
      to,
      check,
    });
  console.log(
    `Sent from ${shownFrom} to ${to.join(", ")}\nid ${sent.id}  thread ${sent.threadId}${check ? `\n${check}` : ""}`,
  );
}

async function search(query: string) {
  const { email } = await connect();
  const wanted = limit(20);
  const ids: { id: string }[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      q: query,
      maxResults: String(Math.min(100, wanted - ids.length)),
    });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await get(`/messages?${params}`);
    ids.push(...(data.messages ?? []));
    pageToken =
      typeof data.nextPageToken === "string" ? data.nextPageToken : "";
  } while (pageToken && ids.length < wanted);
  const metadata = ["From", "To", "Subject", "Date"]
    .map((name) => `metadataHeaders=${name}`)
    .join("&");
  const rows = await mapLimit(ids, 5, async ({ id }) =>
    summary(
      await get(
        `/messages/${encodeURIComponent(id)}?format=metadata&${metadata}`,
      ),
      email,
    ),
  );
  if (flags.json) return print(rows.map(({ raw, ...row }) => row));
  if (!rows.length) return console.log(`No messages match: ${query}`);
  console.log(`${rows.length} message(s) for: ${query}\n`);
  for (const row of rows)
    console.log(
      `${row.unread ? "* " : ""}${berlin(new Date(row.date))}\n  From: ${row.from}\n  Subject: ${row.subject || "(no subject)"}\n  ${row.snippet}\n  id ${row.id}  thread ${row.threadId}\n`,
    );
}

async function read(id: string) {
  const { email } = await connect();
  const message = await get(`/messages/${encodeURIComponent(id)}?format=full`);
  const row = summary(message, email);
  const files = attachmentsOf(message.payload);
  const body = cap(row.raw.bodyText, maxChars(20000));
  if (flags.json)
    return print({
      ...row,
      raw: undefined,
      cc: header(message, "cc"),
      attachments: files.map(({ attachmentId, ...file }) => file),
      hasCalendarInvite: row.raw.calendar !== undefined,
      body,
    });
  const cc = header(message, "cc");
  const lines = [
    `Date: ${berlin(new Date(row.date))}`,
    `From: ${row.from}`,
    `To: ${row.to}`,
  ];
  if (cc) lines.push(`Cc: ${cc}`);
  lines.push(
    `Subject: ${row.subject || "(no subject)"}`,
    `Labels: ${row.labels.join(", ")}`,
  );
  if (files.length)
    lines.push(
      `Attachments: ${files.map((f) => `${f.filename} (${Math.ceil(f.size / 1024)} kB)`).join(", ")}`,
    );
  if (row.raw.calendar !== undefined) lines.push("Calendar invite: yes");
  lines.push(
    `id ${row.id}  thread ${row.threadId}`,
    "",
    body || "(no text body)",
  );
  console.log(lines.join("\n"));
}

async function thread(id: string) {
  const { email } = await connect();
  let data: any;
  try {
    data = await get(`/threads/${encodeURIComponent(id)}?format=full`);
  } catch (error) {
    if (!(error instanceof NotFound)) throw error;
    const message = await get(
      `/messages/${encodeURIComponent(id)}?format=minimal`,
    );
    data = await get(
      `/threads/${encodeURIComponent(message.threadId)}?format=full`,
    );
  }
  const per = maxChars(4000);
  const messages = (data.messages ?? []).map((message: any) => {
    const row = summary(message, email);
    const text = flags.full ? row.raw.bodyText : trimQuoted(row.raw.bodyText);
    return {
      ...row,
      raw: undefined,
      attachments: attachmentsOf(message.payload).map((file) => file.filename),
      body: cap(text, per),
    };
  });
  if (flags.json) return print({ threadId: data.id, messages });
  console.log(
    `Thread ${data.id}: ${messages.length} message(s), "${messages[0]?.subject ?? ""}"\n`,
  );
  for (const [index, m] of messages.entries())
    console.log(
      `--- ${index + 1}/${messages.length}  ${berlin(new Date(m.date))}\nFrom: ${m.from}\nTo: ${m.to}${m.attachments.length ? `\nAttachments: ${m.attachments.join(", ")}` : ""}\nid ${m.id}\n\n${m.body || "(no text body)"}\n`,
    );
}

async function attachments(id: string) {
  const message = await get(`/messages/${encodeURIComponent(id)}?format=full`);
  const files = attachmentsOf(message.payload);
  if (!files.length) return console.log("This message has no attachments.");
  // A relative --dir means relative to where the skill was called from, not the repo.
  const dir = flags.dir
    ? resolve(process.env.CALLER_CWD ?? process.cwd(), flags.dir)
    : join(tmpdir(), "gmail-attachments", id);
  await mkdir(dir, { recursive: true });
  const saved: string[] = [];
  for (const file of files) {
    const data = await get(
      `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(file.attachmentId)}`,
    );
    const name =
      basename(file.filename).replace(/[^\w.\- ()]+/g, "_") || "attachment";
    const path = join(dir, name);
    await writeFile(path, Buffer.from(String(data.data ?? ""), "base64url"), {
      mode: 0o600,
    });
    saved.push(path);
  }
  if (flags.json) return print(saved);
  console.log(`Saved ${saved.length} file(s):\n${saved.join("\n")}`);
}

async function labels() {
  const data = await get("/labels");
  const list = (data.labels ?? [])
    .map((label: any) => ({ name: String(label.name), type: label.type }))
    .sort((a: any, b: any) => a.name.localeCompare(b.name));
  if (flags.json) return print(list);
  console.log(
    list
      .map(
        (l: any) => `${l.type === "system" ? "system" : "user  "}  ${l.name}`,
      )
      .join("\n"),
  );
}

async function main() {
  const paths = accountPaths(flags.account, join(process.cwd(), ".data"));
  if (flags.account) process.env.GMAIL_TOKEN_PATH = paths.read;
  sendPath = flags.account
    ? paths.send
    : (process.env.GMAIL_SEND_TOKEN_PATH ?? paths.send);
  const [command, ...rest] = positionals;
  const arg = rest.join(" ").trim();
  if (flags.help || !command) return console.log(usage);
  const needs = (what: string) => {
    if (!arg) throw new Error(`${command} needs ${what}.\n\n${usage}`);
    return arg;
  };
  switch (command) {
    case "whoami":
      return whoami();
    case "search":
      return search(needs("a Gmail query, e.g. from:elsa newer_than:7d"));
    case "read":
      return read(needs("a message id from search"));
    case "thread":
      return thread(needs("a thread or message id"));
    case "attachments":
      return attachments(needs("a message id"));
    case "labels":
      return labels();
    case "send":
      return send();
    default:
      throw new Error(`Unknown command "${command}".\n\n${usage}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
