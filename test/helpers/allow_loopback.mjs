// Preloaded (node --import) by the e2e test of covers: the thumbnail server there listens on 127.0.0.1.
import { tunables } from "../../src/netguard.ts";

tunables.allowed.add("127.0.0.1");
