# VoiceCaptions

Live captions for each person in a Discord voice call, labeled by who's speaking, with no bot in the channel.

```
Vesktop (Discord web voice code)
  └─ VoiceCaptions plugin (renderer)
       taps each person's MediaStream from MediaEngineStore → 16 kHz PCM, gated on speech
  └─ native.ts (Electron main process)
       forwards audio tagged with the Discord user ID over TCP 127.0.0.1:7317
helper/server.mjs (Node)
  └─ Deepgram (cloud) or sherpa-onnx (local), one stream per person
  └─ captions come back with the same user ID → overlay in Discord
```

## Requirements and limits

- **Vesktop only** (or Discord in a browser with a Vencord build). The official desktop app plays voice through native code, so the per-person audio streams don't exist there. The plugin does nothing on it.
- People you've muted for yourself aren't captioned, because Discord stops sending you their audio.
- Go Live (screen share) audio isn't captioned.
- Client mods break Discord's Terms of Service. The plugin depends on Discord internals, so a Discord update can break it.
- Tell people in the call that you're captioning them. With Deepgram, their voices are sent to Deepgram's servers.

## 1. Run the helper

Needs Node 20 or newer.

```bash
cd helper
npm install
```

**Deepgram** (most accurate; uses your sign-up credit):

```bash
DEEPGRAM_API_KEY=your_key node server.mjs --engine deepgram
```

Add `--language multi` for mixed languages, or a code such as `--language es`.

**sherpa-onnx** (fully local, free):

```bash
./download-model.sh
node server.mjs --engine sherpa
```

The default model is English only. Other streaming models are listed at
<https://k2-fsa.github.io/sherpa/onnx/pretrained_models/online-transducer/index.html>.
Pass a downloaded one with `--model models/<folder>`.

**Useful options:**
- `--transcript call.txt` appends every final line, labeled by name, to a file.
- `--port 7317` changes the port. Set the same port in the plugin settings.
- `--threads 4` gives sherpa more CPU if captions lag with many speakers.

**Test without Discord.** In a second terminal, play WAV files as fake speakers who talk at the same time:

```bash
M=models/sherpa-onnx-streaming-zipformer-en-2023-06-26/test_wavs
node test-client.mjs $M/0.wav $M/1.wav
```

## 2. Install the plugin in Vesktop

**Prebuilt (easiest):** download `vencord-with-voicecaptions` from the latest release, or from the latest successful run on the Actions tab. Unzip it and skip to "Then point Vesktop at your build" below.

**From source:** user plugins have to be built into Vencord.

```bash
git clone https://github.com/Vendicated/Vencord
cd Vencord
pnpm install --frozen-lockfile
```

```bash
mkdir -p src/userplugins
cp -r /path/to/vc-captions/plugin/voiceCaptions src/userplugins/
pnpm build
```

Then point Vesktop at your build:
1. Open Vesktop settings and find the Vencord Location setting (under Developer Options).
2. Choose the `dist` folder of your Vencord clone.
3. Restart Vesktop.
4. Turn on **VoiceCaptions** under Vencord → Plugins.

Start the helper before joining a call. If the plugin can't reach the helper, a note appears in the caption area.

## Plugin settings

| Setting | What it does |
|---|---|
| Helper port | Must match the helper's `--port` |
| Caption yourself | Opens a second capture of your mic. Skipped while you're muted. |
| Speech threshold | dBFS level that counts as speech. Raise it if noise gets captioned; lower it if quiet people are missed. |
| Show interim | Shows words as they're recognized, before the sentence is final |
| Position, font size, speakers shown, linger | How the caption box looks |

## Files

- `plugin/voiceCaptions/index.ts`: finds each person's stream, manages taps, shows captions.
- `plugin/voiceCaptions/audio.ts`: AudioWorklet tap (ScriptProcessor fallback), downsampling to 16 kHz, speech gate.
- `plugin/voiceCaptions/overlay.ts`: caption box.
- `plugin/voiceCaptions/native.ts`: TCP bridge in Electron's main process. Using it avoids Discord's Content Security Policy.
- `helper/server.mjs`, `helper/protocol.mjs`: helper server and wire format.
- `helper/engines/deepgram.mjs`, `helper/engines/sherpa.mjs`: speech-to-text engines. Each needs only `createSession(userId, emit)`, so adding another engine is straightforward.
- `helper/test-client.mjs`: fake plugin for testing.
- `helper/test/helper.test.mjs`: end-to-end tests (`npm test`).

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request, and weekly:

- **Helper tests** on Windows. Two fake speakers talking at once go through the local model, plus a mock Deepgram server.
- **Plugin build:** clones the latest Vencord, adds the plugin, type-checks, builds, and uploads the build as an artifact. The weekly run catches Vencord changes that break the plugin. You can build against a specific Vencord version from the Actions tab ("Run workflow").
- **Releases:** create a release on GitHub (Releases → Draft a new release, new tag such as `v0.1.0`, Publish). CI then attaches the prebuilt Vencord and a helper zip to it. Pushing a `v*` tag works too.

Run the helper tests locally with `cd helper && ./download-model.sh && npm test`.

## Ideas for later

- Use Discord's own speaking indicators instead of the energy gate, to ignore noise from people who aren't talking.
- Batch sherpa decoding across speakers (`recognizer.decodeStreams`) for lower CPU use with many people.
- Send captions to a text channel, or save per-call transcripts named after the channel.
