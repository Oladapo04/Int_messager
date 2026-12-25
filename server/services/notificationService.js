const nodemailer = require("nodemailer");
const templates = require("../templates/emailTemplates");

function usable(value) { return String(value || "").trim(); }
function smtpConfigured(env = process.env) {
  const host = usable(env.SMTP_HOST).toLowerCase();
  const user = usable(env.SMTP_USER).toLowerCase();
  const pass = usable(env.SMTP_PASS);
  if (!host || !user || !pass) return false;
  if (host.includes("example.com") || user.includes("your-smtp") || pass.toLowerCase().includes("replace")) return false;
  return true;
}


const BREVO_URL = "https://api.brevo.com/v3/smtp/email";
function brevoConfigured(env = process.env) {
  return Boolean(usable(env.BREVO_API_KEY) && usable(env.BREVO_SENDER_EMAIL));
}

// Sends over HTTPS, because Render's free plan blocks the ports that SMTP uses.
async function sendWithBrevo(env, { to, subject, text, html }) {
  const response = await fetch(BREVO_URL, {
    method: "POST",
    headers: { "api-key": usable(env.BREVO_API_KEY), "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      sender: { name: usable(env.BREVO_SENDER_NAME) || "Int-Messager", email: usable(env.BREVO_SENDER_EMAIL) },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (response.ok) return;
  const problem = await response.json().catch(() => ({}));
  throw new Error(`Brevo answered ${response.status}: ${problem.message || problem.code || "no details"}`);
}

class NotificationService {
  constructor(env = process.env) { this.env = env; this.transporter = null; }
  isConfigured() { return brevoConfigured(this.env) || smtpConfigured(this.env); }
  describeSetup() {
    if (brevoConfigured(this.env)) return "Email: sending through Brevo.";
    if (usable(this.env.BREVO_API_KEY) || usable(this.env.BREVO_SENDER_EMAIL)) return "Email: Brevo needs both BREVO_API_KEY and BREVO_SENDER_EMAIL. One is missing.";
    if (smtpConfigured(this.env)) return "Email: sending through SMTP. Render's free plan blocks ports 25, 465 and 587.";
    return "Email: not set up, so password reset emails cannot be sent. See ACCOUNT_RECOVERY.md.";
  }
  getTransporter() {
    if (!smtpConfigured(this.env)) return null;
    if (!this.transporter) this.transporter = nodemailer.createTransport({ host: this.env.SMTP_HOST, port: Number(this.env.SMTP_PORT || 587), secure: String(this.env.SMTP_SECURE || "false") === "true", auth: { user: this.env.SMTP_USER, pass: this.env.SMTP_PASS }, connectionTimeout: 10000, socketTimeout: 15000 });
    return this.transporter;
  }
  async sendEmail({ to, template, data, developmentUrl = "" }) {
    if (!to) return { delivered: false, skipped: true };
    const builder = templates[template];
    if (!builder) throw new Error(`Unknown email template: ${template}`);
    const message = builder(data || {});
    if (brevoConfigured(this.env)) {
      await sendWithBrevo(this.env, { to, ...message });
      return { delivered: true, developmentPreview: false };
    }
    const transporter = this.getTransporter();
    if (!transporter) {
      const onOwnComputer = this.env.NODE_ENV !== "production" && !this.env.RENDER;
      if (developmentUrl && onOwnComputer) console.log(`\n[DEV ${template.toUpperCase()} LINK]\n${developmentUrl}\n`);
      else if (developmentUrl) console.warn(`The ${template} email was not sent, because email is not set up.`);
      return { delivered: false, developmentPreview: true };
    }
    await transporter.sendMail({ from: this.env.SMTP_FROM || "Int-Messager <no-reply@localhost>", to, ...message });
    return { delivered: true, developmentPreview: false };
  }
  passwordReset(profile, resetUrl, expiresMinutes) { return this.sendEmail({ to: profile.email, template: "passwordReset", data: { displayName: profile.displayName || "there", resetUrl, expiresMinutes }, developmentUrl: resetUrl }); }
  welcome(profile) { return this.sendEmail({ to: profile.email, template: "welcome", data: { displayName: profile.displayName || "there" } }); }
  loginAlert(profile, deviceName) { return this.sendEmail({ to: profile.email, template: "loginAlert", data: { displayName: profile.displayName || "there", deviceName, time: new Date().toLocaleString() } }); }
}
module.exports = new NotificationService();
