import { parseHostTarget } from "@getpaseo/client/node";
import { isLocalHostTarget } from "@getpaseo/protocol/host-target";
import { z } from "zod";

const daemon = z.object({ listen: z.string(), ownerEndpoint: z.string().nullish() });

export function localEndpoint(pid: unknown) {
  const { listen, ownerEndpoint } = daemon.parse(pid);
  const address = ownerEndpoint ?? listen.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^\[::\]:/, "[::1]:");
  const target = parseHostTarget(address);
  if (!isLocalHostTarget(target) || (ownerEndpoint && (target.kind !== "socket" || !target.socketPath))) {
    throw new Error("Paseo needs a local listener for quota resumes");
  }
  return { address, needsCredential: ownerEndpoint == null };
}
