// Simple turns and older servers still return the original JSON response.
export async function readChatReply(response, requestId, display) {
  if (!response.headers.get("content-type")?.startsWith("application/x-ndjson")) return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const event = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (event.requestId !== requestId || typeof event.message !== "string") throw new Error("Invalid chat response");
        if (event.type === "final") return event;
        if (event.type !== "snapshot") throw new Error("Unknown chat response");
        display(event.message);
      }
      if (done) throw new Error("Incomplete chat response");
    }
  } finally {
    reader.releaseLock();
  }
}
