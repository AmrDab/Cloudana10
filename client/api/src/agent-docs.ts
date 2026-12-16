/**
 * The agent-readable docs of the site (client/public/llms.txt, llms-full.txt), served by the API at /llms.txt and
 * /llms-full.txt too. Imported as text: wrangler bundles .txt files as Text modules, and vitest.config.ts does the same
 * for tests. The Node runtime (index.ts) cannot import .txt and reads the files itself.
 */
import llmsTxt from "../../public/llms.txt";
import llmsFullTxt from "../../public/llms-full.txt";

export const agentDocs = { llmsTxt, llmsFullTxt };
