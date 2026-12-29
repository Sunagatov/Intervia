import test from "node:test";
import assert from "node:assert/strict";
import { identify, Writer } from "../src/transport.ts";

function boardAt(revision) {
  return {
    revision,
    rows: [],
    prefs: {},
    vocab: {},
    catalogue: [],
    proposals: [],
  };
}

test("only the latest unsent preferences are stored, in order around edits", async (t) => {
  const posts = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path === "/api/session") return Response.json({ csrf: "test" });
    const body = JSON.parse(options.body);
    posts.push(body);
    return Response.json(
      body.commands[0].action === "prefs"
        ? { revision: body.revision + 1, prefs: body.commands[0].fields }
        : boardAt(body.revision + 1),
    );
  });
  await identify();
  const writer = new Writer(5, () => {}, assert.fail);
  writer.preferences({ query: "stale" });
  writer.preferences({ query: "first" });
  const saved = writer.send([{ action: "edit" }]);
  writer.preferences({ query: "last", theme: "light" });
  writer.preferences({ query: "last", theme: "dark" });
  const next = writer.send([{ action: "order" }]);
  assert.equal(await saved, true);
  assert.equal(await next, true);
  assert.deepEqual(
    posts.map((p) => p.revision),
    [5, 6, 7, 8],
  );
  assert.deepEqual(
    posts.map((p) => p.commands[0]),
    [
      { action: "prefs", fields: { query: "first" } },
      { action: "edit" },
      { action: "prefs", fields: { query: "last", theme: "dark" } },
      { action: "order" },
    ],
  );
  assert.equal(writer.pending, false);
});

test("an interrupted preference save retries its original ID and payload", async (t) => {
  const posts = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path === "/api/session") return Response.json({ csrf: "test" });
    posts.push(JSON.parse(options.body));
    if (posts.length === 1)
      return new Response(null, {
        status: 503,
        headers: { "Retry-After": "5" },
      });
    return Response.json(boardAt(posts.at(-1).revision + 1));
  });
  await identify();
  const failed = Promise.withResolvers();
  const writer = new Writer(0, () => {}, failed.resolve);
  writer.preferences({ query: "old" });
  assert.equal(await failed.promise, 503);
  assert.equal(writer.retryAfter, 5);
  writer.preferences({ query: "new" });
  const done = writer.send([{ action: "edit" }]);
  writer.retry();
  assert.equal(await done, true);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(posts[1].commands[0].fields.query, "old");
  assert.equal(posts[2].commands[0].fields.query, "new");
  assert.equal(writer.pending, false);
});

test("a revision conflict or expired session releases callers and blocks stale writes", async (t) => {
  let status;
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (path) => {
    if (path === "/api/session") return Response.json({ csrf: "test" });
    attempts++;
    return new Response(null, { status });
  });
  await identify();
  for (status of [401, 403, 409]) {
    const failed = Promise.withResolvers();
    const writer = new Writer(4, assert.fail, failed.resolve);
    const first = writer.send([{ action: "edit" }], assert.fail);
    const second = writer.send([{ action: "delete" }], assert.fail);
    assert.equal(await failed.promise, status);
    assert.equal(writer.pending, false);
    assert.equal(writer.blocked, true);
    assert.deepEqual(await Promise.all([first, second]), [false, false]);
    writer.preferences({ theme: "dark" });
    writer.retry();
    assert.equal(await writer.send([{ action: "edit" }]), false);
    assert.equal(writer.pending, false);
  }
  assert.equal(attempts, 3);
});

test("a rejected command leaves subsequent valid writes on the same revision", async (t) => {
  const revisions = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path === "/api/session") return Response.json({ csrf: "test" });
    revisions.push(JSON.parse(options.body).revision);
    return revisions.length === 1
      ? new Response(null, { status: 422 })
      : Response.json(boardAt(7));
  });
  await identify();
  const errors = [];
  const writer = new Writer(
    6,
    () => {},
    (s) => errors.push(s),
  );
  const bad = writer.send([{ action: "edit" }]);
  const good = writer.send([{ action: "edit" }]);
  assert.deepEqual(await Promise.all([bad, good]), [false, true]);
  assert.deepEqual(revisions, [6, 6]);
  assert.deepEqual(errors, [422]);
  assert.equal(writer.blocked, false);
});

test("a rate-limited save preserves its request ID, revision and queued edits", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path === "/api/session") return Response.json({ csrf: "test" });
    bodies.push(options.body);
    if (bodies.length === 1)
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": "11" },
      });
    return Response.json(boardAt(JSON.parse(options.body).revision + 1));
  });
  await identify();
  const failure = Promise.withResolvers();
  const writer = new Writer(9, () => {}, failure.resolve);
  const first = writer.send([{ action: "edit", id: "before" }]);
  assert.equal(await failure.promise, 429);
  assert.equal(writer.retryAfter, 11);
  assert.equal(writer.pending, true);
  const later = writer.send([{ action: "edit", id: "after" }]);
  assert.equal(bodies.length, 1);
  writer.retry();
  assert.deepEqual(await Promise.all([first, later]), [true, true]);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(JSON.parse(bodies[2]).revision, 10);
  assert.equal(writer.pending, false);
});

test("a pre-hide session check cannot reveal the board after a tab resumes", async (t) => {
  const { watchSession } = await import("../src/transport.ts");
  const classes = new Set();
  globalThis.document = Object.assign(new EventTarget(), {
    hidden: false,
    documentElement: {
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
      },
    },
  });
  globalThis.window = new EventTarget();
  let stop;
  t.after(() => {
    stop?.();
    delete globalThis.document;
    delete globalThis.window;
  });
  const session = { authenticated: true, identity: "same" };
  const before = Promise.withResolvers();
  const after = Promise.withResolvers();
  const responses = [Response.json(session), before.promise, after.promise];
  t.mock.method(globalThis, "fetch", async () => responses.shift());
  await identify();
  stop = watchSession();
  window.dispatchEvent(new Event("focus"));
  for (const hidden of [true, false]) {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  }
  before.resolve(Response.json(session));
  await new Promise(setImmediate);
  assert.ok(classes.has("checking-session"));
  assert.equal(responses.length, 0);
  after.resolve(Response.json(session));
  await new Promise(setImmediate);
  assert.ok(!classes.has("checking-session"));
});

test("a malformed success never acknowledges an edit or advances queued writes", async (t) => {
  const board = boardAt(8);
  for (const partial of [
    null,
    {},
    { revision: 8, prefs: {} },
    { ...board, revision: 9 },
    { ...board, rows: null },
  ]) {
    const posts = [];
    const mock = t.mock.method(globalThis, "fetch", async (path, options) => {
      if (path === "/api/session") return Response.json({ csrf: "test" });
      posts.push(options.body);
      return Response.json(
        posts.length === 1
          ? partial
          : { ...board, revision: JSON.parse(options.body).revision + 1 },
      );
    });
    await identify();
    const failed = Promise.withResolvers();
    const updates = [];
    const writer = new Writer(
      7,
      (response) => updates.push(response),
      failed.resolve,
    );
    const first = writer.send([{ action: "edit" }]);
    const second = writer.send([{ action: "order" }]);
    assert.equal(await Promise.race([failed.promise, first]), 500);
    assert.deepEqual(updates, []);
    assert.equal(posts.length, 1);
    writer.retry();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(posts[0], posts[1]);
    assert.equal(JSON.parse(posts[2]).revision, 8);
    mock.mock.restore();
  }
});
