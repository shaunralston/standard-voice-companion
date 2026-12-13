# Standard Voice Companion 1.03

**[Download version 1.03 for Chrome (.zip)](https://github.com/shaunralston/standard-voice-companion/releases/download/v1.03/standard-voice-companion-1.03.zip)** · [Original version 1.0.3](https://github.com/shaunralston/standard-voice-companion/releases/tag/v1.0.3)

Take turns speaking in the ChatGPT conversation you already have open. Speak a message, pause, and hear ChatGPT read its answer. When the reply finishes, Companion listens for your next turn. Your selected model, reasoning level, memory settings, and Read Aloud voice all come from ChatGPT.

## What changed in 1.03

- The microphone waits for ChatGPT’s dictation controls and retries once if the device is busy.
- Companion does a better job of catching quiet words just before your pause ends. Nearby voices can still count as speech.
- Listening resumes sooner after playback. Stop and Interrupt handle delayed microphone starts and playback errors more reliably.

The controls, default pause and permissions are unchanged. Chrome uses the numeric version `1.0.3.1` for this release. **Settings → Playback details** shows **v1.03**.

## Install in desktop Chrome

If you already use Companion, disable the other copy in this Chrome profile before loading 1.03, or use a separate profile. Keep the original folder so you can switch back.

1. Download the ZIP using the link above. On a Mac, double-click the ZIP to open it. On Windows, right-click it and choose **Extract All**. Move the extracted folder somewhere you’ll keep it. Inside you’ll find **START-HERE.pdf**, a guide with pictures, and a folder called **extension**.
2. In Chrome, type `chrome://extensions` in the address bar and press **Enter**. Switch on **Developer mode** in the upper right.
3. Click **Load unpacked**. In the folder you just extracted, select the folder named **extension**.
4. Refresh your signed-in ChatGPT tab. When you see the **Standard Voice Companion** panel in the lower right, click **Start** to begin.

You’ll need desktop Chrome 120 or later and a ChatGPT account with native dictation and Read Aloud available. This release recognizes English interface controls. [Illustrated quick-start guide (PDF)](docs/START-HERE.pdf)

![Yesterday’s fictional chat about a new salesman’s starting pay, followed by today’s spoken question with Companion listening.](docs/screenshots/01-listening.png)

## Try a voice turn

Leave the composer empty and click **Start**. Allow microphone access for ChatGPT if Chrome asks. When the panel says **Listening**, say “Reply with the word hello” and pause. Watch for **Thinking**, then **Speaking**. After the answer ends, wait for **Listening** and speak again.

<img src="docs/screenshots/Standard-Voice-Companion.png" width="340" alt="The Companion panel shows Listening for your voice, Thinking while ChatGPT finishes its reply, and Speaking while Read Aloud plays.">

You’ll hear a short tone at the start of the session. Once the panel shows **Listening**, you can switch to another app or minimize Chrome. Keep the chat open and your computer awake. To end background listening, return to the panel and choose **Stop**. If Chrome suspends the tab, return to it and choose **Start** again.

- **Settings → Silence after speech** adjusts how long a pause ends your turn. The default is **1.2 seconds**. Choose from **0.5 to 4.0 seconds**.
- **Interrupt** lets you take the next turn while ChatGPT is generating or speaking. **Stop** ends the session.
- **Settings → Read this reply** tries automatic playback on a finished answer with the microphone closed.

## Pick up yesterday’s conversation

“Remember our conversation from yesterday about the new salesman in the office?” In this fictional example, ChatGPT recalls the 40% pay difference and asks whether you’ve talked to your supervisor. Reopen the original chat to continue its thread. In a separate chat, recall depends on the details available through ChatGPT’s memory and chat-history settings. [How memory works in ChatGPT](https://help.openai.com/en/articles/8590148-memory-in-chatgpt)

![The Speaking panel reads a fictional reply about the earlier pay conversation and asks about talking to a supervisor.](docs/screenshots/02-speaking.png)

For more time between phrases, try a 2.0-second pause. [See the pause slider](docs/screenshots/03-pause-setting.png)

## Privacy and support

Companion operates visible controls on chatgpt.com. ChatGPT handles the audio you dictate and the messages you send. A temporary local microphone stream checks volume, repeating sounds, steady tones and changes in frequency to recognize speech and pauses. Companion saves the silence setting on your device. The extension uses your existing ChatGPT session and requires no separate API key.

If a reply stays silent, open **Settings → Playback details → Copy details** before retrying. For a first bug report, share that line in this repository’s **Issues** tab. It contains only the version and the steps reached. The download includes the full policy in **privacy.html**.

## Run from source

Chrome can load the repository’s **extension** folder directly. For development checks, use Node.js 22 or later and run the following from the repository root.

```sh
npm install
npx playwright install chromium
npm test
```

The browser tests use a local sample conversation and a synthetic microphone. Standard Voice Companion is an independent community project.

## License

Standard Voice Companion is free and open source under the [MIT License](LICENSE).

Copyright (c) 2026 Shaun Ralston.
