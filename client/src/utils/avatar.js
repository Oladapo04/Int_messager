// Avatars without a photo get initials and one of eight steady colours, so people are easy to tell apart.
const TONE_COUNT = 8;

export function getInitials(value) {
  const words = String(value || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const picked = words.length > 1 ? [words[0], words[words.length - 1]] : [words[0]];
  return picked.map((word) => Array.from(word)[0].toUpperCase()).join("");
}

export function getAvatarTone(value) {
  let hash = 0;
  for (const char of String(value || "").trim().toLowerCase()) {
    hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  }
  return `tone-${hash % TONE_COUNT}`;
}
