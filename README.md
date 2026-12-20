# VoiceCaptions

Live captions for each person in a Discord voice call, labeled by who's speaking, with no bot in the channel.

It has two parts, released separately:

- **The VoiceCaptions app** runs on your PC. It turns speech into text, either on your PC or with Deepgram, and saves each call as a session you can search later.
- **The plugin** runs inside Vesktop. It sends each person's voice, labeled with who they are (name and avatar), to the app, shows the captions over Discord, and adds a **Transcribe** button next to Mute and Deafen.

![The VoiceCaptions app captioning a call](docs/app.png)

## Requirements and limits

- **Vesktop only** (or Discord in a browser with a Vencord build). The official Discord app plays voice through native code, so the per-person audio isn't available there.
- People you've muted for yourself aren't captioned, because Discord stops sending you their audio.
- Go Live (screen share) audio isn't captioned.
- Client mods break Discord's Terms of Service. The plugin depends on Discord internals, so a Discord update can break it.
- Tell people in the call that you're captioning them. With Deepgram, their voices are sent to Deepgram's servers.

## Install the app (Windows)

1. Download `VoiceCaptions-Setup-….exe` from the latest **VoiceCaptions** release on the [Releases page](../../releases) and run it. It installs for your Windows account only, so it doesn't ask for admin rights. Node.js is included.
2. VoiceCaptions opens in your browser. Choose how to recognize speech:
   - **This PC:** free and private. Click the download button next to a model; a progress bar shows the download. **Punctuation** (on by default) adds capitals, commas and full stops; it downloads a small extra model (31 MB) the first time. See [Local models](#local-models) to pick one.
   - **Deepgram:** more accurate, with many languages. Paste an API key from [console.deepgram.com](https://console.deepgram.com/signup), which comes with free sign-up credit.
3. Click **Start captions**, or use the **Transcribe** button in Discord. To check it works without Discord, click the microphone button at the top and talk.

Start it again from the Start menu. VoiceCaptions runs in the background with an icon in the notification area (by the clock): click it to open the app, or right-click it to turn captions on or off or to quit. Its log is in `%APPDATA%\VoiceCaptions\logs`.

### Local models

| Model | Download | Notes |
|---|---|---|
| English | 310 MB | Streaming Zipformer. Accurate and light; the best choice for most PCs. |
| English, small | 128 MB | For older or busy PCs. Makes more mistakes. |
| English, best | 464 MB | NVIDIA Nemotron Speech Streaming 0.6B. The most accurate, but about four times the work for the CPU: on a 4-core 2.1 GHz CPU it keeps up with about two people talking at the same time (the English model handles four with room to spare). |

**Accurate finals** (off by default) adds NVIDIA Parakeet TDT 0.6B v3, a 488 MB download. Captions still appear live from the model above; when someone finishes a sentence, Parakeet transcribes it again, with its own punctuation and capitals, and its version replaces the live one about a second later. It runs alongside the live model, so it needs a reasonably fast PC too. Hover over the switch for a reminder.

Large models take a couple of minutes to unpack after they download. Nemotron and Parakeet are NVIDIA models; their licences are on their model cards ([Nemotron](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b), [Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)).

### Updates

The app checks GitHub for a new version when it starts and every 6 hours (turn this off with **Check for updates**; click the version number to check now). When one is out, click **Update**, then **Restart to update**. Your settings and sessions are kept.

Updates and model downloads are checked against a SHA-256 checksum before anything is unpacked, so a damaged download is thrown away. If a new version fails to start, VoiceCaptions goes back to the last version that worked and doesn't offer the broken one again. Updates also bring a new Start-menu launcher when there is one; if the old launcher is still open, it's replaced once VoiceCaptions closes.

### The status dot

The dot at the top right shows what the app sees in Discord:

| Dot | Meaning |
|---|---|
| Grey | Discord (Vesktop with the plugin) isn't open |
| Yellow | Discord is open, but you're not in a voice call |
| Green | You're in a call; its channel and server are shown next to the dot |

### Sessions

Each voice call you're in while captions are on is saved as a session, once someone says something. Leaving and rejoining the same channel within a minute continues the same session. Sessions are in `%APPDATA%\VoiceCaptions\sessions`, one folder per call:

```
sessions\
  2026\
    2026-05-09\
      21-05-07 Night Owls - General\
        transcript.txt     readable: [09:05:12 PM] Mira: hello there
        transcript.jsonl   one JSON object per line: time, user ID, name, text
        session.json       channel, server, start and end time, who spoke
```

In the app, the **Sessions** list on the right shows past calls by date. Click one to read it. Above the transcript you can search its text, names or times, limit it to a time range or one speaker, and sort oldest or newest first. **Search all sessions** finds words in every call; click a result to jump to that line. The folder buttons open session folders in Explorer.

Turn off **Save sessions** to keep nothing. Uninstalling VoiceCaptions leaves `%APPDATA%\VoiceCaptions` (settings, sessions and downloaded models) in place; delete it yourself if you want them gone.

## Install the plugin (Vesktop)

1. Download `vencord-with-voicecaptions-….zip` from the latest **Plugin** release and unzip it.
2. In Vesktop, open **Settings**, go to **Vesktop Settings**, then **Developer Options**, and set **Vencord Location** to the unzipped folder.
3. Restart Vesktop, then turn on **VoiceCaptions** under **Vencord**, **Plugins**.
4. Join a voice call. The app's status dot turns green, and each person gets their own caption line in Discord and in the app.

### The Transcribe button

The plugin adds a **Transcribe** button between Mute and Deafen at the bottom left of Discord. Click it to turn captions on: if the VoiceCaptions app isn't running, it starts it in the background first, without opening a window. The icon turns green while captions are on; click it again to turn them off. If you installed the app somewhere other than the default folder, set **App path** in the plugin settings to your `VoiceCaptions.cmd`.

### Where captions show up

- **Caption box:** floats over Discord with each person's avatar, their name in their server role colour, and a green ring while they talk. It uses Discord's theme colours (dark, light or custom) and follows Discord's font scaling. Each person gets at most two lines, newest words last; words still being recognised are fainter.
- **Call tiles:** in the call view (and the pop-out call), each person's words appear on their tile. The caption box hides while tiles are on screen.
- **Voice channel list:** under each person's name in the channel list, a faded line of their latest words, so you can follow the call while reading a text channel.
- **Transcript:** while you're in a call, a **Transcript** button appears in Discord's title bar (top right). It opens a panel with everything said in this call so far, styled like chat, with search and copy. **Open app** goes to the VoiceCaptions app for older calls.

If you're in a call and the VoiceCaptions app isn't running, a notification offers **Start captions** (once per Discord session). If the app stops while captions are on, Discord shows a message.

### Plugin settings

| Setting | What it does |
|---|---|
| Port | Must match the app's port (7317 unless you changed it) |
| Show Transcribe button | Shows the Transcribe button next to Mute and Deafen |
| App path | Where `VoiceCaptions.cmd` is, if not in the default install folder |
| Caption yourself | Opens a second capture of your mic. Skipped while you're muted. |
| Speech threshold | Level that counts as speech. Raise it if noise gets captioned; lower it if quiet people are missed. |
| Show interim | Shows words as they're recognized, before the sentence is final |
| Tile captions | Shows captions on each person's tile in the call view |
| List captions | Shows each person's latest words under their name in the voice channel list |
| Position, font size, speakers shown, linger | How the caption box looks; linger also applies to tiles and the list |

## How it works

```
Vesktop (Discord's web voice code)
  └─ VoiceCaptions plugin
       reads each person's audio stream (labeled with their user ID) from MediaEngineStore,
       converts it to 16 kHz and sends it only while they're talking
  └─ native.ts (Electron main process)
       forwards the audio over TCP to 127.0.0.1:7317
VoiceCaptions app (Node.js)
  └─ one speech-to-text stream per person: sherpa-onnx on this PC, or Deepgram
  └─ captions go back to the plugin, labeled with the same user ID
  └─ each call is saved as a session in %APPDATA%\VoiceCaptions\sessions
  └─ app page at http://127.0.0.1:7316 (only reachable from this PC)
```

## For developers

### Run the app from source

Needs Node.js 20 or newer.

```bash
cd app
npm install
npm start
```

On Windows you can also double-click `app/Start VoiceCaptions.cmd`, which installs dependencies the first time. Set `VC_CAPTIONS_DATA` to keep settings and sessions somewhere other than the usual data folder, and `VC_CAPTIONS_MODELS` for models.

There's also a version without a window, for scripts:

```bash
node server.mjs --engine sherpa
```

```bash
DEEPGRAM_API_KEY=your_key node server.mjs --engine deepgram --language multi
```

Options: `--port`, `--transcript <file>`, `--model <folder>`, `--punctuation <folder>`, `--refine <folder>` (Parakeet, for accurate finals), `--threads`, `--deepgram-model`. See the top of `server.mjs`. Download a model for it with `./download-model.sh` (and the punctuation model with `./download-model.sh sherpa-onnx-online-punct-en-2024-08-06`).

To play WAV files as fake speakers talking at the same time in a fake call, start the app, then run:

```bash
M=models/sherpa-onnx-streaming-zipformer-en-2023-06-26/test_wavs
node test-client.mjs $M/0.wav $M/1.wav --channel General --server "Test Server"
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

- `plugin/voiceCaptions/`: the plugin. `index.tsx` finds each person's stream, reports the call you're in, shows captions and adds the Transcribe button. `audio.ts` captures and converts audio, `captions.ts` keeps what each person is saying and the call's transcript, `overlay.ts` draws the caption box, `inline.tsx` the captions on call tiles and in the voice channel list, `panel.tsx` the Transcript button and panel, `styles.css` their look, and `native.ts` is the bridge to the app and starts it.
- `app/app.mjs`, `app/ui/index.html`: the app and its page.
- `app/server.mjs`: the app without a window.
- `app/core/`: `service.mjs` runs speech-to-text per speaker and tracks Discord, `recorder.mjs` and `sessions.mjs` save calls as sessions (`search-worker.mjs` searches them off the main thread), `updater.mjs` updates installed copies, `models.mjs` downloads models, `tray.mjs` and `tray.ps1` draw the tray icon, `log.mjs` writes the log file, `settings.mjs` and `paths.mjs` handle settings and the data folder.
- `app/engines/`: Deepgram and sherpa-onnx (which runs in a worker thread, `sherpa-worker.mjs`, along with punctuation; accurate finals run Parakeet in a second one, `refine-worker.mjs`). Each needs only `createSession(userId, emit)`, so adding another is straightforward.
- `app/test/`: tests (`npm test`).
- `installer/`: the Inno Setup script and the launcher (also shipped in each update, as `launcher/VoiceCaptions.cmd`), which rolls back to the last working version if a new one fails to start (`current.txt`, `good.txt`, `bad.txt` in the install folder). The icon is in `app/assets/`.

### CI and releases

`.github/workflows/ci.yml` runs on every push and pull request, and weekly:

- **App:** runs the tests on Windows (two speakers at once through the local model, Nemotron, accurate finals with Parakeet, Discord status and sessions, the Transcribe button, search, the updater, the app page and its security checks, the microphone test, and a mock Deepgram). Then it packages the app with Node.js, builds the installer, and checks that it installs, starts in the background through its launcher, marks itself as working, rolls back from a deliberately broken version, replaces the 0.3.0 launcher only after it has exited, and uninstalls.
- **Plugin:** builds the plugin into the latest Vencord and checks it's included. Then it runs Vencord's own patch tester, which loads Discord's current web app and checks that each of the plugin's hooks into Discord still matches. The weekly run catches Discord and Vencord changes that break it. "Run workflow" on the Actions tab can build against a specific Vencord version.

To release, raise the version and push to `main`:

| Part | Version lives in | Tag | Release contains |
|---|---|---|---|
| App | `app/package.json` | `app-v0.4.0` | `VoiceCaptions-Setup-0.4.0.exe`, and `VoiceCaptions-update-v0.4.0.tar.gz` with its `.sha256` for installed copies to update from |
| Plugin | `plugin/package.json` | `plugin-v0.4.0` | `vencord-with-voicecaptions-v0.4.0.zip` |

After the tests and builds pass, CI publishes a release for each part whose version has none yet. Pushes that don't change a version publish nothing. Creating a release by hand with one of these tags also works; CI attaches the files.

Installed apps look for the newest `app-v` release that isn't a draft or prerelease and has an update file and checksum.
