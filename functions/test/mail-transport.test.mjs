import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";

import { MailtrapClient } from "mailtrap";

// The package does not export its error class from its entry point.
const { default: MailtrapError } = createRequire(import.meta.url)(
  "mailtrap/dist/lib/MailtrapError.js",
);

// The other suites replace MailtrapClient.prototype.send, so only this one
// exercises the client's real HTTP library. The listener speaks plain HTTP on
// loopback: TLS and the HTTPS agent are not covered.
const token = "test-mailtrap-token";
const mail = {
  from: { name: "Test Sender", email: "sender@example.com" },
  to: [{ email: "recipient@example.com" }],
  headers: { "Reply-To": '"Test Author" <author@example.com>' },
  subject: "Contact form test",
  text: "Hello, world!",
};
const received = [];
const intended = [];
let status;
let base;

const server = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    received.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      contentType: request.headers["content-type"],
      body: Buffer.concat(chunks).toString(),
    });
    response.writeHead(status, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        status === 200
          ? { success: true, message_ids: ["test-message"] }
          : { success: false, errors: ["Unauthorized"] },
      ),
    );
  });
});

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
});

/**
 * Keep the client's own request and move only its origin to the listener.
 * @returns {InstanceType<typeof MailtrapClient>} A client that sends to loopback.
 */
function loopbackClient() {
  const client = new MailtrapClient({ token });
  client.axios.interceptors.request.use((config) => {
    const target = new URL(config.url, config.baseURL);
    intended.push(target.href);
    return {
      ...config,
      baseURL: undefined,
      url: new URL(target.pathname, base).href,
      proxy: false,
    };
  });
  return client;
}

test("sends the message as an authorized JSON POST", async () => {
  status = 200;
  received.length = 0;
  intended.length = 0;

  assert.deepEqual(await loopbackClient().send(mail), {
    success: true,
    message_ids: ["test-message"],
  });

  assert.deepEqual(intended, ["https://send.api.mailtrap.io/api/send"]);
  assert.equal(received.length, 1);
  const [request] = received;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/api/send");
  assert.equal(request.authorization, `Bearer ${token}`);
  assert.match(request.contentType, /^application\/json\b/);
  assert.deepEqual(JSON.parse(request.body), mail);
});

// The function reports a failed delivery only if send() rejects.
test("rejects when the service refuses the request", async () => {
  status = 401;

  await assert.rejects(loopbackClient().send(mail), (error) => {
    assert.ok(error instanceof MailtrapError);
    assert.equal(error.message, "Unauthorized");
    return true;
  });
});
