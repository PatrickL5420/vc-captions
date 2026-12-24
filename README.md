# VoiceCaptions

Live captions for each person in a Discord voice call, labeled by who's speaking, with no bot in the channel.

It has two parts, released separately:

- **The plugin** runs inside Vesktop and is everything you see: captions over Discord and on call tiles, a **Transcribe** button next to Deafen, a panel with the live transcript and past calls, and all the settings.
- **The VoiceCaptions app** runs in the background on your PC, with a tray icon and no window. It turns speech into text, either on your PC or with Deepgram, and saves each call as a session.

The two are released separately. From 1.0, the app needs plugin 0.6 or newer; an installed app won't update to 1.0 until your plugin is new enough.

## Requirements and limits

- **Vesktop only** (or Discord in a browser with a Vencord build). The official Discord app plays voice through native code, so the per-person audio isn't available there.
- People you've muted for yourself aren't captioned, because Discord stops sending you their audio.
- Go Live (screen share) audio isn't captioned.
- Client mods break Discord's Terms of Service. The plugin depends on Discord internals, so a Discord update can break it.
- Tell people in the call that you're captioning them. With Deepgram, their voices are sent to Deepgram's servers.

## Install (Windows)

1. Download `VoiceCaptions-Setup-….exe` from the latest **VoiceCaptions** release on the [Releases page](../../releases) and run it. That's the whole install:
   - it installs the VoiceCaptions app for your Windows account (no admin rights needed; Node.js is included),
   - if you don't have **Vesktop** (the Discord app VoiceCaptions works in), it downloads it from Vesktop's official GitHub release, checks it, and installs it (untick that if you'd rather not),
   - it sets Vesktop up with the VoiceCaptions plugin (switched on) and starts Vesktop. If Vesktop was open, it's closed and reopened for this.
2. In Vesktop, set VoiceCaptions up: click the **Captions** button in Discord's title bar (top right), or open VoiceCaptions' plugin settings. Choose how to recognize speech:
   - **This PC:** free and private. Click the download button next to a model; a progress bar shows the download. **Punctuation** (on by default) adds capitals, commas and full stops; it downloads a small extra model (31 MB) the first time. See [Local models](#local-models) to pick one.
   - **Deepgram:** more accurate, with many languages. Paste an API key from [console.deepgram.com](https://console.deepgram.com/signup), which comes with free sign-up credit. The key stays in the app on your PC; Discord only ever sees its last four characters.
3. Use the **Transcribe** button next to Deafen in Discord. To check it works without a call, use **Test microphone** in the plugin settings and talk.

The app does the speech recognition and runs in the background with an icon in the notification area (by the clock): click it to turn captions on or off, open the sessions or log folder, or quit. Start it from the Start menu, or let the Transcribe button start it. Its log is in `%APPDATA%\VoiceCaptions\logs`.

> **No more app window.** Before 1.0 the app had its own page in your browser. Everything it did is now in Discord (plugin 0.6 or newer). If an older plugin connects, the tray icon tells you to update it; captions keep working meanwhile.

### Local models

| Model | Download | Notes |
|---|---|---|
| English | 310 MB | Streaming Zipformer. Accurate and light; the best choice for most PCs. |
| English, small | 128 MB | For older or busy PCs. Makes more mistakes. |
| English, best | 464 MB | NVIDIA Nemotron Speech Streaming 0.6B. The most accurate, but about four times the work for the CPU: on a 4-core 2.1 GHz CPU it keeps up with about two people talking at the same time (the English model handles four with room to spare). |

**Accurate finals** (off by default) adds NVIDIA Parakeet TDT 0.6B v3, a 488 MB download. Captions still appear live from the model above; when someone finishes a sentence, Parakeet transcribes it again, with its own punctuation and capitals, and its version replaces the live one about a second later. It runs alongside the live model, so it needs a reasonably fast PC too. Hover over the switch for a reminder.

Large models take a couple of minutes to unpack after they download. Nemotron and Parakeet are NVIDIA models; their licences are on their model cards ([Nemotron](https://huggingface.co/nvidia/nemotron-speech-streaming-en-0.6b), [Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)).

### Updates

The app checks GitHub for a new version when it starts and every 6 hours (turn this off with **Check for updates** in the plugin settings) and downloads it straight away. Then Discord shows **VoiceCaptions 2.1 is ready**: one click restarts VoiceCaptions into the new version and then restarts Discord with the matching plugin. Your settings and sessions are kept. The app and plugin always have the same version and update together.

Updates and model downloads are checked against a SHA-256 checksum before anything is unpacked, so a damaged download is thrown away. If a new version fails to start, VoiceCaptions goes back to the last version that worked and doesn't offer the broken one again. Updates also bring a new Start-menu launcher when there is one; if the old launcher is still open, it's replaced once VoiceCaptions closes.

### The status dot

The dot at the top right shows what the app sees in Discord:

| Dot | Meaning |
|---|---|
| Grey | Discord (Vesktop with the plugin) isn't open |
| Yellow | Discord is open, but you're not in a voice call |
| Green | You're in a call; its channel and server are shown next to the dot |

### Sessions

Each voice call you're in while captions are on is saved as a session, once someone says something, together with the chat messages shown in the Live tab and how far you've read. Turning captions off and on again without leaving, or leaving and rejoining the same voice channel within 10 minutes, continues the same session; the transcript marks each time with "Captions stopped" and "Captions started", so every session starts and ends with one. Sessions are in `%APPDATA%\VoiceCaptions\sessions`, one folder per call:

```
sessions\
  2026\
    2026-05-09\
      21-05-07 Night Owls - General\
        transcript.txt     readable: [09:05:12 PM] Mira: hello there
        transcript.jsonl   one JSON object per line: time, user ID, name, text
        session.json       channel, server, start and end time, who spoke
```

In Discord, the VoiceCaptions panel's **History** tab (the clock) lists past calls by date, with who spoke. The call you're captioning right now is marked **Live** (only while captions are actually on). Click a call to read it. **Search** in an opened call highlights every match and shows "3 of 12"; Enter and Shift+Enter (or the arrows) move between them, and Escape clears it. You can also search every call at once and click a result: the call opens at that line with your search already filled in. You can select and copy text from captions like chat. The folder icon opens a call's files in Explorer, and the arrow goes back to all calls.

Turn off **Save sessions** to keep nothing. Uninstalling VoiceCaptions leaves `%APPDATA%\VoiceCaptions` (settings, sessions and downloaded models) in place; delete it yourself if you want them gone.

## The plugin (Vesktop)

The installer sets this up: it puts a Vencord build that includes the plugin in `%LOCALAPPDATA%\Programs\VoiceCaptions\vencord`, sets Vesktop's **Vencord Location** (Settings, Vesktop Settings, Developer Options) to it, and switches the plugin on. Uninstalling VoiceCaptions sets Vesktop back to its own Vencord. It sets up the Vesktop you actually use: a portable Vesktop (no `Uninstall Vesktop.exe` beside it) keeps its settings in a `Data` folder beside it, and a second copy has its own, so every running and installed Vesktop is pointed at the plugin. If Discord ever connects with an older plugin than the app has because Vesktop loads Vencord from somewhere else, the tray icon says so; click it to switch Discord over (it restarts). Vencord itself then updates with VoiceCaptions releases (CI rebuilds against the latest Vencord every week) instead of by itself.

To set it up by hand instead (for example with your own Vencord build): download `vencord-with-voicecaptions-….zip` from the latest release, unzip it, set Vesktop's **Vencord Location** to that folder, restart Vesktop and turn on **VoiceCaptions** under **Vencord**, **Plugins**. Plugin updates are then up to you; Discord tells you when there's a new one.

### The Transcribe button

The plugin adds a **Transcribe** button to the right of Deafen at the bottom left of Discord. Click it to turn captions on: if the VoiceCaptions app isn't running, it starts it in the background first, without opening a window. The icon turns green while captions are on; click it again to turn them off. If you installed the app somewhere other than the default folder, set **App path** in the plugin settings to your `VoiceCaptions.cmd`.

### Where captions show up

- **Caption box** (off by default; turn on **Show caption box**): floats over Discord with each person's avatar, their name in their server role colour, and a green ring while they talk. It uses Discord's theme colours (dark, light or custom) and follows Discord's font scaling. Each person gets at most two lines, newest words last; words still being recognised are fainter.
- **Call tiles:** in the call view (and the pop-out call), each person's words appear on their tile. The caption box hides while tiles are on screen.
- **Captions panel:** the **Captions** button in Discord's title bar (top right; a red dot means captions you haven't read) opens a panel on the right with two tabs: **Live** (the captions icon) and **History** (the clock). Everything uses Discord's own pieces, so it looks and behaves like the rest of Discord: its title-bar icon buttons and tooltips, timestamps (hover for the full date), date dividers, default avatars for people without a picture, thin scrollbars, search fields, spinner and confirm dialogs. Click a name or avatar to open the person's profile; right-click a line for Copy Text, Play, Play From Here, Recap From Here, Go To Message and Profile. Deleting a call's recordings or a saved recap asks first. The settings use Discord's switches, buttons, dropdowns, text fields and radio cards. If Discord renames any of these, the plugin's own look is used instead. Like Discord's search results, it takes its own space: the chat or call view gets narrower, so everything else stays visible and usable. The member list hides while the panel is open and comes back when you close it (if you open the member list yourself meanwhile, it stays). **Live** shows everything said in the current call, drawn with Discord's own message styles (avatar, name and "Today at 2:01 AM" when someone starts talking, then their lines grouped under it, the time in the margin on hover), with search and copy. In a long call it draws the newest 300 lines (and always from just before the NEW divider); scroll to the top, or click **Show earlier lines**, for more. Search still looks through the whole call. When someone joins or leaves the call, a line says so ("Jo Park joined the call"), and so does yours ("You joined the call"). So do mutes, deafens, streams and cameras ("Jo Park muted", "Jo Park started streaming", "You turned on your camera"), each with a grey icon for it. They're saved with the call and don't count as unread. Turn them off with **Show when people join or leave** and **Show when people mute, deafen, stream or turn their camera on or off** in the plugin settings. Messages sent in the call's own text chat show up there too, in their author's group like their captions (a new header only when the person changes): a box headed by the small channel name (click it to go to the message), holding the message exactly as Discord shows it in the channel (text, attachments, image grids, link previews, videos...) without a second avatar and name. They're Discord's current copies (from Discord's cache, or fetched when they scroll into view, one at a time), so images in old calls still work even though Discord's image links expire. If a message can't be had any more (deleted, or a channel you can't see), the copy saved with the call is shown. To add messages from other channels, right-click a channel and choose **Show in VoiceCaptions** (the list is in the plugin settings, where you can remove them). if captions can't start yet (no model, no key), it says what to do and lets you fix it there. **History** has every saved call (see [Sessions](#sessions)). The gear opens the settings.

### Last read

Like a Discord channel, the Live tab keeps track of what you've read. A line counts as read once it has been on screen for a moment while you're actually using the panel: Discord focused, the Live tab open, and your last click, keypress, scroll or mouse movement in the panel rather than somewhere else in Discord. The caption box and call tiles never count.

The Live tab keeps scrolling to the newest line either way. Lines you missed get Discord's red **NEW** divider above them and the blue "12 new messages since 3:42 PM" bar at the top (click it to jump there, or **Mark As Read**). While the panel is closed or you're elsewhere, the **Captions** button shows a red dot. Your read position is saved with the session, and History shows the same divider where you stopped reading.

### Recap

Recap writes a few short points about part of a call, only when you ask:

- **What you missed:** click **Recap** on the "new messages" bar. It covers everything from the NEW divider down, and doesn't mark anything as read.
- **Some lines:** drag across the lines you want. Within one line it's ordinary text selection; once you reach another line it switches to whole lines (no text highlight for the rest of the drag), in one box (grey, glowing in colour while you hover Recap) that scrolls with its lines, with **Copy** and **Recap N lines** at its bottom right. Dragging near the top or bottom scrolls. Selecting across lines with the keyboard does the same. The box stays after you let go: Shift+click extends it, Ctrl+C also copies its lines, Esc or a click elsewhere clears it.
- **A saved call:** the sparkles icon at the top of the call in History. This one is detailed, as it's for reading afterwards: a point per topic, in the order they came up, each a sentence or two with who said what, names, numbers and how it ended. The other two are kept short, for catching up mid-call. It's saved with the call (`recap.json`, and a readable `recap.txt`, in the call's folder): next time you open the call it's a banner at the top; click it to open it. The recap's arrow minimises it to the banner again, and the bin deletes it. Recaps of selected lines aren't saved. Chat messages are sent with what was posted in brackets, e.g. `Mira (in #chat): look [image] [link: "Trail map"]`, so a recap knows a picture or link was shared (only the text: no images or audio are sent). On the new-messages bar, Recap and Mark As Read become icons when the panel is narrow, so they're never cut off.

Click a point to go to where it was said. Along with what was said, Recap gets short notes for context: who joined or left, streams starting and stopping, and where captions were off (mutes and deafens are left out). Recap uses a cloud model, so the lines you recap are sent to the service you pick under **Recap** in VoiceCaptions' settings. Each has its own key, which stays in the app on your PC, like the Deepgram key:

| Service | Model | Cost | What happens to what you send | Get a key |
|---|---|---|---|---|
| **Groq** (default) | `gpt-oss-120b`, or `gpt-oss-20b` when busy | Free: about 10 recaps a minute, 100 a day | Not kept by default | console.groq.com |
| **Google Gemini** | `gemini-helium`, then 3.5 / 3.1 Flash-Lite | Free | On the free plan, may be used to improve Google's products | aistudio.google.com |

(Checked December 2026; these change.) A long stretch is recapped from the start, a few thousand words at a time: the recap says how far it got, and **Continue** adds the next part underneath. Continue sends the points so far along with the next lines, so a topic that was cut off between parts is picked up and built on.

### Recording voice

Off unless you turn it on (VoiceCaptions' settings, **Recording voice**). Then each person's words are also kept as audio with the call, so you can play any caption back: hover a caption line for ▶ (just that line) or the double arrow (play from there on; the line being heard is lit as it goes). Audio is kept per stretch of talking, and the speech engine says where in it each line is, so ▶ plays only that line even when someone talked for a while without stopping. Recordings from before 2.15 don't have that: there each line's part is estimated from how many words it has, which lands close but can be a word or so off. While it's on, the Transcribe button has a red dot. Recording people can need their permission where you live: tell people in the call.

How it works: the plugin already hears each person separately for captions. It compresses each utterance with Discord's own Opus encoder (about 24 kbps, so roughly 11 MB per hour of talking; silence isn't recorded) and the app saves it in the call's `audio/` folder as a standard `.ogg` file, listed in `clips.jsonl`. Nothing leaves your PC (Recap still only sends text). Recordings are kept for 30 days and within 2 GB by default (both can be changed); past that the oldest calls' recordings are deleted first, and their captions stay. A saved call's bin icon (next to the folder) deletes its recordings.

### Settings in Discord

VoiceCaptions' plugin settings (Vencord, Plugins, VoiceCaptions) include the app's settings: This PC or Deepgram, models with download progress, Punctuation, Accurate finals, the Deepgram key, Save sessions, captions on when the app starts, updates, **Test microphone**, **Open log folder** and **Copy diagnostics**. They need app 0.6 or newer; the plugin connects to it with a key the app keeps in its data folder, so other programs can't change your settings.

### Notifications

- In a call with the app not running: **Start captions** (once per Discord session).
- The app stops while captions are on: a message.
- A new app version: click to update, then to restart. If it needs a newer plugin, you're told to update the plugin first.
- A new plugin version, if you set the plugin up by hand: a link to the download (checked twice a day). Replace your Vencord folder with the new zip and restart Vesktop. (Set up by the installer, the plugin updates with the app.)

### Plugin settings

| Setting | What it does |
|---|---|
| Port | Must match the app's port (7317 unless you changed it) |
| Show Transcribe button | Shows the Transcribe button next to Deafen |
| App path | Where `VoiceCaptions.cmd` is, if not in the default install folder |
| Caption yourself | Opens a second capture of your mic. Skipped while you're muted. |
| Speech threshold | Level that counts as speech. Raise it if noise gets captioned; lower it if quiet people are missed. |
| Show interim | Shows words as they're recognized, before the sentence is final |
| Title bar button | Shows the VoiceCaptions button in Discord's title bar all the time (it always shows during a call) |
| Tile captions | Shows captions on each person's tile in the call view |
| Include call chat | Shows messages from the call's own text chat in the Live tab |
| Other channels | The channels you added with **Show in VoiceCaptions**; their messages show in the Live tab too |
| Show caption box | The floating caption box (off by default) |
| Position, font size, speakers shown, linger | How the caption box looks; linger also applies to tiles |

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
  └─ with the key in %APPDATA%\VoiceCaptions\plugin-token, the plugin can also read and
     change settings, models and sessions over the same connection
  └─ 127.0.0.1:7316/health says it's running (no page; only reachable from this PC)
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

`npm start` runs it in the console (no tray icon); set it up from Discord as usual. There's also a stripped-down command-line version for scripts, with no settings file, sessions or plugin requests:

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

- `plugin/voiceCaptions/`: the plugin. `index.tsx` finds each person's stream, reports the call you're in, shows captions and adds the Transcribe button. `audio.ts` captures and converts audio, `captions.ts` keeps what each person is saying and the call's transcript, `overlay.ts` draws the caption box, `inline.tsx` the captions on call tiles, `panel.tsx` the title bar button and the Live/History panel, `messages.tsx` chat messages from watched channels, `readstate.ts` what you've read, `appui.tsx` the app's settings and setup screens, `appstate.ts` what the app reports, `styles.css` their look, and `native.ts` is the bridge to the app and starts it.
- `app/app.mjs`: the app. The plugin talks to it over the same connection as the audio; `app/protocol.mjs` describes the messages.
- `app/server.mjs`: the app without a window.
- `app/core/`: `service.mjs` runs speech-to-text per speaker and tracks Discord, `recorder.mjs` and `sessions.mjs` save calls as sessions (`search-worker.mjs` searches them off the main thread), `updater.mjs` updates installed copies, `models.mjs` downloads models, `tray.mjs` and `tray.ps1` draw the tray icon, `log.mjs` writes the log file, `settings.mjs` and `paths.mjs` handle settings and the data folder.
- `app/engines/`: Deepgram and sherpa-onnx (which runs in a worker thread, `sherpa-worker.mjs`, along with punctuation; accurate finals run Parakeet in a second one, `refine-worker.mjs`). Each needs only `createSession(userId, emit)`, so adding another is straightforward.
- `app/test/`: tests (`npm test`).
- `app/setup.mjs` and `app/core/vesktop.mjs`: what the installer runs to set Vesktop up (install it, point it at the plugin build, switch the plugin on) and to undo it on uninstall; the app also keeps the plugin build at its own version on every start.
- `installer/`: the Inno Setup script and the launcher (also shipped in each update, as `launcher/VoiceCaptions.cmd`), which rolls back to the last working version if a new one fails to start (`current.txt`, `good.txt`, `bad.txt` in the install folder). `launcher.cs` is `VoiceCaptions.exe`, which the shortcuts start: it runs the launcher without a console window and shows a message only if VoiceCaptions didn't start (CI builds it with the C# compiler that comes with Windows). Copies updated in the app get it too, and their old shortcuts are pointed at it. The icon is in `app/assets/`.

### CI and releases

`.github/workflows/ci.yml` runs on every push and pull request, and weekly. The app tests, plugin build and Discord check run side by side, so a normal push takes about a minute; the installer check adds a few minutes when releasing:

- **App:** runs the tests on Windows (two speakers at once through the local model, punctuation, the plugin's requests and its key check, sessions and search, the Transcribe button, updates that wait for a newer plugin, the updater, the status port's checks, and a mock Deepgram).
- **Installer** (only when releasing, or from "Run workflow" with **Build and check the installer**): packages the app with Node.js and the plugin's Vencord build, builds the installer, and checks that it installs (downloading and installing Vesktop and pointing it at the plugin build), starts in the background through its launcher, marks itself as working, rolls back from a deliberately broken version, replaces the 0.3.0 launcher only after it has exited, and uninstalls (giving Vesktop its own Vencord back). The Nemotron and Parakeet tests are left out of CI to keep it fast; they run locally when those models are downloaded.
- **Plugin:** builds the plugin into the latest Vencord and checks it's included. Then it runs Vencord's own patch tester, which loads Discord's current web app and checks that each of the plugin's hooks into Discord still matches. The weekly run catches Discord and Vencord changes that break it. "Run workflow" on the Actions tab can build against a specific Vencord version.

The app and plugin are released together, as one release. To release, raise the version in `app/package.json`, `plugin/package.json` and `plugin/voiceCaptions/version.ts` (CI checks they match) and push to `main`. After the tests and builds pass, CI publishes **VoiceCaptions 2.0.1** (tag `app-v2.0.1`) with:

- `VoiceCaptions-Setup-2.0.1.exe`: the download;
- `VoiceCaptions-update-v2.0.1.tar.gz` and its `.sha256`: what installed copies update from;
- `vencord-with-voicecaptions-v2.0.1.zip`: the plugin's Vencord build, for setting Vesktop up by hand.

Pushes that don't change the version publish nothing. Creating a release by hand with an `app-v` tag also works; CI attaches the files.

Installed apps look for the newest `app-v` release that isn't a draft or prerelease and has an update file and checksum.
