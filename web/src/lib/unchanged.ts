export function keepUnchanged(path: string) {
  let last: { body: string; data: unknown } | undefined;
  return async (response: Response): Promise<unknown> => {
    if (!response.ok || !response.url.endsWith(path)) return undefined;
    const body = await response.text();
    if (body !== last?.body) last = { body, data: JSON.parse(body) };
    return last.data;
  };
}
