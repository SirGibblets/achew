/*
 * Links into the Audiobookshelf web client.
 *
 * Audiobookshelf's base path is configurable (ROUTER_BASE_PATH), so these leave it
 * out: the server maps any path without it onto the configured one. A base path the
 * user included in the server URL is kept.
 */

function absUrl(serverUrl: string | null | undefined, path: string): string {
  return serverUrl ? `${serverUrl.replace(/\/+$/, '')}${path}` : '';
}

/** The book's page in Audiobookshelf, or '' while the server URL or item ID is unknown. */
export function absItemUrl(serverUrl: string | null | undefined, itemId: string | null | undefined): string {
  return itemId ? absUrl(serverUrl, `/item/${itemId}`) : '';
}

/** Audiobookshelf's metadata embed tool for the book, or '' while the server URL or item ID is unknown. */
export function absEmbedUrl(serverUrl: string | null | undefined, itemId: string | null | undefined): string {
  return itemId ? absUrl(serverUrl, `/audiobook/${itemId}/manage?tool=embed`) : '';
}
