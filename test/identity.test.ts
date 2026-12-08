import assert from "node:assert/strict";
import { test } from "node:test";
import { honestClient } from "../src/streamer/discord-output.ts";

test("the streaming account does not pose as the official client", async (t) => {
  const sent: Headers[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers));
    return new Response('{"url":"wss://example"}', { headers: { "content-type": "application/json" } });
  });
  const client = honestClient();
  const { api } = client as unknown as {
    api: { gateway: { get(o: { auth: boolean }): Promise<{ url: string }> } };
  };
  assert.equal((await api.gateway.get({ auth: false })).url, "wss://example");
  assert.deepEqual([...sent[0]!.keys()], ["user-agent"]);
  assert.match(sent[0]!.get("user-agent")!, /^discord-media-streamer/);
  const identity = JSON.stringify(client.options.ws!.properties);
  assert.doesNotMatch(identity, /Discord Client|Chrome|Windows NT/);
  client.destroy();
});
