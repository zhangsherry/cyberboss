const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");

const { DeferredSystemReplyStore } = require("../src/core/deferred-system-reply-store");

test("deferred replies remain queued until their replay is acknowledged", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cyberboss-deferred-replies-"));
  try {
    const filePath = path.join(dir, "deferred-system-replies.json");
    const store = new DeferredSystemReplyStore({ filePath });
    store.enqueue({
      id: "reply-1",
      accountId: "account-1",
      senderId: "user-1",
      threadId: "thread-1",
      text: "稍后补发",
      kind: "plain_reply",
    });

    assert.equal(store.listForSender("account-1", "user-1").length, 1);
    assert.equal(new DeferredSystemReplyStore({ filePath }).listForSender("account-1", "user-1").length, 1);

    store.acknowledge(["reply-1"]);
    assert.deepEqual(store.listForSender("account-1", "user-1"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
