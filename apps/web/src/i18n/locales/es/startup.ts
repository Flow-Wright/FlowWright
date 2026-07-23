import common from "./common.json";
import auth from "./auth.json";
import errors from "./errors.json";
import shell from "./shell.json";

export const startup: Record<string, Record<string, unknown>> = { common, auth, errors, shell };
