import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readToken, writeToken } from "../src/lib/mail/gmail";
import {
  accountPaths,
  buildMessage,
  exchangeSendCode,
  parseAddresses,
  replyFields,
  sendConsentUrl,
  sendRaw,
  sendScope,
} from "../src/lib/mail/gmail-send";

type Call = { url: URL; method: string; headers: Headers; body: string };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
function fake(route: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: any, init: any = {}) => {
    assert.ok(init.signal instanceof AbortSignal, "every request can time out");
    const call = {
      url: new URL(String(input)),
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: String(init.body ?? ""),
    };
    calls.push(call);
    return route(call);
  }) as typeof fetch;
  return { calls, fetcher };
}
const idToken = (claims: object) =>
  [
    Buffer.from('{"alg":"RS256"}').toString("base64url"),
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "signature",
  ].join(".");
// Splits a built message into its header lines (unfolded) and decoded body.
function parse(raw: string) {
  const [head, body] = raw.split("\r\n\r\n");
  const headers = head
    .replace(/\r\n /g, " ")
    .split("\r\n")
    .map((line) => [
      line.slice(0, line.indexOf(":")),
      line.slice(line.indexOf(":") + 2),
    ]);
  return {
    head,
    headers,
    get: (name: string) => headers.find(([key]) => key === name)?.[1],
    body: Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8"),
    bodyLines: body.split("\r\n"),
  };
}
// Decodes RFC 2047 words; whitespace between two adjacent words is not text.
const words = (value: string) =>
  value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, data) =>
      Buffer.from(data, "base64").toString("utf8"),
    );

test("account names map to their own read and send token files", () => {
  assert.deepEqual(accountPaths(undefined, "/repo/.data"), {
    read: "/repo/.data/gmail-token.json",
    send: "/repo/.data/gmail-send-token.json",
  });
  assert.deepEqual(accountPaths("ournigeria", "/repo/.data"), {
    read: "/repo/.data/gmail-token-ournigeria.json",
    send: "/repo/.data/gmail-send-token-ournigeria.json",
  });
  for (const bad of ["../x", "Our Nigeria", "a/b", "", "-x"])
    assert.throws(() => accountPaths(bad, "/repo/.data"), /account name/);
});

test("token files round trip at an explicit path with mode 0600", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gmail-send-"));
  try {
    const path = join(dir, "gmail-send-token-x.json");
    const token = {
      refreshToken: "refresh-1",
      email: "ournigeria001@gmail.com",
      connectedAt: "2026-12-10T00:00:00.000Z",
    };
    await writeToken(token, path);
    assert.deepEqual(await readToken(path), token);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal(await readToken(join(dir, "missing.json")), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the send consent URL asks only to send mail and to know the address", () => {
  const url = new URL(
    sendConsentUrl({
      clientId: "test-client",
      redirectUri: "http://127.0.0.1:51234",
      state: "state-1",
      challenge: "challenge-1",
    }),
  );
  assert.equal(sendScope, "https://www.googleapis.com/auth/gmail.send");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: "test-client",
    redirect_uri: "http://127.0.0.1:51234",
    response_type: "code",
    scope: `openid email ${sendScope}`,
    access_type: "offline",
    prompt: "consent",
    state: "state-1",
    code_challenge: "challenge-1",
    code_challenge_method: "S256",
  });
});

test("exchangeSendCode keeps a send-only grant and reads the address from the id token", async () => {
  const input = {
    code: "code-1",
    verifier: "verifier-1",
    redirectUri: "http://127.0.0.1:51234",
    clientId: "test-client",
    clientSecret: "test-secret",
  };
  const granted = `${sendScope} https://www.googleapis.com/auth/userinfo.email openid`;
  const claims = {
    iss: "https://accounts.google.com",
    aud: "test-client",
    email: "OurNigeria001@gmail.com",
    email_verified: true,
  };
  const google = (extra: object = {}) =>
    fake(() =>
      json({
        access_token: "access-1",
        expires_in: 3599,
        scope: granted,
        refresh_token: "refresh-1",
        id_token: idToken(claims),
        ...extra,
      }),
    );
  const ok = google();
  const stored = await exchangeSendCode({ ...input, fetch: ok.fetcher });
  assert.equal(stored.refreshToken, "refresh-1");
  assert.equal(stored.email, "ournigeria001@gmail.com");
  assert.ok(!Number.isNaN(Date.parse(stored.connectedAt)));
  assert.equal(ok.calls.length, 1, "only the token endpoint is called");
  assert.equal(ok.calls[0].url.host, "oauth2.googleapis.com");
  assert.deepEqual(Object.fromEntries(new URLSearchParams(ok.calls[0].body)), {
    grant_type: "authorization_code",
    code: "code-1",
    code_verifier: "verifier-1",
    redirect_uri: "http://127.0.0.1:51234",
    client_id: "test-client",
    client_secret: "test-secret",
  });
  for (const scope of [
    `${granted} https://www.googleapis.com/auth/gmail.readonly`,
    `${granted} https://mail.google.com/`,
    "https://www.googleapis.com/auth/userinfo.email openid",
    "",
    undefined,
  ])
    await assert.rejects(
      exchangeSendCode({ ...input, fetch: google({ scope }).fetcher }),
      /send-only/,
    );
  await assert.rejects(
    exchangeSendCode({
      ...input,
      fetch: google({ refresh_token: undefined }).fetcher,
    }),
    /refresh token/,
  );
  for (const bad of [
    { ...claims, email_verified: false },
    { ...claims, aud: "someone-else" },
    { ...claims, email: undefined },
  ])
    await assert.rejects(
      exchangeSendCode({
        ...input,
        fetch: google({ id_token: idToken(bad) }).fetcher,
      }),
      /address/,
    );
  await assert.rejects(
    exchangeSendCode({ ...input, fetch: google({ id_token: "junk" }).fetcher }),
    /address/,
  );
});

test("parseAddresses takes bare addresses, comma separated or repeated", () => {
  assert.deepEqual(parseAddresses(undefined), []);
  assert.deepEqual(parseAddresses(["a@b.com, C.D@e-f.org", " x+y@z.ng "]), [
    "a@b.com",
    "C.D@e-f.org",
    "x+y@z.ng",
  ]);
  assert.deepEqual(parseAddresses("a@b.com,a@b.com"), ["a@b.com"]);
  for (const bad of [
    "nobody",
    "Name <a@b.com>",
    "a@b.com\r\nBcc: evil@x.com",
    "a@b",
    "a@@b.com",
  ])
    assert.throws(() => parseAddresses(bad), /not an email address/);
});

test("buildMessage writes a plain-text UTF-8 message with CRLF lines", () => {
  const raw = buildMessage({
    from: "support@ournigeria.ng",
    fromName: "Support",
    to: ["arinzeogbo@gmail.com", "b@c.org"],
    cc: ["d@e.com"],
    bcc: ["f@g.com"],
    subject: "Checking in",
    body: "Hello,\nline two\n\nOurNigeria",
  });
  const message = parse(raw);
  assert.ok(!/(?<!\r)\n/.test(raw), "every line ends in CRLF");
  assert.deepEqual(
    message.headers.map(([key]) => key),
    [
      "From",
      "To",
      "Cc",
      "Bcc",
      "Subject",
      "MIME-Version",
      "Content-Type",
      "Content-Transfer-Encoding",
    ],
  );
  assert.equal(message.get("From"), '"Support" <support@ournigeria.ng>');
  assert.equal(message.get("To"), "arinzeogbo@gmail.com, b@c.org");
  assert.equal(message.get("Cc"), "d@e.com");
  assert.equal(message.get("Bcc"), "f@g.com");
  assert.equal(message.get("Subject"), "Checking in");
  assert.equal(message.get("Content-Type"), 'text/plain; charset="UTF-8"');
  assert.equal(message.get("Content-Transfer-Encoding"), "base64");
  assert.equal(message.body, "Hello,\r\nline two\r\n\r\nOurNigeria");
  assert.ok(message.bodyLines.every((line) => line.length <= 76));
});

test("buildMessage encodes non-ASCII subjects and names, and folds long ones", () => {
  const subject =
    `Ọ̀rọ̀ about the budget, naira ₦ ${"and more ".repeat(12)}`.trim();
  const message = parse(
    buildMessage({
      from: "support@ournigeria.ng",
      fromName: "Ọ̀rọ̀ Support",
      to: ["a@b.com"],
      subject,
      body: "x",
    }),
  );
  assert.ok(message.head.split("\r\n").every((line) => line.length <= 78));
  assert.equal(words(message.get("Subject")!), subject);
  assert.equal(
    words(message.get("From")!),
    "Ọ̀rọ̀ Support <support@ournigeria.ng>",
  );
  const quoted = parse(
    buildMessage({
      from: "a@b.com",
      fromName: 'Say "hi" \\ there',
      to: ["c@d.com"],
      subject: "s",
      body: "x",
    }),
  );
  assert.equal(quoted.get("From"), '"Say \\"hi\\" \\\\ there" <a@b.com>');
  const bare = parse(
    buildMessage({ from: "a@b.com", to: ["c@d.com"], subject: "s", body: "x" }),
  );
  assert.equal(bare.get("From"), "a@b.com");
});

test("buildMessage adds reply headers and refuses header injection", () => {
  const reply = parse(
    buildMessage({
      from: "support@ournigeria.ng",
      to: ["a@b.com"],
      subject: "Re: Expression of Interest",
      body: "Thanks",
      inReplyTo: "<abc@mail.gmail.com>",
      references: "<root@x.org> <abc@mail.gmail.com>",
    }),
  );
  assert.equal(reply.get("In-Reply-To"), "<abc@mail.gmail.com>");
  assert.equal(reply.get("References"), "<root@x.org> <abc@mail.gmail.com>");
  const base = {
    from: "a@b.com",
    to: ["c@d.com"],
    subject: "s",
    body: "x",
  };
  for (const bad of [
    { subject: "hi\r\nBcc: evil@x.com" },
    { subject: "hi\nX: y" },
    { fromName: "Me\r\nBcc: evil@x.com" },
    { inReplyTo: "<a@b>\r\nBcc: evil@x.com" },
  ])
    assert.throws(() => buildMessage({ ...base, ...bad }), /line break/);
  assert.throws(() => buildMessage({ ...base, to: [] }), /recipient/);
  assert.throws(() => buildMessage({ ...base, subject: " " }), /subject/);
  assert.throws(() => buildMessage({ ...base, body: " \n" }), /body/);
});

test("replyFields threads the reply and answers the right person", () => {
  const original = {
    subject: "Expression of Interest",
    messageId: "<abc@mail.gmail.com>",
    references: "<root@x.org>",
    from: "Ada Obi <ada@ngo.org>",
    replyTo: "",
    to: "support@ournigeria.ng",
    cc: "",
  };
  assert.deepEqual(replyFields(original, ["ournigeria001@gmail.com"]), {
    subject: "Re: Expression of Interest",
    inReplyTo: "<abc@mail.gmail.com>",
    references: "<root@x.org> <abc@mail.gmail.com>",
    to: ["ada@ngo.org"],
  });
  assert.deepEqual(
    replyFields(
      {
        ...original,
        subject: "RE: Hello",
        replyTo: "desk@ngo.org",
        references: "",
      },
      [],
    ),
    {
      subject: "RE: Hello",
      inReplyTo: "<abc@mail.gmail.com>",
      references: "<abc@mail.gmail.com>",
      to: ["desk@ngo.org"],
    },
  );
  // Replying to your own sent message goes to its recipients, not back to you.
  assert.deepEqual(
    replyFields(
      {
        ...original,
        from: "Support <support@ournigeria.ng>",
        to: "ada@ngo.org",
      },
      ["ournigeria001@gmail.com", "support@ournigeria.ng"],
    ).to,
    ["ada@ngo.org"],
  );
  assert.deepEqual(
    replyFields({ ...original, messageId: "" }, []).inReplyTo,
    undefined,
  );
});

test("sendRaw posts the message once and never retries", async () => {
  const ok = fake(() =>
    json({ id: "sent-1", threadId: "thread-1", labelIds: ["SENT"] }),
  );
  const sent = await sendRaw({
    accessToken: "access-1",
    raw: "From: a@b.com\r\n\r\nx",
    threadId: "thread-1",
    fetch: ok.fetcher,
  });
  assert.deepEqual(sent, {
    id: "sent-1",
    threadId: "thread-1",
    labelIds: ["SENT"],
  });
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].method, "POST");
  assert.equal(
    ok.calls[0].url.href,
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
  );
  assert.equal(ok.calls[0].headers.get("authorization"), "Bearer access-1");
  assert.deepEqual(JSON.parse(ok.calls[0].body), {
    raw: Buffer.from("From: a@b.com\r\n\r\nx").toString("base64url"),
    threadId: "thread-1",
  });
  const fresh = fake(() => json({ id: "s", threadId: "t" }));
  await sendRaw({ accessToken: "a", raw: "x", fetch: fresh.fetcher });
  assert.deepEqual(Object.keys(JSON.parse(fresh.calls[0].body)), ["raw"]);

  const down = fake(() => json({ error: { message: "Backend Error" } }, 500));
  await assert.rejects(
    sendRaw({ accessToken: "a", raw: "x", fetch: down.fetcher }),
    /500: Backend Error/,
  );
  assert.equal(down.calls.length, 1, "a failed send is not retried");
  const refused = fake(() =>
    json({ error: { message: "Invalid Credentials" } }, 401),
  );
  await assert.rejects(
    sendRaw({ accessToken: "a", raw: "x", fetch: refused.fetcher }),
    /mail:connect --send/,
  );
  const lost = fake(() => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(
    sendRaw({ accessToken: "a", raw: "x", fetch: lost.fetcher }),
    /may have been sent.*Sent folder/s,
  );
  assert.equal(lost.calls.length, 1);
});
