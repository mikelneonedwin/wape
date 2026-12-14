/**
 * Utilities for parsing, validating, normalizing, and formatting Nigerian and Owner phone numbers.
 */

/**
 * Normalizes a raw string to a standardized +234 international Nigerian mobile number format (e.g. "+2348012345678").
 * Returns null if the number is not a valid Nigerian phone number.
 */
export function normalizeNigerianPhoneNumber(raw: string): string | null {
  if (!raw) return null;

  // Fast path for clean digit-only input (the overwhelmingly common case from
  // WhatsApp jid tables): identical results to the general logic below, but
  // without allocating a stripped copy or running several regexes per row.
  const len = raw.length;
  if (len === 10 || len === 11 || len === 13) {
    let allDigits = true;
    for (let i = 0; i < len; i++) {
      const c = raw.charCodeAt(i);
      if (c < 48 || c > 57) {
        allDigits = false;
        break;
      }
    }
    if (allDigits) {
      if (len === 13) {
        if (!raw.startsWith("234")) return null;
        const c = raw.charCodeAt(3);
        return c >= 55 && c <= 57 ? `+234${raw.slice(3)}` : null;
      }
      if (len === 11) {
        if (raw.charCodeAt(0) !== 48) return null;
        const c = raw.charCodeAt(1);
        return c >= 55 && c <= 57 ? `+234${raw.slice(1)}` : null;
      }
      const c = raw.charCodeAt(0);
      return c >= 55 && c <= 57 ? `+234${raw}` : null;
    }
  }

  // Strip all non-digit characters
  const digits = raw.replace(/\D/g, "");

  // International format: 234XXXXXXXXXX (13 digits)
  if (digits.startsWith("234") && digits.length === 13) {
    const localPart = digits.slice(3);
    // Nigerian mobile numbers usually start with 7, 8, or 9
    if (/^[789]\d{9}$/.test(localPart)) {
      return `+234${localPart}`;
    }
  }

  // National format: 0XXXXXXXXXX (11 digits)
  if (digits.startsWith("0") && digits.length === 11) {
    const localPart = digits.slice(1);
    if (/^[789]\d{9}$/.test(localPart)) {
      return `+234${localPart}`;
    }
  }

  // Missing leading zero format: XXXXXXXXXX (10 digits)
  if (digits.length === 10 && /^[789]\d{9}$/.test(digits)) {
    return `+234${digits}`;
  }

  return null;
}

/**
 * Normalizes an account owner's phone number.
 * Supports Nigerian numbers as well as international E.164 numbers (+XXXXXXXX...).
 */
export function normalizeOwnerPhoneNumber(raw: string): string | null {
  if (!raw) return null;
  const nigerian = normalizeNigerianPhoneNumber(raw);
  if (nigerian) return nigerian;

  const digits = raw.replace(/\D/g, "");
  if (digits.length >= 7 && digits.length <= 15) {
    return `+${digits}`;
  }
  return null;
}

/**
 * Normalizes a WhatsApp account owner's LID (the pseudonymous account ID
 * that replaces the phone number on the lid namespace) to its digit string,
 * or null when the value cannot be a LID.
 */
export function normalizeWhatsAppOwnerLid(
  raw: string | null | undefined,
): string | null {
  const digits = (raw ?? "").replace(/\D/g, "");
  return digits.length >= 10 && digits.length <= 20 ? digits : null;
}

/**
 * Extracts and deduplicates valid Nigerian phone numbers from arbitrary text
 * (e.g., piped CLI output containing ANSI codes, headers, bullets, or formatted numbers).
 * Preserves the order of first appearance.
 */
export function extractNigerianPhoneNumbersFromText(text: string): string[] {
  if (!text) return [];

  // Strip ANSI escape sequences so color codes never interfere with digit boundaries
  const ansiRegex = new RegExp(
    `${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`,
    "g",
  );
  const plain = text.replace(ansiRegex, "");
  const pattern = /(?<!\d)(?:(?:\+?234|0)[\s.-]*)?[789](?:[\s.-]*\d){9}(?!\d)/g;

  const seen = new Set<string>();
  const results: string[] = [];

  for (const match of plain.matchAll(pattern)) {
    const normalized = normalizeNigerianPhoneNumber(match[0]);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  }

  return results;
}

/**
 * Formats a Nigerian phone number into "XXXX XXX XXXX" format (e.g. "0801 234 5678").
 * If the number is an international E.164 number, returns formatted E.164.
 */
export function formatPhoneNumber(phoneNumber: string): string {
  const normalized = normalizeNigerianPhoneNumber(phoneNumber);
  if (normalized && normalized.startsWith("+234") && normalized.length === 14) {
    const local = `0${normalized.slice(4)}`;
    return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
  }
  return phoneNumber;
}
