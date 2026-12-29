/**
 * Entity-tag helpers for WHIP session PATCH requests.
 *
 * RFC 9725 §4.3.1: a WHIP session MUST identify the ICE session with a strong
 * entity-tag (RFC 9110 §8.8.3), return it in the ETag header of the
 * "201 Created" response, and evaluate the If-Match header of PATCH requests:
 * "428 Precondition Required" when the tag is missing, "412 Precondition
 * Failed" when it does not match.
 *
 * RFC 9110 §8.8.3: entity-tag = [ weak ] opaque-tag, opaque-tag = DQUOTE *etagc DQUOTE.
 * RFC 9110 §13.1.1: If-Match MUST use the strong comparison function.
 */

/** The If-Match wildcard. RFC 9725 §4.3.3 uses it to signal an ICE restart. */
export const WILDCARD_ENTITY_TAG = "*";

/**
 * Format an opaque value as a strong entity-tag for the ETag response header,
 * e.g. `abc` -> `"abc"`. An already quoted value is returned unchanged.
 */
export function formatStrongEntityTag(opaque: string | undefined): string | undefined {
  if (opaque === undefined) {
    return undefined;
  }
  if (opaque.length >= 2 && opaque.startsWith('"') && opaque.endsWith('"')) {
    return opaque;
  }
  return `"${opaque}"`;
}

/**
 * Normalize an entity-tag received from a client to its opaque value so it can
 * be compared character by character (strong comparison, RFC 9110 §8.8.3.2):
 *
 * - surrounding whitespace is trimmed
 * - `"abc"` -> `abc` (surrounding double quotes are stripped); a bare `abc`
 *   is accepted unchanged for clients that send the tag unquoted
 * - `*` is returned unchanged; `"*"` (as written in RFC 9725 Figure 4) also
 *   becomes `*`
 * - weak tags (`W/"abc"`) are returned unchanged and therefore never match a
 *   strong tag, as strong comparison requires
 * - an empty or missing value yields `undefined`
 */
export function normalizeEntityTag(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    value = value.join(", ");
  }
  if (value === undefined) {
    return undefined;
  }
  let tag = value.trim();
  if (tag.length >= 2 && tag.startsWith('"') && tag.endsWith('"')) {
    tag = tag.slice(1, -1);
  }
  return tag.length > 0 ? tag : undefined;
}

/**
 * Read the entity-tag from a PATCH request's headers. If-Match (RFC 9725
 * §4.3.1, Figure 3) takes precedence; the legacy `ETag` request header, sent by
 * older SDK releases, is used as a fallback when If-Match is absent.
 */
export function entityTagFromRequestHeaders(
  headers: Record<string, string | string[] | undefined>
): string | undefined {
  const ifMatch = headers["if-match"];
  if (ifMatch !== undefined) {
    return normalizeEntityTag(ifMatch);
  }
  return normalizeEntityTag(headers["etag"]);
}
