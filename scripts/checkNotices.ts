import "dotenv/config";
import { appendFile } from "node:fs/promises";
import { checkWithRecovery } from "./noticeRecovery";

async function main() {
  const result = await checkWithRecovery();
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `result=${result}\n`);
  }
}

main()
  .catch((error) => {
    console.error("notice check failed", error);
    process.exitCode = 1;
  })
  .finally(() => {
    // All writes and notifications have settled. Do not wait minutes for idle sockets.
    setTimeout(() => process.exit(), 1000).unref();
  });
