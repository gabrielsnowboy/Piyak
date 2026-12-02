# Peyak

Private two-person chat that runs entirely in the browser. You don't need an account, and nothing is saved.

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

## Sending files

You can send files with the 📎 button, by dragging them onto the chat, or by pasting them (for example, a screenshot) into the message box.

- Each file can be up to 500 MB. Files are sent one at a time, and you'll see a progress bar for each one.
- Images, videos and audio files show a preview in the chat. Other files show a **Download** button.
- The sender can cancel a file while it's still sending.
- Files go straight between the two devices, like messages do. When the chat ends, every shared file is erased from memory along with the conversation. Files that someone already saved with **Download** stay on their device.

Each chat allows only two people. If a third person tries the same code, they're turned away.

## Hosting on GitHub Pages

1. Create a new repository and upload `index.html` (and this README if you want it).
2. Go to **Settings → Pages**.
3. Under **Source**, pick **Deploy from a branch**. Choose `main` and `/ (root)`, then click **Save**.
4. After a minute or so, your app will be live at `https://<your-username>.github.io/<repo-name>/`.

You don't need a build step or a server.

## Notes

- To find each other, the devices briefly use the free public PeerJS matchmaking server (`0.peerjs.com`). It only passes along connection details. Message content never goes to it. Once the two devices connect, the host stops listening so nobody else can use the code.
- On a few very strict networks, such as some corporate or school Wi-Fi, direct connections can be blocked. Switching one device to mobile data usually fixes this.
- Phones often pause browser tabs that are in the background. If one person switches apps for more than about 30 seconds, the chat will end. This is by design.
- Nothing is written to cookies, local storage, or any database. Messages exist only in the open tab while the chat is running.
