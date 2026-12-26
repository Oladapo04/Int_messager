# Changelog — blank tabs

- Updates, Settings and chats no longer go blank in an app that was open while the site was updated.
- If a tab, a chat or the admin dashboard fails, only that part shows a message with "Try again" and "Reload the app". The rest keeps working.

# Changelog — status replies

- You can reply while viewing someone's status. The reply arrives in your direct chat with them and shows the status it answers.
- The status stays on screen while you write.
- Tapping the status shown on a reply opens that status, and closing it returns you to the chat.
- Deleting a status also removes it from the replies that quote it.

# Changelog — voice notes

- Voice notes show their length, count down and move the playhead while playing, including notes already sent.
- A voice note that cannot be loaded says so.

# Changelog — account recovery

- Emails can be sent through Brevo over HTTPS, which works on Render's free plan.
- The owner of the server can get a one-time reset link for an account, with or without an email address, by setting `RECOVER_ACCOUNTS`. See `ACCOUNT_RECOVERY.md`.
- Reset links use the app's Render address when `APP_BASE_URL` is not set.
- The server log now says what happened to each reset request.

# Changelog — fixes after the refresh

- Profile photos of any shape stay round everywhere.
- Files, PDFs, photos, sound files and voice notes share one style, are readable in your own bubbles, and no longer spill out of the bubble on phones.
- Reactions sit inside the bubble under the message, as in Telegram Desktop, with your own filled in. Tapping one shows who reacted and lets you remove your own.

# Changelog — interface refresh

- New blue default look for every screen, in light and dark. The other six themes still work and share the same layout.
- Chat list shows message times, unread badges and coloured initials.
- Message time and receipt sit under the bubble, once per run of messages.
- One line-icon set replaces emoji and text symbols in the interface.
- Message bar: attach on the left, emoji inside the field, and one button that is a microphone until you type and Send after.
- The three-dot chat menu now opens on desktop as well as phone.
- Conversations open at the newest message on the first open too.
- Styles are in `client/src/styles/refresh-v5.css`, which must stay the last stylesheet.

# Changelog — v4.11.10

## Chat opening
- Conversations now open at the newest/latest message.
- Latest-first positioning runs once when a room is opened.
- It does not rerun on incoming messages, typing changes or uploads.

## Scrolling
- Removed per-chat saved scroll-position persistence.
- Preserved no-forced-scroll behavior while actively reading older messages.
- Preserved the smart ↓ new-message navigation control.
- Preserved explicit search/reply/pinned navigation.

## Read receipts
- Opening at the latest message allows the active visible room to be marked seen.
- If the user later scrolls upward, new messages are not immediately marked seen until the user returns near the bottom.
