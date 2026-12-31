# Standard Voice Companion

**[Download 1.1.3 for Chrome](https://github.com/shaunralston/standard-voice-companion/raw/refs/heads/main/standard-voice-companion.zip)** · [Quick start PDF](docs/START-HERE.pdf) · [Privacy](docs/privacy.html) · [Report a problem](https://github.com/shaunralston/standard-voice-companion/issues)

*For people who value what ChatGPT has to say as much as how it sounds.*

Open a ChatGPT conversation, click **Start**, and speak. When you pause, Companion sends your dictation, plays the reply through Read Aloud, then listens again. You keep the model, conversation and settings you selected in ChatGPT. No separate API key is needed.

> **Dictation sends automatically.** Save or clear real drafts and remove attachments before starting. If ChatGPT hides the Send button, an unsent draft can resemble a gray suggestion. Use **Stop** to end the session.

## What changed in 1.1.3

One Start button handles both empty message boxes and gray suggested replies. This addresses a pause that could happen before dictation or between turns. Settings now groups playback tests under **Advanced Settings** and troubleshooting tools under **Diagnostics**.

## Install or update

You need Chrome 120 or later on a desktop computer, an English ChatGPT interface, and an account with Dictate and Read Aloud available.

1. **[Download the extension ZIP](./standard-voice-companion.zip?raw=true)**. On Mac, double-click it. On Windows, right-click and choose **Extract All**. Keep the extracted folder somewhere permanent.
2. Open `chrome://extensions` and turn on **Developer mode**. If updating, disable your earlier copy first.
3. Click **Load unpacked** and select the **extension** folder inside the extracted package.
4. Refresh your signed-in [ChatGPT](https://chatgpt.com/) tab. Click **Start** and allow microphone access if prompted.

## Try two turns

When **Listening** appears, say “Reply with just hello.” Pause and let the reply finish. After **Preparing** changes to **Listening**, ask a follow-up without clicking anything.

<img src="docs/screenshots/Standard-Voice-Companion.png" width="340" alt="Examples of the Listening, Thinking and Speaking states">

*Earlier panel examples. The controls in 1.1.3 are grouped under Settings.*

| To do this | Use |
| --- | --- |
| Give yourself more time between phrases | Settings → Silence after speech. Try 2 seconds instead of the 1.2-second default. |
| Take the next turn early | Interrupt while ChatGPT is speaking or generating |
| Test playback without opening the microphone | Settings → Advanced Settings → Read this reply |
| Check for a draft or attachment | Settings → Diagnostics → Check message box |
| End the session | Stop |

Keep the computer awake. If Chrome suspends the tab, return to the conversation and press Start again. If something goes wrong, open **Settings → Diagnostics → Copy details** before restarting. Review the text before sharing it in an issue. Include your Chrome version and what happened. Leave out private messages.

## Privacy and development

Companion uses the controls on chatgpt.com. ChatGPT processes the dictated audio and messages under your account settings. A temporary local microphone stream measures volume to detect pauses. The extension saves the silence interval locally. The ZIP includes the [privacy policy](docs/privacy.html).

To install from source, load the repository’s **extension** folder directly. For the test suite, use Node.js 22 or later.

```sh
npm install
npx playwright install chromium
npm test
```

Standard Voice Companion is an independent community project by Shaun Ralston. It is unaffiliated with OpenAI and may need updates when ChatGPT changes its interface.

[MIT License](LICENSE) · Copyright © 2026 Shaun Ralston
