// Lets the person who runs the server back into an account, with or without an email address.
// It is switched on with the RECOVER_ACCOUNTS setting, and links go only to the server's private log,
// so using it takes access to the hosting account. No web request can reach it.

const RECOVERY_LINK_MINUTES = 60;

function parseRequested(value) {
  return [...new Set(String(value || "").split(/[,\n]/).map((item) => item.trim()).filter(Boolean))];
}

function exactly(value) {
  return new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
}

function describe(profile) {
  const signIn = [profile.email, profile.phone].filter(Boolean).join(" or ");
  const created = profile.createdAt ? `, created ${profile.createdAt.toISOString().slice(0, 10)}` : "";
  return `"${profile.displayName || "no name"}" (signs in with ${signIn}${created})`;
}

async function findProfiles(Profile, wanted) {
  const canSignIn = (profile) => profile.email || profile.phone;
  const fields = "+passwordResetTokenHash +passwordResetExpiresAt +passwordResetSource";
  const phone = wanted.replace(/[^+\d]/g, "");
  const unique = [{ email: wanted.toLowerCase() }, { username: wanted.replace(/^@/, "").toLowerCase() }];
  if (phone && /^[+\d\s().-]+$/.test(wanted)) unique.push({ phone });

  const direct = (await Profile.find({ $or: unique }).select(fields)).filter(canSignIn);
  if (direct.length) return direct;
  return (await Profile.find({ displayName: exactly(wanted) }).select(fields)).filter(canSignIn);
}

async function recoverOne({ wanted, Profile, issuePasswordResetLink }) {
  const profiles = await findProfiles(Profile, wanted);
  if (!profiles.length) {
    console.log(`No account that can sign in matches "${wanted}". Check the spelling, or try the display name.`);
    return;
  }
  if (profiles.length > 1) {
    console.log(`${profiles.length} accounts match "${wanted}". Use the email or phone number of the right one:`);
    profiles.forEach((profile) => console.log(`  ${describe(profile)}`));
    return;
  }

  const [profile] = profiles;
  if (profile.accountStatus === "suspended") {
    console.log(`${describe(profile)} is suspended, so it cannot sign in even with a new password.`);
  }
  // A free Render server restarts whenever it wakes up. Keep a link that was just copied working.
  if (profile.passwordResetSource === "recovery" && profile.passwordResetTokenHash && profile.passwordResetExpiresAt > new Date()) {
    console.log(`${describe(profile)}: the link printed earlier in this log still works until ${profile.passwordResetExpiresAt.toISOString()}.`);
    return;
  }
  const link = await issuePasswordResetLink(profile, { expiresMinutes: RECOVERY_LINK_MINUTES, source: "recovery" });
  console.log(`${describe(profile)}\n  Open this link within ${RECOVERY_LINK_MINUTES} minutes to choose a new password. It works once:\n  ${link}`);
}

async function recoverAccounts({ requested, Profile, issuePasswordResetLink }) {
  const names = parseRequested(requested);
  if (!names.length) return;

  console.log("=== ACCOUNT RECOVERY ===");
  for (const wanted of names) {
    try {
      await recoverOne({ wanted, Profile, issuePasswordResetLink });
    } catch (error) {
      console.error(`Recovery of "${wanted}" failed:`, error.message);
    }
  }
  console.log("Do not share these links. Delete the RECOVER_ACCOUNTS setting when you are done.");
  console.log("=== END OF ACCOUNT RECOVERY ===");
}

module.exports = { recoverAccounts };
