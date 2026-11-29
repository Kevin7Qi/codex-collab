import { expect, test } from "bun:test";
import { startFakeServer } from "./server";

test("logs each batched peer reply after a settings notice", async () => {
  const events: object[] = [];
  const server = startFakeServer(event => events.push(event));
  const incoming = (text: string) => ({
    type: "text",
    text: `<cross-session-message from-name="codex(workspace)">${text}</cross-session-message>`,
  });
  try {
    const response = await fetch(new URL("/v1/messages", server.url), {
      method: "POST",
      body: JSON.stringify({
        model: "fixture",
        messages: [{ role: "user", content: [
          incoming("Note: sandbox: and approval: are fixed when a conversation starts."),
          incoming("FIXTURE_TOPIC_ALPHA_NEXT_OK"),
          incoming("FIXTURE_TOPIC_BETA_FIRST_OK"),
        ] }],
      }),
    });
    expect(response.status).toBe(200);
    expect(events).toMatchObject([
      { api: "messages", marker: "FIXTURE_TOPIC_ALPHA_NEXT_OK" },
      { api: "messages", marker: "FIXTURE_TOPIC_BETA_FIRST_OK" },
    ]);
  } finally {
    await server.stop(true);
  }
});
