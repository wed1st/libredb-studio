// The provider installer itself over an offline registry, for tests/integration/provider-install-boot.test.ts, run as a
// program by the boot install's real child runner. Its fetch answers from tests/helpers/provider-install-registry.ts,
// the recorded Redis package and a catalog built there, whose provenance alone is taken as proven, since no one signed
// it; every other check is the installer's own. Each URL read is a line of `reads.log` in the directory above the
// install directory, and each refuses while a file `registry-closed` is in there. Beside a file `three-packages` it
// serves the three built packages of tests/helpers/three-packages.ts too, which no one signed either.
import * as fs from "node:fs";
import path from "node:path";
import { CATALOG_PACKAGE } from "@/lib/provider-install/package-rules";
import { PINNED_NPM_KEYS, verifyProvenance } from "@/lib/provider-install/verify";
import { ownStudio } from "../../../scripts/own-studio.mjs";
import { defaultChannel, install, RegistryReadError } from "../../../scripts/providers-install";
import {
  catalogVersion,
  registryResponses,
  STUDIO_WITHOUT_CATALOG,
  TEST_REGISTRY_KEY,
} from "../../helpers/provider-install-registry";
import { serveThree, THREE_CATALOG } from "../../helpers/three-packages";

const ROOT = path.resolve(import.meta.dir, "..", "..", "..");
const argv = process.argv.slice(3);
// <above>/<install>/<host>/<process>/set-<digest>
const above = path.resolve(argv[argv.indexOf("--out") + 1] as string, "..", "..", "..", "..");
const isOfThree = fs.existsSync(path.join(above, "three-packages"));
const responses = registryResponses([isOfThree ? THREE_CATALOG : catalogVersion("1.3.0")], "1.3.0");
if (isOfThree) serveThree(responses);

process.exit(
  await install(argv, {
    ...defaultChannel(path.join(ROOT, "scripts", "providers-admit.ts"), ownStudio(ROOT)),
    own: STUDIO_WITHOUT_CATALOG,
    keys: [...PINNED_NPM_KEYS, TEST_REGISTRY_KEY],
    provenance: (id, integrity, attestations, trust) =>
      id.name === CATALOG_PACKAGE || isOfThree ? null : verifyProvenance(id, integrity, attestations, trust),
    fetch: async (url, byteLimit) => {
      fs.appendFileSync(path.join(above, "reads.log"), `${url}\n`);
      const bytes = fs.existsSync(path.join(above, "registry-closed")) ? undefined : responses.get(url);
      if (bytes === undefined) throw new RegistryReadError(url, "the connection was refused");
      return bytes.subarray(0, byteLimit + 1);
    },
  }),
);
