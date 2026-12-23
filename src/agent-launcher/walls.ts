/**
 * The network walls of a sandbox on a shared box (plans/agent-containers.md
 * §2.1): it reaches the internet and strut's port, and no private address:
 * no other service of the machine's networks, and not its cloud's metadata.
 * Pure: the rules as `nft` reads them. docs/agent-launcher.md "The network"
 * has what they leave.
 *
 * They are loaded in the sandbox's OWN network namespace, by one privileged
 * command of the launcher's right after the sandbox starts and before any
 * program does. Nothing on the host changes, so they hold the same whatever
 * firewall Docker or the host uses, and they go with the sandbox. Its
 * programs run with no capability and no way to gain one, so none can change
 * them.
 */

/** Addresses that are no part of the internet: this network, private and
 *  carrier ranges, loopback, link-local (the cloud's metadata address),
 *  multicast and reserved. */
const NOT_INTERNET_4 = "0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3";
const NOT_INTERNET_6 = "::/128, ::1/128, ::ffff:0:0/96, 64:ff9b::/96, fc00::/7, fe80::/10, ff00::/8";

/** `nft`'s rules for a sandbox at `self` (its address on the sandboxes'
 *  network, and that network's prefix). In order:
 *  1. itself, Docker's own name server (127.0.0.11) included
 *  2. strut's address, on its port alone
 *  3. nothing else on the sandboxes' network: another sandbox, the host
 *  4. a name server, which Docker's asks from in here, and which on a cloud
 *     is at a private address
 *  5. nothing else that isn't the internet */
export function wallRules(strut: { host: string; port: number }, self: { address: string; prefix: number }): string {
  if (!/^[A-Za-z0-9._-]+$/.test(strut.host) || !Number.isInteger(strut.port)) throw new Error(`"${strut.host}:${strut.port}" is not strut's address`);
  return [
    "table inet strut {",
    "  chain out {",
    "    type filter hook output priority filter; policy accept;",
    '    oifname "lo" accept',
    `    ip daddr ${strut.host} tcp dport ${strut.port} accept`,
    `    ip daddr ${self.address}/${self.prefix} reject`,
    `    ip6 daddr { ${NOT_INTERNET_6} } reject`,
    "    meta l4proto { tcp, udp } th dport 53 accept",
    `    ip daddr { ${NOT_INTERNET_4} } reject`,
    "  }",
    "}",
  ].join("\n");
}
