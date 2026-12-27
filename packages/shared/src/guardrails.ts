import crypto from "node:crypto";

export interface RedactionResult {
  text: string;
  redactedTypes: string[];
  hadPii: boolean;
}

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
// Indian mobile (+91 / 91 / 0 optional, starting 6-9) and generic 10-digit phones
const PHONE_RE =
  /(?:\+?91[\s-]?)?(?:0[\s-]?)?[6-9]\d{2}[\s-]?\d{3}[\s-]?\d{4}\b/g;
// PAN format: 5 uppercase letters, 4 digits, 1 uppercase letter
const PAN_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
// Aadhaar: 12 digits optionally grouped 4-4-4, first digit 2-9
const AADHAAR_RE = /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g;

// Verhoeff checksum tables for validating Aadhaar numbers
const D_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function isValidAadhaarChecksum(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 12 || !/^[2-9]/.test(digits)) return false;
  let c = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = Number(digits[digits.length - 1 - i]);
    c = D_TABLE[c][P_TABLE[i % 8][digit]];
  }
  return c === 0;
}

export function redactPii(input: string): RedactionResult {
  const types = new Set<string>();
  let text = input;

  text = text.replace(EMAIL_RE, () => {
    types.add("email");
    return "[REDACTED_EMAIL]";
  });

  text = text.replace(PAN_RE, () => {
    types.add("pan");
    return "[REDACTED_PAN]";
  });

  // Redact Aadhaar before generic phone regex so 12-digit IDs aren't partially eaten
  text = text.replace(AADHAAR_RE, (match) => {
    if (isValidAadhaarChecksum(match) || /\d{4}[\s-]\d{4}[\s-]\d{4}/.test(match)) {
      types.add("aadhaar");
      return "[REDACTED_AADHAAR]";
    }
    return match;
  });

  text = text.replace(PHONE_RE, () => {
    types.add("phone");
    return "[REDACTED_PHONE]";
  });

  return {
    text,
    redactedTypes: [...types],
    hadPii: types.size > 0,
  };
}

export function findBlockedTopic(
  text: string,
  blockedTopics: string[],
): string | null {
  if (!blockedTopics.length || !text) return null;
  const lower = text.toLowerCase();
  for (const topic of blockedTopics) {
    const normalized = topic.trim().toLowerCase();
    if (!normalized) continue;
    if (lower.includes(normalized)) {
      return topic;
    }
  }
  return null;
}

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function hashApiKey(rawKey: string): string {
  return sha256Hex(rawKey.trim());
}
