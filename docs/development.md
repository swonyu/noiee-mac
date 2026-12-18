# Follow a reply through Noiee

Two replies can have the same text and different outcomes. A model can send the last word and close the stream without confirming that it finished. Noiee keeps the words. It marks that reply as an error.

## Reproduce it without a model

Use Node.js 22.13 or newer from the repository root. The [fixture](../tests/fixture.mjs) starts the chat service and a fake model on temporary loopback ports. Each test gets a fresh directory and removes it afterward. You can leave the Mac app closed. No package install is needed.

Run `npm test` for the full suite. To see the saved text and count completion requests yourself, paste this into a shell such as zsh or Bash.

```sh
node <<'JS'
import test from 'node:test'
import { fixture } from './tests/fixture.mjs'

for (const mode of ['ok', 'incomplete-open', 'pending', 'failure']) {
  test(mode, async t => {
    const { start, until, post, upstream } = await fixture(t, mode)
    const runId = await start()
    if (mode === 'pending') {
      await until(runId, value => value.run.content.length > 0)
      await post({ action: 'stop', runId })
    }
    const { status, content } = await until(runId)
    const count = upstream.requests.filter(r => r.method === 'POST').length
    console.log(mode, status, JSON.stringify(content), count)
  })
}
JS
```

Look for these four lines among the test results. Each line gives the fixture mode, saved status, reply and number of completion requests.

```text
ok complete "A paper kite needs a tail for stability." 1
incomplete-open error "A paper kite needs a tail for stability." 1
pending stopped "A paper kite" 1
failure error "" 1
```

The second server sends `[DONE]` and keeps the connection open. The [stream reader](../app/completion-stream.mjs) stops waiting at that marker and checks the finish reason. Here it’s missing. The third server pauses after twelve characters so you can stop the run. The fourth returns HTTP 503 before sending any text.

## Follow one run

1. [The composer](../app/app.js#L2131-L2143) assigns a new `runId`. The [chat client](../app/chat-runs.js) sends JSON actions to `POST /api/chat/runs`. The fixture shows the sequence in [`start()`](../tests/fixture.mjs#L92-L116). The client gets the current generation with `list` and requests a `prepare` ticket tied to the run ID and input digest.
2. [The app saves the draft and outgoing messages](../app/app.js#L2296-L2346) before sending `start`. The [run store](../app/chat-runs.mjs#L622-L731) checks the ticket for a new run and saves `intent` before contacting the model. The same ID and input return the existing run. Different input with that ID is rejected.
3. [The service](../app/server.mjs) checks the [loaded model](../app/local-models.mjs) and prepares the conversation. The [model connection](../app/local-model-http.mjs) allows `GET /api/v1/models` and `POST /v1/chat/completions` at the configured loopback origin. The prompt can include project notes, conversation history and attachments. The app session key stays out of both requests.
4. [The run store](../app/chat-runs.mjs#L793-L867) saves progress as text arrives. The window follows updates at `GET /api/chat/runs/{runId}/events`. For a valid text reply, the model’s `stop` finish reason means `complete`. A token limit gives `length`. Choosing **Stop** sends the `stop` action and keeps the partial reply with status `stopped`.

If the response to `start` gets lost, the app reads that ID before deciding what to show. A saved run still marked pending when the service restarts appears as [`unconfirmed`](../app/chat-runs.mjs#L474-L494). Check the saved text first. [**Retry**](../app/app.js#L1222-L1257) copies the previous user message and its attachments into a new turn. It starts a new answer.

## Check the right process

- **The window won’t open.** [The launcher](../App.swift#L25-L63) starts [the service](../app/launch.mjs) on `127.0.0.1:48371`. Check that this port is free and the Node executable recorded by [the build](../build.sh) still exists. A plain browser request to that address gets HTTP 403. Only the app window receives the [launch session](../app/session.js).
- **The model list is empty.** Leave port 48371 for the app. [Set the model origin](../README.md#send-a-message) when launching Noiee. Use `http://127.0.0.1` with the model server’s explicit port and no trailing slash. A redirect or ambiguous model ID makes the inventory unavailable.
- **A reply appears but won’t save.** WebKit keeps [chat snapshots](../app/chat-storage.js) and [image bytes](../app/attachment-storage.js) in separate IndexedDB databases. The Node process can read its bundled app files and read and write its private run folder. The launcher requires that folder to belong to the current user, resolve without symlinks and have mode `0700`. Run files use `0600`. Check ownership and permissions before changing anything. [Export the history](../README.md#local-data-and-permissions) before attempting repairs.

The [tests](../tests/chat.test.mjs) also cover a dropped connection, competing starts, repeated stops, reopening a saved reply under Node’s permission rules and refusing an unsafe directory. They exercise the service. The native file picker, WebKit and a real model need separate checks on a Mac.
