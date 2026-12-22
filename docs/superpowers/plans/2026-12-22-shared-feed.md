# Shared Feed Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop polling only when the last reader leaves, including disconnects.

**Architecture:** Keep per-channel typed entries inside `startNode`. Track sockets, authorized outbound sockets and verified peer IDs independently. Replay only local outbound demand after reverse verification.

**Tech Stack:** Node 24, ws, node:test.

## Global Constraints

Temporary data and synthetic feeds only. Preserve protocol, `handleSensitivePeer`, `localFeeds`, private channels and rate limits. No commits or pushes.

---

### Task 1: Ownership and polling

- [x] In `src/access.test.js` use `startNodeWith`, `login`, `frame` and `waitFor` with two readers. After one leaves require a new batch, then check a stable source count after final close. Resolve old news and stock promises after resubscription; require only the current result.
```js
await waitFor(b, m => m.type === 'feed-news' && Number(m.item.title) > before, 'next batch');
assert.equal(calls, stopped);
```
- [x] Run `node --test --test-name-pattern='shared feed' src/access.test.js` and confirm missing updates or stale frames.
- [x] Replace `addFeed` and `removeFeed` in `src/node.js` with `updateFeed(m, ws, gateway)` shared by relay callbacks, browser requests and close. Match forwarded frames by type and topic. Use these entry invariants in both polling branches:
```js
const entry = {channel, feedType, topic, readers:new Set(), outbound:new Set(), peers:new Set()};
if (feedState.get(channel)?.get(key) !== entry) continue;
```
- [x] Repeat focused tests and check final release, duplicate ACKs, channel and type isolation.

### Task 2: Peer lifecycle

- [x] In `src/access.test.js` use loopback WebSocket servers as trusted neighbors. Check surviving delivery, explicit and implicit release, outbound edges, mixed permission and replay after replacement. Run the same focused command before wiring reconnect; expect missing replay.
```js
assert.deepEqual(sent.map(m => m.kind), ['feed-subscribe','feed-unsubscribe']);
```
- [x] In `src/node.js` release only current sockets in `retry` and `unregister`. In `beginSync` replay each authorized entry directly to the restored peer using a fresh ID, never re-originating peer demand.
```js
if (entry.outbound.size) sendDirectPeer({id}, feedFrame(entry, 'feed-subscribe'));
```
- [x] Verify focused tests, `env -i PATH="$PATH" TMPDIR="$TMPDIR" node --test --test-reporter=dot --test-concurrency=3 "src/**/*.test.js"`, repeat with `STORAGE_PASSPHRASE=test-only`, run `node scripts/browser-chat.mjs` and `git diff --check`. Review and record evidence in `.superpowers/sdd/progress.md`.
