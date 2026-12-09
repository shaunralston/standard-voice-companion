// The tab speaker indicator can veto recording. Its quiet periods cannot
// establish that an utterance has ended. No tab audio is captured.
const chatPattern = 'https://chatgpt.com/*';
const isChat = url => typeof url === 'string' && url.startsWith('https://chatgpt.com/');

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'svc-audio-check' || !sender.tab || !isChat(sender.url)) return;
  chrome.tabs.query({ url: chatPattern, audible: true }).then(
    tabs => respond({ audible: tabs.length > 0 }),
    () => respond({ error: true })
  );
  return true;
});

chrome.tabs.onUpdated.addListener((id, changes, tab) => {
  if (typeof changes.audible !== 'boolean' || !isChat(tab.url)) return;
  chrome.tabs.query({ url: chatPattern }).then(tabs => {
    const audible = tabs.some(chat => chat.audible);
    for (const chat of tabs) {
      chrome.tabs.sendMessage(chat.id, { type: 'svc-audio-change', audible }).catch(() => {});
    }
  }).catch(() => {});
});
