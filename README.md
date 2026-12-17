# VoiceCaptions

Live captions for each person in a Discord voice call, labeled by who's speaking, with no bot in the channel.

It has two parts, released separately:

- **The plugin** runs inside Vesktop. It sends each person's voice, labeled with who they are, to the helper, and shows the captions over Discord.
- **The helper** is a small app on your PC that turns speech into text, either on your PC or with Deepgram.

![The helper app captioning two people](docs/helper-app.png)

## Requirements and limits

- **Vesktop only** (or Discord in a browser with a Vencord build). The official Discord app plays voice through native code, so the per-person audio isn't available there.
- People you've muted for yourself aren't captioned, because Discord stops sending you their audio.
- Go Live (screen share) audio isn't captioned.
- Client mods break Discord's Terms of Service. The plugin depends on Discord internals, so a Discord update can break it.
- Tell people in the call that you're captioning them. With Deepgram, their voices are sent to Deepgram's servers.

## Install the helper (Windows)

1. Download `VoiceCaptions-Helper-Windows-….zip` from the latest **Helper** release on the [Releases page](../../releases).
2. Unzip it anywhere and double-click **Start VoiceCaptions.cmd**. The app opens in your browser. Node.js is included, so there's nothing else to install.
3. Choose how to recognize speech:
   - **On this PC:** free and private. Click **Download** on a model; the progress bar shows the download and unpack.
   - **Deepgram:** more accurate, with many languages. Paste an API key from [console.deepgram.com](https://console.deepgram.com/signup), which comes with free sign-up credit.
4. Click **Start captions**. To check it works without Discord, click **Test with my microphone** and talk.

Keep the black window open while you use captions. Closing it quits the helper. Starting it again while it's running just reopens the app page.

## Install the plugin (Vesktop)

1. Download `vencord-with-voicecaptions-….zip` from the latest **Plugin** release and unzip it.
2. In Vesktop, open **Settings**, go to **Vesktop Settings**, then **Developer Options**, and set **Vencord Location** to the unzipped folder.
3. Restart Vesktop, then turn on **VoiceCaptions** under **Vencord**, **Plugins**.
4. Join a voice call. The helper shows "Discord connected", and each person gets their own caption line in Discord and in the helper.

### Plugin settings

| Setting | What it does |
|---|---|
| Helper port | Must match the helper's port (7317 unless you changed it) |
| Caption yourself | Opens a second capture of your mic. Skipped while you're muted. |
| Speech threshold | Level that counts as speech. Raise it if noise gets captioned; lower it if quiet people are missed. |
| Show interim | Shows words as they're recognized, before the sentence is final |
| Position, font size, speakers shown, linger | How the caption box looks |

## How it works

```
Vesktop (Discord's web voice code)
  └─ VoiceCaptions plugin
       reads each person's audio stream (labeled with their user ID) from MediaEngineStore,
       converts it to 16 kHz and sends it only while they're talking
  └─ native.ts (Electron main process)
       forwards the audio over TCP to 127.0.0.1:7317
Helper (Node.js)
  └─ one speech-to-text stream per person: sherpa-onnx on this PC, or Deepgram
  └─ captions go back to the plugin, labeled with the same user ID
  └─ app page at http://127.0.0.1:7316 (only reachable from this PC)
```

## For developers

### Run the helper from source

Needs Node.js 20 or newer.

```bash
cd helper
npm install
npm start
```

On Windows you can also double-click `helper/Start VoiceCaptions.cmd`, which installs dependencies the first time.

There's also a version without a window, for scripts:

```bash
node server.mjs --engine sherpa
```

```bash
DEEPGRAM_API_KEY=your_key node server.mjs --engine deepgram --language multi
```

Options: `--port`, `--transcript <file>`, `--model <folder>`, `--threads`, `--deepgram-model`. See the top of `server.mjs`. Download a model for it with `./download-model.sh`.

To play WAV files as fake speakers talking at the same time, start the helper, then run:

```bash
M=models/sherpa-onnx-streaming-zipformer-en-2023-06-26/test_wavs
node test-client.mjs $M/0.wav $M/1.wav
```

### Build the plugin from source

```bash
git clone https://github.com/Vendicated/Vencord
cd Vencord
pnpm install --frozen-lockfile
mkdir -p src/userplugins
cp -r /path/to/vc-captions/plugin/voiceCaptions src/userplugins/
pnpm build
```

Then point Vesktop's Vencord Location at Vencord's `dist` folder.

### Files

- `plugin/voiceCaptions/`: the plugin. `index.ts` finds each person's stream and shows captions, `audio.ts` captures and converts audio, `overlay.ts` draws the caption box, `native.ts` is the bridge to the helper.
- `helper/app.mjs`, `helper/ui/index.html`: the helper app and its page.
- `helper/server.mjs`: the helper without a window.
- `helper/core/`: shared parts. `service.mjs` runs speech-to-text per speaker, `models.mjs` downloads and unpacks models, `settings.mjs` stores settings in `settings.json`.
- `helper/engines/`: Deepgram and sherpa-onnx. Each needs only `createSession(userId, emit)`, so adding another is straightforward.
- `helper/test/`: tests (`npm test`).

### CI and releases

`.github/workflows/ci.yml` runs on every push and pull request, and weekly:

- **Helper:** runs the tests on Windows (two speakers at once through the local model, the app page and its security checks, the microphone test, and a mock Deepgram), then packages the Windows app with Node.js included.
- **Plugin:** builds the plugin into the latest Vencord and checks it's included. The weekly run catches Vencord changes that break it. "Run workflow" on the Actions tab can build against a specific Vencord version.

To release, raise the version and push to `main`:

| Part | Version lives in | Tag | Release contains |
|---|---|---|---|
| Plugin | `plugin/package.json` | `plugin-v0.2.0` | `vencord-with-voicecaptions-v0.2.0.zip` |
| Helper | `helper/package.json` | `helper-v0.2.0` | `VoiceCaptions-Helper-Windows-v0.2.0.zip` |

After the tests and builds pass, CI publishes a release for each part whose version has none yet, with notes generated from the commits. Pushes that don't change a version publish nothing. Creating a release by hand with one of these tags also works; CI attaches the file.
