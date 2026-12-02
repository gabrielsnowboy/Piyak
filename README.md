# Peyak

Private two-person chat you can install on any phone or computer. You don't need an account, and nothing is saved.

## About the name

**Peyak** means **"one"** in the Eastern Cree language. In syllabics it's written ᐯᔭᒄ, and it's also spelled *peyakw*.

The name reflects how the app works:

- **one** code
- **one** connection between two people
- **one** conversation that exists only while you're both in it

When that conversation ends, it's gone.

## How it works

1. **Person A** taps **Create a code** and gets a 6-character code, for example `K7MPQ4`.
2. **Person B** types that code into **Join a chat** on their own device. Person A can also send a share link.
3. The two devices connect **directly to each other** over an encrypted WebRTC connection. Messages never pass through or get stored on a server.
4. The chat ends for both people when either person:
   - taps **Leave & erase**,
   - closes the tab, refreshes, or navigates away, or
   - loses connection for about 30 seconds.

   The other device is notified right away, and the conversation is wiped from both screens.
5. Both screens show a 🔒 **safety code**, a 6-digit number. Compare it with the other person, in person or on a call. If the numbers match, nobody is secretly sitting between your two devices. If they don't match, leave right away.

## Install it on your phone

Peyak is a Progressive Web App (PWA). Once it's installed, it opens from your home screen like a normal app. No app store is needed.

- **Android (Chrome, Edge, Samsung Internet):** open your Peyak link and tap **Install app** on the start screen. You can also open the browser menu and tap **Install app** or **Add to Home screen**.
- **iPhone / iPad (Safari):** open your Peyak link, tap the **Share** button, then tap **Add to Home Screen**.
- **Windows / Mac (Chrome or Edge):** click the install icon in the address bar.

## Chat timer

By default, a chat ends for both people the moment either one leaves. The **⏱ Chat timer** at the top of the chat changes that:

- Pick **10 min, 30 min, 1 hour, 4 hours or 24 hours**. Either person can set or change it, and it applies to both devices.
- With a timer set, if one person leaves (or loses connection), **the chat stays open for the other person** until the set time. They can keep reading and save any files they received. They can't send new messages, because nobody is there to receive them.
- At the set time, the chat is **erased on both devices**, even if you're both still chatting.
- The person who stays can tap **Erase now** any time to wipe it early.
- Closing Peyak still erases everything on that device right away, timer or not.

**Leaving while a file is still sending:** files travel directly between the two devices, so the sender has to stay until a file finishes. If you tap **Leave** while files are sending, you can choose:
- **Finish sending, then leave:** Peyak waits until your files have fully arrived, then leaves for you. If no timer was set, it sets a 10-minute timer so the other person has time to save the files. Keep Peyak open on your device until it says you've left.
- **Leave now:** stops the files and leaves right away.
- **Stay.**

## Sending files

You can send files with the 📎 button, by dragging them onto the chat, or by pasting them (for example, a screenshot) into the message box.

- **Small files (up to 50 MB)** arrive automatically. Images, videos and audio show a preview in the chat, and other files get a **Download** button.
- **Big files (over 50 MB)** must be accepted first. The receiver sees **Save** (or **Accept**) and **Decline**, so nobody gets a huge file they didn't want.
- **Very large files:** on Chrome, Edge, Firefox and Samsung Internet (Android, Windows, Mac), an accepted big file is **saved straight to the Downloads folder while it arrives**. It never has to fit in memory, so multi-gigabyte files work, up to 100 GB.
- **iPhone, iPad and Safari** can't save files that way, so big files are held in memory until they finish. The limit there is 1 GB per file.
- Each file shows its progress, speed and time left. The sender can **Cancel** and the receiver can **Stop** at any time, and the chat keeps going.
- Files travel on their own fast channel, separate from chat messages. Chat stays responsive while a file is sending.
- The screen stays awake during a transfer, so a phone doesn't go to sleep and drop the connection. Keep Peyak open on both devices until the file finishes.
- When the chat ends, every file still in memory is erased. A file that's partly saved to Downloads is cancelled and removed by the browser. Files that finished saving stay on the receiver's device, because they chose to save them.

Each chat allows only two people. If a third person tries the same code, they're turned away.

## Privacy and security

Peyak is built so there's nothing to leak.

- **Nothing is stored.** Peyak never uses cookies, local storage, session storage, IndexedDB, or any offline cache. Messages and files exist only in the open app while the chat is running. They're erased when the chat ends, when either person leaves, or when you close Peyak.
- **No servers hold your chats.** Messages and files go straight between the two devices.
- **End-to-end encrypted.** The connection uses WebRTC, which always encrypts data with DTLS. The 🔒 safety code lets you confirm that nobody is in the middle.
- **No accounts and no tracking.** There are no sign-ups, analytics, ads, or third-party scripts.
- **Locked down.** A strict Content Security Policy only lets Peyak's own files run, and the only outside connection allowed is the PeerJS matchmaking server. Everything the other person sends is shown as plain text, so it can't run code in your app. Received files are downloaded, never opened inside Peyak.
- **One code, one chat.** A code works once. After two people connect, nobody else can join with it, and when the chat ends the code is gone.
- **The connection library is bundled.** `peerjs.min.js` (PeerJS 1.5.4, MIT license) is included in the repo, so Peyak doesn't load code from another website.
- **The service worker (`sw.js`) lets phones install Peyak and passes big files straight through to the Downloads folder.** It caches nothing, holds no data, and always fetches the latest version from the network.

**What Peyak can't control:**
- Your phone's keyboard may learn words you type. Peyak turns off autocorrect and spellcheck in the message box.
- Someone can always take a screenshot.
- Files you tap **Download** on are saved to your device by your own choice.

## Hosting on GitHub Pages

1. Create a new repository and upload **all the files in this folder**, keeping the `icons` folder as it is:
   ```
   index.html
   app.js
   style.css
   peerjs.min.js
   peerjs-LICENSE.txt
   manifest.webmanifest
   sw.js
   icons/
   README.md
   ```
2. Go to **Settings → Pages**.
3. Under **Source**, pick **Deploy from a branch**. Choose `main` and `/ (root)`, then click **Save**.
4. After a minute or so, your app will be live at `https://<your-username>.github.io/<repo-name>/`.

You don't need a build step or a server.

## Notes

- To find each other, the devices briefly use the free public PeerJS matchmaking server (`0.peerjs.com`). It only passes along connection details. Message content never goes to it. Once the two devices connect, the host stops listening so nobody else can use the code.
- GitHub Pages uses HTTPS automatically, which Peyak needs to be installable.
- On a few very strict networks, such as some corporate or school Wi-Fi, direct connections can be blocked. Switching one device to mobile data usually fixes this.
- Phones often pause browser tabs that are in the background. If one person switches apps for more than about 30 seconds, the chat will end. This is by design.
