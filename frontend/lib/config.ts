export const BASE_API_URL = process.env.NEXT_PUBLIC_BASE_API_URL || 'http://localhost:4000';

/**
 * Reads a fetch Response as JSON without blowing up when it isn't JSON.
 *
 * A failing request does not always come back from our own Express app: a
 * reverse proxy, a gateway timeout page, or an unhandled server error can
 * answer with an HTML page instead. Calling `response.json()` on that throws
 * `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`, which hides the
 * real status from the user. This returns the parsed body when it is JSON, and
 * otherwise an object carrying a message built from the status.
 */
export async function readJson(response: Response): Promise<any> {
  const text = await response.text();

  try {
    return JSON.parse(text);
  } catch {
    const snippet = text.trim().slice(0, 120);
    console.error(
      `Expected JSON from ${response.url} but got ${response.status} ${response.headers.get('content-type') ?? 'unknown type'}:`,
      snippet,
    );
    return {
      msg: response.ok
        ? 'The server sent an unreadable response.'
        : `The server returned ${response.status} ${response.statusText || ''}`.trim(),
    };
  }
}
