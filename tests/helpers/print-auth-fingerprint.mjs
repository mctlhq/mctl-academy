// Prints the auth options fingerprint for the environment it is started in.
import { auth } from "../../server/auth.mjs";
import { fingerprintAuthOptions } from "./auth-options-fingerprint.mjs";

process.stdout.write(fingerprintAuthOptions(auth.options));
process.exit(0);
