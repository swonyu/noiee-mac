# Noiee for Mac

Noiee is a macOS chat app for a model running on your own computer. Organize conversations by project, pin the ones you use often and attach text files or images. Replies stream into the conversation. You can stop a reply and keep the part you received.

The app opens offline. Read history, edit drafts or export a backup without a model running. Connect a model when you want to send a message.

[Follow a reply through Noiee](docs/development.md) to see why two identical answers can finish with different statuses and what **Stop** and **Retry** do.

## Test streaming offline

Run this from the repository root with Node.js 22.13 or newer. The [test server](tests/fixture.mjs#L23-L59) streams a sample reply over loopback. No npm packages, model downloads or app build are required.

~~~sh
node --test tests/*.test.mjs
~~~

The [streaming tests](tests/chat.test.mjs#L63-L125) check that stopping a reply keeps the partial text. They also count requests to confirm that [the chat service](app/chat-runs.mjs#L772-L867) sends a completion only once, even if the model server fails or the stream ends early.

## Build and open

On macOS 14 or newer with the Xcode command line tools and Node.js 22.13 or newer, run

~~~sh
sh build.sh
open build/Noiee.app
~~~

The build makes a local app for your Mac and records the path to your installed Node executable inside it. Rebuild if you move or update that executable. Keep the generated app in the ignored build directory.

## Send a message

1. Load a model in LM Studio with at least 8,192 context tokens. Start its local HTTP server on the loopback address. Choose a server you trust with the messages and files you send.
2. Quit any open Noiee window. Launch from the project directory with the port your model server uses. The example uses port 49001.
3. Open **Settings**, refresh the model list and choose a loaded model. Type a message and press Return. Shift and Return insert a new line.

~~~sh
NOIEE_MODEL_ORIGIN=http://127.0.0.1:49001 ./build/Noiee.app/Contents/MacOS/Noiee
~~~

The endpoint setting applies to this launch. Noiee accepts an explicit HTTP origin on 127.0.0.1 with a port. The server must support LM Studio model inventory at GET /api/v1/models and streaming replies at POST /v1/chat/completions. Noiee sends no API keys, follows no redirects and has no cloud fallback. It never starts, loads or unloads a model.

Use **Context** for a project name, notes and a reference file. Attach up to four text files or PNG and JPEG images to a message. Images require a vision model. Deep reasoning requires support from the selected model and at least 16,384 context tokens. For a long conversation, enter /compact on its own to request a summary. Review the summary before applying it. Original messages remain in the history.

## Local data and permissions

The launcher runs a small Node service on 127.0.0.1 port 48371. Noiee requires this port to be free. A new session key protects the chat API each time the app opens. The WebKit view has no command execution or computer control bridge. The app uses the system file picker for attachments and backup import.

WebKit stores chats, drafts, settings and cached attachments locally. A separate folder named **Noiee Local Chat** in your account’s Application Support directory holds run records, including submitted text and replies. These records support recovery after an interrupted response. Deleting a conversation can leave run records and cached images on disk. Files and exported JSON are unencrypted. Protect them as you would the original messages.

Choose **Settings** and **Export chat history** to make a backup. Keep all parts of a multipart backup together. Use **Import chat history** to merge conversations and skip exact duplicates.

## Source and credits

This edition adapts the original Noiee chat interface, model selection, response streaming, local storage and context handling. The macOS launcher and server focus on chat. Project automation, account integrations and computer control are outside this edition. The tests use temporary data and a synthetic loopback server. They do not need access to a model or to your chat history.

See [third-party notices](THIRD-PARTY-NOTICES.txt) for the Goose, OpenCode and Jan adaptations, source references and applicable license texts.
