// TEST ONLY. Replaces `jose` so a local server accepts tokens of the form "test.<base64url JSON payload>" as signed-in Dynamic logins.
// Loaded only by test/two-clients.ts through `node --import ./test/register-fake-jose.mjs`; nothing in the production start path references it.
export const createRemoteJWKSet = () => ({});
export async function jwtVerify(token) {
  const [tag, body] = String(token).split(".");
  if (tag !== "test" || !body) throw new Error("bad test token");
  return { payload: JSON.parse(Buffer.from(body, "base64url").toString()) };
}
