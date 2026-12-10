import "dotenv/config";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  consentUrl,
  exchangeCode,
  readToken,
  writeToken,
} from "../src/lib/mail/gmail";
import {
  accountPaths,
  exchangeSendCode,
  sendConsentUrl,
} from "../src/lib/mail/gmail-send";

// pnpm mail:connect                       read-only access for JobDesk and the gmail CLI
// pnpm mail:connect --account ournigeria  read-only access to another Google account
// pnpm mail:connect --send [--account x]  a separate send-only sign-in, for `gmail send`
const { values: flags } = parseArgs({
  options: { send: { type: "boolean" }, account: { type: "string" } },
});
const paths = accountPaths(flags.account, join(process.cwd(), ".data"));
const readPath = flags.account
  ? paths.read
  : (process.env.GMAIL_TOKEN_PATH ?? paths.read);
const target = flags.send
  ? flags.account
    ? paths.send
    : (process.env.GMAIL_SEND_TOKEN_PATH ?? paths.send)
  : readPath;
const access = flags.send ? "send-only" : "read-only";

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error(
    "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env (a Google Cloud OAuth client of type Desktop app), then run npm run mail:connect again.",
  );
  process.exit(1);
}

const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(16).toString("base64url");
const server = createServer();
let answered = false;

function finish(code: number, line: string) {
  clearTimeout(timer);
  server.close();
  server.closeAllConnections();
  (code ? console.error : console.log)(line);
  process.exitCode = code;
}
const timer = setTimeout(
  () =>
    finish(
      1,
      "No answer from Google within 5 minutes. Run npm run mail:connect again.",
    ),
  300000,
);
const reply = (response: ServerResponse, status: number, text: string) =>
  new Promise<void>((done) =>
    response
      .writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        Connection: "close",
      })
      .end(text, done),
  );

server.on("error", (error) => finish(1, error.message));
server.listen(0, "127.0.0.1", () => {
  const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = (flags.send ? sendConsentUrl : consentUrl)({
    clientId,
    redirectUri,
    state,
    challenge,
  });
  console.log(
    `Opening Google sign-in. If no browser opens, visit this address:\n${url}`,
  );
  execFile("open", [url], () => {});
  server.on("request", async (request, response) => {
    const params = new URL(request.url ?? "/", redirectUri).searchParams;
    // Browsers also ask for a favicon; only Google's redirect counts as the one answer.
    if (answered || !(params.has("code") || params.has("error"))) {
      response.writeHead(404, { Connection: "close" }).end();
      return;
    }
    answered = true;
    try {
      if (params.get("state") !== state)
        throw new Error("The answer did not belong to this sign-in.");
      const code = params.get("code");
      if (!code)
        throw new Error(
          `Google sign-in was not completed (${params.get("error")}).`,
        );
      const exchange = flags.send ? exchangeSendCode : exchangeCode;
      const token = await exchange({
        code,
        verifier,
        redirectUri,
        clientId,
        clientSecret,
      });
      // Read and send tokens of one account must be the same mailbox, or `gmail send`
      // would check aliases and replies against the wrong one.
      const other = await readToken(flags.send ? readPath : paths.send);
      if (other && other.email !== token.email)
        throw new Error(
          `you signed in as ${token.email}, but this account's ${flags.send ? "read" : "send"} access is ${other.email}. Sign in as ${other.email}, or use another --account name. Nothing was stored.`,
        );
      await writeToken(token, target);
      await reply(
        response,
        200,
        flags.send
          ? `The gmail CLI can now send mail as ${token.email} (send-only). You can close this tab.`
          : "Jobdesk can now read your Gmail (read-only). You can close this tab.",
      );
      finish(0, `Connected ${token.email} (${access}), token at ${target}`);
    } catch (error) {
      await reply(
        response,
        400,
        "Gmail was not connected. The terminal shows the reason.",
      );
      finish(
        1,
        `Gmail was not connected: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  });
});
