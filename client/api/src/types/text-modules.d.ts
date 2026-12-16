/** `.txt` imports are their text: wrangler bundles them as Text modules; vitest.config.ts loads them the same way. */
declare module "*.txt" {
  const text: string;
  export default text;
}
