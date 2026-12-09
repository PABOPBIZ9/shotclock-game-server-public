export async function resolve(specifier, context, next) {
  if (specifier === "jose") return { url: new URL("./fake-jose.mjs", import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
