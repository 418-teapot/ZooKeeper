import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { probe } from "./probe.js";

export default function probeExtension(pi: ExtensionAPI): void {
  probe(pi);
}
