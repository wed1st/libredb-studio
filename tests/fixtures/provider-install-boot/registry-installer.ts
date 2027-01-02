// The provider installer itself over an offline registry, for tests/integration/provider-install-boot.test.ts, run as a
// program by the boot install's real child runner. Its fetch answers from tests/helpers/provider-install-registry.ts,
// the recorded Redis package and a catalog built there, whose provenance alone is taken as proven, since no one signed
// it; every other check is the installer's own. Each URL read is a line of `reads.log` in the directory above the
// install directory, and each refuses while a file `registry-closed` is in there.
import * as fs from "node:fs";
import path from "node:path";
import { CATALOG_PACKAGE } from "@/lib/provider-install/package-rules";
import { PINNED_NPM_KEYS, verifyProvenance } from "@/lib/provider-install/verify";
import { defaultChannel, install, RegistryReadError } from "../../../scripts/providers-install";
import { catalogVersion, registryResponses, TEST_REGISTRY_KEY } from "../../helpers/provider-install-registry";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const argv = process.argv.slice(3);
// <above>/<install>/<host>/<process>/set-<digest>
const above = path.resolve(argv[argv.indexOf("--out") + 1] as string, "..", "..", "..", "..");
const responses = registryResponses([catalogVersion("1.3.0")], "1.3.0");

process.exit(
  await install(argv, {
    ...defaultChannel(path.join(ROOT, "scripts", "providers-admit.ts")),
    keys: [...PINNED_NPM_KEYS, TEST_REGISTRY_KEY],
    provenance: (id, integrity, attestations, trust) =>
      id.name === CATALOG_PACKAGE ? null : verifyProvenance(id, integrity, attestations, trust),
    fetch: async (url, byteLimit) => {
      fs.appendFileSync(path.join(above, "reads.log"), `${url}\n`);
      const bytes = fs.existsSync(path.join(above, "registry-closed")) ? undefined : responses.get(url);
      if (bytes === undefined) throw new RegistryReadError(url, "the connection was refused");
      return bytes.subarray(0, byteLimit + 1);
    },
  }),
);
