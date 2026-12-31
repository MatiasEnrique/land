import { fileURLToPath } from "node:url";

/** The Worker prints its mail only when its origin is `localhost`. */
export const port = 8850;
export const origin = `http://localhost:${port}`;

/** Database of one run. Playwright empties `test-results` before it starts the Worker. */
export const databaseFolder = fileURLToPath(new URL("../test-results/worker", import.meta.url));

/** Output of the Worker, with the mail that it would send. */
export const workerLog = `${databaseFolder}/output.log`;
