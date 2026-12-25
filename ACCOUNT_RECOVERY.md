# Account recovery and email

Both parts are set up on the Render website, under your service's **Environment** page. Never put a key or a reset link in a chat, an email or this repository.

## Get back into an account now

This works for any account that signs in with an email address or a phone number. Email does not need to be set up.

1. In the [Render dashboard](https://dashboard.render.com/), open the service and click **Environment**.
2. Add a variable with the key `RECOVER_ACCOUNTS`. As its value, enter the account's email address, phone number, username or display name. Separate several accounts with commas.
3. Choose **Save and deploy**, and wait until the service is live.
4. Open **Logs** and find `=== ACCOUNT RECOVERY ===`. Each account has its own link below that line.
5. Open the link within 60 minutes and choose a new password. A link works once, and the new password signs the account out on every device.
6. Go back to **Environment**, delete `RECOVER_ACCOUNTS`, and choose **Save and deploy**.

If several accounts share a display name, the log lists the email address or phone number of each. Enter the right one and deploy again. If a link has expired, choose **Save and deploy** again for a new one.

## Make "Forgot password?" send emails

Render's free plan blocks SMTP, so the app sends email through [Brevo](https://www.brevo.com/), which has a free plan of 300 emails a day. You do not need your own domain.

1. Create a Brevo account.
2. In **Settings > Senders, Domains, IPs > Senders**, click **Add a sender**. Enter `Int-Messager` as the name and an email address that you can open. Then enter the 6-digit code that Brevo sends to it.
3. In **Settings > SMTP & API > API Keys & MCP**, click **Generate API key**, choose no expiration, and copy the key.
4. In **Settings > Security > Authorized IPs**, make sure that blocking is deactivated for API keys. Brevo can turn it on by itself after 30 days, and Render's address can change.
5. On Render, under **Environment**, add `BREVO_API_KEY` (the key) and `BREVO_SENDER_EMAIL` (the address from step 2). Choose **Save and deploy**.
6. The log should say `Email: sending through Brevo.` Test it with **Forgot password?** on the sign-in page, and look in the spam folder too.

Good to know:

- Without your own domain, Brevo replaces the sender address with one of its own, so an email is more likely to land in spam.
- Welcome and new sign-in emails go through Brevo too, and count toward the daily limit.
- Brevo deactivates a key that has not been used for 90 days.
- An account without an email address cannot get a reset email. Use the first part of this page.

## If no email arrives

Ask for a reset, then look at the newest lines of the Render log:

| The log says | What it means |
| --- | --- |
| `no account matches` | The email address or phone number is not the one saved on the account. |
| `the account has no email address` | Use `RECOVER_ACCOUNTS`. |
| `the email service accepted the email` | Brevo has it. Look in spam, then in Brevo's transactional email log. |
| `the email could not be sent` | The rest of the line gives Brevo's reason, such as a wrong key or a sender that is not verified. |

## Settings

| Key | Needed | Purpose |
| --- | --- | --- |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL` | For email | Send email through Brevo |
| `BREVO_SENDER_NAME` | No | Sender name, `Int-Messager` by default |
| `RECOVER_ACCOUNTS` | Only while recovering | Accounts to print a reset link for |
| `APP_BASE_URL` | No | Address used in links. On Render it defaults to the service's own `onrender.com` address. If it is set, it must be the app's real address. |
